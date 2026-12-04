//! Coinbase Advanced Trade public market data (no account or API key):
//! `level2` (full book snapshot, then new size per level), `market_trades`
//! and `heartbeats` over wss://advanced-trade-ws.coinbase.com, and 1-minute,
//! 1-hour and 1-day candles from the public REST API for history.
//!
//! - `market_trades` reports the *maker's* side, so it is flipped to get the aggressor.
//! - `sequence_num` counts every message on the connection; a gap means a
//!   message was lost, so the connection starts over for a fresh snapshot.
//!
//! The same feed serves Coinbase Derivatives (US futures, CFTC regulated) as a
//! second venue (`Coinbase::derivatives()`): dated futures (crypto, metals,
//! energy, equity indexes) and US perps, with product ids like
//! "BIT-26DEC26-CDE". Prices are per unit of the underlying; sizes are
//! contracts. Past trades come from the public `ticker` endpoint, paged back
//! by time (the Exchange trades API is spot only).

use super::conn::{BoxFut, Parser, ProductInfo, Resync, TradesPage, Venue};
use super::types::{parse_fixed, parse_rfc3339_ns, parse_size, BookSide, Candle, LevelUpdate, MarketEvent, Side, Trade};
use super::book::SeqCheck;
use serde::Deserialize;

pub const WS_URL: &str = "wss://advanced-trade-ws.coinbase.com";
pub const REST_URL: &str = "https://api.coinbase.com/api/v3/brokerage/market/products";
/// Coinbase Exchange public REST: past trades, 1000 a page, paged backwards by trade id.
pub const TRADES_URL: &str = "https://api.exchange.coinbase.com/products";

pub struct Coinbase {
    pub ws_url: String,
    pub rest_url: String,
    pub trades_url: String,
    /// Coinbase Derivatives (US futures and perps) instead of spot.
    pub derivatives: bool,
}

impl Default for Coinbase {
    fn default() -> Self {
        Self { ws_url: WS_URL.into(), rest_url: REST_URL.into(), trades_url: TRADES_URL.into(), derivatives: false }
    }
}

impl Coinbase {
    /// Coinbase Derivatives: the same public feed and REST API, futures products.
    pub fn derivatives() -> Self {
        Self { derivatives: true, ..Self::default() }
    }
}

fn frame(kind: &str, channel: &str, symbols: &[String]) -> String {
    serde_json::json!({ "type": kind, "channel": channel, "product_ids": symbols }).to_string()
}

impl Venue for Coinbase {
    fn id(&self) -> &'static str {
        if self.derivatives {
            "coinbase-deriv"
        } else {
            "coinbase"
        }
    }
    fn url(&self) -> String {
        self.ws_url.clone()
    }
    fn subscribe(&self, symbols: &[String]) -> Vec<String> {
        // Heartbeats keep quiet subscriptions open (Coinbase closes idle channels after 60-90 s).
        vec![frame("subscribe", "heartbeats", &[]), frame("subscribe", "level2", symbols), frame("subscribe", "market_trades", symbols)]
    }
    fn unsubscribe(&self, symbols: &[String]) -> Vec<String> {
        vec![frame("unsubscribe", "level2", symbols), frame("unsubscribe", "market_trades", symbols)]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Box::new(CoinbaseParser::default())
    }
    fn history(&self, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        let base = self.rest_url.clone();
        Box::pin(async move { fetch_candles(&base, &symbol, granularity, end, count).await })
    }
    fn candle_sizes(&self) -> Vec<u32> {
        vec![60, 300, 900, 1800, 3600, 7200, 14400, 21600, 86400]
    }
    fn products(&self) -> BoxFut<Result<Vec<ProductInfo>, String>> {
        let base = self.rest_url.clone();
        let deriv = self.derivatives;
        Box::pin(async move {
            if deriv {
                fetch_futures(&base).await
            } else {
                fetch_products(&base).await
            }
        })
    }
    fn trades_page(&self, symbol: String, cursor: Option<u64>) -> BoxFut<TradesPage> {
        if self.derivatives {
            let base = self.rest_url.clone();
            return Box::pin(async move { fetch_ticker_page(&base, &symbol, cursor).await });
        }
        let base = self.trades_url.clone();
        Box::pin(async move { fetch_trades_page(&base, &symbol, cursor).await })
    }
    fn page_pause(&self) -> std::time::Duration {
        // Public endpoints allow 10 requests a second (15 in bursts). Spot fetches SPOT_PAGES pages
        // per call: one call every 900 ms is under 9 a second. The time from one call's start to
        // the next (the request's own round trip counts).
        std::time::Duration::from_millis(if self.derivatives { 120 } else { 900 })
    }
}

#[derive(Deserialize)]
struct Msg {
    #[serde(default)]
    channel: String,
    sequence_num: Option<u64>,
    #[serde(default)]
    events: Vec<Event>,
    #[serde(rename = "type")]
    kind: Option<String>,
    message: Option<String>,
}

#[derive(Deserialize)]
struct Event {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    product_id: String,
    #[serde(default)]
    updates: Vec<L2Update>,
    #[serde(default)]
    trades: Vec<WsTrade>,
}

#[derive(Deserialize)]
struct L2Update {
    side: String,
    price_level: String,
    new_quantity: String,
}

#[derive(Deserialize)]
struct WsTrade {
    trade_id: String,
    product_id: String,
    price: String,
    size: String,
    side: String,
    time: String,
}

#[derive(Default)]
pub struct CoinbaseParser {
    seq: SeqCheck,
}

fn bad(what: &str) -> Resync {
    Resync(format!("unreadable {what}"))
}

