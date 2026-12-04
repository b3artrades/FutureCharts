/**
 * Chart colors and fonts. The app's appearance settings (src/ui/themes.ts)
 * replace the active theme; charts read it on every draw.
 *
 * `tc()` re-colors the stock colors that chart types and indicators use by
 * default (TradingView's teal / red / blue / grays) to the active theme, so a
 * preset colors the whole chart. A color the user picked is left alone.
 */
export interface ChartTheme {
  background: string;
  grid: string;
  text: string;
  textStrong: string;
  muted: string;
  border: string;
  up: string;
  down: string;
  volumeUp: string;
  volumeDown: string;
  /** Line charts, blue indicator lines. */
  line: string;
  accent: string;
  /** Neutral / mixed readings (oscillator mid zones, neutral regimes). */
  neutral: string;
  /** Signal lines and strong highlights. */
  highlight: string;
  crosshair: string;
  crosshairLabel: string;
  watermark: string;
  font: string;
  /** Axis and legend text size (px). */
  fontSize: number;
}

export const DARK: ChartTheme = {
  background: "#131722",
  grid: "rgba(42, 46, 57, 0.6)",
  text: "#b2b5be",
  textStrong: "#d1d4dc",
  muted: "#787b86",
  border: "#2a2e39",
  up: "#26a69a",
  down: "#ef5350",
  volumeUp: "rgba(38, 166, 154, 0.35)",
  volumeDown: "rgba(239, 83, 80, 0.35)",
  line: "#2962ff",
  accent: "#2962ff",
  neutral: "#9d4edd",
  highlight: "#ffc107",
  crosshair: "#758696",
  crosshairLabel: "#363a45",
  watermark: "rgba(178, 181, 190, 0.06)",
  font: `-apple-system, BlinkMacSystemFont, "Trebuchet MS", Roboto, Ubuntu, sans-serif`,
  fontSize: 12,
};

let active: ChartTheme = DARK;
/** Stock color (lowercase #rrggbb) -> theme color; null = draw stock colors as they are. */
let remap: Map<string, [string, number]> | null = null;
const cache = new Map<string, string>();

export const chartTheme = (): ChartTheme => active;

/**
 * Sets the theme charts draw with. `recolor` false keeps the stock indicator
 * and candle colors (the Basic preset without changes).
 */
export function setChartTheme(t: ChartTheme, recolor: boolean): void {
  active = t;
  cache.clear();
  if (!recolor) {
    remap = null;
    return;
  }
  // Stock color -> [theme role color, opacity multiplier]. Bullish / bearish, buy / sell and
  // positive / negative colors follow the theme (light and dark shades become see-through
  // versions); signal-line orange and POC yellow become the highlight. Colors that only tell
  // lines apart (purple, yellow, pink, cyan MAs) keep their own hues.
  const m = new Map<string, [string, number]>();
  const role = (c: string, list: string[], k = 1) => {
    for (const x of list) m.set(x, [c, k]);
  };
  // Base bull / bear colors.
role(t.up, ["#089981","#26a69a","#4caf50","#43a047","#17dfad","#009688","#26c6da"]);
role(t.down, ["#f23645","#ef5350","#ff5252","#ff0583","#dd326b"]);
// Bright "strong" shades: a lighter version of the theme color, so imbalances,
// traps and strong bars still stand out from the base color.
const [upHi, dnHi] = brightPair(t.up, t.down);
role(upHi, ["#00e676","#00ff00","#3aff17","#00e60f","#05ff9b","#69f0ae"]);
role(dnHi, ["#ff1744","#ff0000","#fd1707","#fc0400","#d50000"]);
// Sell order bubbles: their own shade, kept apart from the down candles under them.
role(bubbleSellFor(t.up, t.down), [STOCK_BUBBLE_SELL]);
// Pale and dark shades keep their weight through transparency.
role(t.up, ["#b2dfdb","#a5d6a7"], 0.45); role(t.up, ["#1b5e20","#00b36b","#008000"], 0.6);
role(t.down, ["#ffcdd2","#fccbcd","#ff8a80","#ef9a9a"], 0.45); role(t.down, ["#b71c1c","#800000","#80000b","#880e4f","#b8005d"], 0.6);
// Signal lines (MACD signal, %D, ...) are orange next to a blue main line. Several
// themes use one color for lines and highlights, so fall back to the neutral color
// there to keep the two lines apart.
const lr = rgbOf(t.line), hr = rgbOf(t.highlight);
const near = !!lr && !!hr && Math.hypot(lr[0] - hr[0], lr[1] - hr[1], lr[2] - hr[2]) < 90;
const signal = near ? mixColor(t.neutral, "#ffffff", 0.35, 1) : t.highlight;
role(t.line, ["#2962ff"]); role(t.highlight, ["#ffc107","#ffd600"]); role(signal, ["#ff6d00"]);
role(t.textStrong, ["#d1d4dc"]);
  role(t.text, ["#b2b5be"]);
  role(t.muted, ["#787b86"]);
  role(t.neutral, ["#9d4edd"]);
  remap = m;
}

