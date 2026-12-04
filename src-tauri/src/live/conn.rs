//! A venue (exchange) is described by the `Venue` trait: where to connect,
//! how to subscribe and how to read its messages. `run` owns the socket for
//! any venue: it connects, subscribes, follows symbol changes, watches for
//! silence, and reconnects (fresh subscribe = fresh book snapshot) after an
//! error or when the parser reports a gap.

use super::recorder::Recorder;
use super::types::{Candle, MarketEvent, Trade};
use futures_util::{SinkExt, StreamExt};
use std::collections::BTreeSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

pub type BoxFut<T> = Pin<Box<dyn Future<Output = T> + Send>>;
/// A page of past trades (newest first) and the cursor for the next, older page.
pub type TradesPage = Result<(Vec<Trade>, Option<u64>), String>;

/// A tradable symbol a venue lists.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct ProductInfo {
    pub symbol: String,
    pub base: String,
    pub quote: String,
    /// Price step.
    pub tick: f64,
    pub price: f64,
    /// Traded in the last 24 hours, in the quote currency (ranks "popular").
    pub volume_24h: f64,
    /// "spot", "future" (dated) or "perp"; None means the venue's usual kind.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contract: Option<String>,
    /// A readable name ("nano Bitcoin Futures · Dec 2026").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Units of the underlying per contract (0.01 BTC); prices are per unit, so a tick is worth tick × size.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contract_size: Option<f64>,
    /// When a dated contract expires (Unix seconds).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expiry: Option<i64>,
    /// What the contract tracks: "crypto", "metals", "energy", "indices", "stocks"...
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset: Option<String>,
}

/// The feed must start over (resubscribe for a new snapshot): a sequence gap, a bad checksum…
#[derive(Debug, Clone, PartialEq)]
pub struct Resync(pub String);

/// Reads one connection's messages. A new parser is made for every connection.
pub trait Parser: Send {
    fn parse(&mut self, text: &str) -> Result<Vec<MarketEvent>, Resync>;
    /// A REST book snapshot the venue asked for (`Venue::rest_book`) arrived.
    fn book_snapshot(&mut self, _symbol: &str, _body: &str) -> Result<Vec<MarketEvent>, Resync> {
        Ok(vec![])
    }
}

