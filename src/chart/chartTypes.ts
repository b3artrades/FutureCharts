/**
 * Chart types: how the main series is drawn, and for some types which bars
 * are drawn (Heikin Ashi, renko, tick bars...).
 *
 * Three kinds:
 * - "style":     the chart's own time bars, drawn differently (candles, line, area...)
 * - "transform": time bars recalculated (Heikin Ashi, linear regression candles), uses the interval
 * - "built":     bars that aren't time-based (renko, range, tick...), ignore the interval
 *               (line break is built from the interval's closes)
 */
import { derivedKey, derivedTimeframe } from "../data/seriesHub";
import { findTimeframe } from "../data/symbols";
import type { Timeframe } from "../data/types";
import type { InputDef, Inputs } from "../indicators/types";
import { tc } from "./theme";

export type RenderKind =
  | "candles"
  | "hollow"
  | "bars"
  | "hlc"
  | "volcandles"
  | "highlow"
  | "columns"
  | "line"
  | "linemarkers"
  | "step"
  | "area"
  | "hlcarea"
  | "baseline"
  | "footprint";

export interface SeriesStyle {
  kind: RenderKind;
  up: string;
  down: string;
  /** Line / area / high-low color. */
  color: string;
  width: number;
  wicks: boolean;
  /** Bars / HLC: 1px lines. */
  thin: boolean;
  fillOpacity: number;
  /** Baseline level as % of the visible price range. */
  baseLevel: number;
  highColor: string;
  lowColor: string;
  /** The chart type's raw settings (footprint options). */
  settings: Inputs;
}

export interface ChartTypeDef {
  id: string;
  name: string;
  group: string;
  kind: "style" | "transform" | "built";
  /** Does the timeframe matter (false for renko, tick, range...)? */
  usesInterval: boolean;
  settings: InputDef[];
  /** SVG path(s) for the 24x24 menu icon. */
  icon: string;
  render: RenderKind;
  /** Derived series key, for transform / built types. */
  key?: (s: Inputs, tf: string) => string;
  /** Short label for the legend / watermark. */
  label?: (s: Inputs, tf: Timeframe) => string;
}

const UP = "#089981";
const DOWN = "#F23645";
const BLUE = "#2962FF";

const col = (id: string, label: string, def: string): InputDef => ({ id, label, type: "color", default: def });
const int = (id: string, label: string, def: number, min = 1, max = 100000, tooltip?: string): InputDef => ({ id, label, type: "int", default: def, min, max, tooltip });
const flag = (id: string, label: string, def: boolean, tooltip?: string): InputDef => ({ id, label, type: "bool", default: def, tooltip });
const upDown = [col("up", "Up color", UP), col("down", "Down color", DOWN)];
const lineSet = [col("color", "Line color", BLUE), int("width", "Line width", 2, 1, 4)];
const n = (s: Inputs, id: string) => Number(s[id]);
const b01 = (s: Inputs, id: string) => (s[id] ? 1 : 0);

