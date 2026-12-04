/**
 * Runs Chartscript scripts in a background worker for the charts.
 *
 * - Sends each chart's bars once, then only what changed (the live bar, new bars).
 * - Runs one script at a time; identical waiting requests share one run.
 * - Stops the worker when a run takes too long (an endless loop), starts a fresh one, and
 *   refuses to run that version of the script again until it's edited.
 */
import type { BarSeries } from "../data/barSeries";
import type { ComputeContext } from "../indicators/types";
import type { Footprint } from "../orderflow/footprint";
import { scaledSize } from "../data/tradeTape";
import ScriptWorker from "./worker?worker";
import { chartTheme } from "../chart/theme";
import { type Column, type DataPatch, type FootprintPack, type RunRequest, type RunResponse, type ScriptError, type ScriptMeta, type ScriptOutput } from "./protocol";
import { neededColumns } from "./runtime";

/** A run that takes longer than this is stopped. */
export const RUN_TIMEOUT_MS = 4000;

export interface RunResult {
  meta: ScriptMeta;
  out: ScriptOutput;
  logs: string[];
  ms: number;
  bars: number;
}

export class ScriptRunError extends Error {
  constructor(
    readonly error: ScriptError,
    readonly logs: string[],
  ) {
    super(error.line ? `Line ${error.line}: ${error.message}` : error.message);
  }
}

export interface RunReport {
  scriptId: string;
  version: string;
  ok: boolean;
  error?: ScriptError;
  logs: string[];
  ms: number;
  bars: number;
  symbol: string;
  tf: string;
}

interface Job {
  req: RunRequest;
  key: string;
  scriptId: string;
  promise: Promise<RunResult>;
  resolve: (r: RunResult) => void;
  reject: (e: unknown) => void;
  bars: number;
  symbol: string;
  tf: string;
  ctx: ComputeContext;
  code: string;
  /** Worker generation the patch was made for (a replaced worker has none of the data). */
  gen: number;
}

/** What the worker holds for a dataset. */
interface Sent {
  n: number;
  t0: number;
  cols: Set<Column>;
  fp: Footprint | null;
  fpFirst: number;
}

export class ScriptHost {
  private worker: Worker | null = null;
  private readonly queue: Job[] = [];
  private running: Job | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private jobSeq = 0;
  private readonly keys = new WeakMap<BarSeries, number>();
  private keySeq = 0;
  private readonly sent = new Map<number, Sent>();
  private gen = 0;
  /** Versions that were stopped for taking too long. */
  private readonly stopped = new Set<string>();
  private readonly listeners = new Set<(r: RunReport) => void>();

