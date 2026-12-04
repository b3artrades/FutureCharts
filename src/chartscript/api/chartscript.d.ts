/**
 * Chartscript: custom indicators for FutureCharts.
 *
 * A script runs top to bottom over the whole chart each time it updates (new data, new
 * settings). Series are arrays with one value per bar: index 0 is the oldest bar, `n - 1` the
 * latest. Missing values are NaN (Pine's `na`).
 *
 * Pine Script to Chartscript, in short:
 *  - `ta.ema(close, 9)` is the same; it returns the whole series.
 *  - `close - open` is `series(i => close[i] - open[i])`; `close[1]` inside it is `close[i - 1]`.
 *  - `var` and bar-by-bar logic become a `for (let i = 0; i < n; i++)` loop that fills arrays.
 *  - Inputs: `input.int(14, "Length")`, the same order as Pine.
 *  - Colors: `color.new(color.red, 70)` as in Pine; per-bar colors are arrays of strings.
 */

/** One value per bar (index 0 = oldest). NaN = no value. */
type series = Float64Array;
/** True / false per bar (1 / 0). */
type condition = Uint8Array | boolean[] | series;
/** A CSS color: "#26a69a", "rgba(38,166,154,0.5)", or one of `color.*`. */
type color = string;
/** A color per bar (null = no color on that bar). */
type colors = (string | null)[];
type seriesOrNumber = series | number;

// ------------------------------------------------------------------ declaration

/**
 * Names the indicator. Call it once, at the top.
 * @param title Shown in the legend and the Indicators list.
 * @param options overlay: draw on the price chart (true) or in its own pane (false, the default).
 */
declare function indicator(
  title: string,
  options?: {
    overlay?: boolean;
    /** Shorter title for the legend. */
    shortTitle?: string;
    /** How values show in the legend and axis. */
    format?: "price" | "volume" | "percent" | "number";
    /** How many recent bars `footprint.rows()` and `footprint.seconds()` cover (default 30, up to 1000). */
    footprintBars?: number;
  },
): void;

// ------------------------------------------------------------------ data

/** Number of bars. */
declare const n: number;
/** Index of the latest bar (n - 1). */
declare const last_bar_index: number;
declare const open: series;
declare const high: series;
declare const low: series;
declare const close: series;
declare const volume: series;
/** Bar open time, unix seconds. */
declare const time: series;
declare const hl2: series;
declare const hlc3: series;
declare const ohlc4: series;
declare const hlcc4: series;

/** Order flow from the trade tape (NaN on bars before the tape starts). */
declare const buyVolume: series;
declare const sellVolume: series;
/** buyVolume - sellVolume. */
declare const delta: series;
/** Highest and lowest running delta reached inside each bar. */
declare const deltaHigh: series;
declare const deltaLow: series;

declare const syminfo: {
  ticker: string;
  exchange: string;
  /** Minimum price move. */
  mintick: number;
  type: "futures" | "crypto" | "stock";
};

declare const timeframe: {
  /** Bar length in seconds (0 for range / tick charts). */
  seconds: number;
  /** "2m", "1H", "1D"... */
  label: string;
  isintraday: boolean;
};

/**
 * Per-price footprint of the last bars (how many: `indicator(..., { footprintBars })`), from the
 * trade tape with real aggressor sides. Like Pine's request.footprint, at 1-tick rows.
 */
declare const footprint: {
  /** Row size in ticks the footprint chart uses on Auto (20% of the 14-bar ATR when it loaded). */
  readonly autoTicks: number;
  /** First bar index that has rows (earlier bars are outside `footprintBars`). */
  readonly firstBar: number;
  available(i: number): boolean;
  /** Bar i's 1-tick rows, lowest price first (`price` = the row's bottom), or null. */
  rows(i: number): { price: series; buy: series; sell: series } | null;
  /** Bar i's trades in 1-second buckets (seconds with trades only), or null. */
  seconds(i: number): { time: series; volume: series; buy: series; open: series; close: series } | null;
};

