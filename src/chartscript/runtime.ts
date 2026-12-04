/**
 * The Chartscript API a script sees: data series, inputs, ta.*, colors and the drawing calls.
 * Runs inside the worker. `buildScope` makes a fresh scope for one run; the script's top-level
 * code is called with it and fills `result`.
 */
import * as T from "../indicators/ta";
import type { Box, FillDef, HLineDef, InputDef, Label, Line, Marker, PlotDef, PlotStyle } from "../indicators/types";
import type { Column, FootprintPack, ScriptMeta, ScriptOutput, SymbolMeta } from "./protocol";

type S = Float64Array;
type Cond = Uint8Array | boolean[] | S;
type Colors = (string | null)[];

/** Names a script can use. The worker passes them as the script function's parameters. */
export const SCOPE_NAMES = [
  "indicator",
  "n",
  "last_bar_index",
  "open",
  "high",
  "low",
  "close",
  "volume",
  "time",
  "hl2",
  "hlc3",
  "ohlc4",
  "hlcc4",
  "buyVolume",
  "sellVolume",
  "delta",
  "deltaHigh",
  "deltaLow",
  "syminfo",
  "timeframe",
  "session",
  "input",
  "series",
  "newSeries",
  "na",
  "nz",
  "log",
  "ta",
  "math",
  "color",
  "plot",
  "hline",
  "fill",
  "bgcolor",
  "barcolor",
  "plotshape",
  "label",
  "box",
  "line",
  "shape",
  "footprint",
  "chart",
  "alert",
  "alertcondition",
] as const;

/** Most of each kind of drawing a script can make (keeps a runaway loop from flooding the chart). */
const LIMITS = { markers: 5000, labels: 1500, boxes: 1500, lines: 1500, logs: 200, alerts: 2000, alertConds: 20 };

const PINE_COLORS: Record<string, string> = {
  red: "#F23645",
  green: "#089981",
  blue: "#2962FF",
  orange: "#FF9800",
  yellow: "#FDD835",
  purple: "#9C27B0",
  teal: "#00897B",
  aqua: "#00BCD4",
  lime: "#00E676",
  maroon: "#880E4F",
  navy: "#311B92",
  olive: "#808000",
  fuchsia: "#E040FB",
  silver: "#B2B5BE",
  gray: "#787B86",
  white: "#FFFFFF",
  black: "#363A45",
};

const DEFAULT_COLORS = ["#2962FF", "#FF6D00", "#00897B", "#E040FB", "#FDD835", "#F23645", "#00BCD4", "#787B86"];

export interface RunState {
  meta: ScriptMeta;
  out: ScriptOutput;
  logs: string[];
}

/** Column getter: each run gets its own copy, so a script writing into `close` can't change the stored bars. */
export type ColumnSource = (c: Column) => S;

