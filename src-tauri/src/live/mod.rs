//! Live market data.
//!
//! - `types`: fixed-point prices and sizes, trades, book levels, events.
//! - `book`: L2 order book and sequence checks.
//! - `bars`: time bars with delta, footprint and session CVD.
//! - `conn`: the `Venue` trait and the connection runner (reconnect, resync).
//! - `recorder`: raw message recording.
//! - `cache`: trades on disk (footprint history across restarts).
//! - `coinbase`: Coinbase Advanced Trade public feed.
//! - `kraken`: Kraken spot public feed (WebSocket v2, checksummed book).
//! - `hyperliquid`: Hyperliquid perpetuals (incl. builder-deployed HIP-3 markets).
//! - `binance`: Binance spot through its market-data-only hosts (REST book snapshot + changes).
//! - `kraken_futures`: Kraken Derivatives perps and dated futures (Unified WebSocket).
//! - `coinbase` also serves Coinbase Derivatives (US futures and perps) as a second venue.
//!
//! `LiveHub` shares one connection per venue between every chart that shows
//! one of its symbols (reference counted), keeps each symbol's book, trades
//! and 1-minute bars, and sends the UI a batch of what changed every 100 ms.
//!
//! Past trades: after a symbol opens, a background task loads the trades
//! before the first live one (from the disk cache, then the venue's REST API
//! for what the cache doesn't cover), puts them in front of the live trades
//! and bumps the symbol's `epoch`, which tells the UI to reload it.

pub mod alpaca;
pub mod bars;
pub mod binance;
pub mod book;
pub mod cache;
pub mod cme;
pub mod coinbase;
pub mod conn;
pub mod databento;
pub mod hyperliquid;
pub mod ironbeam;
pub mod kraken;
pub mod keys;
pub mod kraken_futures;
pub mod massive;
pub mod recorder;
pub mod rithmic;
pub mod types;

use bars::{BarAggregator, Session};
use book::L2Book;
use conn::{ConnEvent, ConnState, Ctl, Venue};
use futures_util::StreamExt;
use recorder::Recorder;
use serde::Serialize;
use cache::TradeCache;
use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, OnceCell};
use types::{fixed_to_f64, Candle, Fixed, MarketEvent, Side, Size, Trade};

/// Book levels per side sent to the UI. The DOM shows them all, at every price; book
/// indicators keep the top 20 once a second. A dense 1-cent book (BTC-USD) covers a few
/// dollars each side; a sparse one much more. Beyond them the DOM uses the deep bands.
pub const BOOK_LEVELS: usize = 400;
const FLUSH_EVERY: Duration = Duration::from_millis(100);
const BOOK_EVERY: Duration = Duration::from_millis(200);
/// Deep book for heatmaps: the book within ±DEEP_SPAN of price in DEEP_ROWS buckets, every DEEP_EVERY.
const DEEP_EVERY: Duration = Duration::from_secs(5);
const DEEP_ROWS: usize = 800;
const DEEP_SPAN: f64 = 0.03;

/// 1-minute history candles (the minute bars live trades continue). Other sizes
/// load on demand (`candles`).
#[derive(Clone)]
struct HistorySet {
    minutes: Result<Vec<Candle>, String>,
}

type History = Arc<OnceCell<HistorySet>>;

/// Days of trades kept on disk.
pub const CACHE_DAYS: i64 = 14;

/// Forward-paging venues load past trades in slices of the window, newest first: the first is
/// an hour, the rest sized to about this many trades each (a few pages), SLICES_AT_ONCE at a time.
const SLICE_NS: i64 = 3_600_000_000_000;
const SLICE_TRADES: usize = 4000;
const SLICES_AT_ONCE: usize = 3;

/// Spaces requests to a venue `gap` apart (start to start), however many run at once.
struct Pacer {
    next: Mutex<tokio::time::Instant>,
    gap: Duration,
}

impl Pacer {
    fn new(gap: Duration) -> Self {
        Pacer { next: Mutex::new(tokio::time::Instant::now()), gap }
    }
    async fn wait(&self) {
        let at = {
            let mut n = self.next.lock().unwrap();
            let at = (*n).max(tokio::time::Instant::now());
            *n = at + self.gap;
            at
        };
        tokio::time::sleep_until(at).await;
    }
}

/// Past trades in [lo, hi) from a forward-paging venue, oldest first.
async fn fetch_slice(v: &Arc<dyn Venue>, symbol: &str, pacer: &Pacer, lo: i64, hi: i64) -> Result<Vec<Trade>, String> {
    let mut out = Vec::new();
    // `since` is exclusive at some venues: start just before the slice.
    let mut since = lo - 1;
    loop {
        pacer.wait().await;
        let (page, next) = v.trades_after(symbol.to_string(), since).await?;
        let mut newest = since;
        for t in &page {
            newest = newest.max(t.ts_ns);
            if t.ts_ns >= lo && t.ts_ns < hi {
                out.push(*t);
            }
        }
        // Past the slice, an empty page (nothing more), or no progress: done.
        if newest >= hi || page.is_empty() || next <= since {
            return Ok(out);
        }
        since = next;
    }
}

/// Candle history with no candles for this long (going back) has reached the market's start.
/// Shorter empty stretches are a closed or quiet market (a weekend, a thin contract overnight):
/// exchanges skip minutes without trades, and paging must carry on past them.
pub const HISTORY_GAP_SECS: i64 = 4 * 86400;

/// Loading past trades for footprint history.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct BackfillInfo {
    /// "off", "waiting" (for the first live trade), "loading", "done" or "error".
    pub state: String,
    /// 0..1 while loading.
    pub progress: f64,
    /// Oldest trade loaded so far (unix s).
    pub from: Option<f64>,
    pub error: Option<String>,
}

impl BackfillInfo {
    fn off() -> Self {
        BackfillInfo { state: "off".into(), progress: 0.0, from: None, error: None }
    }
}

