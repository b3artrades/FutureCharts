/// <reference lib="webworker" />
/**
 * Background thread for CVD Zones Heatmap columns: builds a batch of columns
 * and sends them back packed (one Float32Array of values plus per-column
 * fields), so the UI thread never runs the heavy first build.
 */
import { buildColumn, type BarArrays, type ColumnParams, type PackedEntries } from "./cvdColumns";

interface Job {
  id: number;
  idx: number[];
  P: ColumnParams;
  A: BarArrays;
  E: PackedEntries;
}

self.onmessage = (e: MessageEvent<Job>) => {
  const { id, idx, P, A, E } = e.data;
  const k = idx.length;
  const lo = new Float64Array(k);
  const step = new Float64Array(k);
  const n = new Int32Array(k);
  const peak = new Float64Array(k);
  const hi = new Float64Array(k);
  const low = new Float64Array(k);
  const ok = new Uint8Array(k);
  const off = new Int32Array(k + 1);
  const parts: Float32Array[] = [];
  let total = 0;
  idx.forEach((bi, j) => {
    const c = buildColumn(bi, P, A, E);
    off[j] = total;
    if (!c) return;
    ok[j] = 1;
    lo[j] = c.lo;
    step[j] = c.step;
    n[j] = c.n;
    peak[j] = c.peak;
    hi[j] = c.hi;
    low[j] = c.low;
    parts.push(c.v);
    total += c.v.length;
  });
  off[k] = total;
  const values = new Float32Array(total);
  let p = 0;
  for (const v of parts) {
    values.set(v, p);
    p += v.length;
  }
  (self as unknown as Worker).postMessage({ id, lo, step, n, peak, hi, low, ok, off, values }, [lo.buffer, step.buffer, n.buffer, peak.buffer, hi.buffer, low.buffer, ok.buffer, off.buffer, values.buffer]);
};
