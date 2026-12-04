/**
 * Replay of real CME data indexed from Databento MBO files by the Rust core
 * (src-tauri/src/replay.rs). Each day arrives as a cache: the front month's
 * trades (aggressor side + aggressor order number) and 1-second book
 * snapshots.
 *
 * The feed has a cursor (replay time). Trades up to the cursor are in the
 * tape and the bars; `play` moves the cursor forward at a chosen speed and
 * streams trades in like a live feed. History mode is simply the cursor at the
 * end of the data. Jumping to another time builds a fresh feed at that cursor
 * (see `seek` in the UI), so nothing has to be unwound.
 */
import { clock } from "../clock";
import { bucketStart } from "../time";
import { BarSeries } from "./barSeries";
import type { DeepBook, DepthBook } from "./depth";
import type { DataFeed } from "./feed";
import { aggregate } from "./sampleFeed";
import { findSymbol } from "./symbols";
import { TradeTape, type SymbolTrades } from "./tradeTape";
import type { BarUpdate, FeedState, SymbolSpec, Timeframe } from "./types";

export const REPLAY_SYMBOL = "NQ";

/** One day of indexed data (parsed cache file). */
export interface ReplayDay {
  file: string;
  instrument: number;
  /** Tick size of the cached prices. */
  tick: number;
  levels: number;
  time: Float64Array;
  priceTicks: Int32Array;
  size: Uint32Array;
  side: Int8Array;
  order: Int32Array;
  snapTime: Float64Array;
  snapBase: Int32Array;
  bidOff: Int16Array;
  bidSz: Uint16Array;
  askOff: Int16Array;
  askSz: Uint16Array;
  iceT0: Float64Array;
  iceT1: Float64Array;
  icePrice: Int32Array;
  iceFilled: Uint32Array;
  iceShown: Uint32Array;
  iceSide: Int8Array;
  /** Deep book (.deep file next to the cache), if it was built. */
  deep?: DeepBook;
}

/** Parses a .deep file written by replay.rs (Deep::write). */
export function parseDeepBook(buf: ArrayBuffer, file = ""): DeepBook {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== "B3RD") throw new Error(`${file}: not a deep book file`);
  const half = dv.getUint32(8, true);
  const interval = dv.getUint32(12, true);
  const m = dv.getUint32(16, true);
  const rows = 2 * half + 1;
  let p = 32;
  const time = new Float64Array(buf, p, m);
  p += m * 8;
  const base = new Int32Array(buf, p, m);
  p += m * 4;
  p = Math.ceil(p / 8) * 8;
  const size = new Uint16Array(buf, p, m * rows);
  return { half, rows, interval, length: 0, time, base, size };
}

/** Parses a cache file written by replay.rs (layout documented there). */
export function parseReplayCache(buf: ArrayBuffer, file = ""): ReplayDay {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== "B3RC") throw new Error(`${file}: not a replay cache`);
  const version = dv.getUint32(4, true);
  if (version !== 2) throw new Error(`${file}: cache version ${version} not supported (delete the .b3ar-cache folder to rebuild)`);
  const instrument = dv.getUint32(8, true);
  const levels = dv.getUint32(12, true);
  const tick = Number(dv.getBigInt64(16, true)) / 1e9;
  const n = dv.getUint32(24, true);
  const m = dv.getUint32(28, true);
  const k = dv.getUint32(32, true);
  let pos = 64;
  const align = () => (pos = Math.ceil(pos / 8) * 8);
  function take<T>(Ctor: { new (b: ArrayBuffer, o: number, l: number): T; BYTES_PER_ELEMENT: number }, count: number): T {
    const out = new Ctor(buf, pos, count);
    pos += Ctor.BYTES_PER_ELEMENT * count;
    return out;
  }
  const time = take(Float64Array, n);
  const priceTicks = take(Int32Array, n);
  align();
  const size = take(Uint32Array, n);
  align();
  const side = take(Int8Array, n);
  align();
  const order = take(Int32Array, n);
  align();
  const snapTime = take(Float64Array, m);
  const snapBase = take(Int32Array, m);
  align();
  const bidOff = take(Int16Array, m * levels);
  align();
  const bidSz = take(Uint16Array, m * levels);
  align();
  const askOff = take(Int16Array, m * levels);
  align();
  const askSz = take(Uint16Array, m * levels);
  align();
  const iceT0 = take(Float64Array, k);
  const iceT1 = take(Float64Array, k);
  const icePrice = take(Int32Array, k);
  align();
  const iceFilled = take(Uint32Array, k);
  align();
  const iceShown = take(Uint32Array, k);
  align();
  const iceSide = take(Int8Array, k);
  return { file, instrument, tick, levels, time, priceTicks, size, side, order, snapTime, snapBase, bidOff, bidSz, askOff, askSz, iceT0, iceT1, icePrice, iceFilled, iceShown, iceSide };
}

