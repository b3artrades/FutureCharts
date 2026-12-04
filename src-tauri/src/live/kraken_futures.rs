//! Kraken Derivatives (Kraken Futures) public market data, no account or API key.
//!
//! - Live: the Unified WebSocket (wss://uws.kraken.com/v2/public) with
//!   `asset_class: "derivatives"`, which replaces the old Derivatives WebSocket
//!   (gone on 1 March 2027). Its `book` and `trade` messages have the same
//!   shape as Kraken spot's v2 feed, so the spot parser reads them. The book
//!   checksum is checked, but this feed is new: if it never matches, checking
//!   stops rather than reconnecting forever (`ChecksumGuard`).
//! - Markets: the linear multi-collateral contracts (`flexible_futures`):
//!   perpetuals ("PF_XBTUSD") and dated futures ("FF_XBTUSD_261225"), sized in
//!   the base asset. Inverse contracts (sized in dollars) are left out.
//! - History: candles from the charts API; past trades from the public
//!   executions history, paged forward in time.

use super::conn::{BoxFut, Parser, ProductInfo, Venue};
use super::kraken::{frame, standard_code, ChecksumGuard, KrakenParser, DEPTH};
use super::types::{parse_fixed, parse_rfc3339_ns, parse_size, Candle, Fixed, Side, Trade, SCALE};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

pub const WS_URL: &str = "wss://uws.kraken.com/v2/public";
pub const API_URL: &str = "https://futures.kraken.com";

pub struct KrakenFutures {
    pub ws_url: String,
    pub api_url: String,
    guard: Arc<ChecksumGuard>,
}

impl Default for KrakenFutures {
    fn default() -> Self {
        KrakenFutures { ws_url: WS_URL.into(), api_url: API_URL.into(), guard: Arc::default() }
    }
}

fn deriv() -> serde_json::Value {
    serde_json::json!({ "asset_class": "derivatives" })
}

fn with(extra: serde_json::Value) -> serde_json::Value {
    let mut v = deriv();
    if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
        for (k, x) in e {
            o.insert(k.clone(), x.clone());
        }
    }
    v
}

/// Candle sizes the charts API serves, with their names.
const RESOLUTIONS: &[(u32, &str)] = &[(60, "1m"), (300, "5m"), (900, "15m"), (1800, "30m"), (3600, "1h"), (14400, "4h"), (43200, "12h"), (86400, "1d")];
/// Candles asked for per request (the API caps a response at about 2000).
const CANDLE_PAGE: i64 = 2000;

