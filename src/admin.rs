//! Organizers' area, behind HTTP Basic auth: the list of entries (with
//! phones), deletion, and the CSV export of the full dataset.

use std::time::Duration;

use axum::{
    extract::{Path, Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{delete, get},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;

use crate::{
    assets,
    db::Entry,
    routes::{run_db, ApiError},
    timeutil, validate, Shared,
};

pub fn router(state: Shared) -> Router<Shared> {
    Router::new()
        .route("/admin", get(page))
        .route("/admin/", get(trailing_slash))
        .route("/admin/api/entries", get(list))
        .route("/admin/api/entries/{id}", delete(remove))
        .route("/admin/export.csv", get(export_csv))
        .route_layer(middleware::from_fn_with_state(state, require_admin))
}

async fn require_admin(State(state): State<Shared>, req: Request, next: Next) -> Response {
    let Some(password) = state.cfg.admin_password.as_deref() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "Área da organização desativada. Defina ADMIN_PASSWORD (ou ADMIN_PASSWORD_FILE) e reinicie o serviço.",
        )
            .into_response();
    };
    if credentials_match(req.headers(), &state.cfg.admin_user, password) {
        return next.run(req).await;
    }
    // Slows down password guessing without any bookkeeping.
    tokio::time::sleep(Duration::from_millis(600)).await;
    (
        StatusCode::UNAUTHORIZED,
        [(
            header::WWW_AUTHENTICATE,
            "Basic realm=\"Bolao - organizacao\", charset=\"UTF-8\"",
        )],
        "Acesso restrito à organização do bolão.",
    )
        .into_response()
}

fn credentials_match(headers: &HeaderMap, user: &str, password: &str) -> bool {
    let Some(value) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let Some((scheme, encoded)) = value.split_once(' ') else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("basic") {
        return false;
    }
    let Ok(decoded) = STANDARD.decode(encoded.trim()) else {
        return false;
    };
    let Ok(text) = String::from_utf8(decoded) else {
        return false;
    };
    let Some((u, p)) = text.split_once(':') else {
        return false;
    };
    // Non-short-circuiting `&`: compare both parts every time.
    constant_time_eq(u.as_bytes(), user.as_bytes())
        & constant_time_eq(p.as_bytes(), password.as_bytes())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn page(State(state): State<Shared>) -> Response {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Html(assets::render_admin(&state.cfg)),
    )
        .into_response()
}

/// Relative URLs on the admin page assume `/admin` (no trailing slash).
async fn trailing_slash() -> Response {
    (
        StatusCode::PERMANENT_REDIRECT,
        [(header::LOCATION, "../admin")],
    )
        .into_response()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AdminEntry {
    id: i64,
    name: String,
    phone: String,
    phone_display: String,
    numbers: Vec<u8>,
    cotas: u8,
    total_display: String,
    created_at: i64,
    created_display: String,
}

impl From<Entry> for AdminEntry {
    fn from(e: Entry) -> Self {
        Self {
            id: e.id,
            phone_display: validate::format_phone(&e.phone),
            created_display: timeutil::format_br(e.created_at),
            total_display: validate::format_brl_cotas(e.cotas),
            cotas: e.cotas,
            name: e.name,
            phone: e.phone,
            numbers: e.numbers,
            created_at: e.created_at,
        }
    }
}

async fn list(State(state): State<Shared>) -> Result<Response, ApiError> {
    let entries = run_db(&state.db, |db| db.list_entries()).await?;
    let out: Vec<AdminEntry> = entries.into_iter().map(AdminEntry::from).collect();
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(out)).into_response())
}

async fn remove(State(state): State<Shared>, Path(id): Path<i64>) -> Result<Response, ApiError> {
    if run_db(&state.db, move |db| db.delete_entry(id)).await? {
        log!("INFO", "participação #{id} excluída pela organização");
        state.sheets.changed();
        Ok(StatusCode::NO_CONTENT.into_response())
    } else {
        Err(ApiError::new(
            StatusCode::NOT_FOUND,
            None,
            "Participação não encontrada.",
        ))
    }
}

