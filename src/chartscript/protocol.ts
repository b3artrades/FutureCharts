/**
 * Messages between the app and the Chartscript worker, and what a run sends back.
 *
 * The worker keeps each chart's bars (a "dataset") between runs, so a live update sends only
 * the bars that changed, not the whole history.
 */
import type { Box, FillDef, HLineDef, InputDef, Label, Line, Marker, PlotDef } from "../indicators/types";

/** Bar columns kept per dataset. Order-flow and session columns are only sent when a script uses them. */
export const COLUMNS = ["time", "open", "high", "low", "close", "volume", "buy", "sell", "dHi", "dLo", "rth", "sid", "etm"] as const;
export type Column = (typeof COLUMNS)[number];

export interface SymbolMeta {
  ticker: string;
  exchange: string;
  mintick: number;
  type: "futures" | "crypto" | "stock";
  tfSeconds: number;
  tfLabel: string;
  /** Bars on screen (scripts that use them re-run when the chart scrolls). */
  visFrom: number;
  visTo: number;
  /** Theme text and background colors, and the display time zone. */
  fg: string;
  bg: string;
  tz: string;
}

/**
 * Footprint rows (1 tick each) and 1-second trade buckets for the last bars, sent only to
 * scripts that use `footprint`. Bar k of the pack is chart bar `first + k`.
 */
export interface FootprintPack {
  first: number;
  count: number;
  /** Auto row size in ticks (20% of the 14-bar ATR when the footprint was built). */
  autoTicks: number;
  tickSize: number;
  /** Per bar: lowest row's price tick, number of rows, where its rows start in buy / sell. */
  lo: Int32Array;
  cnt: Int32Array;
  off: Int32Array;
  buy: Float64Array;
  sell: Float64Array;
  /** Per bar: where its seconds start in the second arrays, and how many. */
  secOff: Int32Array;
  secCnt: Int32Array;
  secTime: Float64Array;
  secVol: Float64Array;
  secBuy: Float64Array;
  secOpen: Float64Array;
  secClose: Float64Array;
}

/** Bars from `from` to `n - 1` (all of them when `full`); other bars are unchanged. */
export interface DataPatch {
  key: number;
  n: number;
  from: number;
  full: boolean;
  cols: Partial<Record<Column, Float64Array>>;
  meta: SymbolMeta;
}

export interface RunRequest {
  type: "run";
  job: number;
  /** Script source (TypeScript). The worker compiles it once per version. */
  code: string;
  version: string;
  inputs: Record<string, unknown>;
  data: DataPatch;
  fp?: FootprintPack;
}

/** Everything a script declared: what the indicator's settings, legend and Style tab show. */
export interface ScriptMeta {
  title: string;
  shortTitle?: string;
  overlay: boolean;
  format?: "price" | "volume" | "percent" | "number";
  inputs: InputDef[];
  plots: PlotDef[];
  hlines: HLineDef[];
  fills: FillDef[];
  /** Titles of the script's alertcondition() calls (alerts can watch one of them). */
  alertConditions?: string[];
}

/** A run's drawing output (matches the app's indicator Output). */
export interface ScriptOutput {
  plots: Record<string, Float64Array>;
  colors: Record<string, (string | null)[]>;
  offsets: Record<string, number>;
  fillColors: Record<number, (string | null)[]>;
  background?: (string | null)[];
  barColors?: (string | null)[];
  markers: Marker[];
  labels: Label[];
  boxes: Box[];
  lines: Line[];
  /** alert() calls: the bar and the message. */
  alerts?: ScriptAlert[];
  /** alertcondition() calls: a condition per bar (1 = true), with a title and message. */
  alertConds?: ScriptAlertCondition[];
}

export interface ScriptAlert {
  i: number;
  message: string;
}

export interface ScriptAlertCondition {
  title: string;
  message: string;
  cond: Uint8Array;
}

export interface ScriptError {
  message: string;
  /** 1-based line and column in the script, when known. */
  line?: number;
  col?: number;
  kind: "syntax" | "runtime" | "timeout";
}

export type RunResponse =
  | { type: "done"; job: number; ok: true; meta: ScriptMeta; out: ScriptOutput; logs: string[]; ms: number }
  | { type: "done"; job: number; ok: false; error: ScriptError; logs: string[]; ms: number };