export function buildScope(n: number, col: ColumnSource, sym: SymbolMeta, inputValues: Record<string, unknown>, fp?: FootprintPack): { scope: unknown[]; state: RunState } {
  const meta: ScriptMeta = { title: "Untitled", overlay: false, inputs: [], plots: [], hlines: [], fills: [] };
  const out: ScriptOutput = { plots: {}, colors: {}, offsets: {}, fillColors: {}, markers: [], labels: [], boxes: [], lines: [] };
  const logs: string[] = [];
  const state: RunState = { meta, out, logs };

  // Data columns are copied on first use only.
  const cache = new Map<string, unknown>();
  const lazy = <V>(k: string, make: () => V): V => {
    if (!cache.has(k)) cache.set(k, make());
    return cache.get(k) as V;
  };
  const C = (c: Column) => lazy(c, () => col(c));
  const mix = (f: (o: number, h: number, l: number, c: number) => number) => () => {
    const o = C("open"),
      h = C("high"),
      l = C("low"),
      c = C("close");
    const r = new Float64Array(n);
    for (let i = 0; i < n; i++) r[i] = f(o[i], h[i], l[i], c[i]);
    return r;
  };
  const sources: Record<string, () => S> = {
    open: () => C("open"),
    high: () => C("high"),
    low: () => C("low"),
    close: () => C("close"),
    hl2: () => lazy("hl2", mix((_o, h, l) => (h + l) / 2)),
    hlc3: () => lazy("hlc3", mix((_o, h, l, c) => (h + l + c) / 3)),
    ohlc4: () => lazy("ohlc4", mix((o, h, l, c) => (o + h + l + c) / 4)),
    hlcc4: () => lazy("hlcc4", mix((_o, h, l, c) => (h + l + 2 * c) / 4)),
  };

  // ---------------------------------------------------------------- helpers
  const bool = (c: Cond, i: number) => !!c[i] && c[i] === c[i];
  const val = (v: S | number, i: number) => (typeof v === "number" ? v : v[i]);
  const newSeries = (fill = NaN) => new Float64Array(n).fill(fill);
  const series = (fn: (i: number) => number) => {
    const r = new Float64Array(n);
    for (let i = 0; i < n; i++) r[i] = fn(i);
    return r;
  };
  const toU8 = (fn: (i: number) => boolean) => {
    const r = new Uint8Array(n);
    for (let i = 0; i < n; i++) r[i] = fn(i) ? 1 : 0;
    return r;
  };
  const sessionStarts = () =>
    lazy("first", () => {
      const sid = C("sid");
      return toU8((i) => i === 0 || sid[i] !== sid[i - 1]);
    });
  const used = new Map<string, number>();
  const idFor = (title: string, kind: string) => {
    const base = (title || kind).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || kind;
    const k = used.get(base) ?? 0;
    used.set(base, k + 1);
    return k ? `${base}_${k + 1}` : base;
  };

  // ---------------------------------------------------------------- inputs
  const inputIds = new Map<string, number>();
  const addInput = (title: string, def: Omit<InputDef, "id" | "label">): unknown => {
    const base = title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "input";
    const k = inputIds.get(base) ?? 0;
    inputIds.set(base, k + 1);
    const id = k ? `${base}_${k + 1}` : base;
    meta.inputs.push({ id, label: title, ...def } as InputDef);
    const v = inputValues[id];
    if (v === undefined) return def.default;
    if (def.type === "int" || def.type === "float") return Number.isFinite(Number(v)) ? Number(v) : def.default;
    if (def.type === "bool") return v === true || v === "true";
    return v;
  };
  type Opt = { min?: number; max?: number; step?: number; tooltip?: string; group?: string; options?: string[] };
  const extra = (o?: Opt) => ({ ...(o?.min !== undefined && { min: o.min }), ...(o?.max !== undefined && { max: o.max }), ...(o?.step !== undefined && { step: o.step }), ...(o?.tooltip && { tooltip: o.tooltip }), ...(o?.group && { group: o.group }) });
  const input = {
    int: (d: number, title: string, o?: Opt) => Math.round(addInput(title, { type: "int", default: d, ...extra(o) }) as number),
    float: (d: number, title: string, o?: Opt) => addInput(title, { type: "float", default: d, ...extra(o) }),
    bool: (d: boolean, title: string, o?: Opt) => addInput(title, { type: "bool", default: d, ...extra(o) }),
    string: (d: string, title: string, o?: Opt) => String(addInput(title, o?.options?.length ? { type: "select", default: d, options: o.options, ...extra(o) } : { type: "text", default: d, ...extra(o) })),
    color: (d: string, title: string, o?: Opt) => String(addInput(title, { type: "color", default: d, ...extra(o) })),
    source: (d: string, title: string, o?: Opt) => {
      const name = String(addInput(title, { type: "source", default: d || "close", ...extra(o) }));
      return (sources[name] ?? sources.close)();
    },
  };

  // ---------------------------------------------------------------- ta
  const H = () => C("high"),
    L = () => C("low"),
    CL = () => C("close"),
    V = () => C("volume");
  const cross = (a: S | number, b: S | number, dir: 1 | -1 | 0) =>
    toU8((i) => {
      if (i === 0) return false;
      const d0 = val(a, i) - val(b, i);
      const d1 = val(a, i - 1) - val(b, i - 1);
      if (!(d0 === d0 && d1 === d1)) return false;
      return dir === 1 ? d0 > 0 && d1 <= 0 : dir === -1 ? d0 < 0 && d1 >= 0 : (d0 > 0 && d1 <= 0) || (d0 < 0 && d1 >= 0);
    });
  const pivot = (src: S, left: number, right: number, high: boolean) => {
    const r = newSeries();
    for (const p of T.pivots(src, left, right, high)) if (p.i + right < n) r[p.i + right] = p.value;
    return r;
  };
  const ta = {
    sma: T.sma,
    ema: T.ema,
    rma: T.rma,
    wma: T.wma,
    vwma: (src: S, len: number) => T.vwma(src, V(), len),
    hma: T.hma,
    dema: T.dema,
    tema: T.tema,
    alma: (src: S, len: number, offset = 0.85, sigma = 6) => T.alma(src, len, offset, sigma),
    linreg: (src: S, len: number, offset = 0) => T.linreg(src, len, offset),
    stdev: T.stdev,
    highest: T.highest,
    lowest: T.lowest,
    highestbars: (src: S, len: number) => T.scale(T.barsSinceExtreme(src, Math.max(0, len - 1), true), -1),
    lowestbars: (src: S, len: number) => T.scale(T.barsSinceExtreme(src, Math.max(0, len - 1), false), -1),
    change: (src: S, len = 1) => T.change(src, len),
    mom: (src: S, len: number) => T.change(src, len),
    roc: T.roc,
    rsi: T.rsi,
    cci: T.cci,
    tr: () => T.trueRange(H(), L(), CL()),
    atr: (len: number) => T.atr(H(), L(), CL(), len),
    stoch: T.stoch,
    cum: (src: S) => {
      const r = newSeries();
      let s = 0;
      for (let i = 0; i < n; i++) {
        if (src[i] === src[i]) s += src[i];
        r[i] = s;
      }
      return r;
    },
    sum: T.sum,
    median: T.median,
    percentrank: T.percentrank,
    correlation: T.correlation,
    obv: () => {
      const c = CL(),
        v = V();
      const r = newSeries();
      let s = 0;
      for (let i = 0; i < n; i++) {
        if (i > 0) s += c[i] > c[i - 1] ? v[i] : c[i] < c[i - 1] ? -v[i] : 0;
        r[i] = s;
      }
      return r;
    },
    vwap: (src?: S) => {
      const p = src ?? sources.hlc3();
      const v = V();
      const first = sessionStarts();
      const r = newSeries();
      let pv = 0,
        vv = 0;
      for (let i = 0; i < n; i++) {
        if (first[i]) pv = vv = 0;
        if (p[i] === p[i] && v[i] === v[i]) {
          pv += p[i] * v[i];
          vv += v[i];
        }
        r[i] = vv > 0 ? pv / vv : NaN;
      }
      return r;
    },
    macd: (src: S, fast: number, slow: number, signal: number): [S, S, S] => {
      const m = T.sub(T.ema(src, fast), T.ema(src, slow));
      // The signal line starts where the MACD has values (Pine).
      const sig = T.ema(m, signal);
      return [m, sig, T.sub(m, sig)];
    },
    bb: (src: S, len: number, mult: number): [S, S, S] => {
      const mid = T.sma(src, len);
      const dev = T.scale(T.stdev(src, len), mult);
      return [mid, T.add(mid, dev), T.sub(mid, dev)];
    },
    dmi: (diLen: number, adxLen: number): [S, S, S] => {
      const h = H(),
        l = L();
      const plus = newSeries(),
        minus = newSeries();
      for (let i = 1; i < n; i++) {
        const up = h[i] - h[i - 1];
        const dn = l[i - 1] - l[i];
        plus[i] = up > dn && up > 0 ? up : 0;
        minus[i] = dn > up && dn > 0 ? dn : 0;
      }
      const trr = T.rma(T.trueRange(h, l, CL()), diLen);
      const pr = T.rma(plus, diLen),
        mr = T.rma(minus, diLen);
      const p = series((i) => (100 * pr[i]) / trr[i]);
      const m = series((i) => (100 * mr[i]) / trr[i]);
      const dx = series((i) => {
        const s = p[i] + m[i];
        return s === 0 ? 0 : (100 * Math.abs(p[i] - m[i])) / s;
      });
      return [p, m, T.rma(dx, adxLen)];
    },
    crossover: (a: S | number, b: S | number) => cross(a, b, 1),
    crossunder: (a: S | number, b: S | number) => cross(a, b, -1),
    cross: (a: S | number, b: S | number) => cross(a, b, 0),
    rising: (src: S, len: number) =>
      toU8((i) => {
        if (i < len) return false;
        for (let k = 0; k < len; k++) if (!(src[i - k] > src[i - k - 1])) return false;
        return true;
      }),
    falling: (src: S, len: number) =>
      toU8((i) => {
        if (i < len) return false;
        for (let k = 0; k < len; k++) if (!(src[i - k] < src[i - k - 1])) return false;
        return true;
      }),
    barssince: (cond: Cond) => {
      const r = newSeries();
      let last = -1;
      for (let i = 0; i < n; i++) {
        if (bool(cond, i)) last = i;
        if (last >= 0) r[i] = i - last;
      }
      return r;
    },
    valuewhen: (cond: Cond, src: S, occurrence = 0) => {
      const r = newSeries();
      const hits: number[] = [];
      for (let i = 0; i < n; i++) {
        if (bool(cond, i)) hits.push(src[i]);
        if (hits.length > occurrence) r[i] = hits[hits.length - 1 - occurrence];
      }
      return r;
    },
    pivothigh: (src: S, left: number, right: number) => pivot(src, left, right, true),
    pivotlow: (src: S, left: number, right: number) => pivot(src, left, right, false),
  };

  const math = {
    abs: Math.abs,
    max: Math.max,
    min: Math.min,
    avg: (...x: number[]) => x.reduce((a, b) => a + b, 0) / (x.length || 1),
    round: (x: number, p = 0) => {
      const k = 10 ** p;
      return Math.round(x * k) / k;
    },
    round_to_mintick: (x: number) => Math.round(x / sym.mintick) * sym.mintick,
    floor: Math.floor,
    ceil: Math.ceil,
    sqrt: Math.sqrt,
    pow: Math.pow,
    log: Math.log,
    log10: Math.log10,
    exp: Math.exp,
    sign: Math.sign,
    sum: T.sum,
    pi: Math.PI,
  };

  // ---------------------------------------------------------------- colors
  const color = {
    ...PINE_COLORS,
    new: (c: string, transp: number) => withAlpha(c, 1 - Math.max(0, Math.min(100, transp)) / 100),
    r: (c: string) => parseColor(c)[0],
    g: (c: string) => parseColor(c)[1],
    b: (c: string) => parseColor(c)[2],
    t: (c: string) => Math.round((1 - parseColor(c)[3]) * 100),
    rgb: (r: number, g: number, b: number, transp = 0) => `rgba(${r | 0},${g | 0},${b | 0},${(1 - transp / 100).toFixed(3)})`,
    from_gradient: (v: number, lo: number, hi: number, c1: string, c2: string) => {
      if (!(v === v)) return null as unknown as string;
      const t = hi === lo ? 1 : Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
      const a = parseColor(c1),
        b = parseColor(c2);
      const m = (x: number, y: number) => x + (y - x) * t;
      return `rgba(${Math.round(m(a[0], b[0]))},${Math.round(m(a[1], b[1]))},${Math.round(m(a[2], b[2]))},${m(a[3], b[3]).toFixed(3)})`;
    },
  };

  // ---------------------------------------------------------------- output
  const baseColor = (c: string | Colors | undefined, fallback: string) => {
    if (c !== undefined && c !== null && typeof c !== "string" && !Array.isArray(c)) throw new Error("A color must be a color (\"#2962FF\", color.red...) or a list with one color per bar.");
    return Array.isArray(c) ? (c.find((x) => !!x) ?? fallback) : (c ?? fallback);
  };
  const perBar = (c: Colors) => {
    if (c.length !== n) throw new Error(`A color list needs one entry per bar (${n}), got ${c.length}.`);
    return c.map((x) => x ?? null);
  };
  const STYLE: Record<string, PlotStyle> = { line: "line", stepline: "step", histogram: "histogram", columns: "columns", area: "area", circles: "circles", cross: "cross" };
  const checkSeries = (s: unknown, what: string): S => {
    if (s instanceof Float64Array && s.length === n) return s;
    if (typeof s === "number") return new Float64Array(n).fill(s);
    if ((ArrayBuffer.isView(s) || Array.isArray(s)) && (s as ArrayLike<number>).length === n) return Float64Array.from(s as ArrayLike<number>);
    throw new Error(`${what} needs a series (one value per bar, ${n} bars).`);
  };

  type PlotOpt = { color?: string | Colors; linewidth?: number; style?: string; histbase?: number; offset?: number; display?: string };
  const plot = (s: S, title: string, o: PlotOpt = {}) => {
    const data = checkSeries(s, `plot("${title}")`);
    const id = idFor(title, "plot");
    const def: PlotDef = { id, label: title || id, color: baseColor(o.color, DEFAULT_COLORS[meta.plots.length % DEFAULT_COLORS.length]) };
    if (o.style && STYLE[o.style]) def.style = STYLE[o.style];
    if (o.linewidth) def.width = o.linewidth;
    if (o.histbase !== undefined) def.base = o.histbase;
    if (o.display === "none") def.display = "none";
    meta.plots.push(def);
    out.plots[id] = Float64Array.from(data);
    if (Array.isArray(o.color)) out.colors[id] = perBar(o.color);
    if (o.offset) out.offsets[id] = o.offset;
    return { plotId: id };
  };
  const hline = (price: number, title: string, o: { color?: string; linestyle?: string } = {}) => {
    const id = idFor(title, "level");
    const def: HLineDef = { id, label: title || id, value: price, color: o.color ?? "#787B86" };
    if (o.linestyle && o.linestyle !== "solid") def.dashed = true;
    meta.hlines.push(def);
    return { hlineId: id };
  };
  const refId = (r: { plotId?: string; hlineId?: string }) => r?.plotId ?? r?.hlineId;
  const fill = (a: { plotId?: string; hlineId?: string }, b: { plotId?: string; hlineId?: string }, o: { color?: string | Colors } = {}) => {
    const ia = refId(a),
      ib = refId(b);
    if (!ia || !ib) throw new Error("fill() needs two plots or levels (what plot() or hline() returned).");
    const def: FillDef = { a: ia, b: ib, color: baseColor(o.color, "rgba(41,98,255,0.15)") };
    if (Array.isArray(o.color)) out.fillColors[meta.fills.length] = perBar(o.color);
    meta.fills.push(def);
  };
  const bgcolor = (c: string | Colors) => {
    out.background = Array.isArray(c) ? perBar(c) : new Array(n).fill(c);
  };
  const barcolor = (c: Colors) => {
    out.barColors = perBar(c);
  };
  const SHAPE: Record<string, Marker["shape"]> = { triangleup: "triangleUp", triangledown: "triangleDown", circle: "circle", diamond: "diamond", square: "square", xcross: "cross", cross: "cross" };
  const SIZE: Record<string, number> = { tiny: 3, small: 4.5, normal: 6, large: 8, huge: 11 };
  const plotshape = (cond: Cond, o: { style?: string; location?: string; price?: S | number; color?: string | Colors; text?: string; size?: string } = {}) => {
    if (cond.length !== n) throw new Error(`plotshape() needs one condition per bar (${n}).`);
    const shape = SHAPE[o.style ?? "circle"] ?? "circle";
    const position: Marker["position"] = o.location === "belowbar" ? "below" : o.location === "absolute" ? "price" : "above";
    for (let i = 0; i < n; i++) {
      if (!bool(cond, i)) continue;
      if (out.markers.length >= LIMITS.markers) break;
      const c = Array.isArray(o.color) ? o.color[i] : (o.color ?? "#2962FF");
      if (!c) continue;
      const m: Marker = { i, shape, position, color: c };
      if (position === "price" && o.price !== undefined) m.price = val(o.price, i);
      if (o.text) m.text = o.text;
      if (o.size && SIZE[o.size]) m.size = SIZE[o.size];
      out.markers.push(m);
    }
  };
  const TEXT: Record<string, number> = { tiny: 9, small: 11, normal: 13, large: 16, huge: 20 };
  const textSize = (sz: string | number | undefined, d: number) => (typeof sz === "number" ? sz : (TEXT[sz ?? ""] ?? d));
  const label = (i: number, price: number, text: string, o: { color?: string; textcolor?: string; style?: string; size?: string | number } = {}) => {
    if (out.labels.length >= LIMITS.labels) return;
    const st = o.style ?? "down";
    const position: Label["position"] = st === "up" || st === "upperleft" ? "below" : st === "center" || st === "left" ? "center" : "above";
    const l: Label = { i, price, text: String(text), color: o.color ?? "#2962FF", position };
    if (st === "left" || st === "lowerleft" || st === "upperleft") l.align = "left";
    if (o.textcolor) l.textColor = o.textcolor;
    if (o.size !== undefined) l.fontSize = textSize(o.size, 11);
    out.labels.push(l);
  };
  const box = (i1: number, i2: number, top: number, bottom: number, o: { bgcolor?: string; border?: string; borderWidth?: number; dashed?: boolean; extendRight?: boolean; text?: string; textcolor?: string; textsize?: string | number } = {}) => {
    if (out.boxes.length >= LIMITS.boxes) return;
    const b: Box = { i1, i2, top, bottom, fill: o.bgcolor ?? "rgba(41,98,255,0.15)", textInside: true };
    if (o.textsize !== undefined) b.textSize = textSize(o.textsize, 12);
    if (o.border) b.border = o.border;
    if (o.borderWidth) b.borderWidth = o.borderWidth;
    if (o.dashed) b.dashed = true;
    if (o.extendRight) b.extendRight = true;
    if (o.text) b.text = o.text;
    if (o.textcolor) b.textColor = o.textcolor;
    out.boxes.push(b);
  };
  const line = (i1: number, p1: number, i2: number, p2: number, o: { color?: string; width?: number; dashed?: boolean; extendRight?: boolean; text?: string } = {}) => {
    if (out.lines.length >= LIMITS.lines) return;
    const l: Line = { i1, p1, i2, p2, color: o.color ?? "#2962FF" };
    if (o.width) l.width = o.width;
    if (o.dashed) l.dashed = true;
    if (o.extendRight) l.extendRight = true;
    if (o.text) l.text = o.text;
    out.lines.push(l);
  };
  const shape = (i: number, price: number, o: { style?: string; color?: string; size?: string | number; text?: string } = {}) => {
    if (out.markers.length >= LIMITS.markers || !(price === price)) return;
    const m: Marker = { i, shape: SHAPE[o.style ?? "circle"] ?? "circle", position: "price", price, color: o.color ?? "#2962FF" };
    if (typeof o.size === "number") m.size = Math.max(1, Math.min(40, o.size));
    else if (o.size && SIZE[o.size]) m.size = SIZE[o.size];
    if (o.text) m.text = o.text;
    out.markers.push(m);
  };
  const log = (...v: unknown[]) => {
    if (logs.length < LIMITS.logs) logs.push(v.map(fmt).join(" "));
    else if (logs.length === LIMITS.logs) logs.push("… more output left out");
  };
  const indicator = (title: string, o: { overlay?: boolean; shortTitle?: string; format?: ScriptMeta["format"] } = {}) => {
    meta.title = String(title || "Untitled");
    meta.overlay = !!o.overlay;
    if (o.shortTitle) meta.shortTitle = o.shortTitle;
    if (o.format) meta.format = o.format;
  };

  const session = {
    get isRth() {
      return lazy("rthU8", () => Uint8Array.from(C("rth")));
    },
    get isFirstBar() {
      return sessionStarts();
    },
    get id() {
      return lazy("sidI32", () => Int32Array.from(C("sid")));
    },
    get etMinute() {
      return lazy("etmI16", () => Int16Array.from(C("etm")));
    },
  };
  const of = (name: string) => lazy(`of:${name}`, () => col(name as Column));

  // Footprint rows and 1-second trades for the last bars (indicator option footprintBars).
  const fpk = (i: number) => (fp && i >= fp.first && i < fp.first + fp.count && fp.cnt[i - fp.first] > 0 ? i - fp.first : -1);
  const footprint = {
    get autoTicks() {
      return fp?.autoTicks ?? 1;
    },
    get firstBar() {
      return fp ? fp.first : n;
    },
    available: (i: number) => fpk(i) >= 0,
    rows: (i: number) => {
      const k = fpk(i);
      if (k < 0 || !fp) return null;
      const c = fp.cnt[k],
        o = fp.off[k];
      const price = new Float64Array(c);
      for (let j = 0; j < c; j++) price[j] = (fp.lo[k] + j) * fp.tickSize;
      return { price, buy: fp.buy.slice(o, o + c), sell: fp.sell.slice(o, o + c) };
    },
    seconds: (i: number) => {
      const k = fpk(i);
      if (k < 0 || !fp) return null;
      const o = fp.secOff[k],
        c = fp.secCnt[k];
      return { time: fp.secTime.slice(o, o + c), volume: fp.secVol.slice(o, o + c), buy: fp.secBuy.slice(o, o + c), open: fp.secOpen.slice(o, o + c), close: fp.secClose.slice(o, o + c) };
    },
  };
  // Alerts. alert(message, bar) marks a bar; an alert set on the script fires when that bar is the
  // live one (or just closed). alertcondition(cond, title, message) offers a condition to watch.
  const alert = (message: string, bar: number = n - 1) => {
    out.alerts ??= [];
    if (out.alerts.length >= LIMITS.alerts) return;
    const i = Math.round(Number(bar));
    if (i >= 0 && i < n) out.alerts.push({ i, message: String(message) });
  };
  const alertcondition = (cond: ArrayLike<number | boolean> | boolean, title = "Alert", message = "") => {
    out.alertConds ??= [];
    if (out.alertConds.length >= LIMITS.alertConds) return;
    const c = new Uint8Array(n);
    if (typeof cond === "boolean") c.fill(cond ? 1 : 0);
    else for (let i = 0; i < n && i < cond.length; i++) c[i] = cond[i] ? 1 : 0;
    const t = String(title);
    out.alertConds.push({ title: t, message: String(message || t), cond: c });
    (meta.alertConditions ??= []).push(t);
  };
  const chart = { firstVisible: sym.visFrom, lastVisible: sym.visTo, fgColor: sym.fg, bgColor: sym.bg, timezone: sym.tz };

  // Values in SCOPE_NAMES order. Data columns are getters, so unused ones are never copied.
  const values: Record<(typeof SCOPE_NAMES)[number], () => unknown> = {
    indicator: () => indicator,
    n: () => n,
    last_bar_index: () => n - 1,
    open: sources.open,
    high: sources.high,
    low: sources.low,
    close: sources.close,
    volume: () => C("volume"),
    time: () => C("time"),
    hl2: sources.hl2,
    hlc3: sources.hlc3,
    ohlc4: sources.ohlc4,
    hlcc4: sources.hlcc4,
    buyVolume: () => of("buy"),
    sellVolume: () => of("sell"),
    delta: () => lazy("delta", () => T.sub(of("buy"), of("sell"))),
    deltaHigh: () => of("dHi"),
    deltaLow: () => of("dLo"),
    syminfo: () => ({ ticker: sym.ticker, exchange: sym.exchange, mintick: sym.mintick, type: sym.type }),
    timeframe: () => ({ seconds: sym.tfSeconds, label: sym.tfLabel, isintraday: sym.tfSeconds > 0 && sym.tfSeconds < 86400 }),
    session: () => session,
    input: () => input,
    series: () => series,
    newSeries: () => newSeries,
    na: () => (v: number) => v !== v,
    nz: () => (v: number, r = 0) => (v === v ? v : r),
    log: () => log,
    ta: () => ta,
    math: () => math,
    color: () => color,
    plot: () => plot,
    hline: () => hline,
    fill: () => fill,
    bgcolor: () => bgcolor,
    barcolor: () => barcolor,
    plotshape: () => plotshape,
    label: () => label,
    box: () => box,
    line: () => line,
    shape: () => shape,
    footprint: () => footprint,
    chart: () => chart,
    alert: () => alert,
    alertcondition: () => alertcondition,
  };
  return { scope: SCOPE_NAMES.map((k) => values[k]), state };
}

