//! Massive (formerly Polygon.io): US stocks and CME futures with your own API key.
//! Two venues share the key: `massive` (stocks) and `massive-futures` (CME, CBOT, NYMEX, COMEX).
//!
//! - Live: wss://socket.massive.com/{stocks|futures} (real-time plans) or
//!   wss://delayed.massive.com/… (delayed plans). Log in with `{"action":"auth","params":KEY}`,
//!   subscribe with `{"action":"subscribe","params":"T.AAPL,Q.AAPL"}`. The free Basic plan has
//!   no stream: history only.
//! - Trades don't say which side took liquidity: classified against the latest quote (see
//!   `alpaca::classify`); past trades from REST use the tick rule.
//! - The book is the best bid and ask from quotes.
//! - History: REST aggregates (stocks split-adjusted) and trades, with `Authorization: Bearer`.
//!
//! Built from Massive's documentation without a key to test against: the futures stream's
//! sample shows a price of 606450 for ES with no scale explained; prices are read as given
//! (the REST futures trades show plain prices like 6051.75).

use super::alpaca::{classify, tick_rule};
use super::conn::{BoxFut, Parser, ProductInfo, Resync, TradesPage, Venue};
use super::keys::DataKeys;
use super::types::{json_fixed, BookSide, Candle, Fixed, LevelUpdate, MarketEvent, Side, Trade};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const REALTIME_WS: &str = "wss://socket.massive.com";
pub const DELAYED_WS: &str = "wss://delayed.massive.com";
pub const REST_URL: &str = "https://api.massive.com";

pub const NEED_KEY: &str = "Add your Massive API key in Settings → Data sources";
pub const NO_STREAM: &str = "Your Massive plan (end of day) has no live stream: charts show history only. Pick a real-time or delayed plan in Settings → Data sources if yours has one";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Market {
    Stocks,
    Futures,
}

pub struct Massive {
    pub keys: DataKeys,
    pub market: Market,
    pub realtime_ws: String,
    pub delayed_ws: String,
    pub rest_url: String,
    /// Paging links for past trades, by the cursor number handed out for them.
    links: Arc<Mutex<(u64, HashMap<u64, String>)>>,
}

impl Massive {
    pub fn new(keys: DataKeys, market: Market) -> Self {
        Massive { keys, market, realtime_ws: REALTIME_WS.into(), delayed_ws: DELAYED_WS.into(), rest_url: REST_URL.into(), links: Arc::new(Mutex::new((1, HashMap::new()))) }
    }

    fn key(&self) -> Result<String, String> {
        let k = self.keys.get("massive", "key");
        if k.is_empty() {
            Err(NEED_KEY.into())
        } else {
            Ok(k)
        }
    }

    /// "realtime" (default), "delayed" or "eod".
    pub fn timing(&self) -> String {
        match self.keys.get("massive", "timing").as_str() {
            "delayed" => "delayed".into(),
            "eod" => "eod".into(),
            _ => "realtime".into(),
        }
    }

    fn cluster(&self) -> &'static str {
        match self.market {
            Market::Stocks => "stocks",
            Market::Futures => "futures",
        }
    }
}

fn sub_frame(action: &str, symbols: &[String]) -> String {
    let params: Vec<String> = symbols.iter().flat_map(|s| [format!("T.{s}"), format!("Q.{s}")]).collect();
    serde_json::json!({ "action": action, "params": params.join(",") }).to_string()
}

/// A status message in words (auth failures, connection limits).
pub fn status_text(status: &str, message: &str) -> String {
    match status {
        "auth_failed" => "Massive didn't accept the API key (check it in Settings → Data sources)".into(),
        "max_connections" => "Massive allows one live connection per market: another app (or another copy of FutureCharts) is using it".into(),
        _ => format!("Massive: {message}"),
    }
}

