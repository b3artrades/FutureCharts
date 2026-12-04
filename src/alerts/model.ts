/**
 * Alerts: what a rule is, how it's stored, and the pieces of it people read (summaries,
 * message templates, trading sessions).
 *
 * A rule watches one symbol and timeframe. It either has conditions (a tree of AND / OR groups
 * over price, volume, order flow, indicator values, drawings and fixed values) or follows a
 * Chartscript script's alert() calls or one of its alertcondition()s.
 */
import type { Inputs } from "../indicators/types";

export type OperandKind =
  | "close"
  | "open"
  | "high"
  | "low"
  | "volume"
  | "delta"
  | "buyVolume"
  | "sellVolume"
  | "largestTrade"
  | "stackedBuy"
  | "stackedSell"
  | "indicator"
  | "drawing"
  | "value";

export interface IndicatorRef {
  /** Indicator id (built-in, or "cs:<script>"). */
  id: string;
  inputs: Inputs;
  /** Which output (plot id). */
  plot: string;
  /** How it reads in the UI ("RSI 14 · RSI"). */
  label: string;
}

export interface DrawingRef {
  id: string;
  tool: string;
  /** How it reads in the UI ("Trendline", "Fib retracement"). */
  label: string;
}

export interface Operand {
  kind: OperandKind;
  /** "value": the number. */
  value?: number;
  indicator?: IndicatorRef;
  drawing?: DrawingRef;
  /** Stacked imbalances: how much bigger one side must be (3 = 300%). */
  ratio?: number;
}

export type Op = "cross" | "crossUp" | "crossDown" | "gt" | "lt" | "enter" | "exit" | "inside" | "outside" | "up" | "down" | "upPct" | "downPct";

export interface Leaf {
  kind: "cond";
  left: Operand;
  op: Op;
  /** Crossing, greater / less than: what it's compared with (a value, indicator or line drawing). */
  right?: Operand;
  /** Channel conditions: the bounds (values or indicators), or `right` as a channel / box drawing. */
  lower?: Operand;
  upper?: Operand;
  /** Moving up / down: by how much (price units or %), within how many bars. */
  amount?: number;
  bars?: number;
}

export interface Group {
  kind: "group";
  join: "and" | "or";
  items: (Leaf | Group)[];
}

export interface ScriptWhen {
  kind: "script";
  scriptId: string;
  inputs: Inputs;
  /** An alertcondition() title, or null for any alert() call. */
  condition: string | null;
}

export type Frequency = "once" | "bar" | "close" | "minute";

/** "all", "rth" (9:30–16:00 New York, weekdays), or custom hours in a time zone. */
export type SessionFilter = "all" | "rth" | { from: string; to: string; tz: string };

export interface AlertRule {
  id: string;
  name: string;
  enabled: boolean;
  symbol: string;
  /** Timeframe id ("2m"). */
  tf: string;
  when: Group | ScriptWhen;
  frequency: Frequency;
  /** Stops after this time (Unix ms), or never. */
  expires: number | null;
  session: SessionFilter;
  /** Message template ("{symbol} crossed {value}"). Empty: a description of the condition. */
  message: string;
  sound: string;
  /** Windows notification too. */
  notify: boolean;
  created: number;
  fired: number;
  lastFired: number | null;
  /** Why it stopped by itself ("Expired", "Fired once"). */
  ended?: string;
}

export interface AlertEvent {
  id: string;
  ruleId: string;
  name: string;
  symbol: string;
  tf: string;
  /** When it fired (Unix ms). */
  time: number;
  /** The bar it fired on (Unix seconds). */
  bar: number;
  price: number;
  message: string;
  /** The values that decided it, by name ("RSI 14 · RSI": 71.2, "level": "0.618"). */
  values: Record<string, number | string>;
}

// ---------------------------------------------------------------- labels

export const OP_LABEL: Record<Op, string> = {
  cross: "Crossing",
  crossUp: "Crossing up",
  crossDown: "Crossing down",
  gt: "Greater than",
  lt: "Less than",
  enter: "Entering channel",
  exit: "Exiting channel",
  inside: "Inside channel",
  outside: "Outside channel",
  up: "Moving up",
  down: "Moving down",
  upPct: "Moving up %",
  downPct: "Moving down %",
};