/**
 * Stock colors for indicators that follow the theme: drawn as-is on Basic,
 * replaced by the theme's colors on every other preset (see `tc`). Per-bar
 * gradients should mix `themed()` colors at compute time instead.
 */
export const STOCK = { up: "#26a69a", down: "#ef5350", neutral: "#9d4edd", highlight: "#ffc107", line: "#2962ff", text: "#d1d4dc", muted: "#787b86" } as const;

/** The active theme's colors for the stock roles. */
export function themed(): { up: string; down: string; neutral: string; highlight: string; line: string; text: string; muted: string } {
  return { up: tc(STOCK.up), down: tc(STOCK.down), neutral: tc(STOCK.neutral), highlight: tc(STOCK.highlight), line: tc(STOCK.line), text: tc(STOCK.text), muted: tc(STOCK.muted) };
}

/** Blend of two colors, t = 0..1 (Pine's color.from_gradient between two stops). */
const colorCache = new Map<string, string>();
const cached = (key: string, make: () => string): string => {
  let v = colorCache.get(key);
  if (v === undefined) {
    if (colorCache.size > 20000) colorCache.clear();
    colorCache.set(key, (v = make()));
  }
  return v;
};

export function mixColor(a: string, b: string, t: number, alphaOut = 1): string {
  const k = Math.round(Math.max(0, Math.min(1, t)) * 200) / 200;
  return cached(`m${a}|${b}|${k}|${alphaOut}`, () => mixRaw(a, b, k, alphaOut));
}

function mixRaw(a: string, b: string, t: number, alphaOut: number): string {
  const x = rgbOf(a) ?? [0, 0, 0, 1];
  const y = rgbOf(b) ?? [0, 0, 0, 1];
  const k = Math.max(0, Math.min(1, t));
  const ch = (q: number) => Math.round(x[q] + (y[q] - x[q]) * k);
  return `rgba(${ch(0)}, ${ch(1)}, ${ch(2)}, ${+(alphaOut * (x[3] + (y[3] - x[3]) * k)).toFixed(3)})`;
}

/** A color with transparency (0 = invisible, 1 = solid), like Pine's color.new with transparency (1 - a) * 100. */
export function withAlpha(c: string, a: number): string {
  return cached(`a${c}|${a}`, () => {
    const v = rgbOf(c) ?? [0, 0, 0, 1];
    return `rgba(${v[0]}, ${v[1]}, ${v[2]}, ${+(v[3] * a).toFixed(3)})`;
  });
}

const hex2 = (n: number) => n.toString(16).padStart(2, "0");

/**
 * Neon version of a color: its hue at full saturation and mid lightness (greys only get lighter).
 */
export function neon(c: string): string {
  const v = rgbOf(c);
  if (!v) return c;
  const [r, g, b] = [v[0] / 255, v[1] / 255, v[2] / 255];
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  const d = mx - mn;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  const s2 = s < 0.12 ? s : 1;
  const l2 = s < 0.12 ? Math.max(l, 0.62) : Math.min(Math.max(l, 0.5), 0.6);
  // HSL -> RGB.
  const C = (1 - Math.abs(2 * l2 - 1)) * s2;
  const X = C * (1 - Math.abs((h % 2) - 1));
  const m = l2 - C / 2;
  const [r1, g1, b1] = h < 1 ? [C, X, 0] : h < 2 ? [X, C, 0] : h < 3 ? [0, C, X] : h < 4 ? [0, X, C] : h < 5 ? [X, 0, C] : [C, 0, X];
  return "#" + [r1, g1, b1].map((x) => hex2(Math.round((x + m) * 255))).join("");
}

/**
 * Bright ("strong") up / down shades for a theme: neon versions of its colors. Themes whose up
 * and down share a hue (Matrix, Arctic, Ultraviolet) would end up with two near-identical neons,
 * so those keep their own contrast and only get lighter.
 */
export function brightPair(up: string, down: string): [string, string] {
  const a = neon(up);
  const b = neon(down);
  const x = rgbOf(a);
  const y = rgbOf(b);
  const far = x && y && Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) >= 110;
  return far ? [a, b] : [mixColor(up, "#ffffff", 0.3), mixColor(down, "#ffffff", 0.3)];
}

/** Stock sell color of order bubbles (Liquidity Heatmap dots, Large Trades): the Basic theme's value. */
export const STOCK_BUBBLE_SELL = "#ff3dab";
/** The sell bubbles' old default, the same red as other "strong sell" colors (kept settings are moved off it). */
const OLD_BUBBLE_SELL = "#ff1744";