impl Venue for Massive {
    fn id(&self) -> &'static str {
        match self.market {
            Market::Stocks => "massive",
            Market::Futures => "massive-futures",
        }
    }
    fn url(&self) -> String {
        let base = if self.timing() == "delayed" { &self.delayed_ws } else { &self.realtime_ws };
        format!("{base}/{}", self.cluster())
    }
    fn check(&self) -> Result<(), String> {
        self.key()?;
        if self.timing() == "eod" {
            return Err(NO_STREAM.into());
        }
        Ok(())
    }
    fn hello(&self) -> Vec<String> {
        match self.key() {
            Ok(k) => vec![serde_json::json!({ "action": "auth", "params": k }).to_string()],
            Err(_) => Vec::new(),
        }
    }
    fn hello_reply(&self, text: &str) -> Option<Result<(), String>> {
        let list: Vec<Value> = match serde_json::from_str::<Value>(text).ok()? {
            Value::Array(a) => a,
            v => vec![v],
        };
        for m in &list {
            if m.get("ev").and_then(Value::as_str) != Some("status") {
                continue;
            }
            match m.get("status").and_then(Value::as_str) {
                Some("auth_success") => return Some(Ok(())),
                Some("auth_failed") | Some("max_connections") | Some("error") => {
                    let st = m.get("status").and_then(Value::as_str).unwrap_or("");
                    return Some(Err(status_text(st, m.get("message").and_then(Value::as_str).unwrap_or(""))));
                }
                _ => {}
            }
        }
        None
    }
    fn subscribe(&self, symbols: &[String]) -> Vec<String> {
        vec![sub_frame("subscribe", symbols)]
    }
    fn unsubscribe(&self, symbols: &[String]) -> Vec<String> {
        vec![sub_frame("unsubscribe", symbols)]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Box::new(MassiveParser::default())
    }
    fn idle_timeout(&self) -> Duration {
        // No documented heartbeat: quiet symbols and closed markets can be silent for long.
        Duration::from_secs(600)
    }
    fn history(&self, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        let (key, base, market) = (self.key(), self.rest_url.clone(), self.market);
        Box::pin(async move {
            let key = key?;
            match market {
                Market::Stocks => fetch_stock_bars(&base, &key, &symbol, granularity, end, count).await,
                Market::Futures => fetch_futures_bars(&base, &key, &symbol, granularity, end, count).await,
            }
        })
    }
    fn candle_sizes(&self) -> Vec<u32> {
        vec![60, 300, 900, 3600, 86400]
    }
    fn trades_page(&self, symbol: String, cursor: Option<u64>) -> BoxFut<TradesPage> {
        let (key, base, market, links) = (self.key(), self.rest_url.clone(), self.market, self.links.clone());
        Box::pin(async move {
            let key = key?;
            let url = match cursor {
                None => match market {
                    Market::Stocks => format!("{base}/v3/trades/{symbol}?order=desc&sort=timestamp&limit=50000"),
                    Market::Futures => format!("{base}/futures/v1/trades/{symbol}?sort=timestamp.desc&limit=50000"),
                },
                Some(c) => links.lock().unwrap().1.remove(&c).ok_or("lost the place in Massive's trade pages")?,
            };
            let (trades, next) = parse_trades(&get(&url, &key, "trades").await?, market)?;
            let next = next.map(|u| {
                let mut g = links.lock().unwrap();
                let n = g.0;
                g.0 += 1;
                g.1.insert(n, u);
                n
            });
            Ok((trades, next))
        })
    }
    fn page_pause(&self) -> Duration {
        // The free plan allows 5 requests a minute; paid plans are unlimited.
        if self.timing() == "eod" {
            Duration::from_secs(13)
        } else {
            Duration::from_millis(150)
        }
    }
    fn products(&self) -> BoxFut<Result<Vec<ProductInfo>, String>> {
        let (key, base, market) = (self.key(), self.rest_url.clone(), self.market);
        Box::pin(async move {
            let key = key?;
            match market {
                Market::Stocks => fetch_tickers(&base, &key).await,
                Market::Futures => fetch_contracts(&base, &key).await,
            }
        })
    }
}

