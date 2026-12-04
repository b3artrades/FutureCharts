/**
 * Enhancements: options added to every indicator that has a length setting.
 *
 * - Signal line: a moving average of the indicator's main line.
 * - Adaptive length: the chosen length setting changes bar by bar, driven by
 *   - Volatility: short ATR / long ATR (faster or slower when volatile),
 *   - Autocorrelation: Ehlers' dominant cycle from his autocorrelation periodogram,
 *   - Auto-optimizer: Trend Architect's design. Five pipelines around the base length
 *     score their own signals (0-3 by the favorable move in ATR tiers within N bars or
 *     before their next signal); the length is a blend weighted by avg score³ × count.
 *
 * Adaptive lengths work on any indicator without changing it: the indicator runs at a
 * grid of fixed lengths, and each bar blends the two grid outputs either side of the
 * target length (in log-length). That approximates a true variable-length version.
 * Per-bar colors and markers come from the nearest grid length.
 *
 * Everything is causal: optimizer scores count only from the bar their outcome is known.
 */
import * as ta from "./ta";
import type { BarSeries } from "../data/barSeries";
import type { ComputeContext, IndicatorDef, InputDef, Inputs, Marker, Output, PlotDef } from "./types";

export const ENH = "enh_";
export const isEnhInput = (id: string) => id.startsWith(ENH);

/**
 * Whether a setting is shown for these values (see InputDef.when). A condition only counts
 * while the setting it depends on is shown itself.
 */
export function shownFor(d: InputDef, values: Inputs, all: InputDef[]): boolean {
  if (!d.when) return true;
  const conds = Array.isArray(d.when) ? d.when : [d.when];
  return conds.some((c) => {
    if (!c.in.includes(values[c.id] as string | boolean)) return false;
    const dep = all.find((x) => x.id === c.id);
    return !dep || shownFor(dep, values, all);
  });
}

const OFF = "Off";
const VOL = "Volatility";
const AC = "Autocorrelation (dominant cycle)";
const AO = "Auto-optimizer";
const MODES = [OFF, VOL, AC, AO];
const SIG_TYPES = ["EMA", "SMA", "WMA", "HMA", "SMMA (RMA)"];
const AO_SIGNALS = ["Direction turns", "Signal line crosses", "Price crosses the line"];
const SIGNAL_PLOT = "enh_sig";

const SKIP_CATEGORIES = new Set(["Order flow", "Order book", "Volume profile", "Levels & sessions", "Patterns"]);
const SKIP_IDS = new Set(["adr", "volume-candles"]);

const isLength = (i: InputDef) => i.type === "int" && (/^(length|len|period)$/i.test(i.id) || /(^| )(length|period)( |$)/i.test(i.label));

/** Length inputs an indicator's Enhancements can adapt, or null if it doesn't get Enhancements. */
function lengthInputs(def: IndicatorDef): InputDef[] | null {
  if (!def.enh?.force && (SKIP_CATEGORIES.has(def.category) || SKIP_IDS.has(def.id))) return null;
  if (def.ownScale || def.strip || def.visibleRange) return null;
  if (!mainPlots(def).length) return null;
  const lens = def.enh?.lengths ? def.inputs.filter((i) => def.enh!.lengths!.includes(i.id)) : def.inputs.filter(isLength);
  return lens.length ? lens : null;
}

const TOGETHER = "All lengths together";

const mainPlots = (def: IndicatorDef): PlotDef[] => (def.plots ?? []).filter((p) => p.display !== "none" && !p.noLegend && p.id !== SIGNAL_PLOT);

/**
 * The plot a signal line follows by default: the declared one, else a plot named "main",
 * else a band's middle line, else the first visible line that isn't itself a signal or
 * trigger line. Histograms, columns, areas and hidden helper plots are skipped (MACD's
 * signal follows the MACD line, not the histogram; CCO's the consensus line).
 */
