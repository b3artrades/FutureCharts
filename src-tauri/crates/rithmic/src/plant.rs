//! One plant connection (ticker, history…). A task owns the WebSocket: it logs in, sends
//! heartbeats, matches answers to requests, passes everything else on as events, and when the
//! connection drops logs in again and resends the subscriptions it was asked to keep.
//!
//! Answers: every frame but the last carries `rq_handler_rp_code`; the last carries `rp_code`
//! ("0" or an error). Answers echo the request's `user_msg`, which is how they're matched; an
//! answer without it goes to the oldest request waiting for that template.

use crate::config::{Config, TEMPLATE_VERSION};
use crate::error::Error;
use crate::proto::{rti, Envelope, Request, RpCode, Template};
use crate::wire;
use futures_util::{SinkExt, StreamExt};
use prost::Message as _;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message as WsMessage;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Rithmic's services, each a separate login (`infra_type`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[allow(dead_code)] // only the market data plants are used so far
pub enum Infra {
    Ticker = 1,
    Order = 2,
    History = 3,
    Pnl = 4,
    Repository = 5,
}

/// What a login told us.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Session {
    pub fcm_id: String,
    pub ib_id: String,
    pub country_code: String,
    pub state_code: String,
    pub unique_user_id: String,
    /// How often the server wants a heartbeat when nothing else is sent.
    pub heartbeat: Duration,
    /// This login followed a dropped connection (the plant's subscriptions were sent again).
    pub reconnected: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    LoggedIn(Session),
    /// The connection dropped (or a reconnect attempt failed): trying again after `retry_in`.
    Disconnected { why: String, retry_in: Duration },
    /// Rithmic logged this plant out: the same user logged in to it elsewhere (R|Trader Pro,
    /// another app, another copy of this one). `retrying` is false when it happened twice
    /// within `Config::forced_logout_window`: the plant then waits for `reconnect()`.
    ForcedLogout { retrying: bool },
    /// A login was refused: no more tries until `reconnect()`.
    LoginRefused { code: String, text: String },
    /// `Reconnect::max_attempts` failed in a row: waiting for `reconnect()`.
    GaveUp(String),
    Closed,
}

/// What a plant passes on: its status, and the messages it pushes (not answers to requests).
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    Status(Status),
    LastTrade(rti::LastTrade),
    BestBidOffer(rti::BestBidOffer),
    OrderBook(rti::OrderBook),
    DepthByOrder(rti::DepthByOrder),
    FrontMonth(rti::FrontMonthContractUpdate),
    TimeBar(rti::TimeBar),
    TickBar(rti::TickBar),
    /// A request refused outside an answer (sent before logging in, malformed…).
    Reject(rti::Reject),
    /// A pushed template this crate doesn't decode.
    Other { template_id: i32, message: Vec<u8> },
}

/// A plant's events, in the order they arrived.
pub type Events = mpsc::UnboundedReceiver<Event>;

/// Keeps logins of one client's plants apart.
pub(crate) struct Gate {
    last: tokio::sync::Mutex<Option<Instant>>,
    gap: Duration,
}

impl Gate {
    pub(crate) fn new(gap: Duration) -> Self {
        Gate { last: tokio::sync::Mutex::new(None), gap }
    }

    async fn wait(&self) {
        let mut last = self.last.lock().await;
        if let Some(t) = *last {
            tokio::time::sleep_until(t + self.gap).await;
        }
        *last = Some(Instant::now());
    }
}

/// One frame of an answer; `end` is set on the last.
struct Frame {
    message: Vec<u8>,
    end: Option<RpCode>,
}

enum Cmd {
    Send(Vec<u8>),
    Request { key: String, answer: i32, message: Vec<u8>, frames: mpsc::UnboundedSender<Result<Frame, Error>> },
    Cancel(String),
    /// Send this after every login (Some), or stop (None).
    Keep { key: String, message: Option<Vec<u8>> },
    Reconnect,
    Close(oneshot::Sender<()>),
}

