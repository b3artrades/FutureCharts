//! Databento: CME futures (GLBX.MDP3) live with the order book, on your own API key.
//!
//! - Live: the Raw API, a plain TCP session with glbx-mdp3.lsg.databento.com:13000. The
//!   gateway greets with `lsg_version=…` and `cram=<challenge>`; the reply is
//!   `auth=<sha256("challenge|key") in hex>-<last 5 of the key>|dataset=…|encoding=dbn|…`
//!   (the key itself is never sent). Then `success=1|session_id=…`, one subscription line per
//!   schema, `start_session`, and binary DBN records (decoded with the `dbn` crate's
//!   sans-IO decoder).
//! - Symbols are continuous front months by volume: the chart's "NQ" is Databento's `NQ.v.0`.
//! - Book depth is your choice (Settings → Data sources), as your plan allows: MBO (every
//!   order, a full book; the gateway sends a snapshot on connect), MBP-10 (top 10 levels) or
//!   MBP-1 (best bid and ask). All three carry the trades, with the aggressor's side.
//! - History: the historical API (hist.databento.com, HTTP basic auth with the key):
//!   OHLCV bars and trades for footprint history. Billed by Databento per your plan.
//!
//! The Raw API has no unsubscribe, so a change of symbols starts a new session.

use super::conn::{retry_note, wait_or_ctl, BoxFut, ConnEvent, ConnState, Ctl, Parser, ProductInfo, Resync, Venue};
use super::keys::DataKeys;
use super::types::{BookSide, Candle, Fixed, LevelUpdate, MarketEvent, Side, Trade};
use dbn::decode::dbn::fsm::{DbnFsm, ProcessResult};
use dbn::{ErrorRec, MboMsg, Mbp10Msg, Mbp1Msg, RecordRef, SymbolMappingRec, SymbolMappingMsg, SystemMsg, ErrorMsg};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

pub const GATEWAY: &str = "glbx-mdp3.lsg.databento.com:13000";
pub const HIST_URL: &str = "https://hist.databento.com";
pub const DATASET: &str = "GLBX.MDP3";
pub const NEED_KEY: &str = "Add your Databento API key in Settings → Data sources";
const UNDEF_PRICE: i64 = i64::MAX;
/// Heartbeats the gateway sends when quiet; three missed means the session is gone.
const HEARTBEAT_S: u64 = 20;

pub struct Databento {
    pub keys: DataKeys,
    pub gateway: String,
    pub hist_url: String,
    pub dataset: String,
}

impl Databento {
    pub fn new(keys: DataKeys) -> Self {
        Databento { keys, gateway: GATEWAY.into(), hist_url: HIST_URL.into(), dataset: DATASET.into() }
    }

    fn key(&self) -> Result<String, String> {
        let k = self.keys.get("databento", "key");
        if k.is_empty() {
            Err(NEED_KEY.into())
        } else {
            Ok(k)
        }
    }

    /// The book schema picked in Settings: "mbo" (default), "mbp-10" or "mbp-1".
    pub fn schema(&self) -> &'static str {
        match self.keys.get("databento", "depth").as_str() {
            "mbp-10" => "mbp-10",
            "mbp-1" => "mbp-1",
            _ => "mbo",
        }
    }
}

/// The chart's "NQ" as Databento's continuous front month (by volume).
pub fn continuous(symbol: &str) -> String {
    format!("{symbol}.v.0")
}

/// The CRAM answer: SHA-256 of "challenge|key" in hex, then "-" and the key's last 5 characters.
pub fn cram(challenge: &str, key: &str) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(format!("{challenge}|{key}").as_bytes());
    let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
    let bucket: String = key.chars().rev().take(5).collect::<Vec<_>>().into_iter().rev().collect();
    format!("{hex}-{bucket}")
}

/// The authentication line for a challenge.
pub fn auth_line(challenge: &str, key: &str, dataset: &str) -> String {
    format!(
        "auth={}|dataset={dataset}|encoding=dbn|compression=none|ts_out=0|heartbeat_interval_s={HEARTBEAT_S}|client=FutureCharts/{}\n",
        cram(challenge, key),
        env!("CARGO_PKG_VERSION")
    )
}

