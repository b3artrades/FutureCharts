//! Ironbeam: CME Group futures through Ironbeam's API (REST + a WebSocket stream), on your own
//! Ironbeam account and API key (https://docs.ironbeamapi.com).
//!
//! - Login: `POST /auth` (username and API key, and the password for Enterprise keys) gives a
//!   token, sent as `Authorization: Bearer`. A 401 logs in again once.
//! - Live: `GET /stream/create` gives a stream id, then `wss://…/stream/{id}?token=…`. Symbols
//!   are subscribed over REST (`/market/trades|depths|quotes/subscribe/{id}?symbols=…`; each
//!   call replaces the list, up to 10 symbols per stream). A stream id serves one connection:
//!   every reconnect creates a new one. Trades (`tr`) carry the aggressor's side; the book is your
//!   choice (Settings → Data sources): price levels (`d`, "l2", the default) or the best bid and
//!   ask from quotes (`q`, "l1"). A ping (`p`) comes every 5 s.
//! - A chart's "NQ" is the front month: of the contracts Ironbeam lists, the nearest of the two
//!   next ones by today's volume, checked again every 30 minutes (the chart follows a roll).
//! - History: candles from a time-bar subscription on a stream of their own (`loadSize` bars
//!   back; Ironbeam has no candle REST endpoint, so nothing older than that), and past trades
//!   (`/market/trades/{symbol}/{from}/{to}/{max}/{earlier}`, 5000 a page) for footprints.
//!
//! Built from Ironbeam's OpenAPI document without an account to test against. Where it leaves
//! things open the reading here is the lenient one: stream creation tries GET, then POST; book
//! messages are applied by level number, so they work whether Ironbeam sends the whole book or
//! only the levels that changed; numbers are read whether sent as numbers or strings.

use super::cme::{mic, product_of, snap, Product, MONTH_CODES};
use super::conn::{retry_note, wait_or_ctl, BoxFut, ConnEvent, ConnState, Ctl, Parser, ProductInfo, Resync, Venue};
use super::keys::DataKeys;
use super::types::{live_id_seed, BookSide, Candle, Fixed, LevelUpdate, MarketEvent, Side, Trade};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

pub const LIVE_URL: &str = "https://live.ironbeamapi.com/v2";
pub const DEMO_URL: &str = "https://demo.ironbeamapi.com/v2";
pub const NEED_LOGIN: &str = "Add your Ironbeam login (username and API key) in Settings → Data sources";

/// Symbols one stream can carry.
pub const MAX_SYMBOLS: usize = 10;
/// Past trades per request (Ironbeam's maximum).
const TRADES_PAGE: usize = 5000;
/// Bars asked for when loading candles (served to later, older pages from memory).
const BAR_LOAD: u32 = 5000;
/// How long a loaded set of candles serves older pages.
const BARS_KEPT: Duration = Duration::from_secs(300);
/// How long a front month found is kept before it's looked up again.
const FRONT_KEPT: Duration = Duration::from_secs(30 * 60);
/// The stream pings every 5 s: this long without a message and it's gone.
const SILENCE: Duration = Duration::from_secs(15);

/// A contract as Ironbeam names it ("XCME:NQ.H27") and its price step.
#[derive(Clone, Debug, PartialEq)]
pub struct Contract {
    pub symbol: String,
    pub tick: f64,
}

/// Candles loaded and when.
type Loaded = (Instant, Vec<Candle>);

#[derive(Default)]
struct Shared {
    /// (login fingerprint, token).
    token: tokio::sync::Mutex<Option<(String, String)>>,
    /// Chart symbol → its contract, and when it was looked up.
    contracts: Mutex<HashMap<String, (Contract, Instant)>>,
    /// (contract, seconds) → the candles loaded for it.
    bars: Mutex<HashMap<(String, u32), Loaded>>,
}

pub struct Ironbeam {
    pub keys: DataKeys,
    /// The REST address (tests); None: from the account setting (live or demo).
    pub base: Option<String>,
    /// The stream address (tests); None: the REST address with `wss://`.
    pub ws_base: Option<String>,
    shared: Arc<Shared>,
}

/// What logging in takes.
#[derive(Clone)]
struct Login {
    user: String,
    apikey: String,
    password: String,
    base: String,
}

impl Login {
    fn fingerprint(&self) -> String {
        format!("{}\n{}\n{}\n{}", self.user, self.apikey, self.password, self.base)
    }
}

/// Why a request failed; `refused`: Ironbeam said no to the login (not a network problem).
#[derive(Debug)]
struct Failed {
    why: String,
    refused: bool,
}

impl From<String> for Failed {
    fn from(why: String) -> Self {
        Failed { why, refused: false }
    }
}

impl Ironbeam {
    pub fn new(keys: DataKeys) -> Self {
        Ironbeam { keys, base: None, ws_base: None, shared: Arc::default() }
    }

    fn get(&self, field: &str) -> String {
        self.keys.get("ironbeam", field)
    }

    fn login_cfg(&self) -> Result<Login, String> {
        let (user, apikey) = (self.get("user"), self.get("apikey"));
        if user.is_empty() || apikey.is_empty() {
            return Err(NEED_LOGIN.into());
        }
        let base = self.base.clone().unwrap_or_else(|| if self.get("env") == "demo" { DEMO_URL } else { LIVE_URL }.to_string());
        Ok(Login { user, apikey, password: self.get("password"), base })
    }

    /// The book picked in Settings: "l2" (price levels, the default) or "l1".
    fn l1(&self) -> bool {
        self.get("depth") == "l1"
    }

    fn handle(&self) -> Ironbeam {
        Ironbeam { keys: self.keys.clone(), base: self.base.clone(), ws_base: self.ws_base.clone(), shared: self.shared.clone() }
    }

    // ------------------------------------------------------------ REST