impl Parser for CoinbaseParser {
    fn parse(&mut self, text: &str) -> Result<Vec<MarketEvent>, Resync> {
        let m: Msg = serde_json::from_str(text).map_err(|e| Resync(format!("unreadable message: {e}")))?;
        if m.kind.as_deref() == Some("error") {
            // Bad product ids and the like: report, don't loop on reconnects.
            return Ok(vec![MarketEvent::Notice(m.message.unwrap_or_else(|| "error".into()))]);
        }
        if let Some(s) = m.sequence_num {
            if let Err((want, got)) = self.seq.next(s) {
                return Err(Resync(format!("message {got} arrived, expected {want}")));
            }
        }
        let mut out = Vec::new();
        match m.channel.as_str() {
            "l2_data" => {
                for e in m.events {
                    let mut levels = Vec::with_capacity(e.updates.len());
                    for u in &e.updates {
                        let side = match u.side.as_str() {
                            "bid" => BookSide::Bid,
                            "offer" | "ask" => BookSide::Ask,
                            _ => return Err(bad("book side")),
                        };
                        let px = parse_fixed(&u.price_level).ok_or_else(|| bad("book price"))?;
                        let qty = parse_size(&u.new_quantity).ok_or_else(|| bad("book size"))?;
                        levels.push(LevelUpdate { side, px, qty });
                    }
                    let symbol = e.product_id;
                    out.push(if e.kind == "snapshot" { MarketEvent::BookSnapshot { symbol, levels } } else { MarketEvent::BookUpdate { symbol, levels } });
                }
            }
            "market_trades" => {
                for e in m.events {
                    let backfill = e.kind == "snapshot";
                    // Group by product (one event can carry several).
                    let mut by: Vec<(String, Vec<Trade>)> = Vec::new();
                    for t in &e.trades {
                        let maker = match t.side.as_str() {
                            "BUY" => Side::Buy,
                            "SELL" => Side::Sell,
                            _ => return Err(bad("trade side")),
                        };
                        let tr = Trade {
                            ts_ns: parse_rfc3339_ns(&t.time).ok_or_else(|| bad("trade time"))?,
                            px: parse_fixed(&t.price).ok_or_else(|| bad("trade price"))?,
                            qty: parse_size(&t.size).ok_or_else(|| bad("trade size"))?,
                            side: Some(maker.flip()),
                            id: t.trade_id.parse().unwrap_or(0),
                        };
                        match by.iter_mut().find(|(p, _)| *p == t.product_id) {
                            Some((_, v)) => v.push(tr),
                            None => by.push((t.product_id.clone(), vec![tr])),
                        }
                    }
                    for (symbol, mut trades) in by {
                        // Messages list newest first; the chart wants time order.
                        trades.sort_by_key(|t| (t.ts_ns, t.id));
                        out.push(MarketEvent::Trades { symbol, trades, backfill });
                    }
                }
            }
            // heartbeats, subscriptions: nothing to pass on, but they count as traffic.
            _ => {}
        }
        Ok(out)
    }
}

#[derive(Deserialize)]
struct ProductsResp {
    #[serde(default)]
    products: Vec<RestProduct>,
}

#[derive(Deserialize)]
struct RestProduct {
    product_id: String,
    #[serde(default)]
    price: String,
    #[serde(default)]
    price_increment: String,
    #[serde(default)]
    quote_increment: String,
    #[serde(default)]
    base_name: String,
    #[serde(default)]
    quote_name: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    trading_disabled: bool,
    #[serde(default)]
    is_disabled: bool,
    #[serde(default)]
    approximate_quote_24h_volume: String,
    #[serde(default)]
    alias: String,
}

/// Parses the public products list: tradable spot pairs, most traded first.
/// Pairs that share another pair's book (BTC-USDC is BTC-USD's book) are left out.
pub fn parse_products(body: &str) -> Result<Vec<ProductInfo>, String> {
    let r: ProductsResp = serde_json::from_str(body).map_err(|e| format!("unreadable products: {e}"))?;
    let ids: std::collections::HashSet<&str> = r.products.iter().map(|p| p.product_id.as_str()).collect();
    let num = |s: &str| s.trim().parse::<f64>().unwrap_or(0.0);
    let mut out: Vec<ProductInfo> = r
        .products
        .iter()
        .filter(|p| !p.trading_disabled && !p.is_disabled && (p.status.is_empty() || p.status.eq_ignore_ascii_case("online")))
        .filter(|p| p.alias.is_empty() || p.alias == p.product_id || !ids.contains(p.alias.as_str()))
        .filter_map(|p| {
            let tick = [num(&p.price_increment), num(&p.quote_increment)].into_iter().find(|t| *t > 0.0)?;
            let (b, q) = p.product_id.split_once('-')?;
            Some(ProductInfo {
                symbol: p.product_id.clone(),
                base: if p.base_name.is_empty() { b.to_string() } else { p.base_name.clone() },
                quote: if p.quote_name.is_empty() { q.to_string() } else { p.quote_name.clone() },
                tick,
                price: num(&p.price),
                volume_24h: num(&p.approximate_quote_24h_volume),
                ..Default::default()
            })
        })
        .collect();
    out.sort_by(|a, b| b.volume_24h.total_cmp(&a.volume_24h));
    Ok(out)
}

async fn fetch_products(base: &str) -> Result<Vec<ProductInfo>, String> {
    let client = client()?;
    let (status, body) = get_retry(&client, &format!("{base}?product_type=SPOT&limit=2000"), "Coinbase products").await?;
    if !status.is_success() {
        return Err(format!("Coinbase products: HTTP {status}: {}", body.chars().take(200).collect::<String>()));
    }
    parse_products(&body)
}