export function defaultMainPlot(def: IndicatorDef, plots: PlotDef[]): PlotDef {
  const byId = (id: string) => plots.find((p) => p.id === id);
  const declared = def.enh?.main ? byId(def.enh.main) : undefined;
  if (declared) return declared;
  const main = byId("main");
  if (main && !main.hidden) return main;
  const middle = plots.find((p) => !p.hidden && /^(basis|mid|middle|center|median)$/i.test(p.id));
  if (middle) return middle;
  const isLine = (p: PlotDef) => !p.style || p.style === "line" || p.style === "step";
  const isSignal = (p: PlotDef) => /signal|trigger/i.test(p.id) || /signal|trigger/i.test(p.label);
  return plots.find((p) => !p.hidden && isLine(p) && !isSignal(p)) ?? plots.find((p) => !p.hidden) ?? plots[0];
}

/** Labels shown in a select, unique (duplicates get their id). */
function labelsOf<T extends { id: string; label: string }>(xs: T[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const x of xs) {
    const dup = xs.filter((y) => y.label === x.label).length > 1;
    out.set(dup ? `${x.label} (${x.id})` : x.label, x.id);
  }
  return out;
}

const G = "Enhancements";
const when = (id: string, ...is: (string | boolean)[]) => ({ id, in: is });