interface TfEntry {
  tf: Timeframe;
  series: BarSeries;
  subs: Set<(u: BarUpdate) => void>;
}

export interface ReplayOptions {
  /** Replay cursor (unix s). Default: the end of the data (history mode). */
  cursor?: number;
  /** Label for the status bar (the folder). */
  source?: string;
}

/** Gaps longer than this (market closed) are skipped while playing. */
const SKIP_GAP_S = 120;
const TICK_MS = 100;

export class ReplayFeed implements DataFeed {
  readonly name: string;
  readonly isSample = false;
  readonly isReplay = true;
  readonly symbols = [REPLAY_SYMBOL];
  readonly spec: SymbolSpec;
  readonly start: number;
  readonly end: number;
  /** Total trades across all days. */
  readonly total: number;

  // All trades, all days, in time order.
  private readonly t: Float64Array;
  private readonly px: Int32Array;
  private readonly sz: Uint32Array;
  private readonly sd: Int8Array;
  private readonly ord: Int32Array;
  private readonly tick: number;

  private pos = 0;
  private cursorT: number;
  private speedX = 1;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastWall = 0;
  private readonly tape: TradeTape;
  private readonly second = new BarSeries(1 << 16);
  private readonly minute = new BarSeries(1 << 14);
  private readonly tfs = new Map<string, TfEntry>();
  private readonly tradeSubs = new Set<() => void>();
  private readonly cursorSubs = new Set<() => void>();
  private readonly now = () => this.cursorT;
  /** Order book snapshots and icebergs, all days (length = part visible at the cursor). */
  readonly depth: DepthBook;

  constructor(
    readonly days: ReplayDay[],
    opts: ReplayOptions = {},
  ) {
    if (!days.length) throw new Error("No replay data");
    this.name = `Replay: ${opts.source ?? "Databento MBO"}`;
    this.spec = findSymbol(REPLAY_SYMBOL)!;
    this.tick = days[0].tick;
    const total = days.reduce((a, d) => a + d.time.length, 0);
    this.total = total;
    this.t = new Float64Array(total);
    this.px = new Int32Array(total);
    this.sz = new Uint32Array(total);
    this.sd = new Int8Array(total);
    this.ord = new Int32Array(total);
    let k = 0;
    let ordBase = 0;
    for (const d of [...days].sort((a, b) => (a.time[0] ?? 0) - (b.time[0] ?? 0))) {
      if (d.tick !== this.tick) throw new Error(`${d.file}: tick size ${d.tick} differs from ${this.tick}`);
      this.t.set(d.time, k);
      this.px.set(d.priceTicks, k);
      this.sz.set(d.size, k);
      this.sd.set(d.side, k);
      let maxOrd = 0;
      for (let i = 0; i < d.order.length; i++) {
        this.ord[k + i] = d.order[i] + ordBase;
        if (d.order[i] > maxOrd) maxOrd = d.order[i];
      }
      ordBase += maxOrd;
      k += d.time.length;
    }
    this.depth = joinDepth([...days].sort((a, b) => (a.time[0] ?? 0) - (b.time[0] ?? 0)), this.tick);
    this.start = total ? this.t[0] : 0;
    this.end = total ? this.t[total - 1] : 0;
    this.tape = new TradeTape(this.tick, Math.max(1 << 16, total + 16));
    this.cursorT = this.start;
    this.advance(opts.cursor ?? this.end + 1, false);
    clock.now = this.now;
  }

