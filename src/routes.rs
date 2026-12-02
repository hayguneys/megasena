//! Public routes: the page, the JSON API, static assets and the health probe.
//!
//! Every URL the page uses is relative, so the app works unchanged behind a
//! path prefix (Traefik strips `/megasena` before forwarding).

use std::{sync::Arc, time::Instant};

use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit, Path, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tower_http::compression::{
    predicate::{DefaultPredicate, NotForContentType, Predicate},
    CompressionLayer,
};

use crate::{
    admin, assets,
    db::{CreateOutcome, Db},
    timeutil, validate, Shared,
};

const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; \
                   font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; \
                   frame-ancestors 'none'; form-action 'self'";

pub fn router(state: Shared) -> Router {
    let compression = CompressionLayer::new()
        .compress_when(DefaultPredicate::new().and(NotForContentType::new("font/")));

    Router::new()
        .route("/", get(index))
        .route("/healthz", get(healthz))
        .route("/static/{*path}", get(static_file))
        .route("/api/state", get(api_state))
        .route("/api/history", get(api_history))
        .route("/api/entries", post(api_create_entry))
        .merge(admin::router(state.clone()))
        .fallback(not_found)
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn(security_headers))
        .layer(compression)
        .layer(middleware::from_fn(access_log))
        .with_state(state)
}

// ---------------------------------------------------------------------------
// Errors & helpers shared with the admin module
// ---------------------------------------------------------------------------

/// JSON error: `{"error": "...", "field": "name"|"phone"|"cotas"|"numbers"|null, ...}`.
pub struct ApiError {
    status: StatusCode,
    body: Value,
}

impl ApiError {
    pub fn new(status: StatusCode, field: Option<&str>, message: impl Into<String>) -> Self {
        Self {
            status,
            body: json!({ "error": message.into(), "field": field }),
        }
    }

    pub fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            None,
            "Erro interno. Tente novamente em instantes.",
        )
    }
}

impl From<validate::FieldError> for ApiError {
    fn from(e: validate::FieldError) -> Self {
        Self::new(StatusCode::UNPROCESSABLE_ENTITY, Some(e.field), e.message)
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        log!("ERROR", "banco de dados: {e}");
        Self::internal()
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(self.body)).into_response()
    }
}

/// Runs a blocking SQLite call off the async executor.
pub async fn run_db<T, F>(db: &Arc<Db>, f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce(&Db) -> rusqlite::Result<T> + Send + 'static,
{
    let db = db.clone();
    match tokio::task::spawn_blocking(move || f(&db)).await {
        Ok(result) => result.map_err(ApiError::from),
        Err(e) => {
            log!("ERROR", "tarefa de banco abortou: {e}");
            Err(ApiError::internal())
        }
    }
}

/// What everyone may see: how many people joined and how many chose each
/// number. Names and phones never leave the server through public routes.
#[derive(Serialize)]
pub struct PublicState {
    participants: i64,
    /// Index 0 is number 01.
    counts: Vec<u32>,
}

impl PublicState {
    /// Numbers chosen by at least one person.
    fn covered(&self) -> usize {
        self.counts.iter().filter(|&&c| c > 0).count()
    }
}

async fn public_state(state: &Shared) -> Result<PublicState, ApiError> {
    run_db(&state.db, |db| {
        Ok(PublicState {
            participants: db.participant_count()?,
            counts: db.pick_counts()?,
        })
    })
    .await
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async fn index(State(state): State<Shared>) -> Result<Response, ApiError> {
    let public = public_state(&state).await?;
    let (participants, covered) = (public.participants, public.covered());
    let initial = json!({
        "config": {
            "group": state.cfg.group_label,
            "drawAt": state.cfg.draw_at,
            "deadlineAt": state.cfg.deadline_at,
            "maxPicks": validate::MAX_PICKS,
            "maxNumber": validate::MAX_NUMBER,
            "maxCotas": validate::MAX_COTAS,
            "cotaCents": validate::COTA_CENTS,
        },
        "state": public,
        "history": &*state.stats(),
    });
    let html = assets::render_index(&state.cfg, &initial, participants, covered);
    Ok(([(header::CACHE_CONTROL, "no-store")], Html(html)).into_response())
}

async fn api_state(State(state): State<Shared>) -> Result<Response, ApiError> {
    let public = public_state(&state).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(public)).into_response())
}

