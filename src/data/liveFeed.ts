/**
 * Live data from the Rust core (src-tauri/src/live). The core keeps one
 * connection per venue, the book, trades and 1-minute bars; this feed asks it
 * for a symbol's data so far (`live_subscribe`), then applies the batches of
 * new trades and book updates it sends every 100 ms ("live-data" events).
 *
 * Bars: history candles (delta unknown) up to the moment the feed started,
 * then bars built from live trades with their real aggressor side. History
 * is daily candles (years), then hourly (months), then 1-minute (days):
 * charts of an hour or more use the longer ones.
 * The order book is sampled once a second into a DepthBook, like replays.
 *
 * Footprint history: the core loads past trades in the background (disk
 * cache, then Coinbase) and puts them in front of the live ones. It then
 * bumps the symbol's epoch; the feed fetches the symbol again and asks the
 * app to reload its charts (`onReset`).
 *
 * The transport (Tauri commands and events) is swappable so the browser
 * preview and tests can drive the feed with a fake core.
 */
import { bucketStart } from "../time";
import { BarSeries } from "./barSeries";
import { EMPTY_LEVEL, type DeepBook, type DepthBook, type Ladder } from "./depth";
import type { DataFeed } from "./feed";
import { aggregate } from "./sampleFeed";
import { BINANCE_SYMBOLS, CME_SYMBOLS, COINBASE_DERIV_SYMBOLS, COINBASE_SYMBOLS, HYPERLIQUID_SYMBOLS, KRAKEN_FUTURES_SYMBOLS, KRAKEN_SYMBOLS, STOCK_SYMBOLS, cryptoSpecs, findSymbol, futuresSpecs, registerSymbols, stockSpecs, type ProductInfo } from "./symbols";
import type { SessionProfile } from "../time";
import { TradeTape, type SymbolTrades } from "./tradeTape";
import type { BarUpdate, FeedState, SymbolSpec, Timeframe } from "./types";

export type ConnState = "connecting" | "live" | "reconnecting" | "idle";

/** Loading past trades (live::BackfillInfo). */
export interface BackfillInfo {
  state: "off" | "waiting" | "loading" | "done" | "error";
  progress: number;
  /** Oldest trade loaded (unix s). */
  from: number | null;
  error: string | null;
}

export interface BookTop {
  t: number;
  valid: boolean;
  bids: [number, number][];
  asks: [number, number][];
}

/** One symbol's changes since the last batch (live::SymBatch). */
/** Trade columns: plain arrays, or typed arrays read in place from the core's binary. */
interface Col extends ArrayLike<number> {
  slice(start?: number, end?: number): Col;
}
export interface TradeArrays {
  t: Col;
  p: Col;
  q: Col;
  s: Col;
}

export interface LiveBatch {
  venue: string;
  symbol: string;
  /** Index of the first trade here in the symbol's trade list (past trades included). */
  start: number;
  /** Index of the first trade here among the live trades only (older cores: missing). */
  live_start?: number;
  t: number[];
  p: number[];
  q: number[];
  s: number[];
  book?: BookTop | null;
  /** The book within a few % of price in equal price bands (every few seconds), for heatmaps. */
  deep?: DeepTop | null;
  /**
   * Past trades put in front so far, when more came. They stay in the core: a window holding
   * `n` pulls the oldest `past_total - n` (LiveTransport.past, raw binary).
   */
  past_total?: number | null;
  /** The covered spans again, when they changed. */
  covered?: [number, number][] | null;
  state?: ConnState | null;
  why?: string | null;
  epoch?: number;
  backfill?: BackfillInfo | null;
}

/** Row j: prices [lo + j × step, lo + (j + 1) × step) (live::DeepTop). */
export interface DeepTop {
  t: number;
  lo: number;
  step: number;
  sizes: number[];
}

export interface BarCols {
  t: number[];
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  v: number[];
  b: number[];
}

/** A symbol's data so far (live::Snapshot). */
export interface LiveSnapshot {
  venue: string;
  symbol: string;
  /** 1-minute bars: history, then built from live trades. */
  bars: BarCols;
  /** How many 1-minute history candles the venue returned (fewer than asked: nothing older). */
  minute_candles?: number;
  /** Candle sizes the venue serves (seconds); other sizes load on demand. */
  candle_sizes?: number[];
  live_from: number;
  /** Spans (unix s) the trades cover completely, the last running on live (older cores: missing). */
  covered?: [number, number][];
  /** Past trades put in front of the tape so far, all in `trades` (older cores: missing). */
  prepended?: number;
  history_error: string | null;
  trades: TradeArrays;
  book: BookTop;
  state: ConnState;
  why: string;
  epoch?: number;
  backfill?: BackfillInfo;
}

export interface LiveTransport {
  /** False: sources that need an account work without keys (the simulated core). */
  needsKeys?: boolean;
  /** Opens a symbol: its data so far; `backfillHours` of past trades load in the background. */
  subscribe(venue: string, symbol: string, minutes: number, backfillHours: number): Promise<LiveSnapshot>;
  /** An open symbol's data again (after past trades were added). */
  snapshot(venue: string, symbol: string, minutes: number): Promise<LiveSnapshot>;
  /**
   * Past trades the window lacks, holding `have` of them: the oldest `total - have`, oldest
   * first (older cores: missing, and their batches carried the trades instead).
   */
  past?(venue: string, symbol: string, have: number): Promise<PastTrades>;
  /** Every symbol the venue lists, most traded first. */
  products(venue: string): Promise<ProductInfo[]>;
  /** History candles of one size: `count` before `end` (unix s; null = up to now), oldest first. */
  candles(venue: string, symbol: string, granularity: number, end: number | null, count: number): Promise<BarCols>;
  unsubscribe(venue: string, symbol: string): void;
  /** Calls `cb` with every batch; resolves to an unlisten function. */
  listen(cb: (batches: LiveBatch[]) => void): Promise<() => void>;
}

export interface PastTrades {
  /** Past trades the core has put in front in all. */
  total: number;
  trades: TradeArrays;
}

// ---------------------------------------------------------------- binary from the core
// Bulk trades come as raw little-endian arrays (live::encode_trades): JSON for a busy day is
// tens of MB, and Tauri events run as script on the drawing thread. Typed arrays read in place.

/** An 8-byte-aligned ArrayBuffer of what `invoke` returned for a raw response. */
function rawBuffer(x: unknown): ArrayBuffer {
  if (x instanceof ArrayBuffer) return x;
  if (ArrayBuffer.isView(x)) {
    const v = x as ArrayBufferView;
    if (v.byteOffset % 8 === 0 && v.byteOffset + v.byteLength === v.buffer.byteLength && v.buffer instanceof ArrayBuffer) return v.buffer.slice(v.byteOffset);
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice().buffer;
  }
  if (Array.isArray(x)) return new Uint8Array(x as number[]).buffer;
  throw new Error("Unreadable data from the core");
}

/** u32 count, 4 padding, t / p / q as f64[count], s as i8[count], padded to 8. */
function decodeTrades(buf: ArrayBuffer, at: number): TradeArrays {
  const n = new DataView(buf).getUint32(at, true);
  let o = at + 8;
  const t = new Float64Array(buf, o, n);
  o += 8 * n;
  const p = new Float64Array(buf, o, n);
  o += 8 * n;
  const q = new Float64Array(buf, o, n);
  o += 8 * n;
  const s = new Int8Array(buf, o, n);
  return { t, p, q, s };
}

/** live::Snapshot::encode: u32 JSON length, the JSON (no trades), padding, the trades. */
export function decodeSnapshot(x: unknown): LiveSnapshot {
  const buf = rawBuffer(x);
  const len = new DataView(buf).getUint32(0, true);
  const snap = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, len))) as LiveSnapshot;
  snap.trades = decodeTrades(buf, Math.ceil((4 + len) / 8) * 8);
  return snap;
}

/** live::encode_past: u64 total, then the trades. */
export function decodePast(x: unknown): PastTrades {
  const buf = rawBuffer(x);
  return { total: Number(new DataView(buf).getBigUint64(0, true)), trades: decodeTrades(buf, 8) };
}

/** The same layout, for the simulated feed (so the browser tests read what the app reads). */
function encodeTrades(tr: TradeArrays): Uint8Array {
  const n = tr.t.length;
  const out = new Uint8Array(8 + Math.ceil((25 * n) / 8) * 8);
  new DataView(out.buffer).setUint32(0, n, true);
  let o = 8;
  for (const col of [tr.t, tr.p, tr.q]) {
    new Float64Array(out.buffer, o, n).set(col);
    o += 8 * n;
  }
  new Int8Array(out.buffer, o, n).set(tr.s);
  return out;
}

function encodeSnapshot(snap: LiveSnapshot): ArrayBuffer {
  const js = new TextEncoder().encode(JSON.stringify({ ...snap, trades: { t: [], p: [], q: [], s: [] } }));
  const at = Math.ceil((4 + js.length) / 8) * 8;
  const tr = encodeTrades(snap.trades);
  const out = new Uint8Array(at + tr.length);
  new DataView(out.buffer).setUint32(0, js.length, true);
  out.set(js, 4);
  out.set(tr, at);
  return out.buffer;
}

function encodePast(p: PastTrades): ArrayBuffer {
  const tr = encodeTrades(p.trades);
  const out = new Uint8Array(8 + tr.length);
  new DataView(out.buffer).setBigUint64(0, BigInt(p.total), true);
  out.set(tr, 8);
  return out.buffer;
}

/** The desktop app's core. */
export function tauriTransport(): LiveTransport {
  return {
    async subscribe(venue, symbol, minutes, backfillHours) {
      const { invoke } = await import("@tauri-apps/api/core");
      return decodeSnapshot(await invoke<unknown>("live_subscribe", { venue, symbol, minutes, backfillHours }));
    },
    async snapshot(venue, symbol, minutes) {
      const { invoke } = await import("@tauri-apps/api/core");
      return decodeSnapshot(await invoke<unknown>("live_snapshot", { venue, symbol, minutes }));
    },
    async past(venue, symbol, have) {
      const { invoke } = await import("@tauri-apps/api/core");
      return decodePast(await invoke<unknown>("live_past", { venue, symbol, have }));
    },
    async products(venue) {
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke<ProductInfo[]>("live_products", { venue });
    },
    async candles(venue, symbol, granularity, end, count) {
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke<BarCols>("live_candles", { venue, symbol, granularity, end, count });
    },
    unsubscribe(venue, symbol) {
      void import("@tauri-apps/api/core").then(({ invoke }) => invoke("live_unsubscribe", { venue, symbol })).catch(() => {});
    },
    async listen(cb) {
      const { listen } = await import("@tauri-apps/api/event");
      return listen<LiveBatch[]>("live-data", (e) => cb(e.payload));
    },
  };
}

