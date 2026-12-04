//! Replay of Databento CME MBO files (GLBX.MDP3, one .dbn.zst file per UTC day).
//!
//! Each day file is indexed once into a compact cache in `<folder>/.b3ar-cache/`:
//! the front month's trades (aggressor side + aggressor order number) and
//! 1-second order book snapshots (top 20 levels per side) and iceberg orders. The UI loads the
//! caches through `replay_load` and builds bars, footprints and order flow from
//! them, so the huge MBO files are only read once.
//!
//! - Front month: the outright with the most traded volume that day (spreads
//!   trade near zero, so instruments under 1000 points are skipped).
//! - Book: rebuilt from Add / Cancel / Modify / clear records for every
//!   instrument and carried from one day to the next (the order state at the
//!   end of each day is saved), so a roll day has the new contract's book too.
//! - Trades: one CME trade summary record per price level an aggressive order
//!   hit, tagged with the aggressor's order ID. Consecutive records with the
//!   same order ID get the same aggressor order number.
//! - Deep book: every 10 seconds, the whole book within 400 ticks of price
//!   (dense, one size per tick), saved next to the cache as `.deep`. The 1-second
//!   snapshots only keep the top 20 levels, which is a few points on NQ; the
//!   liquidity heatmap uses the deep book beyond them. Caches from before the
//!   deep book get it in one extra pass the next time the folder is opened.
//! - Icebergs: CME refills an iceberg's visible size with a Modify after each
//!   fill, so a resting order whose fills exceed the most it ever showed is an
//!   iceberg. Each one is saved with its price, side, total filled and the
//!   largest size it displayed.

use dbn::decode::{DbnMetadata, DecodeRecord, DynDecoder};
use dbn::{MboMsg, VersionUpgradePolicy};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};

pub const CACHE_VERSION: u32 = 2;
pub const LEVELS: usize = 20;
/// Deep book: ticks each side of the best bid, and seconds between snapshots.
pub const DEEP_TICKS: i64 = 400;
pub const DEEP_SEC: i64 = 10;
pub const DEEP_VERSION: u32 = 1;
const CACHE_DIR: &str = ".b3ar-cache";
const UNDEF_PRICE: i64 = i64::MAX;

#[derive(Serialize, Clone, Debug)]
pub struct DayInfo {
    /// Source file name.
    pub file: String,
    /// Cache path (load with `replay_load`).
    pub cache: String,
    /// Deep book path (load with `replay_load`; empty if it couldn't be built).
    #[serde(default)]
    pub deep: String,
    pub instrument_id: u32,
    pub trades: u32,
    pub volume: u64,
    /// Trades with no aggressor side (opening / auction prints).
    pub no_side: u32,
    pub snapshots: u32,
    pub icebergs: u32,
    pub tick: f64,
    pub first_ts: f64,
    pub last_ts: f64,
    /// Volume by instrument, largest first (top 5).
    pub volumes: Vec<(u32, u64)>,
}

#[derive(Serialize, Clone)]
pub struct Progress {
    pub file: String,
    pub index: usize,
    pub count: usize,
    pub phase: String,
    pub done: f64,
}

/// MBO day files in a folder, in date order (file names carry the date).
pub fn day_files(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut out: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|e| format!("Can't read {}: {e}", dir.display()))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            let n = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase();
            p.is_file() && n.contains("mbo") && (n.ends_with(".dbn.zst") || n.ends_with("dbn.zst") || n.ends_with(".dbn"))
        })
        .collect();
    out.sort();
    Ok(out)
}

fn deep_path(file: &Path) -> PathBuf {
    let name = file.file_name().unwrap().to_string_lossy().to_string();
    file.parent().unwrap_or(Path::new(".")).join(CACHE_DIR).join(format!("{name}.deep"))
}

