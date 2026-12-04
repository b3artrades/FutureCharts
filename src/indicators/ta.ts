/**
 * Technical-analysis building blocks on Float64Array series, following Pine
 * Script semantics: NaN during warm-up, EMA/RMA seeded with an SMA, and
 * population standard deviation (as ta.stdev).
 */
export type Series = Float64Array;

export const na = (n: number): Series => new Float64Array(n).fill(NaN);
export const isNum = (v: number) => v === v; // !NaN, fast

export function sma(src: Series, len: number): Series {
  const n = src.length;
  const out = na(n);
  let sum = 0;
  let bad = 0;
  for (let i = 0; i < n; i++) {
    const v = src[i];
    if (isNum(v)) sum += v;
    else bad++;
    if (i >= len) {
      const o = src[i - len];
      if (isNum(o)) sum -= o;
      else bad--;
    }
    if (i >= len - 1 && bad === 0) out[i] = sum / len;
  }
  return out;
}

/** Exponential average with smoothing factor `alpha`, seeded by an SMA of the first `len` values. */
function expAvg(src: Series, len: number, alpha: number): Series {
  const n = src.length;
  const out = na(n);
  let prev = NaN;
  let seedSum = 0;
  let seedCount = 0;
  for (let i = 0; i < n; i++) {
    const v = src[i];
    if (!isNum(v)) {
      if (isNum(prev)) out[i] = prev;
      continue;
    }
    if (!isNum(prev)) {
      seedSum += v;
      seedCount++;
      if (seedCount === len) {
        prev = seedSum / len;
        out[i] = prev;
      }
      continue;
    }
    prev = alpha * v + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}

export const ema = (src: Series, len: number) => expAvg(src, len, 2 / (len + 1));
/** Wilder's smoothing (ta.rma). */
export const rma = (src: Series, len: number) => expAvg(src, len, 1 / len);

export function wma(src: Series, len: number): Series {
  const n = src.length;
  const out = na(n);
  const denom = (len * (len + 1)) / 2;
  for (let i = len - 1; i < n; i++) {
    let s = 0;
    let ok = true;
    for (let k = 0; k < len; k++) {
      const v = src[i - k];
      if (!isNum(v)) {
        ok = false;
        break;
      }
      s += v * (len - k);
    }
    if (ok) out[i] = s / denom;
  }
  return out;
}

export function vwma(src: Series, vol: Series, len: number): Series {
  const pv = new Float64Array(src.length);
  for (let i = 0; i < src.length; i++) pv[i] = src[i] * vol[i];
  const a = sma(pv, len);
  const b = sma(vol, len);
  const out = na(src.length);
  for (let i = 0; i < src.length; i++) if (b[i] > 0) out[i] = a[i] / b[i];
  return out;
}

export function alma(src: Series, len: number, offset = 0.85, sigma = 6): Series {
  const n = src.length;
  const out = na(n);
  const m = offset * (len - 1);
  const s = len / sigma;
  const w = new Float64Array(len);
  let norm = 0;
  for (let k = 0; k < len; k++) {
    w[k] = Math.exp(-((k - m) ** 2) / (2 * s * s));
    norm += w[k];
  }
  for (let i = len - 1; i < n; i++) {
    let sum = 0;
    let ok = true;
    for (let k = 0; k < len; k++) {
      const v = src[i - (len - 1) + k];
      if (!isNum(v)) {
        ok = false;
        break;
      }
      sum += v * w[k];
    }
    if (ok) out[i] = sum / norm;
  }
  return out;
}

/** Population standard deviation over `len` bars (ta.stdev). */
export function stdev(src: Series, len: number): Series {
  const n = src.length;
  const out = na(n);
  const mean = sma(src, len);
  for (let i = len - 1; i < n; i++) {
    const m = mean[i];
    if (!isNum(m)) continue;
    let s = 0;
    for (let k = 0; k < len; k++) {
      const d = src[i - k] - m;
      s += d * d;
    }
    out[i] = Math.sqrt(s / len);
  }
  return out;
}

/** Rolling max/min in O(n) with a monotonic deque (NaN values are skipped). */
function rollingExtreme(src: Series, len: number, max: boolean): Series {
  const n = src.length;
  const out = na(n);
  const dq = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < n; i++) {
    const v = src[i];
    if (v === v) {
      while (tail > head && (max ? src[dq[tail - 1]] <= v : src[dq[tail - 1]] >= v)) tail--;
      dq[tail++] = i;
    }
    while (tail > head && dq[head] <= i - len) head++;
    if (i >= len - 1 && tail > head) out[i] = src[dq[head]];
  }
  return out;
}

export const highest = (src: Series, len: number) => rollingExtreme(src, len, true);
export const lowest = (src: Series, len: number) => rollingExtreme(src, len, false);