/// A handle on a plant's task. Cheap to clone; the task closes when the last handle goes.
#[derive(Clone)]
pub(crate) struct Plant {
    cmds: mpsc::UnboundedSender<Cmd>,
    session: watch::Receiver<Option<Session>>,
    keys: Arc<AtomicU64>,
    timeout: Duration,
}

impl Plant {
    /// Logs in and starts the plant's task. Fails (and starts nothing) when the first login does.
    pub(crate) async fn start(cfg: Arc<Config>, gate: Arc<Gate>, infra: Infra) -> Result<(Plant, Events), Error> {
        let (ws, session) = open(&cfg, &gate, infra).await?;
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let (sess_tx, sess_rx) = watch::channel(Some(session.clone()));
        let _ = ev_tx.send(Event::Status(Status::LoggedIn(session.clone())));
        let timeout = cfg.request_timeout;
        let task = Task { cfg, gate, infra, cmds: cmd_rx, events: ev_tx, session: sess_tx, kept: BTreeMap::new(), pending: Pending::default(), forced_at: None };
        tokio::spawn(task.run(ws, session));
        Ok((Plant { cmds: cmd_tx, session: sess_rx, keys: Arc::new(AtomicU64::new(1)), timeout }, ev_rx))
    }

    /// The current login (None while disconnected).
    pub(crate) fn session(&self) -> Option<Session> {
        self.session.borrow().clone()
    }

    /// Sends a message, expecting no answer.
    pub(crate) fn send<T: Template>(&self, m: &T) -> Result<(), Error> {
        self.cmds.send(Cmd::Send(m.encode_to_vec())).map_err(|_| Error::NotConnected)
    }

    /// Sends `message` again after every login until `forget(key)`. Doesn't send it now.
    pub(crate) fn keep<T: Template>(&self, key: &str, message: &T) {
        let _ = self.cmds.send(Cmd::Keep { key: key.to_string(), message: Some(message.encode_to_vec()) });
    }

    pub(crate) fn forget(&self, key: &str) {
        let _ = self.cmds.send(Cmd::Keep { key: key.to_string(), message: None });
    }

    /// Sends a request and gathers every frame of its answer (the last one included, even
    /// when it carries no data). "No data" (code 7) is an answer, not an error.
    pub(crate) async fn request<R: Request>(&self, mut m: R) -> Result<Vec<R::Answer>, Error> {
        let key = format!("fc{}", self.keys.fetch_add(1, Ordering::Relaxed));
        m.tag(key.clone());
        let (tx, mut rx) = mpsc::unbounded_channel();
        self.cmds.send(Cmd::Request { key: key.clone(), answer: R::Answer::ID, message: m.encode_to_vec(), frames: tx }).map_err(|_| Error::NotConnected)?;
        let mut out = Vec::new();
        loop {
            let frame = match tokio::time::timeout(self.timeout, rx.recv()).await {
                Err(_) => {
                    let _ = self.cmds.send(Cmd::Cancel(key));
                    return Err(Error::Timeout(format!("template {} after {}s", R::ID, self.timeout.as_secs())));
                }
                Ok(None) => return Err(Error::NotConnected),
                Ok(Some(f)) => f?,
            };
            if let Some(code) = &frame.end {
                if !code.is_ok() && !code.is_no_data() {
                    return Err(Error::Rithmic { code: code.code.clone(), text: code.text.clone() });
                }
            }
            out.push(R::Answer::decode(&frame.message[..]).map_err(|e| Error::Decode(e.to_string()))?);
            if frame.end.is_some() {
                return Ok(out);
            }
        }
    }

    /// Drops the connection and logs in again now (also after a refused login or a forced logout).
    pub(crate) fn reconnect(&self) {
        let _ = self.cmds.send(Cmd::Reconnect);
    }

