//! Kraken spot public market data (no account or API key): WebSocket v2
//! `book` (snapshot, then new size per level, with a CRC32 checksum of the top
//! 10 levels) and `trade` (the taker's side) over wss://ws.kraken.com/v2, plus
//! the public REST API for pairs, candles and past trades.
//!
//! - The checksum covers the numbers exactly as Kraken writes them ("0.00100000"
//!   hashes as "100000"), so prices and sizes are read as raw JSON text. A
//!   mismatch means the book went wrong: the connection starts over.
//! - Kraken only sends updates within the subscribed depth, so levels pushed
//!   past it are dropped here (and removed from the app's book too).
//! - Pair names differ between APIs: v2 says BTC/USD, REST says XBTUSD. The
//!   pair list keeps each pair's REST name; others are worked out from a table.

use super::conn::{BoxFut, Parser, ProductInfo, Resync, Venue};
use super::types::{parse_fixed, parse_rfc3339_ns, parse_size, BookSide, Candle, Fixed, LevelUpdate, MarketEvent, Side, Trade, SCALE};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const WS_URL: &str = "wss://ws.kraken.com/v2";
pub const REST_URL: &str = "https://api.kraken.com/0/public";
/// Book levels per side subscribed (Kraken allows 10, 25, 100, 500, 1000).
pub const DEPTH: usize = 1000;

/// Kraken's legacy asset codes and the standard ones WebSocket v2 uses.
const ASSET_CODES: &[(&str, &str)] = &[
    ("XXBT", "BTC"),
    ("XBT", "BTC"),
    ("XXDG", "DOGE"),
    ("XDG", "DOGE"),
    ("XETC", "ETC"),
    ("XETH", "ETH"),
    ("XLTC", "LTC"),
    ("XMLN", "MLN"),
    ("XREP", "REP"),
    ("XXLM", "XLM"),
    ("XXMR", "XMR"),
    ("XXRP", "XRP"),
    ("XZEC", "ZEC"),
    ("ZAUD", "AUD"),
    ("ZCAD", "CAD"),
    ("ZEUR", "EUR"),
    ("ZGBP", "GBP"),
    ("ZJPY", "JPY"),
    ("ZUSD", "USD"),
];

pub fn standard_code(code: &str) -> &str {
    ASSET_CODES.iter().find(|(k, _)| *k == code).map_or(code, |(_, s)| s)
}

/// REST "wsname" (XBT/USD) -> WebSocket v2 symbol (BTC/USD).
pub fn v2_symbol(wsname: &str) -> String {
    match wsname.split_once('/') {
        Some((b, q)) => format!("{}/{}", standard_code(b), standard_code(q)),
        None => wsname.to_string(),
    }
}

/// Best guess at a pair's REST name when the pair list hasn't loaded: BTC/USD -> XBTUSD.
pub fn guess_rest_pair(symbol: &str) -> String {
    let leg = |c: &str| match c {
        "BTC" => "XBT".to_string(),
        "DOGE" => "XDG".to_string(),
        other => other.to_string(),
    };
    match symbol.split_once('/') {
        Some((b, q)) => format!("{}{}", leg(b), leg(q)),
        None => symbol.replace('/', ""),
    }
}

pub struct Kraken {
    pub ws_url: String,
    pub rest_url: String,
    /// v2 symbol -> REST pair name, filled by `products`.
    rest_names: Arc<Mutex<HashMap<String, String>>>,
}

impl Default for Kraken {
    fn default() -> Self {
        Kraken { ws_url: WS_URL.into(), rest_url: REST_URL.into(), rest_names: Default::default() }
    }
}

impl Kraken {
    fn rest_pair(&self, symbol: &str) -> String {
        self.rest_names.lock().unwrap().get(symbol).cloned().unwrap_or_else(|| guess_rest_pair(symbol))
    }
}

