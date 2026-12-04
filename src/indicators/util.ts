import { tzOffset } from "../time";
import type { ComputeContext, InputDef, Inputs, Label } from "./types";

export const C = {
  blue: "#2962FF",
  orange: "#FF6D00",
  purple: "#7E57C2",
  teal: "#26A69A",
  green: "#089981",
  red: "#F23645",
  yellow: "#FDD835",
  gray: "#787B86",
  white: "#D1D4DC",
  pink: "#E91E63",
  cyan: "#00BCD4",
};

/** rgba() from a #rrggbb color. */
/** Color with opacity `a` (absolute). Accepts #rgb / #rrggbb(aa) and rgb() / rgba(). */
export function alpha(color: string, a: number): string {
  if (color[0] !== "#") {
    const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(color);
    return m ? `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${a})` : color;
  }
  let h = color.slice(1);
  if (h.length <= 4) h = [...h].map((x) => x + x).join("");
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export const srcInput = (def = "close"): InputDef => ({ id: "source", label: "Source", type: "source", default: def });
export const lenInput = (def: number, label = "Length", id = "length"): InputDef => ({ id, label, type: "int", default: def, min: 1, max: 5000 });

export const num = (inp: Inputs, id: string) => Number(inp[id]);
export const str = (inp: Inputs, id: string) => String(inp[id]);
export const bool = (inp: Inputs, id: string) => Boolean(inp[id]);

export function sourceOf(ctx: ComputeContext, inp: Inputs, id = "source"): Float64Array {
  return ctx.source(str(inp, id));
}

/** Parses "YYYY-MM-DD HH:MM" in a time zone; returns unix seconds or NaN. */
export function parseDateTime(text: string, tz: string): number {
  const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*$/.exec(text);
  if (!m) return NaN;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)) / 1000;
  let t = wall - tzOffset(wall, tz);
  t = wall - tzOffset(t, tz);
  return t;
}

/** Iterates contiguous runs of bars sharing a key (e.g. a session id). */
export function forEachRun(keys: ArrayLike<number>, fn: (start: number, end: number) => void): void {
  const n = keys.length;
  let s = 0;
  for (let i = 1; i <= n; i++) {
    if (i === n || keys[i] !== keys[s]) {
      fn(s, i - 1);
      s = i;
    }
  }
}

/** TradingView-style Buy / Sell label bubbles where a direction series (1 / -1) flips. */
export function flipLabels(ctx: ComputeContext, dir: ArrayLike<number>): Label[] {
  const out: Label[] = [];
  for (let i = 1; i < dir.length; i++) {
    if (dir[i] === 1 && dir[i - 1] === -1) out.push({ i, price: ctx.bars.low[i], text: "Buy", color: "#089981", position: "below" });
    else if (dir[i] === -1 && dir[i - 1] === 1) out.push({ i, price: ctx.bars.high[i], text: "Sell", color: "#F23645", position: "above" });
  }
  return out;
}

export const labelsInput: InputDef = { id: "labels", label: "Show buy / sell labels", type: "bool", default: true };