    /// Logs out and closes.
    pub(crate) async fn close(&self) {
        let (tx, rx) = oneshot::channel();
        if self.cmds.send(Cmd::Close(tx)).is_ok() {
            let _ = tokio::time::timeout(Duration::from_secs(5), rx).await;
        }
    }
}

/// Connects and logs in.
async fn open(cfg: &Config, gate: &Gate, infra: Infra) -> Result<(Ws, Session), Error> {
    gate.wait().await;
    let mut ws = connect(&cfg.url).await?;
    let c = &cfg.credentials;
    let mut rq = rti::RequestLogin::new();
    rq.template_version = Some(TEMPLATE_VERSION.into());
    rq.user_msg = vec!["login".into()];
    rq.user = Some(c.user.clone());
    rq.password = Some(c.password.clone());
    rq.app_name = Some(c.app_name.clone());
    rq.app_version = Some(c.app_version.clone());
    rq.system_name = Some(c.system_name.clone());
    rq.infra_type = Some(infra as i32);
    if infra == Infra::Ticker {
        rq.aggregated_quotes = cfg.aggregated_quotes;
    }
    ws.send(WsMessage::binary(wire::frame(&rq.encode_to_vec(), cfg.framing))).await.map_err(|e| Error::Closed(e.to_string()))?;
    let deadline = Instant::now() + Duration::from_secs(15);
    let rp = loop {
        let msg = match tokio::time::timeout_at(deadline, ws.next()).await {
            Err(_) => return Err(Error::Timeout("no answer to the login".into())),
            Ok(None) => return Err(Error::Closed("closed while logging in".into())),
            Ok(Some(Err(e))) => return Err(Error::Closed(e.to_string())),
            Ok(Some(Ok(m))) => m,
        };
        match msg {
            WsMessage::Binary(b) => {
                let m = wire::payload(&b);
                if wire::template_id(m) == Some(rti::ResponseLogin::ID) {
                    break rti::ResponseLogin::decode(m).map_err(|e| Error::Decode(e.to_string()))?;
                }
            }
            // A close with a reason is the server saying no.
            WsMessage::Close(Some(f)) if !f.reason.is_empty() => return Err(Error::LoginRefused { code: u16::from(f.code).to_string(), text: f.reason.to_string() }),
            WsMessage::Close(_) => return Err(Error::Closed("closed while logging in".into())),
            _ => {}
        }
    };
    let code = RpCode::from(&rp.rp_code[..]);
    if !code.is_ok() {
        let _ = ws.close(None).await;
        return Err(Error::LoginRefused { code: code.code, text: code.text });
    }
    let hb = rp.heartbeat_interval.filter(|s| s.is_finite() && *s > 0.0).unwrap_or(60.0).clamp(2.0, 600.0);
    let session = Session {
        fcm_id: rp.fcm_id().into(),
        ib_id: rp.ib_id().into(),
        country_code: rp.country_code().into(),
        state_code: rp.state_code().into(),
        unique_user_id: rp.unique_user_id().into(),
        heartbeat: Duration::from_secs_f64(hb),
        reconnected: false,
    };
    Ok((ws, session))
}

pub(crate) async fn connect(url: &str) -> Result<Ws, Error> {
    // Nagle off: small messages go out at once.
    match tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::connect_async_with_config(url, None, true)).await {
        Err(_) => Err(Error::Connect(format!("{url}: timed out"))),
        Ok(Err(e)) => Err(Error::Connect(format!("{url}: {e}"))),
        Ok(Ok((ws, _))) => Ok(ws),
    }
}

/// Requests waiting for answers.
#[derive(Default)]
struct Pending {
    waiting: HashMap<String, (i32, mpsc::UnboundedSender<Result<Frame, Error>>)>,
    order: VecDeque<String>,
}