    /// The token for the current login (logging in when there's none, or the login changed).
    async fn token(&self, cfg: &Login) -> Result<String, Failed> {
        let fp = cfg.fingerprint();
        let mut t = self.shared.token.lock().await;
        if let Some((f, tok)) = t.as_ref() {
            if *f == fp {
                return Ok(tok.clone());
            }
        }
        let mut body = json!({ "username": cfg.user, "apikey": cfg.apikey });
        if !cfg.password.is_empty() {
            body["password"] = json!(cfg.password);
        }
        let resp = client()?.post(format!("{}/auth", cfg.base)).json(&body).send().await.map_err(|e| format!("can't reach Ironbeam: {}", e.without_url()))?;
        let status = resp.status().as_u16();
        let v: Value = resp.text().await.ok().and_then(|b| serde_json::from_str(&b).ok()).unwrap_or(Value::Null);
        let token = v["token"].as_str().filter(|s| !s.is_empty());
        match token {
            Some(tok) if (200..300).contains(&status) && !is_error(&v) => {
                *t = Some((fp, tok.to_string()));
                Ok(tok.to_string())
            }
            _ => {
                let refused = matches!(status, 400 | 401 | 403 | 406) || (200..300).contains(&status);
                let env = if cfg.base.contains("demo.") { "demo" } else { "live" };
                let why = format!("Ironbeam refused the login ({}) on its {env} servers; check the username and API key in Settings → Data sources (a demo account needs Account: Demo; an Enterprise key needs the password)", message(&v, status));
                Err(Failed { why, refused: refused && status != 429 })
            }
        }
    }

    async fn forget_token(&self) {
        *self.shared.token.lock().await = None;
    }

    /// Logs out (frees the token); nothing happens if not logged in.
    async fn logout(&self) {
        let Some((_, tok)) = self.shared.token.lock().await.take() else { return };
        let Ok(cfg) = self.login_cfg() else { return };
        if let Ok(c) = client() {
            let _ = c.post(format!("{}/logout", cfg.base)).bearer_auth(tok).send().await;
        }
    }

    /// A request with the token: logs in again once on a 401, waits and retries when rate limited.
    async fn call(&self, method: reqwest::Method, path: &str, body: Option<Value>, what: &str) -> Result<Value, Failed> {
        let cfg = self.login_cfg()?;
        let client = client()?;
        let (mut relogged, mut waits) = (false, 0u32);
        loop {
            let token = self.token(&cfg).await?;
            let mut rq = client.request(method.clone(), format!("{}{path}", cfg.base)).bearer_auth(&token);
            if let Some(b) = &body {
                rq = rq.json(b);
            }
            let resp = rq.send().await.map_err(|e| format!("Ironbeam {what}: {}", e.without_url()))?;
            let status = resp.status().as_u16();
            let text = resp.text().await.map_err(|e| format!("Ironbeam {what}: {}", e.without_url()))?;
            let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            if status == 401 && !relogged {
                relogged = true;
                self.forget_token().await;
                continue;
            }
            if status == 429 && waits < 5 {
                waits += 1;
                tokio::time::sleep(Duration::from_secs(1 << waits)).await;
                continue;
            }
            if !(200..300).contains(&status) || is_error(&v) {
                return Err(Failed { why: format!("Ironbeam {what}: {}", message(&v, status)), refused: false }.with_status(status));
            }
            return Ok(v);
        }
    }

    async fn get_json(&self, path: &str, what: &str) -> Result<Value, String> {
        self.call(reqwest::Method::GET, path, None, what).await.map_err(|f| f.why)
    }

    // ------------------------------------------------------------ symbols

    /// The contracts Ironbeam lists for a product, nearest first: (symbol, year, month 1–12).
    async fn listed(&self, p: &Product) -> Result<Vec<(String, i32, u32)>, String> {
        let mut seen = Vec::new();
        for exch in [mic(p.exchange), "XCME"] {
            if seen.contains(&exch) {
                continue;
            }
            seen.push(exch);
            let Ok(v) = self.get_json(&format!("/info/symbol/search/futures/{exch}/{}", p.code), "symbol search").await else { continue };
            let found = contracts_in(&v["symbols"], p.code);
            if !found.is_empty() {
                return Ok(found);
            }
        }
        // The general search ("NQ." matches the NQ contracts).
        let v = self.get_json(&format!("/info/symbols?text={}.&limit=1000&preferActive=true", enc(p.code)), "symbol search").await?;
        let found = contracts_in(&v["symbols"], p.code);
        if found.is_empty() {
            return Err(format!("Ironbeam lists no {} contracts (is CME data enabled on the account?)", p.code));
        }
        Ok(found)
    }

    /// A chart symbol's contract: the front month of a root, or the dated contract named.
    pub async fn contract(&self, symbol: &str) -> Result<Contract, String> {
        if let Some((c, at)) = self.shared.contracts.lock().unwrap().get(symbol) {
            if at.elapsed() < FRONT_KEPT {
                return Ok(c.clone());
            }
        }
        let c = self.look_up(symbol).await?;
        self.shared.contracts.lock().unwrap().insert(symbol.to_string(), (c.clone(), Instant::now()));
        Ok(c)
    }

    async fn look_up(&self, symbol: &str) -> Result<Contract, String> {
        let (p, dated) = product_of(symbol).ok_or_else(|| format!("{symbol} isn't a futures contract this app knows"))?;
        let list = self.listed(p).await?;
        let (y, m) = year_month_now();
        let sym = if dated {
            let b = symbol.as_bytes();
            let month = MONTH_CODES.iter().position(|&c| c == b[b.len() - 2]).unwrap() as u32 + 1;
            let digit = i32::from(b[b.len() - 1] - b'0');
            list.iter()
                .filter(|c| c.2 == month && c.1.rem_euclid(10) == digit)
                .min_by_key(|c| c.1)
                .map(|c| c.0.clone())
                .ok_or_else(|| format!("Ironbeam doesn't list {symbol}"))?
        } else {
            let next: Vec<&(String, i32, u32)> = list.iter().filter(|c| (c.1, c.2) >= (y, m)).take(2).collect();
            let first = next.first().map(|c| c.0.clone()).ok_or_else(|| format!("Ironbeam lists no current {symbol} contract"))?;
            match next.get(1) {
                // Near the roll the next contract trades more: follow the volume.
                Some(second) => match self.volumes(&[first.as_str(), second.0.as_str()]).await {
                    Some(v) if v.get(&second.0).copied().unwrap_or(0.0) > v.get(&first).copied().unwrap_or(0.0) => second.0.clone(),
                    _ => first,
                },
                None => first,
            }
        };
        let tick = self.tick_of(&sym).await.unwrap_or(p.tick);
        Ok(Contract { symbol: sym, tick })
    }