/** A sell-bubble color an indicator was given: the old red default becomes the bubble color. */
export function bubbleSell(c: string): string {
  return c.toLowerCase() === OLD_BUBBLE_SELL ? STOCK_BUBBLE_SELL : c;
}

function hslHex(h: number, s: number, l: number): string {
  const C = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const X = C * (1 - Math.abs((hp % 2) - 1));
  const m = l - C / 2;
  const [r1, g1, b1] = hp < 1 ? [C, X, 0] : hp < 2 ? [X, C, 0] : hp < 3 ? [0, C, X] : hp < 4 ? [0, X, C] : hp < 5 ? [X, 0, C] : [C, 0, X];
  return "#" + [r1, g1, b1].map((x) => hex2(Math.round((x + m) * 255))).join("");
}

function hueOf(c: string): number | null {
  const v = rgbOf(c);
  if (!v) return null;
  const [r, g, b] = [v[0] / 255, v[1] / 255, v[2] / 255];
  const mx = Math.max(r, g, b);
  const d = mx - Math.min(r, g, b);
  if (d < 0.05) return null;
  const h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return h * 60;
}

const dist = (a: string, b: string) => {
  const x = rgbOf(a);
  const y = rgbOf(b);
  return x && y ? Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) : 999;
};

/**
 * Sell-bubble color for a theme: its down color turned toward pink and lightened, so
 * sell bubbles stand apart from the down candles (and from the buy bubbles) they sit on.
 */
export function bubbleSellFor(up: string, down: string): string {
  const h = hueOf(down) ?? 355;
  const buy = brightPair(up, down)[0];
  // Smallest turn toward pink that clears both; otherwise the hue furthest from both.
  let best = "";
  let bestScore = -1;
  for (const turn of [-25, -35, -45, -60, 25, 40, 60, 120, 180, -120]) {
    const hue = (((h + turn) % 360) + 360) % 360;
    // Never green for sells (unless the theme's own down color is green).
    if (hue > 80 && hue < 170 && !(h > 80 && h < 170)) continue;
    const c = hslHex(hue, 1, 0.62);
    const dd = dist(c, down);
    const db = dist(c, buy);
    if (dd >= 90 && db >= 150) return c;
    const score = Math.min(dd / 90, db / 150);
    if (score > bestScore) [best, bestScore] = [c, score];
  }
  return best;
}

/** #rrggbb of any CSS hex / rgb() color, or null. */
export function rgbOf(c: string): [number, number, number, number] | null {
  if (c[0] === "#") {
    const h = c.slice(1);
    if (h.length === 3 || h.length === 4) {
      const v = [...h].map((x) => parseInt(x + x, 16));
      return [v[0], v[1], v[2], h.length === 4 ? v[3] / 255 : 1];
    }
    if (h.length === 6 || h.length === 8) {
      const v = [0, 2, 4, 6].map((k) => parseInt(h.slice(k, k + 2), 16));
      return [v[0], v[1], v[2], h.length === 8 ? v[3] / 255 : 1];
    }
    return null;
  }
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(c);
  return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : null;
}

/** Theme color for a stock default color (keeps its transparency); other colors unchanged. */
export function tc(c: string): string;
export function tc(c: string | undefined): string | undefined;
export function tc(c: string | undefined): string | undefined {
  if (!remap || !c) return c;
  const hit = cache.get(c);
  if (hit !== undefined) return hit;
  let out = c;
  const v = rgbOf(c);
  if (v) {
    const hit = remap.get(`#${hex2(v[0])}${hex2(v[1])}${hex2(v[2])}`);
    if (hit) {
      const [to, k] = hit;
      const t = rgbOf(to);
      const a = v[3] * (t ? t[3] : 1) * k;
      out = !t ? to : a >= 1 ? to : `rgba(${t[0]}, ${t[1]}, ${t[2]}, ${+a.toFixed(3)})`;
    }
  }
  if (cache.size > 2000) cache.clear();
  cache.set(c, out);
  return out;
}

/** Readable text color on a background color: white, or near-black on bright colors. */
export function textOn(bg: string): string {
  const v = rgbOf(bg);
  if (!v) return "#fff";
  const lum = (0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]) / 255;
  return lum > 0.62 ? "#0b0e14" : "#fff";
}

/** The color with exactly this opacity (0..1), whatever its own alpha. */
export function setAlpha(c: string, a: number): string {
  const v = rgbOf(c) ?? [0, 0, 0, 1];
  return `rgba(${v[0]}, ${v[1]}, ${v[2]}, ${+a.toFixed(3)})`;
}