struct Sym {
    /// Unique per subscription (a background task checks it's still working on the same one).
    gen: u64,
    /// Bumped when past trades are put in front of the trades: the UI reloads the symbol.
    epoch: u64,
    backfill: BackfillInfo,
    backfill_dirty: bool,
    /// Trades already written to the disk cache, and the live range being written.
    cached: usize,
    live_seg: Option<(i64, i64)>,
    /// The connection dropped: the next trade starts a new cached range.
    seg_break: bool,
    refs: usize,
    book: L2Book,
    book_dirty: bool,
    book_sent: Instant,
    deep_sent: Instant,
    /// Past trades put in front since the last batch, oldest first: the UI adds them in front too.
    /// Past trades were put in front since the last batch (the UI pulls them: `LiveHub::past`).
    past_dirty: bool,
    /// How many trades have been put in front so far (snapshots and batches carry it, so the UI
    /// can tell which past trades a snapshot it loaded already holds).
    prepended: u64,
    /// Time spans (ns) the trades here cover completely: the live run, past trades loaded
    /// before it, and islands from the disk cache. Outside them, bars come from candles.
    covered: Vec<(i64, i64)>,
    /// Disconnected since the last trade: the next live trades may not follow on.
    cov_break: bool,
    covered_dirty: bool,
    /// Deep-book bucket size (fixed-point), set from the first price seen.
    deep_step: Fixed,
    trades: Vec<Trade>,
    /// Trades already sent to the UI.
    sent: usize,
    last_id: u64,
    /// Seen the first trade message (so later backfills fill reconnect gaps).
    primed: bool,
    bars: BarAggregator,
    history: History,
}

impl Sym {
    fn new(gen: u64) -> Self {
        Sym {
            gen,
            epoch: 0,
            backfill: BackfillInfo::off(),
            backfill_dirty: false,
            cached: 0,
            live_seg: None,
            seg_break: false,
            refs: 0,
            book: L2Book::new(),
            book_dirty: true,
            book_sent: Instant::now() - BOOK_EVERY,
            deep_sent: Instant::now() - DEEP_EVERY,
            past_dirty: false,
            prepended: 0,
            covered: Vec::new(),
            cov_break: false,
            covered_dirty: false,
            deep_step: 0,
            trades: Vec::new(),
            sent: 0,
            last_id: 0,
            primed: false,
            bars: BarAggregator::new(60, Session::CRYPTO),
            history: Arc::new(OnceCell::new()),
        }
    }

    fn add_trades(&mut self, trades: &[Trade], backfill: bool) {
        // The first backfill is history from before the subscription (REST candles cover it).
        if backfill && !self.primed {
            self.primed = true;
            self.last_id = trades.iter().map(|t| t.id).max().unwrap_or(0).max(self.last_id);
            return;
        }
        self.primed = true;
        let mut span: Option<(i64, i64)> = None;
        for t in trades {
            if t.id != 0 {
                if t.id <= self.last_id {
                    continue; // repeated by a backfill after reconnecting
                }
                self.last_id = t.id;
            }
            self.bars.trade(t);
            self.trades.push(*t);
            span = Some(span.map_or((t.ts_ns, t.ts_ns), |(a, b)| (a.min(t.ts_ns), b.max(t.ts_ns))));
        }
        if let Some((a, b)) = span {
            self.cover_live(a, b, backfill);
        }
    }

    /// Live trades from `a` to `b` (ns). After a disconnect they start a new span, unless they're
    /// the venue's catch-up (`bridge`) reaching back into the last one.
    fn cover_live(&mut self, a: i64, b: i64, bridge: bool) {
        let joins = self.covered.last().is_some_and(|l| !self.cov_break || (bridge && a <= l.1));
        if joins {
            let l = self.covered.last_mut().unwrap();
            l.1 = l.1.max(b);
        } else {
            self.covered.push((a, b));
            self.covered_dirty = true;
        }
        self.cov_break = false;
    }

    /// Adds covered spans (ns) and merges any that touch (within a second).
    fn add_covered(&mut self, spans: &[(i64, i64)]) {
        let mut all = std::mem::take(&mut self.covered);
        all.extend(spans.iter().filter(|g| g.1 >= g.0));
        all.sort();
        let mut out: Vec<(i64, i64)> = Vec::with_capacity(all.len());
        for g in all {
            match out.last_mut() {
                Some(l) if g.0 <= l.1 + 1_000_000_000 => l.1 = l.1.max(g.1),
                _ => out.push(g),
            }
        }
        self.covered = out;
        self.covered_dirty = true;
    }

    /// Covered spans in seconds (for the UI; it treats the last one as running on live).
    fn covered_secs(&self) -> Vec<[f64; 2]> {
        self.covered.iter().map(|g| [g.0 as f64 / 1e9, g.1 as f64 / 1e9]).collect()
    }

    /// Puts past trades (all older than the first trade here) in front and rebuilds the bars.
    /// `from`: they run without a break from then up to the trades already here.
    /// `islands`: spans (ns) of the disk cache they include, separate from the rest.
    fn prepend(&mut self, mut past: Vec<Trade>, from: Option<i64>, islands: &[(i64, i64)]) -> usize {
        let first_here = self.trades.first().map(|t| t.ts_ns);
        let mut spans: Vec<(i64, i64)> = islands.to_vec();
        if let (Some(f), Some(end)) = (from, first_here) {
            spans.push((f, end));
        }
        if !spans.is_empty() {
            self.add_covered(&spans);
        }
        if let Some(first) = self.trades.first() {
            past.retain(|t| (t.ts_ns, t.id) < (first.ts_ns, first.id));
        }
        let n = past.len();
        if n == 0 {
            return 0;
        }
        // The UI pulls them (`LiveHub::past`); the next batch tells it how many there are.
        self.past_dirty = true;
        self.prepended += n as u64;
        // Bars for the new trades only, joined in front (rebuilding from every trade took longer
        // with each page, under the lock the live feed needs).
        let mut older = BarAggregator::new(60, Session::CRYPTO);
        for t in &past {
            older.trade(t);
        }
        self.bars.prepend(older);
        past.append(&mut self.trades);
        self.trades = past;
        self.sent += n;
        self.cached += n;
        n
    }

    fn set_backfill(&mut self, b: BackfillInfo) {
        if self.backfill != b {
            self.backfill = b;
            self.backfill_dirty = true;
        }
    }
}