// ---------------------------------------------------------------- stream

#[derive(Default)]
pub struct MassiveParser {
    quotes: HashMap<String, (Fixed, Fixed)>,
    last: HashMap<String, (Fixed, Side)>,
}

impl Parser for MassiveParser {
    fn parse(&mut self, text: &str) -> Result<Vec<MarketEvent>, Resync> {
        let list: Vec<Value> = match serde_json::from_str::<Value>(text) {
            Ok(Value::Array(a)) => a,
            Ok(v) => vec![v],
            Err(e) => return Err(Resync(format!("unreadable message: {e}"))),
        };
        let mut out = Vec::new();
        let mut by: Vec<(String, Vec<Trade>)> = Vec::new();
        for m in &list {
            let sym = m.get("sym").and_then(Value::as_str).unwrap_or("").to_string();
            match m.get("ev").and_then(Value::as_str) {
                Some("T") => {
                    let (Some(px), Some(ms)) = (m.get("p").and_then(json_fixed), m.get("t").and_then(Value::as_i64)) else {
                        continue;
                    };
                    let qty = m.get("ds").and_then(Value::as_str).and_then(|s| s.parse::<f64>().ok()).or_else(|| m.get("s").and_then(Value::as_f64)).unwrap_or(0.0);
                    if qty <= 0.0 || px <= 0 {
                        continue;
                    }
                    let side = classify(px, self.quotes.get(&sym).copied(), self.last.get(&sym).copied());
                    self.last.insert(sym.clone(), (px, side));
                    let id = m.get("q").and_then(Value::as_u64).unwrap_or(0);
                    let tr = Trade { ts_ns: ms * 1_000_000, px, qty, side: Some(side), id };
                    match by.iter_mut().find(|(s, _)| *s == sym) {
                        Some((_, v)) => v.push(tr),
                        None => by.push((sym, vec![tr])),
                    }
                }
                Some("Q") => {
                    let bp = m.get("bp").and_then(json_fixed).unwrap_or(0);
                    let ap = m.get("ap").and_then(json_fixed).unwrap_or(0);
                    let bs = m.get("bs").and_then(Value::as_f64).unwrap_or(0.0);
                    let asz = m.get("as").and_then(Value::as_f64).unwrap_or(0.0);
                    self.quotes.insert(sym.clone(), (bp, ap));
                    let mut levels = Vec::with_capacity(2);
                    if bp > 0 && bs > 0.0 {
                        levels.push(LevelUpdate { side: BookSide::Bid, px: bp, qty: bs });
                    }
                    if ap > 0 && asz > 0.0 {
                        levels.push(LevelUpdate { side: BookSide::Ask, px: ap, qty: asz });
                    }
                    out.push(MarketEvent::BookSnapshot { symbol: sym, levels });
                }
                Some("status") => {
                    let st = m.get("status").and_then(Value::as_str).unwrap_or("");
                    if matches!(st, "error" | "auth_failed" | "max_connections") {
                        out.push(MarketEvent::Notice(status_text(st, m.get("message").and_then(Value::as_str).unwrap_or(""))));
                    }
                }
                _ => {}
            }
        }
        for (symbol, mut trades) in by {
            trades.sort_by_key(|t| (t.ts_ns, t.id));
            out.push(MarketEvent::Trades { symbol, trades, backfill: false });
        }
        Ok(out)
    }
}

// ---------------------------------------------------------------- REST

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("FutureCharts/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())
}

