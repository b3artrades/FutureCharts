//! Binance spot public market data through Binance's market-data-only hosts,
//! which work from the US (binance.com's main API doesn't): no account or key.
//!
//! - Live (wss://data-stream.binance.vision/ws): `<symbol>@depth@100ms` (book
//!   changes) and `<symbol>@aggTrade` (`m` = the buyer was the maker, so the
//!   taker sold).
//! - Book: the stream carries only changes, so the starting book comes from
//!   REST (`/api/v3/depth`, 5000 levels a side), synced the way Binance
//!   documents it: changes are buffered while the snapshot loads, changes
//!   the snapshot already contains (u <= lastUpdateId) are dropped, and from
//!   then on each change must start right after the last one (U = last u + 1),
//!   otherwise the book starts over.
//! - History (https://data-api.binance.vision): klines (1000 a page, the pages
//!   fetched at once) and aggregate trades for footprint (ids are consecutive,
//!   so 12 pages of 1000 go out at once). The weight Binance reports on each
//!   reply is watched: near the per-minute limit, requests wait for the next minute.
//! - Symbols are Binance's own ("BTCUSDT").

use super::conn::{BoxFut, Parser, ProductInfo, Resync, TradesPage, Venue};
use super::types::{parse_fixed, parse_size, BookSide, Candle, LevelUpdate, MarketEvent, Side, Trade};
use serde::Deserialize;
use std::collections::HashMap;
use std::time::Duration;

pub const WS_URL: &str = "wss://data-stream.binance.vision/ws";
pub const REST_URL: &str = "https://data-api.binance.vision/api/v3";
/// Levels per side in the starting book (weight 250 per request).
pub const SNAPSHOT_DEPTH: usize = 5000;
/// Past-trade pages fetched at once (1000 trades each).
const PAGES: u64 = 12;
const PAGE_IDS: u64 = PAGES * 1000;
/// Request weight used this minute (Binance reports it on every reply); past this, wait for the next minute.
static USED_WEIGHT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
const WEIGHT_CEILING: u64 = 4800;
/// Changes kept while a snapshot loads (about 50 s at 100 ms).
const MAX_BUFFER: usize = 500;

pub struct Binance {
    pub ws_url: String,
    pub rest_url: String,
}

impl Default for Binance {
    fn default() -> Self {
        Binance { ws_url: WS_URL.into(), rest_url: REST_URL.into() }
    }
}

fn streams(symbols: &[String]) -> Vec<String> {
    symbols.iter().flat_map(|s| {
        let l = s.to_ascii_lowercase();
        [format!("{l}@depth@100ms"), format!("{l}@aggTrade")]
    }).collect()
}

fn frame(method: &str, symbols: &[String]) -> String {
    serde_json::json!({ "method": method, "params": streams(symbols), "id": 1 }).to_string()
}

const INTERVALS: &[(u32, &str)] = &[
    (60, "1m"),
    (180, "3m"),
    (300, "5m"),
    (900, "15m"),
    (1800, "30m"),
    (3600, "1h"),
    (7200, "2h"),
    (14400, "4h"),
    (21600, "6h"),
    (28800, "8h"),
    (43200, "12h"),
    (86400, "1d"),
];