struct Slot {
    venue: Arc<dyn Venue>,
    ctl: Option<mpsc::UnboundedSender<Ctl>>,
    state: ConnState,
    why: String,
    state_dirty: bool,
    syms: HashMap<String, Sym>,
}

impl Slot {
    fn push_symbols(&self) {
        if let Some(c) = &self.ctl {
            let set: BTreeSet<String> = self.syms.keys().cloned().collect();
            let _ = c.send(Ctl::SetSymbols(set));
        }
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct BookTop {
    /// Unix seconds.
    pub t: f64,
    pub valid: bool,
    pub bids: Vec<[f64; 2]>,
    pub asks: Vec<[f64; 2]>,
}

/// The book within a few percent of price, summed into equal price buckets (for heatmaps).
/// Row j covers prices [lo + j × step, lo + (j + 1) × step).
#[derive(Serialize, Clone, Debug)]
pub struct DeepTop {
    /// Unix seconds.
    pub t: f64,
    pub lo: f64,
    pub step: f64,
    pub sizes: Vec<f32>,
}

/// A round bucket size (1, 2 or 5 × a power of ten) at least `raw`, in fixed-point units.
/// Whether `ts` falls in one of the saved ranges (its trade is on disk already).
fn in_islands(islands: &[(i64, i64)], ts: i64) -> bool {
    islands.iter().any(|&(a, b)| ts >= a && ts <= b)
}

fn nice_step(raw: f64) -> Fixed {
    if raw.is_nan() || raw <= 0.0 || !raw.is_finite() {
        return 0;
    }
    let p = 10f64.powf(raw.log10().floor());
    let m = [1.0, 2.0, 5.0, 10.0].into_iter().find(|m| m * p >= raw * (1.0 - 1e-9)).unwrap_or(10.0);
    ((m * p) * types::SCALE as f64).round().max(1.0) as Fixed
}

fn deep_top(b: &L2Book, step: &mut Fixed) -> Option<DeepTop> {
    let (bid, ask) = (b.best_bid()?.0, b.best_ask()?.0);
    let mid = (bid + ask) / 2;
    if *step <= 0 {
        // Chosen once per symbol so rows line up over time.
        *step = nice_step(fixed_to_f64(mid) * 2.0 * DEEP_SPAN / DEEP_ROWS as f64);
        if *step <= 0 {
            return None;
        }
    }
    let lo = (mid - (DEEP_ROWS as i64 / 2) * *step).div_euclid(*step) * *step;
    let sizes = b.buckets(lo, *step, DEEP_ROWS).into_iter().map(|q| q as f32).collect();
    Some(DeepTop { t: now_s(), lo: fixed_to_f64(lo), step: fixed_to_f64(*step), sizes })
}

/// One-minute bars from history candles and trade-built bars: trades where they cover the
/// whole minute, candles where they don't reach, both merged at the edges of a covered span.
fn merge_bars(candles: &[Candle], trade_bars: &[bars::Bar], covered: &[(i64, i64)]) -> BarCols {
    const NS: i64 = 1_000_000_000;
    let last = covered.len().saturating_sub(1);
    // Is time t (ns) covered? The last span runs on live.
    let at = |t: i64| covered.iter().enumerate().any(|(k, g)| g.0 <= t && (t <= g.1 || k == last));
    let mut out = BarCols::default();
    let (mut i, mut j) = (0, 0);
    while i < candles.len() || j < trade_bars.len() {
        let ct = candles.get(i).map(|c| c.t);
        let bt = trade_bars.get(j).map(|b| b.t);
        match (ct, bt) {
            (Some(a), Some(b)) if a == b => {
                let (c, b) = (&candles[i], &trade_bars[j]);
                let (start, end) = (b.t * NS, (b.t + 60) * NS - 1);
                let (s0, s1) = (at(start), at(end));
                if s0 && s1 {
                    out.push(b.t, [b.open, b.high, b.low, b.close], b.volume, b.buy);
                } else {
                    // Partly covered: the candle has the rest of the minute.
                    let open = if s0 { b.open } else { c.open };
                    let close = if s1 { b.close } else { c.close };
                    out.push(b.t, [open, c.high.max(b.high), c.low.min(b.low), close], c.volume.max(b.volume), b.buy);
                }
                i += 1;
                j += 1;
            }
            (Some(a), b) if b.is_none_or(|b| a < b) => {
                let c = &candles[i];
                out.push(c.t, [c.open, c.high, c.low, c.close], c.volume, c.volume / 2.0);
                i += 1;
            }
            _ => {
                let b = &trade_bars[j];
                out.push(b.t, [b.open, b.high, b.low, b.close], b.volume, b.buy);
                j += 1;
            }
        }
    }
    out
}

/// What changed for one symbol since the last batch.
#[derive(Serialize, Clone, Debug)]
pub struct SymBatch {
    pub venue: String,
    pub symbol: String,
    /// Index of the first trade here in the symbol's trade list (past trades included).
    pub start: usize,
    /// Index of the first trade here among the live trades (past trades not counted): the UI
    /// skips ones it has, whether or not it has pulled the past trades yet.
    pub live_start: usize,
    pub t: Vec<f64>,
    pub p: Vec<f64>,
    pub q: Vec<f64>,
    pub s: Vec<i8>,
    pub book: Option<BookTop>,
    /// The book well beyond the top levels, in price buckets (every few seconds).
    pub deep: Option<DeepTop>,
    /// Past trades put in front so far, when more came. They stay in the core: a UI holding
    /// `n` of them pulls the oldest `past_total - n` (`LiveHub::past`, raw binary). Bulk data in
    /// these events would run as script on the window's drawing thread.
    pub past_total: Option<u64>,
    /// The covered spans again, when they changed (see `Snapshot::covered`).
    pub covered: Option<Vec<[f64; 2]>>,
    pub state: Option<ConnState>,
    pub why: Option<String>,
    /// The trade numbering this batch uses; a newer one than the UI's means "reload the symbol".
    pub epoch: u64,
    pub backfill: Option<BackfillInfo>,
}

/// Everything the UI needs to start showing a symbol.
#[derive(Serialize, Clone, Debug)]
pub struct Snapshot {
    pub venue: String,
    pub symbol: String,
    /// 1-minute bars: history candles, then bars built from live trades.
    pub bars: BarCols,
    /// Candle sizes the venue serves (seconds): the UI asks for the ones its charts need.
    pub candle_sizes: Vec<u32>,
    /// 1-minute history candles the venue returned (fewer than asked: it has nothing older).
    pub minute_candles: usize,
    /// Bars before this (unix s, the first trade) come from history candles (no real delta).
    pub live_from: f64,
    /// Spans (unix s) the trades cover completely; the last one runs on live. Bars outside
    /// them are history candles (their delta is unknown).
    pub covered: Vec<[f64; 2]>,
    /// How many past trades had been put in front when this was taken (see `SymBatch::past_total`).
    pub prepended: u64,
    pub epoch: u64,
    pub backfill: BackfillInfo,
    pub history_error: Option<String>,
    /// Trades since the subscription started.
    pub trades: TradeCols,
    pub book: BookTop,
    pub state: ConnState,
    pub why: String,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct BarCols {
    pub t: Vec<f64>,
    pub o: Vec<f64>,
    pub h: Vec<f64>,
    pub l: Vec<f64>,
    pub c: Vec<f64>,
    pub v: Vec<f64>,
    pub b: Vec<f64>,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct TradeCols {
    pub t: Vec<f64>,
    pub p: Vec<f64>,
    pub q: Vec<f64>,
    pub s: Vec<i8>,
}

impl BarCols {
    fn push(&mut self, t: i64, [o, h, l, c]: [Fixed; 4], vol: Size, buy: Size) {
        self.t.push(t as f64);
        self.o.push(fixed_to_f64(o));
        self.h.push(fixed_to_f64(h));
        self.l.push(fixed_to_f64(l));
        self.c.push(fixed_to_f64(c));
        self.v.push(vol);
        self.b.push(buy);
    }

    /// History candles (no buy / sell split: counted half each).
    fn from_candles(c: &[Candle]) -> Self {
        let mut out = BarCols::default();
        for k in c {
            out.push(k.t, [k.open, k.high, k.low, k.close], k.volume, k.volume / 2.0);
        }
        out
    }
}

/// Raw binary for the window (little-endian, every array 8-byte aligned):
/// u32 count, 4 bytes padding, then t, p, q as f64[count], then s as i8[count], padded to 8.
pub fn encode_trades(out: &mut Vec<u8>, c: &TradeCols) {
    let n = c.t.len();
    out.reserve(8 + n * 25 + 8);
    out.extend_from_slice(&(n as u32).to_le_bytes());
    out.extend_from_slice(&[0; 4]);
    for col in [&c.t, &c.p, &c.q] {
        for v in col.iter() {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    out.extend(c.s.iter().map(|&v| v as u8));
    while !out.len().is_multiple_of(8) {
        out.push(0);
    }
}

/// `LiveHub::past` for the window: u64 total, then the trades (see `encode_trades`).
pub fn encode_past(total: u64, c: &TradeCols) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&total.to_le_bytes());
    encode_trades(&mut out, c);
    out
}

impl Snapshot {
    /// For the window: u32 length of the JSON, the snapshot as JSON without its trades, padding
    /// to 8 bytes, then the trades (see `encode_trades`). A busy day is a million trades or more:
    /// 36 MB of JSON, against 30 MB of arrays the window reads in place.
    pub fn encode(mut self) -> Vec<u8> {
        let trades = std::mem::take(&mut self.trades);
        let js = serde_json::to_vec(&self).unwrap_or_default();
        let mut out = Vec::with_capacity(8 + js.len() + trades.t.len() * 25 + 16);
        out.extend_from_slice(&(js.len() as u32).to_le_bytes());
        out.extend_from_slice(&js);
        while !out.len().is_multiple_of(8) {
            out.push(0);
        }
        encode_trades(&mut out, &trades);
        out
    }
}

impl TradeCols {
    fn push(&mut self, tr: &Trade) {
        self.t.push(tr.ts_ns as f64 / 1e9);
        self.p.push(fixed_to_f64(tr.px));
        self.q.push(tr.qty);
        self.s.push(Side::sign(tr.side));
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct VenueStatus {
    pub venue: String,
    pub state: ConnState,
    pub why: String,
    pub symbols: Vec<String>,
}

pub type Emit = Arc<dyn Fn(Vec<SymBatch>) + Send + Sync>;

#[derive(Clone)]
pub struct LiveHub {
    slots: Arc<Mutex<HashMap<String, Slot>>>,
    pub recorder: Arc<Recorder>,
    pumping: Arc<Mutex<bool>>,
    cache: Arc<Mutex<Option<Arc<TradeCache>>>>,
    next_gen: Arc<AtomicU64>,
}

fn now_ns() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as i64).unwrap_or(0)
}

fn now_s() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn book_top(b: &L2Book) -> BookTop {
    let (bids, asks) = b.top(BOOK_LEVELS);
    let f = |v: book::Levels| v.into_iter().map(|(p, q)| [fixed_to_f64(p), q]).collect();
    BookTop { t: now_s(), valid: b.valid, bids: f(bids), asks: f(asks) }
}

impl LiveHub {
    pub fn new(venues: Vec<Arc<dyn Venue>>) -> Self {
        let mut slots = HashMap::new();
        for v in venues {
            slots.insert(v.id().to_string(), Slot { venue: v, ctl: None, state: ConnState::Idle, why: String::new(), state_dirty: false, syms: HashMap::new() });
        }
        LiveHub {
            slots: Arc::new(Mutex::new(slots)),
            recorder: Arc::new(Recorder::default()),
            pumping: Arc::new(Mutex::new(false)),
            cache: Arc::new(Mutex::new(None)),
            next_gen: Arc::new(AtomicU64::new(1)),
        }
    }

    /// Keeps trades on disk under `dir` (and drops days older than CACHE_DAYS).
    pub fn set_cache_dir(&self, dir: std::path::PathBuf) {
        let c = TradeCache::new(dir);
        c.prune(now_ns(), CACHE_DAYS);
        *self.cache.lock().unwrap() = Some(Arc::new(c));
    }

    fn cache(&self) -> Option<Arc<TradeCache>> {
        self.cache.lock().unwrap().clone()
    }

    /// Every venue; the ones that need an account read their keys from `keys`.
    pub fn with_default_venues(keys: keys::DataKeys) -> Self {
        Self::new(vec![
            Arc::new(coinbase::Coinbase::default()),
            Arc::new(coinbase::Coinbase::derivatives()),
            Arc::new(kraken::Kraken::default()),
            Arc::new(kraken_futures::KrakenFutures::default()),
            Arc::new(binance::Binance::default()),
            Arc::new(hyperliquid::Hyperliquid::default()),
            Arc::new(alpaca::Alpaca::new(keys.clone())),
            Arc::new(massive::Massive::new(keys.clone(), massive::Market::Stocks)),
            Arc::new(massive::Massive::new(keys.clone(), massive::Market::Futures)),
            Arc::new(databento::Databento::new(keys.clone())),
            Arc::new(rithmic::Rithmic::new(keys.clone())),
            Arc::new(ironbeam::Ironbeam::new(keys)),
        ])
    }

    /// A venue's settings changed (its key): its connection starts over now.
    pub fn venue_ids(&self) -> Vec<String> {
        self.slots.lock().unwrap().keys().cloned().collect()
    }

    /// History asked for without a key failed: open symbols load it again on the next snapshot.
    pub fn reconnect(&self, venue: &str) {
        let mut slots = self.slots.lock().unwrap();
        let Some(slot) = slots.get_mut(venue) else { return };
        for s in slot.syms.values_mut() {
            s.history = Arc::new(OnceCell::new());
        }
        if let Some(tx) = slot.ctl.as_ref() {
            let _ = tx.send(Ctl::Reconnect);
        }
    }

    /// Starts the 100 ms batch loop (once). Must be called inside a tokio runtime.
    pub fn start(&self, emit: Emit) {
        let mut p = self.pumping.lock().unwrap();
        if *p {
            return;
        }
        *p = true;
        let hub = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(FLUSH_EVERY);
            let mut n: u64 = 0;
            loop {
                tick.tick().await;
                let batch = hub.collect();
                if !batch.is_empty() {
                    emit(batch);
                }
                n += 1;
                if n.is_multiple_of(20) {
                    hub.flush_cache().await;
                }
            }
        });
    }

    /// What changed since the last call.
    /// Past trades a UI holding `have` of them lacks: the oldest `total - have` (they sit at the
    /// front of the list, the most recently added first). Returns `total` with them.
    pub fn past(&self, venue: &str, symbol: &str, have: u64) -> Result<(u64, TradeCols), String> {
        let slots = self.slots.lock().unwrap();
        let s = slots.get(venue).and_then(|sl| sl.syms.get(symbol)).ok_or_else(|| format!("{symbol} isn't open"))?;
        let n = s.prepended.saturating_sub(have).min(s.trades.len() as u64) as usize;
        let mut c = TradeCols::default();
        for tr in &s.trades[..n] {
            c.push(tr);
        }
        Ok((s.prepended, c))
    }

    pub fn collect(&self) -> Vec<SymBatch> {
        let mut out = Vec::new();
        let mut slots = self.slots.lock().unwrap();
        for (vid, slot) in slots.iter_mut() {
            let state_dirty = std::mem::take(&mut slot.state_dirty);
            for (sym, s) in slot.syms.iter_mut() {
                let mut cols = TradeCols::default();
                let start = s.sent;
                for tr in &s.trades[s.sent..] {
                    cols.push(tr);
                }
                s.sent = s.trades.len();
                let book = if s.book_dirty && s.book_sent.elapsed() >= BOOK_EVERY {
                    s.book_dirty = false;
                    s.book_sent = Instant::now();
                    Some(book_top(&s.book))
                } else {
                    None
                };
                let deep = if s.book.valid && s.deep_sent.elapsed() >= DEEP_EVERY {
                    s.deep_sent = Instant::now();
                    deep_top(&s.book, &mut s.deep_step)
                } else {
                    None
                };
                let backfill = std::mem::take(&mut s.backfill_dirty).then(|| s.backfill.clone());
                let past_total = std::mem::take(&mut s.past_dirty).then_some(s.prepended);
                let covered = std::mem::take(&mut s.covered_dirty).then(|| s.covered_secs());
                if cols.t.is_empty() && book.is_none() && deep.is_none() && past_total.is_none() && covered.is_none() && !state_dirty && backfill.is_none() {
                    continue;
                }
                out.push(SymBatch {
                    venue: vid.clone(),
                    symbol: sym.clone(),
                    start,
                    live_start: start.saturating_sub(s.prepended as usize),
                    t: cols.t,
                    p: cols.p,
                    q: cols.q,
                    s: cols.s,
                    book,
                    deep,
                    past_total,
                    covered,
                    state: state_dirty.then(|| slot.state.clone()),
                    why: state_dirty.then(|| slot.why.clone()),
                    epoch: s.epoch,
                    backfill,
                });
            }
        }
        out
    }

    fn apply(&self, venue: &str, ev: ConnEvent) {
        let mut slots = self.slots.lock().unwrap();
        let Some(slot) = slots.get_mut(venue) else { return };
        match ev {
            ConnEvent::State(st, why) => {
                if st == ConnState::Reconnecting || st == ConnState::Connecting {
                    for s in slot.syms.values_mut() {
                        // Trades may be missed while disconnected: the cached range ends here.
                        s.seg_break = true;
                        s.cov_break = true;
                        if s.book.valid {
                            s.book.invalidate();
                            s.book_dirty = true;
                        }
                    }
                }
                slot.state = st;
                slot.why = why;
                slot.state_dirty = true;
            }
            ConnEvent::Market(MarketEvent::Notice(msg)) => {
                slot.why = msg;
                slot.state_dirty = true;
            }
            ConnEvent::Market(MarketEvent::BookSnapshot { symbol, levels }) => {
                if let Some(s) = slot.syms.get_mut(&symbol) {
                    s.book.snapshot(&levels);
                    s.book_dirty = true;
                }
            }
            ConnEvent::Market(MarketEvent::BookUpdate { symbol, levels }) => {
                if let Some(s) = slot.syms.get_mut(&symbol) {
                    if s.book.valid {
                        s.book.apply(&levels);
                        s.book_dirty = true;
                    }
                }
            }
            ConnEvent::Market(MarketEvent::Trades { symbol, trades, backfill }) => {
                if let Some(s) = slot.syms.get_mut(&symbol) {
                    s.add_trades(&trades, backfill);
                }
            }
        }
    }

    /// Starts the venue's connection task if it isn't running.
    fn ensure_conn(&self, slot: &mut Slot, vid: &str) {
        if slot.ctl.is_some() {
            return;
        }
        let (ctl_tx, ctl_rx) = mpsc::unbounded_channel();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        slot.ctl = Some(ctl_tx);
        tokio::spawn(conn::run(slot.venue.clone(), ctl_rx, out_tx, self.recorder.clone()));
        let hub = self.clone();
        let vid = vid.to_string();
        tokio::spawn(async move {
            while let Some(ev) = out_rx.recv().await {
                hub.apply(&vid, ev);
            }
        });
    }

    /// Adds a viewer of `symbol` (connecting if needed) and returns its data so far.
    /// `minutes` of 1-minute history, plus hourly and daily candles, are fetched the
    /// first time, and `backfill_hours` of past trades are loaded in the background.
    pub async fn subscribe(&self, venue: &str, symbol: &str, minutes: u32, backfill_hours: u32) -> Result<Snapshot, String> {
        {
            let mut slots = self.slots.lock().unwrap();
            let slot = slots.get_mut(venue).ok_or_else(|| format!("Unknown data source {venue}"))?;
            self.ensure_conn(slot, venue);
            let fresh = !slot.syms.contains_key(symbol);
            let gen = self.next_gen.fetch_add(1, Ordering::Relaxed);
            let s = slot.syms.entry(symbol.to_string()).or_insert_with(|| Sym::new(gen));
            s.refs += 1;
            if fresh && backfill_hours > 0 {
                s.set_backfill(BackfillInfo { state: "waiting".into(), ..BackfillInfo::off() });
                tokio::spawn(self.clone().backfill(venue.to_string(), symbol.to_string(), s.gen, backfill_hours));
            }
            if fresh {
                slot.push_symbols();
            }
        }
        self.snapshot(venue, symbol, minutes).await
    }

    /// A symbol's data so far (it must be subscribed). Waits for its history the first time.
    pub async fn snapshot(&self, venue: &str, symbol: &str, minutes: u32) -> Result<Snapshot, String> {
        let (history, v) = {
            let slots = self.slots.lock().unwrap();
            let slot = slots.get(venue).ok_or_else(|| format!("Unknown data source {venue}"))?;
            let s = slot.syms.get(symbol).ok_or_else(|| format!("{symbol} isn't open"))?;
            (s.history.clone(), slot.venue.clone())
        };
        let sym = symbol.to_string();
        let hist = history
            .get_or_init(|| async move {
                // All three sizes at once; each one pages through its own range.
                HistorySet { minutes: v.history(sym, 60, None, minutes.min(20_000)).await }
            })
            .await
            .clone();
        let mut slots = self.slots.lock().unwrap();
        let slot = slots.get_mut(venue).ok_or("gone")?;
        let s = slot.syms.get_mut(symbol).ok_or("The symbol was closed while loading")?;
        let mut errors = Vec::new();
        let mut take = |r: Result<Vec<Candle>, String>, what: &str| match r {
            Ok(c) => c,
            Err(e) => {
                errors.push(format!("{what}: {e}"));
                Vec::new()
            }
        };
        let candles = take(hist.minutes, "1m");
        let history_error = (!errors.is_empty()).then(|| errors.join("; "));
        let bars = merge_bars(&candles, &s.bars.bars, &s.covered);
        let mut trades = TradeCols::default();
        for tr in &s.trades {
            trades.push(tr);
        }
        // The snapshot holds them already.
        s.past_dirty = false;
        Ok(Snapshot {
            venue: venue.to_string(),
            symbol: symbol.to_string(),
            bars,
            candle_sizes: slot.venue.candle_sizes(),
            minute_candles: candles.len(),
            live_from: s.trades.first().map_or_else(now_s, |t| t.ts_ns as f64 / 1e9),
            covered: s.covered_secs(),
            prepended: s.prepended,
            epoch: s.epoch,
            backfill: s.backfill.clone(),
            history_error,
            trades,
            book: book_top(&s.book),
            state: slot.state.clone(),
            why: slot.why.clone(),
        })
    }

    /// Loads past trades before the first live one: the disk cache, then the venue
    /// (newest first, back to the cache or `hours` before), and puts them in front.
    async fn backfill(self, venue: String, symbol: String, gen: u64, hours: u32) {
        // Runs `f` on the symbol if it is still the same subscription.
        let with = |f: &mut dyn FnMut(&mut Sym)| -> bool {
            let mut slots = self.slots.lock().unwrap();
            match slots.get_mut(&venue).and_then(|sl| sl.syms.get_mut(&symbol)) {
                Some(s) if s.gen == gen => {
                    f(s);
                    true
                }
                _ => false,
            }
        };
        // Start from the first live trade, so the two meet with no gap (wait up to 20 s for it).
        let mut boundary = None;
        for _ in 0..100 {
            let mut first = None;
            if !with(&mut |s| first = s.trades.first().map(|t| t.ts_ns)) {
                return;
            }
            if first.is_some() {
                boundary = first;
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let boundary = boundary.unwrap_or_else(now_ns);
        let window_start = boundary - hours as i64 * 3_600_000_000_000;
        let v = match self.slots.lock().unwrap().get(&venue) {
            Some(sl) => sl.venue.clone(),
            None => return,
        };
        // What the disk already has.
        let cache = self.cache();
        let (cached, cached_end, islands) = match cache.clone() {
            Some(c) => {
                let (vn, sy) = (venue.clone(), symbol.clone());
                tokio::task::spawn_blocking(move || {
                    let segs = c.segments(&vn, &sy);
                    // Fetch only after a saved range that runs unbroken from the start of the window
                    // (segments are merged). A later range alone doesn't count: a session closed before
                    // its past trades finished loading saves only its live trades, and the time before
                    // them would never be downloaded.
                    let end = segs.iter().find(|g| g.0 <= window_start && g.1 >= window_start).map(|g| g.1.min(boundary));
                    // Each saved range in the window: what the cached trades cover (with gaps between).
                    let islands: Vec<(i64, i64)> = segs.iter().filter(|g| g.1 >= window_start && g.0 < boundary).map(|g| (g.0.max(window_start), g.1.min(boundary))).collect();
                    (c.load(&vn, &sy, window_start, boundary), end, islands)
                })
                .await
                .unwrap_or_default()
            }
            None => (Vec::new(), None, Vec::new()),
        };
        let stop = cached_end.unwrap_or(window_start).max(window_start);
        let span = (boundary - stop).max(1) as f64;
        let mut fetched: Vec<Trade> = Vec::new();
        let mut oldest = boundary;
        let mut cursor = None;
        let mut error = None;
        // A venue with no past-trades API: only the disk cache (trades seen live before) fills in.
        let rest = v.has_past_trades();
        // Fetched trades already put on the chart (newest-first venues show pages as they come).
        let mut published = 0usize;
        let mut complete = stop >= boundary || !rest;
        // The range the fetched trades cover completely (forward venues set it).
        let mut covered: Option<(i64, i64)> = None;
        if v.pages_forward() && !complete {
            // Forward-paging venues: the window in slices, newest first, a few at once (paced to
            // the rate limit), each on the chart once it and every newer slice are in. A first
            // slice of an hour shows how busy the market is: the rest are sized to a few pages each.
            let pacer = Arc::new(Pacer::new(v.page_pause()));
            let probe_from = (boundary - SLICE_NS).max(stop);
            let mut reached = boundary;
            let mut slices: Vec<(i64, i64)> = Vec::new();
            match fetch_slice(&v, &symbol, &pacer, probe_from, boundary).await {
                Ok(page) => {
                    let per_ns = page.len().max(1) as f64 / (boundary - probe_from).max(1) as f64;
                    // (At least a quarter hour; the last slice stops at `stop`.)
                    let len = ((SLICE_TRADES as f64 / per_ns).min(i64::MAX as f64 / 2.0) as i64).max(SLICE_NS / 4);
                    let mut hi = probe_from;
                    while hi > stop {
                        let lo = (hi - len).max(stop);
                        slices.push((lo, hi));
                        hi = lo;
                    }
                    // Its trades go on the chart now.
                    if !self.publish_slice(&venue, &symbol, gen, &page, probe_from) {
                        return;
                    }
                    fetched.extend(page);
                    published = fetched.len();
                    reached = probe_from;
                }
                Err(e) => error = Some(e),
            }
            if error.is_none() {
                let mut results = futures_util::stream::iter(slices.into_iter().map(|(lo, hi)| {
                    let (v, symbol, pacer) = (v.clone(), symbol.clone(), pacer.clone());
                    async move { (lo, fetch_slice(&v, &symbol, &pacer, lo, hi).await) }
                }))
                .buffered(SLICES_AT_ONCE);
                while let Some((lo, r)) = results.next().await {
                    let page = match r {
                        Ok(p) => p,
                        Err(e) => {
                            error = Some(e);
                            break;
                        }
                    };
                    if !self.publish_slice(&venue, &symbol, gen, &page, lo) {
                        return;
                    }
                    fetched.extend(page);
                    published = fetched.len();
                    reached = lo;
                    let progress = ((boundary - reached) as f64 / span).clamp(0.0, 1.0);
                    if !with(&mut |s| s.set_backfill(BackfillInfo { state: "loading".into(), progress, from: Some(reached as f64 / 1e9), error: None })) {
                        return;
                    }
                }
            }
            complete = error.is_none() && reached <= stop;
            covered = Some((reached, boundary));
        }
        // Newest-first venues: each page goes on the chart as it arrives (at most once a
        // second), so recent footprint shows at once and older bars fill in behind it.
        let mut last_publish: Option<Instant> = None;
        while !complete && !v.pages_forward() {
            // The pause runs from this request's start (its round trip counts toward the rate).
            let started = tokio::time::Instant::now();
            let page = v.trades_page(symbol.clone(), cursor).await;
            let (page, next) = match page {
                Ok(p) => p,
                Err(e) => {
                    error = Some(e);
                    break;
                }
            };
            for t in &page {
                oldest = oldest.min(t.ts_ns);
                if t.ts_ns < boundary && t.ts_ns > stop {
                    fetched.push(*t);
                }
            }
            if oldest <= stop {
                complete = true;
            }
            if fetched.len() > published && last_publish.is_none_or(|t| t.elapsed() >= Duration::from_secs(1)) {
                let mut chunk = fetched[published..].to_vec();
                chunk.sort_by_key(|t| (t.ts_ns, t.id, t.px, t.qty.to_bits()));
                chunk.dedup();
                published = fetched.len();
                last_publish = Some(Instant::now());
                let from = chunk.first().map(|t| t.ts_ns);
                if !with(&mut |s| {
                    s.prepend(chunk.clone(), from, &[]);
                }) {
                    return;
                }
                // Saved as it goes (with the unbroken range back from the live trades), so closing
                // the app before the walk finishes keeps what it loaded.
                if let (Some(c), Some(f)) = (cache.clone(), from) {
                    let list: Vec<Trade> = chunk.into_iter().filter(|t| !in_islands(&islands, t.ts_ns)).collect();
                    let (vn, sy) = (venue.clone(), symbol.clone());
                    let _ = tokio::task::spawn_blocking(move || {
                        let _ = c.append(&vn, &sy, &list);
                        let _ = c.add_segments(&vn, &sy, &[(f, boundary)]);
                    })
                    .await;
                }
            }
            let progress = ((boundary - oldest.max(stop)) as f64 / span).clamp(0.0, 1.0);
            let alive = with(&mut |s| s.set_backfill(BackfillInfo { state: "loading".into(), progress, from: Some(oldest.max(stop) as f64 / 1e9), error: None }));
            if !alive {
                return;
            }
            if complete || page.is_empty() || next.is_none() {
                break;
            }
            cursor = next;
            tokio::time::sleep_until(started + v.page_pause()).await;
        }
        // Not on the chart yet (pages are in fetch order until the sort below).
        let unshown: Vec<Trade> = fetched[published.min(fetched.len())..].to_vec();
        // Save what came from the venue and isn't on disk yet (newest-first pages on the chart
        // were saved as they came; saved ranges are skipped), and the range it covers completely.
        let mut to_save: Vec<Trade> = if v.pages_forward() { fetched.clone() } else { unshown.clone() };
        to_save.retain(|t| !in_islands(&islands, t.ts_ns));
        // Pages can overlap (time-cursor venues): drop repeats before saving.
        to_save.sort_by_key(|t| (t.ts_ns, t.id, t.px, t.qty.to_bits()));
        to_save.dedup();
        if let Some(c) = cache.filter(|_| rest) {
            let (covered_from, covered_to) = covered.unwrap_or((if complete { stop } else { oldest }, boundary));
            let (vn, sy, list) = (venue.clone(), symbol.clone(), to_save);
            let _ = tokio::task::spawn_blocking(move || {
                let _ = c.append(&vn, &sy, &list);
                if covered_from < covered_to {
                    let _ = c.add_segments(&vn, &sy, &[(covered_from, covered_to)]);
                }
            })
            .await;
        }
        // The rest: the disk cache and anything not shown yet (all older than what's on the chart).
        // Fetched trades run unbroken up to the live ones: from where fetching stopped (all the
        // way to `stop` when it finished), and the cache adds its own ranges as islands.
        let reach = if rest && complete { Some(stop) } else { unshown.iter().map(|t| t.ts_ns).min() };
        let mut past = cached;
        past.extend(unshown);
        past.sort_by_key(|t| (t.ts_ns, t.id, t.px, t.qty.to_bits()));
        past.dedup();
        with(&mut |s| {
            s.prepend(past.clone(), reach, &islands);
            let from = s.trades.first().map(|t| t.ts_ns as f64 / 1e9);
            let state = if error.is_some() { "error" } else { "done" };
            s.set_backfill(BackfillInfo { state: state.into(), progress: 1.0, from, error: error.clone() });
        });
    }

    /// Puts a slice of past trades (`from` up to the trades already there, unbroken) in front.
    fn publish_slice(&self, venue: &str, symbol: &str, gen: u64, page: &[Trade], from: i64) -> bool {
        let mut slots = self.slots.lock().unwrap();
        match slots.get_mut(venue).and_then(|sl| sl.syms.get_mut(symbol)) {
            Some(s) if s.gen == gen => {
                let mut chunk = page.to_vec();
                chunk.sort_by_key(|t| (t.ts_ns, t.id, t.px, t.qty.to_bits()));
                chunk.dedup();
                s.prepend(chunk, Some(from), &[]);
                true
            }
            _ => false,
        }
    }

    /// Writes new live trades to the disk cache, with the ranges they cover.
    pub async fn flush_cache(&self) {
        let Some(c) = self.cache() else { return };
        // (venue, symbol, trades, ranges they complete)
        type Work = (String, String, Vec<Trade>, Vec<(i64, i64)>);
        let mut work: Vec<Work> = Vec::new();
        {
            let mut slots = self.slots.lock().unwrap();
            for (vid, slot) in slots.iter_mut() {
                for (sym, s) in slot.syms.iter_mut() {
                    if s.cached >= s.trades.len() {
                        continue;
                    }
                    let mut segs = Vec::new();
                    for t in &s.trades[s.cached..] {
                        if s.seg_break || s.live_seg.is_none() {
                            if let Some(g) = s.live_seg {
                                segs.push(g);
                            }
                            s.live_seg = Some((t.ts_ns, t.ts_ns));
                            s.seg_break = false;
                        }
                        if let Some(g) = s.live_seg.as_mut() {
                            g.1 = t.ts_ns;
                        }
                    }
                    segs.extend(s.live_seg);
                    work.push((vid.clone(), sym.clone(), s.trades[s.cached..].to_vec(), segs));
                    s.cached = s.trades.len();
                }
            }
        }
        if work.is_empty() {
            return;
        }
        let _ = tokio::task::spawn_blocking(move || {
            for (v, sym, trades, segs) in work {
                if c.append(&v, &sym, &trades).is_ok() {
                    let _ = c.add_segments(&v, &sym, &segs);
                }
            }
        })
        .await;
    }

    /// Removes a viewer; the last one unsubscribes the symbol.
    pub fn unsubscribe(&self, venue: &str, symbol: &str) {
        let mut slots = self.slots.lock().unwrap();
        let Some(slot) = slots.get_mut(venue) else { return };
        let Some(s) = slot.syms.get_mut(symbol) else { return };
        s.refs = s.refs.saturating_sub(1);
        if s.refs == 0 {
            slot.syms.remove(symbol);
            slot.push_symbols();
        }
    }

    /// History candles of one size: `count` before `end` (unix s; None = up to now). Delta unknown (buy = half).
    pub async fn candles(&self, venue: &str, symbol: &str, granularity: u32, end: Option<i64>, count: u32) -> Result<BarCols, String> {
        let v = self.slots.lock().unwrap().get(venue).map(|s| s.venue.clone()).ok_or_else(|| format!("Unknown data source {venue}"))?;
        if !v.candle_sizes().contains(&granularity) {
            return Err(format!("{venue} has no {granularity}s candles"));
        }
        Ok(BarCols::from_candles(&v.history(symbol.to_string(), granularity, end, count.min(20_000)).await?))
    }

    /// Every symbol a venue lists, most traded first.
    pub async fn products(&self, venue: &str) -> Result<Vec<conn::ProductInfo>, String> {
        let v = self.slots.lock().unwrap().get(venue).map(|s| s.venue.clone()).ok_or_else(|| format!("Unknown data source {venue}"))?;
        v.products().await
    }

    pub fn status(&self) -> Vec<VenueStatus> {
        let slots = self.slots.lock().unwrap();
        let mut v: Vec<VenueStatus> = slots
            .iter()
            .map(|(id, s)| VenueStatus { venue: id.clone(), state: s.state.clone(), why: s.why.clone(), symbols: s.syms.keys().cloned().collect() })
            .collect();
        v.sort_by(|a, b| a.venue.cmp(&b.venue));
        v
    }
}

#[cfg(test)]
mod tests;