fn deep_ok(file: &Path) -> bool {
    let Ok(mut f) = File::open(deep_path(file)) else { return false };
    let mut head = [0u8; 8];
    use std::io::Read;
    f.read_exact(&mut head).is_ok() && &head[0..4] == b"B3RD" && u32::from_le_bytes(head[4..8].try_into().unwrap()) == DEEP_VERSION
}

fn cache_paths(file: &Path) -> (PathBuf, PathBuf, PathBuf) {
    let dir = file.parent().unwrap_or(Path::new(".")).join(CACHE_DIR);
    let name = file.file_name().unwrap().to_string_lossy().to_string();
    (dir.join(format!("{name}.b3rc")), dir.join(format!("{name}.book")), dir.join(format!("{name}.json")))
}

fn open_decoder(file: &Path) -> Result<DynDecoder<'static, BufReader<File>>, String> {
    DynDecoder::from_file(file, VersionUpgradePolicy::UpgradeToV3).map_err(|e| format!("{}: not a readable DBN file ({e})", file.display()))
}

/// Fraction of the file's time range covered by `ts` (for progress).
fn frac(start: u64, end: u64, ts: u64) -> f64 {
    if end <= start {
        return 0.0;
    }
    (ts.saturating_sub(start) as f64 / (end - start) as f64).clamp(0.0, 1.0)
}

// ---------------------------------------------------------------- book

#[derive(Clone, Copy)]
pub struct Order {
    inst: u32,
    bid: bool,
    price: i64,
    size: u32,
}

#[derive(Default)]
struct Levels {
    bids: BTreeMap<i64, u64>,
    asks: BTreeMap<i64, u64>,
}

impl Levels {
    fn change(&mut self, bid: bool, price: i64, delta: i64) {
        let side = if bid { &mut self.bids } else { &mut self.asks };
        let e = side.entry(price).or_insert(0);
        let v = *e as i64 + delta;
        if v <= 0 {
            side.remove(&price);
        } else {
            *e = v as u64;
        }
    }
}

/// Orders for every instrument, plus price levels for the instrument being recorded.
struct Book {
    orders: HashMap<u64, Order>,
    front: u32,
    levels: Levels,
}

impl Book {
    fn new(front: u32, orders: HashMap<u64, Order>) -> Self {
        let mut b = Book { orders, front, levels: Levels::default() };
        for o in b.orders.values() {
            if o.inst == front {
                b.levels.change(o.bid, o.price, o.size as i64);
            }
        }
        b
    }

    fn apply(&mut self, r: &MboMsg) -> bool {
        let inst = r.hd.instrument_id;
        let action = r.action as u8;
        let front = inst == self.front;
        match action {
            b'A' => {
                let bid = r.side as u8 == b'B';
                if r.side as u8 == b'N' || r.price == UNDEF_PRICE {
                    return false;
                }
                if let Some(old) = self.orders.insert(r.order_id, Order { inst, bid, price: r.price, size: r.size }) {
                    if old.inst == self.front {
                        self.levels.change(old.bid, old.price, -(old.size as i64));
                    }
                }
                if front {
                    self.levels.change(bid, r.price, r.size as i64);
                }
                front
            }
            b'C' => {
                if let Some(o) = self.orders.get_mut(&r.order_id) {
                    let cut = r.size.min(o.size);
                    o.size -= cut;
                    let (inst, bid, price, left) = (o.inst, o.bid, o.price, o.size);
                    if left == 0 {
                        self.orders.remove(&r.order_id);
                    }
                    if inst == self.front {
                        self.levels.change(bid, price, -(cut as i64));
                        return true;
                    }
                }
                false
            }
            b'M' => {
                let bid = r.side as u8 == b'B';
                let new = Order { inst, bid, price: r.price, size: r.size };
                let old = self.orders.insert(r.order_id, new);
                let mut touched = false;
                if let Some(o) = old {
                    if o.inst == self.front {
                        self.levels.change(o.bid, o.price, -(o.size as i64));
                        touched = true;
                    }
                }
                if front {
                    self.levels.change(bid, r.price, r.size as i64);
                    touched = true;
                }
                touched
            }
            b'R' => {
                self.orders.retain(|_, o| o.inst != inst);
                if front {
                    self.levels = Levels::default();
                }
                front
            }
            _ => false, // Trade / Fill / None don't change the book (fills come with cancels)
        }
    }
}