export function change(src: Series, len = 1): Series {
  const out = na(src.length);
  for (let i = len; i < src.length; i++) out[i] = src[i] - src[i - len];
  return out;
}

export function trueRange(h: Series, l: Series, c: Series): Series {
  const n = h.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (i === 0) out[i] = h[i] - l[i];
    else out[i] = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  }
  return out;
}

export const atr = (h: Series, l: Series, c: Series, len: number) => rma(trueRange(h, l, c), len);

export function rsi(src: Series, len: number): Series {
  const n = src.length;
  const up = na(n);
  const dn = na(n);
  for (let i = 1; i < n; i++) {
    const d = src[i] - src[i - 1];
    if (!isNum(d)) continue;
    up[i] = Math.max(d, 0);
    dn[i] = Math.max(-d, 0);
  }
  const u = rma(up, len);
  const d = rma(dn, len);
  const out = na(n);
  for (let i = 0; i < n; i++) {
    if (!isNum(u[i]) || !isNum(d[i])) continue;
    out[i] = d[i] === 0 ? 100 : u[i] === 0 ? 0 : 100 - 100 / (1 + u[i] / d[i]);
  }
  return out;
}

/** ta.stoch: 100 * (src - lowest(low)) / (highest(high) - lowest(low)). */
export function stoch(src: Series, h: Series, l: Series, len: number): Series {
  const hh = highest(h, len);
  const ll = lowest(l, len);
  const out = na(src.length);
  for (let i = 0; i < src.length; i++) {
    const r = hh[i] - ll[i];
    if (isNum(r)) out[i] = r === 0 ? 50 : (100 * (src[i] - ll[i])) / r;
  }
  return out;
}

export function sub(a: Series, b: Series): Series {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] - b[i];
  return out;
}

export function add(a: Series, b: Series): Series {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] + b[i];
  return out;
}

export function scale(a: Series, k: number): Series {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] * k;
  return out;
}

/** Moving average by name, for indicators with an MA-type input. */
export function ma(type: string, src: Series, len: number, vol?: Series): Series {
  switch (type) {
    case "EMA":
      return ema(src, len);
    case "RMA":
    case "SMMA (RMA)":
      return rma(src, len);
    case "WMA":
      return wma(src, len);
    case "VWMA":
      return vol ? vwma(src, vol, len) : sma(src, len);
    case "HMA":
      return hma(src, len);
    case "DEMA":
      return dema(src, len);
    case "TEMA":
      return tema(src, len);
    case "ALMA":
      return alma(src, len);
    case "LSMA":
      return linreg(src, len);
    default:
      return sma(src, len);
  }
}

export const MA_TYPES = ["SMA", "EMA", "SMMA (RMA)", "WMA", "VWMA"];
export const MA_TYPES_EXT = [...MA_TYPES, "HMA", "DEMA", "TEMA", "ALMA", "LSMA"];

/** Mean of the last `len` finite values (ignores NaN), for things like average session range. */
export function meanOfLast(values: number[], len: number): number {
  const xs = values.slice(-len).filter(isNum);
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}

// ------------------------------------------------------------ batch 2 math

/** Rolling sum over `len` bars (NaN if any value in the window is NaN). */
export function sum(src: Series, len: number): Series {
  return scale(sma(src, len), len);
}

/** Mean absolute deviation from the SMA (ta.dev). */
export function dev(src: Series, len: number): Series {
  const n = src.length;
  const m = sma(src, len);
  const out = na(n);
  for (let i = len - 1; i < n; i++) {
    if (m[i] !== m[i]) continue;
    let s = 0;
    for (let k = 0; k < len; k++) s += Math.abs(src[i - k] - m[i]);
    out[i] = s / len;
  }
  return out;
}

export function hma(src: Series, len: number): Series {
  const half = wma(src, Math.max(1, Math.floor(len / 2)));
  const full = wma(src, len);
  const diff = new Float64Array(src.length);
  for (let i = 0; i < src.length; i++) diff[i] = 2 * half[i] - full[i];
  return wma(diff, Math.max(1, Math.round(Math.sqrt(len))));
}

export function dema(src: Series, len: number): Series {
  const e1 = ema(src, len);
  const e2 = ema(e1, len);
  const out = new Float64Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = 2 * e1[i] - e2[i];
  return out;
}

export function tema(src: Series, len: number): Series {
  const e1 = ema(src, len);
  const e2 = ema(e1, len);
  const e3 = ema(e2, len);
  const out = new Float64Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = 3 * (e1[i] - e2[i]) + e3[i];
  return out;
}