/** Which scope names a script mentions (the rest are passed as undefined, so their data is never built). */
export function usedNames(code: string): Set<string> {
  const words = new Set(code.match(/[A-Za-z_$][\w$]*/g) ?? []);
  const out = new Set<string>();
  for (const k of SCOPE_NAMES) if (words.has(k)) out.add(k);
  return out;
}

/** Columns a script needs sent from the app. */
export function neededColumns(code: string): Set<Column> {
  const w = usedNames(code);
  const cols = new Set<Column>(["time", "open", "high", "low", "close", "volume"]);
  if (w.has("buyVolume") || w.has("delta")) cols.add("buy").add("sell");
  if (w.has("sellVolume")) cols.add("sell");
  if (w.has("deltaHigh")) cols.add("dHi");
  if (w.has("deltaLow")) cols.add("dLo");
  if (w.has("session") || /\bvwap\b/.test(code)) cols.add("rth").add("sid").add("etm");
  return cols;
}

function fmt(v: unknown): string {
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(+v.toPrecision(8));
  if (typeof v === "string") return v;
  if (ArrayBuffer.isView(v) && "length" in v) {
    const a = v as unknown as ArrayLike<number>;
    const tail = Array.from({ length: Math.min(5, a.length) }, (_, k) => fmt(a[a.length - Math.min(5, a.length) + k]));
    return `[${a.length} values … ${tail.join(", ")}]`;
  }
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function parseColor(c: string): [number, number, number, number] {
  const s = String(c).trim();
  let m = /^#([0-9a-f]{3,8})$/i.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((x) => x + x).join("");
    const r = parseInt(h.slice(0, 2), 16),
      g = parseInt(h.slice(2, 4), 16),
      b = parseInt(h.slice(4, 6), 16);
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return [r, g, b, a];
  }
  m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) {
    const p = m[1].split(",").map((x) => parseFloat(x));
    return [p[0] || 0, p[1] || 0, p[2] || 0, p[3] === undefined || isNaN(p[3]) ? 1 : p[3]];
  }
  return [41, 98, 255, 1];
}

function withAlpha(c: string, a: number): string {
  const [r, g, b, a0] = parseColor(c);
  return `rgba(${r},${g},${b},${(a * a0).toFixed(3)})`;
}
