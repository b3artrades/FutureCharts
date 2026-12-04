/**
 * Indicator definition format.
 *
 * An indicator is a pure function from bars (+ inputs) to an Output: plot
 * series plus optional drawings (boxes, lines, labels, markers, profiles).
 * The engine runs it; the chart draws whatever the Output contains. Adding an
 * indicator never touches the chart code.
 */
import type { BarSeries } from "../data/barSeries";
import type { SymbolSpec, Timeframe } from "../data/types";
import type { DrawEnv } from "../chart/drawIndicators";
import type { DepthBook } from "../data/depth";
import type { Footprint } from "../orderflow/footprint";
import type { SessionInfo } from "./sessions";

export type InputType = "int" | "float" | "bool" | "select" | "source" | "color" | "text" | "textarea" | "symbol" | "timeframe" | "datetime";

export interface InputDef {
  id: string;
  label: string;
  type: InputType;
  default: number | string | boolean;
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
  /** Optional heading in the settings dialog. */
  group?: string;
  tooltip?: string;
  /** Shown only while input `id` has one of these values (a list: while any of them matches). */
  when?: { id: string; in: (string | boolean)[] } | { id: string; in: (string | boolean)[] }[];
}

export type PlotStyle = "line" | "step" | "histogram" | "columns" | "area" | "circles" | "cross";

export interface PlotDef {
  id: string;
  label: string;
  color: string;
  style?: PlotStyle;
  width?: number;
  /** Baseline for histogram / columns / area (default 0). */
  base?: number;
  /** Hidden by default (user can enable in Style). */
  hidden?: boolean;
  /** Drawn, but left out of the legend values and the price-axis tags (glows, level lines). */
  noLegend?: boolean;
  /** On the price chart, drawn behind the candles (glows and other wide, see-through plots). */
  behind?: boolean;
  /** Pine's display.none: never drawn, not in the legend or Style tab; only used by fills. */
  display?: "none";
}

export interface HLineDef {
  id: string;
  label: string;
  value: number;
  color: string;
  dashed?: boolean;
}

/** Shaded area between two plots or two hlines (by id). */
export interface FillDef {
  a: string;
  b: string;
  color: string;
  /** Vertical gradient (Pine's gradient fill): colors and levels come from Output.fillGradients. */
  gradient?: boolean;
}

/** Gradient for a fill: `topColor` at the `top` level fading to `bottomColor` at `bottom` (per bar or constant). */
export interface FillGradient {
  top: Float64Array | number;
  bottom: Float64Array | number;
  topColor: string | (string | null)[];
  bottomColor: string;
}

export type ValueFormat = "price" | "volume" | "percent" | number;

export interface IndicatorDef {
  id: string;
  name: string;
  /** Short name for the legend (defaults to name). */
  short?: string;
  category: string;
  placement: "overlay" | "pane";
  /**
   * Price chart overlays: lines drawn "above" the candles (default) or "below" them
   * (ribbons whose many lines would cover the candles). The user can switch it in Style.
   */
  order?: "above" | "below";
  inputs: InputDef[];
  plots?: PlotDef[];
  hlines?: HLineDef[];
  fills?: FillDef[];
  /** Overlay drawn on its own scale at the bottom of the price pane (like volume). */
  ownScale?: { heightFraction: number };
  /** Overlay drawn as a row of dots along the bottom of the price pane, just above volume. Plot values only switch a dot on (finite) or off (NaN); colors come from `colors`. */
  strip?: boolean;
  /** Overlay plots stretch the price autoscale (default true). */
  autoscale?: boolean;
  format?: ValueFormat;
  /** Recompute when the visible bar range changes (visible-range profiles and averages). */
  visibleRange?: boolean;
  /** Output colors are mixed from the theme's colors at compute time: recompute when the theme changes. */
  themed?: boolean;
  /**
   * Enhancements tuning (see enhance.ts): which inputs are lengths (default: by name), include it
   * despite its category (force), adapt all lengths together by default, or a "% of the built-in
   * lengths" input with the shortest built-in length at 100%.
   */
  /**
   * Enhancements options. `main`: the plot the signal line follows and the auto-optimizer
   * scores by default (otherwise picked by `defaultMainPlot`).
   */
  enh?: { lengths?: string[]; force?: boolean; together?: boolean; scale?: { input: string; shortest: number }; main?: string };
  /** Extra series this indicator needs (another timeframe or symbol). */
  requests?(inputs: Inputs, chart: { symbol: string; tf: Timeframe }): DataRequest[];
  /**
   * Returns the output, or a promise of it when heavy work runs in a background
   * thread (the previous output stays on the chart until it resolves).
   */
  compute(ctx: ComputeContext, inputs: Inputs): Output | Promise<Output>;
}

export type Inputs = Record<string, number | string | boolean>;

export interface DataRequest {
  symbol: string;
  tf: string;
}

export interface ComputeContext {
  bars: BarSeries;
  /** Number of bars. */
  n: number;
  spec: SymbolSpec;
  tf: Timeframe;
  /** Display time zone (for parsing datetime inputs). */
  tz: string;
  /** Price series by name: open, high, low, close, hl2, hlc3, ohlc4, hlcc4. */
  source(name: string): Float64Array;
  /** Session facts per bar (Globex session, RTH, time of day). */
  sessions(): SessionInfo;
  /** Bar indexes currently on screen. */
  visible: { from: number; to: number };
  /** A series fetched through `requests`, or null if unavailable. */
  series(symbol: string, tf: string): BarSeries | null;
  /** Buy / sell volume at each price per bar, from the trade tape (null when the feed has no trades). Bars before the tape starts have no footprint. */
  footprint(): Footprint | null;
  /** Order book snapshots and icebergs (null without order book data). */
  depth(): DepthBook | null;
}

