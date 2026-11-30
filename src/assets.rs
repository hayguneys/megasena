//! Static files embedded in the binary, plus the two HTML templates.

use std::sync::OnceLock;

use crate::{config::Config, validate::MAX_NUMBER};

pub struct Asset {
    pub path: &'static str,
    pub mime: &'static str,
    pub bytes: &'static [u8],
}

macro_rules! asset {
    ($path:literal, $mime:literal) => {
        Asset {
            path: $path,
            mime: $mime,
            bytes: include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/static/", $path)),
        }
    };
}

static ASSETS: &[Asset] = &[
    asset!("theme/cor-recife.css", "text/css; charset=utf-8"),
    asset!("app.css", "text/css; charset=utf-8"),
    asset!("app.js", "text/javascript; charset=utf-8"),
    asset!("admin.js", "text/javascript; charset=utf-8"),
    asset!("vendor/chart.umd.js", "text/javascript; charset=utf-8"),
    asset!(
        "fonts/plus-jakarta-sans-latin-wght-normal.woff2",
        "font/woff2"
    ),
    asset!("fonts/jetbrains-mono-latin-wght-normal.woff2", "font/woff2"),
    asset!("favicon.svg", "image/svg+xml"),
];

const INDEX_HTML: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/static/index.html"));
const ADMIN_HTML: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/static/admin.html"));

pub fn find(path: &str) -> Option<&'static Asset> {
    ASSETS.iter().find(|a| a.path == path)
}

/// Content hash of everything we serve; appended as `?v=` so browsers can
/// cache assets forever and still pick up a new deploy immediately.
pub fn version() -> &'static str {
    static VERSION: OnceLock<String> = OnceLock::new();
    VERSION.get_or_init(|| {
        let mut hash = 0xcbf2_9ce4_8422_2325_u64; // FNV-1a
        for bytes in ASSETS
            .iter()
            .map(|a| a.bytes)
            .chain([INDEX_HTML.as_bytes(), ADMIN_HTML.as_bytes()])
        {
            for &b in bytes {
                hash ^= u64::from(b);
                hash = hash.wrapping_mul(0x0100_0000_01b3);
            }
        }
        format!("{:012x}", hash >> 16)
    })
}

/// Fills the public page template. `initial` is embedded as JSON so the page
/// renders complete on first paint, without an extra round trip.
pub fn render_index(
    cfg: &Config,
    initial: &serde_json::Value,
    participants: i64,
    covered: usize,
) -> String {
    INDEX_HTML
        .replace("{{V}}", version())
        .replace("{{ANO}}", cfg.draw_year())
        .replace("{{GRUPO}}", &html_escape(&cfg.group_label))
        .replace("{{PARTICIPANTES}}", &participants.to_string())
        .replace(
            "{{COBERTAS}}",
            &covered.min(usize::from(MAX_NUMBER)).to_string(),
        )
        .replace("{{ESTADO}}", &script_safe_json(initial))
}

pub fn render_admin(cfg: &Config) -> String {
    ADMIN_HTML
        .replace("{{V}}", version())
        .replace("{{ANO}}", cfg.draw_year())
        .replace("{{GRUPO}}", &html_escape(&cfg.group_label))
}

/// JSON that can't close the surrounding `<script>` element.
fn script_safe_json(value: &serde_json::Value) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "{}".to_owned())
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
}

pub fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_cannot_break_out_of_script() {
        let v = serde_json::json!({ "x": "</script><script>alert(1)</script>&" });
        let s = script_safe_json(&v);
        assert!(!s.contains('<') && !s.contains('>') && !s.contains('&'));
        let back: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(back, v);
    }

    #[test]
    fn escaping() {
        assert_eq!(
            html_escape(r#"<a href="x">Tom & 'Jerry'</a>"#),
            "&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/a&gt;"
        );
    }

    #[test]
    fn every_asset_is_present() {
        for a in ASSETS {
            assert!(!a.bytes.is_empty(), "{} vazio", a.path);
        }
        assert!(find("app.js").is_some());
        assert!(find("../Cargo.toml").is_none());
        assert_eq!(version().len(), 12);
    }
}
