/**
 * Volume-at-price profiles built from lower-timeframe bars (the way
 * TradingView builds them): each small bar's volume is spread evenly across
 * the price rows it traded through.
 */
import type { BarSeries } from "../data/barSeries";

export interface ProfileData {
  low: number;
  rowSize: number;
  volume: Float64Array;
  buy: Float64Array;
  poc: number;
  vah: number;
  val: number;
  total: number;
}

export interface RowSpec {
  mode: "Number of rows" | "Ticks per row";
  value: number;
}

/** Profile of `ltf` bars from index a to b inclusive. */
export function buildProfile(ltf: BarSeries, a: number, b: number, tick: number, rows: RowSpec, vaPercent = 70): ProfileData | null {
  if (b < a || a < 0) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = a; i <= b; i++) {
    if (ltf.low[i] < lo) lo = ltf.low[i];
    if (ltf.high[i] > hi) hi = ltf.high[i];
  }
  if (!isFinite(lo) || !isFinite(hi)) return null;
  let rowSize: number;
  if (rows.mode === "Ticks per row") rowSize = Math.max(1, Math.round(rows.value)) * tick;
  else rowSize = Math.max(tick, Math.ceil((hi - lo + tick) / Math.max(1, rows.value) / tick) * tick);
  const base = Math.floor(lo / rowSize) * rowSize;
  const count = Math.max(1, Math.floor((hi - base) / rowSize) + 1);
  const volume = new Float64Array(count);
  const buy = new Float64Array(count);
  let total = 0;
  for (let i = a; i <= b; i++) {
    const v = ltf.volume[i];
    if (!(v > 0)) continue;
    const bv = ltf.buyVolume[i];
    const l = ltf.low[i];
    const h = ltf.high[i];
    const r0 = Math.min(count - 1, Math.max(0, Math.floor((l - base) / rowSize + 1e-9)));
    const r1 = Math.min(count - 1, Math.max(0, Math.floor((h - base) / rowSize + 1e-9)));
    const span = r1 - r0 + 1;
    for (let r = r0; r <= r1; r++) {
      volume[r] += v / span;
      buy[r] += bv / span;
    }
    total += v;
  }
  const { poc, vah, val } = valueArea(volume, vaPercent);
  return { low: base, rowSize, volume, buy, poc, vah, val, total };
}

/** POC row and value-area rows, expanding from the POC toward the larger neighbor. */
export function valueArea(volume: Float64Array, vaPercent: number): { poc: number; vah: number; val: number } {
  let poc = 0;
  let total = 0;
  for (let r = 0; r < volume.length; r++) {
    total += volume[r];
    if (volume[r] > volume[poc]) poc = r;
  }
  let up = poc;
  let dn = poc;
  let inVa = volume[poc];
  const target = (total * vaPercent) / 100;
  while (inVa < target && (up < volume.length - 1 || dn > 0)) {
    const above = up < volume.length - 1 ? volume[up + 1] : -1;
    const below = dn > 0 ? volume[dn - 1] : -1;
    if (above >= below) inVa += volume[++up];
    else inVa += volume[--dn];
  }
  return { poc, vah: up, val: dn };
}

/** Lower timeframe to build profiles from for a chart timeframe. */
export function profileTimeframe(chartTfSeconds: number): string {
  return chartTfSeconds <= 60 ? "1s" : "1m";
}