  // ---------------------------------------------------------------- playback

  get cursor(): number {
    return this.cursorT;
  }

  get playing(): boolean {
    return this.timer !== null;
  }

  get speed(): number {
    return this.speedX;
  }

  get atEnd(): boolean {
    return this.pos >= this.total;
  }

  setSpeed(x: number): void {
    this.speedX = Math.max(0.1, x);
    this.emitCursor();
  }

  play(): void {
    if (this.timer || this.atEnd) return;
    this.lastWall = performance.now();
    this.timer = setInterval(() => this.step(), TICK_MS);
    this.emitCursor();
  }

  pause(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.emitCursor();
  }

  /** Called when the cursor moves or playback starts / stops. */
  onCursor(cb: () => void): () => void {
    this.cursorSubs.add(cb);
    return () => this.cursorSubs.delete(cb);
  }

  private emitCursor(): void {
    for (const cb of this.cursorSubs) cb();
  }

  private step(): void {
    const now = performance.now();
    const dt = (now - this.lastWall) / 1000;
    this.lastWall = now;
    let target = this.cursorT + dt * this.speedX;
    // Skip market-closed gaps instead of replaying them in real time.
    if (this.pos < this.total && this.t[this.pos] - target > SKIP_GAP_S) target = this.t[this.pos] - 1;
    this.advance(target, true);
    if (this.atEnd) this.pause();
  }

  /** Moves the cursor forward to `to`, feeding every trade up to it into the tape and bars. */
  private advance(to: number, notify: boolean): void {
    const changed = new Map<TfEntry, boolean>();
    const before = this.tape.length;
    const tick = this.tick;
    const entries = [...this.tfs.values()];
    while (this.pos < this.total && this.t[this.pos] <= to) {
      const k = this.pos++;
      const t = this.t[k];
      const price = this.px[k] * tick;
      const size = this.sz[k];
      const side = this.sd[k];
      this.tape.push(t, price, size, side, this.ord[k]);
      this.second.applyTrade(Math.floor(t), price, size, side);
      this.minute.applyTrade(Math.floor(t / 60) * 60, price, size, side);
      for (const e of entries) {
        const app = e.series.applyTrade(bucketStart(t, e.tf.seconds), price, size, side);
        if (notify) changed.set(e, (changed.get(e) ?? false) || app);
      }
    }
    this.cursorT = Math.max(this.cursorT, to);
    // Book snapshots describe the end of their second; icebergs show from their first hidden fill.
    const d = this.depth;
    while (d.length < d.time.length && d.time[d.length] + 1 <= this.cursorT) d.length++;
    while (d.ice.length < d.ice.t0.length && d.ice.t0[d.ice.length] <= this.cursorT) d.ice.length++;
    const deep = d.deep;
    if (deep) while (deep.length < deep.time.length && deep.time[deep.length] + 1 <= this.cursorT) deep.length++;
    if (!notify) return;
    if (this.tape.length > before) for (const cb of this.tradeSubs) cb();
    for (const [e, appended] of changed) for (const cb of e.subs) cb({ appended });
    this.emitCursor();
  }

  // ---------------------------------------------------------------- DataFeed

  private check(symbol: string): void {
    if (symbol !== REPLAY_SYMBOL) throw new Error(`The replay has ${REPLAY_SYMBOL} only (asked for ${symbol})`);
  }

  async getBars(symbol: string, tf: Timeframe): Promise<BarSeries> {
    this.check(symbol);
    let e = this.tfs.get(tf.id);
    if (!e) {
      const base = tf.seconds < 60 || tf.seconds % 60 !== 0 ? this.second : this.minute;
      e = { tf, series: aggregate(base, tf.seconds), subs: new Set() };
      this.tfs.set(tf.id, e);
    }
    return e.series;
  }