/** The indicator with Enhancements added (inputs, a signal line plot, wrapped compute), or the same def. */
export function enhance(def: IndicatorDef): IndicatorDef {
  const lens = lengthInputs(def);
  if (!lens) return def;
  const lenLabels = labelsOf(lens);
  const defLen = lens.find((l) => l.id === "length") ?? lens[0];
  const defLenLabel = def.enh?.together && lens.length > 1 ? TOGETHER : [...lenLabels].find(([, id]) => id === defLen.id)![0];
  const scale = def.enh?.scale;
  const plots = mainPlots(def);
  const plotLabels = labelsOf(plots);
  const mainDefault = defaultMainPlot(def, plots);
  const mainDefaultLabel = [...plotLabels].find(([, id]) => id === mainDefault.id)![0];
  const allModes = [VOL, AC, AO];
  const inputs: InputDef[] = [
    { id: "enh_mode", label: "Adaptive length", type: "select", default: OFF, options: MODES, group: G, tooltip: "Changes the length setting bar by bar.\nVolatility: shorter (or longer) when recent volatility is high.\nAutocorrelation: follows the market's dominant cycle (Ehlers' autocorrelation periodogram).\nAuto-optimizer: tests lengths around yours and leans toward the one whose signals worked best recently.\nThe indicator runs at several fixed lengths and blends the two either side of the target each bar, which closely approximates a variable-length version." },
    ...(lens.length > 1
      ? [{ id: "enh_len", label: "Length to adapt", type: "select" as const, default: defLenLabel, options: [TOGETHER, ...lenLabels.keys()], group: G, when: when("enh_mode", ...allModes), tooltip: "Which length setting adapts. All lengths together: every length is scaled by the same factor, keeping their ratios (in Autocorrelation mode the shortest one follows the cycle)." }]
      : []),
    // Volatility
    { id: "enh_vDir", label: "When volatile", type: "select", default: "Faster (shorter length)", options: ["Faster (shorter length)", "Slower (longer length)"], group: G, when: when("enh_mode", VOL) },
    { id: "enh_vShort", label: "Short ATR length", type: "int", default: 10, min: 2, max: 500, group: G, when: when("enh_mode", VOL) },
    { id: "enh_vLong", label: "Long ATR length", type: "int", default: 100, min: 5, max: 5000, group: G, when: when("enh_mode", VOL) },
    { id: "enh_vSens", label: "Sensitivity", type: "float", default: 1, min: 0.1, max: 4, step: 0.1, group: G, when: when("enh_mode", VOL), tooltip: "Length = base ÷ (short ATR ÷ long ATR) ^ sensitivity (× for Slower). 1 = proportional." },
    { id: "enh_vMin", label: "Shortest (× base)", type: "float", default: 0.5, min: 0.1, max: 1, step: 0.05, group: G, when: when("enh_mode", VOL) },
    { id: "enh_vMax", label: "Longest (× base)", type: "float", default: 2, min: 1, max: 5, step: 0.1, group: G, when: when("enh_mode", VOL) },
    // Autocorrelation
    { id: "enh_acMult", label: scale || lens.length > 1 ? "Shortest length = dominant cycle ×" : "Length = dominant cycle ×", type: "float", default: 1, min: 0.05, max: 4, step: 0.05, group: G, when: when("enh_mode", AC), tooltip: "Ehlers' dominant cycle (10-48 bars) times this. 1 = one full cycle, 0.5 = half a cycle (common for oscillators). When several lengths adapt together, the shortest follows the cycle and the others keep their ratios. The base length setting isn't used in this mode." },
    // Auto-optimizer
    { id: "enh_aoSpread", label: "Length spread %", type: "float", default: 25, min: 5, max: 45, step: 2.5, group: G, when: when("enh_mode", AO), tooltip: "Five lengths are tested: base × (1 − 2s, 1 − s, 1, 1 + s, 1 + 2s). 25% with a base of 20 tests 10 / 15 / 20 / 25 / 30." },
    { id: "enh_aoSig", label: "Signals scored", type: "select", default: AO_SIGNALS[0], options: AO_SIGNALS, group: G, when: when("enh_mode", AO), tooltip: "What counts as a signal for each tested length.\nDirection turns: the main line changes direction (up → long, down → short).\nSignal line crosses: the main line crosses its signal line (uses the signal line type and length below).\nPrice crosses the line: close crosses the main line (for lines on the price chart)." },
    { id: "enh_aoBars", label: "Bars to reach target", type: "int", default: 7, min: 1, max: 200, group: G, when: when("enh_mode", AO), tooltip: "A signal is scored on the best favorable move within this many bars, or until that length's next signal, whichever comes first." },
    { id: "enh_aoT1", label: "Tier 1 (× ATR) = 1 point", type: "float", default: 0.5, min: 0.05, max: 10, step: 0.05, group: G, when: when("enh_mode", AO) },
    { id: "enh_aoT2", label: "Tier 2 (× ATR) = 2 points", type: "float", default: 1, min: 0.05, max: 10, step: 0.05, group: G, when: when("enh_mode", AO) },
    { id: "enh_aoT3", label: "Tier 3 (× ATR) = 3 points", type: "float", default: 1.5, min: 0.05, max: 10, step: 0.05, group: G, when: when("enh_mode", AO) },
    { id: "enh_aoLook", label: "Signals remembered per length", type: "int", default: 20, min: 3, max: 500, group: G, when: when("enh_mode", AO) },
    { id: "enh_aoRamp", label: "Full weight after (signals)", type: "int", default: 5, min: 1, max: 100, group: G, when: when("enh_mode", AO), tooltip: "A length with fewer scored signals than this gets proportionally less weight, so a lucky first signal can't dominate. Weight = average score³ × signals." },
    // "enh_main" (was "enh_of", which defaulted to the first plot: a histogram or hidden helper on some).
    ...(plots.length > 1 ? [{ id: "enh_main", label: "Main line", type: "select" as const, default: mainDefaultLabel, options: [...plotLabels.keys()], group: G, tooltip: "The line the signal line follows and the auto-optimizer scores." }] : []),
    // Signal line
    { id: "enh_sig", label: "Signal line", type: "bool", default: false, group: G },
    { id: "enh_sigType", label: "Signal line type", type: "select", default: "EMA", options: SIG_TYPES, group: G, when: [when("enh_sig", true), when("enh_aoSig", AO_SIGNALS[1])] },
    { id: "enh_sigLen", label: "Signal line length", type: "int", default: 9, min: 1, max: 1000, group: G, when: [when("enh_sig", true), when("enh_aoSig", AO_SIGNALS[1])] },
  ];
  const sigPlot: PlotDef = { id: SIGNAL_PLOT, label: "Signal line", color: "#FF6D00" };

  return {
    ...def,
    inputs: [...def.inputs, ...inputs],
    plots: [...(def.plots ?? []), sigPlot],
    compute(ctx: ComputeContext, inp: Inputs): Output | Promise<Output> {
      const mode = String(inp.enh_mode ?? OFF);
      const sigOn = inp.enh_sig === true;
      if (mode === OFF && !sigOn) return def.compute(ctx, inp);
      const mainId = plotLabels.get(String(inp.enh_main ?? "")) ?? mainDefault.id;
      const finish = (o: Output, status?: string): Output => {
        const r = sigOn ? withSignal(o, mainId, inp) : { ...o };
        if (status) r.status = status;
        return r;
      };
      if (mode === OFF) return then(def.compute(ctx, inp), (o) => finish(o));

      // Everything below works in factors of the current settings: factor 1 = the lengths as set.
      const together = lens.length > 1 && String(inp.enh_len) === TOGETHER;
      const affected = together ? lens : [lens.find((l) => l.id === (lenLabels.get(String(inp.enh_len ?? "")) ?? defLen.id))!];
      const clampLen = (d: InputDef, v: number) => Math.min(d.max ?? 100000, Math.max(Math.max(d.min ?? 1, 1), v));
      const orig = affected.map((d) => clampLen(d, Number(inp[d.id])));
      const isScale = !!scale && affected.length === 1 && affected[0].id === scale.input;
      // Length in bars that the dominant cycle drives: the shortest one.
      const refBars = isScale ? (scale!.shortest * orig[0]) / 100 : Math.min(...orig);
      const acMult = Number(inp.enh_acMult);
      let fs: number[];
      if (mode === VOL) fs = geomGrid(Number(inp.enh_vMin), Number(inp.enh_vMax), 5);
      else if (mode === AC) fs = geomGrid((10 * acMult) / refBars, (48 * acMult) / refBars, 5);
      else {
        const sp = Number(inp.enh_aoSpread) / 100;
        fs = [-2, -1, 0, 1, 2].map((k) => 1 + k * sp);
      }
      // One run per distinct set of rounded lengths; its factor is what the first length really got.
      const seen = new Map<string, { f: number; vals: number[] }>();
      for (const f of fs) {
        const vals = affected.map((d, k) => clampLen(d, Math.round(orig[k] * f)));
        const key = vals.join(",");
        if (!seen.has(key)) seen.set(key, { f: vals[0] / orig[0], vals });
      }
      const runsDef = [...seen.values()].sort((a, z) => a.f - z.f);
      const grid = runsDef.map((r) => r.f);
      const runs = runsDef.map((r) => def.compute(ctx, { ...inp, ...Object.fromEntries(affected.map((d, k) => [d.id, r.vals[k]])) }));
      return thenAll(runs, (outs) => {
        const n = ctx.n;
        let target: Float64Array;
        if (mode === VOL) target = volTarget(ctx, 1, inp);
        else if (mode === AC) target = Float64Array.from(dominantCycle(ctx.bars, ctx.source("close")), (dc) => (dc === dc ? (dc * acMult) / refBars : NaN));
        else target = optimizerTarget(ctx, outs, grid, mainId, 1, inp);
        for (let i = 0; i < n; i++) if (!(target[i] === target[i])) target[i] = mode === AC ? Math.sqrt(grid[0] * grid[grid.length - 1]) : 1;
        const out = blend(outs, grid, target, n);
        const f = target[n - 1];
        let status: string | undefined;
        if (f === f) {
          const len = orig[0] * f;
          status = together || isScale ? `×${f.toFixed(2)}` : `len ${len < 10 ? len.toFixed(1) : Math.round(len)}`;
        }
        return finish(out, status);
      });
    },
  };
}