/** Instrument categories in the Connection menu. */
export type MarketCategory = "Equities" | "Futures" | "Crypto" | "Perps";
export const CATEGORIES: MarketCategory[] = ["Equities", "Futures", "Crypto", "Perps"];

export interface VenueInfo {
  id: string;
  name: string;
  /** Menu categories it appears under (a venue with futures and perps is in both; its symbols are sorted by contract). */
  categories: MarketCategory[];
  /** Real-time or delayed data. */
  timing: "realtime" | "delayed";
  /** Order book depth it streams: L1 best bid / ask, L2 price levels, L3 every order. */
  depth: "L1" | "L2" | "L3";
  /** What it covers, per menu category it appears under (kept short: one line in the menu). */
  markets: Partial<Record<MarketCategory, string>>;
  /** The longer description: the menu item's tooltip. */
  note: string;
  /** Its symbols: a starter list until the venue's product list loads (then cached for next time). */
  symbols: SymbolSpec[];
  /** False when the venue can't serve past trades: footprint history is only what was seen live (kept on disk). */
  pastTrades?: boolean;
  /** Session calendar of its symbols (default crypto: around the clock). */
  session?: SessionProfile;
  /** Needs the user's key for this provider (Settings → Data sources). */
  key?: "alpaca" | "massive" | "databento" | "rithmic" | "ironbeam";
}

export const VENUES: VenueInfo[] = [
  { id: "coinbase", name: "Coinbase", categories: ["Crypto"], timing: "realtime", depth: "L2", markets: { Crypto: "Crypto spot" }, note: "Spot pairs, full order book: free, no account", symbols: COINBASE_SYMBOLS },
  { id: "kraken", name: "Kraken", categories: ["Crypto"], timing: "realtime", depth: "L2", markets: { Crypto: "Crypto spot" }, note: "Spot pairs, 1000-level order book: free, no account", symbols: KRAKEN_SYMBOLS },
  { id: "binance", name: "Binance", categories: ["Crypto"], timing: "realtime", depth: "L2", markets: { Crypto: "Crypto spot" }, note: "Spot pairs (most crypto volume), 5000-level order book: free, no account", symbols: BINANCE_SYMBOLS },
  {
    id: "hyperliquid",
    name: "Hyperliquid",
    categories: ["Perps"],
    timing: "realtime",
    depth: "L2",
    markets: { Perps: "Crypto, stock and commodity perps" },
    note: "Perpetuals incl. stocks, gold and oil (HIP-3), 20-level book: free, no account",
    symbols: HYPERLIQUID_SYMBOLS,
    pastTrades: false,
  },
  {
    id: "coinbase-deriv",
    name: "Coinbase Derivatives",
    categories: ["Futures", "Perps"],
    timing: "realtime",
    depth: "L2",
    markets: { Futures: "Crypto, commodity and index futures", Perps: "US crypto perps" },
    note: "US futures (crypto, gold, oil, equity indexes) and US perps, full order book: free, no account",
    symbols: COINBASE_DERIV_SYMBOLS,
  },
  {
    id: "kraken-futures",
    name: "Kraken Futures",
    categories: ["Perps", "Futures"],
    timing: "realtime",
    depth: "L2",
    markets: { Perps: "Crypto and tokenized-stock perps", Futures: "Crypto futures" },
    note: "Crypto and tokenized-stock perps, a few dated futures, 1000-level book: free, no account (offshore, not open to US traders)",
    symbols: KRAKEN_FUTURES_SYMBOLS,
  },
  {
    id: "alpaca",
    name: "Alpaca",
    categories: ["Equities"],
    timing: "realtime",
    depth: "L1",
    markets: { Equities: "US stocks and ETFs" },
    note: "US stocks and ETFs with your Alpaca key: free plan streams IEX only, Algo Trader Plus every exchange",
    symbols: STOCK_SYMBOLS.map((s) => ({ ...s })),
    session: "stocks",
    key: "alpaca",
  },
  {
    id: "massive",
    name: "Massive",
    categories: ["Equities"],
    timing: "realtime",
    depth: "L1",
    markets: { Equities: "US stocks and ETFs" },
    note: "US stocks and ETFs with your Massive key (formerly Polygon.io): live on paid plans, history on the free plan",
    symbols: STOCK_SYMBOLS.map((s) => ({ ...s })),
    session: "stocks",
    key: "massive",
  },
  {
    id: "databento",
    name: "Databento",
    categories: ["Futures"],
    timing: "realtime",
    depth: "L3",
    markets: { Futures: "CME futures" },
    note: "CME futures (NQ, ES, CL, GC…) with the order book, on your Databento key and plan",
    symbols: CME_SYMBOLS.map((s) => ({ ...s, kind: "futures" as const })),
    session: "cme",
    key: "databento",
  },
  {
    id: "rithmic",
    name: "Rithmic",
    categories: ["Futures"],
    timing: "realtime",
    depth: "L2",
    markets: { Futures: "CME futures" },
    note: "CME futures (NQ, ES, CL, GC…) live through your broker's or prop firm's Rithmic login: trades and the order book by price level. One login at a time: R|Trader Pro or another app on the same user logs this one out",
    symbols: CME_SYMBOLS.map((s) => ({ ...s, kind: "futures" as const })),
    session: "cme",
    key: "rithmic",
  },
  {
    id: "ironbeam",
    name: "Ironbeam",
    categories: ["Futures"],
    timing: "realtime",
    depth: "L2",
    markets: { Futures: "CME futures" },
    note: "CME futures (NQ, ES, CL, GC…) live through your Ironbeam account and API key: trades with the aggressor's side and the order book by price level. History: about 5000 bars back, and past trades for footprints",
    symbols: CME_SYMBOLS.map((s) => ({ ...s, kind: "futures" as const })),
    session: "cme",
    key: "ironbeam",
  },
  {
    id: "massive-futures",
    name: "Massive Futures",
    categories: ["Futures"],
    timing: "realtime",
    depth: "L1",
    markets: { Futures: "CME futures" },
    note: "CME futures contracts with your Massive key: trades and best bid / ask, on a futures plan",
    symbols: [],
    session: "cme",
    key: "massive",
  },
];

/** Delayed or real-time, as the user's Massive plan says (Settings → Data sources). */
export function setVenueTiming(id: string, timing: "realtime" | "delayed"): void {
  const v = VENUES.find((x) => x.id === id);
  if (v) v.timing = timing;
}

/** Symbol specs for a venue's product list. */
function specsFor(v: VenueInfo, list: ProductInfo[]): SymbolSpec[] {
  return v.session === "stocks" ? stockSpecs(list) : v.session === "cme" ? futuresSpecs(list) : cryptoSpecs(v.name, list);
}

/** The menu category a symbol belongs to: spot pairs are Crypto, dated contracts Futures, perpetuals Perps. */
export function categoryOf(spec: SymbolSpec | undefined): MarketCategory {
  if (!spec) return "Futures";
  if (spec.kind === "stock") return "Equities";
  if (spec.contract === "perp") return "Perps";
  if (spec.contract === "future" || spec.kind !== "crypto") return "Futures";
  return "Crypto";
}

/** A venue's symbols in one menu category (most traded first). */
export function symbolsIn(venue: VenueInfo, cat: MarketCategory): SymbolSpec[] {
  return venue.symbols.filter((s) => categoryOf(s) === cat);
}

/** "Coinbase", or "Massive (Delayed)" on a delayed plan. */
export const venueLabel = (v: VenueInfo) => (v.timing === "delayed" ? `${v.name} (Delayed)` : v.name);

const productsKey = (venue: string) => `b3ar-charts:products:${venue}`;

/**
 * Registers the product lists saved last time (call at startup, before saved
 * charts are restored, so a chart on DOGE-USD finds its symbol).
 */
export function registerCachedProducts(): void {
  for (const v of VENUES) {
    try {
      const list = JSON.parse(localStorage.getItem(productsKey(v.id)) ?? "null") as ProductInfo[] | null;
      if (Array.isArray(list) && list.length) {
        v.symbols = specsFor(v, list);
        registerSymbols(v.symbols);
      }
    } catch {
      /* ignore */
    }
  }
}

/**
 * Loads a venue's full product list and registers it. With a list saved from
 * last time it returns at once and refreshes in the background; the first
 * time it waits for the venue (keeping the starter list if that fails).
 */
export async function loadVenueSymbols(venue: VenueInfo, transport: LiveTransport, onUpdate: () => void = () => {}): Promise<void> {
  const fetch = transport.products(venue.id).then((list) => {
    if (!list.length) return;
    venue.symbols = specsFor(venue, list);
    registerSymbols(venue.symbols);
    try {
      localStorage.setItem(productsKey(venue.id), JSON.stringify(list));
    } catch {
      /* ignore */
    }
    onUpdate();
  });
  // More than the starter list: a saved product list was registered. Stock lists (thousands of
  // tickers, slow on Massive's free plan) load in the background: the starter list works meanwhile.
  const cached = venue.symbols.length > 3 || venue.session === "stocks";
  if (cached) {
    fetch.catch((e) => console.warn(`${venue.name} product list:`, e));
    return;
  }
  try {
    await fetch;
  } catch (e) {
    console.warn(`${venue.name} product list (keeping the starter list):`, e);
  }
}

/** 1-minute candles loaded when a symbol opens (about 3.5 days); scrolling back loads more. */
export const HISTORY_MINUTES = 5000;

/** Hours of past trades to load for footprint history (data source menu). */
export const BACKFILL_CHOICES = [6, 24, 72];
const BACKFILL_KEY = "b3ar-charts:live-backfill-hours";

export function backfillHours(): number {
  try {
    const v = Number(localStorage.getItem(BACKFILL_KEY));
    if (BACKFILL_CHOICES.includes(v)) return v;
  } catch {
    /* ignore */
  }
  return 24;
}

export function setBackfillHours(h: number): void {
  try {
    localStorage.setItem(BACKFILL_KEY, String(h));
  } catch {
    /* ignore */
  }
}
/** Levels per side kept in each 1-second snapshot (book indicators). */
const BOOK_LEVELS = 20;
/** Levels per side the core sends (live::BOOK_LEVELS); the DOM shows them all. */
const CORE_BOOK_LEVELS = 400;