pub trait Venue: Send + Sync + 'static {
    /// Short id ("coinbase"), used in commands, events and recording names.
    fn id(&self) -> &'static str;
    fn url(&self) -> String;
    /// Text frames that subscribe / unsubscribe these symbols.
    fn subscribe(&self, symbols: &[String]) -> Vec<String>;
    fn unsubscribe(&self, symbols: &[String]) -> Vec<String>;
    fn parser(&self) -> Box<dyn Parser>;
    /// Whether it can connect now: Err says what's missing ("Add your Alpaca API key…").
    /// Checked before every connection; nothing is tried until settings change.
    fn check(&self) -> Result<(), String> {
        Ok(())
    }
    /// Frames sent right after connecting, before subscribing (logging in). When there are
    /// any, the connection waits for `hello_reply` to accept before subscribing.
    fn hello(&self) -> Vec<String> {
        Vec::new()
    }
    /// Reads a message during the login: None = not the answer yet, Some(Ok) = logged in,
    /// Some(Err) = refused (the reason is shown; it retries slowly, or at once when settings change).
    fn hello_reply(&self, _text: &str) -> Option<Result<(), String>> {
        Some(Ok(()))
    }
    /// Venues that don't speak WebSocket run their own connection (Databento's TCP gateway).
    fn custom(&self) -> bool {
        false
    }
    fn run_custom(self: Arc<Self>, _ctl: mpsc::UnboundedReceiver<Ctl>, _out: mpsc::UnboundedSender<ConnEvent>) -> BoxFut<()> {
        Box::pin(async {})
    }
    /// Longest silence before the connection is treated as dead.
    fn idle_timeout(&self) -> Duration {
        Duration::from_secs(15)
    }
    /// Up to `count` candles of `granularity` seconds that start before `end` (unix s;
    /// None = up to now, the forming one included), oldest first. Empty when the venue
    /// has nothing older.
    fn history(&self, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> BoxFut<Result<Vec<Candle>, String>>;
    /// Candle sizes the venue serves (seconds).
    fn candle_sizes(&self) -> Vec<u32> {
        vec![60, 3600, 86400]
    }
    /// One page of past trades, newest first: the latest ones (`cursor` None) or
    /// the ones before `cursor`. Returns the page and the cursor for the next (older) page.
    fn trades_page(&self, _symbol: String, _cursor: Option<u64>) -> BoxFut<TradesPage> {
        Box::pin(async { Err("this source has no past trades".to_string()) })
    }
    /// True when past trades page forward in time (`trades_after`) instead of backward (`trades_page`).
    fn pages_forward(&self) -> bool {
        false
    }
    /// Past trades from `since_ns` on, oldest first, and the `since` for the next page.
    fn trades_after(&self, _symbol: String, _since_ns: i64) -> BoxFut<Result<(Vec<Trade>, i64), String>> {
        Box::pin(async { Err("this source has no past trades".to_string()) })
    }
    /// Every symbol the venue lists, most traded first.
    fn products(&self) -> BoxFut<Result<Vec<ProductInfo>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    /// Venues whose stream carries only book changes: fetches the starting book over REST
    /// (raw body for `Parser::book_snapshot`). Called after subscribing, for each symbol.
    fn rest_book(&self, _symbol: String) -> Option<BoxFut<Result<String, String>>> {
        None
    }
    /// A frame to send every so often so the server keeps a quiet connection open.
    fn keepalive(&self) -> Option<(Duration, String)> {
        None
    }
    /// False when the venue has no way to fetch past trades (footprint history
    /// then comes only from the disk cache of trades seen live).
    fn has_past_trades(&self) -> bool {
        true
    }
    /// Time from the start of one trade-page request to the start of the next (keeps under the
    /// venue's rate limit; the request's own round trip counts toward it).
    fn page_pause(&self) -> Duration {
        Duration::from_millis(125)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnState {
    Connecting,
    Live,
    Reconnecting,
    Idle,
}

#[derive(Debug)]
pub enum ConnEvent {
    Market(MarketEvent),
    /// Connection state and why it changed (shown in the UI).
    State(ConnState, String),
}

pub enum Ctl {
    SetSymbols(BTreeSet<String>),
    /// Settings (keys) changed: connect again now.
    Reconnect,
    Stop,
}

/// How long a refused login waits before trying again (a changed key retries at once).
const REFUSED_WAIT: Duration = Duration::from_secs(60);

/// "retrying in 4 s": the UI counts it down in its connection-lost banner.
pub(crate) fn retry_note(d: Duration) -> String {
    let s = d.as_secs_f64();
    if s < 1.0 { "retrying in under a second".to_string() } else { format!("retrying in {} s", s.round() as u64) }
}

/// Runs a venue's connection until `Stop` (or the control channel closes).
pub async fn run(venue: Arc<dyn Venue>, mut ctl: mpsc::UnboundedReceiver<Ctl>, out: mpsc::UnboundedSender<ConnEvent>, recorder: Arc<Recorder>) {
    if venue.custom() {
        return venue.clone().run_custom(ctl, out).await;
    }
    let mut symbols: BTreeSet<String> = BTreeSet::new();
    let mut backoff = Duration::from_millis(500);
    let state = |s: ConnState, why: &str| {
        let _ = out.send(ConnEvent::State(s, why.to_string()));
    };
    loop {
        // Nothing to watch: wait for symbols.
        while symbols.is_empty() {
            state(ConnState::Idle, "");
            match ctl.recv().await {
                Some(Ctl::SetSymbols(s)) => symbols = s,
                Some(Ctl::Reconnect) => {}
                Some(Ctl::Stop) | None => return,
            }
        }
        if let Err(why) = venue.check() {
            // Missing settings: wait for them (or for the symbols to go away).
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
        state(ConnState::Connecting, "");
        let conn = tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::connect_async(venue.url())).await;
        let mut ws = match conn {
            Ok(Ok((ws, _))) => ws,
            Ok(Err(e)) => {
                state(ConnState::Reconnecting, &format!("can't connect: {e}; {}", retry_note(backoff)));
                if wait_or_ctl(&mut ctl, &mut symbols, backoff).await {
                    return;
                }
                backoff = (backoff * 2).min(Duration::from_secs(30));
                continue;
            }
            Err(_) => {
                state(ConnState::Reconnecting, &format!("connect timed out; {}", retry_note(backoff)));
                if wait_or_ctl(&mut ctl, &mut symbols, backoff).await {
                    return;
                }
                backoff = (backoff * 2).min(Duration::from_secs(30));
                continue;
            }
        };
        // Log in first, where the venue needs it.
        let hello = venue.hello();
        if !hello.is_empty() {
            match login(&mut ws, &*venue, hello).await {
                Ok(()) => {}
                Err((why, refused)) => {
                    let _ = ws.close(None).await;
                    let pause = if refused { REFUSED_WAIT } else { backoff };
                    state(ConnState::Reconnecting, &format!("{why}; {}", retry_note(pause)));
                    if wait_or_ctl(&mut ctl, &mut symbols, pause).await {
                        return;
                    }
                    if !refused {
                        backoff = (backoff * 2).min(Duration::from_secs(30));
                    }
                    continue;
                }
            }
        }
        let list: Vec<String> = symbols.iter().cloned().collect();
        let mut ok = true;
        for frame in venue.subscribe(&list) {
            if ws.send(Message::text(frame)).await.is_err() {
                ok = false;
                break;
            }
        }
        if !ok {
            state(ConnState::Reconnecting, "subscribe failed");
            continue;
        }
        let mut parser = venue.parser();
        // REST book snapshots (venues that need one), fetched once the stream is buffering.
        let (snap_tx, mut snap_rx) = mpsc::unbounded_channel::<(String, Result<String, String>)>();
        let fetch_books = |syms: &[String]| {
            for s in syms {
                if let Some(fut) = venue.rest_book(s.clone()) {
                    let (tx, sym) = (snap_tx.clone(), s.clone());
                    tokio::spawn(async move {
                        // Let the subscription start first, so no change falls between the two.
                        tokio::time::sleep(Duration::from_millis(400)).await;
                        let _ = tx.send((sym, fut.await));
                    });
                }
            }
        };
        fetch_books(&list);
        let mut live = false;
        let why: String;
        let idle = venue.idle_timeout();
        // A deadline (not a per-read timeout) so keepalive sends don't hide a dead connection.
        let mut deadline = tokio::time::Instant::now() + idle;
        let keepalive = venue.keepalive();
        let mut ping = tokio::time::interval(keepalive.as_ref().map_or(Duration::from_secs(3600), |k| k.0));
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ping.tick().await; // the first tick is immediate
        loop {
            tokio::select! {
                _ = tokio::time::sleep_until(deadline) => { why = format!("no data for {}s", idle.as_secs()); break; }
                _ = ping.tick(), if keepalive.is_some() => {
                    let frame = keepalive.as_ref().map(|k| k.1.clone()).unwrap_or_default();
                    if ws.send(Message::text(frame)).await.is_err() { why = "keepalive failed".into(); break; }
                }
                msg = ws.next() => {
                    let msg = match msg {
                        None => { why = "closed by the server".into(); break; }
                        Some(Err(e)) => { why = format!("connection error: {e}"); break; }
                        Some(Ok(m)) => m,
                    };
                    deadline = tokio::time::Instant::now() + idle;
                    let text = match &msg {
                        Message::Text(t) => t.as_str(),
                        Message::Close(_) => { why = "closed by the server".into(); break; }
                        _ => continue, // pings are answered by tungstenite
                    };
                    recorder.write(venue.id(), text);
                    match parser.parse(text) {
                        Ok(events) => {
                            if !live && !events.is_empty() {
                                live = true;
                                backoff = Duration::from_millis(500);
                                state(ConnState::Live, "");
                            }
                            for e in events {
                                let _ = out.send(ConnEvent::Market(e));
                            }
                        }
                        Err(Resync(r)) => { why = format!("resync: {r}"); break; }
                    }
                }
                Some((sym, res)) = snap_rx.recv() => {
                    let body = match res {
                        Ok(b) => b,
                        Err(e) => { why = format!("{sym} book snapshot failed: {e}"); break; }
                    };
                    match parser.book_snapshot(&sym, &body) {
                        Ok(events) => {
                            for e in events {
                                let _ = out.send(ConnEvent::Market(e));
                            }
                        }
                        Err(Resync(r)) => { why = format!("resync: {r}"); break; }
                    }
                }
                c = ctl.recv() => match c {
                    Some(Ctl::SetSymbols(next)) => {
                        let add: Vec<String> = next.difference(&symbols).cloned().collect();
                        let drop: Vec<String> = symbols.difference(&next).cloned().collect();
                        symbols = next;
                        if symbols.is_empty() {
                            let _ = ws.close(None).await;
                            why = String::new();
                            break;
                        }
                        let mut frames = Vec::new();
                        if !drop.is_empty() { frames.extend(venue.unsubscribe(&drop)); }
                        if !add.is_empty() { frames.extend(venue.subscribe(&add)); }
                        let mut failed = false;
                        for f in frames {
                            if ws.send(Message::text(f)).await.is_err() { failed = true; break; }
                        }
                        if failed { why = "subscribe failed".into(); break; }
                        fetch_books(&add);
                    }
                    Some(Ctl::Reconnect) => {
                        let _ = ws.close(None).await;
                        why = "resync: settings changed".into();
                        break;
                    }
                    Some(Ctl::Stop) | None => {
                        let _ = ws.close(None).await;
                        return;
                    }
                }
            }
        }
        if symbols.is_empty() {
            continue;
        }
        // A resync reconnects right away; errors back off.
        let pause = if why.starts_with("resync") { Duration::from_millis(100) } else { backoff };
        state(ConnState::Reconnecting, &format!("{why}; {}", retry_note(pause)));
        if wait_or_ctl(&mut ctl, &mut symbols, pause).await {
            return;
        }
        if !why.starts_with("resync") {
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
    }
}

/// Sleeps, still following symbol changes. Returns true on Stop.
pub(crate) async fn wait_or_ctl(ctl: &mut mpsc::UnboundedReceiver<Ctl>, symbols: &mut BTreeSet<String>, d: Duration) -> bool {
    let sleep = tokio::time::sleep(d);
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            _ = &mut sleep => return false,
            c = ctl.recv() => match c {
                Some(Ctl::SetSymbols(s)) => *symbols = s,
                Some(Ctl::Reconnect) => return false,
                Some(Ctl::Stop) | None => return true,
            }
        }
    }
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Sends the venue's login frames and waits (up to 10 s) for its answer.
/// Err: (why, refused) — refused means the venue said no (a bad key), not a network problem.
async fn login(ws: &mut Ws, venue: &dyn Venue, hello: Vec<String>) -> Result<(), (String, bool)> {
    for f in hello {
        ws.send(Message::text(f)).await.map_err(|e| (format!("login failed: {e}"), false))?;
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let msg = match tokio::time::timeout_at(deadline, ws.next()).await {
            Err(_) => return Err(("no answer to the login".into(), false)),
            Ok(None) => return Err(("closed by the server while logging in".into(), false)),
            Ok(Some(Err(e))) => return Err((format!("connection error: {e}"), false)),
            Ok(Some(Ok(m))) => m,
        };
        let text = match &msg {
            Message::Text(t) => t.as_str(),
            Message::Close(f) => {
                let why = f.as_ref().map(|f| f.reason.to_string()).filter(|r| !r.is_empty()).unwrap_or_else(|| "closed by the server while logging in".into());
                return Err((why, true));
            }
            _ => continue,
        };
        match venue.hello_reply(text) {
            None => continue,
            Some(Ok(())) => return Ok(()),
            Some(Err(why)) => return Err((why, true)),
        }
    }
}
