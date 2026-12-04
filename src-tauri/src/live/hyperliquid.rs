//! Hyperliquid perpetuals, public market data (no account or API key):
//! WebSocket `l2Book` and `trades` over wss://api.hyperliquid.xyz/ws, plus the
//! `info` endpoint for markets and candles.
//!
//! - Markets: the main perp dex (BTC, ETH, HYPE…) and the builder-deployed
//!   (HIP-3) dexes, whose coins carry the dex name ("xyz:GOLD", "xyz:TSLA").
//!   The app calls a market `<coin>-PERP`.
//! - Book: Hyperliquid pushes the whole top 20 levels a side (at most every
//!   0.5 s) rather than changes. The parser turns each push into the changes
//!   since the last one, so the app's book code is the same as for other venues.
//! - Trades: `side` is the taker's ("B" bought, "A" sold). `tid` is a hash, not
//!   a counter, so the app's trade id is the time in ms with the low bits of
//!   `tid` (increasing, and the same again if a reconnect repeats a trade).
//! - No public API serves past trades, so footprint history is only what the
//!   app has seen live (kept on disk).
//! - The server drops connections that send nothing for 60 s: a ping goes out
//!   every 20 s.

use super::conn::{BoxFut, Parser, ProductInfo, Resync, Venue};
use super::types::{parse_fixed, parse_size, BookSide, Candle, Fixed, LevelUpdate, MarketEvent, Side, Trade, SCALE};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

pub const WS_URL: &str = "wss://api.hyperliquid.xyz/ws";
pub const INFO_URL: &str = "https://api.hyperliquid.xyz/info";
/// Suffix the app adds to Hyperliquid coins.
pub const SUFFIX: &str = "-PERP";

/// The venue's coin for an app symbol: "BTC-PERP" -> "BTC", "xyz:GOLD-PERP" -> "xyz:GOLD".
pub fn coin_of(symbol: &str) -> &str {
    symbol.strip_suffix(SUFFIX).unwrap_or(symbol)
}

pub fn symbol_of(coin: &str) -> String {
    format!("{coin}{SUFFIX}")
}

/// Price step at a price: 5 significant figures, at most 6 - szDecimals decimals,
/// and whole numbers always allowed (so never coarser than 1).
pub fn perp_tick(px: f64, sz_decimals: u32) -> f64 {
    let finest = 10f64.powi(-(6i32 - sz_decimals as i32).max(0));
    if !px.is_finite() || px <= 0.0 {
        return finest;
    }
    let sig = 10f64.powi(px.log10().floor() as i32 - 4);
    sig.min(1.0).max(finest)
}

/// Candle interval names by size in seconds.
const INTERVALS: &[(u32, &str)] = &[
    (60, "1m"),
    (180, "3m"),
    (300, "5m"),
    (900, "15m"),
    (1800, "30m"),
    (3600, "1h"),
    (7200, "2h"),
    (14400, "4h"),
    (28800, "8h"),
    (43200, "12h"),
    (86400, "1d"),
];

pub struct Hyperliquid {
    pub ws_url: String,
    pub info_url: String,
}

impl Default for Hyperliquid {
    fn default() -> Self {
        Hyperliquid { ws_url: WS_URL.into(), info_url: INFO_URL.into() }
    }
}

fn sub_frame(method: &str, kind: &str, coin: &str) -> String {
    serde_json::json!({ "method": method, "subscription": { "type": kind, "coin": coin } }).to_string()
}