interface TfEntry {
  tf: Timeframe;
  series: BarSeries;
  subs: Set<(u: BarUpdate) => void>;
}

class LiveDepth implements DepthBook {
  readonly levels = BOOK_LEVELS;
  length = 0;
  time = new Float64Array(4096);
  base = new Int32Array(4096);
  bidOff = new Int16Array(4096 * BOOK_LEVELS);
  bidSz = new Float32Array(4096 * BOOK_LEVELS);
  askOff = new Int16Array(4096 * BOOK_LEVELS);
  askSz = new Float32Array(4096 * BOOK_LEVELS);
  /** Grows as snapshots arrive (pop-out windows copy new rows). */
  readonly growing = true;
  /** The book away from price, in bands (set up by the first deep snapshot). */
  deep?: DeepBook;
  /** The latest book, all the levels the core sends. */
  ladder: Ladder | null = null;
  ice = { length: 0, t0: new Float64Array(0), t1: new Float64Array(0), price: new Int32Array(0), filled: new Uint32Array(0), shown: new Uint32Array(0), side: new Int8Array(0) };

  constructor(readonly tickSize: number) {}

  /** The latest book from the core (the DOM shows it; snapshots keep its top levels). */
  setLatest(book: BookTop): void {
    const tick = this.tickSize;
    const conv = (v: [number, number][]): [number, number][] => v.map(([p, q]) => [Math.round(p / tick), q]);
    this.ladder = { time: book.t, valid: book.valid, bid: conv(book.bids), ask: conv(book.asks), version: (this.ladder?.version ?? 0) + 1 };
  }

  /** Adds the book as it stood at the end of second `t`. */
  push(t: number, book: BookTop): void {
    if (!book.valid || (!book.bids.length && !book.asks.length)) return;
    if (this.length && t <= this.time[this.length - 1]) return;
    if (this.length === this.time.length) this.grow();
    const i = this.length;
    const L = this.levels;
    const tick = this.tickSize;
    const base = Math.round((book.bids[0]?.[0] ?? book.asks[0][0]) / tick);
    this.time[i] = t;
    this.base[i] = base;
    for (let k = 0; k < L; k++) {
      const b = book.bids[k];
      const ob = b ? base - Math.round(b[0] / tick) : NaN;
      const okB = b && ob >= 0 && ob < 32767;
      this.bidOff[i * L + k] = okB ? ob : EMPTY_LEVEL;
      this.bidSz[i * L + k] = okB ? b[1] : 0;
      const a = book.asks[k];
      const oa = a ? Math.round(a[0] / tick) - base : NaN;
      const okA = a && oa > -32768 && oa < 32767;
      this.askOff[i * L + k] = okA ? oa : EMPTY_LEVEL;
      this.askSz[i * L + k] = okA ? a[1] : 0;
    }
    this.length++;
  }

  /** Adds a deep snapshot, re-banded onto this symbol's tick grid. */
  pushDeep(dt: DeepTop): void {
    const tick = this.tickSize;
    const rows = dt.sizes.length;
    if (!rows || !(dt.step > 0)) return;
    let d = this.deep;
    if (!d) {
      const step = Math.max(1, Math.round(dt.step / tick));
      d = this.deep = { half: 0, rows, interval: 5, step, length: 0, time: new Float64Array(256), base: new Int32Array(256), size: new Float32Array(256 * rows), growing: true };
    }
    if (d.rows !== rows) return;
    if (d.length && dt.t <= d.time[d.length - 1]) return;
    if (d.length === d.time.length) {
      const n = d.time.length * 2;
      const t = new Float64Array(n);
      t.set(d.time);
      const b = new Int32Array(n);
      b.set(d.base);
      const z = new Float32Array(n * rows);
      z.set(d.size);
      d.time = t;
      d.base = b;
      d.size = z;
    }
    const i = d.length;
    const step = d.step!;
    // Rows start on multiples of the step (in ticks), so they line up from one snapshot to the next.
    const base = Math.floor(Math.round(dt.lo / tick) / step) * step;
    d.time[i] = dt.t;
    d.base[i] = base;
    const o = i * rows;
    d.size.fill(0, o, o + rows);
    for (let j = 0; j < rows; j++) {
      const v = dt.sizes[j];
      if (!v) continue;
      const r = Math.floor((Math.round((dt.lo + j * dt.step) / tick) - base) / step);
      if (r >= 0 && r < rows) d.size[o + r] += v;
    }
    d.length++;
  }

  private grow(): void {
    const n = this.time.length * 2;
    const re = <T extends Float64Array | Int32Array | Int16Array | Float32Array>(a: T, len: number): T => {
      const b = new (a.constructor as { new (n: number): T })(len);
      b.set(a);
      return b;
    };
    this.time = re(this.time, n);
    this.base = re(this.base, n);
    this.bidOff = re(this.bidOff, n * this.levels);
    this.bidSz = re(this.bidSz, n * this.levels);
    this.askOff = re(this.askOff, n * this.levels);
    this.askSz = re(this.askSz, n * this.levels);
  }
}

/**
 * Older candles of `period` seconds, then `newer` (finer bars) aggregated to
 * that period, starting at the first whole period `newer` covers.
 */
export function joinHistory(older: BarCols | undefined, newer: BarSeries, period: number): BarSeries {
  const out = new BarSeries(1024 + (older?.t.length ?? 0) + Math.ceil(newer.length / 8));
  const agg = aggregate(newer, period);
  const hasOlder = !!older && older.t.length > 0;
  // With older candles, the first (partial) period of the finer bars is left to them.
  const boundary = !newer.length ? Infinity : hasOlder ? Math.ceil(newer.time[0] / period) * period : -Infinity;
  if (older) for (let i = 0; i < older.t.length; i++) if (older.t[i] < boundary && older.t[i] > out.lastTime) out.push(older.t[i], older.o[i], older.h[i], older.l[i], older.c[i], older.v[i], older.b[i]);
  for (let j = 0; j < agg.length; j++) if (agg.time[j] >= boundary && agg.time[j] > out.lastTime) out.push(agg.time[j], agg.open[j], agg.high[j], agg.low[j], agg.close[j], agg.volume[j], agg.buyVolume[j]);
  return out;
}

/** Candles asked for per load (Kraken serves at most 720 per size whatever is asked). */
export const CANDLES_PER_LOAD = 5000;
/**
 * Bars every chart opens with, whatever its interval: a 2m chart loads 10,000 one-minute
 * candles, a 30m chart 5,000 thirty-minute ones. Scrolling back loads more.
 */
export const TARGET_BARS = 5000;

type FetchCandles = (granularity: number, end: number | null, count: number) => Promise<BarCols>;

/** What a symbol's replacement keeps (history candles already loaded). */
interface Inherit {
  candles: Map<number, BarCols>;
  exhausted: Set<number>;
}

const EMPTY_COLS = (): BarCols => ({ t: [], o: [], h: [], l: [], c: [], v: [], b: [] });

class LiveSymbol {
  readonly tape: TradeTape;
  second = new BarSeries(1 << 14);
  /** 1-minute bars: older candles loaded by scrolling back, then the core's minutes (history + live). */
  minute = new BarSeries(1 << 13);
  /** History candles per size (seconds). 60: minutes older than the core's, loaded by scrolling back. */
  readonly candles: Map<number, BarCols>;
  /** Sizes with nothing older to load. */
  readonly exhausted: Set<number>;
  /** Bases built so far per size (> 60): candles joined to the minute bars, kept live. */
  private readonly bases = new Map<number, BarSeries>();
  private readonly loading = new Map<number, Promise<void>>();
  /** Candle sizes the venue serves. */
  sizes = [60, 3600, 86400];
  readonly tfs = new Map<string, TfEntry>();
  /**
   * Series replaced when past trades came in, still shown until their charts reload (at most
   * every 2 s while past trades load). They keep taking live trades meanwhile, so the live
   * candle doesn't freeze while its footprint (read from the tape) keeps growing.
   */
  private readonly retired = new Set<TfEntry>();
  readonly tradeSubs = new Set<() => void>();
  depth: LiveDepth;
  book: BookTop | null = null;
  liveFrom = 0;
  historyError: string | null = null;
  epoch = 0;
  backfill: BackfillInfo | null = null;
  ready: Promise<void>;
  /** Batches that arrived before the snapshot. */
  private early: LiveBatch[] | null = [];
  /** Past trades put in front so far (the core's count). */
  private prepended = 0;
  /** Past trades the core has put in front (from batches): more than `prepended` means pull. */
  private wantPast = 0;
  private pulling = false;
  /** Live trades here (past ones not counted): batches number live trades the same way. */
  private live = 0;

  constructor(
    readonly spec: SymbolSpec,
    load: Promise<LiveSnapshot>,
    private readonly fetch: FetchCandles,
    private readonly onState: (s: ConnState, why: string) => void,
    /** A batch from a newer epoch arrived: the symbol must be fetched again. */
    private readonly onStale: () => void = () => {},
    /** Past-trade loading progress changed. */
    private readonly onInfo: () => void = () => {},
    inherit?: Inherit,
    /** Past trades were put in front: charts showing the symbol should redraw from it. */
    private readonly onGrow: () => void = () => {},
    /** Past trades the core has and this lacks, holding `have` (undefined: an older core). */
    private readonly pullPast?: (have: number) => Promise<PastTrades> | undefined,
  ) {
    this.tape = new TradeTape(spec.tickSize, 1 << 16);
    this.depth = new LiveDepth(spec.tickSize);
    this.candles = inherit?.candles ?? new Map();
    this.exhausted = inherit?.exhausted ?? new Set();
    this.ready = load.then((snap) => this.start(snap));
  }