// ---------------------------------------------------------------- plumbing

function then(r: Output | Promise<Output>, f: (o: Output) => Output): Output | Promise<Output> {
  return r instanceof Promise ? r.then(f) : f(r);
}

function thenAll(rs: (Output | Promise<Output>)[], f: (os: Output[]) => Output): Output | Promise<Output> {
  return rs.some((r) => r instanceof Promise) ? Promise.all(rs).then(f) : f(rs as Output[]);
}

function geomGrid(a: number, b: number, k: number): number[] {
  if (!(b > a)) return [a];
  return Array.from({ length: k }, (_, j) => a * Math.pow(b / a, j / (k - 1)));
}

/** Signal line on the main plot. */
function withSignal(o: Output, mainId: string, inp: Inputs): Output {
  const main = o.plots?.[mainId];
  if (!main) return o;
  const sig = ta.ma(String(inp.enh_sigType), main, Math.max(1, Number(inp.enh_sigLen)));
  return { ...o, plots: { ...o.plots, [SIGNAL_PLOT]: sig } };
}

// ---------------------------------------------------------------- blending

/**
 * Per bar, blends the grid outputs either side of the target length (log scale).
 * Plots and gradient levels are interpolated; per-bar colors and markers come from the
 * nearest grid length; everything else (drawings, levels, breaks) from the grid length
 * nearest the last bar's target.
 */