impl Venue for Binance {
    fn id(&self) -> &'static str {
        "binance"
    }
    fn url(&self) -> String {
        self.ws_url.clone()
    }
    fn subscribe(&self, symbols: &[String]) -> Vec<String> {
        vec![frame("SUBSCRIBE", symbols)]
    }
    fn unsubscribe(&self, symbols: &[String]) -> Vec<String> {
        vec![frame("UNSUBSCRIBE", symbols)]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Box::new(BinanceParser::default())
    }
    fn rest_book(&self, symbol: String) -> Option<BoxFut<Result<String, String>>> {
        let url = format!("{}/depth?symbol={symbol}&limit={SNAPSHOT_DEPTH}", self.rest_url);
        Some(Box::pin(async move { get(&url, "Binance book").await }))
    }
    fn candle_sizes(&self) -> Vec<u32> {
        INTERVALS.iter().map(|i| i.0).collect()
    }
    fn history(&self, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        let base = self.rest_url.clone();
        Box::pin(async move {
            let interval = INTERVALS.iter().find(|i| i.0 == granularity).map(|i| i.1).ok_or_else(|| format!("Binance has no {granularity}s candles"))?;
            let g = granularity as i64;
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
            // End (exclusive) on a candle boundary; the forming candle is included when there's no end.
            let end_s = end.unwrap_or(now + g).div_euclid(g) * g;
            let pages = (count.max(1) as i64 + 999) / 1000;
            // All the 1000-candle windows at once (before a pair listed they just come back empty).
            let reqs = (0..pages).map(|k| {
                let to = end_s - k * 1000 * g;
                let from = to - 1000 * g;
                let url = format!("{base}/klines?symbol={symbol}&interval={interval}&limit=1000&startTime={}&endTime={}", from * 1000, to * 1000 - 1);
                async move { get(&url, "Binance candles").await.and_then(|b| parse_klines(&b)) }
            });
            let mut out = Vec::new();
            for r in futures_util::future::join_all(reqs).await {
                out.extend(r?);
            }
            out.sort_by_key(|c| c.t);
            out.dedup_by_key(|c| c.t);
            Ok(out)
        })
    }
    fn trades_page(&self, symbol: String, cursor: Option<u64>) -> BoxFut<TradesPage> {
        let base = self.rest_url.clone();
        Box::pin(async move {
            let Some(from) = cursor else {
                // The newest page: its first id tells where the earlier pages are.
                let page = parse_agg_trades(&get(&format!("{base}/aggTrades?symbol={symbol}&limit=1000"), "Binance trades").await?)?;
                let next = page.iter().map(|t| t.id).min().filter(|&f| f > 0).map(|f| f.saturating_sub(PAGE_IDS));
                return Ok((page, next));
            };
            // Ids are consecutive: fetch the PAGES pages below the last batch at once.
            let reqs = (0..PAGES).map(|k| {
                let url = format!("{base}/aggTrades?symbol={symbol}&fromId={}&limit=1000", from + k * 1000);
                async move { get(&url, "Binance trades").await.and_then(|b| parse_agg_trades(&b)) }
            });
            let mut all = Vec::with_capacity(PAGE_IDS as usize);
            for r in futures_util::future::join_all(reqs).await {
                all.extend(r?);
            }
            all.sort_by_key(|t| t.id);
            all.dedup_by_key(|t| t.id);
            let next = (from > 0).then(|| from.saturating_sub(PAGE_IDS));
            Ok((all, next))
        })
    }
    fn page_pause(&self) -> Duration {
        // PAGES requests (weight 4 each) per batch, one batch every 600 ms from start to start:
        // 20 a second (4800 weight a minute), under the 6000-a-minute limit.
        Duration::from_millis(600)
    }
    fn products(&self) -> BoxFut<Result<Vec<ProductInfo>, String>> {
        let base = self.rest_url.clone();
        Box::pin(async move {
            let (iu, tu) = (format!("{base}/exchangeInfo?permissions=SPOT&symbolStatus=TRADING"), format!("{base}/ticker/24hr"));
            let (info, tick) = tokio::join!(get(&iu, "Binance pairs"), get(&tu, "Binance tickers"));
            parse_products(&info?, &tick.unwrap_or_default())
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
        // Near the minute's weight limit: wait for the next minute rather than get blocked.
        if USED_WEIGHT.load(std::sync::atomic::Ordering::Relaxed) > WEIGHT_CEILING {
            let sec = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            tokio::time::sleep(Duration::from_secs(61 - sec % 60)).await;
            USED_WEIGHT.store(0, std::sync::atomic::Ordering::Relaxed);
        }
        let resp = client.get(url).send().await.map_err(|e| format!("{what}: {e}"))?;
        if let Some(w) = resp.headers().get("x-mbx-used-weight-1m").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok()) {
            USED_WEIGHT.store(w, std::sync::atomic::Ordering::Relaxed);
        }
        let status = resp.status();
        let body = resp.text().await.map_err(|e| format!("{what}: {e}"))?;
        // 429: slow down (418 means banned for a while: don't keep knocking).
        if status.as_u16() == 429 && tries < 4 {
            tries += 1;
            tokio::time::sleep(Duration::from_millis(2000 * tries)).await;
            continue;
        }
        if !status.is_success() {
            return Err(format!("{what}: HTTP {status}: {}", body.chars().take(200).collect::<String>()));
        }
        return Ok(body);
    }
}