export const OPS: Op[] = ["cross", "crossUp", "crossDown", "gt", "lt", "enter", "exit", "inside", "outside", "up", "down", "upPct", "downPct"];
export const isCross = (op: Op) => op === "cross" || op === "crossUp" || op === "crossDown";
export const isChannel = (op: Op) => op === "enter" || op === "exit" || op === "inside" || op === "outside";
export const isMoving = (op: Op) => op === "up" || op === "down" || op === "upPct" || op === "downPct";

export const KIND_LABEL: Record<OperandKind, string> = {
  close: "Price",
  open: "Open",
  high: "High",
  low: "Low",
  volume: "Volume",
  delta: "Bar delta",
  buyVolume: "Buy volume",
  sellVolume: "Sell volume",
  largestTrade: "Largest trade",
  stackedBuy: "Stacked buy imbalances",
  stackedSell: "Stacked sell imbalances",
  indicator: "Indicator",
  drawing: "Drawing",
  value: "Value",
};

/** Order-flow operands only make sense compared with a number. */
export const COUNT_KINDS = new Set<OperandKind>(["largestTrade", "stackedBuy", "stackedSell"]);

export const FREQ_LABEL: Record<Frequency, string> = {
  once: "Only once",
  bar: "Once per bar",
  close: "Once per bar close",
  minute: "Once per minute",
};

export function operandLabel(o: Operand | undefined, fmt: (v: number) => string = String): string {
  if (!o) return "?";
  if (o.kind === "value") return fmt(o.value ?? 0);
  if (o.kind === "indicator") return o.indicator?.label ?? "Indicator";
  if (o.kind === "drawing") return o.drawing?.label ?? "Drawing";
  if (o.kind === "stackedBuy" || o.kind === "stackedSell") return `${KIND_LABEL[o.kind]} (${Math.round((o.ratio ?? 3) * 100)}%)`;
  return KIND_LABEL[o.kind];
}

export function leafSummary(l: Leaf, fmtPrice: (v: number) => string = String): string {
  // Counts and volumes read as plain numbers; prices and indicator values with the tick's decimals.
  const plain = COUNT_KINDS.has(l.left.kind) || l.left.kind === "volume" || l.left.kind === "delta" || l.left.kind === "buyVolume" || l.left.kind === "sellVolume";
  const fmt = plain ? (v: number) => String(v) : fmtPrice;
  const left = operandLabel(l.left, fmt);
  if (isMoving(l.op)) return `${left} ${OP_LABEL[l.op].toLowerCase().replace(" %", "")} ${l.amount ?? 0}${l.op.endsWith("Pct") ? "%" : ""} in ${l.bars ?? 1} bar${(l.bars ?? 1) === 1 ? "" : "s"}`;
  if (isChannel(l.op)) {
    const ch = l.right?.kind === "drawing" ? operandLabel(l.right) : `${operandLabel(l.lower, fmt)} – ${operandLabel(l.upper, fmt)}`;
    return `${left} ${OP_LABEL[l.op].toLowerCase().replace("channel", "")}${ch}`.replace(/\s+/g, " ");
  }
  return `${left} ${OP_LABEL[l.op].toLowerCase()} ${operandLabel(l.right, fmt)}`;
}

export function whenSummary(w: AlertRule["when"], fmt: (v: number) => string = String, scriptTitle: (id: string) => string = (id) => id): string {
  if (w.kind === "script") return `${scriptTitle(w.scriptId)}: ${w.condition ?? "any alert() call"}`;
  const parts = w.items.map((x) => (x.kind === "group" ? `(${whenSummary(x, fmt, scriptTitle)})` : leafSummary(x, fmt)));
  return parts.join(w.join === "and" ? " and " : " or ") || "No conditions";
}

/** Every leaf in a rule's conditions. */
export function leaves(w: AlertRule["when"]): Leaf[] {
  if (w.kind === "script") return [];
  return w.items.flatMap((x) => (x.kind === "group" ? leaves(x) : [x]));
}