    /// Today's volume of each contract (None when the quotes aren't available).
    async fn volumes(&self, syms: &[&str]) -> Option<HashMap<String, f64>> {
        let v = self.get_json(&format!("/market/quotes?symbols={}", enc(&syms.join(","))), "quotes").await.ok()?;
        let quotes = v["Quotes"].as_array().or_else(|| v["quotes"].as_array())?;
        let out: HashMap<String, f64> = quotes.iter().filter_map(|q| Some((q["s"].as_str()?.to_string(), num(&q["tv"])?))).collect();
        (!out.is_empty()).then_some(out)
    }

    /// The contract's price step from its security definition.
    async fn tick_of(&self, sym: &str) -> Option<f64> {
        let v = self.get_json(&format!("/info/security/definitions?symbols={}", enc(sym)), "security definitions").await.ok()?;
        let d = v["securityDefinitions"].as_array()?.iter().find(|d| d["exchSym"].as_str() == Some(sym)).or_else(|| v["securityDefinitions"].get(0))?;
        num(&d["minPriceIncrement"]).filter(|t| *t > 0.0)
    }

    // ------------------------------------------------------------ the stream

    /// Logs in, creates a stream and opens its WebSocket. Returns it and the stream id.
    async fn open_stream(&self) -> Result<(Ws, String), Failed> {
        let cfg = self.login_cfg()?;
        let id = match self.call(reqwest::Method::GET, "/stream/create", None, "stream").await {
            Ok(v) => v,
            // The document shows both GET and POST for this.
            Err(f) if f.why.contains("(404)") || f.why.contains("(405)") => self.call(reqwest::Method::POST, "/stream/create", None, "stream").await?,
            Err(f) => return Err(f),
        };
        let id = id["streamId"].as_str().filter(|s| !s.is_empty()).ok_or_else(|| "Ironbeam gave no stream id".to_string())?.to_string();
        let token = self.token(&cfg).await?;
        let ws_base = self.ws_base.clone().unwrap_or_else(|| cfg.base.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1));
        let url = format!("{ws_base}/stream/{id}?token={}", enc(&token));
        let conn = tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::connect_async(url)).await;
        match conn {
            Ok(Ok((ws, _))) => Ok((ws, id)),
            // (The address has the token in it: it isn't shown.)
            Ok(Err(e)) => Err(format!("can't open Ironbeam's stream: {}", hide(&e.to_string(), &token)).into()),
            Err(_) => Err("opening Ironbeam's stream timed out".to_string().into()),
        }
    }

    /// Subscribes the stream to these contracts (replacing what it had).
    async fn subscribe_all(&self, stream: &str, contracts: &[String]) -> Result<(), String> {
        let list = enc(&contracts.join(","));
        let book = if self.l1() { "quotes" } else { "depths" };
        for kind in ["trades", book] {
            let path = if contracts.is_empty() { format!("/market/{kind}/unsubscribe/{stream}?symbols=") } else { format!("/market/{kind}/subscribe/{stream}?symbols={list}") };
            self.get_json(&path, &format!("{kind} subscription")).await?;
        }
        Ok(())
    }

    // ------------------------------------------------------------ history

    /// Candles of `g` seconds for a contract, oldest first: the latest `BAR_LOAD` (or `count`,
    /// when more), from a time-bar subscription on a stream of their own.
    async fn load_bars(&self, contract: &str, g: u32, count: u32) -> Result<Vec<Candle>, String> {
        let (period, kind) = if g >= 86_400 {
            (1, "DAILY")
        } else if g >= 3600 {
            (g / 3600, "HOUR")
        } else {
            ((g / 60).max(1), "MINUTE")
        };
        let (mut ws, stream) = self.open_stream().await.map_err(|f| f.why)?;
        let body = json!({ "symbol": contract, "period": period, "barType": kind, "loadSize": count.max(BAR_LOAD) });
        let sub = self.call(reqwest::Method::POST, &format!("/indicator/{stream}/timeBars/subscribe"), Some(body), "time bars").await.map_err(|f| f.why);
        let sub = match sub {
            Ok(s) => s,
            Err(e) => {
                let _ = ws.close(None).await;
                return Err(e);
            }
        };
        let indicator = sub["indicatorId"].as_str().unwrap_or("").to_string();
        let names: Vec<String> = sub["valueNames"].as_array().map(|a| a.iter().filter_map(|n| n.as_str().map(str::to_lowercase)).collect()).unwrap_or_default();
        let mut bars: BTreeMap<i64, Candle> = BTreeMap::new();
        // The load comes in one or a few messages: read until they stop.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            let quiet = if bars.is_empty() { deadline } else { (tokio::time::Instant::now() + Duration::from_millis(1500)).min(deadline) };
            let msg = match tokio::time::timeout_at(quiet, ws.next()).await {
                Err(_) | Ok(None) | Ok(Some(Err(_))) => break,
                Ok(Some(Ok(m))) => m,
            };
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<Value>(text.as_str()) else { continue };
            for b in v["ti"].as_array().into_iter().flatten() {
                if !indicator.is_empty() && b["i"].as_str().is_some_and(|i| i != indicator) {
                    continue;
                }
                if let Some(c) = bar_of(b, g) {
                    bars.insert(c.t, c);
                }
            }
            for iv in v["i"].as_array().into_iter().flatten() {
                for row in iv["v"].as_array().into_iter().flatten() {
                    if let Some(c) = bar_row(row, &names, g) {
                        bars.insert(c.t, c);
                    }
                }
            }
        }
        if !indicator.is_empty() {
            let _ = self.call(reqwest::Method::DELETE, &format!("/indicator/{stream}/unsubscribe/{indicator}"), None, "time bars").await;
        }
        let _ = ws.close(None).await;
        if bars.is_empty() {
            return Err(format!("Ironbeam sent no {kind} bars for {contract}"));
        }
        Ok(bars.into_values().collect())
    }
}