pub(crate) fn frame(method: &str, channel: &str, symbols: &[String], extra: serde_json::Value) -> String {
    let mut params = serde_json::json!({ "channel": channel, "symbol": symbols });
    if let (Some(p), Some(e)) = (params.as_object_mut(), extra.as_object()) {
        for (k, v) in e {
            p.insert(k.clone(), v.clone());
        }
    }
    serde_json::json!({ "method": method, "params": params }).to_string()
}

impl Venue for Kraken {
    fn id(&self) -> &'static str {
        "kraken"
    }
    fn url(&self) -> String {
        self.ws_url.clone()
    }
    fn subscribe(&self, symbols: &[String]) -> Vec<String> {
        vec![
            frame("subscribe", "book", symbols, serde_json::json!({ "depth": DEPTH, "snapshot": true })),
            frame("subscribe", "trade", symbols, serde_json::json!({ "snapshot": true })),
        ]
    }
    fn unsubscribe(&self, symbols: &[String]) -> Vec<String> {
        vec![
            frame("unsubscribe", "book", symbols, serde_json::json!({ "depth": DEPTH })),
            frame("unsubscribe", "trade", symbols, serde_json::json!({})),
        ]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Box::new(KrakenParser::new(DEPTH))
    }
    fn history(&self, symbol: String, granularity: u32, end: Option<i64>, _count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        let url = format!("{}/OHLC?pair={}&interval={}", self.rest_url, self.rest_pair(&symbol), granularity / 60);
        Box::pin(async move {
            // Kraken serves only its 720 most recent candles per size: nothing older exists.
            let body = get(&url, "Kraken history").await?;
            let mut c = parse_ohlc(&body)?;
            if let Some(e) = end {
                c.retain(|k| k.t < e);
            }
            Ok(c)
        })
    }
    fn candle_sizes(&self) -> Vec<u32> {
        // 1, 5, 15, 30, 60, 240 minutes and 1 day (weekly and 15-day bars are built from days).
        vec![60, 300, 900, 1800, 3600, 14400, 86400]
    }
    fn pages_forward(&self) -> bool {
        true
    }
    fn trades_after(&self, symbol: String, since_ns: i64) -> BoxFut<Result<(Vec<Trade>, i64), String>> {
        let url = format!("{}/Trades?pair={}&since={}&count=1000", self.rest_url, self.rest_pair(&symbol), since_ns.max(0));
        Box::pin(async move {
            let body = get(&url, "Kraken trades").await?;
            parse_trades(&body)
        })
    }
    fn page_pause(&self) -> Duration {
        // Kraken's bulk-history guide suggests 100-200 ms between Trades calls; a bit more for margin
        // (throttled calls are retried).
        Duration::from_millis(350)
    }
    fn products(&self) -> BoxFut<Result<Vec<ProductInfo>, String>> {
        let base = self.rest_url.clone();
        let names = self.rest_names.clone();
        Box::pin(async move {
            let (pairs_url, ticker_url) = (format!("{base}/AssetPairs"), format!("{base}/Ticker"));
            let (pairs, ticker) = tokio::join!(get(&pairs_url, "Kraken pairs"), get(&ticker_url, "Kraken tickers"));
            let (list, rest) = parse_products(&pairs?, ticker.ok().as_deref())?;
            *names.lock().unwrap() = rest;
            Ok(list)
        })
    }
}

