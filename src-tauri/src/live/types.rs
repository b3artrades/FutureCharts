//! Core market data types. Prices are fixed-point integers (`Fixed`, 1e-9
//! units) parsed straight from the exchange's decimal strings, so price levels
//! are exact. Sizes and volumes are `f64` (`Size`): meme coins trade in the
//! billions per print and trillions a day, past what 1e-9 integers can hold.

use serde::Serialize;

/// Fixed-point value: 1 unit = 1e-9 (so 0.00000001 BTC and $0.01 are both exact).
pub type Fixed = i64;
pub const SCALE: i64 = 1_000_000_000;
const DECIMALS: usize = 9;

/// Parses a plain decimal string ("91234.56", "-0.00012", "5") into `Fixed`.
/// Rejects exponents, more than 9 decimals that aren't zero, and overflow.
pub fn parse_fixed(s: &str) -> Option<Fixed> {
    let s = s.trim();
    let (neg, body) = match s.as_bytes().first()? {
        b'-' => (true, &s[1..]),
        b'+' => (false, &s[1..]),
        _ => (false, s),
    };
    let (int, frac) = match body.find('.') {
        Some(i) => (&body[..i], &body[i + 1..]),
        None => (body, ""),
    };
    if int.is_empty() && frac.is_empty() {
        return None;
    }
    if !int.bytes().all(|b| b.is_ascii_digit()) || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut v: i64 = 0;
    for b in int.bytes() {
        v = v.checked_mul(10)?.checked_add((b - b'0') as i64)?;
    }
    v = v.checked_mul(SCALE)?;
    let fb = frac.as_bytes();
    let mut f: i64 = 0;
    for k in 0..DECIMALS {
        f = f * 10 + fb.get(k).map_or(0, |b| (b - b'0') as i64);
    }
    if fb.len() > DECIMALS && fb[DECIMALS..].iter().any(|&b| b != b'0') {
        return None;
    }
    v = v.checked_add(f)?;
    Some(if neg { -v } else { v })
}

/// Coins / contracts (f64: ample precision, and room for trillions).
pub type Size = f64;

/// Parses a size string ("0.00012", "1500000000"). Rejects non-numbers and negatives.
pub fn parse_size(s: &str) -> Option<Size> {
    let v: f64 = s.trim().parse().ok()?;
    (v.is_finite() && v >= 0.0).then_some(v)
}

pub fn fixed_to_f64(v: Fixed) -> f64 {
    (v / SCALE) as f64 + (v % SCALE) as f64 / SCALE as f64
}

/// Parses an RFC 3339 UTC timestamp ("2026-11-28T21:22:05.123456Z", or with a
/// "+hh:mm" offset) into unix nanoseconds.
pub fn parse_rfc3339_ns(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> { std::str::from_utf8(&b[r]).ok()?.parse().ok() };
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, mi, sec) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || sec > 60 {
        return None;
    }
    let mut i = 19;
    let mut nanos: i64 = 0;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let mut digits = 0;
        while i < b.len() && b[i].is_ascii_digit() {
            if digits < 9 {
                nanos = nanos * 10 + (b[i] - b'0') as i64;
            }
            digits += 1;
            i += 1;
        }
        for _ in digits.min(9)..9 {
            nanos *= 10;
        }
    }
    let offset = match b.get(i)? {
        b'Z' | b'z' => 0,
        sign @ (b'+' | b'-') => {
            if b.len() < i + 6 {
                return None;
            }
            let oh = num(i + 1..i + 3)?;
            let om = num(i + 4..i + 6)?;
            let o = oh * 3600 + om * 60;
            if *sign == b'+' {
                o
            } else {
                -o
            }
        }
        _ => return None,
    };
    let days = days_from_civil(y, mo, d);
    let secs = days * 86400 + h * 3600 + mi * 60 + sec - offset;
    Some(secs * 1_000_000_000 + nanos)
}

/// Unix nanoseconds as RFC 3339 UTC with nanoseconds ("2026-11-28T21:22:05.123456789Z").
pub fn fmt_rfc3339_ns(ns: i64) -> String {
    let secs = ns.div_euclid(1_000_000_000);
    let nanos = ns.rem_euclid(1_000_000_000);
    let days = secs.div_euclid(86400);
    let sod = secs.rem_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{nanos:09}Z", sod / 3600, sod % 3600 / 60, sod % 60)
}