impl Venue for KrakenFutures {
    fn id(&self) -> &'static str {
        "kraken-futures"
    }
    fn url(&self) -> String {
        self.ws_url.clone()
    }
    fn subscribe(&self, symbols: &[String]) -> Vec<String> {
        vec![
            frame("subscribe", "book", symbols, with(serde_json::json!({ "depth": DEPTH, "snapshot": true }))),
            frame("subscribe", "trade", symbols, with(serde_json::json!({ "snapshot": true }))),
        ]
    }
    fn unsubscribe(&self, symbols: &[String]) -> Vec<String> {
        vec![frame("unsubscribe", "book", symbols, with(serde_json::json!({ "depth": DEPTH }))), frame("unsubscribe", "trade", symbols, deriv())]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Box::new(KrakenParser::guarded(DEPTH, self.guard.clone()))
    }
    fn candle_sizes(&self) -> Vec<u32> {
        RESOLUTIONS.iter().map(|r| r.0).collect()
    }
    fn history(&self, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        let base = self.api_url.clone();
        Box::pin(async move {
            let res = RESOLUTIONS.iter().find(|r| r.0 == granularity).map(|r| r.1).ok_or_else(|| format!("Kraken Futures has no {granularity}s candles"))?;
            let g = granularity as i64;
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
            let end_s = end.unwrap_or(now + g);
            let start_s = end_s - g * count.max(1) as i64;
            let mut out: Vec<Candle> = Vec::new();
            // Newest window first, back to the start. A long stretch without candles is where the
            // market's history ends; a shorter one is a closed or quiet market (paged past). If the
            // window has nothing at all, carry on back until a candle turns up.
            let mut to = end_s;
            let mut empty = 0;
            while to > start_s || (out.is_empty() && empty < super::HISTORY_GAP_SECS) {
                let from = if to > start_s { (to - g * CANDLE_PAGE).max(start_s) } else { to - g * CANDLE_PAGE };
                let body = get(&format!("{base}/api/charts/v1/trade/{symbol}/{res}?from={from}&to={to}"), "Kraken Futures candles").await?;
                let page = parse_candles(&body)?;
                let span = to - from;
                to = from;
                if page.is_empty() {
                    empty += span;
                    if empty >= super::HISTORY_GAP_SECS {
                        break;
                    }
                    continue;
                }
                empty = 0;
                out.extend(page);
            }
            out.sort_by_key(|c| c.t);
            out.dedup_by_key(|c| c.t);
            if let Some(e) = end {
                out.retain(|c| c.t < e);
            }
            Ok(out)
        })
    }
    fn pages_forward(&self) -> bool {
        true
    }
    fn trades_after(&self, symbol: String, since_ns: i64) -> BoxFut<Result<(Vec<Trade>, i64), String>> {
        let url = format!("{}/api/history/v3/market/{symbol}/executions?since={}&sort=asc&count=1000", self.api_url, since_ns.max(0) / 1_000_000);
        Box::pin(async move {
            let trades = parse_executions(&get(&url, "Kraken Futures trades").await?)?;
            let next = trades.iter().map(|t| t.ts_ns).max().unwrap_or(since_ns);
            Ok((trades, next))
        })
    }
    fn page_pause(&self) -> Duration {
        Duration::from_millis(300)
    }
    fn products(&self) -> BoxFut<Result<Vec<ProductInfo>, String>> {
        let base = self.api_url.clone();
        Box::pin(async move {
            let (iu, tu) = (format!("{base}/derivatives/api/v3/instruments"), format!("{base}/derivatives/api/v3/tickers"));
            let (inst, tick) = tokio::join!(get(&iu, "Kraken Futures instruments"), get(&tu, "Kraken Futures tickers"));
            parse_products(&inst?, &tick.unwrap_or_default())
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
        if status.as_u16() == 429 && tries < 4 {
            tries += 1;
            tokio::time::sleep(Duration::from_millis(1000 * tries)).await;
            continue;
        }
        if !status.is_success() {
            return Err(format!("{what}: HTTP {status}: {}", body.chars().take(200).collect::<String>()));
        }
        return Ok(body);
    }
}

fn num(v: Option<&serde_json::Value>) -> Option<f64> {
    match v? {
        serde_json::Value::String(s) => s.trim().parse().ok(),
        serde_json::Value::Number(n) => n.as_f64(),
        _ => None,
    }
    .filter(|x: &f64| x.is_finite())
}

/// A price as written (string or number), exact when it's a plain decimal.
fn price(v: Option<&serde_json::Value>) -> Option<Fixed> {
    match v? {
        serde_json::Value::String(s) => parse_fixed(s),
        serde_json::Value::Number(n) => parse_fixed(&n.to_string()),
        _ => None,
    }
    .or_else(|| num(v).map(|x| (x * SCALE as f64).round() as Fixed))
}

fn size(v: Option<&serde_json::Value>) -> Option<f64> {
    match v? {
        serde_json::Value::String(s) => parse_size(s),
        other => num(Some(other)),
    }
}

/// Charts API: {"candles":[{"time": ms, "open", "high", "low", "close", "volume"}], "more_candles": bool}.
pub fn parse_candles(body: &str) -> Result<Vec<Candle>, String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|e| format!("unreadable candles: {e}"))?;
    let list = v.get("candles").and_then(|c| c.as_array()).ok_or("no candles")?;
    let mut out = Vec::with_capacity(list.len());
    for c in list {
        let t = num(c.get("time")).ok_or("bad candle time")? as i64;
        // Milliseconds (seconds accepted too).
        let t = if t > 100_000_000_000 { t / 1000 } else { t };
        out.push(Candle {
            t,
            open: price(c.get("open")).ok_or("bad open")?,
            high: price(c.get("high")).ok_or("bad high")?,
            low: price(c.get("low")).ok_or("bad low")?,
            close: price(c.get("close")).ok_or("bad close")?,
            volume: size(c.get("volume")).unwrap_or(0.0),
        });
    }
    out.sort_by_key(|c| c.t);
    Ok(out)
}

