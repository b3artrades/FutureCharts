/**
 * Order book data for indicators: 1-second snapshots of the top levels per
 * side (rebuilt from MBO data by the replay indexer) and detected icebergs.
 * During a replay only the part up to the replay time is visible: `length`
 * and `ice.length` grow as the replay plays.
 */
/** Book sizes: contracts (CME), or fractional base-asset units (crypto). */
export type SizeArray = Uint16Array | Float32Array;

export interface DepthBook {
  tickSize: number;
  /** Levels per side in each snapshot. */
  levels: number;
  /** Snapshots available now (time <= replay time). */
  length: number;
  /** Snapshot time (unix s): the book as it stood at the end of that second. */
  time: Float64Array;
  /** Base price in ticks (best bid, else best ask); levels are offsets from it. */
  base: Int32Array;
  /** Bid level k of snapshot i: price = base[i] - bidOff[i*levels+k] ticks, size bidSz[...] (offset -32768 = empty). */
  bidOff: Int16Array;
  bidSz: SizeArray;
  /** Ask level k: price = base[i] + askOff[...] ticks. */
  askOff: Int16Array;
  askSz: SizeArray;
  ice: Icebergs;
  /** Whole book near price every few seconds (Databento replays indexed with v1.9.3+). */
  deep?: DeepBook;
  /** Live book: snapshots are appended (arrays may be replaced by larger ones as it grows). */
  growing?: boolean;
  /** Live books: the latest book, many more levels than the snapshots keep (the DOM shows it). */
  ladder?: Ladder | null;
}

/** The latest live book: every level near price (a few hundred per side), refreshed several times a second. */
export interface Ladder {
  /** Unix s. */
  time: number;
  /** False while the venue's book is being rebuilt (after a reconnect): show nothing. */
  valid: boolean;
  /** [price in ticks, size], best first. */
  bid: [number, number][];
  ask: [number, number][];
  /** Bumped on every change (pop-out windows copy it when it moves). */
  version: number;
}

/**
 * Deep book: every `interval` seconds, the book within `half` rows of the best bid
 * (bids and offers together). Snapshot i row j starts at price
 * base[i] + (j - half) × step ticks and holds the size of its `step` ticks; size[i * rows + j].
 * CME replays: one tick per row. Live crypto: rows of many ticks (a few % of price in all).
 */
export interface DeepBook {
  half: number;
  rows: number;
  interval: number;
  /** Ticks per row (default 1). */
  step?: number;
  /** Snapshots available now (time <= replay time). */
  length: number;
  time: Float64Array;
  base: Int32Array;
  size: SizeArray;
  /** Live: snapshots are appended (arrays replaced by larger ones as it grows). */
  growing?: boolean;
}

/** Calls back for each non-empty row of deep snapshot `sn`: (lowest tick, ticks in the row, size). */
export function deepRows(deep: DeepBook, sn: number, cb: (tick: number, ticks: number, size: number) => void): void {
  const step = deep.step ?? 1;
  const o = sn * deep.rows;
  const b0 = deep.base[sn] - deep.half * step;
  for (let j = 0; j < deep.rows; j++) {
    const v = deep.size[o + j];
    if (v) cb(b0 + j * step, step, v);
  }
}

/** Resting orders that filled for more than they ever displayed. */
export interface Icebergs {
  /** Icebergs whose first hidden fill happened by now. */
  length: number;
  /** First and last fill (unix s). */
  t0: Float64Array;
  t1: Float64Array;
  /** Price in ticks. */
  price: Int32Array;
  /** Total contracts filled (final; while t1 is ahead of the replay time only `shown` is known to be exceeded). */
  filled: Uint32Array;
  /** Largest size it displayed. */
  shown: Uint32Array;
  /** +1 resting bid (hidden buyer), -1 resting offer (hidden seller). */
  side: Int8Array;
}

export const EMPTY_LEVEL = -32768;

/**
 * The book at 1-second snapshot `sn`: its top levels exactly, plus the deep book (the
 * latest deep snapshot at or before it) beyond them. Prices in ticks, best price first.
 */
export function fullBook(d: DepthBook, sn: number, useDeep = true): { bid: [number, number][]; ask: [number, number][] } {
  const L = d.levels;
  const bid: [number, number][] = [];
  const ask: [number, number][] = [];
  for (let q = 0; q < L; q++) {
    const ob = d.bidOff[sn * L + q];
    if (ob !== EMPTY_LEVEL) bid.push([d.base[sn] - ob, d.bidSz[sn * L + q]]);
    const oa = d.askOff[sn * L + q];
    if (oa !== EMPTY_LEVEL) ask.push([d.base[sn] + oa, d.askSz[sn * L + q]]);
  }
  bid.sort((a, z) => z[0] - a[0]);
  ask.sort((a, z) => a[0] - z[0]);
  return useDeep ? withDeep(d, bid, ask, d.time[sn], d.base[sn]) : { bid, ask };
}

/**
 * The book for a price ladder: a live book's latest levels (every one near price), else the
 * newest 1-second snapshot; the deep book beyond either.
 */
export function ladderBook(d: DepthBook, rowAt: DeepRowAt = "near"): { bid: [number, number][]; ask: [number, number][] } {
  const lad = d.ladder;
  if (lad) {
    if (!lad.valid) return { bid: [], ask: [] };
    if (lad.bid.length || lad.ask.length) return withDeep(d, lad.bid.slice(), lad.ask.slice(), lad.time, (lad.bid[0] ?? lad.ask[0])[0], rowAt);
  }
  if (!d.length) return { bid: [], ask: [] };
  const sn = d.length - 1;
  const top = fullBook(d, sn, false);
  return withDeep(d, top.bid, top.ask, d.time[sn], d.base[sn], rowAt);
}

/**
 * Where a deep row of several ticks is listed: at its price nearest the market (charts), or
 * at its highest price (grouping into price buckets: bids round down, asks up, so the whole
 * row lands in its own bucket).
 */
export type DeepRowAt = "near" | "high";

/** Adds the deep book (its latest snapshot at or before `time`) beyond the given top levels. */
function withDeep(d: DepthBook, bid: [number, number][], ask: [number, number][], time: number, base: number, rowAt: DeepRowAt = "near"): { bid: [number, number][]; ask: [number, number][] } {
  const deep = d.deep;
  if (!deep || !deep.length) return { bid, ask };
  // Latest deep snapshot at or before this one.
  let lo = 0;
  let hi = deep.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (deep.time[m] <= time) lo = m + 1;
    else hi = m;
  }
  const k = lo - 1;
  if (k < 0) return { bid, ask };
  const lowBid = bid.length ? bid[bid.length - 1][0] : base;
  const highAsk = ask.length ? ask[ask.length - 1][0] : base + 1;
  const best = bid.length ? bid[0][0] : base;
  // Rows of several ticks list as one level at the row's price nearest the market.
  const rows: [number, number, number][] = [];
  deepRows(deep, k, (p, n, v) => rows.push([p, n, v]));
  for (let j = rows.length - 1; j >= 0; j--) {
    const [p0, n, v] = rows[j];
    const p = p0 + n - 1;
    if (p < lowBid && p <= best) bid.push([p, v]);
  }
  for (const [p, n, v] of rows) if (p > highAsk && p > best) ask.push([rowAt === "high" ? p + n - 1 : p, v]);
  return { bid, ask };
}
