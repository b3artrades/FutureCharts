/**
 * Candlestick patterns (TradingView "All Candlestick Patterns" style) and
 * inside / outside bar markers.
 */
import * as ta from "../ta";
import type { IndicatorDef, Label, Marker } from "../types";
import { C, alpha, bool, num, str } from "../util";

const CAT = "Patterns";

type Kind = "bull" | "bear" | "neutral";

interface PatternDef {
  name: string;
  abbr: string;
  kind: Kind;
  /** Candles in the pattern (label sits on the last one). */
  bars: number;
}

/** Order matters: on a bar where several match, the first listed wins. */
const PATTERNS: PatternDef[] = [
  { name: "Morning Doji Star", abbr: "MDS", kind: "bull", bars: 3 },
  { name: "Evening Doji Star", abbr: "EDS", kind: "bear", bars: 3 },
  { name: "Morning Star", abbr: "MS", kind: "bull", bars: 3 },
  { name: "Evening Star", abbr: "ES", kind: "bear", bars: 3 },
  { name: "Three White Soldiers", abbr: "3WS", kind: "bull", bars: 3 },
  { name: "Three Black Crows", abbr: "3BC", kind: "bear", bars: 3 },
  { name: "Rising Three Methods", abbr: "R3M", kind: "bull", bars: 5 },
  { name: "Falling Three Methods", abbr: "F3M", kind: "bear", bars: 5 },
  { name: "Bullish Kicking", abbr: "K", kind: "bull", bars: 2 },
  { name: "Bearish Kicking", abbr: "K", kind: "bear", bars: 2 },
  { name: "Bullish Engulfing", abbr: "BE", kind: "bull", bars: 2 },
  { name: "Bearish Engulfing", abbr: "BE", kind: "bear", bars: 2 },
  { name: "Piercing Line", abbr: "P", kind: "bull", bars: 2 },
  { name: "Dark Cloud Cover", abbr: "DCC", kind: "bear", bars: 2 },
  { name: "Bullish Harami", abbr: "BH", kind: "bull", bars: 2 },
  { name: "Bearish Harami", abbr: "BH", kind: "bear", bars: 2 },
  { name: "Bullish Harami Cross", abbr: "HC", kind: "bull", bars: 2 },
  { name: "Bearish Harami Cross", abbr: "HC", kind: "bear", bars: 2 },
  { name: "Tweezer Bottom", abbr: "TB", kind: "bull", bars: 2 },
  { name: "Tweezer Top", abbr: "TT", kind: "bear", bars: 2 },
  { name: "Hammer", abbr: "H", kind: "bull", bars: 1 },
  { name: "Inverted Hammer", abbr: "IH", kind: "bull", bars: 1 },
  { name: "Hanging Man", abbr: "HM", kind: "bear", bars: 1 },
  { name: "Shooting Star", abbr: "SS", kind: "bear", bars: 1 },
  { name: "Dragonfly Doji", abbr: "DD", kind: "bull", bars: 1 },
  { name: "Gravestone Doji", abbr: "GD", kind: "bear", bars: 1 },
  { name: "Bullish Marubozu", abbr: "M", kind: "bull", bars: 1 },
  { name: "Bearish Marubozu", abbr: "M", kind: "bear", bars: 1 },
  { name: "Doji", abbr: "D", kind: "neutral", bars: 1 },
  { name: "Spinning Top", abbr: "ST", kind: "neutral", bars: 1 },
];

export const PATTERN_NAMES = PATTERNS.map((p) => p.name);