fn save_orders(path: &Path, orders: &HashMap<u64, Order>) -> Result<(), String> {
    let mut w = BufWriter::new(File::create(path).map_err(|e| e.to_string())?);
    w.write_all(&(orders.len() as u64).to_le_bytes()).map_err(|e| e.to_string())?;
    for (id, o) in orders {
        w.write_all(&id.to_le_bytes()).unwrap();
        w.write_all(&o.inst.to_le_bytes()).unwrap();
        w.write_all(&[o.bid as u8]).unwrap();
        w.write_all(&o.price.to_le_bytes()).unwrap();
        w.write_all(&o.size.to_le_bytes()).unwrap();
    }
    w.flush().map_err(|e| e.to_string())
}

fn load_orders(path: &Path) -> Option<HashMap<u64, Order>> {
    let data = fs::read(path).ok()?;
    let n = u64::from_le_bytes(data.get(0..8)?.try_into().ok()?) as usize;
    let mut out = HashMap::with_capacity(n);
    let mut p = 8;
    for _ in 0..n {
        let b = data.get(p..p + 25)?;
        let id = u64::from_le_bytes(b[0..8].try_into().ok()?);
        let inst = u32::from_le_bytes(b[8..12].try_into().ok()?);
        let bid = b[12] != 0;
        let price = i64::from_le_bytes(b[13..21].try_into().ok()?);
        let size = u32::from_le_bytes(b[21..25].try_into().ok()?);
        out.insert(id, Order { inst, bid, price, size });
        p += 25;
    }
    Some(out)
}

/// A resting order that filled for more than it ever displayed.
pub struct Iceberg {
    t0: f64,
    t1: f64,
    price: i64,
    bid: bool,
    filled: u64,
    shown: u32,
}

/// Deep book snapshots: the book within DEEP_TICKS of the best bid, one size per tick.
struct Deep {
    tick: i64,
    time: Vec<f64>,
    base: Vec<i32>,
    size: Vec<u16>,
    win: i64,
    dirty: bool,
}

impl Deep {
    const ROWS: usize = (2 * DEEP_TICKS + 1) as usize;

    fn new(tick: i64) -> Self {
        Deep { tick, time: Vec::new(), base: Vec::new(), size: Vec::new(), win: i64::MIN, dirty: false }
    }

    /// Call for every front-month record after applying it (same timing as the 1 s snapshots).
    fn step(&mut self, lv: &Levels, sec: i64, changed: bool) {
        let win = sec.div_euclid(DEEP_SEC);
        if win != self.win {
            if self.dirty && self.win != i64::MIN {
                self.snap(lv, self.win * DEEP_SEC + DEEP_SEC - 1);
            }
            self.win = win;
            self.dirty = false;
        }
        if changed {
            self.dirty = true;
        }
    }

    fn finish(&mut self, lv: &Levels) {
        if self.dirty && self.win != i64::MIN {
            self.snap(lv, self.win * DEEP_SEC + DEEP_SEC - 1);
        }
        self.dirty = false;
    }

    /// The book as it stood at the end of second `t`.
    fn snap(&mut self, lv: &Levels, t: i64) {
        let Some(bp) = lv.bids.keys().next_back().or_else(|| lv.asks.keys().next()).copied() else { return };
        let b = bp / self.tick;
        let (lo, hi) = ((b - DEEP_TICKS) * self.tick, (b + DEEP_TICKS) * self.tick);
        let start = self.size.len();
        self.size.resize(start + Self::ROWS, 0);
        for (p, v) in lv.bids.range(lo..=hi).chain(lv.asks.range(lo..=hi)) {
            let j = (p / self.tick - (b - DEEP_TICKS)) as usize;
            if j < Self::ROWS {
                let s = &mut self.size[start + j];
                *s = (*s as u64 + v).min(u16::MAX as u64) as u16;
            }
        }
        self.time.push(t as f64);
        self.base.push(b as i32);
    }