async fn api_history(State(state): State<Shared>) -> Response {
    ([(header::CACHE_CONTROL, "no-cache")], Json(&*state.stats())).into_response()
}

#[derive(Deserialize)]
struct NewEntry {
    #[serde(default)]
    name: String,
    #[serde(default)]
    phone: String,
    #[serde(default)]
    numbers: Vec<i64>,
    /// Required; `None` when the dropdown was left blank.
    #[serde(default)]
    cotas: Option<i64>,
    /// Honeypot: invisible to people, bots tend to fill it.
    #[serde(default)]
    hp: String,
}

async fn api_create_entry(
    State(state): State<Shared>,
    payload: Result<Json<NewEntry>, JsonRejection>,
) -> Result<Response, ApiError> {
    let Json(input) = payload.map_err(|_| {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            None,
            "Não foi possível ler os dados enviados. Recarregue a página e tente de novo.",
        )
    })?;
    if !input.hp.is_empty() {
        log!("WARN", "envio descartado pelo honeypot");
        return Ok((StatusCode::CREATED, Json(json!({ "ok": true }))).into_response());
    }

    let now = timeutil::now_unix();
    if !state.cfg.registration_open(now) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            None,
            format!(
                "As inscrições terminaram em {}. Para qualquer ajuste, fale com a organização.",
                timeutil::format_br(state.cfg.deadline_ts)
            ),
        ));
    }

    let name = validate::normalize_name(&input.name)?;
    let phone = validate::normalize_phone(&input.phone)?;
    let cotas = validate::normalize_cotas(input.cotas)?;
    let numbers = validate::normalize_numbers(&input.numbers)?;

    let outcome = run_db(&state.db, move |db| {
        db.create_entry(&name, &phone, cotas, &numbers, now)
    })
    .await?;
    match outcome {
        CreateOutcome::Created(entry) => {
            // No names or phones in the logs (LGPD): id and count are enough.
            log!(
                "INFO",
                "participação #{} registrada ({} dezena(s), {} cota(s))",
                entry.id,
                entry.numbers.len(),
                entry.cotas
            );
            state.sheets.changed();
            let public = public_state(&state).await?;
            let body = json!({
                "ok": true,
                "entry": {
                    "name": entry.name,
                    "numbers": entry.numbers,
                    "cotas": entry.cotas,
                    "total": validate::format_brl_cotas(entry.cotas),
                },
                "state": public,
            });
            Ok((StatusCode::CREATED, Json(body)).into_response())
        }
        CreateOutcome::PhoneExists => Err(ApiError::new(
            StatusCode::CONFLICT,
            Some("phone"),
            "Este celular já registrou dezenas no bolão. Para mudar algo, fale com a organização.",
        )),
    }
}

async fn healthz(State(state): State<Shared>) -> Response {
    match run_db(&state.db, |db| db.participant_count()).await {
        Ok(_) => (StatusCode::OK, "ok").into_response(),
        Err(_) => (StatusCode::SERVICE_UNAVAILABLE, "banco indisponível").into_response(),
    }
}

async fn static_file(Path(path): Path<String>) -> Response {
    match assets::find(&path) {
        Some(asset) => (
            [
                (header::CONTENT_TYPE, asset.mime),
                (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
            ],
            asset.bytes,
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "não encontrado").into_response(),
    }
}

async fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        Html("<!doctype html><meta charset=\"utf-8\"><title>Página não encontrada</title><p>Página não encontrada.</p>"),
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

async fn security_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("same-origin"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CSP),
    );
    res
}

async fn access_log(req: Request, next: Next) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_owned();
    let started = Instant::now();
    let res = next.run(req).await;
    // Static files, health probes and the 15 s polling of open pages would
    // drown everything else; they're only logged when they fail.
    let routine = path.starts_with("/static/") || path == "/healthz" || path == "/api/state";
    if !routine || !res.status().is_success() {
        log!(
            "INFO",
            "{method} {path} -> {} ({} ms)",
            res.status().as_u16(),
            started.elapsed().as_millis()
        );
    }
    res
}
