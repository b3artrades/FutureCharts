//! Alpaca market data: US stocks and ETFs with your own API key (Settings → Data sources).
//!
//! - Live: wss://stream.data.alpaca.markets/v2/{iex|sip|delayed_sip}. Log in with
//!   `{"action":"auth","key","secret"}`, then subscribe to trades and quotes.
//!   The free plan streams IEX only (one exchange, a few % of US volume); Algo Trader
//!   Plus streams every exchange (SIP). One connection per account at a time.
//! - Trades don't say which side took liquidity, so each is classified against the
//!   latest quote (at or above the ask: buy; at or below the bid: sell; between: nearer
//!   side; at the middle: the tick rule). Past trades from REST use the tick rule.
//! - The "book" is the best bid and ask from quotes (one level each side).
//! - History: REST bars and trades from https://data.alpaca.markets, split-adjusted,
//!   from the same feed as the stream so volumes match.

use super::conn::{BoxFut, Parser, ProductInfo, Resync, TradesPage, Venue};
use super::keys::DataKeys;
use super::types::{fmt_rfc3339_ns, json_fixed, parse_rfc3339_ns, BookSide, Candle, Fixed, LevelUpdate, MarketEvent, Side, Trade};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const STREAM_URL: &str = "wss://stream.data.alpaca.markets";
pub const DATA_URL: &str = "https://data.alpaca.markets";
pub const LIVE_TRADING_URL: &str = "https://api.alpaca.markets";
pub const PAPER_TRADING_URL: &str = "https://paper-api.alpaca.markets";

/// Shown when there's no key yet.
pub const NEED_KEY: &str = "Add your Alpaca API key in Settings → Data sources";

/// Stocks listed first in the symbol search (the asset list has no volume to rank by).
pub const POPULAR: &[&str] = &[
    "SPY", "QQQ", "NVDA", "TSLA", "AAPL", "MSFT", "AMZN", "META", "GOOGL", "AMD", "AVGO", "IWM", "PLTR", "NFLX", "COIN", "MSTR", "SMCI", "TQQQ", "SQQQ", "SOXL", "DIA", "GOOG", "JPM", "BAC", "INTC", "MU", "UBER", "ARM", "HOOD", "SOFI", "BA", "DIS", "XOM", "WMT", "COST", "V", "MA", "UNH", "LLY", "CRM", "ORCL", "ADBE", "SHOP", "PYPL", "SNOW", "RIVN", "NIO", "F", "GM", "T",
];

pub struct Alpaca {
    pub keys: DataKeys,
    pub stream_url: String,
    pub data_url: String,
    /// Trading API hosts for the asset list (live, paper): keys work on one of them.
    pub trading_urls: Vec<String>,
    /// Paging tokens for past trades, by the cursor number handed out for them.
    tokens: Arc<Mutex<(u64, HashMap<u64, String>)>>,
}

impl Alpaca {
    pub fn new(keys: DataKeys) -> Self {
        Alpaca { keys, stream_url: STREAM_URL.into(), data_url: DATA_URL.into(), trading_urls: vec![LIVE_TRADING_URL.into(), PAPER_TRADING_URL.into()], tokens: Arc::new(Mutex::new((1, HashMap::new()))) }
    }

    /// Stream feed: "iex" (free plan), "sip" (all exchanges), or "delayed_sip".
    pub fn feed(&self) -> String {
        match self.keys.get("alpaca", "feed").as_str() {
            "sip" => "sip".into(),
            "delayed_sip" => "delayed_sip".into(),
            _ => "iex".into(),
        }
    }

    /// The REST feed matching the stream (delayed SIP history is SIP).
    fn rest_feed(&self) -> &'static str {
        if self.feed() == "iex" {
            "iex"
        } else {
            "sip"
        }
    }

    fn creds(&self) -> Result<(String, String), String> {
        let (id, secret) = (self.keys.get("alpaca", "key_id"), self.keys.get("alpaca", "secret"));
        if id.is_empty() || secret.is_empty() {
            return Err(NEED_KEY.into());
        }
        Ok((id, secret))
    }
}