/** The chart the script runs on. */
declare const chart: {
  /** Bars on screen (a script that reads these re-runs when the chart scrolls). */
  readonly firstVisible: number;
  readonly lastVisible: number;
  /** The theme's text and background colors. */
  readonly fgColor: color;
  readonly bgColor: color;
  /** Display time zone, e.g. "America/New_York". */
  readonly timezone: string;
};

/** Session facts per bar (CME Globex sessions; crypto: UTC days). */
declare const session: {
  /** 1 when the bar opens inside regular trading hours (9:30-16:00 ET). */
  isRth: Uint8Array;
  /** 1 on the first bar of each session. */
  isFirstBar: Uint8Array;
  /** Session number of each bar (0, 1, 2...). */
  id: Int32Array;
  /** Minutes since midnight, New York time. */
  etMinute: Int16Array;
};

// ------------------------------------------------------------------ inputs

/** Settings shown in the indicator's Settings dialog. Each returns the current value. */
declare const input: {
  int(defval: number, title: string, options?: { min?: number; max?: number; step?: number; tooltip?: string; group?: string }): number;
  float(defval: number, title: string, options?: { min?: number; max?: number; step?: number; tooltip?: string; group?: string }): number;
  bool(defval: boolean, title: string, options?: { tooltip?: string; group?: string }): boolean;
  /** A text setting; with `options` it's a dropdown. */
  string(defval: string, title: string, options?: { options?: string[]; tooltip?: string; group?: string }): string;
  color(defval: color, title: string, options?: { tooltip?: string; group?: string }): color;
  /** A price source ("close", "hl2"...): returns that series. */
  source(defval: "open" | "high" | "low" | "close" | "hl2" | "hlc3" | "ohlc4" | "hlcc4", title: string, options?: { tooltip?: string; group?: string }): series;
};

// ------------------------------------------------------------------ building series

/** Builds a series from a function of the bar index: `series(i => close[i] - open[i])`. */
declare function series(fn: (i: number) => number): series;
/** A new series of `n` values, all `fill` (NaN by default). Fill it in a loop. */
declare function newSeries(fill?: number): series;
/** True when `v` is NaN (Pine's na()). */
declare function na(v: number): boolean;
/** `v`, or `replacement` (default 0) when `v` is NaN. */
declare function nz(v: number, replacement?: number): number;
/** Prints to the editor's output (the first 200 lines of each run). */
declare function log(...values: unknown[]): void;

// ------------------------------------------------------------------ ta