function blend(outs: Output[], grid: number[], target: Float64Array, n: number): Output {
  const P = grid.length;
  const lg = grid.map(Math.log);
  const j0 = new Int32Array(n);
  const fr = new Float64Array(n);
  const near = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const L = Math.log(Math.min(grid[P - 1], Math.max(grid[0], target[i])));
    let j = 0;
    while (j < P - 2 && lg[j + 1] < L) j++;
    const f = P > 1 ? Math.max(0, Math.min(1, (L - lg[j]) / (lg[j + 1] - lg[j] || 1))) : 0;
    j0[i] = j;
    fr[i] = f;
    near[i] = P > 1 && f >= 0.5 ? j + 1 : j;
  }
  const ref = outs[near[n - 1] ?? 0];
  // Bars by grid segment, so the hot loops index plain typed arrays.
  const segBars: number[][] = Array.from({ length: Math.max(1, P - 1) }, () => []);
  for (let i = 0; i < n; i++) segBars[j0[i]].push(i);
  const lerp = (arrs: (Float64Array | undefined)[]): Float64Array | undefined => {
    if (!arrs.some(Boolean)) return undefined;
    const len = Math.max(...arrs.map((a) => a?.length ?? 0));
    const out = new Float64Array(len).fill(NaN);
    for (let j = 0; j < segBars.length; j++) {
      const A = arrs[j];
      const Bq = P > 1 ? arrs[j + 1] : A;
      const idx = segBars[j];
      for (let q = 0; q < idx.length; q++) {
        const i = idx[q];
        if (i >= len) break;
        const f = fr[i];
        const a = A ? A[i] : NaN;
        const b = Bq ? Bq[i] : NaN;
        out[i] = a === a && b === b ? a + (b - a) * f : f >= 0.5 ? (b === b ? b : a) : a === a ? a : b;
      }
    }
    // Arrays longer than the bars (projections) follow the last bar's blend.
    if (len > n && n > 0) {
      const j = j0[n - 1];
      const f = fr[n - 1];
      for (let i = n; i < len; i++) {
        const a = arrs[j]?.[i] ?? NaN;
        const b = P > 1 ? (arrs[j + 1]?.[i] ?? NaN) : a;
        out[i] = a === a && b === b ? a + (b - a) * f : a === a ? a : b;
      }
    }
    return out;
  };
  const pick = <T>(arrs: (T[] | undefined)[]): T[] | undefined => {
    if (!arrs.some(Boolean)) return undefined;
    const len = Math.max(...arrs.map((a) => a?.length ?? 0));
    const out = new Array<T>(len);
    for (let i = 0; i < len; i++) {
      const src = arrs[near[i < n ? i : n - 1]];
      out[i] = (src && i < src.length ? src[i] : null) as T;
    }
    return out;
  };
  const out: Output = { ...ref };
  const keys = new Set(outs.flatMap((o) => Object.keys(o.plots ?? {})));
  if (keys.size) {
    out.plots = {};
    for (const k of keys) out.plots[k] = lerp(outs.map((o) => o.plots?.[k]))!;
  }
  const ckeys = new Set(outs.flatMap((o) => Object.keys(o.colors ?? {})));
  if (ckeys.size) {
    out.colors = {};
    for (const k of ckeys) out.colors[k] = pick(outs.map((o) => o.colors?.[k]))!;
  }
  const fkeys = new Set(outs.flatMap((o) => Object.keys(o.fillColors ?? {}).map(Number)));
  if (fkeys.size) {
    out.fillColors = {};
    for (const k of fkeys) out.fillColors[k] = pick(outs.map((o) => o.fillColors?.[k]))!;
  }
  if (ref.fillGradients) {
    out.fillGradients = {};
    for (const [k, g] of Object.entries(ref.fillGradients)) {
      const gs = outs.map((o) => o.fillGradients?.[Number(k)]);
      out.fillGradients[Number(k)] = {
        ...g,
        top: g.top instanceof Float64Array ? lerp(gs.map((x) => x?.top as Float64Array | undefined))! : g.top,
        bottom: g.bottom instanceof Float64Array ? lerp(gs.map((x) => x?.bottom as Float64Array | undefined))! : g.bottom,
        topColor: Array.isArray(g.topColor) ? pick(gs.map((x) => x?.topColor as (string | null)[] | undefined))! : g.topColor,
      };
    }
  }
  for (const k of ["barColors", "background", "priceBackground"] as const) {
    const p = pick(outs.map((o) => o[k]));
    if (p) out[k] = p;
  }
  if (outs.some((o) => o.markers?.length)) {
    const ms: Marker[] = [];
    outs.forEach((o, p) => {
      for (const m of o.markers ?? []) if (near[Math.min(Math.max(0, m.i), n - 1)] === p) ms.push(m);
    });
    out.markers = ms;
  }
  return out;
}