/// The subscription line: every symbol's continuous front month in one schema. MBO asks for a
/// snapshot of the book first.
pub fn sub_line(schema: &str, symbols: &[String]) -> String {
    let syms: Vec<String> = symbols.iter().map(|s| continuous(s)).collect();
    let snapshot = u8::from(schema == "mbo");
    format!("schema={schema}|stype_in=continuous|symbols={}|snapshot={snapshot}|is_last=1\n", syms.join(","))
}

/// `key=value|key=value` → map.
pub fn kv(line: &str) -> HashMap<&str, &str> {
    line.trim().split('|').filter_map(|p| p.split_once('=')).collect()
}

impl Venue for Databento {
    fn id(&self) -> &'static str {
        "databento"
    }
    fn url(&self) -> String {
        self.gateway.clone()
    }
    fn subscribe(&self, _symbols: &[String]) -> Vec<String> {
        Vec::new()
    }
    fn unsubscribe(&self, _symbols: &[String]) -> Vec<String> {
        Vec::new()
    }
    fn parser(&self) -> Box<dyn Parser> {
        struct Never;
        impl Parser for Never {
            fn parse(&mut self, _text: &str) -> Result<Vec<MarketEvent>, Resync> {
                Ok(Vec::new())
            }
        }
        Box::new(Never)
    }
    fn check(&self) -> Result<(), String> {
        self.key().map(|_| ())
    }
    fn custom(&self) -> bool {
        true
    }
    fn run_custom(self: Arc<Self>, ctl: mpsc::UnboundedReceiver<Ctl>, out: mpsc::UnboundedSender<ConnEvent>) -> BoxFut<()> {
        Box::pin(run(self, ctl, out))
    }
    fn history(&self, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        let (key, base, dataset) = (self.key(), self.hist_url.clone(), self.dataset.clone());
        Box::pin(async move { fetch_bars(&base, &key?, &dataset, &symbol, granularity, end, count).await })
    }
    fn candle_sizes(&self) -> Vec<u32> {
        vec![60, 3600, 86400]
    }
    fn pages_forward(&self) -> bool {
        true
    }
    fn trades_after(&self, symbol: String, since_ns: i64) -> BoxFut<Result<(Vec<Trade>, i64), String>> {
        let (key, base, dataset) = (self.key(), self.hist_url.clone(), self.dataset.clone());
        Box::pin(async move { fetch_trades_after(&base, &key?, &dataset, &symbol, since_ns).await })
    }
    fn page_pause(&self) -> Duration {
        Duration::from_millis(150)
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

// ---------------------------------------------------------------- the session

/// Why a session ended: the reason shown, whether to retry at once, and whether the
/// gateway refused us (a bad key: retry slowly).
struct End {
    why: String,
    quick: bool,
    refused: bool,
}

async fn run(v: Arc<Databento>, mut ctl: mpsc::UnboundedReceiver<Ctl>, out: mpsc::UnboundedSender<ConnEvent>) {
    let mut symbols: BTreeSet<String> = BTreeSet::new();
    let mut backoff = Duration::from_millis(500);
    let state = |s: ConnState, why: &str| {
        let _ = out.send(ConnEvent::State(s, why.to_string()));
    };
    loop {
        while symbols.is_empty() {
            state(ConnState::Idle, "");
            match ctl.recv().await {
                Some(Ctl::SetSymbols(s)) => symbols = s,
                Some(Ctl::Reconnect) => {}
                Some(Ctl::Stop) | None => return,
            }
        }
        let key = match v.key() {
            Ok(k) => k,
            Err(why) => {
                state(ConnState::Reconnecting, &why);
                loop {
                    match ctl.recv().await {
                        Some(Ctl::SetSymbols(s)) => {
                            symbols = s;
                            if symbols.is_empty() {
                                break;
                            }
                        }
                        Some(Ctl::Reconnect) => break,
                        Some(Ctl::Stop) | None => return,
                    }
                }
                continue;
            }
        };
        state(ConnState::Connecting, "");
        let end = match session(&v, &key, &mut symbols, &mut ctl, &out).await {
            Ok(e) => e,
            Err(()) => return, // Stop
        };
        if symbols.is_empty() {
            continue;
        }
        if end.quick {
            backoff = Duration::from_millis(500);
        }
        let pause = if end.refused {
            Duration::from_secs(60)
        } else if end.quick {
            Duration::from_millis(100)
        } else {
            backoff
        };
        state(ConnState::Reconnecting, &format!("{}; {}", end.why, retry_note(pause)));
        if wait_or_ctl(&mut ctl, &mut symbols, pause).await {
            return;
        }
        if !end.quick && !end.refused {
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
    }
}

/// One gateway session: log in, subscribe, read records until it ends. Err(()) on Stop.
async fn session(v: &Databento, key: &str, symbols: &mut BTreeSet<String>, ctl: &mut mpsc::UnboundedReceiver<Ctl>, out: &mpsc::UnboundedSender<ConnEvent>) -> Result<End, ()> {
    let fail = |why: String| Ok(End { why, quick: false, refused: false });
    let tcp = match tokio::time::timeout(Duration::from_secs(10), tokio::net::TcpStream::connect(&v.gateway)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return fail(format!("can't connect to Databento: {e}")),
        Err(_) => return fail("connecting to Databento timed out".into()),
    };
    let _ = tcp.set_nodelay(true);
    let mut rd = BufReader::new(tcp);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    // Greeting, then the challenge.
    let mut line = String::new();
    let challenge = loop {
        line.clear();
        match tokio::time::timeout_at(deadline, rd.read_line(&mut line)).await {
            Ok(Ok(0)) => return fail("Databento closed the connection before logging in".into()),
            Ok(Ok(_)) => {
                if let Some(c) = line.trim().strip_prefix("cram=") {
                    break c.to_string();
                }
            }
            Ok(Err(e)) => return fail(format!("connection error: {e}")),
            Err(_) => return fail("no login challenge from Databento".into()),
        }
    };
    if rd.get_mut().write_all(auth_line(&challenge, key, &v.dataset).as_bytes()).await.is_err() {
        return fail("login failed".into());
    }
    line.clear();
    match tokio::time::timeout_at(deadline, rd.read_line(&mut line)).await {
        Ok(Ok(n)) if n > 0 => {
            let m = kv(&line);
            if m.get("success") != Some(&"1") {
                let e = m.get("error").map(|s| s.to_string()).unwrap_or_else(|| line.trim().to_string());
                return Ok(End { why: format!("Databento didn't accept the API key: {e}"), quick: false, refused: true });
            }
        }
        _ => return fail("no answer to the login".into()),
    }
    let list: Vec<String> = symbols.iter().cloned().collect();
    let schema = v.schema();
    let start = format!("{}start_session\n", sub_line(schema, &list));
    if rd.get_mut().write_all(start.as_bytes()).await.is_err() {
        return fail("subscribe failed".into());
    }
    // Binary from here: what the line reader already holds comes first.
    let leftover = rd.buffer().to_vec();
    let mut tcp = rd.into_inner();
    let mut fsm = match DbnFsm::builder().build() {
        Ok(f) => f,
        Err(e) => return fail(format!("decoder: {e}")),
    };
    let mut dec = Decoder::new(schema, list.iter().cloned().collect());
    let mut live = false;
    let idle = Duration::from_secs(HEARTBEAT_S * 3 + 5);
    let mut until = tokio::time::Instant::now() + idle;
    let mut buf = vec![0u8; 1 << 16];
    let mut first = Some(leftover);
    loop {
        let chunk: Vec<u8> = if let Some(l) = first.take().filter(|l| !l.is_empty()) {
            l
        } else {
            tokio::select! {
                _ = tokio::time::sleep_until(until) => return fail(format!("no data for {}s", idle.as_secs())),
                r = tcp.read(&mut buf) => match r {
                    Ok(0) => return fail("closed by Databento".into()),
                    Ok(n) => buf[..n].to_vec(),
                    Err(e) => return fail(format!("connection error: {e}")),
                },
                c = ctl.recv() => match c {
                    Some(Ctl::SetSymbols(next)) => {
                        if next == *symbols { continue; }
                        *symbols = next;
                        let _ = tcp.shutdown().await;
                        // No unsubscribe in the Raw API: a new session with the new list.
                        return Ok(End { why: "resync: symbols changed".into(), quick: true, refused: false });
                    }
                    Some(Ctl::Reconnect) => {
                        let _ = tcp.shutdown().await;
                        return Ok(End { why: "resync: settings changed".into(), quick: true, refused: false });
                    }
                    Some(Ctl::Stop) | None => { let _ = tcp.shutdown().await; return Err(()); }
                }
            }
        };
        until = tokio::time::Instant::now() + idle;
        fsm.write_all(&chunk);
        loop {
            match fsm.process() {
                ProcessResult::ReadMore(_) => break,
                ProcessResult::Metadata(_) => {}
                ProcessResult::Record(()) => {
                    if let Some(rec) = fsm.last_record() {
                        dec.record(rec);
                    }
                }
                ProcessResult::Err(e) => return fail(format!("unreadable data from Databento: {e}")),
            }
        }
        let (events, resync) = dec.flush();
        if !live && dec.seen {
            live = true;
            let _ = out.send(ConnEvent::State(ConnState::Live, String::new()));
        }
        for e in events {
            let _ = out.send(ConnEvent::Market(e));
        }
        if let Some(why) = resync {
            let _ = tcp.shutdown().await;
            return Ok(End { why: format!("resync: {why}"), quick: true, refused: false });
        }
    }
}

// ---------------------------------------------------------------- records

/// One instrument's book from MBO: resting orders and the size at each price.
#[derive(Default)]
struct MboBook {
    orders: HashMap<u64, (bool, i64, u32)>,
    levels: HashMap<(bool, i64), u64>,
    changed: HashSet<(bool, i64)>,
    /// Cleared since the last flush: send the whole book.
    reset: bool,
}

impl MboBook {
    fn change(&mut self, bid: bool, px: i64, delta: i64) {
        let e = self.levels.entry((bid, px)).or_insert(0);
        let next = (*e as i64 + delta).max(0) as u64;
        if next == 0 {
            self.levels.remove(&(bid, px));
        } else {
            *e = next;
        }
        self.changed.insert((bid, px));
    }

    fn apply(&mut self, r: &MboMsg) {
        let side = r.side as u8;
        match r.action as u8 {
            b'A' => {
                if side == b'N' || r.price == UNDEF_PRICE {
                    return;
                }
                let bid = side == b'B';
                if let Some((b, p, s)) = self.orders.insert(r.order_id, (bid, r.price, r.size)) {
                    self.change(b, p, -(s as i64));
                }
                self.change(bid, r.price, r.size as i64);
            }
            b'C' => {
                if let Some(o) = self.orders.get_mut(&r.order_id) {
                    let cut = r.size.min(o.2);
                    o.2 -= cut;
                    let (b, p, left) = *o;
                    if left == 0 {
                        self.orders.remove(&r.order_id);
                    }
                    self.change(b, p, -(cut as i64));
                }
            }
            b'M' => {
                if r.price == UNDEF_PRICE {
                    return;
                }
                let bid = side == b'B';
                if let Some((b, p, s)) = self.orders.insert(r.order_id, (bid, r.price, r.size)) {
                    self.change(b, p, -(s as i64));
                }
                self.change(bid, r.price, r.size as i64);
            }
            b'R' => {
                self.orders.clear();
                self.levels.clear();
                self.changed.clear();
                self.reset = true;
            }
            _ => {} // Trades and fills don't change the book (CME sends cancels / modifies for fills).
        }
    }

    fn take(&mut self) -> Option<(bool, Vec<LevelUpdate>)> {
        let lv = |(bid, px): (bool, i64), q: u64| LevelUpdate { side: if bid { BookSide::Bid } else { BookSide::Ask }, px, qty: q as f64 };
        if self.reset {
            self.reset = false;
            self.changed.clear();
            return Some((true, self.levels.iter().map(|(k, q)| lv(*k, *q)).collect()));
        }
        if self.changed.is_empty() {
            return None;
        }
        let out = self.changed.drain().map(|k| lv(k, self.levels.get(&k).copied().unwrap_or(0))).collect();
        Some((false, out))
    }
}

/// Turns DBN records into market events for the hub.
pub struct Decoder {
    schema: &'static str,
    /// Chart symbols subscribed (NQ, ES…).
    wanted: HashSet<String>,
    /// Instrument id → chart symbol (from symbol mapping records).
    inst: HashMap<u32, String>,
    books: HashMap<u32, MboBook>,
    /// MBP schemas: the latest top-of-book per instrument (replaces the book).
    tops: HashMap<u32, Vec<LevelUpdate>>,
    trades: Vec<(String, Trade)>,
    notices: Vec<String>,
    resync: Option<String>,
    /// Any record arrived (heartbeats included).
    pub seen: bool,
}

impl Decoder {
    pub fn new(schema: &'static str, wanted: HashSet<String>) -> Self {
        Decoder { schema, wanted, inst: HashMap::new(), books: HashMap::new(), tops: HashMap::new(), trades: Vec::new(), notices: Vec::new(), resync: None, seen: false }
    }

    fn trade(&mut self, inst: u32, ts: u64, px: i64, size: u32, side: u8, seq: u32) {
        let Some(sym) = self.inst.get(&inst) else { return };
        if px == UNDEF_PRICE || size == 0 {
            return;
        }
        let side = match side {
            b'B' => Some(Side::Buy),
            b'A' => Some(Side::Sell),
            _ => None,
        };
        self.trades.push((sym.clone(), Trade { ts_ns: ts as i64, px: px as Fixed, qty: size as f64, side, id: seq as u64 }));
    }

    fn top(&mut self, inst: u32, levels: &[dbn::BidAskPair]) {
        let mut out = Vec::new();
        for l in levels {
            if l.bid_px != UNDEF_PRICE && l.bid_sz > 0 {
                out.push(LevelUpdate { side: BookSide::Bid, px: l.bid_px, qty: l.bid_sz as f64 });
            }
            if l.ask_px != UNDEF_PRICE && l.ask_sz > 0 {
                out.push(LevelUpdate { side: BookSide::Ask, px: l.ask_px, qty: l.ask_sz as f64 });
            }
        }
        self.tops.insert(inst, out);
    }

    pub fn record(&mut self, rec: RecordRef) {
        self.seen = true;
        if let Some(m) = rec.get::<SymbolMappingMsg>() {
            let Ok(s) = m.stype_in_symbol() else { return };
            let sym = s.strip_suffix(".v.0").unwrap_or(s).to_string();
            if !self.wanted.contains(&sym) {
                return;
            }
            let id = m.hd.instrument_id;
            // The front month rolled mid-session: start over for a clean book of the new one.
            if self.inst.iter().any(|(i, x)| *x == sym && *i != id) && self.schema == "mbo" {
                self.resync = Some(format!("{sym} rolled to a new front month"));
            }
            self.inst.retain(|_, x| *x != sym);
            self.inst.insert(id, sym);
        } else if let Some(r) = rec.get::<MboMsg>() {
            let inst = r.hd.instrument_id;
            if r.action as u8 == b'T' {
                self.trade(inst, r.hd.ts_event, r.price, r.size, r.side as u8, r.sequence);
            }
            self.books.entry(inst).or_default().apply(r);
        } else if let Some(r) = rec.get::<Mbp10Msg>() {
            if r.action as u8 == b'T' {
                self.trade(r.hd.instrument_id, r.hd.ts_event, r.price, r.size, r.side as u8, r.sequence);
            }
            self.top(r.hd.instrument_id, &r.levels);
        } else if let Some(r) = rec.get::<Mbp1Msg>() {
            if r.action as u8 == b'T' {
                self.trade(r.hd.instrument_id, r.hd.ts_event, r.price, r.size, r.side as u8, r.sequence);
            }
            self.top(r.hd.instrument_id, &r.levels);
        } else if let Some(e) = rec.get::<ErrorMsg>() {
            let msg = e.err().unwrap_or("error").to_string();
            self.notices.push(format!("Databento: {msg}"));
        } else if rec.get::<SystemMsg>().is_some() {
            // Heartbeats and subscription acknowledgements.
        }
    }

    /// Events gathered since the last flush, and a reason to start over (if any).
    pub fn flush(&mut self) -> (Vec<MarketEvent>, Option<String>) {
        let mut out: Vec<MarketEvent> = self.notices.drain(..).map(MarketEvent::Notice).collect();
        for (inst, book) in self.books.iter_mut() {
            let Some(sym) = self.inst.get(inst) else {
                book.changed.clear();
                continue;
            };
            if let Some((whole, levels)) = book.take() {
                out.push(if whole { MarketEvent::BookSnapshot { symbol: sym.clone(), levels } } else { MarketEvent::BookUpdate { symbol: sym.clone(), levels } });
            }
        }
        for (inst, levels) in self.tops.drain() {
            if let Some(sym) = self.inst.get(&inst) {
                out.push(MarketEvent::BookSnapshot { symbol: sym.clone(), levels });
            }
        }
        let mut by: Vec<(String, Vec<Trade>)> = Vec::new();
        for (sym, t) in self.trades.drain(..) {
            match by.iter_mut().find(|(s, _)| *s == sym) {
                Some((_, v)) => v.push(t),
                None => by.push((sym, vec![t])),
            }
        }
        for (symbol, trades) in by {
            out.push(MarketEvent::Trades { symbol, trades, backfill: false });
        }
        (out, self.resync.take())
    }
}

// ---------------------------------------------------------------- historical API

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("FutureCharts/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())
}

fn error_text(what: &str, status: u16, body: &str) -> String {
    let msg = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("detail").map(|d| d.as_str().map(str::to_string).unwrap_or_else(|| d.to_string())))
        .unwrap_or_else(|| body.chars().take(200).collect());
    match status {
        401 => format!("Databento {what}: the API key was refused ({msg})"),
        402 | 403 => format!("Databento {what}: your plan or account doesn't allow this ({msg})"),
        _ => format!("Databento {what}: HTTP {status}: {msg}"),
    }
}

/// The latest time the historical API has data for (exclusive), in nanoseconds.
async fn available_end(base: &str, key: &str, dataset: &str) -> Result<i64, String> {
    let resp = client()?
        .get(format!("{base}/v0/metadata.get_dataset_range?dataset={dataset}"))
        .basic_auth(key, Some(""))
        .send()
        .await
        .map_err(|e| format!("Databento: {e}"))?;
    let status = resp.status().as_u16();
    let body = resp.text().await.map_err(|e| format!("Databento: {e}"))?;
    if status != 200 {
        return Err(error_text("dataset range", status, &body));
    }
    let v: Value = serde_json::from_str(&body).map_err(|e| format!("unreadable dataset range: {e}"))?;
    v.get("end").and_then(ts_ns).ok_or_else(|| "no end in Databento's dataset range".to_string())
}

/// A timestamp: nanoseconds (number or string) or RFC 3339.
fn ts_ns(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.parse::<i64>().ok().or_else(|| super::types::parse_rfc3339_ns(s)),
        _ => None,
    }
}