  subscribe(symbol: string, tf: Timeframe, onUpdate: (u: BarUpdate) => void): () => void {
    this.check(symbol);
    const e = this.tfs.get(tf.id);
    if (!e) return () => {};
    e.subs.add(onUpdate);
    return () => e.subs.delete(onUpdate);
  }

  async getDepth(symbol: string): Promise<DepthBook | null> {
    this.check(symbol);
    return this.depth;
  }

  async getTrades(symbol: string): Promise<SymbolTrades> {
    this.check(symbol);
    return { tape: this.tape, sizeScale: 1 };
  }

  subscribeTrades(symbol: string, onTrades: () => void): () => void {
    this.check(symbol);
    this.tradeSubs.add(onTrades);
    return () => this.tradeSubs.delete(onTrades);
  }

  state(_symbol: string): FeedState {
    return this.playing ? "live" : "closed";
  }

  dispose(): void {
    this.pause();
    this.cursorSubs.clear();
    if (clock.now === this.now) clock.reset();
  }
}

/** Concatenates the days' book snapshots and icebergs (days in time order). */
function joinDepth(days: ReplayDay[], tick: number): DepthBook {
  const L = days[0]?.levels ?? 20;
  const m = days.reduce((a, d) => a + d.snapTime.length, 0);
  const k = days.reduce((a, d) => a + d.iceT0.length, 0);
  const book: DepthBook = {
    tickSize: tick,
    levels: L,
    length: 0,
    time: new Float64Array(m),
    base: new Int32Array(m),
    bidOff: new Int16Array(m * L),
    bidSz: new Uint16Array(m * L),
    askOff: new Int16Array(m * L),
    askSz: new Uint16Array(m * L),
    ice: { length: 0, t0: new Float64Array(k), t1: new Float64Array(k), price: new Int32Array(k), filled: new Uint32Array(k), shown: new Uint32Array(k), side: new Int8Array(k) },
  };
  let p = 0;
  let q = 0;
  for (const d of days) {
    if (d.levels !== L) throw new Error(`${d.file}: ${d.levels} book levels, expected ${L}`);
    book.time.set(d.snapTime, p);
    book.base.set(d.snapBase, p);
    book.bidOff.set(d.bidOff, p * L);
    book.bidSz.set(d.bidSz, p * L);
    book.askOff.set(d.askOff, p * L);
    book.askSz.set(d.askSz, p * L);
    p += d.snapTime.length;
    // Icebergs in order of first hidden fill.
    const idx = Array.from(d.iceT0.keys()).sort((a, b) => d.iceT0[a] - d.iceT0[b]);
    for (const j of idx) {
      book.ice.t0[q] = d.iceT0[j];
      book.ice.t1[q] = d.iceT1[j];
      book.ice.price[q] = d.icePrice[j];
      book.ice.filled[q] = d.iceFilled[j];
      book.ice.shown[q] = d.iceShown[j];
      book.ice.side[q] = d.iceSide[j];
      q++;
    }
  }
  // Deep book only when every day has one (a missing day would show a stale book).
  if (days.every((d) => d.deep) && days.length) {
    const ds = days.map((d) => d.deep!);
    const { half, rows, interval } = ds[0];
    if (ds.every((x) => x.half === half && x.interval === interval)) {
      const md = ds.reduce((a, x) => a + x.time.length, 0);
      const deep: DeepBook = { half, rows, interval, length: 0, time: new Float64Array(md), base: new Int32Array(md), size: new Uint16Array(md * rows) };
      let o = 0;
      for (const x of ds) {
        deep.time.set(x.time, o);
        deep.base.set(x.base, o);
        deep.size.set(x.size, o * rows);
        o += x.time.length;
      }
      book.deep = deep;
    }
  }
  return book;
}