impl Pending {
    fn add(&mut self, key: String, answer: i32, frames: mpsc::UnboundedSender<Result<Frame, Error>>) {
        self.order.push_back(key.clone());
        self.waiting.insert(key, (answer, frames));
    }

    fn remove(&mut self, key: &str) {
        self.waiting.remove(key);
        self.order.retain(|k| k != key);
    }

    fn wants(&self, template: i32) -> bool {
        template == rti::Reject::ID || self.waiting.values().any(|(a, _)| *a == template)
    }

    /// Hands a frame to the request it answers. False when it answers none.
    fn deliver(&mut self, template: i32, env: &Envelope, message: &[u8]) -> bool {
        let reject = template == rti::Reject::ID;
        let echoed = env.user_msg.first().filter(|k| self.waiting.get(*k).is_some_and(|(a, _)| reject || *a == template));
        let key = match echoed {
            Some(k) => k.clone(),
            None if reject => return false,
            None => match self.order.iter().find(|k| self.waiting.get(*k).is_some_and(|(a, _)| *a == template)) {
                Some(k) => k.clone(),
                None => return false,
            },
        };
        // A reject ends the request with its code.
        let end = if reject { Some(RpCode::from(&env.rp_code[..])).map(|c| if c.code.is_empty() || c.is_ok() { RpCode { code: "75".into(), text: "rejected".into() } } else { c }) } else { env.end() };
        if let Some((_, tx)) = self.waiting.get(&key) {
            let _ = tx.send(Ok(Frame { message: message.to_vec(), end: end.clone() }));
        }
        if end.is_some() {
            self.remove(&key);
        }
        true
    }

    fn fail_all(&mut self, e: &Error) {
        for (_, (_, tx)) in self.waiting.drain() {
            let _ = tx.send(Err(e.clone()));
        }
        self.order.clear();
    }
}

/// How a connection ended.
enum End {
    Dropped(String),
    Forced,
    Reconnect,
    Close(Option<oneshot::Sender<()>>),
}

/// What to do after a wait.
enum Wake {
    Go,
    Close(Option<oneshot::Sender<()>>),
}

struct Task {
    cfg: Arc<Config>,
    gate: Arc<Gate>,
    infra: Infra,
    cmds: mpsc::UnboundedReceiver<Cmd>,
    events: mpsc::UnboundedSender<Event>,
    session: watch::Sender<Option<Session>>,
    /// Subscriptions, sent again after each login.
    kept: BTreeMap<String, Vec<u8>>,
    pending: Pending,
    forced_at: Option<Instant>,
}

impl Task {
    fn status(&self, s: Status) {
        let _ = self.events.send(Event::Status(s));
    }

    async fn run(mut self, ws: Ws, session: Session) {
        let mut conn = Some((ws, session));
        let mut attempt = 0u32;
        loop {
            let Some((ws, session)) = conn.take() else { return };
            let started = Instant::now();
            let end = self.serve(ws, &session).await;
            self.session.send_replace(None);
            self.pending.fail_all(&Error::Closed("connection lost".into()));
            if started.elapsed() > Duration::from_secs(60) {
                attempt = 0;
            }
            let mut wait = match end {
                End::Close(done) => return self.finish(done),
                End::Reconnect => Some(Duration::ZERO),
                End::Forced => {
                    let again = self.forced_at.is_some_and(|t| t.elapsed() < self.cfg.forced_logout_window);
                    self.forced_at = Some(Instant::now());
                    self.status(Status::ForcedLogout { retrying: !again });
                    // Logged in elsewhere twice: that app wants the login. Wait to be asked.
                    if again { None } else { Some(self.cfg.forced_logout_retry) }
                }
                End::Dropped(why) => {
                    attempt += 1;
                    let d = self.cfg.reconnect.delay(attempt);
                    self.status(Status::Disconnected { why, retry_in: d });
                    Some(d)
                }
            };
            // Wait, then try to log in again until it works (or we're told to stop).
            loop {
                let woke = match wait {
                    Some(d) => self.pause(Some(d)).await,
                    None => self.pause(None).await,
                };
                if let Wake::Close(done) = woke {
                    return self.finish(done);
                }
                match open(&self.cfg, &self.gate, self.infra).await {
                    Ok((ws, mut s)) => {
                        s.reconnected = true;
                        self.session.send_replace(Some(s.clone()));
                        self.status(Status::LoggedIn(s.clone()));
                        conn = Some((ws, s));
                        break;
                    }
                    Err(Error::LoginRefused { code, text }) => {
                        self.status(Status::LoginRefused { code, text });
                        wait = None;
                    }
                    Err(e) => {
                        attempt += 1;
                        if self.cfg.reconnect.max_attempts.is_some_and(|m| attempt > m) {
                            self.status(Status::GaveUp(e.to_string()));
                            attempt = 0;
                            wait = None;
                        } else {
                            let d = self.cfg.reconnect.delay(attempt);
                            self.status(Status::Disconnected { why: e.to_string(), retry_in: d });
                            wait = Some(d);
                        }
                    }
                }
            }
        }
    }

