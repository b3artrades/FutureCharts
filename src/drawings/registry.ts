/** All drawing tools and how the left toolbar groups them. */
import { CHANNELS } from "./tools/channels";
import { FIBS } from "./tools/fib";
import { FIB2 } from "./tools/fib2";
import { LINES } from "./tools/lines";
import { MISC } from "./tools/misc";
import { MISC2 } from "./tools/misc2";
import { PATTERNS } from "./tools/patterns";
import type { ToolDef } from "./types";

export const TOOLS: ToolDef[] = [...LINES, ...CHANNELS, ...FIBS, ...FIB2, ...PATTERNS, ...MISC, ...MISC2];

const byId = new Map(TOOLS.map((t) => [t.id, t]));
export const findTool = (id: string | null | undefined) => (id ? byId.get(id) : undefined);

export interface ToolGroup {
  id: string;
  title: string;
  /** Default tool shown on the button. */
  first: string;
}

/** Toolbar buttons in order (each opens a flyout with its tools, by section). */
export const GROUPS: ToolGroup[] = [
  { id: "lines", title: "Lines, channels and pitchforks", first: "trendline" },
  { id: "fib", title: "Fibonacci and Gann", first: "fibretracement" },
  { id: "patterns", title: "Patterns, Elliott waves and cycles", first: "xabcd" },
  { id: "forecast", title: "Forecasting, volume-based and measurers", first: "longposition" },
  { id: "shapes", title: "Brushes, arrows and shapes", first: "brush" },
  { id: "text", title: "Text and notes", first: "text" },
];

/** Menu sections in TradingView's order. */
const SECTION_ORDER = ["Lines", "Channels", "Pitchforks", "Fibonacci", "Gann", "Chart patterns", "Elliott waves", "Cycles", "Forecasting", "Volume-based", "Measurers", "Brushes", "Arrows", "Shapes", "Text and notes"];

export const toolsIn = (group: string) =>
  TOOLS.filter((t) => t.group === group)
    .map((t, k) => ({ t, k }))
    .sort((a, b) => SECTION_ORDER.indexOf(a.t.section) - SECTION_ORDER.indexOf(b.t.section) || a.k - b.k)
    .map((x) => x.t);