    /// Layout (little-endian, arrays 8-byte aligned): header 32 bytes: "B3RD", version u32,
    /// half-width ticks u32, seconds u32, snapshots u32, (pad); time f64[m] (unix s, the book
    /// at the end of that second); base i32[m] (best bid, ticks); size u16[m * (2 * half + 1)]
    /// where row j is the price base - half + j ticks (bids and offers together).
    fn write(&self, path: &Path) -> Result<(), String> {
        let m = self.time.len();
        let mut buf: Vec<u8> = Vec::with_capacity(32 + m * 12 + self.size.len() * 2 + 16);
        buf.extend_from_slice(b"B3RD");
        buf.extend_from_slice(&DEEP_VERSION.to_le_bytes());
        buf.extend_from_slice(&(DEEP_TICKS as u32).to_le_bytes());
        buf.extend_from_slice(&(DEEP_SEC as u32).to_le_bytes());
        buf.extend_from_slice(&(m as u32).to_le_bytes());
        buf.resize(32, 0);
        for t in &self.time {
            buf.extend_from_slice(&t.to_le_bytes());
        }
        for b in &self.base {
            buf.extend_from_slice(&b.to_le_bytes());
        }
        while buf.len() % 8 != 0 {
            buf.push(0);
        }
        for s in &self.size {
            buf.extend_from_slice(&s.to_le_bytes());
        }
        let tmp = path.with_extension("tmp");
        fs::write(&tmp, &buf).map_err(|e| e.to_string())?;
        fs::rename(&tmp, path).map_err(|e| e.to_string())
    }
}

/// Builds only the deep book of a day that was indexed before the deep book existed
/// (one pass over the file, starting from the previous day's order state).
fn deep_day(file: &Path, prev_orders: Option<HashMap<u64, Order>>, front: u32, tick: i64, progress: &mut dyn FnMut(&str, f64)) -> Result<(), String> {
    let mut book = Book::new(front, prev_orders.unwrap_or_default());
    let mut deep = Deep::new(tick);
    let mut dec = open_decoder(file)?;
    let (start, end) = (dec.metadata().start, dec.metadata().end.map(|e| e.get()).unwrap_or(0));
    let mut n = 0u64;
    while let Some(r) = dec.decode_record::<MboMsg>().map_err(|e| e.to_string())? {
        n += 1;
        if n % 2_000_000 == 0 {
            progress("Building the deep book", frac(start, end, r.hd.ts_event));
        }
        let changed = book.apply(r);
        if r.hd.instrument_id != front {
            continue;
        }
        deep.step(&book.levels, (r.hd.ts_event / 1_000_000_000) as i64, changed && !r.flags.is_snapshot());
    }
    deep.finish(&book.levels);
    progress("Saving", 0.99);
    deep.write(&deep_path(file))
}

// ---------------------------------------------------------------- indexing

fn gcd(a: i64, b: i64) -> i64 {
    if b == 0 {
        a.abs()
    } else {
        gcd(b, a % b)
    }
}

