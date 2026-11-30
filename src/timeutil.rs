//! Small date/time helpers. Recife is UTC-03:00 all year (no DST), so a
//! fixed offset is exact and we avoid pulling in a timezone database.

use std::time::{SystemTime, UNIX_EPOCH};

const RECIFE_OFFSET_SECS: i64 = -3 * 3600;

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Days since 1970-01-01 → (year, month, day). Howard Hinnant's algorithm.
pub fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = (if z >= 0 { z } else { z - 146_096 }) / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

struct Local {
    year: i64,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
}

fn recife(ts: i64) -> Local {
    let t = ts + RECIFE_OFFSET_SECS;
    let (year, month, day) = civil_from_days(t.div_euclid(86_400));
    let s = t.rem_euclid(86_400);
    Local {
        year,
        month,
        day,
        hour: (s / 3600) as u32,
        minute: (s % 3600 / 60) as u32,
        second: (s % 60) as u32,
    }
}

pub fn log_timestamp() -> String {
    let l = recife(now_unix());
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}-03:00",
        l.year, l.month, l.day, l.hour, l.minute, l.second
    )
}

/// "30/11/2026 14:32" in Recife time.
pub fn format_br(ts: i64) -> String {
    let l = recife(ts);
    format!(
        "{:02}/{:02}/{:04} {:02}:{:02}",
        l.day, l.month, l.year, l.hour, l.minute
    )
}

/// Today's date in Recife, "2026-11-30".
pub fn today_iso() -> String {
    let l = recife(now_unix());
    format!("{:04}-{:02}-{:02}", l.year, l.month, l.day)
}

/// First day of an N-year window ending today (Recife), e.g. 20 → "2006-11-30".
pub fn window_start_iso(years: i32) -> String {
    let l = recife(now_unix());
    window_start_from(l.year, l.month, l.day, years)
}

fn window_start_from(year: i64, month: u32, day: u32, years: i32) -> String {
    let y = year - i64::from(years);
    // 29 Feb doesn't exist in every year.
    let d = day.min(days_in_month(y, month));
    format!("{y:04}-{month:02}-{d:02}")
}

/// "29/11/2026" → "2026-11-29".
pub fn br_date_to_iso(s: &str) -> Option<String> {
    let mut parts = s.trim().split('/');
    let day: u32 = parts.next()?.parse().ok()?;
    let month: u32 = parts.next()?.parse().ok()?;
    let year: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1900..=9999).contains(&year) {
        return None;
    }
    if day == 0 || day > days_in_month(year, month) {
        return None;
    }
    Some(format!("{year:04}-{month:02}-{day:02}"))
}

/// (year, month, day) → days since 1970-01-01. Inverse of `civil_from_days`.
pub fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// "2026-12-20T23:59:59-03:00" → Unix seconds. Seconds are optional and the
/// offset may be "Z"; anything else is rejected.
pub fn parse_iso_datetime(s: &str) -> Option<i64> {
    let (date, rest) = s.trim().split_once('T')?;
    let mut d = date.split('-');
    let year: i64 = d.next()?.parse().ok()?;
    let month: u32 = d.next()?.parse().ok()?;
    let day: u32 = d.next()?.parse().ok()?;
    if d.next().is_some()
        || !(1..=12).contains(&month)
        || day == 0
        || day > days_in_month(year, month)
    {
        return None;
    }

    let (time, offset) = match rest.strip_suffix('Z') {
        Some(time) => (time, 0),
        None => {
            let at = rest.rfind(['+', '-'])?;
            let (time, off) = rest.split_at(at);
            let (oh, om) = off[1..].split_once(':')?;
            let (oh, om): (i64, i64) = (oh.parse().ok()?, om.parse().ok()?);
            if oh > 23 || om > 59 {
                return None;
            }
            let sign = if off.starts_with('-') { -1 } else { 1 };
            (time, sign * (oh * 3600 + om * 60))
        }
    };

    let mut t = time.split(':');
    let hour: i64 = t.next()?.parse().ok()?;
    let minute: i64 = t.next()?.parse().ok()?;
    let second: i64 = t.next().map_or(Some(0), |s| s.parse().ok())?;
    if t.next().is_some()
        || hour > 23
        || minute > 59
        || second > 59
        || hour < 0
        || minute < 0
        || second < 0
    {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second - offset)
}

fn is_leap(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}

fn days_in_month(y: i64, m: u32) -> u32 {
    match m {
        2 if is_leap(y) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(-1), (1969, 12, 31));
        assert_eq!(civil_from_days(19_723), (2024, 1, 1));
        assert_eq!(civil_from_days(20_000), (2024, 10, 4));
        assert_eq!(civil_from_days(11_016), (2000, 2, 29));
    }

    #[test]
    fn days_round_trip() {
        for days in [-1, 0, 11_016, 19_723, 20_788, 20_807] {
            let (y, m, d) = civil_from_days(days);
            assert_eq!(days_from_civil(y, m, d), days);
        }
    }

    #[test]
    fn iso_datetimes() {
        let deadline = parse_iso_datetime("2026-12-20T23:59:59-03:00").unwrap();
        assert_eq!(format_br(deadline), "20/12/2026 23:59");
        assert_eq!(parse_iso_datetime("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_datetime("1970-01-01T03:00-03:00"), Some(6 * 3600));
        assert_eq!(parse_iso_datetime("1970-01-01T01:30+01:30"), Some(0));
        assert_eq!(parse_iso_datetime("2026-12-20"), None);
        assert_eq!(parse_iso_datetime("2026-02-30T10:00:00Z"), None);
        assert_eq!(parse_iso_datetime("2026-12-20T24:00:00Z"), None);
        assert_eq!(parse_iso_datetime("2026-12-20T10:00:00"), None);
        assert_eq!(parse_iso_datetime("amanhã"), None);
    }

    #[test]
    fn recife_offset_crosses_midnight() {
        // 2026-12-01T02:00:00Z is still 30 Nov, 23:00 in Recife.
        let ts = 20_788 * 86_400 + 2 * 3600;
        assert_eq!(civil_from_days(20_788), (2026, 12, 1));
        assert_eq!(format_br(ts), "30/11/2026 23:00");
    }

    #[test]
    fn window_start() {
        assert_eq!(window_start_from(2026, 11, 30, 20), "2006-11-30");
        assert_eq!(window_start_from(2028, 2, 29, 1), "2027-02-28");
        assert_eq!(window_start_from(2028, 2, 29, 4), "2024-02-29");
    }

    #[test]
    fn brazilian_dates() {
        assert_eq!(br_date_to_iso("29/11/2026").as_deref(), Some("2026-11-29"));
        assert_eq!(
            br_date_to_iso(" 01/01/2007 ").as_deref(),
            Some("2007-01-01")
        );
        assert_eq!(br_date_to_iso("29/02/2024").as_deref(), Some("2024-02-29"));
        assert_eq!(br_date_to_iso("29/02/2023"), None);
        assert_eq!(br_date_to_iso("31/04/2026"), None);
        assert_eq!(br_date_to_iso("2026-11-29"), None);
        assert_eq!(br_date_to_iso(""), None);
    }
}