/** Technical analysis on whole series (Pine semantics: NaN during warm-up, EMA seeded with an SMA). */
declare const ta: {
  sma(src: series, length: number): series;
  ema(src: series, length: number): series;
  /** Wilder's moving average (RSI / ATR smoothing). */
  rma(src: series, length: number): series;
  wma(src: series, length: number): series;
  /** Volume-weighted moving average. */
  vwma(src: series, length: number): series;
  hma(src: series, length: number): series;
  dema(src: series, length: number): series;
  tema(src: series, length: number): series;
  alma(src: series, length: number, offset?: number, sigma?: number): series;
  linreg(src: series, length: number, offset?: number): series;
  stdev(src: series, length: number): series;
  highest(src: series, length: number): series;
  lowest(src: series, length: number): series;
  /** Bars since the highest / lowest value of the last `length` bars (0 = this bar), negative like Pine. */
  highestbars(src: series, length: number): series;
  lowestbars(src: series, length: number): series;
  /** src - src[length]. */
  change(src: series, length?: number): series;
  mom(src: series, length: number): series;
  /** Percent rate of change. */
  roc(src: series, length: number): series;
  rsi(src: series, length: number): series;
  cci(src: series, length: number): series;
  /** True range series. */
  tr(): series;
  atr(length: number): series;
  stoch(src: series, high: series, low: series, length: number): series;
  /** Running total. */
  cum(src: series): series;
  /** Sum of the last `length` values. */
  sum(src: series, length: number): series;
  median(src: series, length: number): series;
  percentrank(src: series, length: number): series;
  correlation(a: series, b: series, length: number): series;
  /** On-balance volume. */
  obv(): series;
  /** Volume-weighted average price, restarting each session. */
  vwap(src?: series): series;
  /** [macd, signal, histogram]. */
  macd(src: series, fast: number, slow: number, signal: number): [series, series, series];
  /** [middle, upper, lower]. */
  bb(src: series, length: number, mult: number): [series, series, series];
  /** [diPlus, diMinus, adx]. */
  dmi(diLength: number, adxSmoothing: number): [series, series, series];
  crossover(a: seriesOrNumber, b: seriesOrNumber): Uint8Array;
  crossunder(a: seriesOrNumber, b: seriesOrNumber): Uint8Array;
  cross(a: seriesOrNumber, b: seriesOrNumber): Uint8Array;
  /** Rising for `length` bars in a row. */
  rising(src: series, length: number): Uint8Array;
  falling(src: series, length: number): Uint8Array;
  /** Bars since `cond` was last true (NaN before the first time). */
  barssince(cond: condition): series;
  /** `src` on the bar where `cond` was true, `occurrence` times ago (0 = the latest). */
  valuewhen(cond: condition, src: series, occurrence?: number): series;
  /**
   * Pivot high / low: the pivot's price, set on the bar where it is confirmed (`right` bars after
   * the pivot), NaN elsewhere, like Pine.
   */
  pivothigh(src: series, left: number, right: number): series;
  pivotlow(src: series, left: number, right: number): series;
};

/** Math on numbers (JavaScript's Math works too), plus Pine's math.sum on series. */
declare const math: {
  abs(x: number): number;
  max(...x: number[]): number;
  min(...x: number[]): number;
  avg(...x: number[]): number;
  round(x: number, precision?: number): number;
  /** Rounds to the symbol's tick size. */
  round_to_mintick(x: number): number;
  floor(x: number): number;
  ceil(x: number): number;
  sqrt(x: number): number;
  pow(x: number, y: number): number;
  log(x: number): number;
  log10(x: number): number;
  exp(x: number): number;
  sign(x: number): number;
  sum(src: series, length: number): series;
  pi: number;
};

// ------------------------------------------------------------------ colors

declare const color: {
  /** `c` with transparency 0 (solid) to 100 (invisible), like Pine. */
  "new"(c: color, transp: number): color;
  rgb(r: number, g: number, b: number, transp?: number): color;
  /** Blends from `bottomColor` to `topColor` as `value` goes from `bottom` to `top`. */
  from_gradient(value: number, bottom: number, top: number, bottomColor: color, topColor: color): color;
  /** Red, green, blue (0-255) and transparency (0-100) of a color. */
  r(c: color): number;
  g(c: color): number;
  b(c: color): number;
  t(c: color): number;
  red: color;
  green: color;
  blue: color;
  orange: color;
  yellow: color;
  purple: color;
  teal: color;
  aqua: color;
  lime: color;
  maroon: color;
  navy: color;
  olive: color;
  fuchsia: color;
  silver: color;
  gray: color;
  white: color;
  black: color;
};

// ------------------------------------------------------------------ output

/** A plot, for `fill`. */
interface PlotRef {
  readonly plotId: string;
}
/** A horizontal level, for `fill`. */
interface HLineRef {
  readonly hlineId: string;
}

/** Draws a series. The title names it in the legend and the Style tab. */
declare function plot(
  s: series,
  title: string,
  options?: {
    /** One color, or a color per bar. */
    color?: color | colors;
    linewidth?: number;
    style?: "line" | "stepline" | "histogram" | "columns" | "area" | "circles" | "cross";
    /** Baseline for histogram / columns / area (default 0). */
    histbase?: number;
    /** Shift right by this many bars (negative: left). */
    offset?: number;
    /** "none": not drawn; only used by fills. */
    display?: "all" | "none";
  },
): PlotRef;