/// A price: integer 1e-9 units (number or string), or a decimal string.
fn px(v: &Value) -> Option<Fixed> {
    match v {
        Value::Number(n) => n.as_i64(),
        Value::String(s) if s.contains('.') => super::types::parse_fixed(s),
        Value::String(s) => s.parse::<i64>().ok(),
        _ => None,
    }
}

fn num(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.parse().unwrap_or(0.0),
        _ => 0.0,
    }
}

/// `a=1&b=x%2Cy`: form fields, percent-encoded.
pub fn form_body(form: &[(&str, String)]) -> String {
    let enc = |s: &str| {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
                _ => format!("%{b:02X}"),
            })
            .collect::<String>()
    };
    form.iter().map(|(k, v)| format!("{}={}", enc(k), enc(v))).collect::<Vec<_>>().join("&")
}

/// POSTs `timeseries.get_range` and returns its JSON lines.
async fn get_range(base: &str, key: &str, form: &[(&str, String)]) -> Result<String, String> {
    let resp = client()?
        .post(format!("{base}/v0/timeseries.get_range"))
        .basic_auth(key, Some(""))
        .header("content-type", "application/x-www-form-urlencoded")
        .body(form_body(form))
        .send()
        .await
        .map_err(|e| format!("Databento: {e}"))?;
    let status = resp.status().as_u16();
    let body = resp.text().await.map_err(|e| format!("Databento: {e}"))?;
    if status != 200 {
        return Err(error_text("history", status, &body));
    }
    Ok(body)
}

