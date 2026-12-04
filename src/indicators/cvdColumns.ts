/**
 * One CVD Zones Heatmap column (the Pine per-bar column block), as a pure
 * function on plain arrays so it runs the same on the UI thread and in the
 * background worker (cvdColumns.worker.ts).
 */
export interface ColumnParams {
  period: number;
  totalBins: number;
  cap: number;
  focusSpan: boolean;
  focusBars: number;
  rangePadPct: number;
  minSpanPct: number;
  fixedGrid: boolean;
  decayRate: number;
  spreadRows: number;
  peakClipPct: number;
  tick: number;
  threshPct: number;
}

/** Chart bars (up to the column being built) and each bar's minimum row size. */
export interface BarArrays {
  H: Float64Array;
  L: Float64Array;
  C: Float64Array;
  V: Float64Array;
  minRow: Float64Array;
}

/** Volume placement per bar from `base` on: bar k's entries are off[k-base]..off[k-base+1] (empty = bar level). */
export interface PackedEntries {
  base: number;
  off: Int32Array;
  p: Float64Array;
  b: Float64Array;
  s: Float64Array;
}

export interface Column {
  lo: number;
  step: number;
  n: number;
  v: Float32Array;
  peak: number;
  hi: number;
  low: number;
}

export interface ColumnDetail extends Column {
  disp: Float64Array;
  buy: Float64Array;
  sell: Float64Array;
}

const EPS = 1e-9;

function splitVol(h: number, l: number, c: number, v: number): [number, number] {
  const rng = h - l;
  const bF = rng > 0 ? (c - l) / rng : 0.5;
  const sF = rng > 0 ? (h - c) / rng : 0.5;
  return [v * bF, v * sF];
}

function highest(a: Float64Array, i: number, len: number): number {
  let m = -Infinity;
  for (let k = Math.max(0, i - len + 1); k <= i; k++) if (a[k] > m) m = a[k];
  return m;
}

function lowest(a: Float64Array, i: number, len: number): number {
  let m = Infinity;
  for (let k = Math.max(0, i - len + 1); k <= i; k++) if (a[k] < m) m = a[k];
  return m;
}

export function buildColumn(bi: number, P: ColumnParams, A: BarArrays, E: PackedEntries): ColumnDetail | null {
  const { H, L, C, V } = A;
  const period = P.period;
  const fullHi = highest(H, bi, period);
  const fullLo = lowest(L, bi, period);
  let rngHi = fullHi;
  let rngLo = fullLo;
  if (P.focusSpan) {
    const focusLen = Math.min(P.focusBars, period);
    const focHi = highest(H, bi, focusLen);
    const focLo = lowest(L, bi, focusLen);
    const pad = ((focHi - focLo) * P.rangePadPct) / 100;
    let spanHi = focHi + pad;
    let spanLo = focLo - pad;
    const minSpan = ((fullHi - fullLo) * P.minSpanPct) / 100;
    if (P.minSpanPct > 0 && spanHi - spanLo < minSpan) {
      const mid = (spanHi + spanLo) / 2;
      spanHi = mid + minSpan / 2;
      spanLo = mid - minSpan / 2;
      if (spanHi > fullHi) {
        spanLo -= spanHi - fullHi;
        spanHi = fullHi;
      }
      if (spanLo < fullLo) {
        spanHi += fullLo - spanLo;
        spanLo = fullLo;
      }
    }
    rngHi = spanHi;
    rngLo = spanLo;
  }
  if (!(rngHi > rngLo)) return null;
  const minRow = A.minRow[bi];
  let binStep: number;
  let binLo: number;
  let nBins: number;
  if (P.fixedGrid) {
    const base = Math.max(P.tick, minRow);
    const raw = (rngHi - rngLo) / P.totalBins;
    binStep = raw <= base ? base : base * Math.pow(2, Math.ceil(Math.log(raw / base) / Math.log(2) - EPS));
    binLo = Math.floor(rngLo / binStep + EPS) * binStep;
    nBins = Math.min(P.cap, Math.floor((rngHi - binLo) / binStep + EPS) + 1);
  } else {
    binStep = Math.max((rngHi - rngLo) / P.totalBins, minRow);
    binLo = rngLo;
    nBins = Math.min(P.cap, Math.max(1, Math.ceil((rngHi - rngLo) / binStep - EPS)));
  }
  const binIdx = (price: number): number => {
    const raw = binStep > 0 ? Math.floor((price - binLo) / binStep) : 0;
    if (P.focusSpan && (raw < 0 || raw > nBins - 1)) return -1;
    return Math.max(0, Math.min(nBins - 1, raw));
  };
  let maxAbsNet = 0;
  for (let k = 0; k < period && bi - k >= 0; k++) {
    const j = bi - k;
    const [bK, sK] = splitVol(H[j], L[j], C[j], V[j]);
    maxAbsNet = Math.max(maxAbsNet, Math.abs(bK - sK));
  }
  const threshAbs = maxAbsNet * (P.threshPct / 100);
  const buyBins = new Float64Array(nBins);
  const sellBins = new Float64Array(nBins);
  let w = 1;
  for (let k = 0; k < period && bi - k >= 0; k++) {
    const j = bi - k;
    const [bV, sV] = splitVol(H[j], L[j], C[j], V[j]);
    if (Math.abs(bV - sV) >= threshAbs) {
      const e0 = j >= E.base && j - E.base + 1 < E.off.length ? E.off[j - E.base] : 0;
      const e1 = j >= E.base && j - E.base + 1 < E.off.length ? E.off[j - E.base + 1] : 0;
      if (e1 > e0) {
        for (let q = e0; q < e1; q++) {
          const idx = binIdx(E.p[q]);
          if (idx < 0) continue;
          buyBins[idx] += E.b[q] * w;
          sellBins[idx] += E.s[q] * w;
        }
      } else {
        const idx = binIdx((H[j] + L[j] + C[j]) / 3);
        if (idx >= 0) {
          buyBins[idx] += bV * w;
          sellBins[idx] += sV * w;
        }
      }
    }
    w *= P.decayRate;
  }
  const disp = new Float64Array(nBins);
  for (let q = 0; q < nBins; q++) disp[q] = buyBins[q] + sellBins[q];
  const vals = new Float32Array(nBins);
  const spread = P.spreadRows;
  if (spread > 0 && nBins > 1) {
    const reach = Math.ceil(spread);
    for (let q = 0; q < nBins; q++) {
      let acc = 0;
      let wSum = 0;
      for (let d = -reach; d <= reach; d++) {
        const jj = q + d;
        if (jj < 0 || jj >= nBins) continue;
        const ww = Math.max(0, 1 - Math.abs(d) / (spread + 1));
        acc += disp[jj] * ww;
        wSum += ww;
      }
      vals[q] = wSum > 0 ? acc / wSum : 0;
    }
  } else vals.set(disp);
  let peak = 0;
  if (P.peakClipPct >= 100) {
    for (let q = 0; q < nBins; q++) peak = Math.max(peak, vals[q]);
  } else {
    const filled = Array.from(vals).filter((v) => v > 0);
    if (filled.length) {
      filled.sort((a, z) => a - z);
      peak = filled[Math.floor((P.peakClipPct / 100) * (filled.length - 1))];
    }
  }
  return { lo: binLo, step: binStep, n: nBins, v: vals, peak, hi: H[bi], low: L[bi], disp, buy: buyBins, sell: sellBins };
}
