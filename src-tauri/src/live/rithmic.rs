//! Rithmic: CME Group futures through R|Protocol (protobuf over WebSocket), on your own
//! Rithmic login (a broker or prop firm account with market data).
//!
//! - Live: the ticker plant. A chart's "NQ" is the front month Rithmic names ("NQH7",
//!   followed when it rolls); trades come with the aggressor's side, and the book is your
//!   choice (Settings → Data sources): price levels ("l2", the default) or the best bid and ask
//!   ("l1").
//! - History: the history plant. Minute and hour bars, and past trades (tick replay) for
//!   footprints, of the current front month.
//! - One login per Rithmic user and plant: logging in elsewhere with the same user (R|Trader
//!   Pro, another app) logs this one out. Twice in ten minutes and it stops trying until you
//!   reconnect from Settings.
//!
//! Needs the crate built with Rithmic's protos (crates/rithmic/README.md); otherwise the
//! venue is there but says so.

#[cfg(has_rithmic)]
pub use imp::Rithmic;
#[cfg(not(has_rithmic))]
pub use stub::Rithmic;

pub const NEED_LOGIN: &str = "Add your Rithmic login (user, password and system) in Settings → Data sources";

pub use super::cme::{product_of, snap};

/// A trade's exchange time from Rithmic's fields: `source_*` is the exchange's, the rest
/// Rithmic's. `nsecs` is the nanoseconds within the second, or (some feeds) just the part
/// after the microseconds.
pub fn trade_ns(source_ssboe: Option<i32>, source_usecs: Option<i32>, source_nsecs: Option<i32>, ssboe: Option<i32>, usecs: Option<i32>) -> Option<i64> {
    const S: i64 = 1_000_000_000;
    if let Some(ss) = source_ssboe.filter(|&s| s > 0) {
        let us = source_usecs.filter(|u| (0..1_000_000).contains(u)).map(i64::from);
        let ns = source_nsecs.filter(|n| (0..1_000_000_000).contains(n)).map(i64::from);
        let sub = match (us, ns) {
            (Some(u), Some(n)) if n / 1000 == u => n,
            (Some(u), Some(n)) if n < 1000 => u * 1000 + n,
            (None, Some(n)) => n,
            (Some(u), _) => u * 1000,
            (None, None) => 0,
        };
        return Some(i64::from(ss) * S + sub);
    }
    let ss = ssboe.filter(|&s| s > 0)?;
    Some(i64::from(ss) * S + usecs.filter(|u| (0..1_000_000).contains(u)).map_or(0, |u| i64::from(u) * 1000))
}

#[cfg(not(has_rithmic))]
mod stub {
    use super::super::conn::{BoxFut, Parser, Resync, Venue};
    use super::super::keys::DataKeys;
    use super::super::types::{Candle, MarketEvent};

    const NO_PROTOS: &str = "This build has no Rithmic support: it needs Rithmic's R|Protocol files (see src-tauri/crates/rithmic/README.md)";

    pub struct Rithmic;

    impl Rithmic {
        pub fn new(_keys: DataKeys) -> Self {
            Rithmic
        }
    }

    impl Venue for Rithmic {
        fn id(&self) -> &'static str {
            "rithmic"
        }
        fn url(&self) -> String {
            String::new()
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
            Err(NO_PROTOS.into())
        }
        fn history(&self, _symbol: String, _granularity: u32, _end: Option<i64>, _count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
            Box::pin(async { Err(NO_PROTOS.to_string()) })
        }
        fn has_past_trades(&self) -> bool {
            false
        }
    }
}

#[cfg(has_rithmic)]
mod imp {
    use super::super::conn::{retry_note, wait_or_ctl, BoxFut, ConnEvent, ConnState, Ctl, Parser, ProductInfo, Resync, Venue};
    use super::super::keys::DataKeys;
    use super::super::types::{live_id_seed, BookSide, Candle, Fixed, LevelUpdate, MarketEvent, Side, Trade, SCALE};
    use super::{product_of, snap, trade_ns, NEED_LOGIN};
    use rithmic::{bits, rti, BarKind, Client, Config, Credentials, Event, HistoryPlant, Status, TickerPlant};
    use std::collections::{BTreeSet, HashMap, HashSet};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::sync::mpsc;

    /// A contract as Rithmic names it.
    #[derive(Clone, Debug, PartialEq)]
    struct Contract {
        symbol: String,
        exchange: String,
        tick: f64,
    }

    /// The logged-in plants, for one set of credentials.
    struct Open {
        fingerprint: String,
        client: Client,
        /// The ticker plant and its number (events of a plant closed since are ignored).
        ticker: Option<(TickerPlant, u64)>,
        history: Option<HistoryPlant>,
    }

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    enum Which {
        Ticker,
        History,
    }