/// OHLCV JSON lines → candles (oldest first).
pub fn parse_bars(body: &str) -> Result<Vec<Candle>, String> {
    let mut out = Vec::new();
    for line in body.lines().filter(|l| !l.trim().is_empty()) {
        let v: Value = serde_json::from_str(line).map_err(|e| format!("unreadable Databento bar: {e}"))?;
        let t = v.get("hd").and_then(|h| h.get("ts_event")).and_then(ts_ns).ok_or("bad bar time")?;
        let f = |k: &str| v.get(k).and_then(px).ok_or(format!("bad bar {k}"));
        out.push(Candle { t: t.div_euclid(1_000_000_000), open: f("open")?, high: f("high")?, low: f("low")?, close: f("close")?, volume: v.get("volume").map(num).unwrap_or(0.0) });
    }
    out.sort_by_key(|c| c.t);
    Ok(out)
}

/// Trades JSON lines → trades (oldest first) with the aggressor's side.
pub fn parse_trades(body: &str) -> Result<Vec<Trade>, String> {
    let mut out = Vec::new();
    for line in body.lines().filter(|l| !l.trim().is_empty()) {
        let v: Value = serde_json::from_str(line).map_err(|e| format!("unreadable Databento trade: {e}"))?;
        let t = v.get("hd").and_then(|h| h.get("ts_event")).and_then(ts_ns).ok_or("bad trade time")?;
        let p = v.get("price").and_then(px).ok_or("bad trade price")?;
        let size = v.get("size").map(num).unwrap_or(0.0);
        if size <= 0.0 || p == UNDEF_PRICE {
            continue;
        }
        let side = match v.get("side").and_then(Value::as_str) {
            Some("B") => Some(Side::Buy),
            Some("A") => Some(Side::Sell),
            _ => None,
        };
        out.push(Trade { ts_ns: t, px: p, qty: size, side, id: v.get("sequence").map(num).unwrap_or(0.0) as u64 });
    }
    out.sort_by_key(|t| (t.ts_ns, t.id));
    Ok(out)
}