// Menu icons (24x24 stroke paths).
const I = {
  bars: "M6 5v14M4 8h2M6 15h2M13 3v15M11 6h2M13 13h2M19 7v12M17 10h2M19 16h2",
  candles: "M7 4v16M5 8h4v7H5zM16 3v15M14 6h4v9h-4z",
  hollow: "M7 4v4M7 15v5M5 8h4v7H5zM16 3v3M16 15v3M14 6h4v9h-4z",
  hlc: "M6 5v14M6 15h2M13 3v15M13 13h2M19 7v12M19 16h2",
  volcandles: "M6 4v16M3 8h6v7H3zM16 6v12M14.5 9h3v6h-3z",
  highlow: "M5 6h4v12H5zM15 3h4v13h-4z",
  columns: "M4 20V12M9 20V8M14 20V11M19 20V5",
  line: "M3 17l5-6 4 3 5-8 4 4",
  linemarkers: "M3 17l5-6 4 3 5-8 4 4M8 11h.01M12 14h.01M17 6h.01",
  step: "M3 17h5v-6h4v3h5V6h4",
  area: "M3 17l5-6 4 3 5-8 4 4v10H3z",
  hlcarea: "M3 12l5-5 4 2 5-5 4 3M3 18l5-4 4 2 5-5 4 3",
  baseline: "M3 12h18M3 9l4 4 4-7 4 9 3-4 3 2",
  ha: "M7 4v16M5 8h4v7H5zM16 3v15M14 6h4v9h-4zM3 21h18",
  linreg: "M7 5v14M5 9h4v6H5zM16 4v14M14 7h4v8h-4zM3 19L21 5",
  renko: "M3 18h5v-5H3zM8 13h5V8H8zM13 8h5V3h-5zM18 13h3v5h-3",
  linebreak: "M3 19h4V12H3zM7 12h4V6H7zM11 6h4v8h-4zM15 14h4v6h-4",
  range: "M5 7h4v9H5zM12 4h4v9h-4zM19 8h2v9h-2M7 4v3M14 13v4",
  tick: "M4 18h3V8H4zM10 15h3V5h-3zM16 19h3V9h-3zM5 3h1M11 2h1M17 4h1",
  volume: "M4 20V9M8 20V14M12 20V6M16 20V12M20 20V10",
  delta: "M12 4L4 19h16zM12 10v4",
  footprint: "M5 3v18M3 7h4v10H3zM10 5h5v3h-5zM15 5h5v3h-5zM10 9h5v3h-5zM15 9h5v3h-5zM10 13h5v3h-5zM15 13h5v3h-5zM10 17h5v2h-5z",
};