  private start(snap: LiveSnapshot): void {
    if (snap.candle_sizes?.length) this.sizes = [...snap.candle_sizes].sort((a, z) => a - z);
    const b = snap.bars;
    // Older minutes loaded earlier (scrolling back), then the core's.
    const old = this.candles.get(60);
    const first = b.t.length ? b.t[0] : Infinity;
    if (old) for (let i = 0; i < old.t.length && old.t[i] < first; i++) this.minute.push(old.t[i], old.o[i], old.h[i], old.l[i], old.c[i], old.v[i], old.b[i]);
    for (let i = 0; i < b.t.length; i++) if (b.t[i] > this.minute.lastTime) this.minute.push(b.t[i], b.o[i], b.h[i], b.l[i], b.c[i], b.v[i], b.b[i]);
    // (Fewer minute candles than asked isn't the end: thin markets skip minutes without trades,
    // and closed ones skip weekends. Scrolling back finds out; an empty answer ends it.)
    this.liveFrom = snap.live_from;
    this.epoch = snap.epoch ?? 0;
    this.backfill = snap.backfill ?? null;
    this.historyError = snap.history_error;
    this.prepended = this.wantPast = snap.prepended ?? 0;
    const tr = snap.trades;
    for (let i = 0; i < tr.t.length; i++) this.trade(tr.t[i], tr.p[i], tr.q[i], tr.s[i], false);
    this.live = Math.max(0, tr.t.length - this.prepended);
    // Buy / sell volume is known where trades cover (history candles outside split 50/50).
    this.setCovered(snap.covered);
    this.second.deltaFrom = this.minute.deltaFrom = this.liveFrom;
    this.second.deltaSpans = this.minute.deltaSpans = this.spans;
    this.book = snap.book;
    this.depth.setLatest(snap.book);
    this.onState(snap.state, snap.why);
    const early = this.early ?? [];
    this.early = null;
    for (const e of early) this.apply(e);
    this.pull();
  }

  /**
   * Fetches the past trades the core has and this lacks (one request at a time; again if more
   * came meanwhile). They arrive as raw binary on request, never inside the live events.
   */
  private pull(): void {
    if (this.pulling || this.early || !this.pullPast || this.wantPast <= this.prepended) return;
    const req = this.pullPast(this.prepended);
    if (!req) return;
    this.pulling = true;
    req.then(
      (r) => {
        this.pulling = false;
        this.wantPast = Math.max(this.wantPast, r.total);
        const past = this.newPast(r.trades, r.total);
        if (past && this.prependPast(past)) this.onGrow();
        this.pull();
      },
      () => {
        this.pulling = false;
        setTimeout(() => this.pull(), 1000);
      },
    );
  }

  /**
   * Candle size a chart interval is built from: the largest the venue serves that divides it
   * (30m from 30-minute candles, 4H from 4-hour or hourly, 1D from daily). 0 = seconds (live only).
   */
  baseSize(tf: Timeframe): number {
    const sec = tf.seconds;
    if (sec % 60 !== 0) return 0;
    let best = 60;
    for (const g of this.sizes) if (g <= sec && sec % g === 0) best = Math.max(best, g);
    return best;
  }

  private base(g: number): BarSeries {
    if (g === 0) return this.second;
    if (g === 60) return this.minute;
    let b = this.bases.get(g);
    if (!b) {
      b = joinHistory(this.candles.get(g), this.minute, g);
      b.deltaFrom = this.liveFrom;
      b.deltaSpans = this.spans;
      this.bases.set(g, b);
    }
    return b;
  }

  /** Loads a size's history the first time a chart needs it (`count` candles). */
  ensure(g: number, count = CANDLES_PER_LOAD): Promise<void> {
    if (g <= 60 || this.candles.has(g)) return Promise.resolve();
    let p = this.loading.get(g);
    if (!p) {
      p = this.fetch(g, null, count).then(
        (cols) => {
          this.candles.set(g, cols);
          // None at all: the venue has nothing for this size. Fewer than asked isn't the end (thin
          // or closed markets skip candles without trades): loading older ones finds out.
          if (!cols.t.length) this.exhausted.add(g);
        },
        (e) => {
          this.historyError = `${g / 60}m candles: ${e instanceof Error ? e.message : String(e)}`;
          this.candles.set(g, EMPTY_COLS());
        },
      );
      p.finally(() => this.loading.delete(g));
      this.loading.set(g, p);
    }
    return p;
  }

  /**
   * Loads a chart's size deep enough for TARGET_BARS bars. True when that replaced
   * series other charts on this symbol already show (they must reload).
   */
  async ensureBars(tf: Timeframe): Promise<boolean> {
    const g = this.baseSize(tf);
    if (g === 0) return false;
    const need = Math.ceil((TARGET_BARS * tf.seconds) / g);
    await this.ensure(g, Math.max(CANDLES_PER_LOAD, need));
    let reload = false;
    // Deep enough in time, not in candles: thin or closed markets skip candles without trades,
    // so a count would page back far beyond what the chart shows. Within 1% is enough.
    const want = TARGET_BARS * tf.seconds;
    const end = Date.now() / 1000;
    const span = () => {
      const b = this.base(g);
      return b.length ? end - b.time[0] : 0;
    };
    while (span() < want * 0.99 && !this.exhausted.has(g)) {
      const before = this.base(g).length;
      const r = await this.loadOlder(g, Math.min(20_000, Math.max(1000, Math.ceil((want - span()) / g) + 1)));
      reload ||= r.hadCharts;
      if (!r.got || this.base(g).length <= before) break;
    }
    return reload;
  }

  /**
   * Loads older candles of a size (scrolling back, or deepening for a chart). `got`: some
   * came, and the bases and chart series were rebuilt; `hadCharts`: charts were showing
   * series of this symbol, so they must reload.
   */
  async loadOlder(g: number, count = CANDLES_PER_LOAD): Promise<{ got: boolean; hadCharts: boolean }> {
    const none = { got: false, hadCharts: false };
    if (g === 0 || this.exhausted.has(g)) return none;
    const busy = this.loading.get(-g);
    if (busy) {
      await busy;
      return none;
    }
    const series = this.base(g);
    if (!series.length) return none;
    const p = this.fetch(g, series.time[0], count);
    this.loading.set(-g, p.then(() => {}));
    let cols: BarCols;
    try {
      cols = await p;
    } catch {
      return none;
    } finally {
      this.loading.delete(-g);
    }
    const first = series.time[0];
    const keep = cols.t.findIndex((t) => t >= first);
    const n = keep < 0 ? cols.t.length : keep;
    // Nothing older: the start of what the venue has (Kraken's 720 cap, the listing). The core
    // pages past closed or quiet stretches, so an empty answer means the start, not a weekend.
    if (!n) {
      this.exhausted.add(g);
      return none;
    }
    const older: BarCols = { t: cols.t.slice(0, n), o: cols.o.slice(0, n), h: cols.h.slice(0, n), l: cols.l.slice(0, n), c: cols.c.slice(0, n), v: cols.v.slice(0, n), b: cols.b.slice(0, n) };
    const had = this.candles.get(g) ?? EMPTY_COLS();
    const merged: BarCols = { t: [...older.t, ...had.t], o: [...older.o, ...had.o], h: [...older.h, ...had.h], l: [...older.l, ...had.l], c: [...older.c, ...had.c], v: [...older.v, ...had.v], b: [...older.b, ...had.b] };
    this.candles.set(g, merged);
    if (g === 60) {
      // New minute series: the older minutes in front of the current ones.
      const m = new BarSeries(this.minute.length + n + 1024);
      for (let i = 0; i < n; i++) m.push(older.t[i], older.o[i], older.h[i], older.l[i], older.c[i], older.v[i], older.b[i]);
      for (let i = 0; i < this.minute.length; i++) m.push(this.minute.time[i], this.minute.open[i], this.minute.high[i], this.minute.low[i], this.minute.close[i], this.minute.volume[i], this.minute.buyVolume[i]);
      m.deltaFrom = this.liveFrom;
      m.deltaSpans = this.spans;
      this.minute = m;
      this.bases.clear(); // every base joins the minutes
    } else this.bases.delete(g);
    const hadCharts = this.tfs.size > 0;
    this.tfs.clear();
    return { got: true, hadCharts };
  }

  /** Adds one trade to the tape and every bar series. Trades never reopen an older bar. */
  private trade(t: number, price: number, size: number, side: number, toMinute = true): void {
    this.tape.push(t, price, size, side);
    const put = (s: BarSeries, bt: number) => s.applyTrade(Math.max(bt, s.lastTime), price, size, side);
    put(this.second, Math.floor(t));
    // Trades in the snapshot are already in its minute bars (built by the core); bases are built from those.
    if (toMinute) {
      put(this.minute, Math.floor(t / 60) * 60);
      for (const [g, b] of this.bases) put(b, bucketStart(t, g));
    }
    for (const e of this.tfs.values()) put(e.series, bucketStart(t, e.tf.seconds));
    for (const e of this.retired) put(e.series, bucketStart(t, e.tf.seconds));
  }

  apply(b: LiveBatch): void {
    if (this.early) {
      this.early.push(b);
      return;
    }
    if ((b.epoch ?? 0) !== this.epoch) {
      if ((b.epoch ?? 0) > this.epoch) this.onStale();
      return;
    }
    if (b.backfill) {
      this.backfill = b.backfill;
      this.onInfo();
    }
    if (b.state) this.onState(b.state, b.why ?? "");
    if (b.book) {
      this.book = b.book;
      this.depth.setLatest(b.book);
    }
    if (b.deep) this.depth.pushDeep(b.deep);
    if (b.covered) this.setCovered(b.covered);
    // More past trades in the core: fetch them (as binary, not in this event).
    if (b.past_total != null && b.past_total > this.wantPast) {
      this.wantPast = b.past_total;
      this.pull();
    }
    const n = b.t.length;
    if (!n) return;
    const before = new Map<TfEntry, number>();
    for (const e of this.retired) if (!e.subs.size) this.retired.delete(e);
    for (const e of this.tfs.values()) before.set(e, e.series.length);
    for (const e of this.retired) before.set(e, e.series.length);
    let added = 0;
    for (let j = 0; j < n; j++) {
      // Numbered among live trades: past trades still being pulled don't shift them.
      if (b.live_start != null) {
        if (b.live_start + j < this.live) continue; // already have it
        if (b.live_start + j > this.live) break; // a batch went missing (can't happen in one process)
      } else {
        if (b.start + j < this.tape.length) continue;
        if (b.start + j > this.tape.length) break;
      }
      this.trade(b.t[j], b.p[j], b.q[j], b.s[j]);
      this.live++;
      added++;
    }
    if (!added) return;
    for (const cb of this.tradeSubs) cb();
    for (const [e, len] of before) for (const cb of e.subs) cb({ appended: e.series.length > len });
  }

