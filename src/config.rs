//! Runtime configuration, read once from environment variables.

use std::{path::PathBuf, time::Duration};

pub struct Config {
    /// TCP port to listen on (`PORT`, default 8080).
    pub port: u16,
    /// Where the SQLite database lives (`DATA_DIR`, default `./dados`).
    pub data_dir: PathBuf,
    /// Basic-auth user for /admin (`ADMIN_USER`, default `admin`).
    pub admin_user: String,
    /// Basic-auth password for /admin (`ADMIN_PASSWORD` or `ADMIN_PASSWORD_FILE`).
    /// When absent the admin area is disabled.
    pub admin_password: Option<String>,
    /// Size of the histogram window in years (`HISTORY_YEARS`, 1–20, default 20).
    pub history_years: i32,
    /// Fetch new draws from Caixa's API (`CAIXA_SYNC`, default true).
    pub sync_enabled: bool,
    /// How often to sync and recompute (`CAIXA_SYNC_HOURS`, default 6).
    pub sync_interval: Duration,
    /// Label shown in the first header tab (`BOLAO_GROUP`).
    pub group_label: String,
    /// Draw date/time, ISO 8601 with offset (`DRAW_AT`), shown in the header.
    pub draw_at: String,
    /// Last moment to register, ISO 8601 with offset (`DEADLINE_AT`). The page
    /// counts down to it, and after it the API refuses new entries.
    pub deadline_at: String,
    /// `deadline_at` as Unix seconds.
    pub deadline_ts: i64,
    /// Google Sheets mirror: the Apps Script web-app URL ending in `/exec`
    /// (`SHEETS_URL`) and its token (`SHEETS_TOKEN` or `SHEETS_TOKEN_FILE`).
    /// Both must be set to turn the mirror on.
    pub sheets: Option<SheetsConfig>,
}

pub struct SheetsConfig {
    pub url: String,
    pub token: String,
}

const DEFAULT_DEADLINE: &str = "2026-12-20T23:59:59-03:00";

impl Config {
    pub fn from_env() -> Self {
        let draw_at = var("DRAW_AT")
            .filter(|v| looks_like_iso_datetime(v))
            .unwrap_or_else(|| "2026-12-31T20:00:00-03:00".to_owned());

        let deadline_at = match var("DEADLINE_AT") {
            Some(v) if crate::timeutil::parse_iso_datetime(&v).is_some() => v,
            Some(v) => {
                log!(
                    "WARN",
                    "DEADLINE_AT inválido ({v:?}); usando {DEFAULT_DEADLINE}"
                );
                DEFAULT_DEADLINE.to_owned()
            }
            None => DEFAULT_DEADLINE.to_owned(),
        };
        let deadline_ts = crate::timeutil::parse_iso_datetime(&deadline_at).unwrap_or(i64::MAX);

        Self {
            port: parse("PORT", 8080),
            data_dir: PathBuf::from(var("DATA_DIR").unwrap_or_else(|| "dados".to_owned())),
            admin_user: var("ADMIN_USER").unwrap_or_else(|| "admin".to_owned()),
            admin_password: secret("ADMIN_PASSWORD"),
            // The embedded dataset starts in July 2006, so 20 years is the most it can back.
            history_years: parse::<i32>("HISTORY_YEARS", 20).clamp(1, 20),
            sync_enabled: flag("CAIXA_SYNC", true),
            sync_interval: Duration::from_secs(
                parse::<u64>("CAIXA_SYNC_HOURS", 6).clamp(1, 168) * 3600,
            ),
            group_label: var("BOLAO_GROUP").unwrap_or_else(|| "Bolão da equipe".to_owned()),
            draw_at,
            deadline_at,
            deadline_ts,
            sheets: sheets_config(),
        }
    }

    pub fn registration_open(&self, now: i64) -> bool {
        now <= self.deadline_ts
    }

    /// The draw's year, e.g. "2026" (DRAW_AT is validated to start with it).
    pub fn draw_year(&self) -> &str {
        &self.draw_at[..4]
    }
}

fn var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

fn parse<T: std::str::FromStr>(name: &str, default: T) -> T {
    var(name).and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn flag(name: &str, default: bool) -> bool {
    match var(name).map(|v| v.to_lowercase()).as_deref() {
        Some("1" | "true" | "yes" | "sim" | "on") => true,
        Some("0" | "false" | "no" | "nao" | "não" | "off") => false,
        _ => default,
    }
}

fn sheets_config() -> Option<SheetsConfig> {
    match (var("SHEETS_URL"), secret("SHEETS_TOKEN")) {
        (Some(url), Some(token)) if url.starts_with("https://") => {
            Some(SheetsConfig { url, token })
        }
        // Plain http only makes sense for a local test double.
        (Some(url), Some(token)) if url.starts_with("http://") => {
            log!(
                "WARN",
                "SHEETS_URL sem https: o token trafega aberto (use só em testes)"
            );
            Some(SheetsConfig { url, token })
        }
        (Some(_), Some(_)) => {
            log!(
                "WARN",
                "SHEETS_URL precisa começar com https://; planilha desligada"
            );
            None
        }
        (Some(_), None) => {
            log!(
                "WARN",
                "SHEETS_URL definido sem SHEETS_TOKEN; planilha desligada"
            );
            None
        }
        (None, Some(_)) => {
            log!(
                "WARN",
                "SHEETS_TOKEN definido sem SHEETS_URL; planilha desligada"
            );
            None
        }
        (None, None) => None,
    }
}

/// Reads `NAME_FILE` (Docker/Swarm secret) if set, otherwise `NAME`.
fn secret(name: &str) -> Option<String> {
    if let Some(path) = var(&format!("{name}_FILE")) {
        return match std::fs::read_to_string(&path) {
            Ok(content) => {
                Some(content.trim_end_matches(['\r', '\n']).to_owned()).filter(|s| !s.is_empty())
            }
            Err(e) => {
                log!("WARN", "não foi possível ler {name}_FILE ({path}): {e}");
                None
            }
        };
    }
    var(name)
}

fn looks_like_iso_datetime(v: &str) -> bool {
    let b = v.as_bytes();
    b.len() >= 16
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[7] == b'-'
        && b[10] == b'T'
}