    /// Shared by the live connection and the history requests: Rithmic allows one login per
    /// user and plant, so both use the same plants.
    #[derive(Default)]
    struct Shared {
        open: tokio::sync::Mutex<Option<Open>>,
        /// Where the plants' events go (the live connection, while it runs).
        sink: Mutex<Option<mpsc::UnboundedSender<(Which, u64, Event)>>>,
        plants: std::sync::atomic::AtomicU64,
        /// Chart symbol → its contract (the front month for a root).
        contracts: Mutex<HashMap<String, Contract>>,
    }

    pub struct Rithmic {
        pub keys: DataKeys,
        shared: Arc<Shared>,
    }

    impl Rithmic {
        pub fn new(keys: DataKeys) -> Self {
            Rithmic { keys, shared: Arc::default() }
        }

        fn get(&self, field: &str) -> String {
            self.keys.get("rithmic", field)
        }

        fn config(&self) -> Result<(Config, String), String> {
            let (user, password, system) = (self.get("user"), self.get("password"), self.get("system"));
            if user.is_empty() || password.is_empty() || system.is_empty() {
                return Err(NEED_LOGIN.into());
            }
            let url = gateway_url(&self.get("gateway"), &system);
            let app = self.get("app");
            let app_name = if app.is_empty() { "FutureCharts".to_string() } else { app };
            let fingerprint = format!("{user}\n{password}\n{system}\n{url}\n{app_name}");
            let creds = Credentials { user, password, system_name: system, app_name, app_version: env!("CARGO_PKG_VERSION").into() };
            Ok((Config::new(url, creds), fingerprint))
        }

        /// The book picked in Settings: "l2" (price levels, the default) or "l1".
        fn depth(&self) -> &'static str {
            if self.get("depth") == "l1" {
                "l1"
            } else {
                "l2"
            }
        }

        fn bits(&self) -> u32 {
            bits::LAST_TRADE | if self.depth() == "l1" { bits::BBO } else { bits::ORDER_BOOK }
        }