// ---------------------------------------------------------------- volatility

function volTarget(ctx: ComputeContext, base: number, inp: Inputs): Float64Array {
  const tr = ta.trueRange(ctx.source("high"), ctx.source("low"), ctx.source("close"));
  const s = ta.rma(tr, Number(inp.enh_vShort));
  const l = ta.rma(tr, Number(inp.enh_vLong));
  const sens = Number(inp.enh_vSens) * (String(inp.enh_vDir).startsWith("Faster") ? -1 : 1);
  const lo = base * Number(inp.enh_vMin);
  const hi = base * Number(inp.enh_vMax);
  return Float64Array.from(s, (v, i) => {
    const r = v / l[i];
    return r > 0 && isFinite(r) ? Math.min(hi, Math.max(lo, base * Math.pow(r, sens))) : NaN;
  });
}

// ---------------------------------------------------------------- auto-optimizer

/**
 * Effective length per bar. Each grid length's signals are scored 0-3 by the best favorable
 * move (high − entry for longs, entry − low for shorts) in ATR(14) tiers, within N bars or
 * until that length's next signal, ending early at tier 3. A score counts from the bar it's
 * final. Weight per length = (average of its last M scores)³ × count, ramped below R signals.
 */
function optimizerTarget(ctx: ComputeContext, outs: Output[], grid: number[], mainId: string, base: number, inp: Inputs): Float64Array {
  const n = ctx.n;
  const h = ctx.source("high");
  const l = ctx.source("low");
  const c = ctx.source("close");
  const atr = ta.rma(ta.trueRange(h, l, c), 14);
  const N = Number(inp.enh_aoBars);
  const T = [Number(inp.enh_aoT1), Number(inp.enh_aoT2), Number(inp.enh_aoT3)];
  const look = Number(inp.enh_aoLook);
  const ramp = Number(inp.enh_aoRamp);
  const kind = String(inp.enh_aoSig);
  // Finalized scores per grid length, in the order they become known.
  const events = grid.map((_, p) => {
    const m = outs[p].plots?.[mainId];
    const ev: { f: number; s: number }[] = [];
    if (!m) return ev;
    const sigs = signalsOf(m, c, kind, inp);
    for (let q = 0; q < sigs.length; q++) {
      const { i, dir } = sigs[q];
      const a = atr[i];
      if (!(a > 0)) continue;
      const next = q + 1 < sigs.length ? sigs[q + 1].i : n;
      const end = Math.min(i + N, next);
      let best = 0;
      let k = i + 1;
      let done = false;
      for (; k < n && k <= end; k++) {
        const fav = dir > 0 ? h[k] - c[i] : c[i] - l[k];
        while (best < 3 && fav >= T[best] * a) best++;
        if (best >= 3 || k === end) {
          done = true;
          break;
        }
      }
      if (done) ev.push({ f: k, s: best });
    }
    return ev;
  });
  const out = new Float64Array(n);
  const ptr = new Int32Array(grid.length);
  const rings = grid.map(() => [] as number[]);
  const sums = new Float64Array(grid.length);
  for (let t = 0; t < n; t++) {
    let sw = 0;
    let swl = 0;
    for (let p = 0; p < grid.length; p++) {
      const ev = events[p];
      while (ptr[p] < ev.length && ev[ptr[p]].f <= t) {
        const s = ev[ptr[p]++].s;
        rings[p].push(s);
        sums[p] += s;
        if (rings[p].length > look) sums[p] -= rings[p].shift()!;
      }
      const cnt = rings[p].length;
      if (!cnt) continue;
      const mean = sums[p] / cnt;
      const w = mean * mean * mean * cnt * Math.min(1, cnt / ramp);
      sw += w;
      swl += w * grid[p];
    }
    out[t] = sw > 0 ? swl / sw : base;
  }
  return out;
}

