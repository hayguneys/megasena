//! Mega-Sena draw history: the embedded dataset, the frequency statistics
//! behind the histogram, and the background sync with Caixa's public API.

use std::{sync::Arc, time::Duration};

use serde::{Deserialize, Serialize};

use crate::{db::Db, timeutil, validate::MAX_NUMBER, Shared};

/// Official results from contest 780 (12/07/2006) onwards, fetched from
/// Caixa's API. Columns: concurso,data,dezena1..dezena6.
const SEED_CSV: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/data/megasena_historico.csv"
));

const CAIXA_URL: &str = "https://servicebus2.caixa.gov.br/portaldeloterias/api/megasena/";
/// Upper bound on requests per sync round, to stay polite with Caixa.
const MAX_CONTESTS_PER_SYNC: i64 = 400;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Draw {
    pub contest: i64,
    /// "YYYY-MM-DD"
    pub date: String,
    /// Sorted ascending.
    pub numbers: [u8; 6],
}

pub fn seed_draws() -> Vec<Draw> {
    parse_csv(SEED_CSV)
}

/// Parses `concurso,data,d1..d6` lines; the header and malformed lines are skipped.
pub fn parse_csv(text: &str) -> Vec<Draw> {
    text.lines().filter_map(parse_csv_line).collect()
}

fn parse_csv_line(line: &str) -> Option<Draw> {
    let mut cols = line.trim().split(',');
    let contest: i64 = cols.next()?.trim().parse().ok()?;
    let date = cols.next()?.trim().to_owned();
    if date.len() != 10 {
        return None;
    }
    let mut numbers = [0u8; 6];
    for slot in &mut numbers {
        *slot = cols.next()?.trim().parse().ok()?;
    }
    numbers.sort_unstable();
    valid_numbers(&numbers).then_some(Draw {
        contest,
        date,
        numbers,
    })
}

/// Six distinct numbers in 1..=60 (expects a sorted array).
fn valid_numbers(n: &[u8; 6]) -> bool {
    n.iter().all(|&x| (1..=MAX_NUMBER).contains(&x)) && n.windows(2).all(|w| w[0] < w[1])
}

/// What the histogram shows. Field names are camelCase for the front-end.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub years: i32,
    /// First day of the window, "YYYY-MM-DD".
    pub since: String,
    /// Number of contests in the window.
    pub draws: usize,
    pub first_contest: Option<i64>,
    pub first_date: Option<String>,
    pub last_contest: Option<i64>,
    pub last_date: Option<String>,
    /// How many times each number was drawn; index 0 is number 01.
    pub frequencies: Vec<u32>,
    /// Expected count per number: draws × 6 / 60.
    pub mean: f64,
}

pub fn compute(draws: &[Draw], years: i32, since: String) -> Stats {
    let mut frequencies = vec![0u32; usize::from(MAX_NUMBER)];
    for d in draws {
        for &n in &d.numbers {
            frequencies[usize::from(n - 1)] += 1;
        }
    }
    let first = draws.first();
    let last = draws.last();
    Stats {
        years,
        since,
        draws: draws.len(),
        first_contest: first.map(|d| d.contest),
        first_date: first.map(|d| d.date.clone()),
        last_contest: last.map(|d| d.contest),
        last_date: last.map(|d| d.date.clone()),
        frequencies,
        mean: draws.len() as f64 * 6.0 / f64::from(MAX_NUMBER),
    }
}

/// Statistics for the last `years` years, as of today in Recife.
pub fn compute_window(db: &Db, years: i32) -> rusqlite::Result<Stats> {
    let since = timeutil::window_start_iso(years);
    let draws = db.draws_since(&since)?;
    Ok(compute(&draws, years, since))
}

// ---------------------------------------------------------------------------
// Caixa sync
// ---------------------------------------------------------------------------

/// The fields we need from Caixa's result JSON.
#[derive(Deserialize)]
struct CaixaResult {
    numero: i64,
    #[serde(rename = "dataApuracao")]
    data_apuracao: String,
    #[serde(rename = "listaDezenas")]
    lista_dezenas: Vec<String>,
}

impl CaixaResult {
    fn into_draw(self) -> Result<Draw, String> {
        let date = timeutil::br_date_to_iso(&self.data_apuracao).ok_or_else(|| {
            format!(
                "data inválida no concurso {}: {:?}",
                self.numero, self.data_apuracao
            )
        })?;
        let parsed: Vec<u8> = self
            .lista_dezenas
            .iter()
            .filter_map(|s| s.trim().parse().ok())
            .collect();
        let mut numbers: [u8; 6] = parsed
            .try_into()
            .map_err(|_| format!("dezenas inválidas no concurso {}", self.numero))?;
        numbers.sort_unstable();
        if !valid_numbers(&numbers) {
            return Err(format!(
                "dezenas fora do padrão no concurso {}",
                self.numero
            ));
        }
        Ok(Draw {
            contest: self.numero,
            date,
            numbers,
        })
    }
}

struct Caixa {
    agent: ureq::Agent,
}

impl Caixa {
    fn new() -> Self {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .user_agent(concat!("bolao-megasena/", env!("CARGO_PKG_VERSION")))
            .try_proxy_from_env(true)
            .build();
        Self { agent }
    }

    /// `None` fetches the latest contest.
    fn fetch(&self, contest: Option<i64>) -> Result<Draw, String> {
        let url = match contest {
            Some(n) => format!("{CAIXA_URL}{n}"),
            None => CAIXA_URL.to_owned(),
        };
        let result: CaixaResult = self
            .agent
            .get(&url)
            .set("Accept", "application/json")
            .call()
            .map_err(|e| e.to_string())?
            .into_json()
            .map_err(|e| format!("resposta inesperada: {e}"))?;
        result.into_draw()
    }
}