  /** Every finished run (the editor shows the latest for the script it has open). */
  onReport(fn: (r: RunReport) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  run(scriptId: string, code: string, version: string, ctx: ComputeContext, inputs: Record<string, unknown>): Promise<RunResult> {
    const symbol = ctx.spec.symbol;
    const tf = ctx.tf.label;
    if (this.stopped.has(version)) {
      const error: ScriptError = { kind: "timeout", message: `A run took longer than ${RUN_TIMEOUT_MS / 1000} s. Edit and save the script to run it again.` };
      return Promise.reject(new ScriptRunError(error, []));
    }
    let dsKey = this.keys.get(ctx.bars);
    if (dsKey === undefined) {
      dsKey = ++this.keySeq;
      this.keys.set(ctx.bars, dsKey);
    }
    const key = `${scriptId}|${version}|${dsKey}|${JSON.stringify(inputs)}`;
    // The same request is already waiting: share its run (it will see the newest data).
    const waiting = this.queue.find((j) => j.key === key);
    if (waiting) {
      waiting.req.data = this.patch(dsKey, ctx, code, waiting.gen === this.gen ? waiting.req.data : undefined);
      waiting.req.fp = footprintPack(ctx, code);
      waiting.ctx = ctx;
      waiting.bars = ctx.n;
      waiting.gen = this.gen;
      return waiting.promise;
    }
    let resolve!: (r: RunResult) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<RunResult>((a, b) => {
      resolve = a;
      reject = b;
    });
    const req: RunRequest = { type: "run", job: ++this.jobSeq, code, version, inputs, data: this.patch(dsKey, ctx, code), fp: footprintPack(ctx, code) };
    this.queue.push({ req, key, scriptId, promise, resolve, reject, bars: ctx.n, symbol, tf, ctx, code, gen: this.gen });
    this.pump();
    return promise;
  }

  /** Forget stopped versions and cached data (after the worker is replaced). */
  private restart(): void {
    this.worker?.terminate();
    this.worker = null;
    this.sent.clear();
    this.gen++;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new ScriptWorker();
    w.onmessage = (e: MessageEvent<RunResponse>) => this.finish(e.data);
    w.onerror = (e) => {
      e.preventDefault();
      const job = this.running;
      this.restart();
      if (job) this.fail(job, { kind: "runtime", message: e.message || "The script worker stopped." }, []);
    };
    this.worker = w;
    return w;
  }

  private pump(): void {
    if (this.running || !this.queue.length) return;
    const job = this.queue.shift()!;
    this.running = job;
    const w = this.ensureWorker();
    // The patch was made for a worker that has since been replaced: send everything again.
    if (job.gen !== this.gen) {
      job.req.data = this.patch(job.req.data.key, job.ctx, job.code);
      job.gen = this.gen;
    }
    const transfer = Object.values(job.req.data.cols).map((a) => a!.buffer as ArrayBuffer);
    const fp = job.req.fp;
    if (fp) for (const a of [fp.lo, fp.cnt, fp.off, fp.buy, fp.sell, fp.secOff, fp.secCnt, fp.secTime, fp.secVol, fp.secBuy, fp.secOpen, fp.secClose]) transfer.push(a.buffer as ArrayBuffer);
    w.postMessage(job.req, transfer);
    this.timer = setTimeout(() => {
      this.stopped.add(job.req.version);
      this.restart();
      this.fail(job, { kind: "timeout", message: `The script took longer than ${RUN_TIMEOUT_MS / 1000} s (an endless loop?). Edit and save it to run it again.` }, []);
    }, RUN_TIMEOUT_MS);
  }

  private finish(r: RunResponse): void {
    const job = this.running;
    if (!job || r.job !== job.req.job) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.running = null;
    if (r.ok) {
      job.resolve({ meta: r.meta, out: r.out, logs: r.logs, ms: r.ms, bars: job.bars });
      this.report(job, { ok: true, logs: r.logs, ms: r.ms });
    } else {
      job.reject(new ScriptRunError(r.error, r.logs));
      this.report(job, { ok: false, error: r.error, logs: r.logs, ms: r.ms });
    }
    this.pump();
  }

  private fail(job: Job, error: ScriptError, logs: string[]): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.running === job) this.running = null;
    job.reject(new ScriptRunError(error, logs));
    this.report(job, { ok: false, error, logs, ms: 0 });
    this.pump();
  }

  private report(job: Job, r: { ok: boolean; error?: ScriptError; logs: string[]; ms: number }): void {
    const rep: RunReport = { scriptId: job.scriptId, version: job.req.version, bars: job.bars, symbol: job.symbol, tf: job.tf, ...r };
    for (const fn of this.listeners) fn(rep);
  }

  /** Bars the worker doesn't have yet (or all of them). `prev`: a waiting patch to extend. */
  private patch(key: number, ctx: ComputeContext, code: string, prev?: DataPatch): DataPatch {
    const bars = ctx.bars;
    const n = ctx.n;
    const need = neededColumns(code);
    const fp = need.has("buy") || need.has("sell") || need.has("dHi") || need.has("dLo") ? ctx.footprint() : null;
    const s = this.sent.get(key);
    const t0 = n ? bars.time[0] : NaN;
    const fpFirst = fp?.firstBar ?? -1;
    let full = prev?.full || !s || s.t0 !== t0 || n < s.n || [...need].some((c) => !s.cols.has(c)) || (fp !== null && (fp !== s.fp || fpFirst !== s.fpFirst));
    const from = full ? 0 : Math.max(0, Math.min(prev ? prev.from : s!.n - 1, s!.n - 1));
    if (!full && from > n) full = true;
    const start = full ? 0 : from;
    const cols: DataPatch["cols"] = {};
    const slice = (a: ArrayLike<number>) => {
      const out = new Float64Array(n - start);
      for (let i = start; i < n; i++) out[i - start] = a[i];
      return out;
    };
    for (const c of need) {
      switch (c) {
        case "time":
        case "open":
        case "high":
        case "low":
        case "close":
        case "volume":
          cols[c] = slice(bars[c]);
          break;
        case "buy":
        case "sell":
        case "dHi":
        case "dLo": {
          const src = !fp ? null : c === "buy" ? fp.bvol : c === "sell" ? fp.svol : c === "dHi" ? fp.dMax : fp.dMin;
          const out = new Float64Array(n - start).fill(NaN);
          if (fp && src) for (let i = Math.max(start, 0); i < Math.min(n, fp.length); i++) if (fp.has(i)) out[i - start] = src[i];
          cols[c] = out;
          break;
        }
        case "rth":
        case "sid":
        case "etm": {
          const si = ctx.sessions();
          cols[c] = slice(c === "rth" ? si.rth : c === "sid" ? si.sessionId : si.etMinute);
          break;
        }
      }
    }
    this.sent.set(key, { n, t0, cols: full ? new Set(need) : new Set([...(s?.cols ?? []), ...need]), fp, fpFirst });
    return {
      key,
      n,
      from: start,
      full,
      cols,
      meta: {
        ticker: ctx.spec.symbol,
        exchange: ctx.spec.exchange,
        mintick: ctx.spec.tickSize,
        type: ctx.spec.kind === "crypto" ? "crypto" : ctx.spec.kind === "stock" ? "stock" : "futures",
        tfSeconds: ctx.tf.nonTime ? 0 : ctx.tf.seconds,
        tfLabel: ctx.tf.label,
        visFrom: ctx.visible.from,
        visTo: ctx.visible.to,
        fg: chartTheme().textStrong,
        bg: chartTheme().background,
        tz: ctx.tz,
      },
    };
  }
}