impl Failed {
    /// Keeps the HTTP status in the message, so callers can tell a missing endpoint.
    fn with_status(mut self, status: u16) -> Self {
        if !self.why.contains(&format!("({status})")) {
            self.why = format!("{} ({status})", self.why);
        }
        self
    }
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("FutureCharts/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())
}

/// `status` of a reply: ERROR and FATAL are failures even with HTTP 200.
fn is_error(v: &Value) -> bool {
    matches!(v["status"].as_str(), Some("ERROR" | "FATAL"))
}

/// A reply's message, or its HTTP status.
fn message(v: &Value, status: u16) -> String {
    let m = v["message"].as_str().or_else(|| v["error"].as_str()).map(str::trim).filter(|m| !m.is_empty());
    match (m, status) {
        (Some(m), s) if !(200..300).contains(&s) => format!("{m} ({s})"),
        (Some(m), _) => m.to_string(),
        (None, 429) => "too many requests (429)".into(),
        (None, s) => format!("HTTP {s} ({s})"),
    }
}

/// Percent-encodes a query or path value (keeps letters, digits and `-._~`).
pub fn enc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Takes the token out of a message (it's part of the stream's address).
fn hide(msg: &str, token: &str) -> String {
    if token.is_empty() {
        return msg.to_string();
    }
    msg.replace(&enc(token), "…").replace(token, "…")
}

/// A number sent as a number or a string.
fn num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
    .filter(|x: &f64| x.is_finite())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// This month (UTC): (year, 1–12).
fn year_month_now() -> (i32, u32) {
    let days = now_ms().div_euclid(86_400_000);
    // Civil date from days since 1970 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let y = (yoe + era * 400 + i64::from(m <= 2)) as i32;
    (y, m)
}

/// An Ironbeam futures symbol's root, year and month: "XCME:NQ.H27" → ("NQ", 2027, 3).
pub fn parse_symbol(sym: &str) -> Option<(&str, i32, u32)> {
    let s = sym.rsplit(':').next()?;
    let (root, rest) = s.split_once('.')?;
    let mut ch = rest.chars();
    let code = ch.next()?;
    let month = MONTH_CODES.iter().position(|&c| c as char == code)? as u32 + 1;
    let digits = ch.as_str();
    if digits.is_empty() || digits.len() > 4 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n: i32 = digits.parse().ok()?;
    let year = match digits.len() {
        1 => {
            let (now, _) = year_month_now();
            let mut y = now - now.rem_euclid(10) + n;
            if y < now - 1 {
                y += 10;
            }
            y
        }
        2 => 2000 + n,
        _ => n,
    };
    Some((root, year, month))
}

/// The contracts of `root` in a list of symbol infos (`{"symbol": …}`), nearest first.
fn contracts_in(list: &Value, root: &str) -> Vec<(String, i32, u32)> {
    let mut out: Vec<(String, i32, u32)> = list
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|x| x["symbol"].as_str().or_else(|| x.as_str()))
        .filter_map(|s| parse_symbol(s).filter(|p| p.0 == root).map(|p| (s.to_string(), p.1, p.2)))
        .collect();
    out.sort_by_key(|c| (c.1, c.2));
    out.dedup_by(|a, b| a.0 == b.0);
    out
}

/// A time bar (`{t, o, h, l, c, v}`, `t` its end in ms) as a candle (which is marked by its start).
fn bar_of(b: &Value, g: u32) -> Option<Candle> {
    let t = num(&b["t"])?;
    candle(t, [num(&b["o"])?, num(&b["h"])?, num(&b["l"])?, num(&b["c"])?], num(&b["v"]).unwrap_or(0.0), g)
}

/// A row of indicator values (strings, in the order of `names`; time, open, high, low, close,
/// volume when the names don't say).
fn bar_row(row: &Value, names: &[String], g: u32) -> Option<Candle> {
    let cells = row.as_array()?;
    let at = |keys: &[&str], fallback: usize| -> Option<f64> {
        let i = names.iter().position(|n| keys.iter().any(|k| n.ends_with(k))).unwrap_or(fallback);
        num(cells.get(i)?)
    };
    let t = at(&["time", "date", "datetime", ".t"], 0)?;
    candle(t, [at(&["open", ".o"], 1)?, at(&["high", ".h"], 2)?, at(&["low", ".l"], 3)?, at(&["close", ".c"], 4)?], at(&["volume", ".v"], 5).unwrap_or(0.0), g)
}

fn candle(t: f64, [o, h, l, c]: [f64; 4], v: f64, g: u32) -> Option<Candle> {
    // Milliseconds (seconds when it's too small to be).
    let end_s = if t > 1e11 { (t / 1000.0) as i64 } else { t as i64 };
    if end_s <= 0 {
        return None;
    }
    let fx = |p: f64| snap(p, 0.0);
    Some(Candle { t: end_s - i64::from(g), open: fx(o), high: fx(h), low: fx(l), close: fx(c), volume: v.max(0.0) })
}

/// Past trades from `/market/trades` (oldest first) after `since_ns`, numbered within each
/// millisecond so the same trade gets the same id whichever page it comes in.
fn past_trades(v: &Value, tick: f64, since_ns: i64) -> (Vec<Trade>, usize) {
    let list = v["traders"].as_array().or_else(|| v["trades"].as_array()).or_else(|| v.as_array());
    let mut rows: Vec<(i64, Fixed, f64, Option<Side>)> = list
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let ms = num(&t["sendTime"]).or_else(|| num(&t["st"]))? as i64;
            let px = num(&t["price"]).or_else(|| num(&t["p"]))?;
            let qty = num(&t["size"]).or_else(|| num(&t["sz"]))?;
            if qty <= 0.0 || t["clx"].as_bool() == Some(true) {
                return None;
            }
            Some((ms * 1_000_000, snap(px, tick), qty, side_of(&t["aggressorSide"]).or_else(|| side_of(&t["as"]))))
        })
        .collect();
    let raw = rows.len();
    rows.sort_by_key(|r| r.0);
    let (mut last, mut n) = (i64::MIN, 0u64);
    let trades = rows
        .into_iter()
        .map(|(ts_ns, px, qty, side)| {
            if ts_ns == last {
                n += 1;
            } else {
                (last, n) = (ts_ns, 1);
            }
            Trade { ts_ns, px, qty, side, id: n }
        })
        .filter(|t| t.ts_ns > since_ns)
        .collect();
    (trades, raw)
}

