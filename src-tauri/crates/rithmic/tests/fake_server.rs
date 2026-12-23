//! The client against a fake Rithmic server on localhost (plain ws://).
#![cfg(rithmic_proto)]

use futures_util::{SinkExt, StreamExt};
use prost::Message as _;
use rithmic::proto::{Envelope, Template};
use rithmic::{rti, Client, Config, Credentials, Error, Event, Framing, Status};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::WebSocketStream;

const WAIT: Duration = Duration::from_secs(5);

struct Fake {
    url: String,
    conns: mpsc::UnboundedReceiver<Conn>,
}

impl Fake {
    async fn start(framing: Framing) -> Fake {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (tx, conns) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                let Ok(ws) = tokio_tungstenite::accept_async(tcp).await else { continue };
                if tx.send(Conn { ws, framing }).is_err() {
                    return;
                }
            }
        });
        Fake { url, conns }
    }

    fn config(&self) -> Config {
        let creds = Credentials { user: "u".into(), password: "p".into(), system_name: "Rithmic Test".into(), app_name: "test".into(), app_version: "0".into() };
        let mut cfg = Config::new(&self.url, creds);
        cfg.login_gap = Duration::ZERO;
        cfg.reconnect.first = Duration::from_millis(20);
        cfg.reconnect.max = Duration::from_millis(50);
        cfg.forced_logout_retry = Duration::from_millis(20);
        cfg.request_timeout = Duration::from_secs(3);
        cfg
    }

    async fn next(&mut self) -> Conn {
        timeout(WAIT, self.conns.recv()).await.expect("no connection").unwrap()
    }

    async fn none_within(&mut self, d: Duration) {
        assert!(timeout(d, self.conns.recv()).await.is_err(), "unexpected connection");
    }
}

struct Conn {
    ws: WebSocketStream<TcpStream>,
    framing: Framing,
}

impl Conn {
    /// The next message the client sends, but heartbeats.
    async fn recv(&mut self) -> (i32, Vec<u8>) {
        loop {
            let m = timeout(WAIT, self.ws.next()).await.expect("client sent nothing").expect("closed").unwrap();
            let WsMessage::Binary(b) = m else { continue };
            let body = match self.framing {
                Framing::Raw => b.to_vec(),
                Framing::LengthPrefixed => {
                    assert_eq!(u32::from_be_bytes(b[..4].try_into().unwrap()) as usize, b.len() - 4, "no length prefix");
                    b[4..].to_vec()
                }
            };
            let id = Envelope::decode(&body[..]).unwrap().template_id;
            if id != rti::RequestHeartbeat::ID {
                return (id, body);
            }
        }
    }

    async fn expect<T: Template>(&mut self) -> T {
        let (id, body) = self.recv().await;
        assert_eq!(id, T::ID, "expected template {}, got {id}", T::ID);
        T::decode(&body[..]).unwrap()
    }

    async fn send<T: Template>(&mut self, m: &T) {
        self.ws.send(WsMessage::binary(rithmic::wire::frame(&m.encode_to_vec(), self.framing))).await.unwrap();
    }

    async fn login_with(&mut self, rp_code: &[&str]) -> rti::RequestLogin {
        let rq: rti::RequestLogin = self.expect().await;
        let mut rp = rti::ResponseLogin::new();
        rp.user_msg = rq.user_msg.clone();
        rp.rp_code = rp_code.iter().map(|s| s.to_string()).collect();
        rp.heartbeat_interval = Some(60.0);
        rp.unique_user_id = Some("uid".into());
        self.send(&rp).await;
        rq
    }

    async fn login(&mut self) -> rti::RequestLogin {
        self.login_with(&["0"]).await
    }
}

async fn status(ev: &mut rithmic::Events) -> Status {
    loop {
        match timeout(WAIT, ev.recv()).await.expect("no status").unwrap() {
            Event::Status(s) => return s,
            _ => continue,
        }
    }
}

fn last_trade(symbol: &str, px: f64) -> rti::LastTrade {
    let mut t = rti::LastTrade::new();
    t.symbol = Some(symbol.into());
    t.exchange = Some("CME".into());
    t.trade_price = Some(px);
    t.trade_size = Some(2);
    t.presence_bits = Some(1);
    t
}