  /**
   * The part of a batch's past trades not here yet. A batch held while the snapshot loaded
   * carries past trades the snapshot already has (applied twice, the tape went out of order:
   * bars spanning two prices far apart, footprint rows changing). The core counts what it put in
   * front; the snapshot holds `prepended` of them, so only the oldest `total - prepended` are new.
   */
  private newPast(p: TradeArrays, total: number | null | undefined): TradeArrays | null {
    const n = p.t.length;
    const all = total ?? this.prepended + n;
    const keep = Math.min(n, all - this.prepended);
    this.prepended = Math.max(this.prepended, all);
    if (keep <= 0) return null;
    return keep === n ? p : { t: p.t.slice(0, keep), p: p.p.slice(0, keep), q: p.q.slice(0, keep), s: p.s.slice(0, keep) };
  }

  /** Where trades are complete: [from, to, ...] (unix s), the last `to` Infinity (live). Shared by every series. */
  readonly spans: number[] = [];

  private setCovered(c: [number, number][] | undefined | null): void {
    this.spans.length = 0;
    if (c?.length) for (const [a, z] of c) this.spans.push(a, z);
    else this.spans.push(this.liveFrom, Infinity);
    this.spans[this.spans.length - 1] = Infinity;
  }

  /**
   * Puts past trades (oldest first, older than every trade here) in front: the tape, then
   * the second and minute bars from the first of them on, rebuilt from trades (their
   * buy / sell volume becomes real). Charts rebuild their series on the next load.
   */
  prependPast(p: TradeArrays): boolean {
    let n = p.t.length;
    // Only trades no later than the first here: anything else would put the tape out of order.
    const first = this.tape.length ? this.tape.time[0] : Infinity;
    while (n > 0 && p.t[n - 1] > first) n--;
    if (!n) return false;
    if (n < p.t.length) p = { t: p.t.slice(0, n), p: p.p.slice(0, n), q: p.q.slice(0, n), s: p.s.slice(0, n) };
    this.tape.prepend(p.t, p.p, p.q, p.s);
    const tape = this.tape;
    this.liveFrom = tape.time[0];
    // Seconds: all from trades.
    const sec = new BarSeries(Math.max(1 << 14, this.second.length + 4096));
    // Minutes from trades, then merged with the minutes here: trades where they cover the whole
    // minute, the existing bar (history candle) where they don't reach, both at a span's edge.
    const tm = new BarSeries(1024);
    const tick = tape.tickSize;
    for (let i = 0; i < tape.length; i++) {
      const t = tape.time[i];
      const px = tape.priceTicks[i] * tick;
      sec.applyTrade(Math.max(Math.floor(t), sec.lastTime), px, tape.size[i], tape.side[i]);
      tm.applyTrade(Math.max(Math.floor(t / 60) * 60, tm.lastTime), px, tape.size[i], tape.side[i]);
    }
    const sp = this.spans;
    const at = (t: number) => {
      for (let k = 0; k + 1 < sp.length; k += 2) if (sp[k] <= t && t <= sp[k + 1]) return true;
      return false;
    };
    const old = this.minute;
    const min = new BarSeries(old.length + tm.length + 1024);
    let i = 0;
    let j = 0;
    while (i < old.length || j < tm.length) {
      const ot = i < old.length ? old.time[i] : Infinity;
      const tt = j < tm.length ? tm.time[j] : Infinity;
      if (ot === tt) {
        const s0 = at(tt);
        const s1 = at(tt + 59.999);
        if (s0 && s1) min.push(tt, tm.open[j], tm.high[j], tm.low[j], tm.close[j], tm.volume[j], tm.buyVolume[j]);
        else
          min.push(
            tt,
            s0 ? tm.open[j] : old.open[i],
            Math.max(old.high[i], tm.high[j]),
            Math.min(old.low[i], tm.low[j]),
            s1 ? tm.close[j] : old.close[i],
            Math.max(old.volume[i], tm.volume[j]),
            tm.buyVolume[j],
          );
        i++;
        j++;
      } else if (ot < tt) {
        min.push(ot, old.open[i], old.high[i], old.low[i], old.close[i], old.volume[i], old.buyVolume[i]);
        i++;
      } else {
        min.push(tt, tm.open[j], tm.high[j], tm.low[j], tm.close[j], tm.volume[j], tm.buyVolume[j]);
        j++;
      }
    }
    sec.deltaFrom = min.deltaFrom = this.liveFrom;
    sec.deltaSpans = min.deltaSpans = this.spans;
    this.second = sec;
    this.minute = min;
    this.bases.clear();
    for (const e of this.tfs.values()) if (e.subs.size) this.retired.add(e);
    this.tfs.clear();
    return true;
  }

  /** Once a second: the book as it stood at the end of the second that just ended. */
  sampleBook(endedSecond: number): void {
    if (this.book) this.depth.push(endedSecond, this.book);
  }

  /** A chart interval's bars (its candle size must be loaded: `ensure(baseSize(tf))`). */
  bars(tf: Timeframe): TfEntry {
    let e = this.tfs.get(tf.id);
    if (!e) {
      e = { tf, series: aggregate(this.base(this.baseSize(tf)), tf.seconds), subs: new Set() };
      e.series.deltaFrom = this.liveFrom;
      e.series.deltaSpans = this.spans;
      this.tfs.set(tf.id, e);
    }
    return e;
  }

  inherit(): Inherit {
    return { candles: this.candles, exhausted: this.exhausted };
  }
}

const STATE_MAP: Record<ConnState, FeedState> = { connecting: "loading", live: "live", reconnecting: "error", idle: "closed" };

export class LiveFeed implements DataFeed {
  readonly name: string;
  readonly isSample = false;
  readonly isLive = true;
  get session(): SessionProfile {
    return this.venue.session ?? "crypto";
  }
  get connection(): "realtime" | "delayed" {
    return this.venue.timing;
  }
  /** The venue's symbols (follows its product list as it refreshes). */
  get symbols(): string[] {
    if (this.symbolList.length !== this.venue.symbols.length) {
      this.symbolList = this.venue.symbols.map((s) => s.symbol);
      // The category it was opened from leads (charts without one of its symbols land there).
      const k = this.lead ? this.symbolList.indexOf(this.lead) : -1;
      if (k > 0) this.symbolList.unshift(...this.symbolList.splice(k, 1));
    }
    return this.symbolList;
  }
  private symbolList: string[] = [];
  private readonly syms = new Map<string, LiveSymbol>();
  private conn: ConnState = "connecting";
  private why = "";
  private unlisten: (() => void) | null = null;
  private disposed = false;
  private readonly statusSubs = new Set<() => void>();
  private readonly resetSubs = new Set<(symbol: string) => void>();
  private readonly refreshing = new Set<string>();
  private readonly timer: ReturnType<typeof setInterval>;
  private lastSecond = Math.floor(Date.now() / 1000);

  constructor(
    readonly venue: VenueInfo,
    private readonly transport: LiveTransport = tauriTransport(),
    /** Symbol listed first: the category the venue was picked from. */
    private readonly lead?: string,
  ) {
    this.name = venue.name;
    void transport.listen((batches) => this.onBatches(batches)).then((un) => {
      if (this.disposed) un();
      else this.unlisten = un;
    });
    this.timer = setInterval(() => this.everySecond(), 200);
  }

  /** A symbol's data was replaced (past trades added in front): charts showing it must reload. */
  onReset(cb: (symbol: string) => void): () => void {
    this.resetSubs.add(cb);
    return () => this.resetSubs.delete(cb);
  }

  /** When each symbol's charts last redrew for past trades, and whether one is waiting. */
  private readonly growTimers = new Map<string, { last: number; timer: ReturnType<typeof setTimeout> | null }>();

  /**
   * Past trades went in front of a symbol's data: its charts redraw from what's here (no reload
   * from the core). At once the first time, then at most every 2 s while history keeps arriving.
   */
  private grown(symbol: string): void {
    let g = this.growTimers.get(symbol);
    if (!g) this.growTimers.set(symbol, (g = { last: 0, timer: null }));
    if (g.timer) return;
    const fire = () => {
      g!.timer = null;
      g!.last = Date.now();
      if (this.disposed) return;
      for (const cb of this.resetSubs) cb(symbol);
      for (const cb of this.statusSubs) cb();
    };
    const wait = g.last + 2000 - Date.now();
    if (wait <= 0) fire();
    else g.timer = setTimeout(fire, wait);
  }

  /** Loads every open symbol again (its key changed: history that failed can load now). */
  reloadAll(): void {
    for (const sym of this.syms.keys()) this.refresh(sym);
  }

  /** Fetches a symbol again after the core added past trades (once per change). */
  private refresh(symbol: string): void {
    const old = this.syms.get(symbol);
    if (!old || this.refreshing.has(symbol)) return;
    this.refreshing.add(symbol);
    const next = new LiveSymbol(old.spec, this.transport.snapshot(this.venue.id, symbol, HISTORY_MINUTES), this.fetcher(symbol), (st, why) => this.setState(st, why), () => this.refresh(symbol), () => this.info(), old.inherit(), () => this.grown(symbol), this.puller(symbol));
    next.ready.then(
      () => {
        this.refreshing.delete(symbol);
        if (this.disposed || this.syms.get(symbol) !== old) return;
        // Keep the book samples gathered so far.
        next.depth = old.depth;
        this.syms.set(symbol, next);
        for (const cb of this.resetSubs) cb(symbol);
        for (const cb of this.statusSubs) cb();
      },
      () => this.refreshing.delete(symbol),
    );
  }

  /** Connection state changed (for the status dot). */
  onStatus(cb: () => void): () => void {
    this.statusSubs.add(cb);
    return () => this.statusSubs.delete(cb);
  }

  private info(): void {
    for (const cb of this.statusSubs) cb();
  }

  private setState(s: ConnState, why: string): void {
    if (s === this.conn && why === this.why) return;
    this.conn = s;
    this.why = why;
    for (const cb of this.statusSubs) cb();
  }

  private onBatches(batches: LiveBatch[]): void {
    for (const b of batches) {
      if (b.venue !== this.venue.id) continue;
      this.syms.get(b.symbol)?.apply(b);
    }
  }

  private everySecond(): void {
    const s = Math.floor(Date.now() / 1000);
    if (s === this.lastSecond) return;
    for (let t = Math.max(this.lastSecond, s - 5); t < s; t++) for (const sym of this.syms.values()) sym.sampleBook(t);
    this.lastSecond = s;
  }