/// GET with the key; waits and retries when rate limited (the free plan allows 5 a minute).
async fn get(url: &str, key: &str, what: &str) -> Result<String, String> {
    let client = client()?;
    let mut tries = 0u64;
    loop {
        let resp = client.get(url).bearer_auth(key).send().await.map_err(|e| format!("Massive {what}: {e}"))?;
        let status = resp.status();
        let body = resp.text().await.map_err(|e| format!("Massive {what}: {e}"))?;
        if status.as_u16() == 429 && tries < 6 {
            tries += 1;
            tokio::time::sleep(Duration::from_secs(13)).await;
            continue;
        }
        if !status.is_success() {
            let msg = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|v| v.get("message").or(v.get("error")).and_then(Value::as_str).map(str::to_string))
                .unwrap_or_else(|| body.chars().take(200).collect());
            return Err(match status.as_u16() {
                401 => format!("Massive {what}: the API key was refused ({msg})"),
                403 => format!("Massive {what}: your plan doesn't include this ({msg})"),
                _ => format!("Massive {what}: HTTP {status}: {msg}"),
            });
        }
        return Ok(body);
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn next_url(v: &Value) -> Option<String> {
    v.get("next_url").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

/// Stocks aggregates page: candles (as given) and the next page link.
pub fn parse_stock_bars(body: &str) -> Result<(Vec<Candle>, Option<String>), String> {
    let v: Value = serde_json::from_str(body).map_err(|e| format!("unreadable Massive bars: {e}"))?;
    let mut out = Vec::new();
    for b in v.get("results").and_then(Value::as_array).into_iter().flatten() {
        let f = |k: &str| b.get(k).and_then(json_fixed).ok_or(format!("bad bar {k}"));
        let t = b.get("t").and_then(Value::as_i64).ok_or("bad bar time")?;
        out.push(Candle { t: t.div_euclid(1000), open: f("o")?, high: f("h")?, low: f("l")?, close: f("c")?, volume: b.get("v").and_then(Value::as_f64).unwrap_or(0.0) });
    }
    Ok((out, next_url(&v)))
}

/// Futures aggregates page (window_start in nanoseconds).
pub fn parse_futures_bars(body: &str) -> Result<(Vec<Candle>, Option<String>), String> {
    let v: Value = serde_json::from_str(body).map_err(|e| format!("unreadable Massive bars: {e}"))?;
    let mut out = Vec::new();
    for b in v.get("results").and_then(Value::as_array).into_iter().flatten() {
        let f = |k: &str| b.get(k).and_then(json_fixed).ok_or(format!("bad bar {k}"));
        let t = b.get("window_start").and_then(Value::as_i64).ok_or("bad bar time")?;
        out.push(Candle { t: t.div_euclid(1_000_000_000), open: f("open")?, high: f("high")?, low: f("low")?, close: f("close")?, volume: b.get("volume").and_then(Value::as_f64).unwrap_or(0.0) });
    }
    Ok((out, next_url(&v)))
}

/// Pages through `first` until `count` candles (newest first from Massive), oldest first out.
type BarsPage = Result<(Vec<Candle>, Option<String>), String>;

async fn page_bars(first: String, key: &str, count: u32, parse: fn(&str) -> BarsPage) -> Result<Vec<Candle>, String> {
    let mut all = Vec::new();
    let mut url = Some(first);
    while let Some(u) = url.take() {
        let (page, next) = parse(&get(&u, key, "bars").await?)?;
        all.extend(page);
        if all.len() < count as usize {
            url = next;
        }
    }
    all.sort_by_key(|c| c.t);
    all.dedup_by_key(|c| c.t);
    let skip = all.len().saturating_sub(count as usize);
    Ok(all.split_off(skip))
}

fn span_ms(granularity: u32, count: u32) -> i64 {
    (count as i64 * granularity as i64 * 3 + 5 * 86400).min(20 * 365 * 86400) * 1000
}

pub async fn fetch_stock_bars(base: &str, key: &str, symbol: &str, granularity: u32, end: Option<i64>, count: u32) -> Result<Vec<Candle>, String> {
    let (mult, span) = match granularity {
        60 => (1, "minute"),
        300 => (5, "minute"),
        900 => (15, "minute"),
        3600 => (1, "hour"),
        86400 => (1, "day"),
        _ => return Err(format!("Massive has no {granularity}-second bars here")),
    };
    let to = end.map(|e| e * 1000 - 1).unwrap_or_else(now_ms);
    let from = to - span_ms(granularity, count);
    let url = format!("{base}/v2/aggs/ticker/{symbol}/range/{mult}/{span}/{from}/{to}?adjusted=true&sort=desc&limit={}", count.clamp(1, 50_000));
    page_bars(url, key, count, parse_stock_bars).await
}

pub async fn fetch_futures_bars(base: &str, key: &str, symbol: &str, granularity: u32, end: Option<i64>, count: u32) -> Result<Vec<Candle>, String> {
    let res = match granularity {
        60 => "1min",
        300 => "5min",
        900 => "15min",
        3600 => "1hour",
        86400 => "1session",
        _ => return Err(format!("Massive has no {granularity}-second bars here")),
    };
    let to_ns = end.map(|e| e * 1_000_000_000).unwrap_or_else(|| now_ms() * 1_000_000);
    let from_ns = to_ns - span_ms(granularity, count) * 1_000_000;
    let url = format!("{base}/futures/v1/aggs/{symbol}?resolution={res}&window_start.gte={from_ns}&window_start.lt={to_ns}&sort=window_start.desc&limit={}", count.clamp(1, 50_000));
    page_bars(url, key, count, parse_futures_bars).await
}

/// Trades page (newest first, as asked) and the next page link. Sides by the tick rule.
pub fn parse_trades(body: &str, market: Market) -> Result<(Vec<Trade>, Option<String>), String> {
    let v: Value = serde_json::from_str(body).map_err(|e| format!("unreadable Massive trades: {e}"))?;
    let mut out = Vec::new();
    for t in v.get("results").and_then(Value::as_array).into_iter().flatten() {
        let ts = match market {
            Market::Stocks => t.get("sip_timestamp"),
            Market::Futures => t.get("timestamp"),
        }
        .and_then(Value::as_i64)
        .ok_or("bad Massive trade time")?;
        let px = t.get("price").and_then(json_fixed).ok_or("bad Massive trade price")?;
        let qty = t.get("decimal_size").and_then(Value::as_str).and_then(|s| s.parse::<f64>().ok()).or_else(|| t.get("size").and_then(Value::as_f64)).unwrap_or(0.0);
        if qty > 0.0 && px > 0 {
            out.push(Trade { ts_ns: ts, px, qty, side: None, id: t.get("sequence_number").and_then(Value::as_u64).unwrap_or(0) });
        }
    }
    let mut last: Option<(Fixed, Side)> = None;
    for tr in out.iter_mut().rev() {
        let s = tick_rule(tr.px, last);
        tr.side = Some(s);
        last = Some((tr.px, s));
    }
    Ok((out, next_url(&v)))
}

/// Stock tickers: common stocks and ETFs, popular ones first, then alphabetical.
pub fn parse_tickers(pages: &[String]) -> Result<Vec<ProductInfo>, String> {
    let mut out = Vec::new();
    for body in pages {
        let v: Value = serde_json::from_str(body).map_err(|e| format!("unreadable Massive tickers: {e}"))?;
        for t in v.get("results").and_then(Value::as_array).into_iter().flatten() {
            let Some(symbol) = t.get("ticker").and_then(Value::as_str) else { continue };
            if !matches!(t.get("type").and_then(Value::as_str), Some("CS") | Some("ETF") | Some("ADRC") | Some("ETN") | None) {
                continue;
            }
            let name = t.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            out.push(ProductInfo { symbol: symbol.into(), base: symbol.into(), quote: "USD".into(), tick: 0.01, name: (!name.is_empty()).then_some(name), asset: Some("stocks".into()), ..Default::default() });
        }
    }
    let rank = |s: &str| super::alpaca::POPULAR.iter().position(|p| *p == s).unwrap_or(usize::MAX);
    out.sort_by(|a, b| rank(&a.symbol).cmp(&rank(&b.symbol)).then_with(|| a.symbol.cmp(&b.symbol)));
    out.dedup_by(|a, b| a.symbol == b.symbol);
    Ok(out)
}

async fn fetch_tickers(base: &str, key: &str) -> Result<Vec<ProductInfo>, String> {
    let mut pages = Vec::new();
    let mut url = Some(format!("{base}/v3/reference/tickers?market=stocks&active=true&limit=1000"));
    while let Some(u) = url.take() {
        let body = get(&u, key, "tickers").await?;
        url = serde_json::from_str::<Value>(&body).ok().as_ref().and_then(next_url);
        pages.push(body);
        if pages.len() >= 20 {
            break;
        }
    }
    parse_tickers(&pages)
}

/// Futures contracts: the next few expiries of the products in `cme::PRODUCTS`, in that order.
pub fn parse_contracts(pages: &[String], today: &str) -> Result<Vec<ProductInfo>, String> {
    let mut by: HashMap<&str, Vec<(String, ProductInfo)>> = HashMap::new();
    for body in pages {
        let v: Value = serde_json::from_str(body).map_err(|e| format!("unreadable Massive contracts: {e}"))?;
        for c in v.get("results").and_then(Value::as_array).into_iter().flatten() {
            let s = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            let (ticker, code, last) = (s("ticker"), s("product_code"), s("last_trade_date"));
            let Some(prod) = super::cme::find(&code) else { continue };
            let (code, name, per_point) = (prod.code, prod.name, prod.per_point);
            if ticker.is_empty() || (!last.is_empty() && last.as_str() < today) || c.get("type").and_then(Value::as_str).is_some_and(|t| t != "single") {
                continue;
            }
            let tick = c.get("trade_tick_size").and_then(Value::as_f64).filter(|t| *t > 0.0).unwrap_or(prod.tick);
            let expiry = super::types::parse_rfc3339_ns(&format!("{last}T21:00:00Z")).map(|ns| ns / 1_000_000_000);
            let label = if last.len() >= 7 { format!("{name} · {}", month_label(&last)) } else { name.to_string() };
            by.entry(code).or_default().push((
                last.clone(),
                ProductInfo { symbol: ticker.clone(), base: code.into(), quote: "USD".into(), tick, name: Some(label), contract: Some("future".into()), contract_size: Some(per_point), expiry, asset: Some("futures".into()), ..Default::default() },
            ));
        }
    }
    let mut out = Vec::new();
    for prod in super::cme::PRODUCTS {
        if let Some(mut list) = by.remove(prod.code) {
            list.sort_by(|a, b| a.0.cmp(&b.0));
            list.dedup_by(|a, b| a.1.symbol == b.1.symbol);
            out.extend(list.into_iter().take(3).map(|x| x.1));
        }
    }
    Ok(out)
}

/// "Dec 2026" from "2026-12-18".
fn month_label(date: &str) -> String {
    const M: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let m: usize = date.get(5..7).and_then(|x| x.parse().ok()).unwrap_or(1);
    format!("{} {}", M[(m.clamp(1, 12)) - 1], date.get(0..4).unwrap_or(""))
}

async fn fetch_contracts(base: &str, key: &str) -> Result<Vec<ProductInfo>, String> {
    let codes: Vec<&str> = super::cme::PRODUCTS.iter().map(|f| f.code).collect();
    let mut pages = Vec::new();
    let mut url = Some(format!("{base}/futures/v1/contracts?active=true&type=single&product_code.any_of={}&sort=last_trade_date.asc&limit=1000", codes.join(",")));
    while let Some(u) = url.take() {
        let body = get(&u, key, "contracts").await?;
        url = serde_json::from_str::<Value>(&body).ok().as_ref().and_then(next_url);
        pages.push(body);
        if pages.len() >= 10 {
            break;
        }
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (y, m, d) = super::types::civil_from_days(now.div_euclid(86400));
    parse_contracts(&pages, &format!("{y:04}-{m:02}-{d:02}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::types::SCALE;

    fn venue(timing: &str) -> Massive {
        Massive::new(DataKeys::with(&[("massive", "key", "MKEY"), ("massive", "timing", timing)]), Market::Stocks)
    }

    #[test]
    fn logs_in_and_subscribes_as_documented() {
        let v = venue("realtime");
        assert_eq!(v.url(), "wss://socket.massive.com/stocks");
        assert_eq!(venue("delayed").url(), "wss://delayed.massive.com/stocks");
        assert_eq!(venue("eod").check(), Err(NO_STREAM.into()));
        assert_eq!(Massive::new(DataKeys::default(), Market::Futures).check(), Err(NEED_KEY.into()));
        let f = Massive::new(DataKeys::with(&[("massive", "key", "MKEY")]), Market::Futures);
        assert_eq!((f.id(), f.url()), ("massive-futures", "wss://socket.massive.com/futures".to_string()));
        assert_eq!(serde_json::from_str::<Value>(&v.hello()[0]).unwrap(), serde_json::json!({"action":"auth","params":"MKEY"}));
        assert_eq!(v.hello_reply(r#"[{"ev":"status","status":"connected","message":"Connected Successfully"}]"#), None);
        assert_eq!(v.hello_reply(r#"[{"ev":"status","status":"auth_success","message":"authenticated"}]"#), Some(Ok(())));
        assert!(v.hello_reply(r#"[{"ev":"status","status":"auth_failed","message":"authentication failed"}]"#).unwrap().unwrap_err().contains("didn't accept"));
        assert_eq!(serde_json::from_str::<Value>(&v.subscribe(&["AAPL".into(), "MSFT".into()])[0]).unwrap(), serde_json::json!({"action":"subscribe","params":"T.AAPL,Q.AAPL,T.MSFT,Q.MSFT"}));
    }

    #[test]
    fn parses_the_documented_stream() {
        let mut p = MassiveParser::default();
        let ev = p.parse(r#"[{"ev":"Q","sym":"MSFT","bx":4,"bp":114.125,"bs":100,"ax":7,"ap":114.128,"as":160,"c":0,"i":[604],"t":1536036818784,"q":50385480,"z":3}]"#).unwrap();
        assert_eq!(ev, vec![MarketEvent::BookSnapshot { symbol: "MSFT".into(), levels: vec![LevelUpdate { side: BookSide::Bid, px: 114_125_000_000, qty: 100.0 }, LevelUpdate { side: BookSide::Ask, px: 114_128_000_000, qty: 160.0 }] }]);
        let ev = p.parse(r#"[{"ev":"T","sym":"MSFT","x":4,"i":"12345","z":3,"p":114.128,"s":100,"c":[0,12],"t":1536036818785,"q":3681328},{"ev":"T","sym":"MSFT","x":4,"i":"12346","z":3,"p":114.125,"s":30,"t":1536036818786,"q":3681329}]"#).unwrap();
        let MarketEvent::Trades { trades, .. } = &ev[0] else { panic!() };
        assert_eq!(trades.iter().map(|t| (t.side, t.qty, t.ts_ns)).collect::<Vec<_>>(), vec![(Some(Side::Buy), 100.0, 1_536_036_818_785_000_000), (Some(Side::Sell), 30.0, 1_536_036_818_786_000_000)]);
        // Futures trades as in the docs (sizes are contracts).
        let ev = p.parse(r#"{"ev":"T","sym":"ESZ4","z":3,"p":6051.75,"s":2,"t":1734103628363,"q":32599300}"#).unwrap();
        let MarketEvent::Trades { symbol, trades, .. } = &ev[0] else { panic!() };
        assert_eq!((symbol.as_str(), trades[0].px, trades[0].qty), ("ESZ4", 6051 * SCALE + 3 * SCALE / 4, 2.0));
        assert!(matches!(&p.parse(r#"[{"ev":"status","status":"max_connections","message":"Maximum number of websocket connections exceeded."}]"#).unwrap()[0], MarketEvent::Notice(m) if m.contains("one live connection")));
    }

    #[test]
    fn parses_rest_pages() {
        let (c, next) = parse_stock_bars(r#"{"adjusted":true,"next_url":"https://api.massive.com/v2/aggs/ticker/AAPL/range/1/day/1578114000000/2020-01-10?cursor=bGltaXQ9MiZzb3J0PWFzYw","queryCount":2,"request_id":"x","results":[{"c":75.0875,"h":75.15,"l":73.7975,"n":1,"o":74.06,"t":1577941200000,"v":135647456,"vw":74.6099}],"resultsCount":1,"status":"OK","ticker":"AAPL"}"#).unwrap();
        assert_eq!((c[0].t, c[0].close, c[0].volume), (1_577_941_200, 75_087_500_000, 135_647_456.0));
        assert!(next.unwrap().contains("cursor="));
        let (c, _) = parse_futures_bars(r#"{"results":[{"ticker":"GCJ5","window_start":1743458400000000000,"open":3150.1,"high":3175.0,"low":3149.2,"close":3170.4,"volume":12000,"transactions":3000,"session_end_date":"2025-04-01"}],"status":"OK"}"#).unwrap();
        assert_eq!((c[0].t, c[0].close), (1_743_458_400, 3_170_400_000_000));
        let (t, next) = parse_trades(r#"{"results":[{"conditions":[12,41],"decimal_size":"100.0","exchange":11,"id":"2","price":171.56,"sequence_number":1064,"sip_timestamp":1517562000016036700,"size":100,"tape":3},{"conditions":[12,41],"decimal_size":"5.5","exchange":11,"id":"1","price":171.55,"sequence_number":1063,"sip_timestamp":1517562000016036600,"size":5,"tape":3}],"status":"OK"}"#, Market::Stocks).unwrap();
        assert_eq!(t.iter().map(|x| (x.id, x.qty, x.side)).collect::<Vec<_>>(), vec![(1064, 100.0, Some(Side::Buy)), (1063, 5.5, Some(Side::Buy))]);
        assert_eq!(next, None);
        let (t, _) = parse_trades(r#"{"results":[{"timestamp":1734103628363000000,"price":6051.75,"size":3,"sequence_number":9,"ticker":"ESZ4"}],"status":"OK"}"#, Market::Futures).unwrap();
        assert_eq!(t[0].ts_ns, 1_734_103_628_363_000_000);
        let tick = parse_tickers(&[r#"{"results":[{"ticker":"ZZZ","name":"Zed Corp","type":"CS"},{"ticker":"SPY","name":"SPDR","type":"ETF"},{"ticker":"WARR.WS","type":"WARRANT"}]}"#.into()]).unwrap();
        assert_eq!(tick.iter().map(|p| p.symbol.as_str()).collect::<Vec<_>>(), vec!["SPY", "ZZZ"]);
        let c = parse_contracts(
            &[r#"{"results":[{"ticker":"ESZ6","product_code":"ES","last_trade_date":"2026-12-18","trade_tick_size":0.25,"type":"single","active":true},{"ticker":"ESH7","product_code":"ES","last_trade_date":"2027-03-19","trade_tick_size":0.25,"type":"single"},{"ticker":"ESZ5","product_code":"ES","last_trade_date":"2025-12-19","type":"single"},{"ticker":"NQZ6","product_code":"NQ","last_trade_date":"2026-12-18","trade_tick_size":0.25,"type":"single"},{"ticker":"XXZ6","product_code":"XX","last_trade_date":"2026-12-18"}]}"#.into()],
            "2026-12-02",
        )
        .unwrap();
        assert_eq!(c.iter().map(|p| p.symbol.as_str()).collect::<Vec<_>>(), vec!["NQZ6", "ESZ6", "ESH7"]);
        assert_eq!(c[0].name.as_deref(), Some("E-mini Nasdaq-100 · Dec 2026"));
        assert_eq!((c[0].tick, c[0].contract_size), (0.25, Some(20.0)));
    }
}