fn level(pair: &[String; 2], side: BookSide) -> Result<LevelUpdate, Resync> {
    Ok(LevelUpdate {
        side,
        px: parse_fixed(&pair[0]).ok_or_else(|| Resync(format!("bad price {}", pair[0])))?,
        qty: parse_size(&pair[1]).ok_or_else(|| Resync(format!("bad size {}", pair[1])))?,
    })
}

#[derive(Deserialize)]
struct DepthUpdate {
    s: String,
    #[serde(rename = "U")]
    first: u64,
    u: u64,
    #[serde(default)]
    b: Vec<[String; 2]>,
    #[serde(default)]
    a: Vec<[String; 2]>,
}

#[derive(Deserialize)]
struct AggTrade {
    s: String,
    a: u64,
    p: String,
    q: String,
    #[serde(rename = "T")]
    time: i64,
    m: bool,
}

#[derive(Deserialize)]
struct Snapshot {
    #[serde(rename = "lastUpdateId")]
    last: u64,
    bids: Vec<[String; 2]>,
    asks: Vec<[String; 2]>,
}

enum BookSync {
    /// Waiting for the REST snapshot: changes are kept.
    Pending(Vec<DepthUpdate>),
    /// In step: the id of the last change applied.
    Live(u64),
}

#[derive(Default)]
pub struct BinanceParser {
    books: HashMap<String, BookSync>,
}

impl BinanceParser {
    /// Applies a change to a synced book (None: already in the book).
    fn apply(last: &mut u64, d: DepthUpdate) -> Result<Option<MarketEvent>, Resync> {
        if d.u <= *last {
            return Ok(None);
        }
        if d.first > *last + 1 {
            return Err(Resync(format!("{} book gap: {} after {}", d.s, d.first, *last)));
        }
        *last = d.u;
        let mut levels = Vec::with_capacity(d.b.len() + d.a.len());
        for b in &d.b {
            levels.push(level(b, BookSide::Bid)?);
        }
        for a in &d.a {
            levels.push(level(a, BookSide::Ask)?);
        }
        Ok(Some(MarketEvent::BookUpdate { symbol: d.s, levels }))
    }
}

impl Parser for BinanceParser {
    fn parse(&mut self, text: &str) -> Result<Vec<MarketEvent>, Resync> {
        let v: serde_json::Value = serde_json::from_str(text).map_err(|e| Resync(format!("unreadable message: {e}")))?;
        // Replies to SUBSCRIBE ({"result":null,"id":1}) or errors.
        if let Some(err) = v.get("error") {
            let msg = err.get("msg").and_then(|m| m.as_str()).unwrap_or("error");
            return Ok(vec![MarketEvent::Notice(format!("Binance: {msg}"))]);
        }
        let mut out = Vec::new();
        match v.get("e").and_then(|e| e.as_str()) {
            Some("depthUpdate") => {
                let d: DepthUpdate = serde_json::from_value(v).map_err(|e| Resync(format!("unreadable book change: {e}")))?;
                match self.books.entry(d.s.clone()).or_insert_with(|| BookSync::Pending(Vec::new())) {
                    BookSync::Pending(buf) => {
                        if buf.len() >= MAX_BUFFER {
                            return Err(Resync(format!("{} book snapshot took too long", d.s)));
                        }
                        buf.push(d);
                    }
                    BookSync::Live(last) => {
                        if let Some(e) = Self::apply(last, d)? {
                            out.push(e);
                        }
                    }
                }
            }
            Some("aggTrade") => {
                let t: AggTrade = serde_json::from_value(v).map_err(|e| Resync(format!("unreadable trade: {e}")))?;
                let trade = Trade {
                    ts_ns: t.time * 1_000_000,
                    px: parse_fixed(&t.p).ok_or_else(|| Resync("bad trade price".into()))?,
                    qty: parse_size(&t.q).ok_or_else(|| Resync("bad trade size".into()))?,
                    // The buyer was the maker: the taker sold.
                    side: Some(if t.m { Side::Sell } else { Side::Buy }),
                    id: t.a,
                };
                out.push(MarketEvent::Trades { symbol: t.s, trades: vec![trade], backfill: false });
            }
            _ => {}
        }
        Ok(out)
    }

