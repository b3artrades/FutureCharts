//! End-to-end: the hub against a local fake Coinbase server speaking the
//! documented message format, through a sequence gap and a reconnect.

use super::coinbase::Coinbase;
use super::conn::{BoxFut, ConnState, Parser, TradesPage, Venue};
use super::types::{Candle, SCALE};
use std::sync::atomic::{AtomicU64, Ordering};
use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

/// Coinbase's messages from a local server, with canned history candles.
struct FakeCoinbase {
    inner: Coinbase,
}

impl Venue for FakeCoinbase {
    fn id(&self) -> &'static str {
        "coinbase"
    }
    fn url(&self) -> String {
        self.inner.ws_url.clone()
    }
    fn subscribe(&self, s: &[String]) -> Vec<String> {
        self.inner.subscribe(s)
    }
    fn unsubscribe(&self, s: &[String]) -> Vec<String> {
        self.inner.unsubscribe(s)
    }
    fn parser(&self) -> Box<dyn Parser> {
        self.inner.parser()
    }
    fn idle_timeout(&self) -> Duration {
        Duration::from_secs(2)
    }
    fn history(&self, _symbol: String, granularity: u32, _end: Option<i64>, _count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        Box::pin(async move {
            if granularity == 3600 {
                // 19:00 and 20:00 UTC hours.
                let c = |t: i64| Candle { t, open: 90_000 * SCALE, high: 90_100 * SCALE, low: 89_900 * SCALE, close: 90_050 * SCALE, volume: 100.0 };
                return Ok(vec![c(1_795_892_400), c(1_795_896_000)]);
            }
            if granularity == 86400 {
                return Err("HTTP 500".to_string());
            }
            let c = |t: i64, px: i64| Candle { t, open: px * SCALE, high: (px + 5) * SCALE, low: (px - 5) * SCALE, close: px * SCALE, volume: 10.0 };
            // 21:20 and 21:21 UTC; the live trades below start in 21:21.
            Ok(vec![c(1_795_900_800, 90_990), c(1_795_900_860, 91_000)])
        })
    }
}

fn l2(seq: u64, kind: &str, levels: &[(&str, &str, &str)]) -> String {
    let ups: Vec<_> = levels.iter().map(|(s, p, q)| serde_json::json!({"side": s, "event_time": "2026-11-28T21:21:00Z", "price_level": p, "new_quantity": q})).collect();
    serde_json::json!({"channel": "l2_data", "client_id": "", "timestamp": "2026-11-28T21:21:00Z", "sequence_num": seq, "events": [{"type": kind, "product_id": "BTC-USD", "updates": ups}]}).to_string()
}

fn trades(seq: u64, kind: &str, list: &[(u64, &str, &str, &str, &str)]) -> String {
    let ts: Vec<_> = list
        .iter()
        .map(|(id, p, q, side, time)| serde_json::json!({"trade_id": id.to_string(), "product_id": "BTC-USD", "price": p, "size": q, "side": side, "time": time}))
        .collect();
    serde_json::json!({"channel": "market_trades", "client_id": "", "timestamp": "2026-11-28T21:21:00Z", "sequence_num": seq, "events": [{"type": kind, "trades": ts}]}).to_string()
}

fn heartbeat(seq: u64) -> String {
    serde_json::json!({"channel": "heartbeats", "client_id": "", "timestamp": "2026-11-28T21:21:00Z", "sequence_num": seq, "events": [{"current_time": "2026-11-28 21:21:00", "heartbeat_counter": seq}]}).to_string()
}

/// Waits until `f` holds, polling the hub.
async fn until(hub: &LiveHub, what: &str, f: impl Fn(&LiveHub) -> bool) {
    for _ in 0..200 {
        if f(hub) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for {what}");
}

fn sym_trades(hub: &LiveHub) -> Vec<u64> {
    let slots = hub.slots.lock().unwrap();
    slots["coinbase"].syms.get("BTC-USD").map(|s| s.trades.iter().map(|t| t.id).collect()).unwrap_or_default()
}

fn best(hub: &LiveHub) -> (Option<f64>, Option<f64>) {
    let slots = hub.slots.lock().unwrap();
    let Some(s) = slots["coinbase"].syms.get("BTC-USD") else { return (None, None) };
    (s.book.best_bid().map(|b| fixed_to_f64(b.0)), s.book.best_ask().map(|a| fixed_to_f64(a.0)))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn coinbase_feed_resyncs_after_a_gap() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (subs_tx, mut subs_rx) = mpsc::unbounded_channel::<(usize, String)>();

    tokio::spawn(async move {
        for conn_no in 0..3usize {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            // The client subscribes to heartbeats, level2 and market_trades.
            for _ in 0..3 {
                if let Some(Ok(Message::Text(t))) = ws.next().await {
                    subs_tx.send((conn_no, t.to_string())).unwrap();
                }
            }
            let script: Vec<String> = match conn_no {
                0 => vec![
                    l2(0, "snapshot", &[("bid", "91000.00", "1.5"), ("bid", "90999.99", "2"), ("offer", "91000.01", "0.75")]),
                    // Recent trades replayed on subscribe: before the feed started, skipped.
                    trades(1, "snapshot", &[(3, "91000.00", "0.1", "BUY", "2026-11-28T21:20:59Z"), (2, "90999.00", "0.1", "BUY", "2026-11-28T21:20:58Z")]),
                    // Maker SELL = buyer lifted the offer.
                    trades(2, "update", &[(5, "91000.02", "0.004", "SELL", "2026-11-28T21:21:30.2Z"), (4, "91000.01", "0.25", "SELL", "2026-11-28T21:21:30.1Z")]),
                    l2(3, "update", &[("offer", "91000.01", "0"), ("offer", "91000.03", "1")]),
                    // Message 4 is lost: this update must not be applied.
                    l2(5, "update", &[("bid", "91000.50", "9")]),
                ],
                1 => vec![
                    l2(0, "snapshot", &[("bid", "91001.00", "1"), ("offer", "91001.50", "2")]),
                    // After a reconnect the replay fills the gap: 6 and 7 are new, 4 and 5 repeats.
                    trades(
                        1,
                        "snapshot",
                        &[
                            (7, "91001.20", "0.5", "BUY", "2026-11-28T21:22:01Z"),
                            (6, "91001.10", "0.5", "BUY", "2026-11-28T21:22:00Z"),
                            (5, "91000.02", "0.004", "SELL", "2026-11-28T21:21:30.2Z"),
                            (4, "91000.01", "0.25", "SELL", "2026-11-28T21:21:30.1Z"),
                        ],
                    ),
                    heartbeat(2),
                ],
                _ => vec![],
            };
            for m in script {
                ws.send(Message::text(m)).await.unwrap();
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            if conn_no == 1 {
                // Keep the second connection open with heartbeats until the client leaves.
                let mut seq = 3;
                loop {
                    tokio::select! {
                        m = ws.next() => match m {
                            Some(Ok(Message::Text(t))) => { let _ = subs_tx.send((conn_no, t.to_string())); }
                            Some(Ok(_)) => {}
                            _ => break,
                        },
                        _ = tokio::time::sleep(Duration::from_millis(200)) => {
                            if ws.send(Message::text(heartbeat(seq))).await.is_err() { break; }
                            seq += 1;
                        }
                    }
                }
            }
        }
    });

    let venue = FakeCoinbase { inner: Coinbase { ws_url: format!("ws://{addr}"), rest_url: String::new(), trades_url: String::new(), derivatives: false } };
    let hub = LiveHub::new(vec![Arc::new(venue)]);
    let snap = hub.subscribe("coinbase", "BTC-USD", 60, 0).await.unwrap();
    assert_eq!(snap.symbol, "BTC-USD");
    assert!(snap.history_error.is_none());
    // Other candle sizes load on demand; a failing one reports its error.
    let hours = hub.candles("coinbase", "BTC-USD", 3600, None, 100).await.unwrap();
    assert_eq!(hours.t, vec![1_795_892_400.0, 1_795_896_000.0]);
    assert_eq!(hours.b, vec![50.0, 50.0]);
    assert_eq!(hub.candles("coinbase", "BTC-USD", 86400, None, 100).await.unwrap_err(), "HTTP 500");
    assert!(hub.candles("coinbase", "BTC-USD", 120, None, 100).await.is_err());

    // Subscriptions sent on the first connection.
    let mut first = Vec::new();
    for _ in 0..3 {
        first.push(subs_rx.recv().await.unwrap());
    }
    assert!(first.iter().all(|(c, _)| *c == 0));
    let chans: Vec<String> = first.iter().map(|(_, t)| serde_json::from_str::<serde_json::Value>(t).unwrap()["channel"].as_str().unwrap().to_string()).collect();
    assert_eq!(chans, ["heartbeats", "level2", "market_trades"]);

    // Live trades 4 and 5 (the subscribe-time replay skipped), then the gap resyncs.
    until(&hub, "trades 4..7", |h| sym_trades(h) == vec![4, 5, 6, 7]).await;
    // The book is the second connection's snapshot: the update after the gap was dropped.
    until(&hub, "resynced book", |h| best(h) == (Some(91001.0), Some(91001.5))).await;
    until(&hub, "live", |h| h.status()[0].state == ConnState::Live).await;
    // Second connection subscribed again.
    let again: Vec<_> = (0..3).map(|_| subs_rx.try_recv()).collect();
    assert!(again.iter().all(|r| matches!(r, Ok((1, _)))), "{again:?}");

    {
        let slots = hub.slots.lock().unwrap();
        let s = &slots["coinbase"].syms["BTC-USD"];
        let t4 = s.trades[0];
        assert_eq!(t4.side, Some(Side::Buy));
        assert_eq!(t4.px, 91_000 * SCALE + 10_000_000);
        assert_eq!(t4.qty, 0.25);
        // 1-minute bars: 21:21 from trades 4, 5; 21:22 from 6, 7.
        let b = &s.bars.bars;
        assert_eq!(b.len(), 2);
        assert_eq!(b[0].t, 1_795_900_860);
        assert!((b[0].volume - 0.254).abs() < 1e-12);
        assert!((b[0].delta() - 0.254).abs() < 1e-12);
        assert_eq!(b[1].footprint.len(), 2);
    }

    // A second chart gets history merged with live bars and every live trade.
    let snap2 = hub.subscribe("coinbase", "BTC-USD", 60, 0).await.unwrap();
    assert_eq!(snap2.trades.t.len(), 4);
    // 4, 5: maker SELL (buyers lifted); 6, 7: maker BUY (sellers hit).
    assert_eq!(snap2.trades.s, vec![1, 1, -1, -1]);
    assert_eq!(snap2.bars.t, vec![1_795_900_800.0, 1_795_900_860.0, 1_795_900_920.0]);
    // 21:21: the candle's open/high/low; volume the larger of the two. The connection broke in
    // that minute (the resync), so trades don't cover its end: the close is the candle's too.
    assert_eq!(snap2.bars.o[1], 91000.0);
    assert_eq!(snap2.bars.h[1], 91005.0);
    assert_eq!(snap2.bars.c[1], 91000.0);
    // Two covered runs: before the resync, and after it (on live).
    assert_eq!(snap2.covered.len(), 2);
    assert_eq!(snap2.bars.v[1], 10.0);
    assert_eq!(snap2.live_from, 1_795_900_890.1); // the first live trade
    assert!(snap2.book.valid);

    // Batches: everything once, then only what's new.
    let batch = hub.collect();
    let b = batch.iter().find(|b| b.symbol == "BTC-USD").unwrap();
    assert_eq!((b.start, b.t.len()), (0, 4));
    assert!(b.book.is_some());
    assert!(hub.collect().iter().all(|b| b.t.is_empty()));

    // Two viewers: the first leaving keeps the feed, the second closes it.
    hub.unsubscribe("coinbase", "BTC-USD");
    assert_eq!(hub.status()[0].symbols, vec!["BTC-USD".to_string()]);
    hub.unsubscribe("coinbase", "BTC-USD");
    assert!(hub.status()[0].symbols.is_empty());
    until(&hub, "idle", |h| h.status()[0].state == ConnState::Idle).await;
}

#[test]
fn reconnect_backfill_only_after_priming() {
    let mut s = Sym::new(0);
    let t = |id: u64| Trade { ts_ns: 1_795_900_860_000_000_000 + id as i64, px: SCALE, qty: 1.0, side: Some(Side::Buy), id };
    s.add_trades(&[t(1), t(2)], true);
    assert!(s.trades.is_empty());
    s.add_trades(&[t(3)], false);
    s.add_trades(&[t(2), t(3), t(4)], true);
    assert_eq!(s.trades.iter().map(|x| x.id).collect::<Vec<_>>(), vec![3, 4]);
}

/// A venue whose past trades come from memory (no network), counting requests.
struct PastTrades {
    store: Arc<Mutex<Vec<Trade>>>,
    requests: Arc<AtomicU64>,
}

impl Venue for PastTrades {
    fn id(&self) -> &'static str {
        "coinbase"
    }
    fn url(&self) -> String {
        "ws://127.0.0.1:1".into() // never connects: trades are injected
    }
    fn subscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn unsubscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Coinbase::default().parser()
    }
    fn history(&self, _symbol: String, _g: u32, _e: Option<i64>, _c: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        Box::pin(async { Ok(vec![]) })
    }
    fn trades_page(&self, _symbol: String, cursor: Option<u64>) -> BoxFut<TradesPage> {
        self.requests.fetch_add(1, Ordering::Relaxed);
        let mut page: Vec<Trade> = self.store.lock().unwrap().iter().rev().filter(|t| cursor.is_none_or(|c| t.id < c)).take(1000).copied().collect();
        page.sort_by_key(|t| std::cmp::Reverse(t.id));
        let next = if page.len() == 1000 { page.last().map(|t| t.id) } else { None };
        Box::pin(async move { Ok((page, next)) })
    }
    fn page_pause(&self) -> Duration {
        Duration::ZERO
    }
}