async fn get(url: &str, what: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent(concat!("FutureCharts/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    let mut tries = 0;
    loop {
        let resp = client.get(url).send().await.map_err(|e| format!("{what}: {e}"))?;
        let status = resp.status();
        let body = resp.text().await.map_err(|e| format!("{what}: {e}"))?;
        // Kraken reports rate limits inside a 200 response ("EGeneral:Too many requests").
        let limited = status.as_u16() == 429 || body.contains("Too many requests");
        if limited && tries < 5 {
            tries += 1;
            tokio::time::sleep(Duration::from_millis(1500 * tries)).await;
            continue;
        }
        if !status.is_success() {
            return Err(format!("{what}: HTTP {status}: {}", body.chars().take(200).collect::<String>()));
        }
        return Ok(body);
    }
}

/// Kraken REST wraps results: {"error": [...], "result": {...}}.
#[derive(Deserialize)]
struct Envelope<T> {
    #[serde(default)]
    error: Vec<String>,
    result: Option<T>,
}

fn unwrap<T>(e: Envelope<T>) -> Result<T, String> {
    if !e.error.is_empty() {
        return Err(e.error.join("; "));
    }
    e.result.ok_or_else(|| "empty response".to_string())
}

fn num(v: &serde_json::Value) -> Option<f64> {
    match v {
        serde_json::Value::String(s) => s.parse().ok(),
        serde_json::Value::Number(n) => n.as_f64(),
        _ => None,
    }
}

/// A price from text, exact when it is a plain decimal.
fn price_of(s: &str) -> Option<Fixed> {
    parse_fixed(s).or_else(|| s.trim().parse::<f64>().ok().filter(|v| v.is_finite()).map(|v| (v * SCALE as f64).round() as Fixed))
}

/// OHLC: {"result": {"<pair>": [[time, open, high, low, close, vwap, volume, count], ...], "last": n}}.
pub fn parse_ohlc(body: &str) -> Result<Vec<Candle>, String> {
    let env: Envelope<serde_json::Map<String, serde_json::Value>> = serde_json::from_str(body).map_err(|e| format!("unreadable candles: {e}"))?;
    let result = unwrap(env)?;
    let rows = result.iter().find(|(k, _)| *k != "last").and_then(|(_, v)| v.as_array()).ok_or("no candles")?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let a = r.as_array().ok_or("bad candle")?;
        let s = |i: usize| a.get(i).and_then(|v| v.as_str()).ok_or("bad candle");
        out.push(Candle {
            t: a.first().and_then(|v| v.as_i64()).ok_or("bad candle time")?,
            open: price_of(s(1)?).ok_or("bad open")?,
            high: price_of(s(2)?).ok_or("bad high")?,
            low: price_of(s(3)?).ok_or("bad low")?,
            close: price_of(s(4)?).ok_or("bad close")?,
            volume: parse_size(s(6)?).ok_or("bad volume")?,
        });
    }
    // The last candle is the one still forming; keep it (live trades continue it).
    out.sort_by_key(|c| c.t);
    Ok(out)
}

/// Trades: {"result": {"<pair>": [[price, volume, time, "b"/"s", "m"/"l", misc, trade_id], ...], "last": "<ns>"}}.
/// The side is the taker's. Returns the trades and the `since` for the next page.
pub fn parse_trades(body: &str) -> Result<(Vec<Trade>, i64), String> {
    let env: Envelope<serde_json::Map<String, serde_json::Value>> = serde_json::from_str(body).map_err(|e| format!("unreadable trades: {e}"))?;
    let result = unwrap(env)?;
    let last = result.get("last").and_then(|v| v.as_str().and_then(|s| s.parse().ok()).or_else(|| v.as_i64())).ok_or("no cursor")?;
    let rows = result.iter().find(|(k, _)| *k != "last").and_then(|(_, v)| v.as_array()).ok_or("no trades")?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let a = r.as_array().ok_or("bad trade")?;
        let side = match a.get(3).and_then(|v| v.as_str()) {
            Some("b") => Some(Side::Buy),
            Some("s") => Some(Side::Sell),
            _ => None,
        };
        let t = a.get(2).and_then(num).ok_or("bad trade time")?;
        out.push(Trade {
            ts_ns: (t * 1e9).round() as i64,
            px: price_of(a.first().and_then(|v| v.as_str()).ok_or("bad price")?).ok_or("bad price")?,
            qty: parse_size(a.get(1).and_then(|v| v.as_str()).ok_or("bad size")?).ok_or("bad size")?,
            side,
            id: a.get(6).and_then(|v| v.as_u64()).unwrap_or(0),
        });
    }
    Ok((out, last))
}

