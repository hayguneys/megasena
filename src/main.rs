//! Bolão da Mega da Virada: web server.
//!
//! One binary serves the public page (form + histogram), a small JSON API,
//! the organizers' area and every static asset (embedded at compile time).
//! Entries live in SQLite under `DATA_DIR`; the draw history ships embedded
//! and is topped up from Caixa's public API in the background.

/// Logs one line to stderr, timestamped in Recife local time.
/// Defined before the modules so all of them can use it.
macro_rules! log {
    ($level:literal, $($arg:tt)*) => {
        eprintln!("{} {:<5} {}", $crate::timeutil::log_timestamp(), $level, format_args!($($arg)*))
    };
}

mod admin;
mod assets;
mod config;
mod db;
mod history;
mod routes;
mod sheets;
mod timeutil;
mod validate;

use std::{
    net::SocketAddr,
    process::ExitCode,
    sync::{Arc, RwLock},
    time::Duration,
};

pub struct AppState {
    pub cfg: config::Config,
    pub db: Arc<db::Db>,
    pub stats: RwLock<Arc<history::Stats>>,
    /// Google Sheets mirror (no-op unless SHEETS_URL/SHEETS_TOKEN are set).
    pub sheets: sheets::Mirror,
}

pub type Shared = Arc<AppState>;

impl AppState {
    /// Current draw statistics (cheap: clones an `Arc`).
    pub fn stats(&self) -> Arc<history::Stats> {
        self.stats.read().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

fn main() -> ExitCode {
    let cfg = config::Config::from_env();

    // `megasena healthcheck` is what the container HEALTHCHECK runs.
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        return healthcheck(cfg.port);
    }

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            log!("ERROR", "falha ao iniciar o runtime: {e}");
            return ExitCode::FAILURE;
        }
    };
    match runtime.block_on(run(cfg)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            log!("ERROR", "{e}");
            ExitCode::FAILURE
        }
    }
}

async fn run(cfg: config::Config) -> Result<(), String> {
    std::fs::create_dir_all(&cfg.data_dir)
        .map_err(|e| format!("não foi possível criar {}: {e}", cfg.data_dir.display()))?;
    let db_path = cfg.data_dir.join("megasena.db");
    let db = db::Db::open(&db_path)
        .map_err(|e| format!("não foi possível abrir {}: {e}", db_path.display()))?;

    let seed = history::seed_draws();
    let added = db
        .insert_draws(&seed)
        .map_err(|e| format!("falha ao carregar o histórico embutido: {e}"))?;
    log!(
        "INFO",
        "histórico embutido: {} concursos ({} novos no banco)",
        seed.len(),
        added
    );

    let stats = history::compute_window(&db, cfg.history_years)
        .map_err(|e| format!("falha ao calcular o histórico: {e}"))?;
    log!(
        "INFO",
        "janela de {} anos: {} concursos desde {}",
        stats.years,
        stats.draws,
        stats.since
    );

    if cfg.admin_password.is_none() {
        log!(
            "WARN",
            "ADMIN_PASSWORD não definido: a área /admin fica desativada"
        );
    }
    if !cfg.sync_enabled {
        log!(
            "INFO",
            "sincronização com a Caixa desligada (CAIXA_SYNC=false)"
        );
    }

    log!(
        "INFO",
        "planilha Google: {}",
        if cfg.sheets.is_some() {
            "ligada (SHEETS_URL)"
        } else {
            "desligada"
        }
    );

    let state: Shared = Arc::new(AppState {
        sheets: sheets::Mirror::new(cfg.sheets.is_some()),
        cfg,
        db: Arc::new(db),
        stats: RwLock::new(Arc::new(stats)),
    });
    history::spawn_refresher(state.clone());
    sheets::spawn(state.clone());

    let addr = SocketAddr::from(([0, 0, 0, 0], state.cfg.port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("não foi possível escutar em {addr}: {e}"))?;
    log!("INFO", "ouvindo em http://{addr}");

    axum::serve(listener, routes::router(state))
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|e| format!("erro no servidor: {e}"))
}

/// Resolves on Ctrl+C or SIGTERM (what Swarm sends on `docker service update`).
async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    log!("INFO", "encerrando…");
}

/// Minimal HTTP probe against our own `/healthz`, so the runtime image
/// needs no curl/wget.
fn healthcheck(port: u16) -> ExitCode {
    use std::io::{Read, Write};

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let probe = || -> std::io::Result<bool> {
        let mut stream = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(3))?;
        stream.set_read_timeout(Some(Duration::from_secs(3)))?;
        stream
            .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
        let mut buf = [0u8; 64];
        let n = stream.read(&mut buf)?;
        Ok(buf[..n].starts_with(b"HTTP/1.1 200"))
    };
    if probe().unwrap_or(false) {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