    fn finish(&mut self, done: Option<oneshot::Sender<()>>) {
        self.session.send_replace(None);
        self.pending.fail_all(&Error::NotConnected);
        self.status(Status::Closed);
        if let Some(d) = done {
            let _ = d.send(());
        }
    }

    /// Waits (`None`: until `reconnect()`), still taking commands. Requests fail meanwhile.
    async fn pause(&mut self, d: Option<Duration>) -> Wake {
        let until = d.map(|d| Instant::now() + d);
        loop {
            let cmd = match until {
                Some(t) => tokio::select! {
                    _ = tokio::time::sleep_until(t) => return Wake::Go,
                    c = self.cmds.recv() => c,
                },
                None => self.cmds.recv().await,
            };
            match cmd {
                None => return Wake::Close(None),
                Some(Cmd::Close(done)) => return Wake::Close(Some(done)),
                Some(Cmd::Reconnect) => return Wake::Go,
                Some(Cmd::Request { frames, .. }) => {
                    let _ = frames.send(Err(Error::NotConnected));
                }
                Some(Cmd::Keep { key, message }) => self.keep(key, message),
                Some(Cmd::Send(_)) | Some(Cmd::Cancel(_)) => {}
            }
        }
    }

    fn keep(&mut self, key: String, message: Option<Vec<u8>>) {
        match message {
            Some(m) => {
                self.kept.insert(key, m);
            }
            None => {
                self.kept.remove(&key);
            }
        }
    }

    async fn send(&self, ws: &mut Ws, message: &[u8]) -> Result<(), String> {
        ws.send(WsMessage::binary(wire::frame(message, self.cfg.framing))).await.map_err(|e| format!("send failed: {e}"))
    }