#[tokio::test]
async fn logs_in_answers_and_pushes() {
    let mut fake = Fake::start(Framing::Raw).await;
    let client = Client::new(fake.config());
    let (got, mut conn) = tokio::join!(client.ticker(), async {
        let mut c = fake.next().await;
        let rq = c.login().await;
        assert_eq!((rq.user(), rq.infra_type, rq.template_version()), ("u", Some(1), "5.55"));
        c
    });
    let (ticker, mut ev) = got.unwrap();
    assert!(matches!(status(&mut ev).await, Status::LoggedIn(s) if s.unique_user_id == "uid" && !s.reconnected));

    let (fm, ()) = tokio::join!(ticker.front_month("ES", "CME", false), async {
        let rq: rti::RequestFrontMonthContract = conn.expect().await;
        assert_eq!(rq.symbol(), "ES");
        let mut rp = rti::ResponseFrontMonthContract::new();
        rp.user_msg = rq.user_msg;
        rp.trading_symbol = Some("ESH7".into());
        rp.rp_code = vec!["0".into()];
        conn.send(&rp).await;
    });
    assert_eq!(fm.unwrap().trading_symbol(), "ESH7");

    conn.send(&last_trade("ESH7", 6000.25)).await;
    match timeout(WAIT, ev.recv()).await.unwrap().unwrap() {
        Event::LastTrade(t) => assert_eq!((t.symbol(), t.trade_price()), ("ESH7", 6000.25)),
        e => panic!("{e:?}"),
    }

    // Errors come back as errors.
    let (r, ()) = tokio::join!(ticker.subscribe("ZZZ", "CME", rithmic::bits::LAST_TRADE), async {
        let rq: rti::RequestMarketDataUpdate = conn.expect().await;
        let mut rp = rti::ResponseMarketDataUpdate::new();
        rp.user_msg = rq.user_msg;
        rp.rp_code = vec!["13".into(), "permission denied".into()];
        conn.send(&rp).await;
    });
    assert!(matches!(&r, Err(Error::Rithmic { code, .. }) if code == "13"), "{r:?}");

    // Closing logs out.
    tokio::join!(ticker.close(), async {
        let _: rti::RequestLogout = conn.expect().await;
    });
    assert_eq!(status(&mut ev).await, Status::Closed);
}

#[tokio::test]
async fn resends_kept_subscriptions_after_a_drop() {
    let mut fake = Fake::start(Framing::Raw).await;
    let client = Client::new(fake.config());
    let (got, mut conn) = tokio::join!(client.ticker(), async {
        let mut c = fake.next().await;
        c.login().await;
        c
    });
    let (ticker, mut ev) = got.unwrap();
    status(&mut ev).await;
    let (r, ()) = tokio::join!(ticker.subscribe("ESH7", "CME", rithmic::bits::LAST_TRADE | rithmic::bits::BBO), async {
        let rq: rti::RequestMarketDataUpdate = conn.expect().await;
        let mut rp = rti::ResponseMarketDataUpdate::new();
        rp.user_msg = rq.user_msg;
        rp.rp_code = vec!["0".into()];
        conn.send(&rp).await;
    });
    r.unwrap();

    drop(conn);
    assert!(matches!(status(&mut ev).await, Status::Disconnected { .. }));
    let mut conn = fake.next().await;
    conn.login().await;
    assert!(matches!(status(&mut ev).await, Status::LoggedIn(s) if s.reconnected));
    let again: rti::RequestMarketDataUpdate = conn.expect().await;
    assert_eq!((again.symbol(), again.request, again.update_bits()), ("ESH7", Some(1), 3));
    // Data flows on the new connection.
    conn.send(&last_trade("ESH7", 1.0)).await;
    assert!(matches!(timeout(WAIT, ev.recv()).await.unwrap().unwrap(), Event::LastTrade(_)));
}

#[tokio::test]
async fn two_forced_logouts_park_the_plant() {
    let mut fake = Fake::start(Framing::Raw).await;
    let client = Client::new(fake.config());
    let (got, mut conn) = tokio::join!(client.ticker(), async {
        let mut c = fake.next().await;
        c.login().await;
        c
    });
    let (ticker, mut ev) = got.unwrap();
    status(&mut ev).await;

    conn.send(&rti::ForcedLogout::new()).await;
    assert_eq!(status(&mut ev).await, Status::ForcedLogout { retrying: true });
    let mut conn = fake.next().await;
    conn.login().await;
    assert!(matches!(status(&mut ev).await, Status::LoggedIn(_)));

    conn.send(&rti::ForcedLogout::new()).await;
    assert_eq!(status(&mut ev).await, Status::ForcedLogout { retrying: false });
    fake.none_within(Duration::from_millis(300)).await;
    // Until asked.
    ticker.reconnect();
    fake.next().await.login().await;
    assert!(matches!(status(&mut ev).await, Status::LoggedIn(_)));
}