/// FNV-1a: a stable trade id from Kraken's execution uid.
fn hash_id(s: &str) -> u64 {
    s.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x0100_0000_01b3))
}

/// Public executions history: {"elements":[{"uid", "timestamp", "event": {"Execution": {"execution": {...}}}}], ...}.
/// The taker's side is `takerOrder.direction`.
pub fn parse_executions(body: &str) -> Result<Vec<Trade>, String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|e| format!("unreadable trades: {e}"))?;
    let list = v.get("elements").and_then(|e| e.as_array()).ok_or("no trades")?;
    let mut out = Vec::with_capacity(list.len());
    for el in list {
        // The execution sits under event.Execution.execution (older docs flatten it).
        let ex = el
            .pointer("/event/Execution/execution")
            .or_else(|| el.pointer("/event/execution"))
            .or_else(|| el.get("execution"))
            .ok_or("trade without execution")?;
        let ts_ms = num(ex.get("timestamp")).or_else(|| num(el.get("timestamp"))).ok_or("bad trade time")? as i64;
        let side = match ex.pointer("/takerOrder/direction").and_then(|d| d.as_str()) {
            Some("Buy") | Some("buy") => Some(Side::Buy),
            Some("Sell") | Some("sell") => Some(Side::Sell),
            _ => None,
        };
        let uid = ex.get("uid").and_then(|u| u.as_str()).or_else(|| el.get("uid").and_then(|u| u.as_str())).unwrap_or("");
        out.push(Trade {
            ts_ns: ts_ms * 1_000_000,
            px: price(ex.get("price")).ok_or("bad trade price")?,
            qty: size(ex.get("quantity")).ok_or("bad trade size")?,
            side,
            id: hash_id(uid),
        });
    }
    out.sort_by_key(|t| (t.ts_ns, t.id));
    Ok(out)
}

/// "Dec 2026" from Unix seconds.
fn month_year(secs: i64) -> String {
    const M: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let z = secs.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{} {}", M[(m - 1) as usize], y)
}

