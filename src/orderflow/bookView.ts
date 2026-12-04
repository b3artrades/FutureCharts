/**
 * The DOM's order book: levels grouped into price buckets, and the book imbalance.
 * Prices are in ticks throughout.
 */

export type Side = [number, number][];

export interface Book {
  /** [price in ticks, size], best first. */
  bid: Side;
  ask: Side;
}

/**
 * The bucket sizes offered for a price, in price units: 10 / 25 / 50 for prices in the
 * tens of thousands (BTC, NQ), scaled by powers of ten elsewhere (ES and ETH 1 / 2.5 / 5,
 * SOL 0.1 / 0.25 / 0.5), so each is a similar share of price.
 */
export function bucketSizes(price: number, tick: number): number[] {
  const e = Number.isFinite(price) && price > 0 ? Math.floor(Math.log10(price)) - 3 : 0;
  const unit = 10 ** e;
  const out: number[] = [];
  for (const m of [1, 2.5, 5]) {
    // Whole ticks, at least one; skip sizes that round to one already offered.
    const ticks = Math.max(1, Math.round((m * unit) / tick));
    if (!out.some((x) => Math.round(x / tick) === ticks)) out.push(ticks * tick);
  }
  return out;
}

/** Bucket size in ticks for a price size (at least one tick). */
export const stepTicks = (size: number, tick: number) => Math.max(1, Math.round(size / tick));

/**
 * Groups a book into buckets of `step` ticks: bids round down and asks up, so the best bid
 * and best ask buckets never meet. Empty buckets are left out. Best first.
 */
export function groupBook(book: Book, step: number): Book {
  if (step <= 1) return { bid: book.bid.filter(([, q]) => q > 0), ask: book.ask.filter(([, q]) => q > 0) };
  const sum = (side: Side, round: (x: number) => number, desc: boolean): Side => {
    const m = new Map<number, number>();
    for (const [p, q] of side) {
      if (!(q > 0)) continue;
      const b = round(p / step) * step;
      m.set(b, (m.get(b) ?? 0) + q);
    }
    return [...m].sort((a, z) => (desc ? z[0] - a[0] : a[0] - z[0]));
  };
  return { bid: sum(book.bid, Math.floor, true), ask: sum(book.ask, Math.ceil, false) };
}

export interface Imbalance {
  /** (bid − ask) / (bid + ask) within the band: +1 all bids, −1 all asks. */
  value: number;
  bid: number;
  ask: number;
  /** The band: this many ticks each side of the mid price. */
  band: number;
}

/**
 * Order book imbalance over a common depth band: the resting size within the same distance
 * of the mid price on both sides. The band is `bandTicks`, narrowed to how far the book
 * reaches on its shorter side, so both sides are measured over the same distance.
 */
export function imbalance(book: Book, bandTicks: number): Imbalance | null {
  if (!book.bid.length || !book.ask.length) return null;
  const bb = book.bid[0][0];
  const ba = book.ask[0][0];
  const mid = (bb + ba) / 2;
  const reachB = mid - book.bid[book.bid.length - 1][0];
  const reachA = book.ask[book.ask.length - 1][0] - mid;
  const band = Math.max(0.5, Math.min(bandTicks, reachB, reachA));
  let bid = 0;
  let ask = 0;
  for (const [p, q] of book.bid) {
    if (mid - p > band) break;
    bid += q;
  }
  for (const [p, q] of book.ask) {
    if (p - mid > band) break;
    ask += q;
  }
  const tot = bid + ask;
  return { value: tot > 0 ? (bid - ask) / tot : 0, bid, ask, band };
}

/** Median of positive sizes (0 when none). */
export function medianSize(sides: Side[]): number {
  const v: number[] = [];
  for (const s of sides) for (const [, q] of s) if (q > 0) v.push(q);
  if (!v.length) return 0;
  v.sort((a, z) => a - z);
  return v[v.length >> 1];
}