export const scriptHost = new ScriptHost();

/** How many recent bars of footprint a script asked for (`indicator(..., { footprintBars })`). */
export function footprintBarsOf(code: string): number {
  if (!/\bfootprint\./.test(code)) return 0;
  const m = /footprintBars\s*:\s*(\d+)/.exec(code);
  return Math.max(1, Math.min(1000, m ? Number(m[1]) : 30));
}

/** Footprint rows and 1-second buckets of the last bars, for scripts that use `footprint`. */
function footprintPack(ctx: ComputeContext, code: string): FootprintPack | undefined {
  const want = footprintBarsOf(code);
  if (!want) return undefined;
  const fp = ctx.footprint();
  if (!fp) return undefined;
  const n = ctx.n;
  const first = Math.max(0, n - want);
  const count = n - first;
  const lo = new Int32Array(count);
  const cnt = new Int32Array(count);
  const off = new Int32Array(count);
  const secOff = new Int32Array(count);
  const secCnt = new Int32Array(count);
  let rows = 0;
  for (let k = 0; k < count; k++) if (fp.has(first + k)) rows += fp.cnt[first + k];
  const buy = new Float64Array(rows);
  const sell = new Float64Array(rows);
  const st: number[] = [],
    sv: number[] = [],
    sb: number[] = [],
    so: number[] = [],
    sc: number[] = [];
  const tape = fp.tape;
  const scale = fp.trades.sizeScale;
  let at = 0;
  for (let k = 0; k < count; k++) {
    const i = first + k;
    secOff[k] = st.length;
    if (!fp.has(i)) continue;
    lo[k] = fp.lo[i];
    cnt[k] = fp.cnt[i];
    off[k] = at;
    for (let j = 0; j < fp.cnt[i]; j++) {
      buy[at + j] = fp.buy[fp.off[i] + j];
      sell[at + j] = fp.sell[fp.off[i] + j];
    }
    at += fp.cnt[i];
    // The bar's trades, in 1-second buckets.
    let sec = NaN;
    for (let t = fp.tFrom[i]; t < fp.tTo[i] && t < tape.length; t++) {
      const s = Math.floor(tape.time[t]);
      const size = scaledSize(tape.size[t], scale);
      const px = tape.priceTicks[t] * tape.tickSize;
      if (s !== sec) {
        sec = s;
        st.push(s);
        sv.push(0);
        sb.push(0);
        so.push(px);
        sc.push(px);
      }
      const q = sv.length - 1;
      sv[q] += size;
      sb[q] += tape.side[t] > 0 ? size : tape.side[t] === 0 ? size / 2 : 0;
      sc[q] = px;
    }
    secCnt[k] = st.length - secOff[k];
  }
  return {
    first,
    count,
    autoTicks: fp.autoTicks,
    tickSize: fp.tickSize,
    lo,
    cnt,
    off,
    buy,
    sell,
    secOff,
    secCnt,
    secTime: Float64Array.from(st),
    secVol: Float64Array.from(sv),
    secBuy: Float64Array.from(sb),
    secOpen: Float64Array.from(so),
    secClose: Float64Array.from(sc),
  };
}