/** Kaufman's Adaptive Moving Average. */
export function kama(src: Series, len: number, fast = 2, slow = 30): Series {
  const n = src.length;
  const out = na(n);
  const fsc = 2 / (fast + 1);
  const ssc = 2 / (slow + 1);
  let prev = NaN;
  for (let i = len; i < n; i++) {
    let noise = 0;
    for (let k = 0; k < len; k++) noise += Math.abs(src[i - k] - src[i - k - 1]);
    const er = noise === 0 ? 0 : Math.abs(src[i] - src[i - len]) / noise;
    const sc = (er * (fsc - ssc) + ssc) ** 2;
    prev = prev !== prev ? src[i] : prev + sc * (src[i] - prev);
    out[i] = prev;
  }
  return out;
}

/** McGinley Dynamic (seeded with an EMA, as TradingView). */
export function mcginley(src: Series, len: number): Series {
  const n = src.length;
  const seed = ema(src, len);
  const out = na(n);
  let prev = NaN;
  for (let i = 0; i < n; i++) {
    if (prev !== prev) {
      prev = seed[i];
    } else {
      prev = prev + (src[i] - prev) / (len * Math.pow(src[i] / prev, 4));
    }
    out[i] = prev;
  }
  return out;
}

/** ta.linreg: least-squares line over `len` bars, evaluated `offset` bars back from the end. */
export function linreg(src: Series, len: number, offset = 0): Series {
  const n = src.length;
  const out = na(n);
  const sx = ((len - 1) * len) / 2;
  const sxx = ((len - 1) * len * (2 * len - 1)) / 6;
  const denom = len * sxx - sx * sx;
  for (let i = len - 1; i < n; i++) {
    let sy = 0;
    let sxy = 0;
    let ok = true;
    for (let k = 0; k < len; k++) {
      const v = src[i - len + 1 + k];
      if (v !== v) {
        ok = false;
        break;
      }
      sy += v;
      sxy += k * v;
    }
    if (!ok) continue;
    const slope = denom === 0 ? 0 : (len * sxy - sx * sy) / denom;
    const intercept = (sy - slope * sx) / len;
    out[i] = intercept + slope * (len - 1 - offset);
  }
  return out;
}

export function median(src: Series, len: number): Series {
  const n = src.length;
  const out = na(n);
  const buf: number[] = [];
  for (let i = len - 1; i < n; i++) {
    buf.length = 0;
    for (let k = 0; k < len; k++) buf.push(src[i - k]);
    if (buf.some((v) => v !== v)) continue;
    buf.sort((a, b) => a - b);
    out[i] = len % 2 ? buf[(len - 1) / 2] : (buf[len / 2 - 1] + buf[len / 2]) / 2;
  }
  return out;
}

export function zlema(src: Series, len: number): Series {
  const lag = Math.floor((len - 1) / 2);
  const adj = na(src.length);
  for (let i = lag; i < src.length; i++) adj[i] = src[i] + (src[i] - src[i - lag]);
  return ema(adj, len);
}

/** Tillson T3. */
export function t3(src: Series, len: number, v = 0.7): Series {
  const gd = (x: Series) => {
    const e1 = ema(x, len);
    const e2 = ema(e1, len);
    const out = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) out[i] = e1[i] * (1 + v) - e2[i] * v;
    return out;
  };
  return gd(gd(gd(src)));
}

/** Ehlers' Fractal Adaptive Moving Average. */
export function frama(src: Series, h: Series, l: Series, len: number): Series {
  const n = src.length;
  const L = len % 2 ? len + 1 : len;
  const half = L / 2;
  const out = na(n);
  let prev = NaN;
  for (let i = L - 1; i < n; i++) {
    const range = (a: number, b: number) => {
      let hi = -Infinity;
      let lo = Infinity;
      for (let k = a; k <= b; k++) {
        if (h[i - k] > hi) hi = h[i - k];
        if (l[i - k] < lo) lo = l[i - k];
      }
      return (hi - lo) / (b - a + 1);
    };
    const n1 = range(0, half - 1);
    const n2 = range(half, L - 1);
    const n3 = range(0, L - 1);
    let d = 1;
    if (n1 > 0 && n2 > 0 && n3 > 0) d = (Math.log(n1 + n2) - Math.log(n3)) / Math.LN2;
    const alpha = Math.min(1, Math.max(0.01, Math.exp(-4.6 * (d - 1))));
    prev = prev !== prev ? src[i] : alpha * src[i] + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}

/** Chande Momentum Oscillator. */
export function cmo(src: Series, len: number): Series {
  const n = src.length;
  const up = na(n);
  const dn = na(n);
  for (let i = 1; i < n; i++) {
    const d = src[i] - src[i - 1];
    up[i] = d > 0 ? d : 0;
    dn[i] = d < 0 ? -d : 0;
  }
  const su = sum(up, len);
  const sd = sum(dn, len);
  const out = na(n);
  for (let i = 0; i < n; i++) {
    const t = su[i] + sd[i];
    if (t === t) out[i] = t === 0 ? 0 : (100 * (su[i] - sd[i])) / t;
  }
  return out;
}

/** VIDYA: EMA whose speed scales with |CMO|. */
export function vidya(src: Series, len: number, cmoLen = 9): Series {
  const c = cmo(src, cmoLen);
  const a = 2 / (len + 1);
  const out = na(src.length);
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    if (c[i] !== c[i]) continue;
    const k = (a * Math.abs(c[i])) / 100;
    prev = prev !== prev ? src[i] : k * src[i] + (1 - k) * prev;
    out[i] = prev;
  }
  return out;
}