/** A horizontal level line. */
declare function hline(price: number, title: string, options?: { color?: color; linestyle?: "solid" | "dashed" | "dotted" }): HLineRef;

/** Shades between two plots or two levels. */
declare function fill(a: PlotRef | HLineRef, b: PlotRef | HLineRef, options?: { color?: color | colors; title?: string }): void;

/** Background color behind the bars (one color, or one per bar). */
declare function bgcolor(c: color | colors): void;

/** Colors the price bars (overlay indicators). */
declare function barcolor(c: colors): void;

/** A shape on every bar where `cond` is true. */
declare function plotshape(
  cond: condition,
  options?: {
    title?: string;
    style?: "triangleup" | "triangledown" | "circle" | "diamond" | "square" | "xcross";
    location?: "abovebar" | "belowbar" | "absolute";
    /** Price for location "absolute" (a series or one number). */
    price?: seriesOrNumber;
    color?: color | colors;
    text?: string;
    size?: "tiny" | "small" | "normal" | "large" | "huge";
  },
): void;

/**
 * A text label at bar `i` (bars past the last one are fine: the empty space on the right).
 * style: "down" (above the point, default), "up" (below), "center", "left" (starts at the point,
 * text to its right), "lowerleft" / "upperleft" (starts at the point, above / below).
 * A fully transparent color draws just the text.
 */
declare function label(i: number, price: number, text: string, options?: { color?: color; textcolor?: color; style?: "up" | "down" | "center" | "left" | "lowerleft" | "upperleft"; size?: "tiny" | "small" | "normal" | "large" | "huge" | number }): void;

/** A shape at bar `i` and a price (bars past the last one are fine). */
declare function shape(
  i: number,
  price: number,
  options?: {
    style?: "circle" | "triangleup" | "triangledown" | "diamond" | "square" | "xcross";
    color?: color;
    /** A size name, or the size in pixels (roughly the radius). */
    size?: "tiny" | "small" | "normal" | "large" | "huge" | number;
  },
): void;

/**
 * A rectangle from bar `i1` to `i2` (each edge half a bar out from the bar's center, so
 * fractional indexes place it exactly), between two prices. Text sits centered inside, as large
 * as fits up to `textsize`.
 */
declare function box(
  i1: number,
  i2: number,
  top: number,
  bottom: number,
  options?: { bgcolor?: color; border?: color; borderWidth?: number; dashed?: boolean; extendRight?: boolean; text?: string; textcolor?: color; textsize?: "tiny" | "small" | "normal" | "large" | "huge" | number },
): void;

/** A line from (bar i1, price1) to (bar i2, price2). */
declare function line(i1: number, price1: number, i2: number, price2: number, options?: { color?: color; width?: number; dashed?: boolean; extendRight?: boolean; text?: string }): void;

/**
 * Raises an alert on bar `bar` (default: the latest bar) with a message. An alert set on this
 * script in the Alerts panel ("Any alert() call") fires when that bar is the live bar, or when it
 * closes for "once per bar close". Call it inside your bar loop, for the bars that qualify.
 *
 * @example
 * for (let i = 1; i < n; i++) if (delta[i - 1] < 0 && delta[i] > 0) alert(`Delta flipped up at ${close[i]}`, i);
 */
declare function alert(message: string, bar?: number): void;

/**
 * Offers a condition that alerts can watch (like Pine's alertcondition). Pick it by its title when
 * you set an alert on this script. `message` is the default alert message.
 *
 * @example
 * alertcondition(ta.crossover(close, ta.ema(close, 20)), "Close above EMA 20", "MNQ closed above the EMA");
 */
declare function alertcondition(condition: ArrayLike<number | boolean> | boolean, title?: string, message?: string): void;
