/**
 * Runs the indicators attached to one chart: holds their inputs and styles,
 * fetches any extra series they request, and recomputes them when data or
 * settings change. Live last-bar updates are throttled; a new bar recomputes
 * right away.
 */
import type { BarSeries } from "../data/barSeries";
import type { DepthBook } from "../data/depth";
import type { SymbolTrades } from "../data/tradeTape";
import type { SymbolSpec, Timeframe } from "../data/types";
import { footprintFor } from "../orderflow/footprint";
import { sessionInfo } from "./sessions";
import type { ComputeContext, IndicatorDef, Inputs, Output, SavedIndicator, StyleOverride } from "./types";

export interface Instance {
  uid: string;
  def: IndicatorDef;
  inputs: Inputs;
  styles: Record<string, StyleOverride>;
  visible: boolean;
  paneWeight: number;
  out: Output | null;
  error: string | null;
  /** Last compute duration and time (ms), used to throttle heavy indicators on live ticks. */
  costMs: number;
  /** Run counter: a background (async) result is dropped when a newer run started. */
  seq?: number;
  lastRun: number;
}

export type SeriesProvider = (symbol: string, tf: string) => Promise<BarSeries>;

const LIVE_THROTTLE_MS = 250;
let uidCounter = 0;
export const newUid = () => `ind${Date.now().toString(36)}${(uidCounter++).toString(36)}`;

export function defaultInputs(def: IndicatorDef): Inputs {
  const out: Inputs = {};
  for (const inp of def.inputs) out[inp.id] = inp.default;
  return out;
}

export class IndicatorEngine {
  readonly instances: Instance[] = [];
  private bars: BarSeries | null = null;
  private spec: SymbolSpec | null = null;
  private tf: Timeframe | null = null;
  private tz = "America/New_York";
  private extra = new Map<string, BarSeries>();
  private pending = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private visible = { from: 0, to: 0 };
  private visibleTimer: ReturnType<typeof setTimeout> | null = null;
  private trades: SymbolTrades | null = null;
  private depthBook: DepthBook | null = null;

  constructor(
    private readonly provider: SeriesProvider,
    private readonly onComputed: () => void,
  ) {}

  setContext(bars: BarSeries, spec: SymbolSpec, tf: Timeframe, tz: string): void {
    const changed = this.bars !== bars || this.spec?.symbol !== spec.symbol || this.tf?.id !== tf.id;
    this.bars = bars;
    this.spec = spec;
    this.tf = tf;
    this.tz = tz;
    if (changed) this.recomputeAll();
  }

  /** Forgets fetched extra series (the data source changed). */
  clearExtra(): void {
    this.extra.clear();
  }

  /** Order book data for book-based indicators (set before `setContext`). */
  setDepth(depth: DepthBook | null): void {
    this.depthBook = depth;
  }

  /** Trade tape for footprint-based indicators (set before `setContext`). */
  setTrades(trades: SymbolTrades | null): void {
    this.trades = trades;
  }

  setTimeZone(tz: string): void {
    this.tz = tz;
    this.recomputeAll();
  }

  add(def: IndicatorDef, saved?: Partial<SavedIndicator>): Instance {
    const inputs = { ...Object.fromEntries(def.inputs.map((i) => [i.id, i.default])), ...(saved?.inputs ?? {}) };
    const inst: Instance = {
      uid: saved?.uid ?? newUid(),
      def,
      inputs,
      styles: { ...(saved?.styles ?? {}) },
      visible: saved?.visible ?? true,
      paneWeight: saved?.paneWeight ?? 1,
      out: null,
      error: null,
      costMs: 0,
      lastRun: 0,
    };
    this.instances.push(inst);
    void this.run(inst);
    return inst;
  }

  remove(uid: string): void {
    const i = this.instances.findIndex((x) => x.uid === uid);
    if (i >= 0) this.instances.splice(i, 1);
  }

  get(uid: string): Instance | undefined {
    return this.instances.find((x) => x.uid === uid);
  }