export const PATTERN_DEFS: IndicatorDef[] = [
  {
    id: "candle-patterns",
    name: "All Candlestick Patterns",
    short: "Patterns",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "trend", label: "Trend detection", type: "select", default: "SMA50", options: ["SMA50", "SMA50, SMA200", "None"] },
      { id: "kind", label: "Pattern type", type: "select", default: "Both", options: ["Both", "Bullish", "Bearish"] },
      { id: "neutral", label: "Include neutral (doji, spinning top)", type: "bool", default: false },
      { id: "single", label: "Include one-candle patterns", type: "bool", default: true },
      { id: "text", label: "Label text", type: "select", default: "Short", options: ["Short", "Full name"] },
      { id: "bodyLen", label: "Average body length", type: "int", default: 14, min: 2, max: 200 },
      { id: "lookback", label: "Scan last N bars", type: "int", default: 10000, min: 100, max: 500000 },
    ],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const { open: O, high: H, low: L, close: Cl } = ctx.bars;
      const body = new Float64Array(n);
      for (let i = 0; i < n; i++) body[i] = Math.abs(Cl[i] - O[i]);
      const bodyAvg = ta.ema(body, num(inp, "bodyLen"));
      const close = ctx.source("close");
      const sma50 = ta.sma(close, 50);
      const sma200 = ta.sma(close, 200);
      const tr = str(inp, "trend");
      const up = (i: number) => (tr === "None" ? true : tr === "SMA50" ? close[i] > sma50[i] : close[i] > sma50[i] && sma50[i] > sma200[i]);
      const down = (i: number) => (tr === "None" ? true : tr === "SMA50" ? close[i] < sma50[i] : close[i] < sma50[i] && sma50[i] < sma200[i]);

      const range = (i: number) => H[i] - L[i];
      const top = (i: number) => Math.max(O[i], Cl[i]);
      const bot = (i: number) => Math.min(O[i], Cl[i]);
      const upper = (i: number) => H[i] - top(i);
      const lower = (i: number) => bot(i) - L[i];
      const white = (i: number) => Cl[i] > O[i];
      const black = (i: number) => Cl[i] < O[i];
      const small = (i: number) => body[i] < bodyAvg[i];
      const long = (i: number) => body[i] > bodyAvg[i];
      const doji = (i: number) => range(i) > 0 && body[i] <= range(i) * 0.05;
      const mid = (i: number) => (O[i] + Cl[i]) / 2;
      const tol = ctx.spec.tickSize * 1.5;

      const test: Record<string, (i: number) => boolean> = {
        "Morning Doji Star": (i) => down(i - 2) && long(i - 2) && black(i - 2) && doji(i - 1) && top(i - 1) < bot(i - 2) && white(i) && Cl[i] > mid(i - 2),
        "Evening Doji Star": (i) => up(i - 2) && long(i - 2) && white(i - 2) && doji(i - 1) && bot(i - 1) > top(i - 2) && black(i) && Cl[i] < mid(i - 2),
        "Morning Star": (i) => down(i - 2) && long(i - 2) && black(i - 2) && small(i - 1) && top(i - 1) < bot(i - 2) && white(i) && long(i) && Cl[i] > mid(i - 2),
        "Evening Star": (i) => up(i - 2) && long(i - 2) && white(i - 2) && small(i - 1) && bot(i - 1) > top(i - 2) && black(i) && long(i) && Cl[i] < mid(i - 2),
        "Three White Soldiers": (i) =>
          [i - 2, i - 1, i].every((k) => white(k) && long(k) && upper(k) < body[k] * 0.3) && O[i - 1] > O[i - 2] && O[i - 1] < Cl[i - 2] && O[i] > O[i - 1] && O[i] < Cl[i - 1] && Cl[i] > Cl[i - 1] && Cl[i - 1] > Cl[i - 2],
        "Three Black Crows": (i) =>
          [i - 2, i - 1, i].every((k) => black(k) && long(k) && lower(k) < body[k] * 0.3) && O[i - 1] < O[i - 2] && O[i - 1] > Cl[i - 2] && O[i] < O[i - 1] && O[i] > Cl[i - 1] && Cl[i] < Cl[i - 1] && Cl[i - 1] < Cl[i - 2],
        "Rising Three Methods": (i) =>
          up(i - 4) && long(i - 4) && white(i - 4) && [i - 3, i - 2, i - 1].every((k) => small(k) && H[k] < H[i - 4] && L[k] > L[i - 4]) && long(i) && white(i) && Cl[i] > Cl[i - 4],
        "Falling Three Methods": (i) =>
          down(i - 4) && long(i - 4) && black(i - 4) && [i - 3, i - 2, i - 1].every((k) => small(k) && H[k] < H[i - 4] && L[k] > L[i - 4]) && long(i) && black(i) && Cl[i] < Cl[i - 4],
        "Bullish Kicking": (i) => black(i - 1) && long(i - 1) && upper(i - 1) <= tol && lower(i - 1) <= tol && white(i) && long(i) && upper(i) <= tol && lower(i) <= tol && L[i] > H[i - 1],
        "Bearish Kicking": (i) => white(i - 1) && long(i - 1) && upper(i - 1) <= tol && lower(i - 1) <= tol && black(i) && long(i) && upper(i) <= tol && lower(i) <= tol && H[i] < L[i - 1],
        "Bullish Engulfing": (i) => down(i) && black(i - 1) && small(i - 1) && white(i) && long(i) && Cl[i] >= O[i - 1] && O[i] <= Cl[i - 1] && (Cl[i] > O[i - 1] || O[i] < Cl[i - 1]),
        "Bearish Engulfing": (i) => up(i) && white(i - 1) && small(i - 1) && black(i) && long(i) && Cl[i] <= O[i - 1] && O[i] >= Cl[i - 1] && (Cl[i] < O[i - 1] || O[i] > Cl[i - 1]),
        "Piercing Line": (i) => down(i - 1) && black(i - 1) && long(i - 1) && white(i) && O[i] <= L[i - 1] && Cl[i] > mid(i - 1) && Cl[i] < O[i - 1],
        "Dark Cloud Cover": (i) => up(i - 1) && white(i - 1) && long(i - 1) && black(i) && O[i] >= H[i - 1] && Cl[i] < mid(i - 1) && Cl[i] > O[i - 1],
        "Bullish Harami": (i) => down(i - 1) && long(i - 1) && black(i - 1) && white(i) && small(i) && H[i] <= top(i - 1) && L[i] >= bot(i - 1),
        "Bearish Harami": (i) => up(i - 1) && long(i - 1) && white(i - 1) && black(i) && small(i) && H[i] <= top(i - 1) && L[i] >= bot(i - 1),
        "Bullish Harami Cross": (i) => down(i - 1) && long(i - 1) && black(i - 1) && doji(i) && H[i] <= top(i - 1) && L[i] >= bot(i - 1),
        "Bearish Harami Cross": (i) => up(i - 1) && long(i - 1) && white(i - 1) && doji(i) && H[i] <= top(i - 1) && L[i] >= bot(i - 1),
        "Tweezer Bottom": (i) => down(i - 1) && black(i - 1) && white(i) && Math.abs(L[i] - L[i - 1]) <= tol && !doji(i - 1) && !doji(i),
        "Tweezer Top": (i) => up(i - 1) && white(i - 1) && black(i) && Math.abs(H[i] - H[i - 1]) <= tol && !doji(i - 1) && !doji(i),
        Hammer: (i) => down(i) && small(i) && body[i] > 0 && lower(i) >= 2 * body[i] && upper(i) <= body[i] * 0.3,
        "Inverted Hammer": (i) => down(i) && small(i) && body[i] > 0 && upper(i) >= 2 * body[i] && lower(i) <= body[i] * 0.3,
        "Hanging Man": (i) => up(i) && small(i) && body[i] > 0 && lower(i) >= 2 * body[i] && upper(i) <= body[i] * 0.3,
        "Shooting Star": (i) => up(i) && small(i) && body[i] > 0 && upper(i) >= 2 * body[i] && lower(i) <= body[i] * 0.3,
        "Dragonfly Doji": (i) => doji(i) && upper(i) <= range(i) * 0.1 && lower(i) >= range(i) * 0.6,
        "Gravestone Doji": (i) => doji(i) && lower(i) <= range(i) * 0.1 && upper(i) >= range(i) * 0.6,
        "Bullish Marubozu": (i) => white(i) && long(i) && upper(i) <= body[i] * 0.05 && lower(i) <= body[i] * 0.05,
        "Bearish Marubozu": (i) => black(i) && long(i) && upper(i) <= body[i] * 0.05 && lower(i) <= body[i] * 0.05,
        Doji: (i) => doji(i) && upper(i) > range(i) * 0.1 && lower(i) > range(i) * 0.1,
        "Spinning Top": (i) => !doji(i) && small(i) && upper(i) >= body[i] && lower(i) >= body[i],
      };

      const kind = str(inp, "kind");
      const active = PATTERNS.filter(
        (p) =>
          (p.kind === "neutral" ? bool(inp, "neutral") : kind === "Both" || (kind === "Bullish") === (p.kind === "bull")) && (p.bars > 1 || bool(inp, "single")),
      );
      const full = str(inp, "text") === "Full name";
      const labels: Label[] = [];
      for (let i = Math.max(4, n - num(inp, "lookback")); i < n; i++) {
        if (!(bodyAvg[i] > 0)) continue;
        for (const p of active) {
          if (!test[p.name](i)) continue;
          const col = p.kind === "bull" ? C.green : p.kind === "bear" ? C.red : C.gray;
          labels.push({ i, price: p.kind === "bull" ? L[i] : H[i], text: full ? p.name : p.abbr, color: alpha(col, 0.85), position: p.kind === "bull" ? "below" : "above", minSpacing: full ? 8 : 3 });
          break;
        }
      }
      return { labels };
    },
  },
  {
    id: "inside-outside",
    name: "Inside / outside bar markers",
    short: "In/Out bars",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "inside", label: "Inside bars", type: "bool", default: true },
      { id: "outside", label: "Outside bars", type: "bool", default: true },
      { id: "color", label: "Color candles", type: "bool", default: false },
      { id: "markers", label: "Show markers", type: "bool", default: true },
    ],
    compute: (ctx, inp) => {
      const { high, low } = ctx.bars;
      const markers: Marker[] = [];
      const barColors: (string | null)[] | undefined = bool(inp, "color") ? new Array(ctx.n).fill(null) : undefined;
      for (let i = 1; i < ctx.n; i++) {
        const ins = high[i] < high[i - 1] && low[i] > low[i - 1];
        const out = high[i] > high[i - 1] && low[i] < low[i - 1];
        if (ins && bool(inp, "inside")) {
          if (bool(inp, "markers")) markers.push({ i, shape: "square", position: "above", color: C.yellow, text: "IN", size: 5 });
          if (barColors) barColors[i] = C.yellow;
        } else if (out && bool(inp, "outside")) {
          if (bool(inp, "markers")) markers.push({ i, shape: "diamond", position: "below", color: C.purple, text: "OUT", size: 5 });
          if (barColors) barColors[i] = C.purple;
        }
      }
      return { markers, barColors };
    },
  },
];