/// Ironbeam's aggressor side: 1 buy, 2 sell, 0 not known (numbers or strings, or the names).
fn side_of(v: &Value) -> Option<Side> {
    match v {
        Value::String(s) if s.eq_ignore_ascii_case("BUY") => Some(Side::Buy),
        Value::String(s) if s.eq_ignore_ascii_case("SELL") => Some(Side::Sell),
        _ => match num(v)? as i64 {
            1 => Some(Side::Buy),
            2 => Some(Side::Sell),
            _ => None,
        },
    }
}

// ------------------------------------------------------------ the stream's messages

/// One side of a book, by Ironbeam's level number: (price, size).
type Levels = BTreeMap<i64, (Fixed, f64)>;

/// Best bid and best ask: (price, size) each.
type Top = (Option<(f64, f64)>, Option<(f64, f64)>);

/// Turns stream messages into market events.
pub struct Decoder {
    /// Ironbeam contract → (chart symbol, tick).
    by_contract: HashMap<String, (String, f64)>,
    books: HashMap<String, (Levels, Levels)>,
    /// Best bid and ask from quotes: ((price, size), (price, size)).
    tops: HashMap<String, Top>,
    seq: u64,
}

impl Default for Decoder {
    fn default() -> Self {
        Decoder { by_contract: HashMap::new(), books: HashMap::new(), tops: HashMap::new(), seq: live_id_seed() }
    }
}

impl Decoder {
    pub fn watch(&mut self, contract: &str, symbol: &str, tick: f64) {
        self.by_contract.insert(contract.into(), (symbol.into(), tick));
        self.books.remove(symbol);
        self.tops.remove(symbol);
    }

    pub fn unwatch_all(&mut self) {
        self.by_contract.clear();
        self.books.clear();
        self.tops.clear();
    }

    fn trades(&mut self, list: &[Value], out: &mut Vec<MarketEvent>) {
        let mut by_sym: Vec<(String, Vec<Trade>)> = Vec::new();
        for t in list {
            let Some((sym, tick)) = t["s"].as_str().and_then(|s| self.by_contract.get(s)).cloned() else { continue };
            // Cancelled and settlement trades aren't trades on the tape.
            if t["clx"].as_bool() == Some(true) || t["is"].as_bool() == Some(true) {
                continue;
            }
            let (Some(px), Some(qty), Some(ms)) = (num(&t["p"]), num(&t["sz"]), num(&t["st"])) else { continue };
            if qty <= 0.0 || ms <= 0.0 {
                continue;
            }
            self.seq += 1;
            let tr = Trade { ts_ns: ms as i64 * 1_000_000, px: snap(px, tick), qty, side: side_of(&t["as"]), id: self.seq };
            match by_sym.iter_mut().find(|(s, _)| *s == sym) {
                Some((_, v)) => v.push(tr),
                None => by_sym.push((sym, vec![tr])),
            }
        }
        for (symbol, mut trades) in by_sym {
            trades.sort_by_key(|t| (t.ts_ns, t.id));
            out.push(MarketEvent::Trades { symbol, trades, backfill: false });
        }
    }

    fn depth(&mut self, d: &Value, out: &mut Vec<MarketEvent>) {
        let Some((sym, tick)) = d["s"].as_str().and_then(|s| self.by_contract.get(s)).cloned() else { return };
        let book = self.books.entry(sym.clone()).or_default();
        for (key, side) in [("b", &mut book.0), ("a", &mut book.1)] {
            for (i, l) in d[key].as_array().into_iter().flatten().enumerate() {
                let level = num(&l["l"]).map_or(i as i64, |x| x as i64);
                match (num(&l["p"]), num(&l["sz"])) {
                    (Some(p), Some(sz)) if sz > 0.0 && p != 0.0 => {
                        side.insert(level, (snap(p, tick), sz));
                    }
                    _ => {
                        side.remove(&level);
                    }
                }
            }
        }
        // Each price once (the nearest level number wins), bids below asks.
        let mut levels = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (px, qty) in book.0.values() {
            if seen.insert((true, *px)) {
                levels.push(LevelUpdate { side: BookSide::Bid, px: *px, qty: *qty });
            }
        }
        for (px, qty) in book.1.values() {
            if seen.insert((false, *px)) {
                levels.push(LevelUpdate { side: BookSide::Ask, px: *px, qty: *qty });
            }
        }
        out.push(MarketEvent::BookSnapshot { symbol: sym, levels });
    }

    fn quote(&mut self, q: &Value, out: &mut Vec<MarketEvent>) {
        let Some((sym, tick)) = q["s"].as_str().and_then(|s| self.by_contract.get(s)).cloned() else { return };
        let top = self.tops.entry(sym.clone()).or_default();
        // A quote may carry only what changed: keep the rest.
        let side = |px: &Value, sz: &Value, was: Option<(f64, f64)>| -> Option<(f64, f64)> {
            match (num(px), num(sz)) {
                (Some(p), Some(s)) => (s > 0.0 && p != 0.0).then_some((p, s)),
                (Some(p), None) => was.map(|(_, s)| (p, s)),
                (None, Some(s)) => was.and_then(|(p, _)| (s > 0.0).then_some((p, s))),
                (None, None) => was,
            }
        };
        top.0 = side(&q["b"], &q["bs"], top.0);
        top.1 = side(&q["a"], &q["as"], top.1);
        let mut levels = Vec::new();
        if let Some((p, s)) = top.0 {
            levels.push(LevelUpdate { side: BookSide::Bid, px: snap(p, tick), qty: s });
        }
        if let Some((p, s)) = top.1 {
            levels.push(LevelUpdate { side: BookSide::Ask, px: snap(p, tick), qty: s });
        }
        out.push(MarketEvent::BookSnapshot { symbol: sym, levels });
    }
}