export interface Marker {
  i: number;
  /** A big print: pops in with a ripple when it appears on the live bar (Big print effects). */
  pop?: boolean;
  /** Outline color (filled shapes). */
  border?: string;
  shape: "triangleUp" | "triangleDown" | "circle" | "diamond" | "square" | "cross";
  position: "above" | "below" | "price";
  price?: number;
  color: string;
  text?: string;
  size?: number;
}

export interface Box {
  i1: number;
  i2: number;
  top: number;
  bottom: number;
  fill: string;
  border?: string;
  /** Border width in CSS px (default 1). */
  borderWidth?: number;
  dashed?: boolean;
  extendRight?: boolean;
  text?: string;
  textColor?: string;
  /** Text centered inside the box, sized to fit (Pine's box text), instead of above its top left. */
  textInside?: boolean;
  /** Largest font size for inside text (px; default 12). */
  textSize?: number;
}

export interface Line {
  i1: number;
  p1: number;
  i2: number;
  p2: number;
  color: string;
  width?: number;
  dashed?: boolean;
  extendRight?: boolean;
  /** Label drawn at the right end of the line. */
  text?: string;
}

export interface Label {
  i: number;
  price: number;
  text: string;
  color: string;
  textColor?: string;
  position: "above" | "below" | "center";
  /** "left": the box starts at the bar and extends right (Pine's style_label_upper_left / lower_left). */
  align?: "left";
  /** Font size in px (default 11). Text may contain "\n" for several lines. */
  fontSize?: number;
  /** Only drawn when bars are at least this many pixels apart. */
  minSpacing?: number;
}

export interface Profile {
  i1: number;
  i2: number;
  /** Price at the bottom of row 0. */
  low: number;
  rowSize: number;
  volume: Float64Array;
  buy: Float64Array;
  poc: number;
  vah: number;
  val: number;
  /** "range": inside i1..i2 from the left; "right": docked at the pane's right edge. */
  placement: "range" | "right";
  widthFraction: number;
  showPoc: boolean;
  showVa: boolean;
  /** "volume" (default): volume bars split buy / sell. "delta": buy - sell per row. "split": sells left of a center line, buys right. */
  mode?: "volume" | "delta" | "split";
  /** Delta / split colors (default teal / red). */
  upColor?: string;
  downColor?: string;
}

export interface Output {
  plots?: Record<string, Float64Array>;
  /** Per-bar color override for a plot (null = default color). */
  colors?: Record<string, (string | null)[]>;
  /** Per-bar color for fill index k (null = no fill on that bar). */
  fillColors?: Record<number, (string | null)[]>;
  /** Gradient definitions for fills marked `gradient`. */
  fillGradients?: Record<number, FillGradient>;
  /** Level line values set from inputs (a Style override still wins). */
  hlineValues?: Record<string, number>;
  /** Bars where line plots start a new segment (e.g. VWAP resets), 1 = break before this bar. */
  breaks?: Uint8Array;
  /** Per-plot breaks (override `breaks` for that plot). */
  plotBreaks?: Record<string, Uint8Array>;
  /** Per-plot bar offset (Ichimoku-style displacement). */
  offsets?: Record<string, number>;
  /** Candle colors for the price pane (overlay indicators). */
  barColors?: (string | null)[];
  background?: (string | null)[];
  /** Background on the price chart from a pane indicator (Pine's bgcolor(..., force_overlay = true)). */
  priceBackground?: (string | null)[];
  markers?: Marker[];
  /** Chartscript alert() calls (bar index and message). */
  alerts?: { i: number; message: string }[];
  /** Chartscript alertcondition() calls. */
  alertConds?: { title: string; message: string; cond: Uint8Array }[];
  boxes?: Box[];
  lines?: Line[];
  labels?: Label[];
  profiles?: Profile[];
  /** Vertical lines at bar indexes. */
  vlines?: { i: number; color: string; dashed?: boolean }[];
  /** Custom canvas drawing: `below` runs behind the candles, `above` on top of them (heatmaps, legends). */
  draw?: { below?: (env: DrawEnv) => void; above?: (env: DrawEnv) => void };
  /** Short live status shown after the legend title (e.g. an adaptive length). */
  status?: string;
  /** Candle-style series in a pane (e.g. CVD candles). */
  candles?: { open: Float64Array; high: Float64Array; low: Float64Array; close: Float64Array };
}

export interface StyleOverride {
  color?: string;
  width?: number;
  visible?: boolean;
  /** Level value (hlines only). */
  value?: number;
  /** Visual order on the price chart (under the `LAYER_KEY` entry of an instance's styles). */
  order?: "above" | "below";
}

/** Key in an instance's styles that holds its visual order (above / below the candles). */
export const LAYER_KEY = "__layer";

/** What gets saved per indicator on a chart. */
export interface SavedIndicator {
  uid: string;
  id: string;
  inputs: Inputs;
  styles: Record<string, StyleOverride>;
  visible: boolean;
  paneWeight?: number;
}