#[tokio::test]
async fn a_refused_login_is_an_error() {
    let mut fake = Fake::start(Framing::Raw).await;
    let client = Client::new(fake.config());
    let (got, _conn) = tokio::join!(client.history(), async {
        let mut c = fake.next().await;
        assert_eq!(c.login_with(&["13", "permission denied"]).await.infra_type, Some(3));
        c
    });
    assert!(matches!(got, Err(Error::LoginRefused { code, text }) if code == "13" && text == "permission denied"));
}

#[tokio::test]
async fn speaks_length_prefixed_frames() {
    let mut fake = Fake::start(Framing::LengthPrefixed).await;
    let mut cfg = fake.config();
    cfg.framing = Framing::LengthPrefixed;
    let client = Client::new(cfg);
    let (got, mut conn) = tokio::join!(client.ticker(), async {
        let mut c = fake.next().await;
        c.login().await;
        c
    });
    let (_ticker, mut ev) = got.unwrap();
    status(&mut ev).await;
    conn.send(&last_trade("ESH7", 2.0)).await;
    assert!(matches!(timeout(WAIT, ev.recv()).await.unwrap().unwrap(), Event::LastTrade(_)));
}

/// Answers a tick replay with one frame per tick ((second, count) runs) and a last empty one.
async fn tick_answer(conn: &mut Conn, runs: &[(i32, usize)]) -> rti::RequestTickBarReplay {
    let rq: rti::RequestTickBarReplay = conn.expect().await;
    for &(sec, n) in runs {
        for i in 0..n {
            let mut rp = rti::ResponseTickBarReplay::new();
            rp.user_msg = rq.user_msg.clone();
            rp.rq_handler_rp_code = vec!["0".into()];
            rp.data_bar_ssboe = vec![sec];
            rp.data_bar_usecs = vec![i as i32];
            rp.close_price = Some(100.0);
            rp.volume = Some(1);
            conn.send(&rp).await;
        }
    }
    let mut end = rti::ResponseTickBarReplay::new();
    end.user_msg = rq.user_msg.clone();
    end.rp_code = vec!["0".into()];
    conn.send(&end).await;
    rq
}

#[tokio::test]
async fn pages_ticks_past_the_cap() {
    let mut fake = Fake::start(Framing::Raw).await;
    let client = Client::new(fake.config());
    let (got, mut conn) = tokio::join!(client.history(), async {
        let mut c = fake.next().await;
        c.login().await;
        c
    });
    let (history, _ev) = got.unwrap();
    let (ticks, ()) = tokio::join!(history.ticks("ESH7", "CME", 100, 200), async {
        let rq = tick_answer(&mut conn, &[(100, 2500), (101, 2500), (102, 2500), (103, 2500)]).await;
        assert_eq!((rq.start_index(), rq.finish_index(), rq.bar_type_specifier()), (100, 200, "1"));
        // Cut at the cap: second 103 is asked for again.
        let rq = tick_answer(&mut conn, &[(103, 2500), (104, 10)]).await;
        assert_eq!(rq.start_index(), 103);
    });
    let ticks = ticks.unwrap();
    assert_eq!(ticks.len(), 10_010);
    assert!(ticks.windows(2).all(|w| w[0].ts_ns <= w[1].ts_ns));
    assert_eq!(ticks.iter().filter(|t| t.ts_ns / 1_000_000_000 == 103).count(), 2500);
}

#[tokio::test]
async fn finds_the_nearest_contract_by_search() {
    let mut fake = Fake::start(Framing::Raw).await;
    let client = Client::new(fake.config());
    let (got, mut conn) = tokio::join!(client.ticker(), async {
        let mut c = fake.next().await;
        c.login().await;
        c
    });
    let (ticker, _ev) = got.unwrap();
    let (r, ()) = tokio::join!(ticker.nearest_contract("ES", "CME"), async {
        let rq: rti::RequestSearchSymbols = conn.expect().await;
        assert_eq!((rq.search_text(), rq.exchange(), rq.product_code()), ("ES", "CME", "ES"));
        for (sym, exp) in [("ESZ5", "20251219"), ("ESM9", "20290615"), ("ESH9", "20290316")] {
            let mut rp = rti::ResponseSearchSymbols::new();
            rp.user_msg = rq.user_msg.clone();
            rp.rq_handler_rp_code = vec!["0".into()];
            rp.symbol = Some(sym.into());
            rp.exchange = Some("CME".into());
            rp.product_code = Some("ES".into());
            rp.expiration_date = Some(exp.into());
            conn.send(&rp).await;
        }
        let mut end = rti::ResponseSearchSymbols::new();
        end.user_msg = rq.user_msg;
        end.rp_code = vec!["0".into()];
        conn.send(&end).await;
    });
    assert_eq!(r.unwrap(), ("ESH9".to_string(), "CME".to_string()));
}