impl Parser for Decoder {
    fn parse(&mut self, text: &str) -> Result<Vec<MarketEvent>, Resync> {
        let Ok(v) = serde_json::from_str::<Value>(text) else { return Ok(Vec::new()) };
        let mut out = Vec::new();
        if let Some(list) = v["tr"].as_array() {
            self.trades(list, &mut out);
        }
        for d in v["d"].as_array().into_iter().flatten() {
            self.depth(d, &mut out);
        }
        for q in v["q"].as_array().into_iter().flatten() {
            self.quote(q, &mut out);
        }
        // The account changed, or the trading day opened or closed: start over with a fresh book.
        if v["r"].is_object() {
            let m = v["r"]["message"].as_str().unwrap_or("reset");
            return Err(Resync(format!("Ironbeam reset the stream ({m})")));
        }
        Ok(out)
    }
}

// ------------------------------------------------------------ the live connection

/// Chart symbol → its contract, for what the stream carries.
type Subs = BTreeMap<String, Contract>;

enum Ended {
    Stop,
    /// The settings changed: log in again with them.
    Settings,
    /// No symbols left.
    Idle,
    /// The stream went away (why, and whether to reconnect at once).
    Lost(String, bool),
}

async fn run(v: Arc<Ironbeam>, mut ctl: mpsc::UnboundedReceiver<Ctl>, out: mpsc::UnboundedSender<ConnEvent>) {
    let state = |s: ConnState, why: &str| {
        let _ = out.send(ConnEvent::State(s, why.to_string()));
    };
    let mut symbols: BTreeSet<String> = BTreeSet::new();
    let mut backoff = Duration::from_secs(1);
    'outer: loop {
        if symbols.is_empty() {
            state(ConnState::Idle, "");
            while symbols.is_empty() {
                match ctl.recv().await {
                    Some(Ctl::SetSymbols(s)) => symbols = s,
                    Some(Ctl::Reconnect) => {}
                    Some(Ctl::Stop) | None => break 'outer,
                }
            }
        }
        if let Err(why) = v.check() {
            state(ConnState::Reconnecting, &why);
            loop {
                match ctl.recv().await {
                    Some(Ctl::SetSymbols(s)) => {
                        symbols = s;
                        if symbols.is_empty() {
                            continue 'outer;
                        }
                    }
                    Some(Ctl::Reconnect) => continue 'outer,
                    Some(Ctl::Stop) | None => break 'outer,
                }
            }
        }
        state(ConnState::Connecting, "");
        let (ws, stream) = match v.open_stream().await {
            Ok(s) => s,
            Err(f) => {
                let pause = if f.refused { Duration::from_secs(60) } else { backoff };
                state(ConnState::Reconnecting, &format!("{}; {}", f.why, retry_note(pause)));
                if f.refused {
                    v.forget_token().await;
                }
                if wait_or_ctl(&mut ctl, &mut symbols, pause).await {
                    break 'outer;
                }
                if !f.refused {
                    backoff = (backoff * 2).min(Duration::from_secs(30));
                }
                continue;
            }
        };
        match session(&v, ws, &stream, &mut symbols, &mut ctl, &out).await {
            Ended::Stop => break 'outer,
            Ended::Settings => {
                v.logout().await;
                v.shared.contracts.lock().unwrap().clear();
                backoff = Duration::from_secs(1);
            }
            Ended::Idle => v.logout().await,
            Ended::Lost(why, at_once) => {
                let pause = if at_once { Duration::from_millis(200) } else { backoff };
                state(ConnState::Reconnecting, &format!("{why}; {}", retry_note(pause)));
                if wait_or_ctl(&mut ctl, &mut symbols, pause).await {
                    break 'outer;
                }
                if at_once {
                    backoff = Duration::from_secs(1);
                } else {
                    backoff = (backoff * 2).min(Duration::from_secs(30));
                }
            }
        }
    }
    v.logout().await;
}

/// Resolves the symbols and subscribes the stream to them (replacing what it had). Symbols
/// that can't be resolved, or past the stream's 10, are reported and left out.
async fn sync(v: &Ironbeam, stream: &str, symbols: &BTreeSet<String>, subs: &mut Subs, dec: &mut Decoder, market: &impl Fn(MarketEvent)) -> Result<(), String> {
    let mut next = Subs::new();
    for s in symbols {
        if next.len() == MAX_SYMBOLS {
            market(MarketEvent::Notice(format!("Ironbeam streams up to {MAX_SYMBOLS} symbols at a time: {s} isn't live")));
            continue;
        }
        match v.contract(s).await {
            Ok(c) => {
                next.insert(s.clone(), c);
            }
            Err(e) => market(MarketEvent::Notice(e)),
        }
    }
    if next == *subs {
        return Ok(());
    }
    for (s, c) in &next {
        if let Some(old) = subs.get(s) {
            if old.symbol != c.symbol {
                market(MarketEvent::Notice(format!("{s} rolled to {}", c.symbol)));
            }
        }
    }
    let list: Vec<String> = next.values().map(|c| c.symbol.clone()).collect();
    v.subscribe_all(stream, &list).await?;
    dec.unwatch_all();
    for (s, c) in &next {
        dec.watch(&c.symbol, s, c.tick);
    }
    *subs = next;
    Ok(())
}