/// Indexes one day file. `prev_orders` is the order state at the end of the previous day (if any).
pub fn index_day(file: &Path, prev_orders: Option<HashMap<u64, Order>>, progress: &mut dyn FnMut(&str, f64)) -> Result<DayInfo, String> {
    // Pass 1: traded volume per instrument.
    progress("Finding the front month", 0.0);
    // Per instrument: volume, last price, tick (gcd of the first 50k trade prices), trades.
    let mut vol: HashMap<u32, (u64, i64, i64, u32)> = HashMap::new();
    {
        let mut dec = open_decoder(file)?;
        let (start, end) = (dec.metadata().start, dec.metadata().end.map(|e| e.get()).unwrap_or(0));
        let mut n = 0u64;
        while let Some(r) = dec.decode_record::<MboMsg>().map_err(|e| e.to_string())? {
            if r.action as u8 == b'T' && r.price != UNDEF_PRICE {
                let e = vol.entry(r.hd.instrument_id).or_insert((0, 0, 0, 0));
                e.0 += r.size as u64;
                e.1 = r.price;
                if e.3 < 50_000 {
                    e.2 = gcd(e.2, r.price);
                    e.3 += 1;
                }
            }
            n += 1;
            if n % 2_000_000 == 0 {
                progress("Finding the front month", frac(start, end, r.hd.ts_event) * 0.3);
            }
        }
    }
    let mut volumes: Vec<(u32, u64)> = vol.iter().map(|(k, v)| (*k, v.0)).collect();
    volumes.sort_by(|a, b| b.1.cmp(&a.1));
    // Outrights only: spreads trade near zero.
    let front = vol
        .iter()
        .filter(|(_, v)| (v.1 as f64 / 1e9).abs() >= 1000.0)
        .max_by_key(|(_, v)| v.0)
        .map(|(k, _)| *k)
        .unwrap_or(0);
    // Tick size: greatest common divisor of trade prices (prices are 1e-9 units).
    let mut tick = vol.get(&front).map(|v| v.2).unwrap_or(0);
    if tick < 1_000_000 {
        tick = 250_000_000; // fallback: 0.25
    }

    // Pass 2: book for every instrument; trades and snapshots for the front month.
    let mut book = Book::new(front, prev_orders.unwrap_or_default());
    let mut deep = Deep::new(tick);
    let mut t_ts: Vec<f64> = Vec::new();
    let mut t_px: Vec<i64> = Vec::new();
    let mut t_sz: Vec<u32> = Vec::new();
    let mut t_side: Vec<i8> = Vec::new();
    let mut t_ord: Vec<i32> = Vec::new();
    let mut s_ts: Vec<f64> = Vec::new();
    let mut s_book: Vec<(i64, u32)> = Vec::new(); // per snapshot: LEVELS bids then LEVELS asks
    let mut last_id: u64 = 0;
    let mut ord_seq: i32 = 0;
    let mut no_side = 0u32;
    // Icebergs: largest size each front-month order displayed, fills per order, events.
    let mut shown: HashMap<u64, u32> = HashMap::new();
    let mut fills: HashMap<u64, u64> = HashMap::new();
    let mut ice_idx: HashMap<u64, usize> = HashMap::new();
    let mut ice: Vec<Iceberg> = Vec::new();
    let mut cur_sec: i64 = i64::MIN;
    let mut dirty = false;
    let mut n = 0u64;
    let mut dec = open_decoder(file)?;
    let (start, end) = (dec.metadata().start, dec.metadata().end.map(|e| e.get()).unwrap_or(0));
    let snap = |book: &Book, s_ts: &mut Vec<f64>, s_book: &mut Vec<(i64, u32)>, sec: i64| {
        s_ts.push(sec as f64);
        let mut k = 0;
        for (p, v) in book.levels.bids.iter().rev().take(LEVELS) {
            s_book.push((*p, (*v).min(u32::MAX as u64) as u32));
            k += 1;
        }
        for _ in k..LEVELS {
            s_book.push((UNDEF_PRICE, 0));
        }
        k = 0;
        for (p, v) in book.levels.asks.iter().take(LEVELS) {
            s_book.push((*p, (*v).min(u32::MAX as u64) as u32));
            k += 1;
        }
        for _ in k..LEVELS {
            s_book.push((UNDEF_PRICE, 0));
        }
    };
    while let Some(r) = dec.decode_record::<MboMsg>().map_err(|e| e.to_string())? {
        n += 1;
        if n % 2_000_000 == 0 {
            progress("Rebuilding the book", 0.3 + frac(start, end, r.hd.ts_event) * 0.7);
        }
        let ts = r.hd.ts_event;
        let changed = book.apply(r);
        if r.hd.instrument_id != front {
            continue;
        }
        // One snapshot per second, taken at the end of a second in which the book changed
        // (snapshot time = the start of that second).
        let sec = (ts / 1_000_000_000) as i64;
        if sec != cur_sec {
            if dirty && cur_sec != i64::MIN {
                snap(&book, &mut s_ts, &mut s_book, cur_sec);
            }
            cur_sec = sec;
            dirty = false;
        }
        if changed && !r.flags.is_snapshot() {
            dirty = true;
        }
        deep.step(&book.levels, sec, changed && !r.flags.is_snapshot());
        match r.action as u8 {
            b'A' | b'M' => {
                let e = shown.entry(r.order_id).or_insert(0);
                *e = (*e).max(r.size);
            }
            b'F' if r.size > 0 && r.price != UNDEF_PRICE => {
                let shown_max = *shown.entry(r.order_id).or_insert_with(|| book.orders.get(&r.order_id).map(|o| o.size).unwrap_or(0));
                let f = fills.entry(r.order_id).or_insert(0);
                *f += r.size as u64;
                let t = ts as f64 / 1e9;
                if let Some(&k) = ice_idx.get(&r.order_id) {
                    ice[k].filled = *f;
                    ice[k].t1 = t;
                } else if shown_max > 0 && *f > shown_max as u64 {
                    ice_idx.insert(r.order_id, ice.len());
                    ice.push(Iceberg { t0: t, t1: t, price: r.price, bid: r.side as u8 == b'B', filled: *f, shown: shown_max });
                }
            }
            b'C' => {
                if !book.orders.contains_key(&r.order_id) {
                    shown.remove(&r.order_id);
                    fills.remove(&r.order_id);
                    ice_idx.remove(&r.order_id);
                }
            }
            _ => {}
        }
        if r.action as u8 == b'T' && r.price != UNDEF_PRICE && r.size > 0 {
            let side = match r.side as u8 {
                b'B' => 1,
                b'A' => -1,
                _ => {
                    no_side += 1;
                    0
                }
            };
            if r.order_id == 0 || r.order_id != last_id {
                ord_seq += 1;
            }
            last_id = r.order_id;
            t_ts.push(ts as f64 / 1e9);
            t_px.push(r.price);
            t_sz.push(r.size);
            t_side.push(side);
            t_ord.push(ord_seq);
        }
    }
    if dirty && cur_sec != i64::MIN {
        snap(&book, &mut s_ts, &mut s_book, cur_sec);
    }
    deep.finish(&book.levels);

    let (cache, book_path, json_path) = cache_paths(file);
    fs::create_dir_all(cache.parent().unwrap()).map_err(|e| format!("Can't create the cache folder: {e}"))?;
    progress("Saving", 0.99);
    write_cache(&cache, front, tick, &t_ts, &t_px, &t_sz, &t_side, &t_ord, &s_ts, &s_book, &ice)?;
    deep.write(&deep_path(file))?;
    save_orders(&book_path, &book.orders)?;
    let info = DayInfo {
        file: file.file_name().unwrap().to_string_lossy().to_string(),
        cache: cache.to_string_lossy().to_string(),
        deep: deep_path(file).to_string_lossy().to_string(),
        instrument_id: front,
        trades: t_ts.len() as u32,
        volume: t_sz.iter().map(|s| *s as u64).sum(),
        no_side,
        snapshots: s_ts.len() as u32,
        icebergs: ice.len() as u32,
        tick: tick as f64 / 1e9,
        first_ts: t_ts.first().copied().unwrap_or(0.0),
        last_ts: t_ts.last().copied().unwrap_or(0.0),
        volumes: volumes.into_iter().take(5).collect(),
    };
    fs::write(&json_path, serde_json::to_string_pretty(&info).unwrap()).map_err(|e| e.to_string())?;
    Ok(info)
}