async fn export_csv(State(state): State<Shared>) -> Result<Response, ApiError> {
    let entries = run_db(&state.db, |db| db.list_entries()).await?;
    let filename = format!("bolao-megasena-{}.csv", timeutil::today_iso());
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8".to_owned()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
            (header::CACHE_CONTROL, "no-store".to_owned()),
        ],
        build_csv(&entries),
    )
        .into_response())
}

/// Columns of the exported dataset, shared by the CSV and the Google Sheet.
pub const EXPORT_HEADER: [&str; 14] = [
    "id",
    "nome",
    "celular",
    "cotas",
    "valor",
    "quantidade",
    "dezenas",
    "dezena_1",
    "dezena_2",
    "dezena_3",
    "dezena_4",
    "dezena_5",
    "dezena_6",
    "registrado_em",
];

/// One participation as display text, in `EXPORT_HEADER` order.
pub fn export_row(e: &Entry) -> Vec<String> {
    let nums: Vec<String> = e.numbers.iter().map(|n| format!("{n:02}")).collect();
    let mut cols = vec![
        e.id.to_string(),
        e.name.clone(),
        validate::format_phone(&e.phone),
        e.cotas.to_string(),
        validate::format_brl_cotas(e.cotas),
        e.numbers.len().to_string(),
        nums.join(" "),
    ];
    for i in 0..validate::MAX_PICKS {
        cols.push(nums.get(i).cloned().unwrap_or_default());
    }
    cols.push(timeutil::format_br(e.created_at));
    cols
}

/// `;`-separated with a UTF-8 BOM so Excel in pt-BR opens it correctly
/// (accents included) with a double click.
fn build_csv(entries: &[Entry]) -> String {
    let mut out = format!("\u{FEFF}{}\r\n", EXPORT_HEADER.join(";"));
    for e in entries {
        let cols: Vec<String> = export_row(e).iter().map(|c| csv_field(c)).collect();
        out.push_str(&cols.join(";"));
        out.push_str("\r\n");
    }
    out
}

fn csv_field(s: &str) -> String {
    if s.contains([';', '"', '\n', '\r']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn auth(raw: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Basic {}", STANDARD.encode(raw))).unwrap(),
        );
        h
    }

    #[test]
    fn basic_auth() {
        assert!(credentials_match(
            &auth("admin:s3gredo"),
            "admin",
            "s3gredo"
        ));
        assert!(credentials_match(
            &auth("admin:com:dois-pontos"),
            "admin",
            "com:dois-pontos"
        ));
        assert!(!credentials_match(
            &auth("admin:errada"),
            "admin",
            "s3gredo"
        ));
        assert!(!credentials_match(
            &auth("outro:s3gredo"),
            "admin",
            "s3gredo"
        ));
        assert!(!credentials_match(
            &auth("semdoispontos"),
            "admin",
            "s3gredo"
        ));
        assert!(!credentials_match(&HeaderMap::new(), "admin", "s3gredo"));
    }

    #[test]
    fn csv_export() {
        let entries = vec![
            Entry {
                id: 1,
                name: "Ana Souza".into(),
                phone: "81999998888".into(),
                numbers: vec![5, 12, 33],
                cotas: 2,
                created_at: 0,
            },
            Entry {
                id: 2,
                name: "Zé \"do; Bolão\"".into(),
                phone: "11987654321".into(),
                numbers: vec![60],
                cotas: 0,
                created_at: 0,
            },
        ];
        let csv = build_csv(&entries);
        let lines: Vec<&str> = csv.trim_start_matches('\u{FEFF}').lines().collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(
            lines[1],
            "1;Ana Souza;(81) 99999-8888;2;R$ 100,00;3;05 12 33;05;12;33;;;;31/12/1969 21:00"
        );
        assert!(lines[2]
            .starts_with("2;\"Zé \"\"do; Bolão\"\"\";(11) 98765-4321;0;R$ 0,00;1;60;60;;;;;;"));
    }
}