impl Venue for Hyperliquid {
    fn id(&self) -> &'static str {
        "hyperliquid"
    }
    fn url(&self) -> String {
        self.ws_url.clone()
    }
    fn subscribe(&self, symbols: &[String]) -> Vec<String> {
        symbols.iter().flat_map(|s| [sub_frame("subscribe", "l2Book", coin_of(s)), sub_frame("subscribe", "trades", coin_of(s))]).collect()
    }
    fn unsubscribe(&self, symbols: &[String]) -> Vec<String> {
        symbols.iter().flat_map(|s| [sub_frame("unsubscribe", "l2Book", coin_of(s)), sub_frame("unsubscribe", "trades", coin_of(s))]).collect()
    }
    fn parser(&self) -> Box<dyn Parser> {
        Box::new(HyperliquidParser::default())
    }
    fn idle_timeout(&self) -> Duration {
        // A quiet market can go a while without a book change; pongs keep this alive.
        Duration::from_secs(45)
    }
    fn keepalive(&self) -> Option<(Duration, String)> {
        Some((Duration::from_secs(20), r#"{"method":"ping"}"#.to_string()))
    }
    fn has_past_trades(&self) -> bool {
        false
    }
    fn candle_sizes(&self) -> Vec<u32> {
        INTERVALS.iter().map(|i| i.0).collect()
    }
    fn history(&self, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        let url = self.info_url.clone();
        Box::pin(async move {
            let interval = INTERVALS.iter().find(|i| i.0 == granularity).map(|i| i.1).ok_or_else(|| format!("Hyperliquid has no {granularity}s candles"))?;
            let g = granularity as i64;
            let now_s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
            // Only the latest 5000 candles of a size exist; asking for more just returns fewer.
            let end_s = end.unwrap_or(now_s + g);
            let mut start_s = end_s - g * count.clamp(1, 5000) as i64;
            let mut out: Vec<Candle> = Vec::new();
            // A response may stop at 500 candles: carry on from the last one.
            for _ in 0..12 {
                let body = serde_json::json!({ "type": "candleSnapshot", "req": { "coin": coin_of(&symbol), "interval": interval, "startTime": start_s * 1000, "endTime": end_s * 1000 } });
                let page = parse_candles(&post(&url, &body, "Hyperliquid candles").await?)?;
                let Some(last) = page.last().map(|c| c.t) else { break };
                let before = out.len();
                for c in page {
                    if out.last().is_none_or(|l| c.t > l.t) {
                        out.push(c);
                    }
                }
                if out.len() == before || last + g >= end_s {
                    break;
                }
                start_s = last + g;
            }
            if let Some(e) = end {
                out.retain(|c| c.t < e);
            }
            Ok(out)
        })
    }
    fn products(&self) -> BoxFut<Result<Vec<ProductInfo>, String>> {
        let url = self.info_url.clone();
        Box::pin(async move {
            // The main dex, then every builder-deployed dex (failures there are skipped).
            let dexes = match post(&url, &serde_json::json!({ "type": "perpDexs" }), "Hyperliquid dexes").await {
                Ok(b) => parse_dexes(&b).unwrap_or_default(),
                Err(_) => Vec::new(),
            };
            let main = post(&url, &serde_json::json!({ "type": "metaAndAssetCtxs" }), "Hyperliquid markets").await?;
            let mut out = parse_markets("", &main)?;
            let extra = futures_util::future::join_all(dexes.iter().map(|d| {
                let url = url.clone();
                let d = d.clone();
                async move {
                    let body = post(&url, &serde_json::json!({ "type": "metaAndAssetCtxs", "dex": d }), "Hyperliquid markets").await.ok()?;
                    parse_markets(&d, &body).ok()
                }
            }))
            .await;
            for list in extra.into_iter().flatten() {
                out.extend(list);
            }
            out.sort_by(|a, b| b.volume_24h.total_cmp(&a.volume_24h));
            Ok(out)
        })
    }
}

async fn post(url: &str, body: &serde_json::Value, what: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent(concat!("FutureCharts/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    let mut tries = 0;
    loop {
        let resp = client.post(url).json(body).send().await.map_err(|e| format!("{what}: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| format!("{what}: {e}"))?;
        if status.as_u16() == 429 && tries < 4 {
            tries += 1;
            tokio::time::sleep(Duration::from_millis(1500 * tries)).await;
            continue;
        }
        if !status.is_success() {
            return Err(format!("{what}: HTTP {status}: {}", text.chars().take(200).collect::<String>()));
        }
        return Ok(text);
    }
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

#[derive(Deserialize)]
struct RawCandle {
    t: i64,
    o: String,
    h: String,
    l: String,
    c: String,
    v: String,
}

/// candleSnapshot: [{"t": open ms, "T", "s", "i", "o", "h", "l", "c", "v", "n"}, ...].
pub fn parse_candles(body: &str) -> Result<Vec<Candle>, String> {
    let rows: Vec<RawCandle> = serde_json::from_str(body).map_err(|e| format!("unreadable candles: {e}"))?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        out.push(Candle {
            t: r.t.div_euclid(1000),
            open: price_of(&r.o).ok_or("bad open")?,
            high: price_of(&r.h).ok_or("bad high")?,
            low: price_of(&r.l).ok_or("bad low")?,
            close: price_of(&r.c).ok_or("bad close")?,
            volume: parse_size(&r.v).ok_or("bad volume")?,
        });
    }
    out.sort_by_key(|c| c.t);
    Ok(out)
}

/// perpDexs: [null, {"name": "xyz", ...}, ...] -> the builder dex names.
pub fn parse_dexes(body: &str) -> Result<Vec<String>, String> {
    let v: Vec<Option<serde_json::Value>> = serde_json::from_str(body).map_err(|e| format!("unreadable dexes: {e}"))?;
    Ok(v.into_iter().flatten().filter_map(|d| d.get("name").and_then(|n| n.as_str()).map(String::from)).filter(|n| !n.is_empty()).collect())
}

/// metaAndAssetCtxs: [{"universe": [{name, szDecimals, isDelisted?}...]}, [{markPx, midPx, dayNtlVlm}...]].
pub fn parse_markets(dex: &str, body: &str) -> Result<Vec<ProductInfo>, String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|e| format!("unreadable markets: {e}"))?;
    let universe = v.get(0).and_then(|m| m.get("universe")).and_then(|u| u.as_array()).ok_or("no markets")?;
    let ctxs = v.get(1).and_then(|c| c.as_array()).cloned().unwrap_or_default();
    let mut out = Vec::new();
    for (i, m) in universe.iter().enumerate() {
        let Some(name) = m.get("name").and_then(|n| n.as_str()) else { continue };
        if m.get("isDelisted").and_then(|d| d.as_bool()) == Some(true) {
            continue;
        }
        let szd = m.get("szDecimals").and_then(|d| d.as_u64()).unwrap_or(0) as u32;
        let ctx = ctxs.get(i);
        let px = ctx.and_then(|c| c.get("midPx").and_then(num).or_else(|| c.get("markPx").and_then(num))).unwrap_or(0.0);
        let vol = ctx.and_then(|c| c.get("dayNtlVlm")).and_then(num).unwrap_or(0.0);
        // HIP-3 names already carry their dex ("xyz:GOLD"); make sure they do.
        let coin = if dex.is_empty() || name.contains(':') { name.to_string() } else { format!("{dex}:{name}") };
        let base = coin.rsplit(':').next().unwrap_or(&coin).to_string();
        let quote = if dex.is_empty() { "USDC".to_string() } else { dex.to_string() };
        out.push(ProductInfo { symbol: symbol_of(&coin), base, quote, tick: perp_tick(px, szd), price: px, volume_24h: vol, contract: Some("perp".into()), ..Default::default() });
    }
    Ok(out)
}

// ---------------------------------------------------------------- WebSocket

#[derive(Deserialize)]
struct WsMsg<'a> {
    channel: &'a str,
    #[serde(default, borrow)]
    data: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct WsLevel<'a> {
    px: &'a str,
    sz: &'a str,
}

#[derive(Deserialize)]
struct WsBook<'a> {
    coin: String,
    #[serde(borrow)]
    levels: [Vec<WsLevel<'a>>; 2],
}

#[derive(Deserialize)]
struct WsTrade<'a> {
    coin: String,
    side: &'a str,
    px: &'a str,
    sz: &'a str,
    time: i64,
    tid: u64,
}

/// The app's trade id: time in ms, then the low 20 bits of Hyperliquid's tid.
pub fn trade_id(time_ms: i64, tid: u64) -> u64 {
    ((time_ms.max(0) as u64) << 20) | (tid & 0xF_FFFF)
}

#[derive(Default)]
struct Levels {
    bids: BTreeMap<Fixed, f64>,
    asks: BTreeMap<Fixed, f64>,
}

#[derive(Default)]
pub struct HyperliquidParser {
    /// Each coin's last pushed book (to turn the next push into changes).
    books: HashMap<String, Levels>,
}

impl HyperliquidParser {
    fn book(&mut self, b: WsBook) -> Result<MarketEvent, Resync> {
        let mut next = Levels::default();
        for (side, list) in [(BookSide::Bid, &b.levels[0]), (BookSide::Ask, &b.levels[1])] {
            let map = if side == BookSide::Bid { &mut next.bids } else { &mut next.asks };
            for l in list {
                let px = price_of(l.px).ok_or_else(|| Resync(format!("unreadable price {}", l.px)))?;
                let qty = parse_size(l.sz).ok_or_else(|| Resync(format!("unreadable size {}", l.sz)))?;
                if qty > 0.0 {
                    map.insert(px, qty);
                }
            }
        }
        let symbol = symbol_of(&b.coin);
        let snapshot = !self.books.contains_key(&b.coin);
        let mut levels = Vec::new();
        if snapshot {
            levels.extend(next.bids.iter().map(|(&px, &qty)| LevelUpdate { side: BookSide::Bid, px, qty }));
            levels.extend(next.asks.iter().map(|(&px, &qty)| LevelUpdate { side: BookSide::Ask, px, qty }));
        } else {
            let prev = &self.books[&b.coin];
            for (side, old, new) in [(BookSide::Bid, &prev.bids, &next.bids), (BookSide::Ask, &prev.asks, &next.asks)] {
                for (&px, &q) in old {
                    if !new.contains_key(&px) {
                        levels.push(LevelUpdate { side, px, qty: 0.0 });
                    } else if new[&px] != q {
                        levels.push(LevelUpdate { side, px, qty: new[&px] });
                    }
                }
                for (&px, &q) in new {
                    if !old.contains_key(&px) {
                        levels.push(LevelUpdate { side, px, qty: q });
                    }
                }
            }
        }
        self.books.insert(b.coin, next);
        Ok(if snapshot { MarketEvent::BookSnapshot { symbol, levels } } else { MarketEvent::BookUpdate { symbol, levels } })
    }
}

impl Parser for HyperliquidParser {
    fn parse(&mut self, text: &str) -> Result<Vec<MarketEvent>, Resync> {
        let m: WsMsg = serde_json::from_str(text).map_err(|e| Resync(format!("unreadable message: {e}")))?;
        let mut out = Vec::new();
        match m.channel {
            "l2Book" => {
                let data = m.data.ok_or_else(|| Resync("book without data".into()))?;
                let b: WsBook = serde_json::from_str(data.get()).map_err(|e| Resync(format!("unreadable book: {e}")))?;
                out.push(self.book(b)?);
            }
            "trades" => {
                let Some(data) = m.data else { return Ok(out) };
                let list: Vec<WsTrade> = serde_json::from_str(data.get()).map_err(|e| Resync(format!("unreadable trades: {e}")))?;
                let mut by: Vec<(String, Vec<Trade>)> = Vec::new();
                for t in list {
                    let tr = Trade {
                        ts_ns: t.time * 1_000_000,
                        px: price_of(t.px).ok_or_else(|| Resync("bad trade price".into()))?,
                        qty: parse_size(t.sz).ok_or_else(|| Resync("bad trade size".into()))?,
                        side: match t.side {
                            "B" => Some(Side::Buy),
                            "A" => Some(Side::Sell),
                            _ => None,
                        },
                        id: trade_id(t.time, t.tid),
                    };
                    let symbol = symbol_of(&t.coin);
                    match by.iter_mut().find(|(s, _)| *s == symbol) {
                        Some((_, v)) => v.push(tr),
                        None => by.push((symbol, vec![tr])),
                    }
                }
                for (symbol, mut trades) in by {
                    trades.sort_by_key(|t| (t.ts_ns, t.id));
                    out.push(MarketEvent::Trades { symbol, trades, backfill: false });
                }
            }
            "subscriptionResponse" => {
                // A (re)subscribed book starts over with a snapshot.
                if let Some(d) = m.data {
                    let v: serde_json::Value = serde_json::from_str(d.get()).unwrap_or_default();
                    let sub = v.get("subscription").unwrap_or(&v);
                    if let (Some("l2Book"), Some(coin)) = (sub.get("type").and_then(|t| t.as_str()), sub.get("coin").and_then(|c| c.as_str())) {
                        self.books.remove(coin);
                    }
                }
            }
            "error" => {
                let msg = m.data.map(|d| serde_json::from_str::<String>(d.get()).unwrap_or_else(|_| d.get().to_string())).unwrap_or_else(|| "error".into());
                out.push(MarketEvent::Notice(format!("Hyperliquid: {msg}")));
            }
            // pong and anything else: traffic only.
            _ => {}
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticks_and_names() {
        assert_eq!(perp_tick(91234.0, 5), 1.0);
        assert_eq!(perp_tick(123456.0, 5), 1.0);
        assert!((perp_tick(3012.4, 4) - 0.1).abs() < 1e-12);
        assert!((perp_tick(142.37, 2) - 0.01).abs() < 1e-12);
        // 5 significant figures would allow 0.0000001 here, but 6 - szDecimals caps decimals at 6.
        assert!((perp_tick(0.012345, 0) - 1e-6).abs() < 1e-15);
        assert_eq!(coin_of("xyz:GOLD-PERP"), "xyz:GOLD");
        assert_eq!(symbol_of("kPEPE"), "kPEPE-PERP");
        assert!(trade_id(1_700_000_000_001, 5) > trade_id(1_700_000_000_000, 0xFFFFF));
    }

    #[test]
    fn book_pushes_become_changes() {
        let mut p = HyperliquidParser::default();
        let push = |bids: &str, asks: &str| format!(r#"{{"channel":"l2Book","data":{{"coin":"BTC","time":1764400000000,"levels":[[{bids}],[{asks}]]}}}}"#);
        let lv = |px: &str, sz: &str| format!(r#"{{"px":"{px}","sz":"{sz}","n":3}}"#);
        let first = p.parse(&push(&format!("{},{}", lv("91000", "1.5"), lv("90999", "2")), &lv("91001", "0.25"))).unwrap();
        let MarketEvent::BookSnapshot { symbol, levels } = &first[0] else { panic!("{first:?}") };
        assert_eq!((symbol.as_str(), levels.len()), ("BTC-PERP", 3));
        // 90999 gone, 91000 resized, 90998 new; asks unchanged.
        let second = p.parse(&push(&format!("{},{}", lv("91000", "1.75"), lv("90998", "4")), &lv("91001", "0.25"))).unwrap();
        let MarketEvent::BookUpdate { levels, .. } = &second[0] else { panic!("{second:?}") };
        let mut got: Vec<(i64, f64)> = levels.iter().map(|l| (l.px / SCALE, l.qty)).collect();
        got.sort_by_key(|g| g.0);
        assert_eq!(got, vec![(90998, 4.0), (90999, 0.0), (91000, 1.75)]);
        // A new subscription for the coin starts from a snapshot again.
        assert!(p.parse(r#"{"channel":"subscriptionResponse","data":{"method":"subscribe","subscription":{"type":"l2Book","coin":"BTC"}}}"#).unwrap().is_empty());
        assert!(matches!(p.parse(&push(&lv("91000", "1"), &lv("91001", "1"))).unwrap()[0], MarketEvent::BookSnapshot { .. }));
    }

    #[test]
    fn trades_pong_and_errors() {
        let mut p = HyperliquidParser::default();
        let msg = r#"{"channel":"trades","data":[
            {"coin":"xyz:GOLD","side":"A","px":"4123.4","sz":"0.5","hash":"0xab","time":1764400000123,"tid":918273645,"users":["0x1","0x2"]},
            {"coin":"xyz:GOLD","side":"B","px":"4123.5","sz":"1.25","hash":"0xcd","time":1764400000123,"tid":12,"users":["0x3","0x4"]}]}"#;
        let ev = p.parse(msg).unwrap();
        let MarketEvent::Trades { symbol, trades, backfill } = &ev[0] else { panic!() };
        assert_eq!((symbol.as_str(), *backfill, trades.len()), ("xyz:GOLD-PERP", false, 2));
        let buy = trades.iter().find(|t| t.side == Some(Side::Buy)).unwrap();
        assert_eq!((buy.px, buy.qty, buy.ts_ns), (4_123_500_000_000, 1.25, 1_764_400_000_123_000_000));
        assert!(trades[0].id < trades[1].id);
        assert!(p.parse(r#"{"channel":"pong"}"#).unwrap().is_empty());
        assert_eq!(p.parse(r#"{"channel":"error","data":"Invalid subscription"}"#).unwrap(), vec![MarketEvent::Notice("Hyperliquid: Invalid subscription".into())]);
    }

    #[test]
    fn rest_parsing() {
        let c = parse_candles(r#"[{"t":1681923600000,"T":1681924499999,"s":"BTC","i":"15m","o":"29295.0","c":"29258.0","h":"29309.0","l":"29250.0","v":"0.98639","n":189}]"#).unwrap();
        assert_eq!((c[0].t, c[0].open, c[0].volume), (1_681_923_600, 29_295_000_000_000, 0.98639));
        assert_eq!(parse_dexes(r#"[null,{"name":"xyz","fullName":"XYZ"},{"name":"flx"}]"#).unwrap(), vec!["xyz", "flx"]);
        let main = r#"[{"universe":[{"name":"BTC","szDecimals":5,"maxLeverage":40},{"name":"LOOM","szDecimals":1,"isDelisted":true},{"name":"ETH","szDecimals":4}]},
            [{"dayNtlVlm":"2000000000","markPx":"91234","midPx":"91233.5"},{"dayNtlVlm":"0","markPx":"0.05"},{"dayNtlVlm":"900000000","markPx":"3012.4","midPx":null}]]"#;
        let m = parse_markets("", main).unwrap();
        assert_eq!(m.iter().map(|p| p.symbol.as_str()).collect::<Vec<_>>(), ["BTC-PERP", "ETH-PERP"]);
        assert_eq!((m[0].tick, m[0].quote.as_str()), (1.0, "USDC"));
        assert!((m[1].tick - 0.1).abs() < 1e-12 && m[1].price == 3012.4);
        let xyz = r#"[{"universe":[{"name":"xyz:GOLD","szDecimals":4}]},[{"dayNtlVlm":"5000000","markPx":"4123.4"}]]"#;
        let g = parse_markets("xyz", xyz).unwrap();
        assert_eq!((g[0].symbol.as_str(), g[0].base.as_str(), g[0].quote.as_str()), ("xyz:GOLD-PERP", "GOLD", "xyz"));
    }
}