/// AssetPairs (+ Ticker for 24h volume) -> tradable pairs, most traded first, and v2 symbol -> REST name.
pub fn parse_products(pairs: &str, ticker: Option<&str>) -> Result<(Vec<ProductInfo>, HashMap<String, String>), String> {
    let env: Envelope<serde_json::Map<String, serde_json::Value>> = serde_json::from_str(pairs).map_err(|e| format!("unreadable pairs: {e}"))?;
    let pairs = unwrap(env)?;
    let tick: serde_json::Map<String, serde_json::Value> = ticker
        .and_then(|t| serde_json::from_str::<Envelope<serde_json::Map<String, serde_json::Value>>>(t).ok())
        .and_then(|e| unwrap(e).ok())
        .unwrap_or_default();
    let mut out = Vec::new();
    let mut names = HashMap::new();
    for (key, p) in &pairs {
        let Some(ws) = p.get("wsname").and_then(|v| v.as_str()) else { continue };
        let alt = p.get("altname").and_then(|v| v.as_str()).unwrap_or(key);
        if alt.ends_with(".d") || p.get("status").and_then(|v| v.as_str()).is_some_and(|s| s != "online") {
            continue;
        }
        let symbol = v2_symbol(ws);
        let step = p.get("tick_size").and_then(num).filter(|v| *v > 0.0).or_else(|| p.get("pair_decimals").and_then(|v| v.as_i64()).map(|d| 10f64.powi(-(d as i32))));
        let Some(step) = step else { continue };
        let t = tick.get(key);
        let last = t.and_then(|t| t.get("c")).and_then(|c| c.get(0)).and_then(num).unwrap_or(0.0);
        let vol = t.and_then(|t| t.get("v")).and_then(|c| c.get(1)).and_then(num).unwrap_or(0.0);
        let (b, q) = symbol.split_once('/').unwrap_or((&symbol, ""));
        names.insert(symbol.clone(), alt.to_string());
        out.push(ProductInfo { symbol: symbol.clone(), base: b.to_string(), quote: q.to_string(), tick: step, price: last, volume_24h: last * vol, ..Default::default() });
    }
    // Rank by 24h volume in USD where the quote is a dollar; others by their own quote (rough).
    out.sort_by(|a, b| b.volume_24h.total_cmp(&a.volume_24h));
    Ok((out, names))
}

// ---------------------------------------------------------------- WebSocket v2

#[derive(Deserialize)]
struct WsMsg<'a> {
    #[serde(default)]
    channel: Option<&'a str>,
    #[serde(default, rename = "type")]
    kind: Option<&'a str>,
    #[serde(default, borrow)]
    data: Option<&'a RawValue>,
    #[serde(default)]
    method: Option<&'a str>,
    #[serde(default)]
    success: Option<bool>,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Deserialize)]
struct BookItem<'a> {
    symbol: String,
    #[serde(default, borrow)]
    bids: Vec<RawLevel<'a>>,
    #[serde(default, borrow)]
    asks: Vec<RawLevel<'a>>,
    /// Missing: nothing to check against.
    #[serde(default)]
    checksum: Option<u32>,
}

#[derive(Deserialize)]
struct RawLevel<'a> {
    #[serde(borrow)]
    price: &'a RawValue,
    #[serde(borrow)]
    qty: &'a RawValue,
}

#[derive(Deserialize)]
struct WsTrade<'a> {
    symbol: String,
    side: &'a str,
    #[serde(borrow)]
    price: &'a RawValue,
    #[serde(borrow)]
    qty: &'a RawValue,
    trade_id: u64,
    timestamp: &'a str,
}

/// One side of a pair's book as Kraken wrote it (for the checksum).
#[derive(Default)]
struct RawSide {
    levels: BTreeMap<Fixed, (String, String)>,
}

#[derive(Default)]
struct RawBook {
    bids: RawSide,
    asks: RawSide,
}

/// The checksum string piece for a number: decimal point removed, leading zeros stripped.
fn ck_part(raw: &str, out: &mut String) {
    let start = out.len();
    for c in raw.chars() {
        if c == '.' || (out.len() == start && c == '0') {
            continue;
        }
        out.push(c);
    }
    if out.len() == start {
        out.push('0');
    }
}