/// Cache layout v2 (little-endian, every array 8-byte aligned):
/// header 64 bytes: "B3RC", version u32, instrument u32, levels u32, tick (1e-9) i64,
///   trades u32, snapshots u32, icebergs u32, (pad)
/// trades: time f64[n] (unix s), price ticks i32[n], size u32[n], side i8[n], order i32[n]
/// snapshots: time f64[m], base i32[m] (best bid in ticks, else best ask),
///   bid offsets i16[m*L] (base - price), bid sizes u16[m*L], ask offsets i16[m*L]
///   (price - base), ask sizes u16[m*L]; empty level = offset -32768
/// icebergs: first fill f64[k], last fill f64[k], price ticks i32[k], total filled u32[k],
///   largest displayed u32[k], side i8[k] (+1 resting bid, -1 resting offer)
#[allow(clippy::too_many_arguments)]
fn write_cache(path: &Path, inst: u32, tick: i64, ts: &[f64], px: &[i64], sz: &[u32], side: &[i8], ord: &[i32], s_ts: &[f64], s_book: &[(i64, u32)], ice: &[Iceberg]) -> Result<(), String> {
    let m = s_ts.len();
    let mut buf: Vec<u8> = Vec::with_capacity(64 + ts.len() * 21 + m * (12 + LEVELS * 8) + ice.len() * 32);
    let pad = |buf: &mut Vec<u8>| {
        while buf.len() % 8 != 0 {
            buf.push(0);
        }
    };
    buf.extend_from_slice(b"B3RC");
    buf.extend_from_slice(&CACHE_VERSION.to_le_bytes());
    buf.extend_from_slice(&inst.to_le_bytes());
    buf.extend_from_slice(&(LEVELS as u32).to_le_bytes());
    buf.extend_from_slice(&tick.to_le_bytes());
    buf.extend_from_slice(&(ts.len() as u32).to_le_bytes());
    buf.extend_from_slice(&(m as u32).to_le_bytes());
    buf.extend_from_slice(&(ice.len() as u32).to_le_bytes());
    buf.resize(64, 0);
    let ticks = |p: i64| p / tick;
    for t in ts {
        buf.extend_from_slice(&t.to_le_bytes());
    }
    for p in px {
        buf.extend_from_slice(&(ticks(*p) as i32).to_le_bytes());
    }
    pad(&mut buf);
    for s in sz {
        buf.extend_from_slice(&s.to_le_bytes());
    }
    pad(&mut buf);
    for s in side {
        buf.extend_from_slice(&s.to_le_bytes());
    }
    pad(&mut buf);
    for o in ord {
        buf.extend_from_slice(&o.to_le_bytes());
    }
    pad(&mut buf);
    for t in s_ts {
        buf.extend_from_slice(&t.to_le_bytes());
    }
    // Base price per snapshot: best bid, else best ask.
    let bases: Vec<i64> = s_book
        .chunks(2 * LEVELS)
        .map(|c| if c[0].0 != UNDEF_PRICE { ticks(c[0].0) } else if c[LEVELS].0 != UNDEF_PRICE { ticks(c[LEVELS].0) } else { i32::MIN as i64 })
        .collect();
    for b in &bases {
        buf.extend_from_slice(&(*b as i32).to_le_bytes());
    }
    pad(&mut buf);
    // Four blocks: bid offsets, bid sizes, ask offsets, ask sizes.
    for block in 0..4 {
        let ask = block >= 2;
        let sizes = block % 2 == 1;
        for (k, c) in s_book.chunks(2 * LEVELS).enumerate() {
            let lv = if ask { &c[LEVELS..] } else { &c[..LEVELS] };
            for (p, s) in lv {
                let off = if *p == UNDEF_PRICE || bases[k] == i32::MIN as i64 {
                    None
                } else {
                    let d = if ask { ticks(*p) - bases[k] } else { bases[k] - ticks(*p) };
                    if d > i16::MAX as i64 || d <= i16::MIN as i64 { None } else { Some(d as i16) }
                };
                if sizes {
                    let v: u16 = if off.is_some() { (*s).min(u16::MAX as u32) as u16 } else { 0 };
                    buf.extend_from_slice(&v.to_le_bytes());
                } else {
                    buf.extend_from_slice(&off.unwrap_or(i16::MIN).to_le_bytes());
                }
            }
        }
        pad(&mut buf);
    }
    for e in ice {
        buf.extend_from_slice(&e.t0.to_le_bytes());
    }
    for e in ice {
        buf.extend_from_slice(&e.t1.to_le_bytes());
    }
    for e in ice {
        buf.extend_from_slice(&(ticks(e.price) as i32).to_le_bytes());
    }
    pad(&mut buf);
    for e in ice {
        buf.extend_from_slice(&(e.filled.min(u32::MAX as u64) as u32).to_le_bytes());
    }
    pad(&mut buf);
    for e in ice {
        buf.extend_from_slice(&e.shown.to_le_bytes());
    }
    pad(&mut buf);
    for e in ice {
        buf.push(if e.bid { 1u8 } else { 0xFFu8 });
    }
    pad(&mut buf);
    // Write to a temp file first so an interrupted index never leaves a half cache.
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, &buf).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn cached_info(file: &Path) -> Option<DayInfo> {
    let (cache, _, json) = cache_paths(file);
    let head = fs::read(&cache).ok()?;
    if head.len() < 64 || &head[0..4] != b"B3RC" || u32::from_le_bytes(head[4..8].try_into().ok()?) != CACHE_VERSION {
        return None;
    }
    let text = fs::read_to_string(json).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    Some(DayInfo {
        file: v["file"].as_str()?.to_string(),
        cache: cache.to_string_lossy().to_string(),
        deep: deep_path(file).to_string_lossy().to_string(),
        instrument_id: v["instrument_id"].as_u64()? as u32,
        trades: v["trades"].as_u64()? as u32,
        volume: v["volume"].as_u64()?,
        no_side: v["no_side"].as_u64()? as u32,
        snapshots: v["snapshots"].as_u64()? as u32,
        icebergs: v["icebergs"].as_u64()? as u32,
        tick: v["tick"].as_f64()?,
        first_ts: v["first_ts"].as_f64()?,
        last_ts: v["last_ts"].as_f64()?,
        volumes: v["volumes"].as_array()?.iter().filter_map(|x| Some((x[0].as_u64()? as u32, x[1].as_u64()?))).collect(),
    })
}