    fn book_snapshot(&mut self, symbol: &str, body: &str) -> Result<Vec<MarketEvent>, Resync> {
        let snap: Snapshot = serde_json::from_str(body).map_err(|e| Resync(format!("unreadable book snapshot: {e}")))?;
        let buffered = match self.books.remove(symbol) {
            Some(BookSync::Pending(buf)) => buf,
            // Already live (a late duplicate): keep the book as it is.
            Some(live @ BookSync::Live(_)) => {
                self.books.insert(symbol.to_string(), live);
                return Ok(vec![]);
            }
            None => Vec::new(),
        };
        // The snapshot must reach the changes it missed: the first one it doesn't contain has to follow it.
        if let Some(first_new) = buffered.iter().find(|d| d.u > snap.last) {
            if first_new.first > snap.last + 1 {
                return Err(Resync(format!("{symbol} book snapshot older than the stream")));
            }
        }
        let mut levels = Vec::with_capacity(snap.bids.len() + snap.asks.len());
        for b in &snap.bids {
            levels.push(level(b, BookSide::Bid)?);
        }
        for a in &snap.asks {
            levels.push(level(a, BookSide::Ask)?);
        }
        let mut out = vec![MarketEvent::BookSnapshot { symbol: symbol.to_string(), levels }];
        let mut last = snap.last;
        for d in buffered {
            if let Some(e) = Self::apply(&mut last, d)? {
                out.push(e);
            }
        }
        self.books.insert(symbol.to_string(), BookSync::Live(last));
        Ok(out)
    }
}

/// klines: [[open ms, "o", "h", "l", "c", "volume", close ms, ...], ...].
pub fn parse_klines(body: &str) -> Result<Vec<Candle>, String> {
    let rows: Vec<Vec<serde_json::Value>> = serde_json::from_str(body).map_err(|e| format!("unreadable candles: {e}"))?;
    let s = |v: &serde_json::Value| v.as_str().map(String::from).unwrap_or_else(|| v.to_string());
    rows.iter()
        .map(|r| {
            if r.len() < 6 {
                return Err("short candle".to_string());
            }
            Ok(Candle {
                t: r[0].as_i64().ok_or("bad candle time")? / 1000,
                open: parse_fixed(&s(&r[1])).ok_or("bad open")?,
                high: parse_fixed(&s(&r[2])).ok_or("bad high")?,
                low: parse_fixed(&s(&r[3])).ok_or("bad low")?,
                close: parse_fixed(&s(&r[4])).ok_or("bad close")?,
                volume: parse_size(&s(&r[5])).ok_or("bad volume")?,
            })
        })
        .collect()
}

#[derive(Deserialize)]
struct RestAgg {
    a: u64,
    p: String,
    q: String,
    #[serde(rename = "T")]
    time: i64,
    m: bool,
}

/// aggTrades page (oldest first).
pub fn parse_agg_trades(body: &str) -> Result<Vec<Trade>, String> {
    let list: Vec<RestAgg> = serde_json::from_str(body).map_err(|e| format!("unreadable trades: {e}"))?;
    list.iter()
        .map(|t| {
            Ok(Trade {
                ts_ns: t.time * 1_000_000,
                px: parse_fixed(&t.p).ok_or("bad trade price")?,
                qty: parse_size(&t.q).ok_or("bad trade size")?,
                side: Some(if t.m { Side::Sell } else { Side::Buy }),
                id: t.a,
            })
        })
        .collect()
}