function signalsOf(m: Float64Array, c: Float64Array, kind: string, inp: Inputs): { i: number; dir: number }[] {
  const out: { i: number; dir: number }[] = [];
  const mode = kind.startsWith("Signal") ? 1 : kind.startsWith("Price") ? 2 : 0;
  const s = mode === 1 ? ta.ma(String(inp.enh_sigType ?? "EMA"), m, Math.max(1, Number(inp.enh_sigLen ?? 9))) : m;
  let last = 0;
  for (let i = 1; i < m.length; i++) {
    const v = mode === 1 ? m[i] - s[i] : mode === 2 ? c[i] - m[i] : m[i] - m[i - 1];
    if (!(v === v) || v === 0) continue;
    const sgn = v > 0 ? 1 : -1;
    if (last !== 0 && sgn !== last) out.push({ i, dir: sgn });
    last = sgn;
  }
  return out;
}

// ---------------------------------------------------------------- dominant cycle

/**
 * Ehlers' autocorrelation periodogram (Cycle Analytics for Traders, ch. 8): high-pass 48 +
 * SuperSmoother 10, Pearson autocorrelation (3-bar average) at lags 0-48, DFT power for
 * periods 10-48 smoothed 0.2 / 0.8, normalized by a decaying peak, and the dominant cycle is
 * the power-weighted average of periods with at least half the peak power.
 * Cached per bar series: only bars after the last closed one are recomputed.
 */
const MINP = 10;
const MAXP = 48;
const NP = MAXP - MINP + 1;
const COS = new Float64Array(NP * (MAXP + 1));
const SIN = new Float64Array(NP * (MAXP + 1));
for (let p = 0; p < NP; p++)
  for (let k = 0; k <= MAXP; k++) {
    COS[p * (MAXP + 1) + k] = Math.cos((2 * Math.PI * k) / (p + MINP));
    SIN[p * (MAXP + 1) + k] = Math.sin((2 * Math.PI * k) / (p + MINP));
  }

interface DcState {
  t0: number;
  /** Bars whose values are final (all but the last, still forming bar). */
  closed: number;
  hp: Float64Array;
  filt: Float64Array;
  dc: Float64Array;
  /** Smoothed power and peak after bar closed - 1. */
  r: Float64Array;
  maxPwr: number;
}
const dcCache = new WeakMap<BarSeries, DcState>();

