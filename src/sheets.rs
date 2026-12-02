//! Optional mirror of every participation in a Google Sheet, through the Apps
//! Script web app in `apps-script/Code.gs`.
//!
//! SQLite stays the source of truth. Whenever an entry is created or deleted
//! (and once at startup, then hourly) a background task sends the FULL list,
//! and the script rewrites the sheet. Sending everything (a few dozen rows)
//! keeps the sheet identical to the app even after a failed attempt: the next
//! successful one fixes whatever was missed. Failures retry with backoff and
//! never affect the page or the API.

use std::{sync::Mutex, time::Duration};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::{admin, db::Entry, timeutil, Shared};

/// Bursts of registrations are grouped into one request.
const DEBOUNCE: Duration = Duration::from_secs(2);
/// Safety net: rewrite the sheet even with no changes (e.g. after manual edits).
const RESYNC_EVERY: Duration = Duration::from_secs(3600);
const RETRY_FIRST: Duration = Duration::from_secs(15);
const RETRY_MAX: Duration = Duration::from_secs(600);

/// Handle kept in `AppState`; a no-op when the mirror is off.
pub struct Mirror {
    /// One-slot "something changed" signal: extra signals while one is
    /// pending are dropped, since every sync sends the whole list anyway.
    tx: Option<mpsc::Sender<()>>,
    rx: Mutex<Option<mpsc::Receiver<()>>>,
}

impl Mirror {
    pub fn new(enabled: bool) -> Self {
        let (tx, rx) = if enabled {
            let (tx, rx) = mpsc::channel(1);
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        Self {
            tx,
            rx: Mutex::new(rx),
        }
    }

    /// Schedules a sync with the current database contents. Cheap; calls
    /// made while a sync is pending collapse into one.
    pub fn changed(&self) {
        if let Some(tx) = &self.tx {
            let _ = tx.try_send(());
        }
    }
}

pub fn spawn(state: Shared) {
    let rx = state
        .sheets
        .rx
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    let (Some(cfg), Some(mut rx)) = (state.cfg.sheets.as_ref(), rx) else {
        return;
    };
    let (url, token) = (cfg.url.clone(), cfg.token.clone());
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("bolao-megasena/", env!("CARGO_PKG_VERSION")))
        .try_proxy_from_env(true)
        .build();

    tokio::spawn(async move {
        state.sheets.changed(); // first sync right after startup
        loop {
            tokio::select! {
                _ = rx.recv() => {}
                _ = tokio::time::sleep(RESYNC_EVERY) => {}
            }
            tokio::time::sleep(DEBOUNCE).await;
            let mut wait = RETRY_FIRST;
            loop {
                // Signals so far are covered by the list read below; later
                // ones stay queued and trigger the next sync.
                while rx.try_recv().is_ok() {}
                match push(&state, &agent, &url, &token).await {
                    Ok(n) => {
                        log!("INFO", "planilha: {n} participação(ões) sincronizada(s)");
                        break;
                    }
                    Err(e) => {
                        log!(
                            "WARN",
                            "planilha: falha ao sincronizar ({e}); nova tentativa em {} s",
                            wait.as_secs()
                        );
                        tokio::time::sleep(wait).await;
                        wait = (wait * 2).min(RETRY_MAX);
                    }
                }
            }
        }
    });
}

async fn push(
    state: &Shared,
    agent: &ureq::Agent,
    url: &str,
    token: &str,
) -> Result<usize, String> {
    let db = state.db.clone();
    let entries = tokio::task::spawn_blocking(move || db.list_entries())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("banco: {e}"))?;
    let body = payload(token, &entries, timeutil::now_unix());
    let (agent, url) = (agent.clone(), url.to_owned());
    tokio::task::spawn_blocking(move || send(&agent, &url, &body))
        .await
        .map_err(|e| e.to_string())?
}

fn payload(token: &str, entries: &[Entry], now: i64) -> Value {
    let rows: Vec<Vec<String>> = entries.iter().map(admin::export_row).collect();
    json!({
        "token": token,
        "action": "replace_all",
        "generated_at": timeutil::format_br(now),
        "header": admin::EXPORT_HEADER,
        "rows": rows,
    })
}

#[derive(Deserialize)]
struct Reply {
    ok: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    rows: Option<usize>,
}

/// Apps Script answers a POST with a 302 to the result; ureq follows it as a
/// GET, the same way the script expects from browsers and curl.
fn send(agent: &ureq::Agent, url: &str, body: &Value) -> Result<usize, String> {
    let resp = agent
        .post(url)
        .set("Content-Type", "application/json")
        .send_json(body)
        .map_err(describe)?;
    let text = resp
        .into_string()
        .map_err(|e| format!("falha ao ler a resposta: {e}"))?;
    let reply: Reply = serde_json::from_str(&text).map_err(|_| {
        "a resposta não é JSON: confira se a implantação é \"App da Web\" com acesso \"Qualquer pessoa\""
            .to_owned()
    })?;
    if reply.ok {
        Ok(reply.rows.unwrap_or(0))
    } else {
        Err(format!(
            "o script recusou: {}",
            reply.error.unwrap_or_else(|| "sem detalhe".to_owned())
        ))
    }
}

/// Error text without the URL (the deployment address stays out of the logs).
fn describe(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(code, _) => format!("HTTP {code}"),
        ureq::Error::Transport(t) => match t.message() {
            Some(m) => format!("{}: {m}", t.kind()),
            None => t.kind().to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_carries_the_full_list_as_text_rows() {
        let entries = vec![
            Entry {
                id: 1,
                name: "Ana Teste".into(),
                phone: "81912340001".into(),
                numbers: vec![5, 12, 33],
                cotas: 2,
                created_at: 1_764_590_000,
            },
            Entry {
                id: 2,
                name: "Bia".into(),
                phone: "81912340002".into(),
                numbers: vec![1, 2, 3, 4, 5, 60],
                cotas: 1,
                created_at: 1_764_590_060,
            },
        ];
        let p = payload("segredo", &entries, 1_764_590_100);
        assert_eq!(p["token"], "segredo");
        assert_eq!(p["action"], "replace_all");
        assert_eq!(p["header"].as_array().unwrap().len(), 14);
        let rows = p["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        let first: Vec<&str> = rows[0]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(
            &first[..13],
            [
                "1",
                "Ana Teste",
                "(81) 91234-0001",
                "2",
                "R$ 100,00",
                "3",
                "05 12 33",
                "05",
                "12",
                "33",
                "",
                "",
                ""
            ]
        );
        assert_eq!(rows[1][12], "60");
    }

    #[test]
    fn disabled_mirror_ignores_changes() {
        let m = Mirror::new(false);
        m.changed();
        assert!(m.tx.is_none());
    }

    #[test]
    fn repeated_changes_collapse_into_one_pending_sync() {
        let m = Mirror::new(true);
        for _ in 0..5 {
            m.changed();
        }
        let mut rx = m.rx.lock().unwrap().take().unwrap();
        assert!(rx.try_recv().is_ok());
        assert!(rx.try_recv().is_err());
    }
}