/// IEEE CRC32 (the zlib one).
pub fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

impl RawBook {
    /// CRC32 of the top 10 asks (low to high) then the top 10 bids (high to low).
    fn checksum(&self) -> u32 {
        let mut s = String::with_capacity(400);
        for (p, q) in self.asks.levels.values().take(10) {
            ck_part(p, &mut s);
            ck_part(q, &mut s);
        }
        for (p, q) in self.bids.levels.values().rev().take(10) {
            ck_part(p, &mut s);
            ck_part(q, &mut s);
        }
        crc32(s.as_bytes())
    }
}

/// Checksum safety valve for feeds whose checksum isn't proven yet (Kraken's
/// derivatives book on the new Unified WebSocket): after `LIMIT` misses in a row
/// without a single match, checking stops instead of reconnecting forever.
#[derive(Default)]
pub struct ChecksumGuard {
    fails: std::sync::atomic::AtomicU32,
    matched: std::sync::atomic::AtomicBool,
    off: std::sync::atomic::AtomicBool,
}

impl ChecksumGuard {
    pub const LIMIT: u32 = 3;
    pub fn is_off(&self) -> bool {
        self.off.load(std::sync::atomic::Ordering::Relaxed)
    }
}

pub struct KrakenParser {
    depth: usize,
    books: HashMap<String, RawBook>,
    guard: Option<Arc<ChecksumGuard>>,
}

impl KrakenParser {
    pub fn new(depth: usize) -> Self {
        KrakenParser { depth, books: HashMap::new(), guard: None }
    }

    /// A parser that stops checking checksums if they never match (see `ChecksumGuard`).
    pub fn guarded(depth: usize, guard: Arc<ChecksumGuard>) -> Self {
        KrakenParser { depth, books: HashMap::new(), guard: Some(guard) }
    }

    fn book(&mut self, snapshot: bool, item: BookItem) -> Result<MarketEvent, Resync> {
        let depth = self.depth;
        let book = self.books.entry(item.symbol.clone()).or_default();
        if snapshot {
            *book = RawBook::default();
        }
        let mut levels = Vec::with_capacity(item.bids.len() + item.asks.len());
        for (side, list) in [(BookSide::Bid, &item.bids), (BookSide::Ask, &item.asks)] {
            let raw = match side {
                BookSide::Bid => &mut book.bids,
                BookSide::Ask => &mut book.asks,
            };
            for l in list {
                let (ptxt, qtxt) = (l.price.get(), l.qty.get());
                let px = price_of(ptxt).ok_or_else(|| Resync(format!("unreadable price {ptxt}")))?;
                let qty = parse_size(qtxt).ok_or_else(|| Resync(format!("unreadable size {qtxt}")))?;
                if qty == 0.0 {
                    raw.levels.remove(&px);
                } else {
                    raw.levels.insert(px, (ptxt.to_string(), qtxt.to_string()));
                }
                levels.push(LevelUpdate { side, px, qty });
            }
        }
        // Levels pushed past the subscribed depth get no removal from Kraken: drop them here.
        while book.bids.levels.len() > depth {
            let (px, _) = book.bids.levels.pop_first().unwrap();
            levels.push(LevelUpdate { side: BookSide::Bid, px, qty: 0.0 });
        }
        while book.asks.levels.len() > depth {
            let (px, _) = book.asks.levels.pop_last().unwrap();
            levels.push(LevelUpdate { side: BookSide::Ask, px, qty: 0.0 });
        }
        use std::sync::atomic::Ordering::Relaxed;
        let ours = book.checksum();
        let checked = item.checksum.is_some() && self.guard.as_ref().is_none_or(|g| !g.is_off());
        let theirs = item.checksum.unwrap_or(ours);
        if checked && ours != theirs {
            if let Some(g) = &self.guard {
                if !g.matched.load(Relaxed) && g.fails.fetch_add(1, Relaxed) + 1 >= ChecksumGuard::LIMIT {
                    // Never matched: the format differs from spot's. Trust the feed rather than loop.
                    g.off.store(true, Relaxed);
                    return Err(Resync(format!("{} book checksum never matches: no longer checked", item.symbol)));
                }
            }
            return Err(Resync(format!("{} book checksum {ours} != {theirs}", item.symbol)));
        }
        if checked {
            if let Some(g) = &self.guard {
                g.matched.store(true, Relaxed);
                g.fails.store(0, Relaxed);
            }
        }
        Ok(if snapshot { MarketEvent::BookSnapshot { symbol: item.symbol, levels } } else { MarketEvent::BookUpdate { symbol: item.symbol, levels } })
    }
}