pub async fn fetch_bars(base: &str, key: &str, dataset: &str, symbol: &str, granularity: u32, end: Option<i64>, count: u32) -> Result<Vec<Candle>, String> {
    let schema = match granularity {
        60 => "ohlcv-1m",
        3600 => "ohlcv-1h",
        86400 => "ohlcv-1d",
        _ => return Err(format!("Databento has no {granularity}-second bars")),
    };
    let avail = available_end(base, key, dataset).await?;
    let end_ns = end.map(|e| e * 1_000_000_000).unwrap_or(avail).min(avail);
    // CME trades about 23 hours a day, 5 days a week.
    let span = (count as i64 * granularity as i64 * 3 / 2 + 4 * 86400).min(15 * 365 * 86400) * 1_000_000_000;
    let form = [
        ("dataset", dataset.to_string()),
        ("symbols", continuous(symbol)),
        ("stype_in", "continuous".into()),
        ("schema", schema.into()),
        ("start", (end_ns - span).to_string()),
        ("end", end_ns.to_string()),
        ("encoding", "json".into()),
    ];
    let mut bars = parse_bars(&get_range(base, key, &form).await?)?;
    let skip = bars.len().saturating_sub(count as usize);
    Ok(bars.split_off(skip))
}

/// Past trades from `since_ns` on (oldest first, up to 50,000), and where the next page starts.
pub async fn fetch_trades_after(base: &str, key: &str, dataset: &str, symbol: &str, since_ns: i64) -> Result<(Vec<Trade>, i64), String> {
    let avail = available_end(base, key, dataset).await?;
    if since_ns + 1 >= avail {
        return Ok((Vec::new(), since_ns));
    }
    let form = [
        ("dataset", dataset.to_string()),
        ("symbols", continuous(symbol)),
        ("stype_in", "continuous".into()),
        ("schema", "trades".into()),
        ("start", (since_ns + 1).to_string()),
        ("end", avail.to_string()),
        ("encoding", "json".into()),
        ("limit", "50000".into()),
    ];
    let trades = parse_trades(&get_range(base, key, &form).await?)?;
    let next = trades.last().map_or(since_ns, |t| t.ts_ns);
    Ok((trades, next))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_lines() {
        // sha256("abc|db-0123456789abcdefghijklmnopq") in hex, then the key's last 5 characters.
        let r = cram("abc", "db-0123456789abcdefghijklmnopq");
        assert!(r.ends_with("-mnopq"), "{r}");
        assert_eq!(r.len(), 64 + 6);
        use sha2::{Digest, Sha256};
        let want: String = Sha256::digest(b"abc|db-0123456789abcdefghijklmnopq").iter().map(|b| format!("{b:02x}")).collect();
        assert!(r.starts_with(&want));
        let a = auth_line("abc", "db-0123456789abcdefghijklmnopq", "GLBX.MDP3");
        assert!(a.starts_with(&format!("auth={r}|dataset=GLBX.MDP3|encoding=dbn|compression=none|ts_out=0|heartbeat_interval_s=20|client=FutureCharts/")));
        assert!(a.ends_with('\n'));
        assert_eq!(sub_line("mbo", &["NQ".into(), "ES".into()]), "schema=mbo|stype_in=continuous|symbols=NQ.v.0,ES.v.0|snapshot=1|is_last=1\n");
        assert_eq!(sub_line("mbp-10", &["NQ".into()]), "schema=mbp-10|stype_in=continuous|symbols=NQ.v.0|snapshot=0|is_last=1\n");
        assert_eq!(kv("success=1|session_id=5\n").get("session_id"), Some(&"5"));
        assert_eq!(form_body(&[("symbols", "NQ.v.0,ES.v.0".into()), ("start", "1".into())]), "symbols=NQ.v.0%2CES.v.0&start=1");
        let d = Databento::new(DataKeys::default());
        assert_eq!(d.check(), Err(NEED_KEY.into()));
        assert_eq!(Databento::new(DataKeys::with(&[("databento", "key", "k"), ("databento", "depth", "mbp-10")])).schema(), "mbp-10");
    }

    #[test]
    fn parses_historical_json_lines() {
        let bars = parse_bars("{\"hd\":{\"ts_event\":\"1764633600000000000\",\"rtype\":33,\"publisher_id\":1,\"instrument_id\":42},\"open\":\"21000250000000\",\"high\":\"21010000000000\",\"low\":\"20990500000000\",\"close\":\"21005750000000\",\"volume\":\"1234\"}\n").unwrap();
        assert_eq!((bars[0].t, bars[0].open, bars[0].close, bars[0].volume), (1_764_633_600, 21_000_250_000_000, 21_005_750_000_000, 1234.0));
        // Pretty timestamps and prices are read too.
        let t = parse_trades("{\"ts_recv\":\"2022-06-06T00:00:00.070314216Z\",\"hd\":{\"ts_event\":\"2022-06-06T00:00:00.070033767Z\",\"rtype\":0,\"publisher_id\":1,\"instrument_id\":3403},\"action\":\"T\",\"side\":\"A\",\"depth\":0,\"price\":\"4108.500000000\",\"size\":1,\"flags\":0,\"ts_in_delta\":18681,\"sequence\":157862}\n{\"hd\":{\"ts_event\":1654473600080000000},\"action\":\"T\",\"side\":\"B\",\"price\":4108750000000,\"size\":\"2\",\"sequence\":157863}").unwrap();
        assert_eq!(t.iter().map(|x| (x.px, x.qty, x.side)).collect::<Vec<_>>(), vec![(4_108_500_000_000, 1.0, Some(Side::Sell)), (4_108_750_000_000, 2.0, Some(Side::Buy))]);
    }

    #[test]
    fn builds_the_book_from_mbo() {
        let mut b = MboBook::default();
        let m = |action: u8, side: u8, id: u64, price: i64, size: u32| MboMsg { action: action as std::os::raw::c_char, side: side as std::os::raw::c_char, order_id: id, price, size, ..Default::default() };
        b.apply(&m(b'R', b'N', 0, UNDEF_PRICE, 0));
        b.apply(&m(b'A', b'B', 1, 100, 5));
        b.apply(&m(b'A', b'B', 2, 100, 3));
        b.apply(&m(b'A', b'A', 3, 101, 7));
        let (whole, mut lv) = b.take().unwrap();
        assert!(whole);
        lv.sort_by_key(|l| l.px);
        assert_eq!(lv.iter().map(|l| (l.px, l.qty)).collect::<Vec<_>>(), vec![(100, 8.0), (101, 7.0)]);
        // A partial cancel, a modify to a new price, a full cancel.
        b.apply(&m(b'C', b'B', 1, 100, 2));
        b.apply(&m(b'M', b'B', 2, 99, 3));
        b.apply(&m(b'C', b'A', 3, 101, 7));
        let (whole, mut lv) = b.take().unwrap();
        assert!(!whole);
        lv.sort_by_key(|l| l.px);
        assert_eq!(lv.iter().map(|l| (l.px, l.qty)).collect::<Vec<_>>(), vec![(99, 3.0), (100, 3.0), (101, 0.0)]);
        assert!(b.take().is_none());
    }
}