  /** Applies new inputs (and styles) and recomputes. */
  update(uid: string, inputs: Inputs, styles: Record<string, StyleOverride>): void {
    const inst = this.get(uid);
    if (!inst) return;
    inst.inputs = { ...inputs };
    inst.styles = { ...styles };
    void this.run(inst);
  }

  recomputeAll(): void {
    for (const inst of this.instances) void this.run(inst);
  }

  /** The data an indicator would compute on right now (null before the chart has data). */
  context(): ComputeContext | null {
    return this.bars && this.spec && this.tf ? this.makeContext(this.bars, this.spec, this.tf) : null;
  }

  /** Recomputes the instances of one indicator (a Chartscript script was saved). */
  recomputeDef(defId: string): boolean {
    let any = false;
    for (const inst of this.instances) {
      if (inst.def.id !== defId) continue;
      any = true;
      void this.run(inst);
    }
    return any;
  }

  /** Recomputes indicators whose output colors come from the theme (after a theme change). */
  recomputeThemed(): void {
    for (const inst of this.instances) if (inst.def.themed) void this.run(inst);
  }

  /**
   * Called on live data updates. A new bar recomputes everything right away;
   * last-bar ticks recompute each indicator at most every 250 ms, or less often
   * for heavy ones (about 20% of the time spent computing, at most).
   */
  onData(appended: boolean): void {
    if (appended) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      this.recomputeAll();
      return;
    }
    this.stale = true;
    if (!this.timer && !this.livePaused) this.timer = setTimeout(() => this.liveTick(), LIVE_THROTTLE_MS);
  }

  private stale = false;
  private liveMinMs = LIVE_THROTTLE_MS;
  private livePaused = false;

  /** Minimum time between live recalculations (the active chart updates faster than the others). */
  setLiveRate(ms: number): void {
    this.liveMinMs = Math.max(LIVE_THROTTLE_MS, ms);
  }

  /**
   * Pauses live (forming-bar) recalculation while the latest bar is scrolled
   * off screen; resuming catches up at once. New bars still recalculate.
   */
  setLivePaused(paused: boolean): void {
    if (paused === this.livePaused) return;
    this.livePaused = paused;
    if (!paused && this.stale && !this.timer) this.timer = setTimeout(() => this.liveTick(), 0);
  }

  private liveTick(): void {
    this.timer = null;
    if (!this.stale || this.livePaused) return;
    const now = performance.now();
    let pending = false;
    for (const inst of this.instances) {
      const interval = Math.max(this.liveMinMs, inst.costMs * 5);
      if (now - inst.lastRun >= interval) void this.run(inst);
      else pending = true;
    }
    this.stale = pending;
    if (pending) this.timer = setTimeout(() => this.liveTick(), LIVE_THROTTLE_MS);
  }

  /** Visible bar range from the chart; visible-range indicators recompute shortly after it settles. */
  setVisible(from: number, to: number): void {
    if (from === this.visible.from && to === this.visible.to) return;
    this.visible = { from, to };
    if (!this.instances.some((x) => x.def.visibleRange)) return;
    if (this.visibleTimer) clearTimeout(this.visibleTimer);
    this.visibleTimer = setTimeout(() => {
      this.visibleTimer = null;
      for (const inst of this.instances) if (inst.def.visibleRange) void this.run(inst);
    }, 60);
  }

  serialize(): SavedIndicator[] {
    return this.instances.map((x) => ({
      uid: x.uid,
      id: x.def.id,
      inputs: { ...x.inputs },
      styles: { ...x.styles },
      visible: x.visible,
      paneWeight: x.paneWeight,
    }));
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  // ---------------------------------------------------------------- running

  private async run(inst: Instance): Promise<void> {
    const bars = this.bars;
    const spec = this.spec;
    const tf = this.tf;
    if (!bars || !spec || !tf) return;
    const reqs = inst.def.requests?.(inst.inputs, { symbol: spec.symbol, tf }) ?? [];
    const missing = reqs.filter((r) => !this.extra.has(`${r.symbol}|${r.tf}`));
    if (missing.length) {
      await Promise.all(missing.map((r) => this.fetch(r.symbol, r.tf)));
      if (!this.instances.includes(inst) || this.bars !== bars) return;
    }
    const ctx = this.makeContext(bars, spec, tf);
    const t0 = performance.now();
    const seq = (inst.seq = (inst.seq ?? 0) + 1);
    try {
      const res = inst.def.compute(ctx, inst.inputs);
      // Cost = time spent on the UI thread (background work doesn't count).
      inst.costMs = performance.now() - t0;
      if (res instanceof Promise) {
        const out = await res;
        // A newer run (new settings, new data) replaced this one meanwhile.
        if (seq !== inst.seq || !this.instances.includes(inst) || this.bars !== bars) return;
        inst.out = out;
      } else inst.out = res;
      inst.error = null;
      inst.lastRun = performance.now();
    } catch (e) {
      inst.out = null;
      inst.error = e instanceof Error ? e.message : String(e);
      console.error(`Indicator ${inst.def.name} failed:`, e);
    }
    this.onComputed();
  }

  private async fetch(symbol: string, tf: string): Promise<void> {
    const key = `${symbol}|${tf}`;
    if (this.pending.has(key)) {
      while (this.pending.has(key)) await new Promise((r) => setTimeout(r, 20));
      return;
    }
    this.pending.add(key);
    try {
      this.extra.set(key, await this.provider(symbol, tf));
    } catch (e) {
      console.error(`Could not load ${key}`, e);
    } finally {
      this.pending.delete(key);
    }
  }

  private makeContext(bars: BarSeries, spec: SymbolSpec, tf: Timeframe): ComputeContext {
    const n = bars.length;
    const cache = new Map<string, Float64Array>();
    const extra = this.extra;
    const trades = this.trades;
    const depth = this.depthBook;
    return {
      bars,
      n,
      spec,
      tf,
      tz: this.tz,
      source(name: string): Float64Array {
        const hit = cache.get(name);
        if (hit) return hit;
        let out: Float64Array;
        const { open: o, high: h, low: l, close: c } = bars;
        switch (name) {
          case "open":
            out = o.subarray(0, n);
            break;
          case "high":
            out = h.subarray(0, n);
            break;
          case "low":
            out = l.subarray(0, n);
            break;
          case "volume":
            out = bars.volume.subarray(0, n);
            break;
          case "hl2":
            out = new Float64Array(n);
            for (let i = 0; i < n; i++) out[i] = (h[i] + l[i]) / 2;
            break;
          case "hlc3":
            out = new Float64Array(n);
            for (let i = 0; i < n; i++) out[i] = (h[i] + l[i] + c[i]) / 3;
            break;
          case "ohlc4":
            out = new Float64Array(n);
            for (let i = 0; i < n; i++) out[i] = (o[i] + h[i] + l[i] + c[i]) / 4;
            break;
          case "hlcc4":
            out = new Float64Array(n);
            for (let i = 0; i < n; i++) out[i] = (h[i] + l[i] + 2 * c[i]) / 4;
            break;
          default:
            out = c.subarray(0, n);
        }
        cache.set(name, out);
        return out;
      },
      sessions: () => sessionInfo(bars),
      visible: { from: Math.max(0, Math.min(this.visible.from, n - 1)), to: Math.max(0, Math.min(this.visible.to, n - 1)) },
      series: (symbol: string, tfId: string) => extra.get(`${symbol}|${tfId}`) ?? null,
      depth: () => depth,
      footprint: () => (trades && n ? footprintFor(bars, trades, tf.nonTime ? 0 : tf.seconds) : null),
    };
  }
}

export const SOURCES = ["close", "open", "high", "low", "hl2", "hlc3", "ohlc4", "hlcc4"];