export const CHART_TYPES: ChartTypeDef[] = [
  // Bars and candles
  { id: "bars", name: "Bars", group: "Bars & candles", kind: "style", usesInterval: true, render: "bars", icon: I.bars, settings: [...upDown, flag("thin", "Thin bars", true)] },
  { id: "candles", name: "Candles", group: "Bars & candles", kind: "style", usesInterval: true, render: "candles", icon: I.candles, settings: [...upDown, flag("wicks", "Wicks", true)] },
  { id: "hollow", name: "Hollow candles", group: "Bars & candles", kind: "style", usesInterval: true, render: "hollow", icon: I.hollow, settings: [...upDown] },
  { id: "hlc", name: "HLC bars", group: "Bars & candles", kind: "style", usesInterval: true, render: "hlc", icon: I.hlc, settings: [...upDown, flag("thin", "Thin bars", true)] },
  { id: "volcandles", name: "Volume candles", group: "Bars & candles", kind: "style", usesInterval: true, render: "volcandles", icon: I.volcandles, settings: [...upDown] },
  { id: "highlow", name: "High-low", group: "Bars & candles", kind: "style", usesInterval: true, render: "highlow", icon: I.highlow, settings: [col("color", "Color", BLUE)] },
  { id: "columns", name: "Columns", group: "Bars & candles", kind: "style", usesInterval: true, render: "columns", icon: I.columns, settings: [...upDown] },
  // Lines
  { id: "line", name: "Line", group: "Lines", kind: "style", usesInterval: true, render: "line", icon: I.line, settings: [...lineSet] },
  { id: "linemarkers", name: "Line with markers", group: "Lines", kind: "style", usesInterval: true, render: "linemarkers", icon: I.linemarkers, settings: [...lineSet] },
  { id: "step", name: "Step line", group: "Lines", kind: "style", usesInterval: true, render: "step", icon: I.step, settings: [...lineSet] },
  { id: "area", name: "Area", group: "Lines", kind: "style", usesInterval: true, render: "area", icon: I.area, settings: [...lineSet, int("opacity", "Fill opacity (%)", 25, 0, 100)] },
  {
    id: "hlcarea",
    name: "HLC area",
    group: "Lines",
    kind: "style",
    usesInterval: true,
    render: "hlcarea",
    icon: I.hlcarea,
    settings: [col("high", "High line", UP), col("low", "Low line", DOWN), col("color", "Close line", "#D1D4DC"), int("opacity", "Fill opacity (%)", 15, 0, 100)],
  },
  {
    id: "baseline",
    name: "Baseline",
    group: "Lines",
    kind: "style",
    usesInterval: true,
    render: "baseline",
    icon: I.baseline,
    settings: [int("level", "Base level (% of visible range)", 50, 0, 100), col("up", "Above color", UP), col("down", "Below color", DOWN), int("width", "Line width", 2, 1, 4), int("opacity", "Fill opacity (%)", 20, 0, 100)],
  },
  // Order flow
  {
    id: "footprint",
    name: "Footprint",
    group: "Order flow",
    kind: "style",
    usesInterval: true,
    render: "footprint",
    icon: I.footprint,
    settings: [
      { id: "mode", label: "Cells", type: "select", default: "Bid × Ask", options: ["Bid × Ask", "Bid × Ask (imbalance only)", "Ladder", "Delta", "Volume", "Profile"], group: "Footprint", tooltip: "Bid × Ask: sells (hitting the bid) on the left, buys (lifting the ask) on the right, shaded by size.\nImbalance only: the same numbers, with only imbalance cells colored.\nLadder: plain numbers, imbalances in bold color.\nDelta: buys − sells per row.\nVolume: total volume per row, split buy / sell.\nProfile: an in-bar volume profile with the POC and value area." },
      { id: "rowMode", label: "Row size", type: "select", default: "Auto (ATR)", options: ["Auto (ATR)", "Fixed ticks"], group: "Footprint", tooltip: "Auto: 20% of the 14-bar ATR when the chart loads, then fixed. Order-flow indicators on Auto use the same rows." },
      int("rowTicks", "Fixed ticks per row", 4, 1, 1000),
      int("imb", "Imbalance ratio (%)", 300, 100, 10000, "A row's buys vs the sells one row below (or sells vs the buys one row above). 300 = 3×."),
      flag("showImb", "Highlight imbalances", true),
      flag("poc", "Bar POC", true, "Outline the row with the most volume."),
      flag("va", "Value area (70%)", true),
      col("up", "Candle up", UP),
      col("down", "Candle down", DOWN),
      col("buy", "Buy cells", "#26A69A"),
      col("sell", "Sell cells", "#EF5350"),
      col("buyImb", "Buy imbalance", "#00E676"),
      col("sellImb", "Sell imbalance", "#FF1744"),
      col("pocColor", "POC", "#FFD600"),
      { ...flag("stVol", "Volume", true), group: "Bar statistics" },
      { ...flag("stDelta", "Delta", true), group: "Bar statistics" },
      { ...flag("stDeltaPct", "Delta %", true), group: "Bar statistics" },
      { ...flag("stDeltaChg", "Delta change", true), group: "Bar statistics" },
      { ...flag("stMaxD", "Max delta (intrabar)", false), group: "Bar statistics" },
      { ...flag("stMinD", "Min delta (intrabar)", false), group: "Bar statistics" },
      { ...flag("stCum", "Cumulative delta (session)", false), group: "Bar statistics" },
      { ...flag("stBuy", "Buy volume", false), group: "Bar statistics" },
      { ...flag("stSell", "Sell volume", false), group: "Bar statistics" },
    ],
  },
  // Smoothed candles
  {
    id: "ha",
    name: "Heikin Ashi",
    group: "Smoothed candles",
    kind: "transform",
    usesInterval: true,
    render: "candles",
    icon: I.ha,
    settings: [...upDown],
    key: (_s, tf) => derivedKey({ type: "ha", params: [], tf }),
    label: (_s, tf) => `${tf.label} · Heikin Ashi`,
  },
  {
    id: "lrc",
    name: "Linear Regression",
    group: "Smoothed candles",
    kind: "transform",
    usesInterval: true,
    render: "candles",
    icon: I.linreg,
    settings: [int("length", "Length", 11, 2, 500, "Each of open, high, low and close is replaced by its linear regression value over this many bars"), ...upDown],
    key: (s, tf) => derivedKey({ type: "lrc", params: [n(s, "length")], tf }),
    label: (s, tf) => `${tf.label} · LinReg ${n(s, "length")}`,
  },
  {
    id: "lrha",
    name: "LinReg Heikin Ashi",
    group: "Smoothed candles",
    kind: "transform",
    usesInterval: true,
    render: "candles",
    icon: I.linreg,
    settings: [int("length", "Length", 11, 2, 500, "Heikin Ashi built from linear regression candles of this length"), ...upDown],
    key: (s, tf) => derivedKey({ type: "lrha", params: [n(s, "length")], tf }),
    label: (s, tf) => `${tf.label} · LinReg HA ${n(s, "length")}`,
  },
  {
    id: "rsa",
    name: "R-Squared Adaptive",
    group: "Smoothed candles",
    kind: "transform",
    usesInterval: true,
    render: "candles",
    icon: I.linreg,
    settings: [
      int("length", "Regression length", 10, 2, 500, "Trend Architect's candle type. Each price is blended between the real price and its linear regression over this many bars: 20% in choppy markets, up to 80% in clean trends (by the R² of close against time). Stays close to real prices in chop and smooths more in trends."),
      ...upDown,
    ],
    key: (s, tf) => derivedKey({ type: "rsa", params: [n(s, "length")], tf }),
    label: (s, tf) => `${tf.label} · R² Adaptive ${n(s, "length")}`,
  },
  // Price-based
  {
    id: "renko",
    name: "Renko",
    group: "Price-based",
    kind: "built",
    usesInterval: false,
    render: "candles",
    icon: I.renko,
    settings: [int("box", "Box size (ticks)", 20, 1, 10000), flag("wicks", "Show wicks", true, "How far price pulled back before the brick completed"), ...upDown],
    key: (s) => derivedKey({ type: "renko", params: [n(s, "box"), b01(s, "wicks")] }),
    label: (s) => `Renko ${n(s, "box")}t`,
  },
  {
    id: "mrenko",
    name: "Mean Renko",
    group: "Price-based",
    kind: "built",
    usesInterval: false,
    render: "candles",
    icon: I.renko,
    settings: [int("box", "Box size (ticks)", 20, 1, 10000), flag("wicks", "Show wicks", true), ...upDown],
    key: (s) => derivedKey({ type: "mrenko", params: [n(s, "box"), b01(s, "wicks")] }),
    label: (s) => `Mean Renko ${n(s, "box")}t`,
  },
  {
    id: "unirenko",
    name: "Unirenko",
    group: "Price-based",
    kind: "built",
    usesInterval: false,
    render: "candles",
    icon: I.renko,
    settings: [
      int("trend", "Trend (ticks to continue)", 8, 1, 10000),
      int("reversal", "Reversal (ticks to reverse)", 16, 1, 10000),
      int("offset", "Open offset (ticks)", 4, 0, 10000, "Each new bar opens this far back from the previous close"),
      flag("wicks", "Show wicks", true),
      ...upDown,
    ],
    key: (s) => derivedKey({ type: "uni", params: [n(s, "trend"), n(s, "reversal"), n(s, "offset"), b01(s, "wicks")] }),
    label: (s) => `UniRenko T${n(s, "trend")} R${n(s, "reversal")} O${n(s, "offset")}`,
  },
  {
    id: "linebreak",
    name: "Line break",
    group: "Price-based",
    kind: "built",
    usesInterval: true,
    render: "candles",
    icon: I.linebreak,
    settings: [int("lines", "Number of lines", 3, 1, 50), ...upDown],
    key: (s, tf) => derivedKey({ type: "lb", params: [n(s, "lines")], tf }),
    label: (s, tf) => `${tf.label} · ${n(s, "lines")} Line Break`,
  },
  {
    id: "range",
    name: "Range bars",
    group: "Price-based",
    kind: "built",
    usesInterval: false,
    render: "candles",
    icon: I.range,
    settings: [int("range", "Range (ticks)", 20, 1, 10000), ...upDown],
    key: (s) => derivedKey({ type: "range", params: [n(s, "range")] }),
    label: (s) => `${n(s, "range")} Range`,
  },
  // Activity-based
  {
    id: "tick",
    name: "Tick bars",
    group: "Activity-based",
    kind: "built",
    usesInterval: false,
    render: "candles",
    icon: I.tick,
    settings: [int("ticks", "Trades per bar", 500, 1, 1000000), ...upDown],
    key: (s) => derivedKey({ type: "tick", params: [n(s, "ticks")] }),
    label: (s) => `${n(s, "ticks")} Tick`,
  },
  {
    id: "volbars",
    name: "Volume bars",
    group: "Activity-based",
    kind: "built",
    usesInterval: false,
    render: "candles",
    icon: I.volume,
    settings: [int("volume", "Contracts per bar", 2000, 1, 10000000), ...upDown],
    key: (s) => derivedKey({ type: "vol", params: [n(s, "volume")] }),
    label: (s) => `${n(s, "volume")} Volume`,
  },
  {
    id: "deltabars",
    name: "Delta bars",
    group: "Activity-based",
    kind: "built",
    usesInterval: false,
    render: "candles",
    icon: I.delta,
    settings: [int("delta", "Delta per bar (contracts)", 300, 1, 10000000, "A new bar starts once buy minus sell volume in the bar reaches + or - this amount"), ...upDown],
    key: (s) => derivedKey({ type: "delta", params: [n(s, "delta")] }),
    label: (s) => `${n(s, "delta")} Delta`,
  },
];