        /// The open plants for the current settings (a new login when they changed).
        async fn open(&self) -> Result<tokio::sync::MutexGuard<'_, Option<Open>>, String> {
            let (cfg, fingerprint) = self.config()?;
            let mut open = self.shared.open.lock().await;
            if open.as_ref().is_some_and(|o| o.fingerprint != fingerprint) {
                close(open.take()).await;
                self.shared.contracts.lock().unwrap().clear();
            }
            if open.is_none() {
                *open = Some(Open { fingerprint, client: Client::new(cfg), ticker: None, history: None });
            }
            Ok(open)
        }

        async fn ticker(&self) -> Result<(TickerPlant, u64), rithmic::Error> {
            let mut open = self.open().await.map_err(rithmic::Error::Connect)?;
            let o = open.as_mut().unwrap();
            if let Some(t) = &o.ticker {
                return Ok(t.clone());
            }
            let (t, ev) = o.client.ticker().await?;
            let n = forward(&self.shared, Which::Ticker, ev);
            o.ticker = Some((t.clone(), n));
            Ok((t, n))
        }

        async fn history_plant(&self) -> Result<HistoryPlant, String> {
            let mut open = self.open().await?;
            let o = open.as_mut().unwrap();
            if let Some(h) = &o.history {
                return Ok(h.clone());
            }
            let (h, ev) = o.client.history().await.map_err(|e| format!("Rithmic history: {e}"))?;
            let _ = forward(&self.shared, Which::History, ev);
            o.history = Some(h.clone());
            Ok(h)
        }

        /// Logs the ticker plant out (nothing to show): the login is free for other apps.
        async fn close_ticker(&self) {
            let t = self.shared.open.lock().await.as_mut().and_then(|o| o.ticker.take());
            if let Some((t, _)) = t {
                t.close().await;
            }
        }

        async fn close_all(&self) {
            let o = self.shared.open.lock().await.take();
            close(o).await;
            self.shared.contracts.lock().unwrap().clear();
        }

        /// A chart symbol's contract: the front month of a root (and its rolls, as events).
        async fn contract(&self, symbol: &str) -> Result<Contract, String> {
            if let Some(c) = self.shared.contracts.lock().unwrap().get(symbol) {
                return Ok(c.clone());
            }
            let (product, dated) = product_of(symbol).ok_or_else(|| format!("{symbol} isn't a futures contract this app knows"))?;
            let c = if dated {
                Contract { symbol: symbol.to_string(), exchange: product.exchange.into(), tick: product.tick }
            } else {
                let (t, _) = self.ticker().await.map_err(|e| format!("Rithmic: {e}"))?;
                match t.front_month(product.code, product.exchange, true).await {
                    Ok(fm) => {
                        let exchange = if fm.trading_exchange().is_empty() { product.exchange.to_string() } else { fm.trading_exchange().to_string() };
                        Contract { symbol: fm.trading_symbol().to_string(), exchange, tick: product.tick }
                    }
                    // None named (Rithmic's test system often has none): the contract that expires next.
                    Err(fm_err) => match t.nearest_contract(product.code, product.exchange).await {
                        Ok((sym, exch)) => Contract { symbol: sym, exchange: if exch.is_empty() { product.exchange.into() } else { exch }, tick: product.tick },
                        Err(e) => return Err(format!("Rithmic has no front month for {symbol} ({fm_err}) and lists no {symbol} contract ({e})")),
                    },
                }
            };
            self.shared.contracts.lock().unwrap().insert(symbol.to_string(), c.clone());
            Ok(c)
        }
    }

    async fn close(open: Option<Open>) {
        let Some(o) = open else { return };
        if let Some((t, _)) = o.ticker {
            t.close().await;
        }
        if let Some(h) = o.history {
            h.close().await;
        }
    }

    /// Passes a plant's events to the live connection (dropped while there's none), numbered
    /// by plant. Returns the number.
    fn forward(shared: &Arc<Shared>, which: Which, mut ev: rithmic::Events) -> u64 {
        let n = shared.plants.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let shared = shared.clone();
        tokio::spawn(async move {
            while let Some(e) = ev.recv().await {
                if let Some(tx) = shared.sink.lock().unwrap().as_ref() {
                    let _ = tx.send((which, n, e));
                }
            }
        });
        n
    }

    fn now_s() -> i64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
    }

    impl Venue for Rithmic {
        fn id(&self) -> &'static str {
            "rithmic"
        }
        fn url(&self) -> String {
            self.config().map(|(c, _)| c.url).unwrap_or_default()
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
            self.config().map(|_| ())
        }
        fn custom(&self) -> bool {
            true
        }
        fn run_custom(self: Arc<Self>, ctl: mpsc::UnboundedReceiver<Ctl>, out: mpsc::UnboundedSender<ConnEvent>) -> BoxFut<()> {
            Box::pin(run(self, ctl, out))
        }
        fn idle_timeout(&self) -> Duration {
            // The plants watch their own connections.
            Duration::from_secs(3600)
        }
        fn history(&self, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> BoxFut<Result<Vec<Candle>, String>> {
            let me = self.handle();
            Box::pin(async move {
                let g = i64::from(granularity.max(60) / 60 * 60);
                let c = me.contract(&symbol).await?;
                let hp = me.history_plant().await?;
                let until = end.unwrap_or_else(now_s);
                // Futures trade about 23 hours a day, 5 days a week: ask for enough calendar time.
                let span = i64::from(count) * g;
                let start = until - span * 3 / 2 - 3 * 86_400;
                let bars = hp.time_bars(&c.symbol, &c.exchange, BarKind::Minute, (g / 60) as i32, start, until).await.map_err(|e| format!("Rithmic history: {e}"))?;
                let fx = |p: f64| snap(p, c.tick);
                // A bar's marker is its end.
                let mut out: Vec<Candle> = bars
                    .iter()
                    .map(|b| Candle { t: b.marker - g, open: fx(b.open), high: fx(b.high), low: fx(b.low), close: fx(b.close), volume: b.volume as f64 })
                    .filter(|k| end.is_none_or(|e| k.t < e))
                    .collect();
                let skip = out.len().saturating_sub(count as usize);
                Ok(out.split_off(skip))
            })
        }
        fn candle_sizes(&self) -> Vec<u32> {
            vec![60, 3600]
        }
        fn pages_forward(&self) -> bool {
            true
        }
        fn trades_after(&self, symbol: String, since_ns: i64) -> BoxFut<Result<(Vec<Trade>, i64), String>> {
            let me = self.handle();
            Box::pin(async move {
                let c = me.contract(&symbol).await?;
                let hp = me.history_plant().await?;
                let start = (since_ns + 1).div_euclid(SCALE);
                let end = now_s();
                if start > end {
                    return Ok((Vec::new(), since_ns));
                }
                let page = hp.tick_page(&c.symbol, &c.exchange, start, end).await.map_err(|e| format!("Rithmic history: {e}"))?;
                let trades = past_trades(&page.ticks, c.tick, since_ns);
                let next = match page.next {
                    Some(sec) => (sec * SCALE - 1).max(since_ns),
                    None => trades.last().map_or(since_ns, |t| t.ts_ns),
                };
                Ok((trades, next))
            })
        }
        fn page_pause(&self) -> Duration {
            Duration::from_millis(250)
        }
        fn products(&self) -> BoxFut<Result<Vec<ProductInfo>, String>> {
            Box::pin(async {
                Ok(super::super::cme::PRODUCTS
                    .iter()
                    .map(|p| ProductInfo { symbol: p.code.into(), base: p.code.into(), quote: "USD".into(), tick: p.tick, name: Some(format!("{} · front month", p.name)), contract_size: Some(p.per_point), asset: Some("futures".into()), ..Default::default() })
                    .collect())
            })
        }
    }

    impl Rithmic {
        /// A cheap copy for the futures history requests return (they outlive `&self`).
        fn handle(&self) -> Rithmic {
            Rithmic { keys: self.keys.clone(), shared: self.shared.clone() }
        }
    }

    /// Ticks after `since_ns` as trades. Ids number the trades within each second, so the same
    /// trade gets the same id whichever page it comes in.
    fn past_trades(ticks: &[rithmic::Tick], tick: f64, since_ns: i64) -> Vec<Trade> {
        let mut out = Vec::with_capacity(ticks.len());
        let (mut sec, mut n) = (i64::MIN, 0u64);
        for t in ticks {
            let s = t.ts_ns.div_euclid(SCALE);
            if s != sec {
                (sec, n) = (s, 0);
            }
            n += 1;
            if t.ts_ns <= since_ns || t.size == 0 {
                continue;
            }
            let side = t.aggressor.map(|a| if a == rithmic::Aggressor::Buy { Side::Buy } else { Side::Sell });
            out.push(Trade { ts_ns: t.ts_ns, px: snap(t.price, tick), qty: t.size as f64, side, id: n });
        }
        out
    }

    // ------------------------------------------------------------ the live connection

    /// The book of one contract, by price level.
    #[derive(Default)]
    struct Levels {
        levels: HashMap<(bool, Fixed), f64>,
        changed: HashSet<(bool, Fixed)>,
        /// Send the whole book next (first time, or after a clear).
        whole: bool,
        /// Inside a BEGIN…END set: wait for its end.
        open_set: bool,
    }

    impl Levels {
        fn new() -> Self {
            Levels { whole: true, ..Default::default() }
        }

        fn set(&mut self, bid: bool, px: Fixed, qty: f64) {
            if qty > 0.0 {
                self.levels.insert((bid, px), qty);
            } else {
                self.levels.remove(&(bid, px));
            }
            self.changed.insert((bid, px));
        }

        fn clear(&mut self) {
            self.levels.clear();
            self.changed.clear();
            self.whole = true;
        }

        fn take(&mut self, symbol: &str) -> Option<MarketEvent> {
            let lv = |(bid, px): (bool, Fixed), qty: f64| LevelUpdate { side: if bid { BookSide::Bid } else { BookSide::Ask }, px, qty };
            if self.whole {
                self.whole = false;
                self.changed.clear();
                return Some(MarketEvent::BookSnapshot { symbol: symbol.into(), levels: self.levels.iter().map(|(k, q)| lv(*k, *q)).collect() });
            }
            if self.changed.is_empty() {
                return None;
            }
            let levels = self.changed.drain().map(|k| lv(k, self.levels.get(&k).copied().unwrap_or(0.0))).collect();
            Some(MarketEvent::BookUpdate { symbol: symbol.into(), levels })
        }
    }

    /// Order book update types (`OrderBook.update_type`).
    const CLEAR: i32 = 1;
    const NO_BOOK: i32 = 2;
    const BEGIN: i32 = 4;
    const MIDDLE: i32 = 5;

    fn size(new: Option<u64>, old: Option<i32>) -> f64 {
        new.map(|v| v as f64).or(old.map(|v| f64::from(v.max(0)))).unwrap_or(0.0)
    }

    /// Turns the ticker plant's messages into market events.
    #[derive(Default)]
    pub(super) struct Decoder {
        /// Rithmic contract → (chart symbol, tick).
        by_contract: HashMap<String, (String, f64)>,
        books: HashMap<String, Levels>,
        /// Best bid and ask (l1).
        tops: HashMap<String, (Option<(Fixed, f64)>, Option<(Fixed, f64)>)>,
        seq: u64,
    }

    impl Decoder {
        fn watch(&mut self, contract: &str, symbol: &str, tick: f64) {
            self.by_contract.insert(contract.into(), (symbol.into(), tick));
            self.books.insert(symbol.into(), Levels::new());
            self.tops.remove(symbol);
        }

        fn unwatch(&mut self, contract: &str) {
            if let Some((sym, _)) = self.by_contract.remove(contract) {
                self.books.remove(&sym);
                self.tops.remove(&sym);
            }
        }

        /// After a reconnect the subscriptions start over, with a fresh book.
        fn reset(&mut self) {
            for b in self.books.values_mut() {
                b.clear();
            }
            self.tops.clear();
        }

        pub(super) fn trade(&mut self, t: &rti::LastTrade) -> Option<MarketEvent> {
            let (sym, tick) = self.by_contract.get(t.symbol())?.clone();
            // The last trade sent on subscribing isn't a new one.
            if t.is_snapshot() || t.presence_bits() & 1 == 0 {
                return None;
            }
            let qty = size(t.trade_size_64, t.trade_size);
            let ts_ns = trade_ns(t.source_ssboe, t.source_usecs, t.source_nsecs, t.ssboe, t.usecs)?;
            if qty <= 0.0 {
                return None;
            }
            let side = match t.aggressor {
                Some(1) => Some(Side::Buy),
                Some(2) => Some(Side::Sell),
                _ => None,
            };
            self.seq += 1;
            Some(MarketEvent::Trades { symbol: sym, trades: vec![Trade { ts_ns, px: snap(t.trade_price(), tick), qty, side, id: self.seq }], backfill: false })
        }

        pub(super) fn book(&mut self, b: &rti::OrderBook) -> Option<MarketEvent> {
            let (sym, tick) = self.by_contract.get(b.symbol())?.clone();
            let book = self.books.entry(sym.clone()).or_insert_with(Levels::new);
            let kind = b.update_type.unwrap_or(7);
            if kind == CLEAR || kind == NO_BOOK {
                book.clear();
                book.open_set = false;
                return book.take(&sym);
            }
            for (i, &px) in b.bid_price.iter().enumerate() {
                book.set(true, snap(px, tick), size(b.bid_size_64.get(i).copied(), b.bid_size.get(i).copied()));
            }
            for (i, &px) in b.ask_price.iter().enumerate() {
                book.set(false, snap(px, tick), size(b.ask_size_64.get(i).copied(), b.ask_size.get(i).copied()));
            }
            book.open_set = kind == BEGIN || kind == MIDDLE;
            if book.open_set {
                return None;
            }
            book.take(&sym)
        }

        pub(super) fn bbo(&mut self, q: &rti::BestBidOffer) -> Option<MarketEvent> {
            let (sym, tick) = self.by_contract.get(q.symbol())?.clone();
            let top = self.tops.entry(sym.clone()).or_default();
            let (has, cleared) = (q.presence_bits(), q.clear_bits());
            if cleared & 1 != 0 {
                top.0 = None;
            }
            if cleared & 2 != 0 {
                top.1 = None;
            }
            if has & 1 != 0 {
                let s = size(q.bid_size_64, q.bid_size);
                top.0 = (s > 0.0).then(|| (snap(q.bid_price(), tick), s));
            }
            if has & 2 != 0 {
                let s = size(q.ask_size_64, q.ask_size);
                top.1 = (s > 0.0).then(|| (snap(q.ask_price(), tick), s));
            }
            let mut levels = Vec::new();
            if let Some((px, qty)) = top.0 {
                levels.push(LevelUpdate { side: BookSide::Bid, px, qty });
            }
            if let Some((px, qty)) = top.1 {
                levels.push(LevelUpdate { side: BookSide::Ask, px, qty });
            }
            Some(MarketEvent::BookSnapshot { symbol: sym, levels })
        }
    }

    /// What the live connection is subscribed to: chart symbol → contract.
    type Subs = HashMap<String, Contract>;

    async fn run(v: Arc<Rithmic>, mut ctl: mpsc::UnboundedReceiver<Ctl>, out: mpsc::UnboundedSender<ConnEvent>) {
        let (tx, mut events) = mpsc::unbounded_channel();
        *v.shared.sink.lock().unwrap() = Some(tx);
        let state = |s: ConnState, why: &str| {
            let _ = out.send(ConnEvent::State(s, why.to_string()));
        };
        let mut symbols: BTreeSet<String> = BTreeSet::new();
        let mut backoff = Duration::from_secs(1);
        'outer: loop {
            if symbols.is_empty() {
                v.close_ticker().await;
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
            let (ticker, plant) = match v.ticker().await {
                Ok(t) => t,
                Err(e) => {
                    let refused = matches!(e, rithmic::Error::LoginRefused { .. });
                    let pause = if refused { Duration::from_secs(60) } else { backoff };
                    let why = if refused { refused_why(&v, &e) } else { e.to_string() };
                    state(ConnState::Reconnecting, &format!("{why}; {}", retry_note(pause)));
                    if wait_or_ctl(&mut ctl, &mut symbols, pause).await {
                        break 'outer;
                    }
                    if !refused {
                        backoff = (backoff * 2).min(Duration::from_secs(30));
                    }
                    continue;
                }
            };
            backoff = Duration::from_secs(1);
            match session(&v, &ticker, plant, &mut symbols, &mut ctl, &mut events, &out).await {
                Ended::Stop => break 'outer,
                Ended::Settings => v.close_all().await,
                Ended::Closed => {}
            }
        }
        *v.shared.sink.lock().unwrap() = None;
        v.close_all().await;
    }

    fn refused_why(v: &Rithmic, e: &rithmic::Error) -> String {
        let system = v.get("system");
        refused(e, &gateway_url(&v.get("gateway"), &system), &system)
    }

    enum Ended {
        Stop,
        /// The settings changed: log in again with them.
        Settings,
        /// The plant closed (symbols emptied, or it went away).
        Closed,
    }

    #[allow(clippy::too_many_arguments)]
    async fn session(
        v: &Rithmic,
        ticker: &TickerPlant,
        plant: u64,
        symbols: &mut BTreeSet<String>,
        ctl: &mut mpsc::UnboundedReceiver<Ctl>,
        events: &mut mpsc::UnboundedReceiver<(Which, u64, Event)>,
        out: &mpsc::UnboundedSender<ConnEvent>,
    ) -> Ended {
        let state = |s: ConnState, why: &str| {
            let _ = out.send(ConnEvent::State(s, why.to_string()));
        };
        let market = |e: MarketEvent| {
            let _ = out.send(ConnEvent::Market(e));
        };
        let bits = v.bits();
        let mut subs: Subs = HashMap::new();
        // Numbered on from the last session's trades (a restart would otherwise repeat their ids).
        let mut dec = Decoder { seq: live_id_seed(), ..Default::default() };
        // Symbols that couldn't be subscribed (not asked again until the list changes).
        let mut failed: HashSet<String> = HashSet::new();
        sync(v, ticker, symbols, &mut subs, &mut failed, &mut dec, bits, &market).await;
        state(ConnState::Live, "");
        loop {
            tokio::select! {
                c = ctl.recv() => match c {
                    Some(Ctl::SetSymbols(s)) => {
                        if s == *symbols { continue; }
                        *symbols = s;
                        failed.clear();
                        if symbols.is_empty() {
                            unsync(ticker, &mut subs, &mut dec, bits).await;
                            return Ended::Closed;
                        }
                        sync(v, ticker, symbols, &mut subs, &mut failed, &mut dec, bits, &market).await;
                    }
                    Some(Ctl::Reconnect) => return Ended::Settings,
                    Some(Ctl::Stop) | None => return Ended::Stop,
                },
                e = events.recv() => {
                    let Some((which, n, e)) = e else { return Ended::Stop };
                    // Only the history plant's own requests matter, and a closed plant's nothing.
                    let which = if which == Which::Ticker && n != plant { Which::History } else { which };
                    match (which, e) {
                        (Which::Ticker, Event::Status(s)) => match s {
                            Status::LoggedIn(s) => {
                                if s.reconnected {
                                    dec.reset();
                                }
                                state(ConnState::Live, "");
                            }
                            Status::Disconnected { why, retry_in } => state(ConnState::Reconnecting, &format!("{why}; {}", retry_note(retry_in))),
                            Status::ForcedLogout { retrying: true } => state(ConnState::Reconnecting, "Rithmic logged this session out (the same user logged in elsewhere); logging in again"),
                            Status::ForcedLogout { retrying: false } => state(ConnState::Reconnecting, "Another app is logged in to Rithmic with this user: close it, then reconnect from Settings → Data sources"),
                            Status::LoginRefused { code, text } => state(ConnState::Reconnecting, &refused_why(v, &rithmic::Error::LoginRefused { code, text })),
                            Status::GaveUp(why) => state(ConnState::Reconnecting, &format!("can't reach Rithmic: {why}")),
                            Status::Closed => return Ended::Closed,
                        },
                        (Which::Ticker, Event::LastTrade(t)) => {
                            if let Some(e) = dec.trade(&t) { market(e) }
                        }
                        (Which::Ticker, Event::OrderBook(b)) => {
                            if let Some(e) = dec.book(&b) { market(e) }
                        }
                        (Which::Ticker, Event::BestBidOffer(q)) => {
                            if let Some(e) = dec.bbo(&q) { market(e) }
                        }
                        (Which::Ticker, Event::FrontMonth(f)) => roll(v, ticker, &f, &mut subs, &mut dec, bits, &market).await,
                        (Which::Ticker, Event::Reject(r)) => market(MarketEvent::Notice(format!("Rithmic: {}", r.rp_code.join(" ")))),
                        _ => {}
                    }
                }
            }
        }
    }

    /// Subscribes to what's wanted and not yet subscribed, and stops what's no longer wanted.
    #[allow(clippy::too_many_arguments)]
    async fn sync(v: &Rithmic, ticker: &TickerPlant, symbols: &BTreeSet<String>, subs: &mut Subs, failed: &mut HashSet<String>, dec: &mut Decoder, bits: u32, market: &impl Fn(MarketEvent)) {
        let gone: Vec<String> = subs.keys().filter(|s| !symbols.contains(*s)).cloned().collect();
        for s in gone {
            if let Some(c) = subs.remove(&s) {
                let _ = ticker.unsubscribe(&c.symbol, &c.exchange, bits).await;
                dec.unwatch(&c.symbol);
            }
        }
        for s in symbols {
            if subs.contains_key(s) || failed.contains(s) {
                continue;
            }
            let c = match v.contract(s).await {
                Ok(c) => c,
                Err(e) => {
                    failed.insert(s.clone());
                    market(MarketEvent::Notice(e));
                    continue;
                }
            };
            dec.watch(&c.symbol, s, c.tick);
            match ticker.subscribe(&c.symbol, &c.exchange, bits).await {
                Ok(()) => {
                    subs.insert(s.clone(), c);
                }
                Err(e) => {
                    dec.unwatch(&c.symbol);
                    failed.insert(s.clone());
                    market(MarketEvent::Notice(format!("Rithmic didn't subscribe {s} ({}): {e}", c.symbol)));
                }
            }
        }
    }

    async fn unsync(ticker: &TickerPlant, subs: &mut Subs, dec: &mut Decoder, bits: u32) {
        for (_, c) in subs.drain() {
            let _ = ticker.unsubscribe(&c.symbol, &c.exchange, bits).await;
            dec.unwatch(&c.symbol);
        }
    }

    /// The front month rolled: follow it.
    async fn roll(v: &Rithmic, ticker: &TickerPlant, f: &rti::FrontMonthContractUpdate, subs: &mut Subs, dec: &mut Decoder, bits: u32, market: &impl Fn(MarketEvent)) {
        let (root, next) = (f.symbol(), f.trading_symbol());
        if next.is_empty() {
            return;
        }
        let exchange = if f.trading_exchange().is_empty() { f.exchange() } else { f.trading_exchange() };
        let tick = super::super::cme::find(root).map_or(0.0, |p| p.tick);
        let c = Contract { symbol: next.into(), exchange: exchange.into(), tick };
        let was = v.shared.contracts.lock().unwrap().insert(root.to_string(), c.clone());
        let Some(old) = subs.get(root).cloned() else { return };
        if was.as_ref().map(|w| &w.symbol) == Some(&c.symbol) && old.symbol == c.symbol {
            return;
        }
        let _ = ticker.unsubscribe(&old.symbol, &old.exchange, bits).await;
        dec.unwatch(&old.symbol);
        dec.watch(&c.symbol, root, c.tick);
        match ticker.subscribe(&c.symbol, &c.exchange, bits).await {
            Ok(()) => {
                market(MarketEvent::Notice(format!("{root} rolled to {}", c.symbol)));
                subs.insert(root.to_string(), c);
            }
            Err(e) => {
                dec.unwatch(&c.symbol);
                subs.remove(root);
                market(MarketEvent::Notice(format!("{root} rolled to {}, which Rithmic didn't subscribe: {e}", c.symbol)));
            }
        }
    }

    /// The gateway to log in at: the one set, else Rithmic's test gateway for its test system
    /// (production gateways answer "invalid system" to it) and the production one for the rest.
    fn gateway_url(gateway: &str, system: &str) -> String {
        let gateway = gateway.trim();
        if gateway.is_empty() {
            if system.trim().eq_ignore_ascii_case(rithmic::TEST_SYSTEM) { rithmic::TEST_URL } else { rithmic::PROD_URL }.to_string()
        } else if gateway.contains("://") {
            gateway.to_string()
        } else {
            format!("wss://{gateway}")
        }
    }

    /// A refused login, explained.
    fn refused(e: &rithmic::Error, url: &str, system: &str) -> String {
        let mut why = e.to_string();
        if why.to_lowercase().contains("system") {
            why.push_str(&format!(". The gateway {url} doesn't serve the system \"{system}\": set the gateway your broker gave you for it in Settings → Data sources"));
        }
        why
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn picks_the_gateway() {
            assert_eq!(gateway_url("", "Rithmic Test"), rithmic::TEST_URL);
            assert_eq!(gateway_url(" ", "rithmic test"), rithmic::TEST_URL);
            assert_eq!(gateway_url("", "Rithmic 01"), rithmic::PROD_URL);
            assert_eq!(gateway_url("rituz00100.rithmic.com:443", "Rithmic Test"), "wss://rituz00100.rithmic.com:443");
            assert_eq!(gateway_url("ws://127.0.0.1:9", "x"), "ws://127.0.0.1:9");
            let e = rithmic::Error::LoginRefused { code: "3".into(), text: "invalid system".into() };
            assert!(refused(&e, rithmic::PROD_URL, "Rithmic Test").contains("doesn't serve the system"));
        }

        #[test]
        fn decodes_trades_books_and_quotes() {
            let mut d = Decoder::default();
            d.watch("NQH7", "NQ", 0.25);
            let mut t = rti::LastTrade { symbol: Some("NQH7".into()), presence_bits: Some(1), trade_price: Some(21000.25), trade_size_64: Some(3), aggressor: Some(2), source_ssboe: Some(1_700_000_000), source_usecs: Some(5), source_nsecs: Some(5_123), ..Default::default() };
            match d.trade(&t) {
                Some(MarketEvent::Trades { symbol, trades, .. }) => {
                    assert_eq!(symbol, "NQ");
                    assert_eq!((trades[0].ts_ns, trades[0].px, trades[0].qty, trades[0].side), (1_700_000_000_000_005_123, 21_000_250_000_000, 3.0, Some(Side::Sell)));
                }
                e => panic!("{e:?}"),
            }
            t.is_snapshot = Some(true);
            assert!(d.trade(&t).is_none());

            // A set of updates shows once it ends; the first is the whole book.
            let b = |kind: i32, bid: f64, size: u64| rti::OrderBook { symbol: Some("NQH7".into()), update_type: Some(kind), bid_price: vec![bid], bid_size_64: vec![size], ..Default::default() };
            assert!(d.book(&b(BEGIN, 21000.0, 5)).is_none());
            assert!(matches!(d.book(&b(6, 20999.75, 2)), Some(MarketEvent::BookSnapshot { levels, .. }) if levels.len() == 2));
            match d.book(&b(7, 21000.0, 0)) {
                Some(MarketEvent::BookUpdate { levels, .. }) => assert_eq!(levels, vec![LevelUpdate { side: BookSide::Bid, px: 21_000 * SCALE, qty: 0.0 }]),
                e => panic!("{e:?}"),
            }
            assert!(d.book(&rti::OrderBook { symbol: Some("ESH7".into()), ..Default::default() }).is_none());

            let q = rti::BestBidOffer { symbol: Some("NQH7".into()), presence_bits: Some(3), bid_price: Some(21000.0), bid_size_64: Some(4), ask_price: Some(21000.25), ask_size: Some(6), ..Default::default() };
            assert!(matches!(d.bbo(&q), Some(MarketEvent::BookSnapshot { levels, .. }) if levels.len() == 2));
            let q = rti::BestBidOffer { symbol: Some("NQH7".into()), clear_bits: Some(2), ..Default::default() };
            assert!(matches!(d.bbo(&q), Some(MarketEvent::BookSnapshot { levels, .. }) if levels.len() == 1));
        }

        #[test]
        fn numbers_past_trades_within_each_second() {
            let tk = |s: i64, us: i64| rithmic::Tick { ts_ns: s * SCALE + us * 1000, price: 5000.0, size: 1, aggressor: Some(rithmic::Aggressor::Buy) };
            let ticks = [tk(10, 0), tk(10, 0), tk(11, 3)];
            let all = past_trades(&ticks, 0.25, 0);
            assert_eq!(all.iter().map(|t| t.id).collect::<Vec<_>>(), vec![1, 2, 1]);
            // From mid-way the ids stay the same.
            let later = past_trades(&ticks, 0.25, 10 * SCALE);
            assert_eq!(later.iter().map(|t| (t.ts_ns, t.id)).collect::<Vec<_>>(), vec![(11 * SCALE + 3000, 1)]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_contracts_and_prices() {
        assert_eq!(product_of("NQ").map(|(p, d)| (p.exchange, d)), Some(("CME", false)));
        assert_eq!(product_of("ZNM7").map(|(p, d)| (p.code, p.exchange, d)), Some(("ZN", "CBOT", true)));
        assert_eq!(product_of("6EH7").map(|(p, _)| p.exchange), Some("CME"));
        assert!(product_of("AAPL").is_none() && product_of("NQA7").is_none());
        assert_eq!(snap(21000.2500000001, 0.25), 21_000_250_000_000);
        assert_eq!(snap(0.0067105, 0.0000005), 6_710_500);
        assert_eq!(snap(110.015625, 0.015625), 110_015_625_000);
    }

    #[test]
    fn reads_trade_times() {
        const S: i64 = 1_000_000_000;
        // nsecs within the second.
        assert_eq!(trade_ns(Some(100), Some(250), Some(250_400), None, None), Some(100 * S + 250_400));
        // nsecs after the microseconds.
        assert_eq!(trade_ns(Some(100), Some(250), Some(400), None, None), Some(100 * S + 250_400));
        assert_eq!(trade_ns(Some(100), Some(250), None, None, None), Some(100 * S + 250_000));
        // Rithmic's time when the exchange's is missing.
        assert_eq!(trade_ns(None, None, None, Some(200), Some(7)), Some(200 * S + 7000));
        assert_eq!(trade_ns(None, None, None, None, None), None);
    }
}