/** The single "price crosses / is above / below a value" condition of a rule, if that's all it has (drawn as a line). */
export function priceLine(r: AlertRule): Leaf | null {
  if (r.when.kind !== "group" || r.when.items.length !== 1 || r.when.items[0].kind !== "cond") return null;
  const l = r.when.items[0];
  const priceKind = l.left.kind === "close" || l.left.kind === "high" || l.left.kind === "low" || l.left.kind === "open";
  return priceKind && l.right?.kind === "value" && (isCross(l.op) || l.op === "gt" || l.op === "lt") ? l : null;
}

// ---------------------------------------------------------------- message templates

export const TEMPLATE_VARS: [string, string][] = [
  ["{name}", "the alert's name"],
  ["{symbol}", "symbol"],
  ["{timeframe}", "timeframe"],
  ["{price}", "last price"],
  ["{open} {high} {low} {close}", "the bar"],
  ["{volume} {delta}", "the bar's volume and delta"],
  ["{value}", "the condition's value (first condition)"],
  ["{level}", "the Fibonacci level crossed"],
  ["{time}", "time of the bar"],
  ["{condition}", "the conditions, in words"],
];

/** Fills `{name}`-style variables. Unknown ones stay as written; `\{` writes a brace. */
export function renderTemplate(t: string, vars: Record<string, string | number | undefined>): string {
  return t.replace(/\\([{}\\])|\{([a-zA-Z_][\w.]*)\}/g, (all, esc: string | undefined, name: string | undefined) => {
    if (esc) return esc;
    const v = name !== undefined ? vars[name] : undefined;
    return v === undefined || v === "" ? all : String(v);
  });
}

// ---------------------------------------------------------------- sessions

const wallCache = new Map<string, Intl.DateTimeFormat>();

/** Weekday (0 = Sunday) and minutes after midnight of a moment in a time zone. */
export function wallClock(ms: number, tz: string): { day: number; minutes: number } {
  let f = wallCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    wallCache.set(tz, f);
  }
  const parts = f.formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { day, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

const hm = (s: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

/** Whether a moment is inside the rule's hours. Custom hours may run past midnight (18:00–17:00). */
export function inSession(ms: number, s: SessionFilter): boolean {
  if (s === "all") return true;
  const { from, to, tz } = s === "rth" ? { from: "09:30", to: "16:00", tz: "America/New_York" } : s;
  const { day, minutes } = wallClock(ms, tz);
  const a = hm(from);
  const b = hm(to);
  if (!(a === a) || !(b === b)) return true;
  if (s === "rth" && (day === 0 || day === 6)) return false;
  return a <= b ? minutes >= a && minutes < b : minutes >= a || minutes < b;
}

export function sessionLabel(s: SessionFilter): string {
  if (s === "all") return "All hours";
  if (s === "rth") return "Regular hours (9:30–16:00 ET, weekdays)";
  return `${s.from}–${s.to} (${s.tz.split("/").pop()?.replace(/_/g, " ")})`;
}

// ---------------------------------------------------------------- storage

const KEY = "b3ar-charts:alerts";
const MAX_LOG = 500;

export interface AlertStoreData {
  rules: AlertRule[];
  log: AlertEvent[];
}

export function loadAlerts(): AlertStoreData {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<AlertStoreData> | null;
    return { rules: Array.isArray(v?.rules) ? v!.rules : [], log: Array.isArray(v?.log) ? v!.log : [] };
  } catch {
    return { rules: [], log: [] };
  }
}

export function saveAlerts(d: AlertStoreData): void {
  try {
    if (d.log.length > MAX_LOG) d.log.length = MAX_LOG;
    localStorage.setItem(KEY, JSON.stringify(d));
  } catch {
    /* storage full */
  }
}

export const newId = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** A new rule with sensible defaults. */
export function blankRule(symbol: string, tf: string, when?: AlertRule["when"]): AlertRule {
  return {
    id: newId("al"),
    name: "",
    enabled: true,
    symbol,
    tf,
    when: when ?? { kind: "group", join: "and", items: [{ kind: "cond", left: { kind: "close" }, op: "cross", right: { kind: "value", value: 0 } }] },
    frequency: "once",
    expires: null,
    session: "all",
    message: "",
    sound: "chime",
    notify: true,
    created: Date.now(),
    fired: 0,
    lastFired: null,
  };
}