export function dominantCycle(bars: BarSeries, close: Float64Array): Float64Array {
  const n = close.length;
  const t0 = n ? bars.time[0] : NaN;
  let st = dcCache.get(bars);
  if (!st || st.t0 !== t0 || st.closed > n) {
    st = { t0, closed: 0, hp: new Float64Array(0), filt: new Float64Array(0), dc: new Float64Array(0), r: new Float64Array(NP), maxPwr: 0 };
    dcCache.set(bars, st);
  }
  if (st.hp.length < n) {
    const grow = (a: Float64Array) => {
      const b = new Float64Array(Math.max(n, Math.ceil(n * 1.25)));
      b.set(a);
      return b;
    };
    st.hp = grow(st.hp);
    st.filt = grow(st.filt);
    st.dc = grow(st.dc).fill(NaN, st.dc.length);
  }
  const { hp, filt, dc } = st;
  const a1 = (Math.cos((0.707 * 2 * Math.PI) / MAXP) + Math.sin((0.707 * 2 * Math.PI) / MAXP) - 1) / Math.cos((0.707 * 2 * Math.PI) / MAXP);
  const ea = Math.exp((-1.414 * Math.PI) / MINP);
  const c2 = 2 * ea * Math.cos((1.414 * Math.PI) / MINP);
  const c3 = -ea * ea;
  const c1 = 1 - c2 - c3;
  const corr = new Float64Array(MAXP + 1);
  // Recompute from the first non-final bar; the state after the last closed bar is kept.
  let r = st.r;
  let maxPwr = st.maxPwr;
  for (let i = st.closed; i < n; i++) {
    const cl = (k: number) => close[Math.max(0, i - k)];
    hp[i] = i < 2 ? 0 : (1 - a1 / 2) * (1 - a1 / 2) * (cl(0) - 2 * cl(1) + cl(2)) + 2 * (1 - a1) * hp[i - 1] - (1 - a1) * (1 - a1) * hp[i - 2];
    filt[i] = i < 2 ? 0 : (c1 * (hp[i] + hp[i - 1])) / 2 + c2 * filt[i - 1] + c3 * filt[i - 2];
    const rNext = new Float64Array(NP);
    let mx = 0.995 * maxPwr;
    let out = NaN;
    if (i >= MAXP + 3) {
      for (let lag = 0; lag <= MAXP; lag++) {
        let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
        for (let k = 0; k < 3; k++) {
          const X = filt[i - k];
          const Y = filt[i - lag - k];
          sx += X;
          sy += Y;
          sxx += X * X;
          syy += Y * Y;
          sxy += X * Y;
        }
        const d = (3 * sxx - sx * sx) * (3 * syy - sy * sy);
        corr[lag] = d > 0 ? (3 * sxy - sx * sy) / Math.sqrt(d) : 0;
      }
      for (let p = 0; p < NP; p++) {
        let cs = 0, sn = 0;
        const o = p * (MAXP + 1);
        for (let k = 3; k <= MAXP; k++) {
          cs += corr[k] * COS[o + k];
          sn += corr[k] * SIN[o + k];
        }
        const sq = cs * cs + sn * sn;
        rNext[p] = 0.2 * sq * sq + 0.8 * r[p];
        if (rNext[p] > mx) mx = rNext[p];
      }
      let spx = 0, sp = 0;
      for (let p = 0; p < NP; p++) {
        const pw = mx > 0 ? rNext[p] / mx : 0;
        if (pw >= 0.5) {
          spx += (p + MINP) * pw;
          sp += pw;
        }
      }
      out = sp > 0 ? Math.max(MINP, spx / sp) : NaN;
    } else rNext.set(r);
    dc[i] = out;
    if (i < n - 1) {
      // Bar i is final: carry its state forward.
      r = rNext;
      maxPwr = i >= MAXP + 3 ? mx : maxPwr;
      st.r = r;
      st.maxPwr = maxPwr;
      st.closed = i + 1;
    }
  }
  return dc.subarray(0, n);
}