/// Indexes every day in the folder that has no cache yet (in date order, carrying
/// the book from the day before) and returns all days.
pub fn open_folder(dir: &Path, progress: &mut dyn FnMut(Progress)) -> Result<Vec<DayInfo>, String> {
    let files = day_files(dir)?;
    if files.is_empty() {
        return Err(format!("No MBO .dbn.zst files in {}", dir.display()));
    }
    let count = files.len();
    let mut out = Vec::with_capacity(count);
    let mut prev_book: Option<PathBuf> = None;
    for (i, f) in files.iter().enumerate() {
        let name = f.file_name().unwrap().to_string_lossy().to_string();
        let mut cb = |phase: &str, done: f64| progress(Progress { file: name.clone(), index: i, count, phase: phase.to_string(), done });
        let mut info = match cached_info(f) {
            Some(info) => info,
            None => {
                let prev = prev_book.as_ref().and_then(|p| load_orders(p));
                index_day(f, prev, &mut cb)?
            }
        };
        if !deep_ok(f) {
            // Cache from before the deep book: one extra pass. The heatmap still works without it.
            let prev = prev_book.as_ref().and_then(|p| load_orders(p));
            let tick = (info.tick * 1e9).round() as i64;
            if deep_day(f, prev, info.instrument_id, tick, &mut cb).is_err() {
                info.deep = String::new();
            }
        }
        prev_book = Some(cache_paths(f).1);
        out.push(info);
    }
    Ok(out)
}