/// Fetches every contest newer than what we store. Stops at the first gap,
/// saving only a contiguous run, so the next round resumes where this stopped.
fn sync_once(db: &Db) -> Result<usize, String> {
    let caixa = Caixa::new();
    let latest = caixa.fetch(None)?;
    let local_max = db.max_contest().map_err(|e| e.to_string())?.unwrap_or(0);
    if latest.contest <= local_max {
        return Ok(0);
    }

    let first = (local_max + 1).max(latest.contest - MAX_CONTESTS_PER_SYNC + 1);
    let mut fetched = Vec::new();
    for n in first..latest.contest {
        match caixa.fetch(Some(n)) {
            Ok(draw) => fetched.push(draw),
            Err(e) => {
                log!(
                    "WARN",
                    "Caixa: concurso {n} indisponível agora ({e}); tento de novo na próxima rodada"
                );
                return save(db, &fetched);
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    fetched.push(latest);
    save(db, &fetched)
}

fn save(db: &Db, draws: &[Draw]) -> Result<usize, String> {
    if draws.is_empty() {
        return Ok(0);
    }
    db.insert_draws(draws).map_err(|e| e.to_string())
}

/// Every `sync_interval`: pull new draws (if enabled) and recompute the
/// window, which also slides the "last N years" start date forward.
pub fn spawn_refresher(state: Shared) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        loop {
            if state.cfg.sync_enabled {
                let db = state.db.clone();
                match tokio::task::spawn_blocking(move || sync_once(&db)).await {
                    Ok(Ok(0)) => log!("INFO", "Caixa: histórico em dia"),
                    Ok(Ok(n)) => log!("INFO", "Caixa: {n} concurso(s) novo(s) salvo(s)"),
                    Ok(Err(e)) => log!("WARN", "Caixa: sincronização falhou: {e}"),
                    Err(e) => log!("ERROR", "Caixa: tarefa de sincronização abortou: {e}"),
                }
            }
            refresh_stats(&state).await;
            tokio::time::sleep(state.cfg.sync_interval).await;
        }
    });
}

async fn refresh_stats(state: &Shared) {
    let db = state.db.clone();
    let years = state.cfg.history_years;
    match tokio::task::spawn_blocking(move || compute_window(&db, years)).await {
        Ok(Ok(stats)) => *state.stats.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(stats),
        Ok(Err(e)) => log!("ERROR", "falha ao recalcular o histórico: {e}"),
        Err(e) => log!("ERROR", "falha ao recalcular o histórico: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_dataset_is_complete_and_valid() {
        let draws = seed_draws();
        assert!(draws.len() >= 2313, "só {} concursos", draws.len());
        assert_eq!(draws[0].contest, 780);
        assert_eq!(draws[0].date, "2006-07-12");
        // contiguous, dated in order, all valid
        for w in draws.windows(2) {
            assert_eq!(w[1].contest, w[0].contest + 1);
            assert!(w[1].date >= w[0].date);
        }
        assert!(draws.iter().all(|d| valid_numbers(&d.numbers)));
    }

    #[test]
    fn csv_parsing_skips_bad_lines() {
        let text = "concurso,data,dezena1,dezena2,dezena3,dezena4,dezena5,dezena6\n\
                    10,2007-01-01,6,5,4,3,2,1\n\
                    11,2007-01-04,1,1,2,3,4,5\n\
                    12,2007-01-07,1,2,3,4,5,61\n\
                    13,2007-01-10,1,2,3\n";
        let draws = parse_csv(text);
        assert_eq!(draws.len(), 1);
        assert_eq!(draws[0].numbers, [1, 2, 3, 4, 5, 6]);
    }

    #[test]
    fn frequencies_and_mean() {
        let d = |c, nums| Draw {
            contest: c,
            date: "2020-01-01".into(),
            numbers: nums,
        };
        let stats = compute(
            &[d(1, [1, 2, 3, 4, 5, 6]), d(2, [1, 10, 20, 30, 40, 60])],
            20,
            "2006-11-30".into(),
        );
        assert_eq!(stats.draws, 2);
        assert_eq!(stats.frequencies.len(), 60);
        assert_eq!(stats.frequencies[0], 2);
        assert_eq!(stats.frequencies[59], 1);
        assert_eq!(stats.frequencies.iter().sum::<u32>(), 12);
        assert!((stats.mean - 0.2).abs() < 1e-9);
        assert_eq!(stats.first_contest, Some(1));
        assert_eq!(stats.last_contest, Some(2));
    }

    #[test]
    fn caixa_json_to_draw() {
        let json = r#"{"numero":3092,"dataApuracao":"29/11/2026","listaDezenas":["39","03","30","44","29","51"],"acumulado":true}"#;
        let draw = serde_json::from_str::<CaixaResult>(json)
            .unwrap()
            .into_draw()
            .unwrap();
        assert_eq!(
            draw,
            Draw {
                contest: 3092,
                date: "2026-11-29".into(),
                numbers: [3, 29, 30, 39, 44, 51]
            }
        );

        let bad = r#"{"numero":1,"dataApuracao":"29/11/2026","listaDezenas":["01","02"]}"#;
        assert!(serde_json::from_str::<CaixaResult>(bad)
            .unwrap()
            .into_draw()
            .is_err());
    }
}