const T0: i64 = 1_795_900_000;

fn past_trade(id: u64) -> Trade {
    Trade { ts_ns: (T0 + id as i64) * 1_000_000_000, px: (91_000 + (id % 7) as i64) * SCALE, qty: 0.001, side: Some(if id.is_multiple_of(3) { Side::Sell } else { Side::Buy }), id }
}

fn inject(hub: &LiveHub, ids: std::ops::RangeInclusive<u64>) {
    let trades: Vec<Trade> = ids.map(past_trade).collect();
    hub.apply("coinbase", ConnEvent::Market(MarketEvent::Trades { symbol: "BTC-USD".into(), trades, backfill: false }));
}

fn backfill_state(hub: &LiveHub) -> (String, u64, usize) {
    let slots = hub.slots.lock().unwrap();
    let s = &slots["coinbase"].syms["BTC-USD"];
    (s.backfill.state.clone(), s.epoch, s.trades.len())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn past_trades_fill_and_cache() {
    let dir = std::env::temp_dir().join(format!("b3ar-backfill-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let store = Arc::new(Mutex::new((1..=2500).map(past_trade).collect::<Vec<_>>()));
    let requests = Arc::new(AtomicU64::new(0));

    // First launch: nothing on disk. Live trades start at id 2501.
    let hub = LiveHub::new(vec![Arc::new(PastTrades { store: store.clone(), requests: requests.clone() })]);
    hub.set_cache_dir(dir.clone());
    let snap = hub.subscribe("coinbase", "BTC-USD", 60, 1).await.unwrap();
    assert_eq!(snap.backfill.state, "waiting");
    assert_eq!(snap.epoch, 0);
    store.lock().unwrap().push(past_trade(2501));
    inject(&hub, 2501..=2501);
    // The live trade went out to the UI before the past ones arrived.
    let first = hub.collect();
    assert_eq!((first[0].start, first[0].t.len(), first[0].epoch), (0, 1, 0));
    until(&hub, "backfill done", |h| backfill_state(h).0 == "done").await;
    // 1 hour back covers all 2500 past trades: 3 pages of 1000.
    assert_eq!(backfill_state(&hub), ("done".into(), 0, 2501));
    assert_eq!(requests.load(Ordering::Relaxed), 3);
    let batch = hub.collect();
    // No reload: the batch says how many past trades there are; the UI pulls them (oldest first).
    assert_eq!(batch[0].epoch, 0);
    assert_eq!(batch[0].past_total, Some(2500));
    let (total, past) = hub.past("coinbase", "BTC-USD", 0).unwrap();
    assert_eq!((total, past.t.len()), (2500, 2500));
    assert!(past.t.windows(2).all(|w| w[0] <= w[1]));
    assert_eq!(past.t[0], (T0 + 1) as f64);
    assert_eq!(batch[0].backfill.as_ref().unwrap().from, Some((T0 + 1) as f64));
    assert!(hub.collect().iter().all(|b| b.past_total.is_none()), "said once");
    assert_eq!(hub.past("coinbase", "BTC-USD", 2500).unwrap().1.t.len(), 0);
    // A fresh load (another window): every trade in order, bars rebuilt from them.
    let snap = hub.snapshot("coinbase", "BTC-USD", 60).await.unwrap();
    assert_eq!(snap.trades.t.len(), 2501);
    assert!(snap.trades.t.windows(2).all(|w| w[0] <= w[1]));
    assert_eq!(snap.live_from, (T0 + 1) as f64);
    assert_eq!(snap.trades.s[2], -1); // id 3: maker... sells every third
    let total: f64 = snap.bars.v.iter().sum();
    assert!((total - 2501.0 * 0.001).abs() < 1e-6, "{total}");
    // New live trades continue the numbering.
    inject(&hub, 2502..=2503);
    let b = hub.collect();
    assert_eq!((b[0].start, b[0].t.len()), (2501, 2));
    hub.flush_cache().await;
    hub.unsubscribe("coinbase", "BTC-USD");

    // Second launch: the disk has 1..2503. The venue now has up to 2599; live starts at 2600.
    store.lock().unwrap().extend((2502..=2600).map(past_trade));
    requests.store(0, Ordering::Relaxed);
    let hub2 = LiveHub::new(vec![Arc::new(PastTrades { store: store.clone(), requests: requests.clone() })]);
    hub2.set_cache_dir(dir.clone());
    hub2.subscribe("coinbase", "BTC-USD", 60, 1).await.unwrap();
    inject(&hub2, 2600..=2600);
    until(&hub2, "second backfill", |h| backfill_state(h).0 == "done").await;
    // This market's trades start inside the hour (2500 s before the first launch), so the disk
    // never holds the window from its start and the history is downloaded again: 3 pages. (A market
    // older than the window is complete from its start, and only the gap since then is fetched.)
    assert_eq!(requests.load(Ordering::Relaxed), 3);
    let snap = hub2.snapshot("coinbase", "BTC-USD", 60).await.unwrap();
    assert_eq!(snap.trades.t.len(), 2600);
    let ids: Vec<f64> = snap.trades.t.iter().map(|t| t - T0 as f64).collect();
    assert!(ids.iter().enumerate().all(|(i, x)| (*x - (i + 1) as f64).abs() < 1e-3));
    let _ = std::fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------- Kraken

/// Kraken's messages from a local server.
struct FakeKraken {
    url: String,
}

impl Venue for FakeKraken {
    fn id(&self) -> &'static str {
        "kraken"
    }
    fn url(&self) -> String {
        self.url.clone()
    }
    fn subscribe(&self, s: &[String]) -> Vec<String> {
        super::kraken::Kraken::default().subscribe(s)
    }
    fn unsubscribe(&self, s: &[String]) -> Vec<String> {
        super::kraken::Kraken::default().unsubscribe(s)
    }
    fn parser(&self) -> Box<dyn Parser> {
        Box::new(super::kraken::KrakenParser::new(10))
    }
    fn idle_timeout(&self) -> Duration {
        Duration::from_secs(2)
    }
    fn history(&self, _symbol: String, _g: u32, _e: Option<i64>, _c: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        Box::pin(async { Ok(vec![]) })
    }
}

const KR_SNAPSHOT: &str = r#"{"channel":"book","type":"snapshot","data":[{"symbol":"BTC/USD",
    "bids":[{"price":45283.5,"qty":0.10000000},{"price":45283.4,"qty":1.54582015},{"price":45282.1,"qty":0.10000000},{"price":45281.0,"qty":0.10000000},{"price":45280.3,"qty":1.54592586},
            {"price":45279.0,"qty":0.07990000},{"price":45277.6,"qty":0.03310103},{"price":45277.5,"qty":0.30000000},{"price":45277.3,"qty":1.54602737},{"price":45276.6,"qty":0.15445238}],
    "asks":[{"price":45285.2,"qty":0.00100000},{"price":45286.4,"qty":1.54571953},{"price":45286.6,"qty":1.54571109},{"price":45289.6,"qty":1.54560911},{"price":45290.2,"qty":0.15890660},
            {"price":45291.8,"qty":1.54553491},{"price":45294.7,"qty":0.04454749},{"price":45296.1,"qty":0.35380000},{"price":45297.5,"qty":0.09945542},{"price":45299.5,"qty":0.18772827}],
    "checksum":3310070434,"timestamp":"2023-10-06T17:35:55.440295Z"}]}"#;