    /// Reads one connection until it ends.
    async fn serve(&mut self, mut ws: Ws, session: &Session) -> End {
        let heartbeat = rti::RequestHeartbeat::new().encode_to_vec();
        // A little early, never late: a late heartbeat gets the connection dropped.
        let every = session.heartbeat.saturating_sub(Duration::from_secs(1)).max(Duration::from_secs(1));
        let idle = session.heartbeat * 2 + Duration::from_secs(15);
        let mut beat = tokio::time::interval_at(Instant::now() + every, every);
        let mut ping = tokio::time::interval_at(Instant::now() + Duration::from_secs(30), Duration::from_secs(30));
        let mut deadline = Instant::now() + idle;
        // After a login: a heartbeat, then the subscriptions again.
        let mut first: Vec<Vec<u8>> = vec![heartbeat.clone()];
        first.extend(self.kept.values().cloned());
        for m in first {
            if let Err(e) = self.send(&mut ws, &m).await {
                return End::Dropped(e);
            }
        }
        loop {
            tokio::select! {
                _ = tokio::time::sleep_until(deadline) => {
                    let _ = ws.close(None).await;
                    return End::Dropped(format!("no data for {}s", idle.as_secs()));
                }
                _ = beat.tick() => {
                    if let Err(e) = self.send(&mut ws, &heartbeat).await { return End::Dropped(e); }
                }
                _ = ping.tick() => {
                    if let Err(e) = ws.send(WsMessage::Ping(Vec::new().into())).await { return End::Dropped(format!("ping failed: {e}")); }
                }
                m = ws.next() => match m {
                    None => return End::Dropped("closed by Rithmic".into()),
                    Some(Err(e)) => return End::Dropped(format!("connection error: {e}")),
                    Some(Ok(WsMessage::Binary(b))) => {
                        deadline = Instant::now() + idle;
                        if let Some(end) = self.frame(&b) {
                            let _ = ws.close(None).await;
                            return end;
                        }
                    }
                    Some(Ok(WsMessage::Close(f))) => {
                        let why = f.map(|f| f.reason.to_string()).filter(|r| !r.is_empty()).unwrap_or_else(|| "closed by Rithmic".into());
                        return End::Dropped(why);
                    }
                    Some(Ok(_)) => deadline = Instant::now() + idle,
                },
                c = self.cmds.recv() => match c {
                    None | Some(Cmd::Close(_)) => {
                        let done = match c { Some(Cmd::Close(d)) => Some(d), _ => None };
                        let _ = self.send(&mut ws, &rti::RequestLogout::new().encode_to_vec()).await;
                        let _ = ws.close(None).await;
                        return End::Close(done);
                    }
                    Some(Cmd::Reconnect) => {
                        let _ = ws.close(None).await;
                        return End::Reconnect;
                    }
                    Some(Cmd::Send(m)) => {
                        if let Err(e) = self.send(&mut ws, &m).await { return End::Dropped(e); }
                    }
                    Some(Cmd::Request { key, answer, message, frames }) => {
                        self.pending.add(key, answer, frames);
                        if let Err(e) = self.send(&mut ws, &message).await { return End::Dropped(e); }
                    }
                    Some(Cmd::Cancel(key)) => self.pending.remove(&key),
                    Some(Cmd::Keep { key, message }) => self.keep(key, message),
                },
            }
        }
    }

    /// Handles a received frame. Some when the connection must end.
    fn frame(&mut self, frame: &[u8]) -> Option<End> {
        let msg = wire::payload(frame);
        let id = wire::template_id(msg)?;
        match id {
            19 | 13 => return None, // heartbeat and logout answers
            77 => return Some(End::Forced),
            _ => {}
        }
        if self.pending.wants(id) {
            if let Ok(env) = Envelope::decode(msg) {
                if self.pending.deliver(id, &env, msg) {
                    return None;
                }
            }
        }
        if let Some(e) = event(id, msg) {
            let _ = self.events.send(e);
        }
        None
    }
}

/// A pushed message as an event. None for answers nobody is waiting for (late or resent ones).
fn event(id: i32, msg: &[u8]) -> Option<Event> {
    fn d<T: Template>(m: &[u8]) -> Option<T> {
        T::decode(m).ok()
    }
    Some(match id {
        150 => Event::LastTrade(d(msg)?),
        151 => Event::BestBidOffer(d(msg)?),
        156 => Event::OrderBook(d(msg)?),
        159 => Event::FrontMonth(d(msg)?),
        160 => Event::DepthByOrder(d(msg)?),
        250 => Event::TimeBar(d(msg)?),
        251 => Event::TickBar(d(msg)?),
        75 => Event::Reject(d(msg)?),
        _ => {
            let env = Envelope::decode(msg).ok()?;
            if !env.rp_code.is_empty() || !env.rq_handler_rp_code.is_empty() {
                return None;
            }
            Event::Other { template_id: id, message: msg.to_vec() }
        }
    })
}