#[derive(Deserialize)]
struct RestTrade {
    time: String,
    trade_id: u64,
    price: String,
    size: String,
    side: String,
}

/// Parses an Exchange trades page (newest first). `side` is the maker's, so it is flipped.
pub fn parse_trades_page(body: &str) -> Result<Vec<Trade>, String> {
    let list: Vec<RestTrade> = serde_json::from_str(body).map_err(|e| format!("unreadable trades: {e}"))?;
    list.iter()
        .map(|t| {
            let maker = match t.side.as_str() {
                "buy" | "BUY" => Side::Buy,
                "sell" | "SELL" => Side::Sell,
                s => return Err(format!("bad trade side {s}")),
            };
            Ok(Trade {
                ts_ns: parse_rfc3339_ns(&t.time).ok_or("bad trade time")?,
                px: parse_fixed(&t.price).ok_or("bad trade price")?,
                qty: parse_size(&t.size).ok_or("bad trade size")?,
                side: Some(maker.flip()),
                id: t.trade_id,
            })
        })
        .collect()
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .user_agent(concat!("FutureCharts/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())
}

/// GET with a few retries on HTTP 429 (rate limited). Returns status and body.
async fn get_retry(client: &reqwest::Client, url: &str, what: &str) -> Result<(reqwest::StatusCode, String), String> {
    let mut tries = 0;
    loop {
        let resp = client.get(url).send().await.map_err(|e| format!("{what}: {e}"))?;
        let status = resp.status();
        let body = resp.text().await.map_err(|e| format!("{what}: {e}"))?;
        if status.as_u16() == 429 && tries < 5 {
            tries += 1;
            tokio::time::sleep(std::time::Duration::from_millis(400 * tries)).await;
            continue;
        }
        return Ok((status, body));
    }
}

/// Spot pages fetched at once (trade ids are consecutive, so where each starts is known).
const SPOT_PAGES: u64 = 8;

async fn fetch_trades_page(base: &str, symbol: &str, cursor: Option<u64>) -> Result<(Vec<Trade>, Option<u64>), String> {
    let client = client()?;
    let one = |c: Option<u64>| {
        let client = client.clone();
        let url = match c {
            Some(c) => format!("{base}/{symbol}/trades?limit=1000&after={c}"),
            None => format!("{base}/{symbol}/trades?limit=1000"),
        };
        async move {
            let (status, body) = get_retry(&client, &url, "Coinbase trades").await?;
            if !status.is_success() {
                return Err(format!("Coinbase trades: HTTP {status}: {}", body.chars().take(200).collect::<String>()));
            }
            parse_trades_page(&body)
        }
    };
    let Some(c) = cursor else {
        // The newest page: its lowest id tells where the older pages start.
        let page = one(None).await?;
        let next = if page.len() < 1000 { None } else { page.iter().map(|t| t.id).min() };
        return Ok((page, next));
    };
    // `after=c` is the 1000 ids below c: SPOT_PAGES of those at once.
    let cursors: Vec<u64> = (0..SPOT_PAGES).map(|k| c.saturating_sub(k * 1000)).filter(|&x| x > 1).collect();
    let mut all = Vec::with_capacity(cursors.len() * 1000);
    let mut short = cursors.len() < SPOT_PAGES as usize;
    for r in futures_util::future::join_all(cursors.iter().map(|&x| one(Some(x)))).await {
        let page = r?;
        // A short page: the start of the market's trades.
        short |= page.len() < 1000;
        all.extend(page);
    }
    all.sort_by_key(|t| std::cmp::Reverse(t.id));
    all.dedup_by_key(|t| t.id);
    let next = (!short).then(|| c.saturating_sub(SPOT_PAGES * 1000)).filter(|&x| x > 1);
    Ok((all, next))
}


// ------------------------------------------------------- Coinbase Derivatives

fn jstr(v: &serde_json::Value, key: &str) -> String {
    match v.get(key) {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn jnum(v: &serde_json::Value, key: &str) -> f64 {
    jstr(v, key).trim().parse::<f64>().ok().filter(|x| x.is_finite()).unwrap_or(0.0)
}

/// "Dec 2026" from an RFC 3339 time.
fn month_year(ts_ns: i64) -> String {
    const M: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    // Civil date from days since 1970 (Howard Hinnant's algorithm).
    let z = ts_ns.div_euclid(86_400_000_000_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{} {}", M[(m - 1) as usize], y)
}

/// Parses the futures products list (`product_type=FUTURE`): US (FCM) contracts
/// still trading, dated futures and perps, most traded first.
pub fn parse_futures(body: &str, now_s: i64) -> Result<Vec<ProductInfo>, String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|e| format!("unreadable products: {e}"))?;
    let list = v.get("products").and_then(|p| p.as_array()).ok_or("no products")?;
    let mut out = Vec::new();
    for p in list {
        let id = jstr(p, "product_id");
        let Some(d) = p.get("future_product_details") else { continue };
        let venue = jstr(p, "product_venue");
        // International (INTX) perps aren't for US customers; this venue is the US exchange.
        if id.is_empty() || venue == "INTX" || id.ends_with("-INTX") {
            continue;
        }
        let flag = |k: &str| p.get(k).and_then(|b| b.as_bool()).unwrap_or(false);
        if flag("view_only") || flag("is_disabled") {
            continue;
        }
        let expiry = parse_rfc3339_ns(&jstr(d, "contract_expiry"));
        let perp = jstr(d, "contract_expiry_type") == "PERPETUAL";
        if !perp && expiry.is_some_and(|e| e / 1_000_000_000 < now_s) {
            continue;
        }
        let tick = [jnum(p, "price_increment"), jnum(p, "quote_increment")].into_iter().find(|t| *t > 0.0);
        let Some(tick) = tick else { continue };
        let price = jnum(p, "price");
        let size = Some(jnum(d, "contract_size")).filter(|x| *x > 0.0);
        let mut vol = jnum(p, "approximate_quote_24h_volume");
        if vol <= 0.0 {
            vol = jnum(p, "volume_24h") * price * size.unwrap_or(1.0);
        }
        let root = jstr(d, "contract_root_unit");
        let base = if root.is_empty() { id.split('-').next().unwrap_or(&id).to_string() } else { root };
        let group = [jstr(d, "group_description"), jstr(d, "display_name"), jstr(p, "display_name")].into_iter().find(|x| !x.is_empty()).unwrap_or_else(|| id.clone());
        // "nano Bitcoin Perp Style Futures" -> "nano Bitcoin Perp" (the expiry was dropped in Oct 2026).
        let group = group.replace("Perp Style Futures", "Perp").replace("Perp-Style Futures", "Perp");
        let name = match (perp, expiry) {
            (false, Some(e)) => format!("{group} · {}", month_year(e)),
            _ => group,
        };
        let asset = jstr(d, "futures_asset_type").trim_start_matches("FUTURES_ASSET_TYPE_").to_ascii_lowercase();
        out.push(ProductInfo {
            symbol: id,
            base,
            quote: "USD".into(),
            tick,
            price,
            volume_24h: vol,
            contract: Some(if perp { "perp" } else { "future" }.into()),
            name: Some(name),
            contract_size: size,
            expiry: if perp { None } else { expiry.map(|e| e / 1_000_000_000) },
            asset: Some(asset).filter(|a| !a.is_empty() && a != "unknown"),
        });
    }
    out.sort_by(|a, b| b.volume_24h.total_cmp(&a.volume_24h));
    Ok(out)
}

async fn fetch_futures(base: &str) -> Result<Vec<ProductInfo>, String> {
    let client = client()?;
    let (status, body) = get_retry(&client, &format!("{base}?product_type=FUTURE&limit=1000"), "Coinbase Derivatives products").await?;
    if !status.is_success() {
        return Err(format!("Coinbase Derivatives products: HTTP {status}: {}", body.chars().take(200).collect::<String>()));
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    parse_futures(&body, now)
}

#[derive(Deserialize)]
struct TickerResp {
    #[serde(default)]
    trades: Vec<TickerTrade>,
}

#[derive(Deserialize)]
struct TickerTrade {
    trade_id: serde_json::Value,
    price: String,
    size: String,
    time: String,
    side: String,
}

/// Parses a public `ticker` page (recent trades, newest first; `side` is the maker's, so it's flipped).
pub fn parse_ticker_trades(body: &str) -> Result<Vec<Trade>, String> {
    let r: TickerResp = serde_json::from_str(body).map_err(|e| format!("unreadable trades: {e}"))?;
    r.trades
        .iter()
        .map(|t| {
            let maker = match t.side.as_str() {
                "BUY" | "buy" => Side::Buy,
                "SELL" | "sell" => Side::Sell,
                s => return Err(format!("bad trade side {s}")),
            };
            let id = match &t.trade_id {
                serde_json::Value::Number(n) => n.as_u64(),
                serde_json::Value::String(s) => s.parse().ok(),
                _ => None,
            }
            .unwrap_or(0);
            Ok(Trade {
                ts_ns: parse_rfc3339_ns(&t.time).ok_or("bad trade time")?,
                px: parse_fixed(&t.price).ok_or("bad trade price")?,
                qty: parse_size(&t.size).ok_or("bad trade size")?,
                side: Some(maker.flip()),
                id,
            })
        })
        .collect()
}

/// The cursor for the page before this one (`end`, Unix seconds), or None when done.
/// `asked`: the `end` this page was fetched with.
pub fn ticker_next(page: &[Trade], asked: Option<u64>) -> Option<u64> {
    let oldest = page.iter().map(|t| t.ts_ns).min()?;
    let newest = page.iter().map(|t| t.ts_ns).max()?;
    let oldest_s = oldest.div_euclid(1_000_000_000).max(0) as u64;
    match asked {
        // The server ignored `end` (gave trades after it): no way to go further back.
        Some(e) if newest >= (e as i64 + 1) * 1_000_000_000 => None,
        // A whole page inside one second: step past it.
        Some(e) if oldest_s >= e => e.checked_sub(1),
        _ => Some(oldest_s),
    }
}

async fn fetch_ticker_page(base: &str, symbol: &str, cursor: Option<u64>) -> Result<(Vec<Trade>, Option<u64>), String> {
    let client = client()?;
    let url = match cursor {
        Some(e) => format!("{base}/{symbol}/ticker?limit=1000&end={e}"),
        None => format!("{base}/{symbol}/ticker?limit=1000"),
    };
    let (status, body) = get_retry(&client, &url, "Coinbase Derivatives trades").await?;
    if !status.is_success() {
        return Err(format!("Coinbase Derivatives trades: HTTP {status}: {}", body.chars().take(200).collect::<String>()));
    }
    let page = parse_ticker_trades(&body)?;
    let next = ticker_next(&page, cursor);
    Ok((page, next))
}

#[derive(Deserialize)]
struct CandlesResp {
    candles: Vec<RestCandle>,
}

#[derive(Deserialize)]
struct RestCandle {
    start: String,
    low: String,
    high: String,
    open: String,
    close: String,
    volume: String,
}

/// Parses a public candles response (newest first) into candles oldest first.
pub fn parse_candles(body: &str) -> Result<Vec<Candle>, String> {
    let r: CandlesResp = serde_json::from_str(body).map_err(|e| format!("unreadable candles: {e}"))?;
    let mut out = Vec::with_capacity(r.candles.len());
    for c in r.candles {
        let f = |s: &str| parse_fixed(s).ok_or_else(|| format!("bad number {s}"));
        let volume = parse_size(&c.volume).ok_or_else(|| format!("bad volume {}", c.volume))?;
        out.push(Candle { t: c.start.parse().map_err(|_| "bad candle time".to_string())?, open: f(&c.open)?, high: f(&c.high)?, low: f(&c.low)?, close: f(&c.close)?, volume });
    }
    out.sort_by_key(|c| c.t);
    out.dedup_by_key(|c| c.t);
    Ok(out)
}

/// Candles per request, under Coinbase's 350 limit.
const PAGE: i64 = 300;

/// Coinbase's name for a candle size.
pub fn granularity_name(secs: u32) -> Option<&'static str> {
    Some(match secs {
        60 => "ONE_MINUTE",
        300 => "FIVE_MINUTE",
        900 => "FIFTEEN_MINUTE",
        1800 => "THIRTY_MINUTE",
        3600 => "ONE_HOUR",
        7200 => "TWO_HOUR",
        14400 => "FOUR_HOUR",
        21600 => "SIX_HOUR",
        86400 => "ONE_DAY",
        _ => return None,
    })
}

/// Request windows [start, end) covering the last `count` candles, newest first.
pub fn pages(now: i64, granularity: i64, count: i64) -> Vec<(i64, i64)> {
    let mut end = now.div_euclid(granularity) * granularity + granularity;
    let stop = end - count * granularity;
    let mut out = Vec::new();
    while end > stop {
        let start = (end - PAGE * granularity).max(stop);
        out.push((start, end));
        end = start;
    }
    out
}

async fn fetch_candles(base: &str, symbol: &str, granularity: u32, end: Option<i64>, count: u32) -> Result<Vec<Candle>, String> {
    let gname = granularity_name(granularity).ok_or_else(|| format!("Coinbase has no {granularity}s candles"))?;
    let client = client()?;
    // Pages end at `end` (exclusive) or after the forming candle.
    let now = match end {
        Some(e) => e - 1,
        None => std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0),
    };
    let g = granularity as i64;
    let mut all: Vec<Candle> = Vec::new();
    // Seconds of history just paged through without a candle.
    let mut empty = 0;
    let mut windows = pages(now, g, count as i64).into_iter();
    let mut oldest = now;
    loop {
        let (start, end) = match windows.next() {
            Some(w) => w,
            // Nothing in the whole window (a weekend, a thin contract): keep going back until a
            // candle turns up, or the stretch is long enough to be the start of the market.
            None if all.is_empty() && empty < super::HISTORY_GAP_SECS => (oldest - PAGE * g, oldest),
            None => break,
        };
        oldest = start;
        let url = format!("{base}/{symbol}/candles?start={start}&end={end}&granularity={gname}&limit=350");
        let (status, body) = get_retry(&client, &url, "Coinbase history").await?;
        if !status.is_success() {
            // Keep what we have if older pages fail.
            if all.is_empty() {
                return Err(format!("Coinbase history: HTTP {status}: {}", body.chars().take(200).collect::<String>()));
            }
            break;
        }
        let page = parse_candles(&body)?;
        if page.is_empty() {
            // Days without a candle: before the product listed. Less is a closed or quiet market.
            empty += end - start;
            if empty >= super::HISTORY_GAP_SECS {
                break;
            }
            continue;
        }
        empty = 0;
        all.extend(page);
    }
    all.sort_by_key(|c| c.t);
    all.dedup_by_key(|c| c.t);
    if let Some(e) = end {
        all.retain(|c| c.t < e);
    }
    Ok(all)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::types::SCALE;

    /// A candles endpoint for a thin market: a candle every minute from `listed` on, except
    /// during `closed` (a weekend). Counts requests.
    async fn candle_server(listed: i64, closed: (i64, i64)) -> (String, std::sync::Arc<std::sync::atomic::AtomicU64>) {
        use std::sync::atomic::{AtomicU64, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let hits = std::sync::Arc::new(AtomicU64::new(0));
        let h2 = hits.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut tcp, _)) = l.accept().await else { return };
                h2.fetch_add(1, Ordering::Relaxed);
                let mut buf = vec![0u8; 4096];
                let n = tcp.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let q = |k: &str| -> i64 { req.split(&format!("{k}=")).nth(1).and_then(|r| r.split(['&', ' ']).next()).and_then(|v| v.parse().ok()).unwrap_or(0) };
                let (start, end) = (q("start"), q("end"));
                let mut cs = Vec::new();
                let mut t = (end - 1).div_euclid(60) * 60;
                while t >= start.max(listed) {
                    if !(closed.0 <= t && t < closed.1) {
                        cs.push(format!(r#"{{"start":"{t}","low":"1","high":"2","open":"1","close":"2","volume":"3"}}"#));
                    }
                    t -= 60;
                }
                let body = format!(r#"{{"candles":[{}]}}"#, cs.join(","));
                let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = tcp.write_all(resp.as_bytes()).await;
            }
        });
        (format!("http://{addr}"), hits)
    }

    /// The Exchange trades endpoint: ids 1..=top, `after=c` gives the 1000 below c, newest first.
    /// Records when each request arrives.
    async fn trades_server(top: u64) -> (String, std::sync::Arc<std::sync::Mutex<Vec<std::time::Instant>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let hits = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let h2 = hits.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut tcp, _)) = l.accept().await else { return };
                h2.lock().unwrap().push(std::time::Instant::now());
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = tcp.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let after: Option<u64> = req.split("after=").nth(1).and_then(|r| r.split(['&', ' ']).next()).and_then(|v| v.parse().ok());
                    let hi = after.map_or(top, |c| c.saturating_sub(1).min(top));
                    let lo = hi.saturating_sub(999).max(1);
                    let rows: Vec<String> = (lo..=hi)
                        .rev()
                        .map(|id| format!(r#"{{"time":"2026-11-30T12:00:00.{:06}Z","trade_id":{id},"price":"91000.00","size":"0.01","side":"sell"}}"#, id % 1_000_000))
                        .collect();
                    let body = if hi == 0 { "[]".to_string() } else { format!("[{}]", rows.join(",")) };
                    let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = tcp.write_all(resp.as_bytes()).await;
                });
            }
        });
        (format!("http://{addr}"), hits)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn spot_trades_come_eight_pages_at_a_time_down_to_the_first_trade() {
        let top = 20_500;
        let (base, hits) = trades_server(top).await;
        // The newest page, then 8 at once below it.
        let (first, next) = fetch_trades_page(&base, "BTC-USD", None).await.unwrap();
        assert_eq!((first.len(), first[0].id, next), (1000, 20_500, Some(19_501)));
        let (page, next) = fetch_trades_page(&base, "BTC-USD", next).await.unwrap();
        assert_eq!(page.len(), 8000);
        assert_eq!((page[0].id, page.last().unwrap().id), (19_500, 11_501));
        assert!(page.windows(2).all(|w| w[0].id == w[1].id + 1), "newest first, no gaps or repeats");
        assert_eq!(next, Some(11_501));
        assert_eq!(hits.lock().unwrap().len(), 9);
        // The last call reaches id 1: a short page, nothing older.
        let (page, next) = fetch_trades_page(&base, "BTC-USD", next).await.unwrap();
        let (page2, next2) = fetch_trades_page(&base, "BTC-USD", next).await.unwrap();
        let ids: Vec<u64> = page.iter().chain(page2.iter()).map(|t| t.id).collect();
        assert_eq!(*ids.last().unwrap(), 1);
        assert_eq!(ids.len(), 11_500);
        assert_eq!(next2, None);
    }

    #[tokio::test]
    async fn minute_history_pages_past_a_closed_weekend_and_stops_at_the_listing() {
        use std::sync::atomic::Ordering;
        const H: i64 = 3600;
        let now = 1_796_000_000i64.div_euclid(60) * 60;
        // Closed from 60 h ago to 11 h ago (a weekend); listed 20 days ago.
        let closed = (now - 60 * H, now - 11 * H);
        let listed = now - 20 * 86400;
        let (base, hits) = candle_server(listed, closed).await;
        // 5000 minutes back from just after the close: the weekend is in the window, older minutes come too.
        let c = fetch_candles(&base, "MC-CDE", 60, Some(now), 5000).await.unwrap();
        assert!(c.first().unwrap().t < closed.0, "stopped at the weekend: oldest {}", now - c[0].t);
        assert!(c.iter().all(|k| !(closed.0 <= k.t && k.t < closed.1)));
        // Scrolling back from the end of the weekend with a window inside it: carries on to the candles before.
        let c = fetch_candles(&base, "MC-CDE", 60, Some(closed.1), 1000).await.unwrap();
        assert!(!c.is_empty(), "an empty answer inside a weekend reads as the start of history");
        assert_eq!(c.last().unwrap().t, closed.0 - 60);
        // Before the listing: nothing, after a bounded number of requests.
        hits.store(0, Ordering::Relaxed);
        let c = fetch_candles(&base, "MC-CDE", 60, Some(listed), 1000).await.unwrap();
        assert!(c.is_empty());
        let n = hits.load(Ordering::Relaxed);
        assert!(n <= 25, "{n} requests to find the start");
        // An hour after the listing: that hour, then the start.
        let c = fetch_candles(&base, "MC-CDE", 60, Some(listed + H), 5000).await.unwrap();
        assert_eq!(c.len(), 60);
    }

    #[test]
    fn book_messages() {
        let mut p = CoinbaseParser::default();
        let snap = r#"{"channel":"l2_data","client_id":"","timestamp":"2026-11-28T21:22:05.1Z","sequence_num":0,"events":[{"type":"snapshot","product_id":"BTC-USD","updates":[
            {"side":"bid","event_time":"1970-01-01T00:00:00Z","price_level":"91000.01","new_quantity":"0.5"},
            {"side":"offer","event_time":"1970-01-01T00:00:00Z","price_level":"91000.02","new_quantity":"1.25"}]}]}"#;
        let ev = p.parse(snap).unwrap();
        assert_eq!(
            ev,
            vec![MarketEvent::BookSnapshot {
                symbol: "BTC-USD".into(),
                levels: vec![
                    LevelUpdate { side: BookSide::Bid, px: 91_000_010_000_000, qty: 0.5 },
                    LevelUpdate { side: BookSide::Ask, px: 91_000_020_000_000, qty: 1.25 },
                ]
            }]
        );
        let upd = r#"{"channel":"l2_data","timestamp":"x","sequence_num":1,"events":[{"type":"update","product_id":"BTC-USD","updates":[{"side":"bid","event_time":"2026-11-28T21:22:05.2Z","price_level":"91000.01","new_quantity":"0"}]}]}"#;
        assert!(matches!(&p.parse(upd).unwrap()[0], MarketEvent::BookUpdate { levels, .. } if levels[0].qty == 0.0));
        // A skipped sequence number asks for a resync.
        let gap = upd.replace("\"sequence_num\":1", "\"sequence_num\":3");
        assert!(p.parse(&gap).unwrap_err().0.contains("expected 2"));
    }

    #[test]
    fn trades_flip_maker_side_and_sort() {
        let mut p = CoinbaseParser::default();
        let msg = r#"{"channel":"market_trades","client_id":"","timestamp":"2026-11-28T21:22:05Z","sequence_num":7,"events":[{"type":"update","trades":[
            {"trade_id":"1002","product_id":"BTC-USD","price":"91000.5","size":"0.002","side":"SELL","time":"2026-11-28T21:22:04.9Z"},
            {"trade_id":"1001","product_id":"BTC-USD","price":"91000.4","size":"0.01","side":"BUY","time":"2026-11-28T21:22:04.8Z"}]}]}"#;
        let ev = p.parse(msg).unwrap();
        let MarketEvent::Trades { symbol, trades, backfill } = &ev[0] else { panic!() };
        assert_eq!(symbol, "BTC-USD");
        assert!(!backfill);
        assert_eq!(trades[0].id, 1001);
        // Maker BUY means a seller hit the bid.
        assert_eq!(trades[0].side, Some(Side::Sell));
        assert_eq!(trades[1].side, Some(Side::Buy));
        assert_eq!(trades[1].qty, 0.002);
        // Meme coins: 25 trillion in one print still reads (would overflow 1e-9 fixed point).
        let pepe = msg.replace("\"size\":\"0.01\"", "\"size\":\"25000000000000\"").replace("\"sequence_num\":7", "\"sequence_num\":8");
        let MarketEvent::Trades { trades, .. } = &p.parse(&pepe).unwrap()[0] else { panic!() };
        assert_eq!(trades[0].qty, 2.5e13);
        assert_eq!(trades[1].px, 91_000 * SCALE + 500_000_000);
    }

    #[test]
    fn products_list() {
        let body = r#"{"products":[
            {"product_id":"ETH-USD","price":"3000.12","price_increment":"0.01","quote_increment":"0.01","base_name":"Ethereum","quote_name":"US Dollar","status":"online","trading_disabled":false,"is_disabled":false,"approximate_quote_24h_volume":"500000000","alias":""},
            {"product_id":"BTC-USD","price":"91000","price_increment":"0.01","base_name":"Bitcoin","quote_name":"US Dollar","status":"online","approximate_quote_24h_volume":"900000000","alias":""},
            {"product_id":"BTC-USDC","price":"91000","price_increment":"0.01","base_name":"Bitcoin","quote_name":"USDC","status":"online","approximate_quote_24h_volume":"900000000","alias":"BTC-USD"},
            {"product_id":"SHIB-USD","price":"0.0000123","price_increment":"0.00000001","base_name":"Shiba Inu","quote_name":"US Dollar","status":"online","approximate_quote_24h_volume":"2000000","alias":""},
            {"product_id":"OLD-USD","price":"1","price_increment":"0.01","status":"delisted","approximate_quote_24h_volume":"0"},
            {"product_id":"OFF-USD","price":"1","price_increment":"0.01","status":"online","trading_disabled":true}
        ]}"#;
        let p = parse_products(body).unwrap();
        assert_eq!(p.iter().map(|x| x.symbol.as_str()).collect::<Vec<_>>(), ["BTC-USD", "ETH-USD", "SHIB-USD"]);
        assert_eq!((p[0].base.as_str(), p[0].quote.as_str(), p[0].tick), ("Bitcoin", "US Dollar", 0.01));
        assert_eq!(p[2].tick, 0.00000001);
    }

    #[test]
    fn rest_trades_page() {
        let body = r#"[{"time":"2026-11-28T21:22:04.9Z","trade_id":1002,"price":"91000.50","size":"0.00200000","side":"sell"},
                       {"time":"2026-11-28T21:22:04.8Z","trade_id":1001,"price":"91000.40","size":"0.01","side":"buy"}]"#;
        let t = parse_trades_page(body).unwrap();
        assert_eq!(t.len(), 2);
        // Maker sell: a buyer lifted it.
        assert_eq!((t[0].id, t[0].side), (1002, Some(Side::Buy)));
        assert_eq!((t[1].id, t[1].side), (1001, Some(Side::Sell)));
        assert_eq!(t[0].qty, 0.002);
        assert!(parse_trades_page(r#"[{"time":"x","trade_id":1,"price":"1","size":"1","side":"buy"}]"#).is_err());
    }

    #[test]
    fn heartbeats_errors_and_candles() {
        let mut p = CoinbaseParser::default();
        let hb = r#"{"channel":"heartbeats","client_id":"","timestamp":"2026-11-28T21:22:05Z","sequence_num":0,"events":[{"current_time":"2026-11-28 21:22:05","heartbeat_counter":"3"}]}"#;
        assert!(p.parse(hb).unwrap().is_empty());
        let err = r#"{"type":"error","message":"Failed to subscribe"}"#;
        assert_eq!(p.parse(err).unwrap(), vec![MarketEvent::Notice("Failed to subscribe".into())]);
        let body = r#"{"candles":[{"start":"1795824060","low":"1","high":"3","open":"2","close":"2.5","volume":"10.5"},{"start":"1795824000","low":"1","high":"2","open":"1.5","close":"2","volume":"4"}]}"#;
        let c = parse_candles(body).unwrap();
        assert_eq!(granularity_name(86400), Some("ONE_DAY"));
        assert_eq!(granularity_name(120), None);
        // 700 days back from 2026-11-28 12:00: windows of 300, 300, 100 days, newest first.
        let p = pages(1_795_824_000 + 43_200, 86400, 700);
        assert_eq!(p.len(), 3);
        assert_eq!(p[0], (1_795_910_400 - 300 * 86400, 1_795_910_400));
        assert_eq!(p[2].0, 1_795_910_400 - 700 * 86400);
        assert_eq!(p[1].0, p[2].1);
        // Older history: pages end exactly at the requested (exclusive) end.
        assert_eq!(pages(1_795_824_000 - 1, 86400, 300)[0], (1_795_824_000 - 300 * 86400, 1_795_824_000));
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].t, 1_795_824_000);
        assert_eq!(c[1].volume, 10.5);
    }

    #[test]
    fn futures_products() {
        let body = r#"{"products":[
          {"product_id":"BIT-26DEC26-CDE","price":"91250","price_increment":"5","quote_increment":"5","volume_24h":"12000","approximate_quote_24h_volume":"0","product_venue":"FCM","view_only":false,"is_disabled":false,
           "future_product_details":{"contract_code":"BIT","contract_expiry":"2026-12-26T16:00:00Z","contract_size":"0.01","contract_root_unit":"BTC","group_description":"nano Bitcoin Futures","contract_expiry_type":"EXPIRING","futures_asset_type":"FUTURES_ASSET_TYPE_CRYPTO"}},
          {"product_id":"BIP-20DEC30-CDE","price":"91300","price_increment":"5","volume_24h":"90000","product_venue":"FCM",
           "future_product_details":{"contract_size":"0.01","contract_root_unit":"BTC","group_description":"nano Bitcoin Perp Style Futures","contract_expiry_type":"PERPETUAL","contract_expiry":"2030-12-20T16:00:00Z"}},
          {"product_id":"GOL-27JAN27-CDE","price":"4120.5","price_increment":"0.5","approximate_quote_24h_volume":"3000000","product_venue":"FCM",
           "future_product_details":{"contract_size":"1","contract_root_unit":"GOL","group_description":"Gold Futures","contract_expiry_type":"EXPIRING","contract_expiry":"2027-01-27T17:30:00Z","futures_asset_type":"FUTURES_ASSET_TYPE_METALS"}},
          {"product_id":"BIT-31OCT26-CDE","price":"90000","price_increment":"5","product_venue":"FCM","view_only":true,"future_product_details":{"contract_expiry_type":"EXPIRING","contract_expiry":"2026-10-31T16:00:00Z"}},
          {"product_id":"BTC-PERP-INTX","price":"91300","price_increment":"0.1","product_venue":"INTX","future_product_details":{"contract_expiry_type":"PERPETUAL"}}
        ]}"#;
        let now = 1_764_400_000; // 2025-11-29
        let p = parse_futures(body, now).unwrap();
        assert_eq!(p.iter().map(|x| x.symbol.as_str()).collect::<Vec<_>>(), ["BIP-20DEC30-CDE", "BIT-26DEC26-CDE", "GOL-27JAN27-CDE"]);
        let perp = &p[0];
        assert_eq!((perp.contract.as_deref(), perp.name.as_deref(), perp.expiry), (Some("perp"), Some("nano Bitcoin Perp"), None));
        let bit = &p[1];
        assert_eq!((bit.contract.as_deref(), bit.name.as_deref(), bit.contract_size, bit.tick, bit.base.as_str()), (Some("future"), Some("nano Bitcoin Futures · Dec 2026"), Some(0.01), 5.0, "BTC"));
        assert_eq!(bit.asset.as_deref(), Some("crypto"));
        assert_eq!(p[2].asset.as_deref(), Some("metals"));
        // An expired contract (by date) is dropped too.
        assert!(parse_futures(body, 1_800_000_000).unwrap().iter().all(|x| x.symbol != "BIT-26DEC26-CDE"));
    }

    #[test]
    fn ticker_paging() {
        let body = r#"{"trades":[
            {"trade_id":"502","product_id":"BIT-26DEC26-CDE","price":"91250","size":"3","time":"2026-11-29T15:00:02.5Z","side":"SELL","exchange":"FCM"},
            {"trade_id":"501","product_id":"BIT-26DEC26-CDE","price":"91245","size":"1","time":"2026-11-29T15:00:01.1Z","side":"BUY","exchange":"FCM"}],
            "best_bid":"91245","best_ask":"91250"}"#;
        let t = parse_ticker_trades(body).unwrap();
        // Maker sold -> the taker bought.
        assert_eq!((t[0].side, t[0].qty, t[0].id), (Some(Side::Buy), 3.0, 502));
        let s1 = 1_795_964_401u64; // 2026-11-29T15:00:01Z
        assert_eq!(ticker_next(&t, None), Some(s1));
        assert_eq!(ticker_next(&t, Some(s1 + 5)), Some(s1));
        // Whole page in the asked second: step back one.
        assert_eq!(ticker_next(&t[1..], Some(s1)), Some(s1 - 1));
        // Server ignored `end`: stop.
        assert_eq!(ticker_next(&t, Some(s1 - 100)), None);
        assert_eq!(ticker_next(&[], Some(s1)), None);
    }
}