export const DEFAULT_CHART_TYPE = "candles";

export function findChartType(id: string | undefined): ChartTypeDef {
  return CHART_TYPES.find((t) => t.id === id) ?? CHART_TYPES.find((t) => t.id === DEFAULT_CHART_TYPE)!;
}

export function chartTypeSettings(def: ChartTypeDef, saved?: Inputs): Inputs {
  const out: Inputs = {};
  for (const s of def.settings) out[s.id] = saved && s.id in saved ? saved[s.id] : s.default;
  return out;
}

/** The series a chart of this type loads: its key and the timeframe descriptor charts and indicators see. */
export function seriesFor(def: ChartTypeDef, settings: Inputs, tfId: string): { key: string; tf: Timeframe } {
  const tf = findTimeframe(tfId) ?? findTimeframe("2m")!;
  if (!def.key) return { key: tf.id, tf };
  const key = def.key(settings, tf.id);
  const label = def.label ? def.label(settings, tf) : def.name;
  return { key, tf: derivedTimeframe(key, label, `${def.id}@${def.usesInterval ? tf.id : ""}`) };
}

export function styleFor(def: ChartTypeDef, s: Inputs): SeriesStyle {
  const str = (id: string, d: string) => (typeof s[id] === "string" ? String(s[id]) : d);
  return {
    kind: def.render,
    up: tc(str("up", UP)),
    down: tc(str("down", DOWN)),
    color: tc(str("color", BLUE)),
    width: Number(s.width ?? 2),
    wicks: s.wicks === undefined || def.kind === "built" ? true : Boolean(s.wicks),
    thin: s.thin === undefined ? true : Boolean(s.thin),
    fillOpacity: Number(s.opacity ?? 20) / 100,
    baseLevel: Number(s.level ?? 50),
    highColor: tc(str("high", UP)),
    lowColor: tc(str("low", DOWN)),
    settings: { ...s },
  };
}