/// Alpaca's documented stream errors, in words.
pub fn error_text(code: i64, msg: &str) -> String {
    let why = match code {
        402 => "Alpaca didn't accept the API key (check the key and secret in Settings → Data sources)",
        404 => "Alpaca's login timed out",
        405 => "Too many symbols for your Alpaca plan (the free plan streams 30)",
        406 => "Alpaca allows one live connection per account: another app (or another copy of FutureCharts) is using it",
        407 => "Alpaca dropped the connection: data arrived faster than it was read",
        409 => "Your Alpaca plan doesn't include this feed (the free plan has IEX only; pick IEX in Settings → Data sources)",
        410 => "Alpaca refused the subscription for this feed",
        _ => "",
    };
    if why.is_empty() {
        format!("Alpaca error {code}: {msg}")
    } else {
        why.to_string()
    }
}

fn sub_frame(action: &str, symbols: &[String]) -> String {
    serde_json::json!({ "action": action, "trades": symbols, "quotes": symbols }).to_string()
}

impl Venue for Alpaca {
    fn id(&self) -> &'static str {
        "alpaca"
    }
    fn url(&self) -> String {
        format!("{}/v2/{}", self.stream_url, self.feed())
    }
    fn check(&self) -> Result<(), String> {
        self.creds().map(|_| ())
    }
    fn hello(&self) -> Vec<String> {
        match self.creds() {
            Ok((key, secret)) => vec![serde_json::json!({ "action": "auth", "key": key, "secret": secret }).to_string()],
            Err(_) => Vec::new(),
        }
    }
    fn hello_reply(&self, text: &str) -> Option<Result<(), String>> {
        let list: Vec<Value> = match serde_json::from_str::<Value>(text).ok()? {
            Value::Array(a) => a,
            v => vec![v],
        };
        for m in &list {
            match m.get("T").and_then(Value::as_str) {
                Some("success") if m.get("msg").and_then(Value::as_str) == Some("authenticated") => return Some(Ok(())),
                Some("error") => {
                    let code = m.get("code").and_then(Value::as_i64).unwrap_or(0);
                    return Some(Err(error_text(code, m.get("msg").and_then(Value::as_str).unwrap_or(""))));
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
        Box::new(AlpacaParser::default())
    }
    fn idle_timeout(&self) -> Duration {
        // Quiet stocks (and the market at night) send nothing for long stretches; the keepalive
        // below gets an answer every 30 s, so 2 minutes of nothing means the connection is gone.
        Duration::from_secs(120)
    }
    fn keepalive(&self) -> Option<(Duration, String)> {
        // An empty subscribe changes nothing and is answered with the current subscriptions.
        Some((Duration::from_secs(30), serde_json::json!({ "action": "subscribe", "trades": [] }).to_string()))
    }
    fn history(&self, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        let creds = self.creds();
        let (base, feed) = (self.data_url.clone(), self.rest_feed());
        Box::pin(async move {
            let (id, secret) = creds?;
            fetch_bars(&base, &id, &secret, feed, &symbol, granularity, end, count).await
        })
    }
    fn candle_sizes(&self) -> Vec<u32> {
        vec![60, 300, 900, 3600, 86400]
    }
    fn trades_page(&self, symbol: String, cursor: Option<u64>) -> BoxFut<TradesPage> {
        let creds = self.creds();
        let (base, feed) = (self.data_url.clone(), self.rest_feed());
        let tokens = self.tokens.clone();
        Box::pin(async move {
            let (id, secret) = creds?;
            // Alpaca pages with a token string; the hub's cursor is a number standing for it.
            let token = match cursor {
                None => None,
                Some(c) => Some(tokens.lock().unwrap().1.remove(&c).ok_or("lost the place in Alpaca's trade pages")?),
            };
            let (trades, next) = fetch_trades(&base, &id, &secret, feed, &symbol, token).await?;
            let next = next.map(|t| {
                let mut g = tokens.lock().unwrap();
                let n = g.0;
                g.0 += 1;
                g.1.insert(n, t);
                n
            });
            Ok((trades, next))
        })
    }
    fn page_pause(&self) -> Duration {
        // The free plan allows 200 requests a minute.
        Duration::from_millis(320)
    }
    fn products(&self) -> BoxFut<Result<Vec<ProductInfo>, String>> {
        let creds = self.creds();
        let urls = self.trading_urls.clone();
        Box::pin(async move {
            let (id, secret) = creds?;
            // Paper keys (PK…) work on the paper host, live keys on the live one: try the likely one first.
            let mut order = urls.clone();
            if id.starts_with("PK") {
                order.reverse();
            }
            let mut last = String::new();
            for base in order {
                match fetch_assets(&base, &id, &secret).await {
                    Ok(list) => return Ok(list),
                    Err(e) => last = e,
                }
            }
            Err(last)
        })
    }
}

// ---------------------------------------------------------------- stream

/// Side of a trade from the quote at the time (Lee-Ready), else the tick rule.
pub fn classify(px: Fixed, quote: Option<(Fixed, Fixed)>, last: Option<(Fixed, Side)>) -> Side {
    if let Some((bid, ask)) = quote.filter(|(b, a)| *b > 0 && *a > 0 && a >= b) {
        if px >= ask {
            return Side::Buy;
        }
        if px <= bid {
            return Side::Sell;
        }
        let mid2 = bid + ask;
        if px * 2 > mid2 {
            return Side::Buy;
        }
        if px * 2 < mid2 {
            return Side::Sell;
        }
    }
    tick_rule(px, last)
}

/// Up from the last trade: buy; down: sell; unchanged: same side as the last one.
pub fn tick_rule(px: Fixed, last: Option<(Fixed, Side)>) -> Side {
    match last {
        Some((p, _)) if px > p => Side::Buy,
        Some((p, _)) if px < p => Side::Sell,
        Some((_, s)) => s,
        None => Side::Buy,
    }
}

#[derive(Default)]
pub struct AlpacaParser {
    /// Latest best bid and ask per symbol.
    quotes: HashMap<String, (Fixed, Fixed)>,
    /// Last trade price and side per symbol.
    last: HashMap<String, (Fixed, Side)>,
}

/// Quote sizes are in round lots of 100 shares.
const ROUND_LOT: f64 = 100.0;

impl Parser for AlpacaParser {
    fn parse(&mut self, text: &str) -> Result<Vec<MarketEvent>, Resync> {
        let list: Vec<Value> = match serde_json::from_str::<Value>(text) {
            Ok(Value::Array(a)) => a,
            Ok(v) => vec![v],
            Err(e) => return Err(Resync(format!("unreadable message: {e}"))),
        };
        let mut out = Vec::new();
        let mut by: Vec<(String, Vec<Trade>)> = Vec::new();
        for m in &list {
            let sym = m.get("S").and_then(Value::as_str).unwrap_or("").to_string();
            match m.get("T").and_then(Value::as_str) {
                Some("t") => {
                    let (Some(px), Some(ts)) = (m.get("p").and_then(json_fixed), m.get("t").and_then(Value::as_str).and_then(parse_rfc3339_ns)) else {
                        continue;
                    };
                    let qty = m.get("s").and_then(Value::as_f64).unwrap_or(0.0);
                    if qty <= 0.0 || px <= 0 {
                        continue;
                    }
                    let side = classify(px, self.quotes.get(&sym).copied(), self.last.get(&sym).copied());
                    self.last.insert(sym.clone(), (px, side));
                    let tr = Trade { ts_ns: ts, px, qty, side: Some(side), id: m.get("i").and_then(Value::as_u64).unwrap_or(0) };
                    match by.iter_mut().find(|(s, _)| *s == sym) {
                        Some((_, v)) => v.push(tr),
                        None => by.push((sym, vec![tr])),
                    }
                }
                Some("q") => {
                    let bp = m.get("bp").and_then(json_fixed).unwrap_or(0);
                    let ap = m.get("ap").and_then(json_fixed).unwrap_or(0);
                    let bs = m.get("bs").and_then(Value::as_f64).unwrap_or(0.0) * ROUND_LOT;
                    let asz = m.get("as").and_then(Value::as_f64).unwrap_or(0.0) * ROUND_LOT;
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
                Some("error") => {
                    let code = m.get("code").and_then(Value::as_i64).unwrap_or(0);
                    out.push(MarketEvent::Notice(error_text(code, m.get("msg").and_then(Value::as_str).unwrap_or(""))));
                }
                // success, subscription, corrections (c), cancels (x), bars: nothing to show.
                _ => {}
            }
        }
        for (symbol, mut trades) in by {
            trades.sort_by_key(|t| t.ts_ns);
            out.push(MarketEvent::Trades { symbol, trades, backfill: false });
        }
        Ok(out)
    }
}

// ---------------------------------------------------------------- REST

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent(concat!("FutureCharts/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())
}

/// GET with the key headers, retrying a few times when rate limited.
async fn get(url: &str, id: &str, secret: &str, what: &str) -> Result<String, String> {
    let client = client()?;
    let mut tries = 0u64;
    loop {
        let resp = client.get(url).header("APCA-API-KEY-ID", id).header("APCA-API-SECRET-KEY", secret).send().await.map_err(|e| format!("Alpaca {what}: {e}"))?;
        let status = resp.status();
        let body = resp.text().await.map_err(|e| format!("Alpaca {what}: {e}"))?;
        if status.as_u16() == 429 && tries < 5 {
            tries += 1;
            tokio::time::sleep(Duration::from_millis(1500 * tries)).await;
            continue;
        }
        if !status.is_success() {
            let msg = serde_json::from_str::<Value>(&body).ok().and_then(|v| v.get("message").and_then(Value::as_str).map(str::to_string)).unwrap_or_else(|| body.chars().take(200).collect());
            return Err(match status.as_u16() {
                401 | 403 => format!("Alpaca {what}: the API key was refused ({msg})"),
                _ => format!("Alpaca {what}: HTTP {status}: {msg}"),
            });
        }
        return Ok(body);
    }
}

/// Alpaca's timeframe for a candle size.
pub fn timeframe(secs: u32) -> Option<&'static str> {
    Some(match secs {
        60 => "1Min",
        300 => "5Min",
        900 => "15Min",
        3600 => "1Hour",
        86400 => "1Day",
        _ => return None,
    })
}

/// A list under `key`: `{key: [..]}` or, from the multi-symbol endpoints, `{key: {SYM: [..]}}`.
fn listed<'a>(v: &'a Value, key: &str, symbol: &str) -> Vec<&'a Value> {
    match v.get(key) {
        Some(Value::Array(a)) => a.iter().collect(),
        Some(Value::Object(m)) => m.get(symbol).and_then(Value::as_array).map(|a| a.iter().collect()).unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// Parses a bars page: candles (in the order given) and the next page token.
pub fn parse_bars(body: &str, symbol: &str) -> Result<(Vec<Candle>, Option<String>), String> {
    let v: Value = serde_json::from_str(body).map_err(|e| format!("unreadable Alpaca bars: {e}"))?;
    let mut out = Vec::new();
    for b in listed(&v, "bars", symbol) {
        let t = b.get("t").and_then(Value::as_str).and_then(parse_rfc3339_ns).ok_or("bad bar time")?;
        let f = |k: &str| b.get(k).and_then(json_fixed).ok_or(format!("bad bar {k}"));
        out.push(Candle { t: t.div_euclid(1_000_000_000), open: f("o")?, high: f("h")?, low: f("l")?, close: f("c")?, volume: b.get("v").and_then(Value::as_f64).unwrap_or(0.0) });
    }
    let next = v.get("next_page_token").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    Ok((out, next))
}

#[allow(clippy::too_many_arguments)]
pub async fn fetch_bars(base: &str, id: &str, secret: &str, feed: &str, symbol: &str, granularity: u32, end: Option<i64>, count: u32) -> Result<Vec<Candle>, String> {
    let tf = timeframe(granularity).ok_or(format!("Alpaca has no {granularity}-second bars"))?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let end_s = end.map(|e| e - 1).unwrap_or(now);
    // Stocks trade about 16 hours of 24 on weekdays: reach back far enough to find `count` bars.
    let span = (count as i64 * granularity as i64 * 3 + 5 * 86400).min(20 * 365 * 86400);
    let start_s = end_s - span;
    let mut all: Vec<Candle> = Vec::new();
    let mut token: Option<String> = None;
    while all.len() < count as usize {
        let limit = (count as usize - all.len()).min(10_000);
        let mut url = format!(
            "{base}/v2/stocks/bars?symbols={symbol}&timeframe={tf}&start={}&end={}&limit={limit}&feed={feed}&adjustment=split&sort=desc",
            fmt_rfc3339_ns(start_s * 1_000_000_000),
            fmt_rfc3339_ns(end_s * 1_000_000_000)
        );
        if let Some(t) = &token {
            url.push_str(&format!("&page_token={t}"));
        }
        let (page, next) = parse_bars(&get(&url, id, secret, "bars").await?, symbol)?;
        all.extend(page);
        match next {
            Some(t) => token = Some(t),
            None => break,
        }
    }
    // Newest first from Alpaca; the chart wants oldest first.
    all.sort_by_key(|c| c.t);
    all.dedup_by_key(|c| c.t);
    Ok(all)
}

/// Parses a trades page (newest first, as asked) and the next page token. Sides by the tick
/// rule, worked out oldest first; the oldest trade (nothing before it here) counts as a buy.
pub fn parse_trades(body: &str, symbol: &str) -> Result<(Vec<Trade>, Option<String>), String> {
    let v: Value = serde_json::from_str(body).map_err(|e| format!("unreadable Alpaca trades: {e}"))?;
    let mut out = Vec::new();
    for t in listed(&v, "trades", symbol) {
        let (Some(ts), Some(px)) = (t.get("t").and_then(Value::as_str).and_then(parse_rfc3339_ns), t.get("p").and_then(json_fixed)) else {
            return Err("bad Alpaca trade".into());
        };
        let qty = t.get("s").and_then(Value::as_f64).unwrap_or(0.0);
        if qty > 0.0 && px > 0 {
            out.push(Trade { ts_ns: ts, px, qty, side: None, id: t.get("i").and_then(Value::as_u64).unwrap_or(0) });
        }
    }
    let mut last: Option<(Fixed, Side)> = None;
    for tr in out.iter_mut().rev() {
        let s = tick_rule(tr.px, last);
        tr.side = Some(s);
        last = Some((tr.px, s));
    }
    let next = v.get("next_page_token").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    Ok((out, next))
}

/// Past trades, newest first: up to now (no token) or the page a token points to. Reaches
/// back 8 days (past trades load at most 3 days).
pub async fn fetch_trades(base: &str, id: &str, secret: &str, feed: &str, symbol: &str, token: Option<String>) -> Result<(Vec<Trade>, Option<String>), String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as i64).unwrap_or(0);
    let mut url = format!("{base}/v2/stocks/trades?symbols={symbol}&start={}&limit=10000&feed={feed}&sort=desc", fmt_rfc3339_ns(now - 8 * 86_400_000_000_000));
    if let Some(t) = token {
        url.push_str(&format!("&page_token={t}"));
    }
    parse_trades(&get(&url, id, secret, "trades").await?, symbol)
}

/// Parses the asset list: active US stocks and ETFs on the main exchanges, popular ones first.
pub fn parse_assets(body: &str) -> Result<Vec<ProductInfo>, String> {
    let list: Vec<Value> = serde_json::from_str(body).map_err(|e| format!("unreadable Alpaca assets: {e}"))?;
    const EXCHANGES: &[&str] = &["NYSE", "NASDAQ", "ARCA", "AMEX", "BATS", "NYSEARCA"];
    let mut out: Vec<ProductInfo> = list
        .iter()
        .filter(|a| a.get("status").and_then(Value::as_str) == Some("active") && a.get("tradable").and_then(Value::as_bool).unwrap_or(false))
        .filter(|a| a.get("exchange").and_then(Value::as_str).is_some_and(|x| EXCHANGES.contains(&x)))
        .filter_map(|a| {
            let symbol = a.get("symbol")?.as_str()?.to_string();
            let name = a.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            Some(ProductInfo { base: symbol.clone(), quote: "USD".into(), tick: 0.01, name: (!name.is_empty()).then_some(name), asset: Some("stocks".into()), symbol, ..Default::default() })
        })
        .collect();
    let rank = |s: &str| POPULAR.iter().position(|p| *p == s).unwrap_or(usize::MAX);
    out.sort_by(|a, b| rank(&a.symbol).cmp(&rank(&b.symbol)).then_with(|| a.symbol.cmp(&b.symbol)));
    Ok(out)
}

async fn fetch_assets(base: &str, id: &str, secret: &str) -> Result<Vec<ProductInfo>, String> {
    parse_assets(&get(&format!("{base}/v2/assets?status=active&asset_class=us_equity"), id, secret, "asset list").await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::types::SCALE;

    const C: Fixed = SCALE / 100;

    #[test]
    fn sides_from_quotes_then_ticks() {
        let q = Some((100 * SCALE, 100 * SCALE + 2 * C));
        assert_eq!(classify(100 * SCALE + 2 * C, q, None), Side::Buy);
        assert_eq!(classify(100 * SCALE, q, None), Side::Sell);
        assert_eq!(classify(100 * SCALE + 3 * C / 2, q, None), Side::Buy);
        assert_eq!(classify(100 * SCALE + C / 2, q, None), Side::Sell);
        // At the middle: tick rule.
        assert_eq!(classify(100 * SCALE + C, q, Some((100 * SCALE, Side::Sell))), Side::Buy);
        assert_eq!(classify(100 * SCALE + C, q, Some((100 * SCALE + 2 * C, Side::Buy))), Side::Sell);
        assert_eq!(classify(100 * SCALE + C, q, Some((100 * SCALE + C, Side::Sell))), Side::Sell);
        // No quote (or a crossed one): tick rule.
        assert_eq!(classify(5 * SCALE, None, Some((4 * SCALE, Side::Sell))), Side::Buy);
        assert_eq!(classify(5 * SCALE, Some((6 * SCALE, 5 * SCALE)), Some((6 * SCALE, Side::Buy))), Side::Sell);
    }

    #[test]
    fn parses_the_documented_stream() {
        let a = Alpaca::new(DataKeys::with(&[("alpaca", "key_id", "PKTEST"), ("alpaca", "secret", "s3cret")]));
        assert_eq!(a.url(), "wss://stream.data.alpaca.markets/v2/iex");
        assert_eq!(a.hello_reply(r#"[{"T":"success","msg":"connected"}]"#), None);
        assert_eq!(a.hello_reply(r#"[{"T":"success","msg":"authenticated"}]"#), Some(Ok(())));
        assert!(a.hello_reply(r#"[{"T":"error","code":402,"msg":"auth failed"}]"#).unwrap().unwrap_err().contains("didn't accept"));
        assert!(a.hello_reply(r#"[{"T":"error","code":406,"msg":"connection limit exceeded"}]"#).unwrap().unwrap_err().contains("one live connection"));
        let hello: Value = serde_json::from_str(&a.hello()[0]).unwrap();
        assert_eq!(hello, serde_json::json!({"action":"auth","key":"PKTEST","secret":"s3cret"}));
        let sub: Value = serde_json::from_str(&a.subscribe(&["AAPL".into()])[0]).unwrap();
        assert_eq!(sub, serde_json::json!({"action":"subscribe","trades":["AAPL"],"quotes":["AAPL"]}));

        let mut p = AlpacaParser::default();
        let ev = p.parse(r#"[{"T":"q","S":"AMD","bx":"U","bp":87.66,"bs":1,"ax":"Q","ap":87.68,"as":4,"c":["R"],"t":"2021-02-22T15:51:44.2Z","z":"C"}]"#).unwrap();
        assert_eq!(ev, vec![MarketEvent::BookSnapshot { symbol: "AMD".into(), levels: vec![LevelUpdate { side: BookSide::Bid, px: 8766 * C, qty: 100.0 }, LevelUpdate { side: BookSide::Ask, px: 8768 * C, qty: 400.0 }] }]);
        // Two trades in one message, newest first: put in time order, sides from the quote.
        let ev = p
            .parse(r#"[{"T":"t","i":2,"S":"AMD","x":"V","p":87.66,"s":50,"c":["@"],"t":"2021-02-22T15:51:45.1Z","z":"C"},{"T":"t","i":1,"S":"AMD","x":"V","p":87.68,"s":100,"c":["@"],"t":"2021-02-22T15:51:45.0Z","z":"C"}]"#)
            .unwrap();
        let MarketEvent::Trades { symbol, trades, .. } = &ev[0] else { panic!("{ev:?}") };
        assert_eq!(symbol, "AMD");
        assert_eq!(trades.iter().map(|t| (t.id, t.side, t.qty)).collect::<Vec<_>>(), vec![(1, Some(Side::Buy), 100.0), (2, Some(Side::Sell), 50.0)]);
        assert_eq!(trades[0].ts_ns, parse_rfc3339_ns("2021-02-22T15:51:45.0Z").unwrap());
        // Errors become notices; other messages are ignored.
        assert_eq!(p.parse(r#"[{"T":"error","code":405,"msg":"symbol limit exceeded"}]"#).unwrap(), vec![MarketEvent::Notice(error_text(405, ""))]);
        assert!(p.parse(r#"[{"T":"subscription","trades":["AMD"],"quotes":["AMD"],"bars":[]}]"#).unwrap().is_empty());
        assert!(p.parse(r#"[{"T":"x","S":"GOOGL","i":465,"x":"D","p":105.31,"s":300,"a":"C","z":"C","t":"2023-04-06T13:15:42.83540958Z"}]"#).unwrap().is_empty());
    }

    #[test]
    fn needs_a_key_and_picks_the_feed() {
        let a = Alpaca::new(DataKeys::default());
        assert_eq!(a.check(), Err(NEED_KEY.to_string()));
        assert!(a.hello().is_empty());
        let a = Alpaca::new(DataKeys::with(&[("alpaca", "key_id", "AK1"), ("alpaca", "secret", "x"), ("alpaca", "feed", "sip")]));
        assert!(a.check().is_ok());
        assert_eq!(a.url(), "wss://stream.data.alpaca.markets/v2/sip");
        assert_eq!(a.rest_feed(), "sip");
    }

    #[test]
    fn parses_rest_pages() {
        // Multi-symbol shape (bars keyed by symbol), newest first.
        let body = r#"{"bars":{"AAPL":[{"t":"2026-11-27T15:31:00Z","o":230.1,"h":230.5,"l":230.0,"c":230.4,"v":1200,"n":20,"vw":230.2},{"t":"2026-11-27T15:30:00Z","o":230,"h":230.2,"l":229.9,"c":230.1,"v":900,"n":12,"vw":230.05}]},"next_page_token":"QUFQTHwy"}"#;
        let (c, next) = parse_bars(body, "AAPL").unwrap();
        assert_eq!(c.len(), 2);
        assert_eq!(c[1].open, 230 * SCALE);
        assert_eq!(c[0].t, parse_rfc3339_ns("2026-11-27T15:31:00Z").unwrap() / 1_000_000_000);
        assert_eq!(next.as_deref(), Some("QUFQTHwy"));
        // Single-symbol shape, no more pages.
        let (c, next) = parse_bars(r#"{"bars":[{"t":"2026-11-27T15:30:00Z","o":1,"h":1,"l":1,"c":1,"v":5}],"symbol":"SPY","next_page_token":null}"#, "SPY").unwrap();
        assert_eq!((c.len(), next), (1, None));
        // Trades newest first; tick rule worked out oldest first.
        let body = r#"{"trades":{"AAPL":[{"t":"2026-11-27T15:30:02Z","x":"V","p":230.02,"s":10,"c":["@"],"i":3,"z":"C"},{"t":"2026-11-27T15:30:01Z","x":"V","p":230.03,"s":5,"c":["@"],"i":2,"z":"C"},{"t":"2026-11-27T15:30:00Z","x":"V","p":230.01,"s":1,"c":["@"],"i":1,"z":"C"}]},"next_page_token":null}"#;
        let (t, next) = parse_trades(body, "AAPL").unwrap();
        assert_eq!(t.iter().map(|x| (x.id, x.side)).collect::<Vec<_>>(), vec![(3, Some(Side::Sell)), (2, Some(Side::Buy)), (1, Some(Side::Buy))]);
        assert_eq!(next, None);
        // Assets: active, tradable, main exchanges; popular first.
        let body = r#"[{"symbol":"ZZZ","name":"Zed","exchange":"NYSE","status":"active","tradable":true},{"symbol":"AAPL","name":"Apple Inc. Common Stock","exchange":"NASDAQ","status":"active","tradable":true},{"symbol":"OTCX","exchange":"OTC","status":"active","tradable":true},{"symbol":"OLD","exchange":"NYSE","status":"inactive","tradable":false},{"symbol":"SPY","name":"SPDR S&P 500 ETF Trust","exchange":"ARCA","status":"active","tradable":true}]"#;
        let a = parse_assets(body).unwrap();
        assert_eq!(a.iter().map(|p| p.symbol.as_str()).collect::<Vec<_>>(), vec!["SPY", "AAPL", "ZZZ"]);
        assert_eq!(a[1].name.as_deref(), Some("Apple Inc. Common Stock"));
        assert_eq!(a[1].asset.as_deref(), Some("stocks"));
    }
}