/// (year, month, day) of a day number since 1970-01-01 (Howard Hinnant's algorithm).
pub fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// A JSON number as `Fixed`, exactly when it's written as a plain decimal.
pub fn json_fixed(v: &serde_json::Value) -> Option<Fixed> {
    match v {
        serde_json::Value::Number(n) => parse_fixed(&n.to_string()).or_else(|| n.as_f64().filter(|x| x.is_finite()).map(|x| (x * SCALE as f64).round() as Fixed)),
        serde_json::Value::String(s) => parse_fixed(s),
        _ => None,
    }
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Which side took liquidity (the aggressor).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Side {
    Buy,
    Sell,
}

impl Side {
    pub fn flip(self) -> Side {
        match self {
            Side::Buy => Side::Sell,
            Side::Sell => Side::Buy,
        }
    }
    /// +1 buy, -1 sell (the UI's convention).
    pub fn sign(side: Option<Side>) -> i8 {
        match side {
            Some(Side::Buy) => 1,
            Some(Side::Sell) => -1,
            None => 0,
        }
    }
}

/// One executed trade.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Trade {
    pub ts_ns: i64,
    pub px: Fixed,
    pub qty: Size,
    /// Aggressor side as the exchange reported it; None when unknown (auctions).
    pub side: Option<Side>,
    /// Exchange trade ID (increasing), 0 when the venue has none.
    pub id: u64,
}

/// Where a connection numbers its live trades from, for venues without increasing trade ids:
/// the clock in nanoseconds, so a later connection's numbers are always higher (the hub drops a
/// live trade whose id isn't above the last one it kept).
pub fn live_id_seed() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(1, |d| d.as_nanos() as u64)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BookSide {
    Bid,
    Ask,
}

/// A price level's new total size (not a delta). Size 0 removes the level.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LevelUpdate {
    pub side: BookSide,
    pub px: Fixed,
    pub qty: Size,
}

/// What a venue's parser turns a message into.
#[derive(Clone, Debug, PartialEq)]
pub enum MarketEvent {
    /// The whole book: replaces whatever was there.
    BookSnapshot { symbol: String, levels: Vec<LevelUpdate> },
    BookUpdate { symbol: String, levels: Vec<LevelUpdate> },
    /// Trades in time order. `backfill` marks trades the venue replays on
    /// subscribe (recent history), which may repeat ones already seen.
    Trades { symbol: String, trades: Vec<Trade>, backfill: bool },
    /// A message from the venue for the user (a rejected subscription…).
    Notice(String),
}

/// One-minute (or any interval) OHLCV candle from a venue's REST history.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Candle {
    /// Start, unix seconds.
    pub t: i64,
    pub open: Fixed,
    pub high: Fixed,
    pub low: Fixed,
    pub close: Fixed,
    pub volume: Size,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_parsing() {
        assert_eq!(parse_fixed("91234.56"), Some(91_234_560_000_000));
        assert_eq!(parse_fixed("0.00000001"), Some(10));
        assert_eq!(parse_fixed("-1.5"), Some(-1_500_000_000));
        assert_eq!(parse_fixed("5"), Some(5 * SCALE));
        assert_eq!(parse_fixed(".25"), Some(250_000_000));
        assert_eq!(parse_fixed("1.1000000000000"), Some(1_100_000_000));
        assert_eq!(parse_fixed("1.0000000001"), None);
        assert_eq!(parse_fixed("1e5"), None);
        assert_eq!(parse_fixed(""), None);
        assert_eq!(parse_fixed("."), None);
        assert_eq!(parse_fixed("99999999999999999999"), None);
        assert_eq!(fixed_to_f64(91_234_560_000_000), 91234.56);
        assert_eq!(fixed_to_f64(-1_500_000_000), -1.5);
        // Sizes: huge meme-coin prints fit.
        assert_eq!(parse_size("25000000000000"), Some(2.5e13));
        assert_eq!(parse_size("0.00000001"), Some(1e-8));
        assert_eq!(parse_size("-1"), None);
        assert_eq!(parse_size("abc"), None);
    }

    #[test]
    fn rfc3339() {
        assert_eq!(parse_rfc3339_ns("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339_ns("2026-11-28T00:00:00Z"), Some(1_795_824_000 * 1_000_000_000));
        assert_eq!(parse_rfc3339_ns("2026-11-28T00:00:01.5Z"), Some(1_795_824_001_500_000_000));
        assert_eq!(parse_rfc3339_ns("2023-02-09T20:19:35.39625135Z"), Some(1_675_973_975_396_251_350));
        assert_eq!(parse_rfc3339_ns("2026-11-28T01:00:00+01:00"), Some(1_795_824_000 * 1_000_000_000));
        assert_eq!(parse_rfc3339_ns("2026-11-28"), None);
        assert_eq!(parse_rfc3339_ns("2026-13-28T00:00:00Z"), None);
        for ns in [0, 1_795_824_001_500_000_000, 1_675_973_975_396_251_350, 951_782_400_000_000_007] {
            assert_eq!(parse_rfc3339_ns(&fmt_rfc3339_ns(ns)), Some(ns));
        }
        assert_eq!(fmt_rfc3339_ns(1_795_824_000 * 1_000_000_000), "2026-11-28T00:00:00.000000000Z");
        assert_eq!(json_fixed(&serde_json::json!(126.55)), Some(126_550_000_000));
        assert_eq!(json_fixed(&serde_json::json!(5)), Some(5 * SCALE));
        assert_eq!(json_fixed(&serde_json::json!("0.25")), Some(250_000_000));
    }
}