/** Rolling Pearson correlation. */
export function correlation(a: Series, b: Series, len: number): Series {
  const n = a.length;
  const out = na(n);
  for (let i = len - 1; i < n; i++) {
    let sa = 0;
    let sb = 0;
    let saa = 0;
    let sbb = 0;
    let sab = 0;
    let ok = true;
    for (let k = 0; k < len; k++) {
      const x = a[i - k];
      const y = b[i - k];
      if (x !== x || y !== y) {
        ok = false;
        break;
      }
      sa += x;
      sb += y;
      saa += x * x;
      sbb += y * y;
      sab += x * y;
    }
    if (!ok) continue;
    const cov = sab - (sa * sb) / len;
    const va = saa - (sa * sa) / len;
    const vb = sbb - (sb * sb) / len;
    out[i] = va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : 0;
  }
  return out;
}

/** ta.percentrank: % of the previous `len` values that are <= the current value. */
export function percentrank(src: Series, len: number): Series {
  const n = src.length;
  const out = na(n);
  for (let i = len; i < n; i++) {
    let c = 0;
    for (let k = 1; k <= len; k++) if (src[i - k] <= src[i]) c++;
    out[i] = (100 * c) / len;
  }
  return out;
}

/** ta.swma: symmetric 4-bar weighted average (1,2,2,1)/6. */
export function swma(src: Series): Series {
  const out = na(src.length);
  for (let i = 3; i < src.length; i++) out[i] = (src[i - 3] + 2 * src[i - 2] + 2 * src[i - 1] + src[i]) / 6;
  return out;
}

/** ta.tsi: double-smoothed momentum ratio in -1..1. */
export function tsi(src: Series, short: number, long: number): Series {
  const pc = change(src);
  const apc = new Float64Array(pc.length);
  for (let i = 0; i < pc.length; i++) apc[i] = Math.abs(pc[i]);
  const num = ema(ema(pc, long), short);
  const den = ema(ema(apc, long), short);
  const out = na(src.length);
  for (let i = 0; i < src.length; i++) if (den[i] > 0) out[i] = num[i] / den[i];
  return out;
}

export function roc(src: Series, len: number): Series {
  const out = na(src.length);
  for (let i = len; i < src.length; i++) out[i] = (100 * (src[i] - src[i - len])) / src[i - len];
  return out;
}

export function cci(src: Series, len: number): Series {
  const m = sma(src, len);
  const d = dev(src, len);
  const out = na(src.length);
  for (let i = 0; i < src.length; i++) if (d[i] > 0) out[i] = (src[i] - m[i]) / (0.015 * d[i]);
  return out;
}

/** Bars since the highest (or lowest) value within the last `len + 1` bars (0 = current bar). */
export function barsSinceExtreme(src: Series, len: number, highest: boolean): Series {
  const out = na(src.length);
  for (let i = len; i < src.length; i++) {
    let best = src[i];
    let at = 0;
    for (let k = 1; k <= len; k++) {
      const v = src[i - k];
      if (highest ? v > best : v < best) {
        best = v;
        at = k;
      }
    }
    out[i] = at;
  }
  return out;
}

export interface Pivot {
  /** Bar of the pivot itself. */
  i: number;
  value: number;
}

/** Swing pivots: a bar higher (or lower) than `left` bars before and `right` bars after. */
export function pivots(src: Series, left: number, right: number, high: boolean): Pivot[] {
  const out: Pivot[] = [];
  for (let i = left; i < src.length - right; i++) {
    const v = src[i];
    if (v !== v) continue;
    let ok = true;
    for (let k = 1; k <= left && ok; k++) if (high ? src[i - k] >= v : src[i - k] <= v) ok = false;
    for (let k = 1; k <= right && ok; k++) if (high ? src[i + k] > v : src[i + k] < v) ok = false;
    if (ok) out.push({ i, value: v });
  }
  return out;
}

/** Shifts a series right by `k` bars (value at i = src[i - k]). */
export function shift(src: Series, k: number): Series {
  const out = na(src.length);
  for (let i = Math.max(0, k); i < src.length; i++) out[i] = src[i - k];
  return out;
}