async fn session(v: &Ironbeam, mut ws: Ws, stream: &str, symbols: &mut BTreeSet<String>, ctl: &mut mpsc::UnboundedReceiver<Ctl>, out: &mpsc::UnboundedSender<ConnEvent>) -> Ended {
    let market = |e: MarketEvent| {
        let _ = out.send(ConnEvent::Market(e));
    };
    let mut subs = Subs::new();
    let mut dec = Decoder::default();
    if let Err(e) = sync(v, stream, symbols, &mut subs, &mut dec, &market).await {
        let _ = ws.close(None).await;
        return Ended::Lost(e, false);
    }
    let _ = out.send(ConnEvent::State(ConnState::Live, String::new()));
    let mut deadline = tokio::time::Instant::now() + SILENCE;
    // Look for a roll now and then (the front month is looked up again once it's old).
    let mut roll = tokio::time::interval_at(tokio::time::Instant::now() + FRONT_KEPT, FRONT_KEPT);
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => {
                let _ = ws.close(None).await;
                return Ended::Lost(format!("no data from Ironbeam for {} s", SILENCE.as_secs()), false);
            }
            _ = roll.tick() => {
                if let Err(e) = sync(v, stream, symbols, &mut subs, &mut dec, &market).await {
                    market(MarketEvent::Notice(e));
                }
            }
            msg = ws.next() => {
                let msg = match msg {
                    None | Some(Ok(Message::Close(_))) => return Ended::Lost("Ironbeam closed the stream".into(), false),
                    Some(Err(e)) => return Ended::Lost(format!("stream error: {e}"), false),
                    Some(Ok(m)) => m,
                };
                deadline = tokio::time::Instant::now() + SILENCE;
                let Message::Text(text) = msg else { continue };
                match dec.parse(text.as_str()) {
                    Ok(events) => events.into_iter().for_each(&market),
                    Err(Resync(why)) => {
                        let _ = ws.close(None).await;
                        return Ended::Lost(why, true);
                    }
                }
            }
            c = ctl.recv() => match c {
                Some(Ctl::SetSymbols(s)) => {
                    if s == *symbols { continue; }
                    *symbols = s;
                    if symbols.is_empty() {
                        let _ = ws.close(None).await;
                        return Ended::Idle;
                    }
                    if let Err(e) = sync(v, stream, symbols, &mut subs, &mut dec, &market).await {
                        let _ = ws.close(None).await;
                        return Ended::Lost(e, false);
                    }
                }
                Some(Ctl::Reconnect) => {
                    let _ = ws.close(None).await;
                    return Ended::Settings;
                }
                Some(Ctl::Stop) | None => {
                    let _ = ws.close(None).await;
                    return Ended::Stop;
                }
            }
        }
    }
}