  private symbol(symbol: string): LiveSymbol {
    let s = this.syms.get(symbol);
    if (!s) {
      const spec = findSymbol(symbol);
      if (!spec || !this.symbols.includes(symbol)) throw new Error(`${this.name} doesn't have ${symbol}`);
      s = new LiveSymbol(spec, this.transport.subscribe(this.venue.id, symbol, HISTORY_MINUTES, backfillHours()), this.fetcher(symbol), (st, why) => this.setState(st, why), () => this.refresh(symbol), () => this.info(), undefined, () => this.grown(symbol), this.puller(symbol));
      this.syms.set(symbol, s);
      s.ready.catch((e) => {
        this.syms.delete(symbol);
        this.setState("reconnecting", e instanceof Error ? e.message : String(e));
      });
    }
    return s;
  }

  private fetcher(symbol: string): FetchCandles {
    return (g, end, count) => this.transport.candles(this.venue.id, symbol, g, end, count);
  }

  /** Pulls past trades for one symbol (none once this feed is closed or the symbol replaced). */
  private puller(symbol: string): (have: number) => Promise<PastTrades> | undefined {
    const venue = this.venue.id;
    return (have) => (this.disposed ? undefined : this.transport.past?.(venue, symbol, have));
  }

  async getBars(symbol: string, tf: Timeframe): Promise<BarSeries> {
    const s = this.symbol(symbol);
    await s.ready;
    // Deep enough for TARGET_BARS bars; when that rebuilt series other charts show, they reload.
    if ((await s.ensureBars(tf)) && this.syms.get(symbol) === s) for (const cb of this.resetSubs) cb(symbol);
    return s.bars(tf).series;
  }

  /**
   * Scrolled to the start of a chart: loads older candles of its size. When some come,
   * charts on the symbol reload (the view stays where it was, counted from the right).
   */
  async loadOlder(symbol: string, tf: Timeframe): Promise<boolean> {
    const s = this.syms.get(symbol);
    if (!s || tf.nonTime) return false;
    const r = await s.loadOlder(s.baseSize(tf));
    if (r.got && this.syms.get(symbol) === s) for (const cb of this.resetSubs) cb(symbol);
    return r.got;
  }

  subscribe(symbol: string, tf: Timeframe, onUpdate: (u: BarUpdate) => void): () => void {
    const e = this.syms.get(symbol)?.tfs.get(tf.id);
    if (!e) return () => {};
    e.subs.add(onUpdate);
    return () => e.subs.delete(onUpdate);
  }

  async getTrades(symbol: string): Promise<SymbolTrades> {
    const s = this.symbol(symbol);
    await s.ready;
    return { tape: s.tape, sizeScale: 1 };
  }

  subscribeTrades(symbol: string, onTrades: () => void): () => void {
    const s = this.syms.get(symbol);
    if (!s) return () => {};
    s.tradeSubs.add(onTrades);
    return () => s.tradeSubs.delete(onTrades);
  }

  async getDepth(symbol: string): Promise<DepthBook | null> {
    const s = this.symbol(symbol);
    await s.ready;
    return s.depth;
  }

  state(_symbol: string): FeedState {
    return STATE_MAP[this.conn];
  }

  stateDetail(symbol: string): string {
    const s = this.syms.get(symbol);
    const parts = [this.why];
    if (s?.historyError) parts.push(`history: ${s.historyError}`);
    const bf = s?.backfill;
    const when = (t: number) => new Date(t * 1000).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
    if (bf?.state === "waiting") parts.push("past trades: waiting for the first live trade");
    else if (bf?.state === "loading") parts.push(`loading past trades: ${Math.round(bf.progress * 100)}%${bf.from ? `, back to ${when(bf.from)}` : ""}`);
    else if (bf?.state === "error") parts.push(`past trades stopped: ${bf.error ?? "error"}`);
    if (s?.liveFrom) parts.push(`footprint and delta from ${when(s.liveFrom)}`);
    return parts.filter(Boolean).join(" · ");
  }

  /** How far past trades have loaded, 0..1 (-1: waiting to start), or null when not loading. */
  backfillFraction(symbol: string): number | null {
    const bf = this.syms.get(symbol)?.backfill;
    return bf?.state === "loading" ? Math.max(0, Math.min(1, bf.progress)) : bf?.state === "waiting" ? -1 : null;
  }

  /** Short progress text for the badge while past trades load ("Loading trades 45%"), else "". */
  progress(symbol: string): string {
    const bf = this.syms.get(symbol)?.backfill;
    return bf?.state === "loading" ? `${Math.round(bf.progress * 100)}%` : bf?.state === "waiting" ? "…" : "";
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.timer);
    for (const g of this.growTimers.values()) if (g.timer) clearTimeout(g.timer);
    this.unlisten?.();
    for (const sym of this.syms.keys()) this.transport.unsubscribe(this.venue.id, sym);
    this.syms.clear();
    this.statusSubs.clear();
  }
}

/** Products the fake core lists: symbol, base name, price, tick (most traded first). */
/** Fake Coinbase Derivatives contracts (most traded first). */
const FAKE_CDE: Omit<ProductInfo, "quote" | "volume_24h">[] = [
  { symbol: "BIP-20DEC30-CDE", base: "BTC", price: 91300, tick: 5, contract: "perp", name: "nano Bitcoin Perp", contract_size: 0.01, asset: "crypto" },
  { symbol: "BIT-26DEC26-CDE", base: "BTC", price: 91250, tick: 5, contract: "future", name: "nano Bitcoin Futures · Dec 2026", contract_size: 0.01, expiry: 1798300800, asset: "crypto" },
  { symbol: "ETP-20DEC30-CDE", base: "ETH", price: 3010, tick: 0.5, contract: "perp", name: "nano Ether Perp", contract_size: 0.1, asset: "crypto" },
  { symbol: "GOL-27JAN27-CDE", base: "GOL", price: 4120, tick: 0.5, contract: "future", name: "Gold Futures · Jan 2027", contract_size: 1, expiry: 1801071000, asset: "metals" },
  { symbol: "NOL-17DEC26-CDE", base: "OIL", price: 61.5, tick: 0.01, contract: "future", name: "nano Crude Oil Futures · Dec 2026", contract_size: 10, expiry: 1797523200, asset: "energy" },
  { symbol: "ET-26DEC26-CDE", base: "ETH", price: 3005, tick: 0.5, contract: "future", name: "nano Ether Futures · Dec 2026", contract_size: 0.1, expiry: 1798300800, asset: "crypto" },
  { symbol: "MC-19MAR27-CDE", base: "MAG7C", price: 3120, tick: 1, contract: "future", name: "Mag7 + Crypto Equity Index Futures · Mar 2027", contract_size: 1, expiry: 1805529600, asset: "indices" },
];

/** Fake Kraken Futures contracts (most traded first). */
const FAKE_KF: Omit<ProductInfo, "quote" | "volume_24h">[] = [
  { symbol: "PF_XBTUSD", base: "BTC", price: 91200, tick: 1, contract: "perp", name: "BTC perpetual · USD", contract_size: 1 },
  { symbol: "PF_ETHUSD", base: "ETH", price: 3010, tick: 0.1, contract: "perp", name: "ETH perpetual · USD", contract_size: 1 },
  { symbol: "PF_SOLUSD", base: "SOL", price: 142.3, tick: 0.01, contract: "perp", name: "SOL perpetual · USD", contract_size: 1 },
  { symbol: "PF_AAPLXUSD", base: "AAPLx", price: 238.5, tick: 0.01, contract: "perp", name: "AAPLx perpetual · USD", contract_size: 1 },
  { symbol: "FF_XBTUSD_261225", base: "BTC", price: 91500, tick: 0.5, contract: "future", name: "BTC Futures · Dec 2026", contract_size: 1, expiry: 1798214400 },
  { symbol: "FF_ETHUSD_261225", base: "ETH", price: 3020, tick: 0.1, contract: "future", name: "ETH Futures · Dec 2026", contract_size: 1, expiry: 1798214400 },
];

/** Builder-deployed (HIP-3) markets for the fake Hyperliquid. */
const FAKE_HIP3: [string, string, number, number][] = [
  ["xyz:GOLD-PERP", "Gold", 4120, 0.1],
  ["xyz:TSLA-PERP", "Tesla", 412, 0.01],
  ["xyz:CL-PERP", "Crude oil", 61.5, 0.001],
];

/** CME futures in the simulated core: [symbol, name, price, tick]. */
const FAKE_CME: [string, string, number, number][] = [
  ["NQ", "E-mini Nasdaq-100 · front month", 21500, 0.25],
  ["MNQ", "Micro E-mini Nasdaq-100 · front month", 21500, 0.25],
  ["ES", "E-mini S&P 500 · front month", 6100, 0.25],
];

/** Stocks in the simulated core: [symbol, name, price, tick]. */
const FAKE_STOCKS: [string, string, number, number][] = [
  ["SPY", "SPDR S&P 500 ETF Trust", 600, 0.01],
  ["QQQ", "Invesco QQQ Trust", 520, 0.01],
  ["NVDA", "NVIDIA Corporation", 180, 0.01],
  ["TSLA", "Tesla, Inc.", 350, 0.01],
  ["AAPL", "Apple Inc.", 230, 0.01],
  ["MSFT", "Microsoft Corporation", 480, 0.01],
  ["AMZN", "Amazon.com, Inc.", 220, 0.01],
  ["META", "Meta Platforms, Inc.", 600, 0.01],
];

const FAKE_PRODUCTS: [string, string, number, number][] = [
  ["BTC-USD", "Bitcoin", 91000, 0.01],
  ["ETH-USD", "Ethereum", 3000, 0.01],
  ["SOL-USD", "Solana", 140, 0.01],
  ["XRP-USD", "XRP", 2.1, 0.0001],
  ["DOGE-USD", "Dogecoin", 0.16, 0.00001],
  ["USDT-USD", "Tether", 1, 0.00001],
  ["ADA-USD", "Cardano", 0.45, 0.0001],
  ["LINK-USD", "Chainlink", 13.2, 0.001],
  ["SUI-USD", "Sui", 1.7, 0.0001],
  ["AVAX-USD", "Avalanche", 14.5, 0.01],
  ["LTC-USD", "Litecoin", 85, 0.01],
  ["SHIB-USD", "Shiba Inu", 0.0000123, 0.00000001],
  ["BTC-EUR", "Bitcoin", 86000, 0.01],
  ["ETH-BTC", "Ethereum", 0.033, 0.00001],
  ["BCH-USD", "Bitcoin Cash", 520, 0.01],
  ["DOT-USD", "Polkadot", 2.9, 0.001],
  ["UNI-USD", "Uniswap", 6.8, 0.001],
  ["AAVE-USD", "Aave", 180, 0.01],
  ["PEPE-USD", "Pepe", 0.0000052, 0.00000001],
  ["HBAR-USD", "Hedera", 0.14, 0.00001],
];