/// Instruments + tickers -> the linear (multi-collateral) perps and dated futures still trading.
pub fn parse_products(instruments: &str, tickers: &str) -> Result<Vec<ProductInfo>, String> {
    let v: serde_json::Value = serde_json::from_str(instruments).map_err(|e| format!("unreadable instruments: {e}"))?;
    let list = v.get("instruments").and_then(|i| i.as_array()).ok_or("no instruments")?;
    let t: serde_json::Value = serde_json::from_str(tickers).unwrap_or_default();
    let mut tick_by: HashMap<String, &serde_json::Value> = HashMap::new();
    for x in t.get("tickers").and_then(|x| x.as_array()).into_iter().flatten() {
        if let Some(s) = x.get("symbol").and_then(|s| s.as_str()) {
            tick_by.insert(s.to_ascii_uppercase(), x);
        }
    }
    let mut out = Vec::new();
    for i in list {
        let Some(symbol) = i.get("symbol").and_then(|s| s.as_str()).map(|s| s.to_ascii_uppercase()) else { continue };
        if i.get("type").and_then(|t| t.as_str()) != Some("flexible_futures") {
            continue;
        }
        if i.get("tradeable").and_then(|b| b.as_bool()) == Some(false) || i.get("isExpired").and_then(|b| b.as_bool()) == Some(true) {
            continue;
        }
        let tk = tick_by.get(&symbol);
        if tk.and_then(|x| x.get("suspended")).and_then(|b| b.as_bool()) == Some(true) {
            continue;
        }
        let Some(tick) = num(i.get("tickSize")).filter(|x| *x > 0.0) else { continue };
        let expiry = i.get("lastTradingTime").and_then(|x| x.as_str()).and_then(parse_rfc3339_ns).map(|n| n / 1_000_000_000);
        let perp = expiry.is_none() || symbol.starts_with("PF_");
        let base_raw = i.get("base").and_then(|b| b.as_str()).map(String::from).unwrap_or_else(|| symbol.trim_start_matches("PF_").trim_start_matches("FF_").trim_end_matches("USD").to_string());
        let base = standard_code(&base_raw).to_string();
        let quote = i.get("quote").and_then(|q| q.as_str()).unwrap_or("USD").to_string();
        let last = tk.and_then(|x| num(x.get("last")).or_else(|| num(x.get("markPrice")))).unwrap_or(0.0);
        let vol = tk.and_then(|x| num(x.get("volumeQuote")).or_else(|| num(x.get("vol24h")).map(|v| v * last))).unwrap_or(0.0);
        let name = if perp { format!("{base} perpetual · {quote}") } else { format!("{base} Futures · {}", month_year(expiry.unwrap_or(0))) };
        out.push(ProductInfo {
            symbol,
            base,
            quote,
            tick,
            price: last,
            volume_24h: vol,
            contract: Some(if perp { "perp" } else { "future" }.into()),
            name: Some(name),
            contract_size: num(i.get("contractSize")).filter(|x| *x > 0.0),
            expiry: if perp { None } else { expiry },
            asset: None,
        });
    }
    out.sort_by(|a, b| b.volume_24h.total_cmp(&a.volume_24h));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::types::MarketEvent;

    #[test]
    fn frames_and_feed() {
        let k = KrakenFutures::default();
        let f = k.subscribe(&["PF_XBTUSD".into()]);
        assert!(f[0].contains(r#""asset_class":"derivatives""#) && f[0].contains(r#""channel":"book""#) && f[0].contains("PF_XBTUSD"));
        assert!(f[1].contains(r#""channel":"trade""#));
        let mut p = k.parser();
        // Same message shape as spot v2: the taker's side, integer trade ids.
        let ev = p
            .parse(r#"{"channel":"trade","type":"update","data":[{"symbol":"PF_XBTUSD","side":"sell","price":91234,"qty":0.0125,"ord_type":"market","trade_id":4242,"timestamp":"2026-11-29T15:00:00.123Z"}]}"#)
            .unwrap();
        let MarketEvent::Trades { symbol, trades, .. } = &ev[0] else { panic!("{ev:?}") };
        assert_eq!((symbol.as_str(), trades[0].side, trades[0].id, trades[0].qty), ("PF_XBTUSD", Some(Side::Sell), 4242, 0.0125));
    }

    #[test]
    fn checksum_that_never_matches_is_switched_off() {
        let k = KrakenFutures::default();
        let snap = r#"{"channel":"book","type":"snapshot","data":[{"symbol":"PF_XBTUSD","bids":[{"price":91000,"qty":1.5}],"asks":[{"price":91001,"qty":2}],"checksum":1,"timestamp":"2026-11-29T15:00:00Z"}]}"#;
        for n in 1..=ChecksumGuard::LIMIT {
            let err = k.parser().parse(snap).unwrap_err();
            assert_eq!(err.0.contains("no longer checked"), n == ChecksumGuard::LIMIT, "{}", err.0);
        }
        // From then on the book is trusted.
        assert!(matches!(k.parser().parse(snap).unwrap()[0], MarketEvent::BookSnapshot { .. }));
        // No checksum at all: nothing to check.
        let k2 = KrakenFutures::default();
        let bare = snap.replace(r#""checksum":1,"#, "");
        assert!(matches!(k2.parser().parse(&bare).unwrap()[0], MarketEvent::BookSnapshot { .. }));
    }

    #[test]
    fn checksum_that_matched_once_keeps_resyncing() {
        let k = KrakenFutures::default();
        let mut p = k.parser();
        let snap = |ck: u32| format!(r#"{{"channel":"book","type":"snapshot","data":[{{"symbol":"PF_XBTUSD","bids":[{{"price":91000,"qty":1.5}}],"asks":[],"checksum":{ck},"timestamp":"2026-11-29T15:00:00Z"}}]}}"#);
        // Find the right checksum: the first miss reports ours.
        let msg = p.parse(&snap(1)).unwrap_err().0;
        let ours: u32 = msg.split(' ').nth(3).unwrap().parse().unwrap();
        assert!(k.parser().parse(&snap(ours)).is_ok());
        // Once it has matched, misses always resync (the feed really went wrong).
        for _ in 0..5 {
            assert!(!k.parser().parse(&snap(7)).unwrap_err().0.contains("no longer"));
        }
    }

    #[test]
    fn rest_parsing() {
        let c = parse_candles(r#"{"candles":[{"time":1764428400000,"open":"91000","high":"91050.5","low":"90990","close":"91020","volume":"12.5"},{"time":1764428460000,"open":91020,"high":91030,"low":91000,"close":91001,"volume":3}],"more_candles":false}"#).unwrap();
        assert_eq!((c[0].t, c[0].high, c[1].volume), (1_764_428_400, 91_050_500_000_000, 3.0));
        let ex = parse_executions(
            r#"{"len":2,"elements":[
              {"uid":"a","timestamp":1764428400100,"event":{"Execution":{"execution":{"uid":"u-1","price":"91000.5","quantity":"0.25","timestamp":1764428400100,"takerOrder":{"direction":"Buy"},"makerOrder":{"direction":"Sell"}}}}},
              {"uid":"b","timestamp":1764428400050,"event":{"Execution":{"execution":{"uid":"u-2","price":91000,"quantity":1,"timestamp":1764428400050,"takerOrder":{"direction":"Sell"}}}}}],
              "continuationToken":"x"}"#,
        )
        .unwrap();
        assert_eq!(ex.iter().map(|t| (t.side, t.qty)).collect::<Vec<_>>(), vec![(Some(Side::Sell), 1.0), (Some(Side::Buy), 0.25)]);
        assert_eq!(ex[1].px, 91_000_500_000_000);
        let inst = r#"{"result":"success","instruments":[
            {"symbol":"PF_XBTUSD","type":"flexible_futures","base":"XBT","quote":"USD","tickSize":1,"contractSize":1,"tradeable":true},
            {"symbol":"FF_XBTUSD_261225","type":"flexible_futures","base":"XBT","quote":"USD","tickSize":0.5,"contractSize":1,"tradeable":true,"lastTradingTime":"2026-12-25T16:00:00.000Z"},
            {"symbol":"PI_XBTUSD","type":"futures_inverse","tickSize":0.5,"contractSize":1,"tradeable":true},
            {"symbol":"PF_ETHUSD","type":"flexible_futures","base":"ETH","quote":"USD","tickSize":0.1,"contractSize":1,"tradeable":true},
            {"symbol":"PF_OLDUSD","type":"flexible_futures","tickSize":0.1,"tradeable":true}]}"#;
        let tick = r#"{"tickers":[{"symbol":"PF_XBTUSD","last":91000,"volumeQuote":500000000},{"symbol":"PF_ETHUSD","last":3000,"vol24h":10000},{"symbol":"FF_XBTUSD_261225","last":91500,"volumeQuote":2000000},{"symbol":"PF_OLDUSD","suspended":true}]}"#;
        let p = parse_products(inst, tick).unwrap();
        assert_eq!(p.iter().map(|x| x.symbol.as_str()).collect::<Vec<_>>(), ["PF_XBTUSD", "PF_ETHUSD", "FF_XBTUSD_261225"]);
        assert_eq!((p[0].base.as_str(), p[0].contract.as_deref(), p[0].name.as_deref()), ("BTC", Some("perp"), Some("BTC perpetual · USD")));
        assert_eq!(p[1].volume_24h, 30_000_000.0);
        assert_eq!((p[2].contract.as_deref(), p[2].name.as_deref(), p[2].tick), (Some("future"), Some("BTC Futures · Dec 2026"), 0.5));
    }
}