impl Venue for Ironbeam {
    fn id(&self) -> &'static str {
        "ironbeam"
    }
    fn url(&self) -> String {
        self.login_cfg().map(|c| c.base).unwrap_or_default()
    }
    fn subscribe(&self, _symbols: &[String]) -> Vec<String> {
        Vec::new()
    }
    fn unsubscribe(&self, _symbols: &[String]) -> Vec<String> {
        Vec::new()
    }
    fn parser(&self) -> Box<dyn Parser> {
        Box::new(Decoder::default())
    }
    fn check(&self) -> Result<(), String> {
        self.login_cfg().map(|_| ())
    }
    fn custom(&self) -> bool {
        true
    }
    fn run_custom(self: Arc<Self>, ctl: mpsc::UnboundedReceiver<Ctl>, out: mpsc::UnboundedSender<ConnEvent>) -> BoxFut<()> {
        Box::pin(run(self, ctl, out))
    }
    fn idle_timeout(&self) -> Duration {
        // The session watches its own stream.
        Duration::from_secs(3600)
    }
    fn history(&self, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        let me = self.handle();
        Box::pin(async move {
            let g = granularity.max(60);
            let c = me.contract(&symbol).await?;
            let key = (c.symbol.clone(), g);
            // Older pages come from the bars loaded for the first (Ironbeam can't page back).
            let kept = me.shared.bars.lock().unwrap().get(&key).filter(|(at, _)| end.is_some() && at.elapsed() < BARS_KEPT).map(|(_, b)| b.clone());
            let bars = match kept {
                Some(b) => b,
                None => {
                    let b = me.load_bars(&c.symbol, g, count).await.map_err(|e| format!("Ironbeam history: {e}"))?;
                    me.shared.bars.lock().unwrap().insert(key, (Instant::now(), b.clone()));
                    b
                }
            };
            let mut out: Vec<Candle> = bars.into_iter().filter(|k| end.is_none_or(|e| k.t < e)).collect();
            let skip = out.len().saturating_sub(count as usize);
            Ok(out.split_off(skip))
        })
    }
    fn candle_sizes(&self) -> Vec<u32> {
        vec![60, 3600, 86400]
    }
    fn pages_forward(&self) -> bool {
        true
    }
    fn trades_after(&self, symbol: String, since_ns: i64) -> BoxFut<Result<(Vec<Trade>, i64), String>> {
        let me = self.handle();
        Box::pin(async move {
            let c = me.contract(&symbol).await?;
            let from_ms = (since_ns + 1).div_euclid(1_000_000);
            let to_ms = now_ms();
            if from_ms > to_ms {
                return Ok((Vec::new(), since_ns));
            }
            let path = format!("/market/trades/{}/{from_ms}/{to_ms}/{TRADES_PAGE}/false", c.symbol);
            let v = me.get_json(&path, "past trades").await?;
            let (mut trades, raw) = past_trades(&v, c.tick, since_ns);
            let next = match (trades.first(), trades.last()) {
                // A full page: the next one starts at its last millisecond, whose trades it
                // takes whole (unless the page is all one millisecond).
                (Some(first), Some(last)) if raw >= TRADES_PAGE && first.ts_ns != last.ts_ns => {
                    let cut = last.ts_ns;
                    trades.retain(|t| t.ts_ns < cut);
                    cut - 1
                }
                (_, Some(last)) => last.ts_ns,
                _ => since_ns,
            };
            Ok((trades, next))
        })
    }
    fn page_pause(&self) -> Duration {
        Duration::from_millis(250)
    }
    fn products(&self) -> BoxFut<Result<Vec<ProductInfo>, String>> {
        Box::pin(async {
            Ok(super::cme::PRODUCTS
                .iter()
                .map(|p| ProductInfo { symbol: p.code.into(), base: p.code.into(), quote: "USD".into(), tick: p.tick, name: Some(format!("{} · front month", p.name)), contract_size: Some(p.per_point), asset: Some("futures".into()), ..Default::default() })
                .collect())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::types::SCALE;

    #[test]
    fn reads_symbols() {
        assert_eq!(parse_symbol("XCME:NQ.H27"), Some(("NQ", 2027, 3)));
        assert_eq!(parse_symbol("XCME:6E.U16"), Some(("6E", 2016, 9)));
        assert_eq!(parse_symbol("NQ.Z26"), Some(("NQ", 2026, 12)));
        assert_eq!(parse_symbol("XCME:NQ"), None);
        assert_eq!(parse_symbol("XCME:NQ.A27"), None);
        let list = json!([{ "symbol": "XCME:NQ.M27" }, { "symbol": "XCME:NQ.H27" }, { "symbol": "XCME:MNQ.H27" }, { "symbol": "XCME:NQ.H27" }]);
        assert_eq!(contracts_in(&list, "NQ"), vec![("XCME:NQ.H27".to_string(), 2027, 3), ("XCME:NQ.M27".to_string(), 2027, 6)]);
        assert_eq!(enc("XCME:NQ.H27,XCME:ES.H27"), "XCME%3ANQ.H27%2CXCME%3AES.H27");
        assert_eq!(hide("bad url wss://x/stream/1?token=a%2Bb", "a+b"), "bad url wss://x/stream/1?token=…");
        let (y, m) = year_month_now();
        assert!(y >= 2024 && (1..=12).contains(&m));
    }

    #[test]
    fn decodes_trades_books_quotes_and_resets() {
        let mut d = Decoder::default();
        d.watch("XCME:NQ.H27", "NQ", 0.25);
        let ev = d.parse(r#"{"tr":[{"s":"XCME:NQ.H27","p":21000.25,"sz":3,"st":1700000000123,"as":2,"tid":5},{"s":"XCME:NQ.H27","p":"21000.5","sz":"1","st":1700000000124,"as":"1"},{"s":"XCME:NQ.H27","p":21000,"sz":2,"st":1700000000125,"clx":true},{"s":"XCME:ES.H27","p":6000,"sz":1,"st":1700000000125}]}"#).unwrap();
        match &ev[..] {
            [MarketEvent::Trades { symbol, trades, backfill: false }] => {
                assert_eq!(symbol, "NQ");
                assert_eq!(trades.iter().map(|t| (t.ts_ns, t.px, t.qty, t.side)).collect::<Vec<_>>(), vec![(1_700_000_000_123_000_000, 21_000_250_000_000, 3.0, Some(Side::Sell)), (1_700_000_000_124_000_000, 21_000_500_000_000, 1.0, Some(Side::Buy))]);
                assert!(trades[1].id > trades[0].id && trades[0].id > 1_000_000_000_000_000_000);
            }
            e => panic!("{e:?}"),
        }
        // Levels by number: a whole book, then one level changed, then one emptied.
        let book = |text: &str, d: &mut Decoder| match &d.parse(text).unwrap()[..] {
            [MarketEvent::BookSnapshot { symbol, levels }] if symbol == "NQ" => levels.iter().map(|l| (l.side == BookSide::Bid, l.px / (SCALE / 100), l.qty)).collect::<Vec<_>>(),
            e => panic!("{e:?}"),
        };
        let full = r#"{"d":[{"s":"XCME:NQ.H27","b":[{"l":0,"p":21000,"sz":5},{"l":1,"p":20999.75,"sz":7}],"a":[{"l":0,"p":21000.25,"sz":4}]}]}"#;
        assert_eq!(book(full, &mut d), vec![(true, 2_100_000, 5.0), (true, 2_099_975, 7.0), (false, 2_100_025, 4.0)]);
        assert_eq!(book(r#"{"d":[{"s":"XCME:NQ.H27","b":[{"l":1,"p":20999.75,"sz":9}]}]}"#, &mut d), vec![(true, 2_100_000, 5.0), (true, 2_099_975, 9.0), (false, 2_100_025, 4.0)]);
        assert_eq!(book(r#"{"d":[{"s":"XCME:NQ.H27","a":[{"l":0,"p":21000.25,"sz":0}]}]}"#, &mut d), vec![(true, 2_100_000, 5.0), (true, 2_099_975, 9.0)]);
        // Quotes (l1): a change of the bid size alone keeps its price and the ask.
        assert_eq!(book(r#"{"q":[{"s":"XCME:NQ.H27","b":21000,"bs":3,"a":21000.25,"as":8}]}"#, &mut d), vec![(true, 2_100_000, 3.0), (false, 2_100_025, 8.0)]);
        assert_eq!(book(r#"{"q":[{"s":"XCME:NQ.H27","bs":6}]}"#, &mut d), vec![(true, 2_100_000, 6.0), (false, 2_100_025, 8.0)]);
        // Pings say nothing; a reset starts over.
        assert!(d.parse(r#"{"p":{"ping":"ping"}}"#).unwrap().is_empty());
        assert!(d.parse(r#"{"r":{"status":"INFO","message":"Account changed"}}"#).unwrap_err().0.contains("Account changed"));
    }

    #[test]
    fn reads_bars_and_past_trades() {
        // A bar is marked by its end: the candle by its start.
        let b = bar_of(&json!({"t": 1_700_000_060_000i64, "o": 1.0, "h": 2.0, "l": 0.5, "c": 1.5, "v": 10}), 60).unwrap();
        assert_eq!((b.t, b.close, b.volume), (1_700_000_000, 1_500_000_000, 10.0));
        let names = vec!["tb.t".to_string(), "tb.open".into(), "tb.high".into(), "tb.low".into(), "tb.close".into(), "tb.volume".into()];
        let r = bar_row(&json!(["1700000060000", "1", "2", "0.5", "1.25", "4"]), &names, 60).unwrap();
        assert_eq!((r.t, r.close, r.volume), (1_700_000_000, 1_250_000_000, 4.0));
        assert_eq!(bar_row(&json!(["1700000060000", "1", "2", "0.5", "1.25"]), &[], 60).map(|c| c.volume), Some(0.0));

        let page = json!({"traders": [
            {"price": 21000.25, "size": 1, "sendTime": 1_700_000_000_002i64, "aggressorSide": 1},
            {"price": 21000.0, "size": 2, "sendTime": 1_700_000_000_001i64, "aggressorSide": 2},
            {"price": 21000.0, "size": 1, "sendTime": 1_700_000_000_001i64, "aggressorSide": 0},
        ]});
        let (t, raw) = past_trades(&page, 0.25, 0);
        assert_eq!(raw, 3);
        assert_eq!(t.iter().map(|t| (t.ts_ns / 1_000_000, t.id, t.side)).collect::<Vec<_>>(), vec![(1_700_000_000_001, 1, Some(Side::Sell)), (1_700_000_000_001, 2, None), (1_700_000_000_002, 1, Some(Side::Buy))]);
        // Only those after `since`.
        assert_eq!(past_trades(&page, 0.25, 1_700_000_000_001_000_000).0.len(), 1);
    }
}