/** A fake core for the browser preview and tests: random-walk trades, a book, history and past trades. */
export function fakeTransport(opts: { seed?: number; start?: number; tradesPerSec?: number; backfillDelayMs?: number; backfillChunks?: number; backfillChunkMs?: number; snapshotDelayMs?: number; pullDelayMs?: number; sparse?: boolean; backfillPerSec?: number; backfillMoveTicks?: number; island?: { hoursAgo: number; minutes: number } } = {}): LiveTransport & { emitNow(): void; setState(s: ConnState, why?: string): void } {
  let seed = opts.seed ?? 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const listeners = new Set<(b: LiveBatch[]) => void>();
  interface FakeSym {
    price: number;
    tick: number;
    history: { minutes: BarCols };
    base: number;
    trades: { t: number[]; p: number[]; q: number[]; s: number[] };
    sent: number;
    epoch: number;
    backfill: BackfillInfo;
    backfillDirty: boolean;
    pendingState?: { s: ConnState; why: string };
    deepAt?: number;
    /** Past trades put in front since the last batch (oldest first). */
    /** Past trades were put in front since the last batch. */
    pastDirty: boolean;
    /** Past trades put in front so far (live::Sym::prepended). */
    prepended: number;
    coveredOverride?: [number, number][];
  }
  const subs = new Map<string, FakeSym>();
  let venueId = "coinbase";
  /** Fake product names in the venue's style: BTC-USD (Coinbase), BTC/USD (Kraken) or BTC-PERP (Hyperliquid). */
  const name = (sym: string) =>
    venueId === "kraken"
      ? sym.replace("-", "/")
      : venueId === "hyperliquid"
        ? sym.includes(":")
          ? sym
          : `${sym.split("-")[0]}-PERP`
        : venueId === "binance"
          ? sym.replace(/-USD$/, "-USDT").replace("-", "")
          : sym;
  const products = () =>
    venueId === "hyperliquid"
      ? [...FAKE_PRODUCTS.filter((p) => p[0].endsWith("-USD") && !p[0].startsWith("USDT")), ...FAKE_HIP3]
      : venueId === "coinbase-deriv"
        ? FAKE_CDE.map((c): [string, string, number, number] => [c.symbol, c.base, c.price, c.tick])
        : venueId === "kraken-futures"
          ? FAKE_KF.map((c): [string, string, number, number] => [c.symbol, c.base, c.price, c.tick])
          : venueId === "alpaca" || venueId === "massive"
            ? FAKE_STOCKS
            : venueId === "databento" || venueId === "rithmic" || venueId === "ironbeam" || venueId === "massive-futures"
              ? FAKE_CME
              : FAKE_PRODUCTS.filter((p) => !p[0].includes(":"));
  const fake = (symbol: string) => products().find((p) => name(p[0]) === symbol);
  const now = () => Date.now() / 1000;
  const emit = () => {
    const out: LiveBatch[] = [];
    for (const [symbol, st] of subs) {
      const n = Math.round(((opts.tradesPerSec ?? 20) / 10) * (0.5 + rnd()));
      for (let k = 0; k < n; k++) {
        // A few ticks per print, like a busy pair.
        st.price = Math.max(st.tick, Math.round(st.price / st.tick + (rnd() - 0.5) * 8) * st.tick);
        st.trades.t.push(now());
        st.trades.p.push(st.price);
        // Contracts trade in whole lots; spot in fractions.
        // Now and then a big print (about 1 in 150), as real markets have.
        const big = rnd() < 1 / 150;
        const deriv = venueId === "coinbase-deriv";
        st.trades.q.push(big ? (deriv ? 30 + Math.floor(rnd() * 90) : Math.round((8 + rnd() * 20) * 1e4) / 1e4) : deriv ? 1 + Math.floor(rnd() ** 3 * 20) : Math.round(rnd() ** 3 * 2 * 1e6) / 1e6 + 0.00001);
        st.trades.s.push(rnd() < 0.5 ? -1 : 1);
      }
      const b: LiveBatch = { venue: venueId, symbol, start: st.sent, live_start: st.sent - st.prepended, t: st.trades.t.slice(st.sent), p: st.trades.p.slice(st.sent), q: st.trades.q.slice(st.sent), s: st.trades.s.slice(st.sent), epoch: st.epoch };
      if (st.pastDirty) {
        b.past_total = st.prepended;
        st.pastDirty = false;
        // One unbroken run from the oldest past trade on (or the islands given).
        b.covered = st.coveredOverride ?? [[st.trades.t[0], st.trades.t[st.trades.t.length - 1]]];
      }
      st.sent = st.trades.t.length;
      b.book = bookAround(st.price, st.tick);
      if (!st.deepAt || now() - st.deepAt >= 5) {
        st.deepAt = now();
        b.deep = deepAround(st.price);
      }
      if (st.backfillDirty) {
        b.backfill = { ...st.backfill };
        st.backfillDirty = false;
      }
      if (st.pendingState) {
        b.state = st.pendingState.s;
        b.why = st.pendingState.why;
        st.pendingState = undefined;
      }
      out.push(b);
    }
    if (out.length) for (const l of listeners) l(out);
  };
  const bookAround = (px: number, tick: number): BookTop => {
    const bids: [number, number][] = [];
    const asks: [number, number][] = [];
    for (let k = 0; k < CORE_BOOK_LEVELS; k++) {
      bids.push([Math.round(px / tick - 1 - k * 3) * tick, Math.round(rnd() * 3e5) / 1e5 + 0.01]);
      asks.push([Math.round(px / tick + 1 + k * 3) * tick, Math.round(rnd() * 3e5) / 1e5 + 0.01]);
    }
    return { t: now(), valid: true, bids, asks };
  };
  /** A made-up deep book like the core's: ±3% of price in 800 bands, with walls that stay put. */
  const deepAround = (px: number): DeepTop => {
    const rows = 800;
    const raw = (px * 0.06) / rows;
    const p10 = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 5, 10].map((m) => m * p10).find((x) => x >= raw * (1 - 1e-9))!;
    const lo = Math.floor((px - (rows / 2) * step) / step) * step;
    const sizes: number[] = [];
    for (let j = 0; j < rows; j++) {
      const band = Math.round((lo + j * step) / step);
      // Same band, same size; every so often a wall.
      const h = Math.abs(Math.sin(band * 12.9898) * 43758.5453) % 1;
      sizes.push(h > 0.985 ? 40 + h * 60 : 1 + h * 4);
    }
    return { t: now(), lo, step, sizes };
  };
  /** One continuous made-up price path, so candles of every size agree. */
  const pathPrice = (base: number, t: number) => base * Math.exp(0.35 * Math.sin(t / 9e6) + 0.08 * Math.sin(t / 7e5) + 0.015 * Math.sin(t / 3e4) + 0.004 * Math.sin(t / 900));
  /** "Listed" on 2016-01-01: nothing older exists. */
  const LISTED = 1_451_606_400;
  /** `sparse`: a thin market, closed for a weekend (60 h to 11 h before load), its quiet minutes skipped. */
  const loadedAt = now();
  const skip = (t: number, period: number) =>
    !!opts.sparse && period < 3600 && ((t >= loadedAt - 60 * 3600 && t < loadedAt - 11 * 3600) || Math.floor(t / period) % 3 === 0);
  const candles = (base: number, period: number, n: number, end: number, tick: number): BarCols => {
    const out: BarCols = { t: [], o: [], h: [], l: [], c: [], v: [], b: [] };
    const last = Math.floor((end - 1) / period) * period;
    for (let t = Math.max(LISTED, last - (n - 1) * period); t <= last; t += period) {
      if (skip(t, period)) continue;
      const o = Math.round(pathPrice(base, t) / tick) * tick;
      const c = Math.round(pathPrice(base, t + period) / tick) * tick;
      const v = Math.round((10 + 30 * Math.abs(Math.sin(t / 5e4))) * (period / 60) * 1e4) / 1e4;
      out.t.push(t);
      out.o.push(o);
      out.h.push(Math.max(o, c) * (1 + 0.0004 * Math.sqrt(period / 60)));
      out.l.push(Math.min(o, c) * (1 - 0.0004 * Math.sqrt(period / 60)));
      out.c.push(c);
      out.v.push(v);
      out.b.push(v / 2);
    }
    return out;
  };
  /** What the core sends: candles before the first trade's minute, then minute bars from the trades. */
  const snapshot = (symbol: string): LiveSnapshot => {
    const st = subs.get(symbol)!;
    // The snapshot holds them already.
    st.pastDirty = false;
    const tr = st.trades;
    const bars: BarCols = { t: [], o: [], h: [], l: [], c: [], v: [], b: [] };
    const m = st.history.minutes;
    const firstMin = tr.t.length ? Math.floor(tr.t[0] / 60) * 60 : Infinity;
    for (let i = 0; i < m.t.length && m.t[i] < firstMin; i++) for (const k of ["t", "o", "h", "l", "c", "v", "b"] as const) bars[k].push(m[k][i]);
    for (let i = 0; i < tr.t.length; i++) {
      const t = Math.floor(tr.t[i] / 60) * 60;
      const p = tr.p[i];
      const q = tr.q[i];
      const n = bars.t.length - 1;
      if (n >= 0 && bars.t[n] === t) {
        bars.h[n] = Math.max(bars.h[n], p);
        bars.l[n] = Math.min(bars.l[n], p);
        bars.c[n] = p;
        bars.v[n] += q;
        bars.b[n] += tr.s[i] > 0 ? q : 0;
      } else {
        bars.t.push(t), bars.o.push(p), bars.h.push(p), bars.l.push(p), bars.c.push(p), bars.v.push(q), bars.b.push(tr.s[i] > 0 ? q : 0);
      }
    }
    st.sent = tr.t.length;
    return {
      venue: venueId,
      symbol,
      bars,
      minute_candles: st.history.minutes.t.length,
      candle_sizes:
        venueId === "kraken"
          ? [60, 300, 900, 1800, 3600, 14400, 86400]
          : venueId === "kraken-futures"
            ? [60, 300, 900, 1800, 3600, 14400, 43200, 86400]
            : venueId === "binance"
              ? [60, 180, 300, 900, 1800, 3600, 7200, 14400, 21600, 28800, 43200, 86400]
          : venueId === "hyperliquid"
            ? [60, 180, 300, 900, 1800, 3600, 7200, 14400, 28800, 43200, 86400]
            : [60, 300, 900, 1800, 3600, 7200, 14400, 21600, 86400],
      live_from: tr.t[0] ?? now(),
      covered: st.coveredOverride ?? (tr.t.length ? [[tr.t[0], tr.t[tr.t.length - 1]]] : []),
      prepended: st.prepended,
      history_error: null,
      trades: { t: tr.t.slice(), p: tr.p.slice(), q: tr.q.slice(), s: tr.s.slice() },
      book: bookAround(st.price, st.tick),
      state: "live",
      why: "",
      epoch: st.epoch,
      backfill: { ...st.backfill },
    };
  };
  /** Past trades: a random walk ending at the minute candles' last close, 1 print every 2 s. */
  /** Past trades like the core: newest chunk first, each put in front and sent as `past`. */
  const backfill = (symbol: string, hours: number) => {
    const st = subs.get(symbol);
    if (!st) return;
    const end = st.trades.t[0] ?? now();
    const from = end - hours * 3600;
    const past = { t: [] as number[], p: [] as number[], q: [] as number[], s: [] as number[] };
    let px = st.trades.p[0] ?? st.price;
    // One trade every 2 s, or `backfillPerSec` (a busy market: BTC-USD is ~15 a second).
    const gap = opts.backfillPerSec ? 1 / opts.backfillPerSec : 2;
    const moves = opts.backfillMoveTicks ?? (opts.backfillPerSec ? 2 : 6);
    for (let t = end - 0.5; t > from; t -= gap) {
      past.t.push(t);
      past.p.push(px);
      past.q.push(Math.round(rnd() ** 3 * 2 * 1e6) / 1e6 + 0.00001);
      past.s.push(rnd() < 0.5 ? -1 : 1);
      px = Math.max(st.tick, Math.round(px / st.tick + (rnd() - 0.5) * moves) * st.tick);
    }
    past.t.reverse();
    past.p.reverse();
    past.q.reverse();
    past.s.reverse();
    const chunks = Math.max(1, opts.backfillChunks ?? 1);
    const size = Math.ceil(past.t.length / chunks);
    let hi = past.t.length;
    const step = () => {
      if (!subs.has(symbol)) return;
      const lo = Math.max(0, hi - size);
      const part = { t: past.t.slice(lo, hi), p: past.p.slice(lo, hi), q: past.q.slice(lo, hi), s: past.s.slice(lo, hi) };
      for (const k of ["t", "p", "q", "s"] as const) st.trades[k] = [...part[k], ...st.trades[k]];
      st.sent += part.t.length;
      st.prepended += part.t.length;
      st.pastDirty = true;
      hi = lo;
      const done = hi === 0;
      st.backfill = { state: done ? "done" : "loading", progress: 1 - hi / past.t.length, from: part.t[0] ?? null, error: null };
      st.backfillDirty = true;
      if (!done) setTimeout(step, opts.backfillChunkMs ?? 400);
    };
    step();
  };
  setInterval(emit, 100);
  return {
    needsKeys: false,
    async subscribe(venue, symbol, minutes, backfillHours) {
      venueId = venue;
      const spec = findSymbol(symbol)!;
      const start = opts.start ?? now();
      const base = fake(symbol)?.[2] ?? 100;
      const mins = candles(base, 60, venueId === "kraken" ? Math.min(720, minutes) : venueId === "hyperliquid" ? Math.min(5000, minutes) : minutes, start + 60, spec.tickSize);
      const st: FakeSym = {
        price: mins.c[mins.c.length - 1] ?? base,
        tick: spec.tickSize,
        base,
        history: { minutes: mins },
        trades: { t: [], p: [], q: [], s: [] },
        sent: 0,
        epoch: 0,
        backfill: { state: backfillHours > 0 ? "waiting" : "off", progress: 0, from: null, error: null },
        backfillDirty: false,
        pastDirty: false,
        prepended: 0,
      };
      subs.set(symbol, st);
      if (backfillHours > 0 && venue === "hyperliquid") {
        // No past-trades API: only what's on disk. `island`: trades saved by an earlier session.
        st.backfill = { state: "done", progress: 1, from: null, error: null };
        const isl = opts.island;
        if (isl)
          setTimeout(() => {
            const t0 = now() - isl.hoursAgo * 3600;
            const part = { t: [] as number[], p: [] as number[], q: [] as number[], s: [] as number[] };
            let px = st.price;
            for (let t = t0; t < t0 + isl.minutes * 60; t += 3) {
              part.t.push(t);
              part.p.push(px);
              part.q.push(1 + Math.floor(rnd() * 5));
              part.s.push(rnd() < 0.5 ? -1 : 1);
              px = Math.max(st.tick, Math.round(px / st.tick + (rnd() - 0.5) * 4) * st.tick);
            }
            for (const k of ["t", "p", "q", "s"] as const) st.trades[k] = [...part[k], ...st.trades[k]];
            st.sent += part.t.length;
            st.prepended += part.t.length;
            st.pastDirty = true;
            st.coveredOverride = [[part.t[0], part.t[part.t.length - 1]], [st.trades.t[part.t.length] ?? now(), now()]];
            st.backfillDirty = true;
          }, opts.backfillDelayMs ?? 1500);
      } else if (backfillHours > 0) {
        const delay = opts.backfillDelayMs ?? 1500;
        setTimeout(() => {
          st.backfill = { state: "loading", progress: 0.4, from: now() - backfillHours * 1440, error: null };
          st.backfillDirty = true;
        }, delay / 2);
        setTimeout(() => backfill(symbol, backfillHours), delay);
      }
      // A slow snapshot (a big tape to send): batches sent meanwhile reach the chart first.
      if (opts.snapshotDelayMs) await new Promise((r) => setTimeout(r, opts.snapshotDelayMs));
      // Through the core's binary layout, as the app reads it.
      return decodeSnapshot(encodeSnapshot(snapshot(symbol)));
    },
    async snapshot(_venue, symbol) {
      if (opts.snapshotDelayMs) await new Promise((r) => setTimeout(r, opts.snapshotDelayMs));
      return decodeSnapshot(encodeSnapshot(snapshot(symbol)));
    },
    async past(_venue, symbol, have) {
      const st = subs.get(symbol);
      if (!st) throw new Error(`${symbol} isn't open`);
      if (opts.pullDelayMs) await new Promise((r) => setTimeout(r, opts.pullDelayMs));
      // The oldest `total - have` (the most recently added sit at the front).
      const n = Math.max(0, Math.min(st.prepended - have, st.trades.t.length));
      const tr = st.trades;
      return decodePast(encodePast({ total: st.prepended, trades: { t: tr.t.slice(0, n), p: tr.p.slice(0, n), q: tr.q.slice(0, n), s: tr.s.slice(0, n) } }));
    },
    async candles(venue, symbol, granularity, end, count) {
      const st = subs.get(symbol);
      if (!st) throw new Error(`${symbol} isn't open`);
      await new Promise((r) => setTimeout(r, 50));
      // Kraken: only its 720 most recent candles per size.
      if (venue === "kraken") return end === null ? candles(st.base, granularity, 720, now() + granularity, st.tick) : EMPTY_COLS();
      // Hyperliquid: only its 5000 most recent candles per size.
      if (venue === "hyperliquid") {
        const oldest = Math.floor(now() / granularity) * granularity - 4999 * granularity;
        const c = candles(st.base, granularity, count, end ?? now() + granularity, st.tick);
        const k = c.t.findIndex((t) => t >= oldest);
        const from = k < 0 ? c.t.length : k;
        for (const key of ["t", "o", "h", "l", "c", "v", "b"] as const) c[key] = c[key].slice(from);
        return c;
      }
      return candles(st.base, granularity, count, end ?? now() + granularity, st.tick);
    },
    async products(venue) {
      venueId = venue;
      if (venue === "coinbase-deriv") return FAKE_CDE.map((c, i) => ({ ...c, quote: "USD", volume_24h: 1e8 / (i + 1) }));
      if (venue === "kraken-futures") return FAKE_KF.map((c, i) => ({ ...c, quote: "USD", volume_24h: 5e8 / (i + 1) }));
      if (venue === "hyperliquid")
        return products().map(([symbol, , price], i) => {
          const coin = name(symbol).replace(/-PERP$/, "");
          // 5 significant figures, never coarser than 1.
          const tick = Math.max(1e-6, Math.min(1, 10 ** (Math.floor(Math.log10(price)) - 4)));
          return { symbol: name(symbol), base: coin.split(":").pop()!, quote: coin.includes(":") ? coin.split(":")[0] : "USDC", tick, price, volume_24h: 1e9 / (i + 1) };
        });
      if (venue === "databento" || venue === "rithmic" || venue === "ironbeam" || venue === "massive-futures") return FAKE_CME.map(([symbol, name, , tick]) => ({ symbol, base: symbol.replace(/[FGHJKMNQUVXZ]\d$/, ""), quote: "USD", tick, price: 0, volume_24h: 0, name, asset: "futures", contract_size: symbol.startsWith("M") ? 2 : 20, ...(venue === "massive-futures" ? { contract: "future" as const } : {}) }));
      if (venue === "alpaca" || venue === "massive") return FAKE_STOCKS.map(([symbol, name]) => ({ symbol, base: symbol, quote: "USD", tick: 0.01, price: 0, volume_24h: 0, name, asset: "stocks" }));
      if (venue === "binance") return products().map(([symbol, , price, tick], i) => ({ symbol: name(symbol), base: symbol.split("-")[0], quote: symbol.endsWith("-USD") ? "USDT" : symbol.split("-")[1], tick, price, volume_24h: 2e9 / (i + 1) }));
      return products().map(([symbol, base, price, tick], i) => ({ symbol: name(symbol), base, quote: symbol.endsWith("-USD") ? "US Dollar" : symbol.split("-")[1], tick, price, volume_24h: 1e9 / (i + 1) }));
    },
    unsubscribe(_venue, symbol) {
      subs.delete(symbol);
    },
    async listen(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    emitNow: emit,
    setState(s, why = "") {
      for (const st of subs.values()) st.pendingState = { s, why };
    },
  };
}