fn kr_best(hub: &LiveHub) -> (Option<f64>, Option<f64>, bool) {
    let slots = hub.slots.lock().unwrap();
    let Some(s) = slots["kraken"].syms.get("BTC/USD") else { return (None, None, false) };
    (s.book.best_bid().map(|b| fixed_to_f64(b.0)), s.book.best_bid().map(|b| b.1), s.book.valid)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn kraken_feed_resyncs_on_checksum_miss() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let conns = Arc::new(AtomicU64::new(0));
    let conns2 = conns.clone();
    tokio::spawn(async move {
        for n in 0..3u64 {
            let (tcp, _) = listener.accept().await.unwrap();
            conns2.fetch_add(1, Ordering::Relaxed);
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            for _ in 0..2 {
                let _ = ws.next().await; // book + trade subscriptions
            }
            let mut script = vec![
                r#"{"method":"subscribe","success":true,"result":{"channel":"book","symbol":"BTC/USD"}}"#.to_string(),
                KR_SNAPSHOT.to_string(),
                r#"{"channel":"trade","type":"update","data":[{"symbol":"BTC/USD","side":"buy","price":45285.2,"qty":0.001,"ord_type":"market","trade_id":77,"timestamp":"2026-11-28T21:22:05.1Z"}]}"#.to_string(),
            ];
            if n == 0 {
                // The documented update (bid 45283.5 to 0.2), then one whose checksum doesn't match.
                script.push(r#"{"channel":"book","type":"update","data":[{"symbol":"BTC/USD","bids":[{"price":45283.5,"qty":0.20000000}],"asks":[],"checksum":38355977,"timestamp":"2023-10-06T17:35:55.5Z"}]}"#.to_string());
                script.push(r#"{"channel":"book","type":"update","data":[{"symbol":"BTC/USD","bids":[{"price":45283.5,"qty":0.30000000}],"asks":[],"checksum":12345,"timestamp":"2023-10-06T17:35:55.6Z"}]}"#.to_string());
            }
            for m in script {
                ws.send(Message::text(m)).await.unwrap();
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            if n == 1 {
                loop {
                    tokio::select! {
                        m = ws.next() => if !matches!(m, Some(Ok(_))) { break },
                        _ = tokio::time::sleep(Duration::from_millis(200)) => {
                            if ws.send(Message::text(r#"{"channel":"heartbeat"}"#)).await.is_err() { break; }
                        }
                    }
                }
            }
        }
    });
    let hub = LiveHub::new(vec![Arc::new(FakeKraken { url: format!("ws://{addr}") })]);
    hub.subscribe("kraken", "BTC/USD", 60, 0).await.unwrap();
    // Second connection after the bad checksum, with the book rebuilt from its snapshot (0.1 at the best bid, not 0.3).
    until(&hub, "reconnect", |_| conns.load(Ordering::Relaxed) == 2).await;
    until(&hub, "rebuilt book", |h| kr_best(h) == (Some(45283.5), Some(0.1), true)).await;
    until(&hub, "live", |h| h.status()[0].state == ConnState::Live).await;
    let slots = hub.slots.lock().unwrap();
    let s = &slots["kraken"].syms["BTC/USD"];
    // The trade on the second connection repeats id 77: counted once.
    assert_eq!(s.trades.len(), 1);
    assert_eq!((s.trades[0].side, s.trades[0].qty), (Some(Side::Buy), 0.001));
}

/// A venue whose past trades page forward in time (like Kraken), from memory.
struct ForwardTrades {
    store: Arc<Mutex<Vec<Trade>>>,
    requests: Arc<AtomicU64>,
}

impl Venue for ForwardTrades {
    fn id(&self) -> &'static str {
        "coinbase"
    }
    fn url(&self) -> String {
        "ws://127.0.0.1:1".into()
    }
    fn subscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn unsubscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Coinbase::default().parser()
    }
    fn history(&self, _symbol: String, _g: u32, _e: Option<i64>, _c: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        Box::pin(async { Ok(vec![]) })
    }
    fn pages_forward(&self) -> bool {
        true
    }
    fn trades_after(&self, _symbol: String, since: i64) -> BoxFut<Result<(Vec<Trade>, i64), String>> {
        self.requests.fetch_add(1, Ordering::Relaxed);
        let page: Vec<Trade> = self.store.lock().unwrap().iter().filter(|t| t.ts_ns > since).take(1000).copied().collect();
        let next = page.last().map_or(since, |t| t.ts_ns);
        Box::pin(async move { Ok((page, next)) })
    }
    fn page_pause(&self) -> Duration {
        Duration::ZERO
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forward_paging_backfill_and_cache() {
    let dir = std::env::temp_dir().join(format!("b3ar-fwd-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let store = Arc::new(Mutex::new((1..=2600).map(past_trade).collect::<Vec<_>>()));
    let requests = Arc::new(AtomicU64::new(0));
    // Live starts at 2501; 1 hour back reaches id 2501-3600 < 1: from the window start.
    let hub = LiveHub::new(vec![Arc::new(ForwardTrades { store: store.clone(), requests: requests.clone() })]);
    hub.set_cache_dir(dir.clone());
    hub.subscribe("coinbase", "BTC-USD", 60, 1).await.unwrap();
    inject(&hub, 2501..=2501);
    until(&hub, "forward backfill", |h| backfill_state(h).0 == "done").await;
    // 2500 past trades, pages of 1000 forward: 3 pages reach the first live trade.
    assert_eq!(backfill_state(&hub), ("done".into(), 0, 2501));
    assert_eq!(requests.load(Ordering::Relaxed), 3);
    let snap = hub.snapshot("coinbase", "BTC-USD", 60).await.unwrap();
    assert!(snap.trades.t.windows(2).all(|w| w[0] < w[1]));
    hub.flush_cache().await;
    hub.unsubscribe("coinbase", "BTC-USD");

    // Reopen: the disk covers up to 2501, so one page from there reaches the new first live trade (2601).
    store.lock().unwrap().extend((2601..=2700).map(past_trade));
    requests.store(0, Ordering::Relaxed);
    let hub2 = LiveHub::new(vec![Arc::new(ForwardTrades { store: store.clone(), requests: requests.clone() })]);
    hub2.set_cache_dir(dir.clone());
    hub2.subscribe("coinbase", "BTC-USD", 60, 1).await.unwrap();
    inject(&hub2, 2601..=2601);
    until(&hub2, "second forward backfill", |h| backfill_state(h).0 == "done").await;
    assert_eq!(requests.load(Ordering::Relaxed), 1);
    assert_eq!(backfill_state(&hub2).2, 2601);
    let _ = std::fs::remove_dir_all(dir);
}

/// Hyperliquid's messages from a local server, with a fast keepalive.
struct FakeHyperliquid {
    url: String,
}

impl Venue for FakeHyperliquid {
    fn id(&self) -> &'static str {
        "hyperliquid"
    }
    fn url(&self) -> String {
        self.url.clone()
    }
    fn subscribe(&self, s: &[String]) -> Vec<String> {
        super::hyperliquid::Hyperliquid::default().subscribe(s)
    }
    fn unsubscribe(&self, s: &[String]) -> Vec<String> {
        super::hyperliquid::Hyperliquid::default().unsubscribe(s)
    }
    fn parser(&self) -> Box<dyn Parser> {
        super::hyperliquid::Hyperliquid::default().parser()
    }
    fn idle_timeout(&self) -> Duration {
        Duration::from_millis(600)
    }
    fn keepalive(&self) -> Option<(Duration, String)> {
        Some((Duration::from_millis(100), r#"{"method":"ping"}"#.into()))
    }
    fn has_past_trades(&self) -> bool {
        false
    }
    fn history(&self, _symbol: String, _g: u32, _e: Option<i64>, _c: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        Box::pin(async { Ok(vec![]) })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hyperliquid_feed_keepalive_diffs_and_dedupe() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let conns = Arc::new(AtomicU64::new(0));
    let pings = Arc::new(AtomicU64::new(0));
    let subs = Arc::new(Mutex::new(Vec::<String>::new()));
    let (conns2, pings2, subs2) = (conns.clone(), pings.clone(), subs.clone());
    tokio::spawn(async move {
        for n in 0..2u64 {
            let (tcp, _) = listener.accept().await.unwrap();
            conns2.fetch_add(1, Ordering::Relaxed);
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            for _ in 0..2 {
                if let Some(Ok(Message::Text(t))) = ws.next().await {
                    subs2.lock().unwrap().push(t.to_string());
                }
            }
            let book = |bid: &str| format!(r#"{{"channel":"l2Book","data":{{"coin":"BTC","time":1764400000000,"levels":[[{{"px":"91000","sz":"{bid}","n":2}},{{"px":"90999","sz":"3","n":1}}],[{{"px":"91001","sz":"0.5","n":1}}]]}}}}"#);
            let script = [
                r#"{"channel":"subscriptionResponse","data":{"method":"subscribe","subscription":{"type":"l2Book","coin":"BTC"}}}"#.to_string(),
                book("1.5"),
                r#"{"channel":"trades","data":[{"coin":"BTC","side":"B","px":"91001","sz":"0.01","hash":"0x1","time":1764400000100,"tid":4242,"users":["a","b"]}]}"#.to_string(),
                book(if n == 0 { "2.5" } else { "1.5" }),
            ];
            for m in script {
                ws.send(Message::text(m)).await.unwrap();
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            // Only answer pings for a while (no market data): the connection must stay up.
            let until_t = tokio::time::Instant::now() + Duration::from_millis(if n == 0 { 1200 } else { 60_000 });
            loop {
                tokio::select! {
                    m = ws.next() => match m {
                        Some(Ok(Message::Text(t))) if t.contains("ping") => {
                            pings2.fetch_add(1, Ordering::Relaxed);
                            if ws.send(Message::text(r#"{"channel":"pong"}"#)).await.is_err() { break; }
                        }
                        Some(Ok(_)) => {}
                        _ => break,
                    },
                    _ = tokio::time::sleep_until(until_t) => break,
                }
            }
            // First connection: drop it (the client reconnects and gets the same trade again).
        }
    });
    let hub = LiveHub::new(vec![Arc::new(FakeHyperliquid { url: format!("ws://{addr}") })]);
    hub.subscribe("hyperliquid", "BTC-PERP", 60, 24).await.unwrap();
    until(&hub, "book diff applied", |h| {
        let slots = h.slots.lock().unwrap();
        slots["hyperliquid"].syms["BTC-PERP"].book.best_bid() == Some((91_000 * SCALE, 2.5))
    })
    .await;
    // Pings kept a data-less connection alive past the 600 ms idle limit.
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(conns.load(Ordering::Relaxed), 1);
    assert!(pings.load(Ordering::Relaxed) >= 5, "pings {}", pings.load(Ordering::Relaxed));
    until(&hub, "reconnect", |_| conns.load(Ordering::Relaxed) == 2).await;
    until(&hub, "rebuilt book", |h| {
        let slots = h.slots.lock().unwrap();
        slots["hyperliquid"].syms["BTC-PERP"].book.best_bid() == Some((91_000 * SCALE, 1.5))
    })
    .await;
    // No past-trades API: backfill finishes without an error, and the repeated trade counts once.
    until(&hub, "backfill done", |h| h.slots.lock().unwrap()["hyperliquid"].syms["BTC-PERP"].backfill.state == "done").await;
    let slots = hub.slots.lock().unwrap();
    let s = &slots["hyperliquid"].syms["BTC-PERP"];
    assert_eq!(s.backfill.error, None);
    assert_eq!(s.trades.len(), 1);
    assert_eq!((s.trades[0].side, s.trades[0].qty), (Some(Side::Buy), 0.01));
    let subs = subs.lock().unwrap();
    assert!(subs.iter().any(|f| f.contains(r#""type":"l2Book""#) && f.contains(r#""coin":"BTC""#)), "{subs:?}");
}

/// Binance's parser and frames from a local server; the REST book is canned.
struct FakeBinance {
    url: String,
    snapshots: Arc<AtomicU64>,
}

impl Venue for FakeBinance {
    fn id(&self) -> &'static str {
        "binance"
    }
    fn url(&self) -> String {
        self.url.clone()
    }
    fn subscribe(&self, s: &[String]) -> Vec<String> {
        super::binance::Binance::default().subscribe(s)
    }
    fn unsubscribe(&self, s: &[String]) -> Vec<String> {
        super::binance::Binance::default().unsubscribe(s)
    }
    fn parser(&self) -> Box<dyn Parser> {
        super::binance::Binance::default().parser()
    }
    fn rest_book(&self, _symbol: String) -> Option<BoxFut<Result<String, String>>> {
        self.snapshots.fetch_add(1, Ordering::Relaxed);
        Some(Box::pin(async { Ok(r#"{"lastUpdateId":100,"bids":[["91000.00","2.0"]],"asks":[["91000.01","3.0"]]}"#.to_string()) }))
    }
    fn history(&self, _symbol: String, _g: u32, _e: Option<i64>, _c: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        Box::pin(async { Ok(vec![]) })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn binance_book_syncs_through_rest_snapshot_and_restarts_on_gap() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let conns = Arc::new(AtomicU64::new(0));
    let c2 = conns.clone();
    let upd = |first: u64, u: u64, bid: &str, q: &str| format!(r#"{{"e":"depthUpdate","E":1,"s":"BTCUSDT","U":{first},"u":{u},"b":[["{bid}","{q}"]],"a":[]}}"#);
    tokio::spawn(async move {
        for n in 0..2u64 {
            let (tcp, _) = listener.accept().await.unwrap();
            c2.fetch_add(1, Ordering::Relaxed);
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let _sub = ws.next().await;
            ws.send(Message::text(r#"{"result":null,"id":1}"#)).await.unwrap();
            // Before the snapshot (fetched 400 ms in): one it contains, one past it.
            ws.send(Message::text(upd(95, 99, "90990.00", "9"))).await.unwrap();
            ws.send(Message::text(upd(100, 102, "91000.50", "1.25"))).await.unwrap();
            tokio::time::sleep(Duration::from_millis(700)).await;
            ws.send(Message::text(upd(103, 105, "91000.75", "0.5"))).await.unwrap();
            ws.send(Message::text(r#"{"e":"aggTrade","E":1,"s":"BTCUSDT","a":7,"p":"91000.75","q":"0.1","f":1,"l":1,"T":1764400000000,"m":false,"M":true}"#)).await.unwrap();
            if n == 0 {
                tokio::time::sleep(Duration::from_millis(300)).await;
                // A skipped change: the book must start over (new connection, new snapshot).
                ws.send(Message::text(upd(110, 111, "91000.80", "1"))).await.unwrap();
                // The client hangs up to start over.
                while let Some(Ok(_)) = ws.next().await {}
                continue;
            }
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    });
    let snaps = Arc::new(AtomicU64::new(0));
    let hub = LiveHub::new(vec![Arc::new(FakeBinance { url: format!("ws://{addr}"), snapshots: snaps.clone() })]);
    hub.subscribe("binance", "BTCUSDT", 60, 0).await.unwrap();
    let best = |h: &LiveHub| h.slots.lock().unwrap()["binance"].syms["BTCUSDT"].book.best_bid();
    // Snapshot (91000.00) + buffered 100..102 (91000.50) + live 103..105 (91000.75).
    until(&hub, "synced book", |h| best(h) == Some((91_000_750_000_000, 0.5))).await;
    let s = hub.slots.lock().unwrap()["binance"].syms["BTCUSDT"].book.top(5);
    // 95..99's level (in the snapshot already) was dropped.
    assert!(s.0.iter().all(|(p, _)| *p != 90_990_000_000_000), "{s:?}");
    drop(s);
    until(&hub, "restart after gap", |_| conns.load(Ordering::Relaxed) == 2 && snaps.load(Ordering::Relaxed) == 2).await;
    until(&hub, "resynced", |h| best(h) == Some((91_000_750_000_000, 0.5))).await;
    // The gap's level never made it in.
    assert!(hub.slots.lock().unwrap()["binance"].syms["BTCUSDT"].book.top(5).0.iter().all(|(p, _)| *p != 91_000_800_000_000));
}

/// Past trades a page at a time, slowly (like a busy Binance pair).
struct SlowPast {
    store: Arc<Mutex<Vec<Trade>>>,
}

impl Venue for SlowPast {
    fn id(&self) -> &'static str {
        "coinbase"
    }
    fn url(&self) -> String {
        "ws://127.0.0.1:1".into()
    }
    fn subscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn unsubscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Coinbase::default().parser()
    }
    fn history(&self, _symbol: String, _g: u32, _e: Option<i64>, _c: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        Box::pin(async { Ok(vec![]) })
    }
    fn trades_page(&self, _symbol: String, cursor: Option<u64>) -> BoxFut<TradesPage> {
        let mut page: Vec<Trade> = self.store.lock().unwrap().iter().rev().filter(|t| cursor.is_none_or(|c| t.id < c)).take(1000).copied().collect();
        page.sort_by_key(|t| std::cmp::Reverse(t.id));
        let next = if page.len() == 1000 { page.last().map(|t| t.id) } else { None };
        Box::pin(async move {
            tokio::time::sleep(Duration::from_millis(700)).await;
            Ok((page, next))
        })
    }
    fn page_pause(&self) -> Duration {
        Duration::ZERO
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn past_trades_reach_the_ui_newest_first_in_increments() {
    let store = Arc::new(Mutex::new((1..=3500).map(past_trade).collect::<Vec<_>>()));
    let hub = LiveHub::new(vec![Arc::new(SlowPast { store })]);
    hub.subscribe("coinbase", "BTC-USD", 60, 2).await.unwrap();
    inject(&hub, 3501..=3501);
    // What the UI would hold: past trades it pulled (in front), live trades by `live_start`.
    let (mut past, mut live): (Vec<f64>, Vec<f64>) = (Vec::new(), Vec::new());
    let mut have = 0u64;
    let mut pending = 0u64;
    let mut chunks: Vec<(f64, f64)> = Vec::new();
    let mut live_next = 3502;
    let mut round = 0;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let pull = |have: &mut u64, past: &mut Vec<f64>, chunks: &mut Vec<(f64, f64)>| {
        let (total, p) = hub.past("coinbase", "BTC-USD", *have).unwrap();
        if !p.t.is_empty() {
            chunks.push((p.t[0], *p.t.last().unwrap()));
            let mut v = p.t.clone();
            v.append(past);
            *past = v;
        }
        *have = total;
    };
    while tokio::time::Instant::now() < deadline {
        for b in hub.collect() {
            if let Some(t) = b.past_total {
                pending = t;
            }
            for (j, t) in b.t.iter().enumerate() {
                assert_eq!(b.live_start + j, live.len(), "live trade lands at the end, pulled past or not");
                live.push(*t);
            }
        }
        // The UI pulls when it gets to it (here: every other round), not with each batch.
        round += 1;
        if pending > have && round % 2 == 0 {
            pull(&mut have, &mut past, &mut chunks);
        }
        // Live trades keep coming while the past loads.
        if live_next < 3505 {
            inject(&hub, live_next..=live_next);
            live_next += 1;
        }
        if backfill_state(&hub).0 == "done" && pending == have && round > 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    for b in hub.collect() {
        live.extend(b.t.iter());
    }
    pull(&mut have, &mut past, &mut chunks);
    let mut ui = past;
    ui.extend(live);
    // Several increments, each older than the one before.
    assert!(chunks.len() >= 3, "{chunks:?}");
    assert!(chunks.windows(2).all(|w| w[1].1 < w[0].0), "{chunks:?}");
    // The UI ends up with every trade, in order, same as a fresh load.
    assert_eq!(ui.len(), 3504);
    assert!(ui.windows(2).all(|w| w[0] < w[1]));
    let snap = hub.snapshot("coinbase", "BTC-USD", 60).await.unwrap();
    assert_eq!(snap.trades.t, ui);
}

/// No past-trades API (like Hyperliquid), minute candles for the last few hours.
struct NoPastCandles {
    candles: Vec<Candle>,
}

impl Venue for NoPastCandles {
    fn id(&self) -> &'static str {
        "coinbase"
    }
    fn url(&self) -> String {
        "ws://127.0.0.1:1".into()
    }
    fn subscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn unsubscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Coinbase::default().parser()
    }
    fn has_past_trades(&self) -> bool {
        false
    }
    fn history(&self, _symbol: String, _g: u32, _e: Option<i64>, _c: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        let c = self.candles.clone();
        Box::pin(async move { Ok(c) })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saved_islands_keep_the_candles_between_them() {
    let dir = std::env::temp_dir().join(format!("b3ar-island-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    // On a minute boundary. Now: M0 + 3600 s; candles every minute for the hour before.
    const M0: i64 = T0 - T0 % 60;
    let live0 = M0 + 3600;
    let candles: Vec<Candle> = (0..62).map(|m| {
        let t = M0 + m * 60;
        Candle { t, open: 90_000 * SCALE, high: 90_010 * SCALE, low: 89_990 * SCALE, close: 90_005 * SCALE, volume: 4.0 }
    }).collect();
    // An island saved by an earlier session: 10 trades in minutes 5 and 6.
    let island: Vec<Trade> = (0..10).map(|k| Trade { ts_ns: (M0 + 5 * 60 + 10 + k * 9) * 1_000_000_000, px: 90_002 * SCALE, qty: 0.5, side: Some(Side::Buy), id: 100 + k as u64 }).collect();
    let cache = TradeCache::new(dir.clone());
    cache.append("coinbase", "BTC-USD", &island).unwrap();
    cache.add_segments("coinbase", "BTC-USD", &[(island[0].ts_ns, island[9].ts_ns)]).unwrap();

    let hub = LiveHub::new(vec![Arc::new(NoPastCandles { candles })]);
    hub.set_cache_dir(dir.clone());
    hub.subscribe("coinbase", "BTC-USD", 60, 24).await.unwrap();
    // Live from minute 60 on.
    let live: Vec<Trade> = (0..3).map(|k| Trade { ts_ns: (live0 + 5 + k * 10) * 1_000_000_000, px: 90_004 * SCALE, qty: 1.0, side: Some(Side::Sell), id: 1000 + k as u64 }).collect();
    hub.apply("coinbase", ConnEvent::Market(MarketEvent::Trades { symbol: "BTC-USD".into(), trades: live, backfill: false }));
    until(&hub, "cache loaded", |h| backfill_state(h).0 == "done").await;
    let snap = hub.snapshot("coinbase", "BTC-USD", 60).await.unwrap();
    // Every minute is there: no gap between the island and live.
    let t: Vec<i64> = snap.bars.t.iter().map(|x| *x as i64).collect();
    assert_eq!(t, (0..62).map(|m| M0 + m * 60).collect::<Vec<_>>());
    // Two covered spans: the island and the live run.
    assert_eq!(snap.covered.len(), 2, "{:?}", snap.covered);
    assert_eq!(snap.covered[0][0], (M0 + 310) as f64);
    // Minute 5: the island starts at :10 -> merged (candle open, volume the larger); trades' buys.
    assert_eq!((snap.bars.o[5], snap.bars.v[5], snap.bars.b[5]), (90_000.0, 4.0, 3.0));
    // Minute 30: between the islands -> the candle, delta unknown (half and half).
    assert_eq!((snap.bars.v[30], snap.bars.b[30]), (4.0, 2.0));
    // Minute 60: live, the live trades are sells.
    assert_eq!(snap.bars.b[60], 0.0);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_window_pulls_only_the_past_trades_its_snapshot_lacks() {
    let store = Arc::new(Mutex::new((1..=3500).map(past_trade).collect::<Vec<_>>()));
    let hub = LiveHub::new(vec![Arc::new(SlowPast { store })]);
    hub.subscribe("coinbase", "BTC-USD", 60, 2).await.unwrap();
    inject(&hub, 3501..=3501);
    // Some past trades are in before the snapshot is taken.
    until(&hub, "first page", |h| h.slots.lock().unwrap()["coinbase"].syms["BTC-USD"].prepended > 0).await;
    let snap = hub.snapshot("coinbase", "BTC-USD", 60).await.unwrap();
    assert!(snap.prepended > 0);
    assert_eq!(snap.trades.t.len() as u64, 1 + snap.prepended);
    // The rest: what the snapshot lacks, oldest first, older than all it has.
    until(&hub, "done", |h| backfill_state(h).0 == "done").await;
    let (total, more) = hub.past("coinbase", "BTC-USD", snap.prepended).unwrap();
    assert_eq!(more.t.len() as u64, total - snap.prepended);
    assert!(more.t.last().unwrap() < &snap.trades.t[0]);
    let mut ui = more.t.clone();
    ui.extend(snap.trades.t.iter());
    assert_eq!(ui, hub.snapshot("coinbase", "BTC-USD", 60).await.unwrap().trades.t);
    // Binary for the window: the count, then t / p / q as f64 and s as i8, 8-byte aligned.
    let bin = encode_past(total, &more);
    assert_eq!(u64::from_le_bytes(bin[0..8].try_into().unwrap()), total);
    let n = u32::from_le_bytes(bin[8..12].try_into().unwrap()) as usize;
    assert_eq!(n, more.t.len());
    assert_eq!(f64::from_le_bytes(bin[16..24].try_into().unwrap()), more.t[0]);
    assert_eq!(bin.len() % 8, 0);
    let snap_bin = hub.snapshot("coinbase", "BTC-USD", 60).await.unwrap().encode();
    let js_len = u32::from_le_bytes(snap_bin[0..4].try_into().unwrap()) as usize;
    let js: serde_json::Value = serde_json::from_slice(&snap_bin[4..4 + js_len]).unwrap();
    assert_eq!(js["prepended"], serde_json::json!(total));
    let at = (4 + js_len).div_ceil(8) * 8;
    assert_eq!(u32::from_le_bytes(snap_bin[at..at + 4].try_into().unwrap()) as usize, ui.len());
}

// ------------------------------------------------------------------ load (run by hand)

/// A day of BTC-USD-sized trades (one every 72 ms) for the load test.
fn busy_trade(id: u64) -> Trade {
    Trade { ts_ns: T0 * 1_000_000_000 + id as i64 * 72_000_000, px: (91_000 + (id % 50) as i64) * SCALE, qty: 0.01, side: Some(if id.is_multiple_of(3) { Side::Sell } else { Side::Buy }), id }
}

struct FastPast {
    store: Arc<Vec<Trade>>,
    latency: Duration,
}

impl Venue for FastPast {
    fn id(&self) -> &'static str {
        "coinbase"
    }
    fn url(&self) -> String {
        "ws://127.0.0.1:1".into()
    }
    fn subscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn unsubscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Coinbase::default().parser()
    }
    fn history(&self, _symbol: String, _g: u32, _e: Option<i64>, _c: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        Box::pin(async { Ok(vec![]) })
    }
    fn trades_page(&self, _symbol: String, cursor: Option<u64>) -> BoxFut<TradesPage> {
        // Ids run 1..=n in order: the page below `cursor` is a slice.
        let s = self.store.clone();
        let hi = cursor.map_or(s.len(), |c| (c as usize).saturating_sub(1).min(s.len()));
        let lo = hi.saturating_sub(1000);
        let mut page: Vec<Trade> = s[lo..hi].to_vec();
        page.reverse();
        let next = if page.len() == 1000 { page.last().map(|t| t.id) } else { None };
        let latency = self.latency;
        Box::pin(async move {
            tokio::time::sleep(latency).await;
            Ok((page, next))
        })
    }
    fn page_pause(&self) -> Duration {
        Duration::ZERO
    }
}

/// How the core holds up under a BTC-USD day: `cargo test --no-default-features load_busy_day -- --ignored --nocapture`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn load_busy_day() {
    let n: u64 = 1_200_000;
    let store = Arc::new((1..=n).map(busy_trade).collect::<Vec<_>>());
    let hub = Arc::new(LiveHub::new(vec![Arc::new(FastPast { store, latency: Duration::from_millis(5) })]));
    let t_start = std::time::Instant::now();
    hub.subscribe("coinbase", "BTC-USD", 60, 24).await.unwrap();
    let live = |id: u64| ConnEvent::Market(MarketEvent::Trades { symbol: "BTC-USD".into(), trades: vec![busy_trade(id)], backfill: false });
    hub.apply("coinbase", live(n + 1));
    // Live trades every 20 ms (what the socket reader does): how long each waits for the lock.
    let h2 = hub.clone();
    let stalls = tokio::spawn(async move {
        let mut worst = Duration::ZERO;
        let mut over = 0;
        let mut id = n + 2;
        loop {
            let t = std::time::Instant::now();
            h2.apply("coinbase", live(id));
            let d = t.elapsed();
            worst = worst.max(d);
            if d > Duration::from_millis(50) {
                over += 1;
            }
            id += 1;
            if backfill_state(&h2).0 == "done" {
                return (worst, over);
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });
    // The flush loop: collect + serialize every 100 ms (what goes to the window).
    let (mut worst_collect, mut bytes, mut worst_bytes, mut worst_ser) = (Duration::ZERO, 0usize, 0usize, Duration::ZERO);
    loop {
        let t = std::time::Instant::now();
        let b = hub.collect();
        worst_collect = worst_collect.max(t.elapsed());
        let t = std::time::Instant::now();
        let js = serde_json::to_string(&b).unwrap();
        worst_ser = worst_ser.max(t.elapsed());
        bytes += js.len();
        worst_bytes = worst_bytes.max(js.len());
        if backfill_state(&hub).0 == "done" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let (worst_apply, over) = stalls.await.unwrap();
    println!("backfill of {} trades: {:.1}s (fetch latency 5 ms a page)", backfill_state(&hub).2, t_start.elapsed().as_secs_f64());
    println!("live trade waited for the lock: worst {:?}, {} times over 50 ms", worst_apply, over);
    println!("collect: worst {:?}; serialize: worst {:?}; sent {:.1} MB, biggest batch {:.1} MB", worst_collect, worst_ser, bytes as f64 / 1e6, worst_bytes as f64 / 1e6);
    let t = std::time::Instant::now();
    let snap = hub.snapshot("coinbase", "BTC-USD", 5000).await.unwrap();
    let built = t.elapsed();
    let t = std::time::Instant::now();
    let bin = snap.encode();
    println!("snapshot: built {:?}, encoded {:?}, {:.1} MB binary", built, t.elapsed(), bin.len() as f64 / 1e6);
    // What the window pulls for the whole day at once (the worst case: it pulled nothing yet).
    let t = std::time::Instant::now();
    let (total, past) = hub.past("coinbase", "BTC-USD", 0).unwrap();
    let held = t.elapsed();
    let bin = encode_past(total, &past);
    println!("past pull of {total}: lock held {:?}, total {:?}, {:.1} MB binary", held, t.elapsed(), bin.len() as f64 / 1e6);
}

/// A forward-paging venue with a round trip per request, recording when each request starts.
struct SlowForward {
    store: Arc<Vec<Trade>>,
    starts: Arc<Mutex<Vec<tokio::time::Instant>>>,
    latency: Duration,
    gap: Duration,
}

impl Venue for SlowForward {
    fn id(&self) -> &'static str {
        "coinbase"
    }
    fn url(&self) -> String {
        "ws://127.0.0.1:1".into()
    }
    fn subscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn unsubscribe(&self, _s: &[String]) -> Vec<String> {
        vec![]
    }
    fn parser(&self) -> Box<dyn Parser> {
        Coinbase::default().parser()
    }
    fn history(&self, _symbol: String, _g: u32, _e: Option<i64>, _c: u32) -> BoxFut<Result<Vec<Candle>, String>> {
        Box::pin(async { Ok(vec![]) })
    }
    fn pages_forward(&self) -> bool {
        true
    }
    fn trades_after(&self, _symbol: String, since: i64) -> BoxFut<Result<(Vec<Trade>, i64), String>> {
        self.starts.lock().unwrap().push(tokio::time::Instant::now());
        let i = self.store.partition_point(|t| t.ts_ns <= since);
        let page: Vec<Trade> = self.store[i..(i + 1000).min(self.store.len())].to_vec();
        let next = page.last().map_or(since, |t| t.ts_ns);
        let latency = self.latency;
        Box::pin(async move {
            tokio::time::sleep(latency).await;
            Ok((page, next))
        })
    }
    fn page_pause(&self) -> Duration {
        self.gap
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forward_venues_load_in_slices_newest_first_within_the_rate() {
    // 7 hours of trades every half second; the window is the last 6.
    let trade = |k: u64| Trade { ts_ns: (T0 * 1000 + k as i64 * 500) * 1_000_000, px: (91_000 + (k % 9) as i64) * SCALE, qty: 0.01, side: Some(Side::Buy), id: 0 };
    let n = 7 * 7200;
    let store = Arc::new((1..=n).map(trade).collect::<Vec<_>>());
    let starts = Arc::new(Mutex::new(Vec::new()));
    let (latency, gap) = (Duration::from_millis(40), Duration::from_millis(15));
    let hub = LiveHub::new(vec![Arc::new(SlowForward { store: store.clone(), starts: starts.clone(), latency, gap })]);
    let t0 = std::time::Instant::now();
    hub.subscribe("coinbase", "BTC-USD", 60, 6).await.unwrap();
    let live = trade(n + 1);
    hub.apply("coinbase", ConnEvent::Market(MarketEvent::Trades { symbol: "BTC-USD".into(), trades: vec![live], backfill: false }));
    // The UI: pulls as batches say more came; each pull is older than the last.
    let mut have = 0u64;
    let mut ui: Vec<f64> = Vec::new();
    let mut pulls: Vec<(f64, f64)> = Vec::new();
    loop {
        let more = hub.collect().iter().any(|b| b.past_total.is_some_and(|t| t > have));
        let done = backfill_state(&hub).0 == "done";
        if more || done {
            let (total, p) = hub.past("coinbase", "BTC-USD", have).unwrap();
            if !p.t.is_empty() {
                pulls.push((p.t[0], *p.t.last().unwrap()));
                let mut v = p.t.clone();
                v.append(&mut ui);
                ui = v;
            }
            have = total;
        }
        if done {
            break;
        }
        assert!(t0.elapsed() < Duration::from_secs(20), "backfill too slow");
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    let took = t0.elapsed();
    let window_start = live.ts_ns - 6 * 3_600_000_000_000;
    let want: Vec<f64> = store.iter().filter(|t| t.ts_ns >= window_start).map(|t| t.ts_ns as f64 / 1e9).collect();
    assert_eq!(ui.len(), want.len(), "every trade in the window, once");
    assert_eq!(ui, want);
    // Shown in several increments, newest first.
    assert!(pulls.len() >= 3, "{pulls:?}");
    assert!(pulls.windows(2).all(|w| w[1].1 < w[0].0), "{pulls:?}");
    // Requests start at least `gap` apart, and several ran at once (faster than one after another).
    let s = starts.lock().unwrap().clone();
    assert!(s.windows(2).all(|w| w[1] - w[0] >= gap - Duration::from_millis(2)), "a request came too soon");
    let one_by_one = (latency + gap) * s.len() as u32;
    assert!(took < one_by_one * 3 / 4, "{} requests took {took:?}; one after another: {one_by_one:?}", s.len());
    println!("{} requests in {took:?} (one after another: {one_by_one:?})", s.len());
}

// ---------------------------------------------------------------- venues with a login

/// A tiny HTTP server: answers each GET with `reply(path)` and records what was asked
/// (request line and the APCA key header).
async fn http_server(reply: impl Fn(&str) -> (u16, String) + Send + Sync + 'static) -> (String, Arc<Mutex<Vec<(String, String)>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let reply = Arc::new(reply);
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut tcp, _)) = listener.accept().await else { return };
            let (reply, log) = (reply.clone(), log.clone());
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match tcp.read(&mut chunk).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let head = String::from_utf8_lossy(&buf).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
                let key = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("apca-api-key-id:").map(|v| v.trim().to_string())).unwrap_or_default();
                log.lock().unwrap().push((path.clone(), key));
                let (status, body) = reply(&path);
                let resp = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
                let _ = tcp.write_all(resp.as_bytes()).await;
            });
        }
    });
    (format!("http://{addr}"), seen)
}

#[tokio::test]
async fn alpaca_logs_in_streams_and_waits_for_a_key() {
    use super::alpaca::Alpaca;
    use super::keys::DataKeys;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (got_tx, mut got_rx) = mpsc::unbounded_channel::<(usize, String)>();
    // The documented flow: "connected", auth, "authenticated" (or error 402), subscribe, data.
    tokio::spawn(async move {
        for conn_no in 0..3usize {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            ws.send(Message::text(r#"[{"T":"success","msg":"connected"}]"#)).await.unwrap();
            let Some(Ok(Message::Text(auth))) = ws.next().await else { continue };
            got_tx.send((conn_no, auth.to_string())).unwrap();
            let a: serde_json::Value = serde_json::from_str(&auth).unwrap();
            if a["secret"] != "right" {
                ws.send(Message::text(r#"[{"T":"error","code":402,"msg":"auth failed"}]"#)).await.unwrap();
                continue;
            }
            ws.send(Message::text(r#"[{"T":"success","msg":"authenticated"}]"#)).await.unwrap();
            let Some(Ok(Message::Text(sub))) = ws.next().await else { continue };
            got_tx.send((conn_no, sub.to_string())).unwrap();
            ws.send(Message::text(r#"[{"T":"subscription","trades":["AAPL"],"quotes":["AAPL"],"bars":[]}]"#)).await.unwrap();
            ws.send(Message::text(r#"[{"T":"q","S":"AAPL","bx":"V","bp":230.00,"bs":2,"ax":"V","ap":230.02,"as":3,"c":["R"],"t":"2026-11-27T15:30:00.5Z","z":"C"}]"#)).await.unwrap();
            ws.send(Message::text(r#"[{"T":"t","i":7,"S":"AAPL","x":"V","p":230.02,"s":100,"c":["@"],"t":"2026-11-27T15:30:01Z","z":"C"},{"T":"t","i":8,"S":"AAPL","x":"V","p":230.00,"s":40,"c":["@"],"t":"2026-11-27T15:30:01.2Z","z":"C"}]"#)).await.unwrap();
            // Stay open, answering keepalives.
            while let Some(Ok(m)) = ws.next().await {
                if let Message::Text(t) = m {
                    let _ = got_tx.send((conn_no, t.to_string()));
                    let _ = ws.send(Message::text(r#"[{"T":"subscription","trades":["AAPL"],"quotes":["AAPL"],"bars":[]}]"#)).await;
                }
            }
        }
    });
    let (http, seen) = http_server(|path| {
        if path.starts_with("/v2/stocks/bars") {
            (200, r#"{"bars":{"AAPL":[{"t":"2026-11-27T15:29:00Z","o":229.9,"h":230.1,"l":229.8,"c":230.0,"v":5000}]},"next_page_token":null}"#.to_string())
        } else if path.starts_with("/v2/stocks/trades") {
            (200, r#"{"trades":{"AAPL":[]},"next_page_token":null}"#.to_string())
        } else {
            (404, "{}".to_string())
        }
    })
    .await;
    // No key yet: it says so and doesn't connect.
    let keys = DataKeys::default();
    let mut venue = Alpaca::new(keys.clone());
    venue.stream_url = format!("ws://{addr}");
    venue.data_url = http;
    let hub = LiveHub::new(vec![Arc::new(venue)]);
    let sub = { let h = hub.clone(); tokio::spawn(async move { h.subscribe("alpaca", "AAPL", 60, 0).await }) };
    until(&hub, "asks for a key", |h| h.status().iter().any(|s| s.why.contains("Add your Alpaca API key"))).await;
    // A wrong secret: refused, with the reason.
    let mut v = std::collections::HashMap::new();
    v.insert("key_id".to_string(), "PKTEST".to_string());
    v.insert("secret".to_string(), "wrong".to_string());
    keys.set("alpaca", &v).unwrap();
    hub.reconnect("alpaca");
    until(&hub, "refused", |h| h.status().iter().any(|s| s.why.contains("didn't accept the API key"))).await;
    // The right one: logs in at once (no 60 s wait), subscribes, streams.
    v.insert("secret".to_string(), "right".to_string());
    keys.set("alpaca", &v).unwrap();
    hub.reconnect("alpaca");
    until(&hub, "live", |h| h.status().iter().any(|s| s.state == ConnState::Live)).await;
    // Opened before there was a key: its history failed then, and loads now.
    assert!(sub.await.unwrap().unwrap().history_error.is_some());
    let snap = hub.snapshot("alpaca", "AAPL", 60).await.unwrap();
    assert!(snap.history_error.is_none(), "{:?}", snap.history_error);
    assert_eq!(snap.minute_candles, 1);
    until(&hub, "two trades", |h| {
        let slots = h.slots.lock().unwrap();
        slots["alpaca"].syms["AAPL"].trades.len() == 2
    })
    .await;
    {
        let slots = hub.slots.lock().unwrap();
        let s = &slots["alpaca"].syms["AAPL"];
        // At the ask: buy; at the bid: sell.
        assert_eq!(s.trades.iter().map(|t| t.side).collect::<Vec<_>>(), vec![Some(Side::Buy), Some(Side::Sell)]);
        assert_eq!(s.book.best_bid().map(|(p, q)| (fixed_to_f64(p), q)), Some((230.0, 200.0)));
        assert_eq!(s.book.best_ask().map(|(p, q)| (fixed_to_f64(p), q)), Some((230.02, 300.0)));
    }
    // What the server saw: the login with the key, then the subscription.
    let mut msgs = Vec::new();
    while let Ok(m) = got_rx.try_recv() {
        msgs.push(m);
    }
    let auths: Vec<&(usize, String)> = msgs.iter().filter(|(_, t)| t.contains("\"auth\"")).collect();
    assert_eq!(auths.len(), 2);
    assert!(msgs.iter().any(|(c, t)| *c == 1 && t.contains("\"subscribe\"") && t.contains("AAPL")));
    // REST asked with the key header, split-adjusted IEX bars, newest first.
    let asked = seen.lock().unwrap().clone();
    let bars = asked.iter().find(|(p, _)| p.starts_with("/v2/stocks/bars")).expect("bars request");
    assert_eq!(bars.1, "pktest");
    for part in ["symbols=AAPL", "timeframe=1Min", "feed=iex", "adjustment=split", "sort=desc", "limit=60"] {
        assert!(bars.0.contains(part), "{} lacks {part}", bars.0);
    }
}

#[tokio::test]
async fn massive_logs_in_and_streams_trades_and_quotes() {
    use super::keys::DataKeys;
    use super::massive::{Market, Massive};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (got_tx, mut got_rx) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
        ws.send(Message::text(r#"[{"ev":"status","status":"connected","message":"Connected Successfully"}]"#)).await.unwrap();
        let Some(Ok(Message::Text(auth))) = ws.next().await else { return };
        got_tx.send(auth.to_string()).unwrap();
        ws.send(Message::text(r#"[{"ev":"status","status":"auth_success","message":"authenticated"}]"#)).await.unwrap();
        let Some(Ok(Message::Text(sub))) = ws.next().await else { return };
        got_tx.send(sub.to_string()).unwrap();
        ws.send(Message::text(r#"[{"ev":"status","status":"success","message":"subscribed to: T.AAPL"}]"#)).await.unwrap();
        ws.send(Message::text(r#"[{"ev":"Q","sym":"AAPL","bx":4,"bp":230.00,"bs":200,"ax":7,"ap":230.02,"as":300,"c":0,"t":1764689400500,"q":1,"z":3}]"#)).await.unwrap();
        ws.send(Message::text(r#"[{"ev":"T","sym":"AAPL","x":4,"i":"1","z":3,"p":230.02,"s":100,"c":[0],"t":1764689401000,"q":2},{"ev":"T","sym":"AAPL","x":4,"i":"2","z":3,"p":230.00,"s":40,"t":1764689401200,"q":3}]"#)).await.unwrap();
        while let Some(Ok(_)) = ws.next().await {}
    });
    let (http, seen) = http_server(|path| {
        if path.starts_with("/v2/aggs/ticker/AAPL/range/1/minute/") {
            (200, r#"{"adjusted":true,"results":[{"c":230.0,"h":230.1,"l":229.8,"o":229.9,"t":1764689340000,"v":5000,"n":10}],"resultsCount":1,"status":"OK","ticker":"AAPL"}"#.to_string())
        } else {
            (404, r#"{"status":"NOT_FOUND"}"#.to_string())
        }
    })
    .await;
    let mut venue = Massive::new(DataKeys::with(&[("massive", "key", "MKEY"), ("massive", "timing", "realtime")]), Market::Stocks);
    venue.realtime_ws = format!("ws://{addr}");
    venue.rest_url = http;
    let hub = LiveHub::new(vec![Arc::new(venue)]);
    let snap = hub.subscribe("massive", "AAPL", 60, 0).await.unwrap();
    assert!(snap.history_error.is_none(), "{:?}", snap.history_error);
    assert_eq!(snap.minute_candles, 1);
    until(&hub, "two trades", |h| {
        let slots = h.slots.lock().unwrap();
        slots["massive"].syms["AAPL"].trades.len() == 2
    })
    .await;
    {
        let slots = hub.slots.lock().unwrap();
        let s = &slots["massive"].syms["AAPL"];
        assert_eq!(s.trades.iter().map(|t| t.side).collect::<Vec<_>>(), vec![Some(Side::Buy), Some(Side::Sell)]);
        assert_eq!(s.book.best_ask().map(|(p, q)| (fixed_to_f64(p), q)), Some((230.02, 300.0)));
    }
    assert_eq!(serde_json::from_str::<serde_json::Value>(&got_rx.recv().await.unwrap()).unwrap(), serde_json::json!({"action":"auth","params":"MKEY"}));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&got_rx.recv().await.unwrap()).unwrap(), serde_json::json!({"action":"subscribe","params":"T.AAPL,Q.AAPL"}));
    let asked = seen.lock().unwrap().clone();
    assert!(asked[0].0.contains("adjusted=true") && asked[0].0.contains("sort=desc"), "{asked:?}");
}

#[tokio::test]
async fn databento_gateway_login_snapshot_and_trades() {
    use super::databento::{cram, Databento};
    use super::keys::DataKeys;
    use dbn::encode::{dbn::Encoder, EncodeRecord};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let key = "db-TESTKEY0123456789abcdefghijkl";
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (got_tx, mut got_rx) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut rd = BufReader::new(tcp);
        rd.get_mut().write_all(b"lsg_version=0.9.0\ncram=Q1W2E3R4T5\n").await.unwrap();
        let mut line = String::new();
        rd.read_line(&mut line).await.unwrap();
        got_tx.send(line.clone()).unwrap();
        let ok = line.starts_with(&format!("auth={}|", cram("Q1W2E3R4T5", key)));
        rd.get_mut().write_all(if ok { b"success=1|session_id=77\n".as_slice() } else { b"success=0|error=Authentication failed.\n".as_slice() }).await.unwrap();
        // Subscription and start.
        for _ in 0..2 {
            line.clear();
            rd.read_line(&mut line).await.unwrap();
            got_tx.send(line.clone()).unwrap();
        }
        // The DBN stream: metadata, the symbol's mapping, a book snapshot (clear + adds), a trade.
        let meta = dbn::Metadata::builder().dataset("GLBX.MDP3".to_string()).schema(Some(dbn::Schema::Mbo)).start(0).stype_in(Some(dbn::SType::Continuous)).stype_out(dbn::SType::InstrumentId).build();
        let mut bytes = Vec::new();
        {
            let mut enc = Encoder::new(&mut bytes, &meta).unwrap();
            enc.encode_record(&dbn::SymbolMappingMsg::new(42, 1, dbn::SType::Continuous, "NQ.v.0", dbn::SType::RawSymbol, "NQZ6", 0, u64::MAX).unwrap()).unwrap();
            let mbo = |action: u8, side: u8, id: u64, price: i64, size: u32, ts: u64| {
                let mut r = dbn::MboMsg::default();
                r.hd.instrument_id = 42;
                r.hd.ts_event = ts;
                r.action = action as std::os::raw::c_char;
                r.side = side as std::os::raw::c_char;
                r.order_id = id;
                r.price = price;
                r.size = size;
                r
            };
            const P: i64 = 1_000_000_000;
            enc.encode_record(&mbo(b'R', b'N', 0, i64::MAX, 0, 2)).unwrap();
            enc.encode_record(&mbo(b'A', b'B', 1, 21_000 * P, 5, 3)).unwrap();
            enc.encode_record(&mbo(b'A', b'B', 2, 21_000 * P, 2, 3)).unwrap();
            enc.encode_record(&mbo(b'A', b'A', 3, 21_000 * P + P / 4, 4, 3)).unwrap();
            // A buyer lifts 1 at 21000.25: the trade, then the order's cancel.
            enc.encode_record(&mbo(b'T', b'B', 0, 21_000 * P + P / 4, 1, 1_764_689_401_000_000_000)).unwrap();
            enc.encode_record(&mbo(b'C', b'A', 3, 21_000 * P + P / 4, 1, 1_764_689_401_000_000_001)).unwrap();
        }
        // Split mid-record: the decoder must wait for the rest.
        let (a, b) = bytes.split_at(bytes.len() / 2 + 3);
        rd.get_mut().write_all(a).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        rd.get_mut().write_all(b).await.unwrap();
        // Heartbeats (system messages) keep it alive.
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let mut hb = Vec::new();
            {
                let mut enc = dbn::encode::dbn::RecordEncoder::new(&mut hb);
                enc.encode_record(&dbn::SystemMsg::new(0, None, "Heartbeat").unwrap()).unwrap();
            }
            if rd.get_mut().write_all(&hb).await.is_err() {
                return;
            }
        }
    });
    let mut venue = Databento::new(DataKeys::with(&[("databento", "key", key)]));
    venue.gateway = addr.to_string();
    venue.hist_url = "http://127.0.0.1:9".into(); // no history here: it just fails
    let hub = LiveHub::new(vec![Arc::new(venue)]);
    let snap = hub.subscribe("databento", "NQ", 60, 0).await.unwrap();
    assert!(snap.history_error.is_some());
    until(&hub, "live", |h| h.status().iter().any(|s| s.state == ConnState::Live)).await;
    until(&hub, "a trade", |h| {
        let slots = h.slots.lock().unwrap();
        slots["databento"].syms["NQ"].trades.len() == 1
    })
    .await;
    // The book has to settle after the trade's cancel.
    until(&hub, "the book", |h| {
        let slots = h.slots.lock().unwrap();
        slots["databento"].syms["NQ"].book.best_ask().map(|(_, q)| q) == Some(3.0)
    })
    .await;
    {
        let slots = hub.slots.lock().unwrap();
        let s = &slots["databento"].syms["NQ"];
        let t = s.trades[0];
        assert_eq!((fixed_to_f64(t.px), t.qty, t.side), (21000.25, 1.0, Some(Side::Buy)));
        assert_eq!(s.book.best_bid().map(|(p, q)| (fixed_to_f64(p), q)), Some((21000.0, 7.0)));
    }
    let auth = got_rx.recv().await.unwrap();
    assert!(auth.contains("|dataset=GLBX.MDP3|encoding=dbn|") && !auth.contains(key), "{auth}");
    assert_eq!(got_rx.recv().await.unwrap(), "schema=mbo|stype_in=continuous|symbols=NQ.v.0|snapshot=1|is_last=1\n");
    assert_eq!(got_rx.recv().await.unwrap(), "start_session\n");
}

/// The real Coinbase venue against a local Coinbase: live trades now, an hour of past trades on
/// the trades endpoint (one every 0.3 s, ids consecutive). The footprint must reach back an hour.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn coinbase_backfill_end_to_end() {
    use super::types::fmt_rfc3339_ns;
    let now = now_ns();
    const N: u64 = 12_000; // an hour at one trade every 0.3 s
    let t_of = move |id: u64| now - ((N - id) as i64 + 1) * 300_000_000;
    let (http, seen) = http_server(move |path| {
        if path.contains("/candles") {
            return (200, r#"{"candles":[]}"#.into());
        }
        if let Some(q) = path.strip_prefix("/BTC-USD/trades?limit=1000") {
            let below = q.strip_prefix("&after=").and_then(|c| c.parse::<u64>().ok()).unwrap_or(N + 1);
            let hi = below.saturating_sub(1).min(N);
            let lo = hi.saturating_sub(999).max(1);
            let list: Vec<_> = (lo..=hi).rev().map(|id| serde_json::json!({"time": fmt_rfc3339_ns(t_of(id)), "trade_id": id, "price": "91000.00", "size": "0.01", "side": if id % 2 == 0 { "buy" } else { "sell" }})).collect();
            return (200, serde_json::Value::Array(list).to_string());
        }
        (404, "{}".into())
    })
    .await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        for _ in 0..2 {
            let (tcp, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                for _ in 0..3 {
                    let _ = ws.next().await;
                }
                let live = fmt_rfc3339_ns(now + 50_000_000);
                let _ = ws.send(Message::Text(trades(1, "update", &[(N + 1, "91000.00", "0.01", "SELL", &live)]).into())).await;
                let _ = ws.send(Message::Text(heartbeat(2).into())).await;
                tokio::time::sleep(Duration::from_secs(60)).await;
            });
        }
    });
    let v = super::coinbase::Coinbase { ws_url: format!("ws://{ws_addr}"), rest_url: http.clone(), trades_url: http.clone(), derivatives: false };
    let hub = LiveHub::new(vec![Arc::new(v)]);
    // An earlier, short session saved a few minutes of live trades (ids N-1000..N-400) and was
    // closed before its own past trades finished loading: nothing older is on disk.
    let dir = std::env::temp_dir().join(format!("b3ar-cb-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let island: Vec<Trade> = (N - 1000..=N - 400).map(|id| Trade { ts_ns: t_of(id), px: 91_000 * SCALE, qty: 0.01, side: Some(Side::Buy), id }).collect();
    let cache = TradeCache::new(dir.clone());
    cache.append("coinbase", "BTC-USD", &island).unwrap();
    cache.add_segments("coinbase", "BTC-USD", &[(island[0].ts_ns, island.last().unwrap().ts_ns)]).unwrap();
    hub.set_cache_dir(dir.clone());
    hub.subscribe("coinbase", "BTC-USD", 60, 1).await.unwrap();
    for _ in 0..600 {
        let st = backfill_state(&hub).0;
        if st == "done" || st == "error" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let (state, _, n) = backfill_state(&hub);
    let err = hub.slots.lock().unwrap()["coinbase"].syms["BTC-USD"].backfill.error.clone();
    let reqs = seen.lock().unwrap().iter().filter(|(p, _)| p.contains("/trades")).count();
    assert_eq!(state, "done", "{err:?} after {reqs} requests");
    // Every trade in the hour (id 1 is just outside it) plus the live one: the hour before the
    // saved minutes is downloaded too, not just the time since them.
    assert_eq!(n as u64, N, "{reqs} requests");
    // On disk: the whole hour as one range, each trade once (the saved island wasn't written again).
    let segs = cache.segments("coinbase", "BTC-USD");
    assert_eq!(segs.len(), 1, "{segs:?}");
    assert!(segs[0].0 <= t_of(2) && segs[0].1 >= t_of(N), "{segs:?}");
    let day_bytes: u64 = std::fs::read_dir(cache.dir("coinbase", "BTC-USD")).unwrap().flatten().filter(|f| f.file_name().to_string_lossy().ends_with(".trades")).map(|f| f.metadata().unwrap().len()).sum();
    let on_disk = cache.load("coinbase", "BTC-USD", 0, i64::MAX).len() as u64;
    assert_eq!(on_disk, N - 1, "every past trade saved");
    assert_eq!(day_bytes / super::cache::REC as u64, on_disk, "no trade written twice");

    // Next launch: the disk holds the hour from its start, so only the newest page is fetched.
    let before = seen.lock().unwrap().iter().filter(|(p, _)| p.contains("/trades")).count();
    let v = super::coinbase::Coinbase { ws_url: format!("ws://{ws_addr}"), rest_url: http.clone(), trades_url: http.clone(), derivatives: false };
    let hub2 = LiveHub::new(vec![Arc::new(v)]);
    hub2.set_cache_dir(dir.clone());
    hub2.subscribe("coinbase", "BTC-USD", 60, 1).await.unwrap();
    until(&hub2, "second launch", |h| backfill_state(h).0 == "done").await;
    let again = seen.lock().unwrap().iter().filter(|(p, _)| p.contains("/trades")).count() - before;
    assert!(again <= 1, "{again} trade requests: only the newest page at most");
    assert_eq!(backfill_state(&hub2).2 as u64, N, "the hour from disk plus the live trade");
    let _ = std::fs::remove_dir_all(dir);
}

/// The Rithmic venue against a local fake R|Protocol server: logs in to the ticker and
/// history plants, finds the front month, subscribes, and turns its pushes into a book and trades.
#[cfg(has_rithmic)]
#[tokio::test]
async fn rithmic_front_month_book_and_trades() {
    use super::keys::DataKeys;
    use super::rithmic::Rithmic;
    use ::rithmic::prost::Message as _;
    use ::rithmic::proto::{Envelope, Template};
    use ::rithmic::rti;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (got_tx, mut got_rx) = mpsc::unbounded_channel::<(i32, Vec<u8>)>();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let got = got_tx.clone();
            tokio::spawn(async move {
                let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let send = |m: Vec<u8>| Message::binary(m);
                while let Some(Ok(m)) = ws.next().await {
                    let Message::Binary(b) = m else { continue };
                    let env = Envelope::decode(&b[..]).unwrap();
                    let _ = got.send((env.template_id, b.to_vec()));
                    let user_msg = env.user_msg.clone();
                    let ok = vec!["0".to_string()];
                    let reply: Vec<Vec<u8>> = match env.template_id {
                        10 => vec![rti::ResponseLogin { user_msg, rp_code: ok, heartbeat_interval: Some(60.0), ..rti::ResponseLogin::new() }.encode_to_vec()],
                        113 => vec![rti::ResponseFrontMonthContract { user_msg, rp_code: ok, symbol: Some("NQ".into()), trading_symbol: Some("NQH7".into()), trading_exchange: Some("CME".into()), ..rti::ResponseFrontMonthContract::new() }.encode_to_vec()],
                        202 => vec![rti::ResponseTimeBarReplay { user_msg, rp_code: vec!["7".into(), "no data".into()], ..rti::ResponseTimeBarReplay::new() }.encode_to_vec()],
                        206 => vec![rti::ResponseTickBarReplay { user_msg, rp_code: vec!["7".into(), "no data".into()], ..rti::ResponseTickBarReplay::new() }.encode_to_vec()],
                        100 => {
                            let book = rti::OrderBook { symbol: Some("NQH7".into()), exchange: Some("CME".into()), update_type: Some(7), bid_price: vec![21000.0, 20999.75], bid_size_64: vec![5, 2], ask_price: vec![21000.25], ask_size_64: vec![4], ..rti::OrderBook::new() };
                            let trade = rti::LastTrade { symbol: Some("NQH7".into()), exchange: Some("CME".into()), presence_bits: Some(1), trade_price: Some(21000.25), trade_size_64: Some(1), aggressor: Some(1), source_ssboe: Some(1_764_689_401), source_usecs: Some(0), ..rti::LastTrade::new() };
                            let snapshot = rti::LastTrade { is_snapshot: Some(true), ..trade.clone() };
                            vec![rti::ResponseMarketDataUpdate { user_msg, rp_code: ok, ..rti::ResponseMarketDataUpdate::new() }.encode_to_vec(), book.encode_to_vec(), snapshot.encode_to_vec(), trade.encode_to_vec()]
                        }
                        _ => vec![],
                    };
                    for r in reply {
                        if ws.send(send(r)).await.is_err() {
                            return;
                        }
                    }
                }
            });
        }
    });
    let keys = DataKeys::with(&[("rithmic", "user", "u"), ("rithmic", "password", "p"), ("rithmic", "system", "Rithmic Test"), ("rithmic", "gateway", &format!("ws://{addr}"))]);
    let hub = LiveHub::new(vec![Arc::new(Rithmic::new(keys))]);
    let _snap = hub.subscribe("rithmic", "NQ", 60, 0).await.unwrap();
    until(&hub, "live", |h| h.status().iter().any(|s| s.state == ConnState::Live)).await;
    until(&hub, "a trade", |h| h.slots.lock().unwrap()["rithmic"].syms["NQ"].trades.len() == 1).await;
    until(&hub, "the book", |h| h.slots.lock().unwrap()["rithmic"].syms["NQ"].book.best_ask().is_some()).await;
    {
        let slots = hub.slots.lock().unwrap();
        let s = &slots["rithmic"].syms["NQ"];
        let t = s.trades[0];
        assert_eq!((fixed_to_f64(t.px), t.qty, t.side, t.ts_ns), (21000.25, 1.0, Some(Side::Buy), 1_764_689_401_000_000_000));
        assert_eq!(s.book.best_bid().map(|(p, q)| (fixed_to_f64(p), q)), Some((21000.0, 5.0)));
        assert_eq!(s.book.best_ask().map(|(p, q)| (fixed_to_f64(p), q)), Some((21000.25, 4.0)));
    }
    // The ticker plant logged in, found the front month and subscribed to its trades and book.
    let mut seen = Vec::new();
    while let Ok((id, body)) = got_rx.try_recv() {
        if id == 100 {
            let rq = rti::RequestMarketDataUpdate::decode(&body[..]).unwrap();
            assert_eq!((rq.symbol(), rq.exchange(), rq.update_bits()), ("NQH7", "CME", 1 | 4));
        }
        if id == 10 {
            let rq = rti::RequestLogin::decode(&body[..]).unwrap();
            assert_eq!((rq.user(), rq.system_name(), rq.app_name()), ("u", "Rithmic Test", "FutureCharts"));
        }
        seen.push(id);
    }
    for id in [10, 113, 100] {
        assert!(seen.contains(&id), "{seen:?}");
    }
}

/// A local stand-in for Ironbeam's REST API: answers by (method, path) and logs each request's
/// method, path, `Authorization` header and body.
async fn ironbeam_rest(reply: impl Fn(&str, &str) -> (u16, String) + Send + Sync + 'static) -> (String, Arc<Mutex<Vec<[String; 4]>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let reply = Arc::new(reply);
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut tcp, _)) = listener.accept().await else { return };
            let (reply, log) = (reply.clone(), log.clone());
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let head_end = loop {
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                    match tcp.read(&mut chunk).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let header = |name: &str| head.lines().find_map(|l| l.to_ascii_lowercase().starts_with(name).then(|| l[name.len()..].trim().to_string())).unwrap_or_default();
                let len: usize = header("content-length:").parse().unwrap_or(0);
                while buf.len() < head_end + len {
                    match tcp.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let body = String::from_utf8_lossy(&buf[head_end..]).to_string();
                let mut words = head.split_whitespace();
                let (method, path) = (words.next().unwrap_or("").to_string(), words.next().unwrap_or("").to_string());
                log.lock().unwrap().push([method.clone(), path.clone(), header("authorization:"), body]);
                let (status, body) = reply(&method, &path);
                let resp = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
                let _ = tcp.write_all(resp.as_bytes()).await;
            });
        }
    });
    (format!("http://{addr}"), seen)
}

#[tokio::test]
async fn ironbeam_logs_in_resolves_the_front_month_and_streams() {
    use super::ironbeam::Ironbeam;
    use super::keys::DataKeys;
    // The stream: every connection gets a time bar (for the history load) and, once the
    // subscription has had time to happen, a ping, trades and the book.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_addr = listener.local_addr().unwrap();
    let (uri_tx, mut uri_rx) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else { return };
            let uri_tx = uri_tx.clone();
            tokio::spawn(async move {
                let cb = |req: &tokio_tungstenite::tungstenite::handshake::server::Request, resp| {
                    let _ = uri_tx.send(req.uri().to_string());
                    Ok(resp)
                };
                let Ok(mut ws) = tokio_tungstenite::accept_hdr_async(tcp, cb).await else { return };
                let _ = ws.send(Message::text(r#"{"ti":[{"t":1764689400000,"o":21000,"h":21001,"l":20999.5,"c":21000.75,"v":120,"tc":40,"i":"TimeBars_1"}]}"#)).await;
                tokio::time::sleep(Duration::from_millis(400)).await;
                let _ = ws.send(Message::text(r#"{"p":{"ping":"ping"}}"#)).await;
                let _ = ws.send(Message::text(r#"{"tr":[{"s":"XCME:NQ.H27","p":21000.25,"sz":2,"st":1764689401000,"as":1,"tid":7},{"s":"XCME:NQ.H27","p":21000,"sz":1,"st":1764689401200,"as":2,"tid":8}]}"#)).await;
                let _ = ws.send(Message::text(r#"{"d":[{"s":"XCME:NQ.H27","b":[{"l":0,"p":21000,"sz":11},{"l":1,"p":20999.75,"sz":6}],"a":[{"l":0,"p":21000.25,"sz":4}]}]}"#)).await;
                while let Some(Ok(_)) = ws.next().await {}
            });
        }
    });
    let ok = || (200, r#"{"status":"OK","message":"OK"}"#.to_string());
    let (http, seen) = ironbeam_rest(move |method, path| match (method, path) {
        ("POST", "/auth") => (200, r#"{"token":"TOK+1","status":"OK","message":"OK"}"#.into()),
        ("GET", "/stream/create") => (200, r#"{"streamId":"s-1","status":"OK"}"#.into()),
        ("GET", "/info/symbol/search/futures/XCME/NQ") => (200, r#"{"symbols":[{"symbol":"XCME:NQ.M27","maturityMonth":"JUN","maturityYear":2027},{"symbol":"XCME:NQ.H27","maturityMonth":"MAR","maturityYear":2027}],"status":"OK"}"#.into()),
        ("GET", p) if p.starts_with("/market/quotes?") => (200, r#"{"Quotes":[{"s":"XCME:NQ.H27","tv":250000},{"s":"XCME:NQ.M27","tv":900}],"status":"OK"}"#.into()),
        ("GET", p) if p.starts_with("/info/security/definitions?") => (200, r#"{"securityDefinitions":[{"exchSym":"XCME:NQ.H27","minPriceIncrement":0.25}],"status":"OK"}"#.into()),
        ("GET", p) if p.starts_with("/market/trades/subscribe/s-1?") || p.starts_with("/market/depths/subscribe/s-1?") => ok(),
        ("POST", "/indicator/s-1/timeBars/subscribe") => (200, r#"{"indicatorId":"TimeBars_1","valueNames":[],"valueTypes":[],"status":"OK"}"#.into()),
        ("DELETE", _) | ("POST", "/logout") => ok(),
        _ => (404, r#"{"status":"ERROR","message":"not here"}"#.into()),
    })
    .await;
    let mut venue = Ironbeam::new(DataKeys::with(&[("ironbeam", "user", "u1"), ("ironbeam", "apikey", "KEY1")]));
    venue.base = Some(http);
    venue.ws_base = Some(format!("ws://{ws_addr}"));
    let hub = LiveHub::new(vec![Arc::new(venue)]);
    let snap = hub.subscribe("ironbeam", "NQ", 60, 0).await.unwrap();
    assert!(snap.history_error.is_none(), "{:?}", snap.history_error);
    assert_eq!(snap.minute_candles, 1);
    until(&hub, "two trades and the book", |h| {
        let slots = h.slots.lock().unwrap();
        let s = &slots["ironbeam"].syms["NQ"];
        s.trades.len() == 2 && s.book.best_bid().is_some()
    })
    .await;
    {
        let slots = hub.slots.lock().unwrap();
        let s = &slots["ironbeam"].syms["NQ"];
        assert_eq!(s.trades.iter().map(|t| (fixed_to_f64(t.px), t.qty, t.side)).collect::<Vec<_>>(), vec![(21000.25, 2.0, Some(Side::Buy)), (21000.0, 1.0, Some(Side::Sell))]);
        assert_eq!(s.book.best_bid().map(|(p, q)| (fixed_to_f64(p), q)), Some((21000.0, 11.0)));
        assert_eq!(s.book.best_ask().map(|(p, q)| (fixed_to_f64(p), q)), Some((21000.25, 4.0)));
    }
    let log = seen.lock().unwrap().clone();
    // Logged in once with the username and key; every other request carries the token.
    let auth: Vec<_> = log.iter().filter(|r| r[1] == "/auth").collect();
    assert_eq!(auth.len(), 1, "{log:?}");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&auth[0][3]).unwrap(), serde_json::json!({"username":"u1","apikey":"KEY1"}));
    assert!(log.iter().filter(|r| r[1] != "/auth").all(|r| r[2] == "Bearer TOK+1"), "{log:?}");
    // The front month by volume, its book as price levels, and the bars' load.
    assert!(log.iter().any(|r| r[1] == "/market/trades/subscribe/s-1?symbols=XCME%3ANQ.H27"), "{log:?}");
    assert!(log.iter().any(|r| r[1] == "/market/depths/subscribe/s-1?symbols=XCME%3ANQ.H27"), "{log:?}");
    let bars = log.iter().find(|r| r[1] == "/indicator/s-1/timeBars/subscribe").expect("a time bar subscription");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&bars[3]).unwrap(), serde_json::json!({"symbol":"XCME:NQ.H27","period":1,"barType":"MINUTE","loadSize":5000}));
    // The stream's address carries the token (encoded).
    let uri = uri_rx.recv().await.unwrap();
    assert_eq!(uri, "/stream/s-1?token=TOK%2B1");
}

#[tokio::test]
async fn ironbeam_waits_for_a_login_and_says_why_a_refused_one_failed() {
    use super::ironbeam::{Ironbeam, NEED_LOGIN};
    use super::keys::DataKeys;
    let (http, _seen) = ironbeam_rest(|_, _| (401, r#"{"status":"ERROR","message":"Invalid API key"}"#.into())).await;
    let mut venue = Ironbeam::new(DataKeys::with(&[]));
    venue.base = Some(http.clone());
    assert_eq!(venue.check(), Err(NEED_LOGIN.to_string()));
    let mut venue = Ironbeam::new(DataKeys::with(&[("ironbeam", "user", "u1"), ("ironbeam", "apikey", "BAD")]));
    venue.base = Some(http);
    let hub = LiveHub::new(vec![Arc::new(venue)]);
    let _ = hub.subscribe("ironbeam", "NQ", 60, 0).await;
    until(&hub, "the refusal", |h| h.status().iter().any(|s| s.venue == "ironbeam" && s.why.contains("Invalid API key") && s.why.contains("retrying in 60 s"))).await;
}