/// exchangeInfo + 24h tickers -> spot pairs trading now, most traded (in dollars) first.
pub fn parse_products(info: &str, tickers: &str) -> Result<Vec<ProductInfo>, String> {
    let v: serde_json::Value = serde_json::from_str(info).map_err(|e| format!("unreadable pairs: {e}"))?;
    let list = v.get("symbols").and_then(|s| s.as_array()).ok_or("no pairs")?;
    let t: serde_json::Value = serde_json::from_str(tickers).unwrap_or_default();
    let num = |x: Option<&serde_json::Value>| x.and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok()).filter(|f| f.is_finite()).unwrap_or(0.0);
    let mut tk: HashMap<&str, (f64, f64)> = HashMap::new();
    for x in t.as_array().into_iter().flatten() {
        if let Some(s) = x.get("symbol").and_then(|s| s.as_str()) {
            tk.insert(s, (num(x.get("lastPrice")), num(x.get("quoteVolume"))));
        }
    }
    // Dollar value of a quote asset (USDT pairs as the reference).
    let usd = |q: &str| -> f64 {
        match q {
            "USDT" | "USDC" | "FDUSD" | "TUSD" | "USD" | "DAI" | "USDP" => 1.0,
            _ => tk.get(format!("{q}USDT").as_str()).map(|x| x.0).unwrap_or(0.0),
        }
    };
    let mut out = Vec::new();
    for s in list {
        let Some(symbol) = s.get("symbol").and_then(|x| x.as_str()) else { continue };
        if s.get("status").and_then(|x| x.as_str()) != Some("TRADING") || s.get("isSpotTradingAllowed").and_then(|x| x.as_bool()) == Some(false) {
            continue;
        }
        let base = s.get("baseAsset").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let quote = s.get("quoteAsset").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let tick = s
            .get("filters")
            .and_then(|f| f.as_array())
            .and_then(|f| f.iter().find(|x| x.get("filterType").and_then(|t| t.as_str()) == Some("PRICE_FILTER")))
            .map(|f| num(f.get("tickSize")))
            .unwrap_or(0.0);
        if tick <= 0.0 || base.is_empty() {
            continue;
        }
        let (price, qv) = tk.get(symbol).copied().unwrap_or((0.0, 0.0));
        out.push(ProductInfo { symbol: symbol.to_string(), base, quote: quote.clone(), tick, price, volume_24h: qv * usd(&quote), contract: Some("spot".into()), ..Default::default() });
    }
    out.sort_by(|a, b| b.volume_24h.total_cmp(&a.volume_24h));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn upd(first: u64, u: u64, bid: &str) -> String {
        format!(r#"{{"e":"depthUpdate","E":1,"s":"BTCUSDT","U":{first},"u":{u},"b":[["{bid}","1.5"]],"a":[]}}"#)
    }
    const SNAP: &str = r#"{"lastUpdateId":100,"bids":[["91000.00","2.0"],["90999.99","1.0"]],"asks":[["91000.01","3.0"]]}"#;

    #[test]
    fn frames() {
        let f = Binance::default().subscribe(&["BTCUSDT".into()]);
        assert_eq!(f, vec![r#"{"id":1,"method":"SUBSCRIBE","params":["btcusdt@depth@100ms","btcusdt@aggTrade"]}"#.to_string()]);
    }

    #[test]
    fn book_syncs_to_snapshot_like_binance_documents() {
        let mut p = BinanceParser::default();
        // Buffered before the snapshot: one already in it, one straddling it, one after.
        assert!(p.parse(&upd(95, 99, "1")).unwrap().is_empty());
        assert!(p.parse(&upd(100, 102, "2")).unwrap().is_empty());
        assert!(p.parse(&upd(103, 105, "3")).unwrap().is_empty());
        let ev = p.book_snapshot("BTCUSDT", SNAP).unwrap();
        assert!(matches!(&ev[0], MarketEvent::BookSnapshot { levels, .. } if levels.len() == 3));
        // 95..99 dropped (in the snapshot), 100..102 and 103..105 applied.
        assert_eq!(ev.len(), 3);
        // In step from here...
        assert_eq!(p.parse(&upd(106, 110, "4")).unwrap().len(), 1);
        // ...and a skipped id restarts the book.
        assert!(p.parse(&upd(112, 115, "5")).unwrap_err().0.contains("gap"));
    }

    #[test]
    fn snapshot_too_old_restarts() {
        let mut p = BinanceParser::default();
        p.parse(&upd(150, 160, "1")).unwrap();
        assert!(p.book_snapshot("BTCUSDT", SNAP).unwrap_err().0.contains("older"));
        // No buffered changes yet: the first one after must reach the snapshot.
        let mut q = BinanceParser::default();
        assert_eq!(q.book_snapshot("BTCUSDT", SNAP).unwrap().len(), 1);
        assert_eq!(q.parse(&upd(99, 101, "2")).unwrap().len(), 1);
    }

    #[test]
    fn trades_and_rest() {
        let mut p = BinanceParser::default();
        let ev = p.parse(r#"{"e":"aggTrade","E":1,"s":"BTCUSDT","a":777,"p":"91000.10","q":"0.25","f":1,"l":2,"T":1764400000123,"m":true,"M":true}"#).unwrap();
        let MarketEvent::Trades { trades, .. } = &ev[0] else { panic!() };
        assert_eq!((trades[0].side, trades[0].id, trades[0].qty), (Some(Side::Sell), 777, 0.25));
        assert!(p.parse(r#"{"result":null,"id":1}"#).unwrap().is_empty());
        assert!(matches!(&p.parse(r#"{"error":{"code":2,"msg":"Invalid request"},"id":1}"#).unwrap()[0], MarketEvent::Notice(m) if m.contains("Invalid")));

        let k = parse_klines(r#"[[1764400020000,"91000.00","91010.00","90990.00","91005.00","12.5",1764400079999,"1137500.0",420,"7.0","637000.0","0"]]"#).unwrap();
        assert_eq!((k[0].t, k[0].volume), (1_764_400_020, 12.5));
        let a = parse_agg_trades(r#"[{"a":5000,"p":"91000","q":"1","f":1,"l":1,"T":1764400000000,"m":false,"M":true},{"a":5001,"p":"91001","q":"2","f":2,"l":2,"T":1764400000001,"m":true,"M":true}]"#).unwrap();
        assert_eq!(a.iter().map(|t| t.side).collect::<Vec<_>>(), vec![Some(Side::Buy), Some(Side::Sell)]);
    }

    #[test]
    fn products() {
        let info = r#"{"symbols":[
          {"symbol":"BTCUSDT","status":"TRADING","baseAsset":"BTC","quoteAsset":"USDT","isSpotTradingAllowed":true,"filters":[{"filterType":"PRICE_FILTER","tickSize":"0.01000000"}]},
          {"symbol":"ETHBTC","status":"TRADING","baseAsset":"ETH","quoteAsset":"BTC","filters":[{"filterType":"PRICE_FILTER","tickSize":"0.00001000"}]},
          {"symbol":"OLDUSDT","status":"BREAK","baseAsset":"OLD","quoteAsset":"USDT","filters":[{"filterType":"PRICE_FILTER","tickSize":"0.01"}]}]}"#;
        let tick = r#"[{"symbol":"BTCUSDT","lastPrice":"91000.00","quoteVolume":"2000000000"},{"symbol":"ETHBTC","lastPrice":"0.033","quoteVolume":"3000"}]"#;
        let p = parse_products(info, tick).unwrap();
        assert_eq!(p.iter().map(|x| x.symbol.as_str()).collect::<Vec<_>>(), ["BTCUSDT", "ETHBTC"]);
        // ETHBTC volume in dollars through BTCUSDT.
        assert_eq!(p[1].volume_24h, 3000.0 * 91000.0);
        assert_eq!((p[0].tick, p[0].quote.as_str()), (0.01, "USDT"));
    }
}