impl Parser for KrakenParser {
    fn parse(&mut self, text: &str) -> Result<Vec<MarketEvent>, Resync> {
        let m: WsMsg = serde_json::from_str(text).map_err(|e| Resync(format!("unreadable message: {e}")))?;
        // Subscription replies: report failures (a bad symbol), ignore the rest.
        if m.method.is_some() {
            if m.success == Some(false) {
                return Ok(vec![MarketEvent::Notice(m.error.unwrap_or_else(|| "subscription failed".into()))]);
            }
            return Ok(vec![]);
        }
        let snapshot = m.kind == Some("snapshot");
        let Some(data) = m.data else { return Ok(vec![]) };
        let mut out = Vec::new();
        match m.channel {
            Some("book") => {
                let items: Vec<BookItem> = serde_json::from_str(data.get()).map_err(|e| Resync(format!("unreadable book: {e}")))?;
                for item in items {
                    out.push(self.book(snapshot, item)?);
                }
            }
            Some("trade") => {
                let list: Vec<WsTrade> = serde_json::from_str(data.get()).map_err(|e| Resync(format!("unreadable trades: {e}")))?;
                let mut by: Vec<(String, Vec<Trade>)> = Vec::new();
                for t in list {
                    let side = match t.side {
                        "buy" => Some(Side::Buy),
                        "sell" => Some(Side::Sell),
                        _ => None,
                    };
                    let tr = Trade {
                        ts_ns: parse_rfc3339_ns(t.timestamp).ok_or_else(|| Resync("bad trade time".into()))?,
                        px: price_of(t.price.get()).ok_or_else(|| Resync("bad trade price".into()))?,
                        qty: parse_size(t.qty.get()).ok_or_else(|| Resync("bad trade size".into()))?,
                        side,
                        id: t.trade_id,
                    };
                    match by.iter_mut().find(|(s, _)| *s == t.symbol) {
                        Some((_, v)) => v.push(tr),
                        None => by.push((t.symbol, vec![tr])),
                    }
                }
                for (symbol, mut trades) in by {
                    trades.sort_by_key(|t| (t.ts_ns, t.id));
                    out.push(MarketEvent::Trades { symbol, trades, backfill: snapshot });
                }
            }
            // heartbeat, status: traffic only.
            _ => {}
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Kraken's documented checksum example (BTC/USD, 10 levels a side).
    const SNAPSHOT: &str = r#"{"channel":"book","type":"snapshot","data":[{"symbol":"BTC/USD",
        "bids":[{"price":45283.5,"qty":0.10000000},{"price":45283.4,"qty":1.54582015},{"price":45282.1,"qty":0.10000000},{"price":45281.0,"qty":0.10000000},{"price":45280.3,"qty":1.54592586},
                {"price":45279.0,"qty":0.07990000},{"price":45277.6,"qty":0.03310103},{"price":45277.5,"qty":0.30000000},{"price":45277.3,"qty":1.54602737},{"price":45276.6,"qty":0.15445238}],
        "asks":[{"price":45285.2,"qty":0.00100000},{"price":45286.4,"qty":1.54571953},{"price":45286.6,"qty":1.54571109},{"price":45289.6,"qty":1.54560911},{"price":45290.2,"qty":0.15890660},
                {"price":45291.8,"qty":1.54553491},{"price":45294.7,"qty":0.04454749},{"price":45296.1,"qty":0.35380000},{"price":45297.5,"qty":0.09945542},{"price":45299.5,"qty":0.18772827}],
        "checksum":3310070434,"timestamp":"2023-10-06T17:35:55.440295Z"}]}"#;

    #[test]
    fn crc32_and_parts() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        let mut s = String::new();
        ck_part("0.00100000", &mut s);
        ck_part("45285.2", &mut s);
        ck_part("0.0", &mut s);
        assert_eq!(s, "1000004528520");
    }

    #[test]
    fn documented_checksum_then_update_then_mismatch() {
        let mut p = KrakenParser::new(10);
        let ev = p.parse(SNAPSHOT).unwrap();
        let MarketEvent::BookSnapshot { symbol, levels } = &ev[0] else { panic!("{ev:?}") };
        assert_eq!(symbol, "BTC/USD");
        assert_eq!(levels.len(), 20);
        assert_eq!(levels[0], LevelUpdate { side: BookSide::Bid, px: 45_283_500_000_000, qty: 0.1 });
        // The documented follow-up update: bid 45283.5 to 0.2.
        let upd = r#"{"channel":"book","type":"update","data":[{"symbol":"BTC/USD","bids":[{"price":45283.5,"qty":0.20000000}],"asks":[],"checksum":38355977,"timestamp":"2023-10-06T17:35:55.440295Z"}]}"#;
        assert!(matches!(&p.parse(upd).unwrap()[0], MarketEvent::BookUpdate { levels, .. } if levels[0].qty == 0.2));
        // A wrong checksum asks for a resync.
        let bad = upd.replace("0.20000000", "0.30000000");
        assert!(p.parse(&bad).unwrap_err().0.contains("checksum"));
    }

    #[test]
    fn truncates_to_depth() {
        let mut p = KrakenParser::new(10);
        p.parse(SNAPSHOT).unwrap();
        // A new best bid pushes the 10th bid (45276.6) out of a 10-deep book; the checksum covers the new top 10.
        let mut book = RawBook::default();
        for (px, q) in [("45284.0", "1.00000000"), ("45283.5", "0.10000000"), ("45283.4", "1.54582015"), ("45282.1", "0.10000000"), ("45281.0", "0.10000000"), ("45280.3", "1.54592586"), ("45279.0", "0.07990000"), ("45277.6", "0.03310103"), ("45277.5", "0.30000000"), ("45277.3", "1.54602737")] {
            book.bids.levels.insert(parse_fixed(px).unwrap(), (px.into(), q.into()));
        }
        for (px, q) in [("45285.2", "0.00100000"), ("45286.4", "1.54571953"), ("45286.6", "1.54571109"), ("45289.6", "1.54560911"), ("45290.2", "0.15890660"), ("45291.8", "1.54553491"), ("45294.7", "0.04454749"), ("45296.1", "0.35380000"), ("45297.5", "0.09945542"), ("45299.5", "0.18772827")] {
            book.asks.levels.insert(parse_fixed(px).unwrap(), (px.into(), q.into()));
        }
        let ck = book.checksum();
        let upd = format!(r#"{{"channel":"book","type":"update","data":[{{"symbol":"BTC/USD","bids":[{{"price":45284.0,"qty":1.00000000}}],"asks":[],"checksum":{ck},"timestamp":"2023-10-06T17:35:56Z"}}]}}"#);
        let ev = p.parse(&upd).unwrap();
        let MarketEvent::BookUpdate { levels, .. } = &ev[0] else { panic!() };
        // The new level, then the removal of the one that fell out of depth.
        assert_eq!(levels.len(), 2);
        assert_eq!(levels[1], LevelUpdate { side: BookSide::Bid, px: 45_276_600_000_000, qty: 0.0 });
    }

    #[test]
    fn trades_and_replies() {
        let mut p = KrakenParser::new(10);
        let msg = r#"{"channel":"trade","type":"update","data":[{"symbol":"MATIC/USD","side":"sell","price":0.5117,"qty":40.0,"ord_type":"market","trade_id":4665906,"timestamp":"2023-09-25T07:49:37.708706Z"}]}"#;
        let ev = p.parse(msg).unwrap();
        let MarketEvent::Trades { symbol, trades, backfill } = &ev[0] else { panic!() };
        assert_eq!((symbol.as_str(), *backfill), ("MATIC/USD", false));
        // Kraken reports the taker's side.
        assert_eq!(trades[0].side, Some(Side::Sell));
        assert_eq!((trades[0].px, trades[0].qty, trades[0].id), (511_700_000, 40.0, 4665906));
        assert!(p.parse(r#"{"channel":"heartbeat"}"#).unwrap().is_empty());
        assert!(p.parse(r#"{"method":"subscribe","success":true,"result":{"channel":"book"}}"#).unwrap().is_empty());
        assert_eq!(p.parse(r#"{"method":"subscribe","success":false,"error":"Currency pair not supported XXX/USD"}"#).unwrap(), vec![MarketEvent::Notice("Currency pair not supported XXX/USD".into())]);
    }

    #[test]
    fn rest_parsing() {
        let ohlc = r#"{"error":[],"result":{"XBTUSDT":[[1762777020,"106038.2","106040.0","106030.1","106038.2","106035.0","0.51234567",12],[1762777080,"106038.2","106038.2","106038.2","106038.3","0.0","0.00000000",0]],"last":1762777080}}"#;
        let c = parse_ohlc(ohlc).unwrap();
        assert_eq!(c.len(), 2);
        assert_eq!((c[0].t, c[0].high, c[0].volume), (1762777020, 106_040_000_000_000, 0.51234567));
        let trades = r#"{"error":[],"result":{"XBTUSDT":[["105433.60000","0.00027625",1762795433.9717445,"b","l","",10218208],["105410.10000","0.00005000",1762795457.8467374,"s","m","",10218209]],"last":"1762795457846737400"}}"#;
        let (t, next) = parse_trades(trades).unwrap();
        assert_eq!(next, 1_762_795_457_846_737_400);
        assert_eq!((t[0].side, t[1].side, t[1].id), (Some(Side::Buy), Some(Side::Sell), 10218209));
        assert!((t[0].ts_ns - 1_762_795_433_971_744_500).abs() < 1_000);
        assert!(parse_trades(r#"{"error":["EGeneral:Invalid arguments"]}"#).unwrap_err().contains("Invalid"));
        let pairs = r#"{"error":[],"result":{
            "XXBTZUSD":{"altname":"XBTUSD","wsname":"XBT/USD","base":"XXBT","quote":"ZUSD","pair_decimals":1,"tick_size":"0.1","status":"online"},
            "XDGUSD":{"altname":"XDGUSD","wsname":"XDG/USD","base":"XXDG","quote":"ZUSD","pair_decimals":7,"status":"online"},
            "XETHZUSD.d":{"altname":"XETHZUSD.d","wsname":"ETH/USD","pair_decimals":2,"status":"online"},
            "OLDUSD":{"altname":"OLDUSD","wsname":"OLD/USD","pair_decimals":2,"status":"delisted"}}}"#;
        let ticker = r#"{"error":[],"result":{"XXBTZUSD":{"c":["91000.0","0.1"],"v":["10","2000"]},"XDGUSD":{"c":["0.16","5"],"v":["1","50000000"]}}}"#;
        let (list, names) = parse_products(pairs, Some(ticker)).unwrap();
        assert_eq!(list.iter().map(|p| p.symbol.as_str()).collect::<Vec<_>>(), ["BTC/USD", "DOGE/USD"]);
        assert_eq!((list[0].tick, list[1].tick), (0.1, 1e-7));
        assert_eq!(names["BTC/USD"], "XBTUSD");
        assert_eq!(guess_rest_pair("BTC/USD"), "XBTUSD");
        assert_eq!(guess_rest_pair("SOL/USD"), "SOLUSD");
    }
}
