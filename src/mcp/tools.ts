/**
 * The MCP tools: what an AI app connected to FutureCharts can read and do.
 *
 * Names, descriptions and input schemas are in tools.json (the Rust server lists them from
 * the same file); this file runs them. Every tool takes the parsed arguments and returns an
 * MCP CallToolResult. Results are compact text: CSV for bars and values, JSON for the rest.
 */
import TOOLS_RAW from "./tools.json?raw";
import GUIDE from "./chartscript-guide.md?raw";
import API from "../chartscript/api/chartscript.d.ts?raw";
import type { Chart } from "../chart/chart";
import type { Workspace } from "../workspace/workspace";
import type { ComputeContext, IndicatorDef, InputDef, Inputs } from "../indicators/types";
import { CHART_TYPES, findChartType } from "../chart/chartTypes";
import { INDICATORS, findIndicator } from "../indicators/registry";
import { SYMBOLS, TIMEFRAMES, findSymbol, findTimeframe } from "../data/symbols";
import { SCRIPT_PREFIX, scripts } from "../chartscript/scripts";
import { ScriptRunError, scriptHost, type RunResult } from "../chartscript/host";
import { renderShot } from "../ui/screenshot";
import { tzOffset } from "../time";
import type { AlertEngine } from "../alerts/engine";
import { fmtNum } from "../alerts/engine";
import { blankRule, whenSummary, type AlertRule, type Frequency, type Leaf, type Op, type Operand, type OperandKind } from "../alerts/model";
import { SOUNDS } from "../alerts/sounds";

export interface ToolDef {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export const TOOL_DEFS: ToolDef[] = JSON.parse(TOOLS_RAW) as ToolDef[];

export type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export interface ToolResult {
  content: Content[];
  isError?: boolean;
}

/** What the tools need from the app. */
export interface ToolHost {
  workspace: Workspace;
  /** "live", "replay" or "sample". */
  source(): string;
  /** Symbols the data source has (null: all known symbols). */
  feedSymbols(): string[] | null;
  /** The alert engine (main window only). */
  alerts?(): AlertEngine | null;
  /** Display time zone. */
  tz?(): string;
}

type Args = Record<string, unknown>;

/** A problem with the request: becomes an error result the AI can read and fix. */
export class ToolError extends Error {}

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });
const json = (v: unknown): ToolResult => text(JSON.stringify(v, null, 1));

// ---------------------------------------------------------------- helpers

function int(a: Args, key: string, def: number, min: number, max: number): number {
  const v = a[key];
  if (v === undefined || v === null) return def;
  const x = Math.trunc(Number(v));
  if (!Number.isFinite(x)) throw new ToolError(`${key} must be a number`);
  return Math.max(min, Math.min(max, x));
}

function str(a: Args, key: string): string | undefined {
  const v = a[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new ToolError(`${key} must be a string`);
  return v;
}

function chartAt(h: ToolHost, a: Args): { chart: Chart; index: number } {
  const charts = h.workspace.charts;
  const active = charts.indexOf(h.workspace.activeChart);
  const index = a.chart === undefined || a.chart === null ? active : int(a, "chart", active, 0, 1e6);
  const chart = charts[index];
  if (!chart) throw new ToolError(`There is no chart ${index}: the layout has ${charts.length} (indexes 0 to ${charts.length - 1}).`);
  return { chart, index };
}

function contextOf(chart: Chart): ComputeContext {
  const ctx = chart.computeContext();
  if (!ctx || !ctx.n) throw new ToolError("That chart has no data yet (still loading). Try again in a moment.");
  return ctx;
}

/** "2026-12-01T09:30:00-05:00" in the display time zone. */
function iso(t: number, tz: string): string {
  const off = tzOffset(t, tz);
  const wall = new Date((t + off) * 1000).toISOString().slice(0, 19);
  const m = Math.round(Math.abs(off) / 60);
  return `${wall}${off < 0 ? "-" : "+"}${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

const num = (v: number): string => (Number.isFinite(v) ? String(Math.round(v * 1e6) / 1e6) : "");
const csvCell = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

function chartLabel(ctx: ComputeContext): string {
  return `${ctx.spec.symbol} ${ctx.tf.label}`;
}

/** Whether the latest bar is probably still forming. */
function forming(ctx: ComputeContext): boolean {
  const t = ctx.bars.time[ctx.n - 1];
  return !ctx.tf.nonTime && t + ctx.tf.seconds > Date.now() / 1000;
}

/** Inputs added to every moving average by the Enhancements settings (adaptive length, signals). */
const isEnh = (id: string) => id.startsWith("enh_");

/** Inputs that differ from their defaults (enhancement inputs only when changed), else the main ones. */
function changedInputs(def: IndicatorDef, inputs: Inputs): Inputs {
  const out: Inputs = {};
  for (const d of def.inputs) {
    const v = inputs[d.id];
    if (v === undefined) continue;
    if (!isEnh(d.id) || v !== d.default) out[d.id] = v;
  }
  return out;
}

function inputsOf(def: IndicatorDef): { id: string; label: string; type: string; default: unknown; options?: string[]; min?: number; max?: number }[] {
  return def.inputs.filter((i) => !isEnh(i.id)).map((i: InputDef) => {
    const o: { id: string; label: string; type: string; default: unknown; options?: string[]; min?: number; max?: number } = { id: i.id, label: i.label, type: i.type, default: i.default };
    if (i.options) o.options = i.options;
    if (i.min !== undefined) o.min = i.min;
    if (i.max !== undefined) o.max = i.max;
    return o;
  });
}

/**
 * Checks input ids against the definition and gives each value its input's type. Ids aren't
 * checked when a script declares no inputs yet (it hasn't run).
 */
function checkInputs(def: IndicatorDef, inputs: Args): Inputs {
  const byId = new Map(def.inputs.map((i) => [i.id, i]));
  const bad = def.inputs.length ? Object.keys(inputs).filter((k) => !byId.has(k)) : [];
  if (bad.length) throw new ToolError(`${def.name} has no input ${bad.map((b) => `"${b}"`).join(", ")}. Its inputs: ${def.inputs.map((i) => `${i.id} (${i.label})`).join(", ")}.`);
  const out: Inputs = {};
  for (const [k, v] of Object.entries(inputs)) {
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") throw new ToolError(`Input ${k} must be a number, text or true/false.`);
    const d = byId.get(k);
    const t = d?.type;
    if (t === "int" || t === "float") {
      const x = Number(v);
      if (!Number.isFinite(x)) throw new ToolError(`Input ${k} must be a number.`);
      out[k] = t === "int" ? Math.round(x) : x;
    } else if (t === "bool") out[k] = v === true || v === "true" || v === 1;
    else if (d?.options && !d.options.includes(String(v))) throw new ToolError(`Input ${k} must be one of: ${d.options.join(", ")}.`);
    else out[k] = d ? (typeof d.default === "string" ? String(v) : v) : v;
  }
  return out;
}

function inputsArg(a: Args): Args | undefined {
  const v = a.inputs;
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) throw new ToolError("inputs must be an object of input id → value");
  return v as Args;
}

function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + s.length.toString(36);
}

const allIndicators = (): IndicatorDef[] => [...INDICATORS, ...scripts.defsList()];

/** An indicator id the user or the AI typed: a built-in id, "cs:<id>", or a bare script id. */
async function resolveIndicator(id: string): Promise<IndicatorDef> {
  if (id.startsWith(SCRIPT_PREFIX) || scripts.get(id)) await scripts.ready();
  const direct = INDICATORS.find((d) => d.id === id);
  if (direct) return direct;
  const sid = id.startsWith(SCRIPT_PREFIX) ? id.slice(SCRIPT_PREFIX.length) : id;
  await scripts.ready();
  if (scripts.get(sid)) return findIndicator(SCRIPT_PREFIX + sid)!;
  const q = id.toLowerCase();
  const near = allIndicators()
    .filter((d) => d.id.toLowerCase().includes(q) || d.name.toLowerCase().includes(q))
    .slice(0, 8)
    .map((d) => `${d.id} (${d.name})`);
  throw new ToolError(`No indicator "${id}".${near.length ? ` Close matches: ${near.join(", ")}.` : " See list_indicators."}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- tools

function getChart(h: ToolHost): ToolResult {
  const ws = h.workspace;
  const slots = ws.serialize().slots;
  const charts = ws.charts.map((c, index) => {
    const ctx = c.computeContext();
    const st = slots[index];
    const type = findChartType(st?.type);
    const indicators = c.engine.instances.map((inst) => {
      const o: Record<string, unknown> = { uid: inst.uid, id: inst.def.id, name: inst.def.name, inputs: changedInputs(inst.def, inst.inputs) };
      if (!inst.visible) o.hidden = true;
      if (inst.error) o.error = inst.error;
      return o;
    });
    const info: Record<string, unknown> = {
      index,
      symbol: ctx?.spec.symbol ?? st?.symbol,
      description: ctx?.spec.description ?? findSymbol(st?.symbol ?? "")?.description,
      timeframe: ctx?.tf.label ?? st?.tf,
      chart_type: { id: type.id, name: type.name },
      indicators,
    };
    if (ctx && ctx.n) {
      const b = ctx.bars;
      const from = Math.max(0, Math.min(ctx.n - 1, Math.floor(ctx.visible.from)));
      const to = Math.max(0, Math.min(ctx.n - 1, Math.ceil(ctx.visible.to)));
      info.bars = ctx.n;
      info.first_bar = iso(b.time[0], ctx.tz);
      info.visible = { from: iso(b.time[from], ctx.tz), to: iso(b.time[to], ctx.tz), bars: to - from + 1 };
      info.last = { time: iso(b.time[ctx.n - 1], ctx.tz), close: b.close[ctx.n - 1], forming: forming(ctx) };
      info.tick_size = ctx.spec.tickSize;
    } else info.loading = true;
    return info;
  });
  const tz = ws.charts[0]?.computeContext()?.tz;
  return json({
    active_chart: ws.charts.indexOf(ws.activeChart),
    data_source: h.source() === "sample" ? "sample data (simulated prices, not real market data)" : h.source(),
    time_zone: tz,
    charts,
    timeframes: TIMEFRAMES.map((t) => t.id),
    chart_types: CHART_TYPES.map((t) => t.id),
  });
}

function getBars(h: ToolHost, a: Args): ToolResult {
  const { chart, index } = chartAt(h, a);
  const ctx = contextOf(chart);
  const count = int(a, "count", 200, 1, 1000);
  const end = int(a, "end", 0, 0, ctx.n);
  const last = ctx.n - 1 - end;
  const first = Math.max(0, last - count + 1);
  const b = ctx.bars;
  const lines = [`# chart ${index}: ${chartLabel(ctx)}, bars ${first}-${last} of ${ctx.n} (index ${ctx.n - 1} is the latest), times in ${ctx.tz}${end === 0 && forming(ctx) ? ", last row still forming" : ""}${h.source() === "sample" ? ", SAMPLE DATA (simulated)" : ""}`];
  lines.push("index,time,open,high,low,close,volume,buy_volume,sell_volume,delta");
  for (let i = first; i <= last; i++) {
    const known = b.deltaKnown(i);
    const buy = b.buyVolume[i];
    const sell = b.volume[i] - buy;
    lines.push([i, iso(b.time[i], ctx.tz), num(b.open[i]), num(b.high[i]), num(b.low[i]), num(b.close[i]), num(b.volume[i]), known ? num(buy) : "", known ? num(sell) : "", known ? num(buy - sell) : ""].join(","));
  }
  return text(lines.join("\n"));
}

function getIndicatorValues(h: ToolHost, a: Args): ToolResult {
  const { chart, index } = chartAt(h, a);
  const uid = str(a, "uid");
  const inst = uid ? chart.getIndicator(uid) : undefined;
  if (!inst) throw new ToolError(`Chart ${index} has no indicator "${uid}". Its indicators: ${chart.engine.instances.map((i) => `${i.uid} (${i.def.name})`).join(", ") || "none"}.`);
  if (inst.error) throw new ToolError(`${inst.def.name} failed: ${inst.error}`);
  const out = inst.out;
  if (!out) throw new ToolError(`${inst.def.name} hasn't finished computing yet. Try again in a moment.`);
  const ctx = contextOf(chart);
  const count = int(a, "count", 50, 1, 1000);
  const first = Math.max(0, ctx.n - count);
  const plots = (inst.def.plots ?? []).filter((p) => p.display !== "none" && out.plots?.[p.id]);
  const lines = [`# ${inst.def.name} on chart ${index} (${chartLabel(ctx)}), bars ${first}-${ctx.n - 1}, times in ${ctx.tz}`];
  lines.push(["index", "time", ...plots.map((p) => csvCell(p.label))].join(","));
  for (let i = first; i < ctx.n; i++) lines.push([i, iso(ctx.bars.time[i], ctx.tz), ...plots.map((p) => num(out.plots![p.id][i]))].join(","));
  const t = (i: number) => (i >= 0 && i < ctx.n ? iso(ctx.bars.time[Math.round(i)], ctx.tz) : `bar ${i}`);
  const extras: Record<string, unknown> = {};
  const inRange = <T extends { i?: number; i1?: number; i2?: number }>(list: T[] | undefined) => (list ?? []).filter((x) => (x.i ?? x.i2 ?? 0) >= first);
  const mk = inRange(out.markers);
  if (mk.length) extras.markers = mk.slice(-50).map((m) => ({ time: t(m.i), shape: m.shape, position: m.position, text: m.text }));
  const lb = inRange(out.labels);
  if (lb.length) extras.labels = lb.slice(-50).map((l) => ({ time: t(l.i), price: l.price, text: l.text }));
  const bx = inRange(out.boxes);
  if (bx.length) extras.boxes = bx.slice(-50).map((x) => ({ from: t(x.i1), to: t(x.i2), top: x.top, bottom: x.bottom }));
  if (Object.keys(extras).length) lines.push("", "# drawings in this range", JSON.stringify(extras));
  return text(lines.join("\n"));
}

function snapshot(h: ToolHost, a: Args): ToolResult {
  const { chart } = chartAt(h, a);
  const ctx = contextOf(chart);
  let canvas = renderShot([{ chart, title: chartLabel(ctx).replace(" ", " · ") }], null);
  // Keep pictures a sensible size for the AI (large screens make huge PNGs).
  const maxW = 1600;
  if (canvas.width > maxW) {
    const k = maxW / canvas.width;
    const small = document.createElement("canvas");
    small.width = maxW;
    small.height = Math.round(canvas.height * k);
    small.getContext("2d")!.drawImage(canvas, 0, 0, small.width, small.height);
    canvas = small;
  }
  const data = canvas.toDataURL("image/png").split(",")[1];
  return { content: [{ type: "image", data, mimeType: "image/png" }, { type: "text", text: `Picture of ${chartLabel(ctx)}.` }] };
}

function reference(): ToolResult {
  return text(`${GUIDE}\n\n## API (TypeScript declarations)\n\n\`\`\`ts\n${API}\n\`\`\`\n`);
}

/** A run's result as text for the AI. */
function describeRun(r: RunResult, ctx: ComputeContext, count: number): string {
  const m = r.meta;
  const summary: Record<string, unknown> = {
    status: "ok",
    ran_on: `${chartLabel(ctx)}, ${r.bars} bars`,
    ms: Math.round(r.ms),
    declaration: {
      title: m.title,
      overlay: m.overlay,
      inputs: m.inputs.map((i) => ({ id: i.id, label: i.label, type: i.type, default: i.default })),
      plots: m.plots.map((p) => ({ id: p.id, title: p.label })),
      hlines: m.hlines.map((x) => ({ title: x.label, value: x.value })),
    },
  };
  const o = r.out;
  const t = (i: number) => (i >= 0 && i < ctx.n ? iso(ctx.bars.time[Math.round(i)], ctx.tz) : `bar ${i}`);
  const draw: Record<string, unknown> = {};
  if (o.markers.length) draw.markers = { count: o.markers.length, latest: o.markers.slice(-10).map((x) => ({ index: x.i, time: t(x.i), shape: x.shape, position: x.position })) };
  if (o.labels.length) draw.labels = { count: o.labels.length, latest: o.labels.slice(-10).map((x) => ({ index: x.i, time: t(x.i), price: x.price, text: x.text })) };
  if (o.boxes.length) draw.boxes = { count: o.boxes.length, latest: o.boxes.slice(-10).map((x) => ({ from: x.i1, to: x.i2, top: x.top, bottom: x.bottom, text: x.text })) };
  if (o.lines.length) draw.lines = { count: o.lines.length, latest: o.lines.slice(-10).map((x) => ({ from: x.i1, p1: x.p1, to: x.i2, p2: x.p2 })) };
  if (o.background) draw.background_bars = o.background.filter((c) => c).length;
  if (o.barColors) draw.colored_bars = o.barColors.filter((c) => c).length;
  if (Object.keys(draw).length) summary.drawings = draw;
  if (r.logs.length) summary.logs = r.logs.slice(0, 50);
  let out = JSON.stringify(summary, null, 1);
  const plots = m.plots.filter((p) => o.plots[p.id]);
  if (count > 0 && plots.length) {
    const first = Math.max(0, ctx.n - count);
    const rows = [["index", "time", ...plots.map((p) => csvCell(p.label))].join(",")];
    for (let i = first; i < ctx.n; i++) rows.push([i, iso(ctx.bars.time[i], ctx.tz), ...plots.map((p) => num(o.plots[p.id][i]))].join(","));
    out += `\n\n# plot values, last ${ctx.n - first} bars (times in ${ctx.tz})\n${rows.join("\n")}`;
  }
  return out;
}

function describeError(e: unknown): string {
  if (e instanceof ScriptRunError) {
    const err = e.error;
    const o: Record<string, unknown> = { status: "error", kind: err.kind, message: err.message };
    if (err.line) o.line = err.line;
    if (err.col) o.column = err.col;
    if (e.logs.length) o.logs = e.logs.slice(0, 50);
    return JSON.stringify(o, null, 1);
  }
  throw e;
}

async function runScript(h: ToolHost, a: Args): Promise<ToolResult> {
  const source = str(a, "source");
  const sid = str(a, "script_id");
  if (!!source === !!sid) throw new ToolError("Give exactly one of source or script_id.");
  const { chart } = chartAt(h, a);
  const ctx = contextOf(chart);
  const inputs = inputsArg(a) ?? {};
  const count = int(a, "count", 30, 0, 500);
  try {
    let r: RunResult;
    if (sid) {
      await scripts.ready();
      if (!scripts.get(sid)) throw new ToolError(`No script "${sid}". See list_scripts.`);
      r = await scripts.run(sid, ctx, inputs);
    } else r = await scriptHost.run("mcp-scratch", source!, `mcp:${hash(source!)}`, ctx, inputs);
    return text(describeRun(r, ctx, count));
  } catch (e) {
    return text(describeError(e));
  }
}

async function listScripts(h: ToolHost): Promise<ToolResult> {
  await scripts.ready();
  const charts = h.workspace.charts;
  return json(
    scripts.list().map((s) => ({
      script_id: s.id,
      indicator_id: SCRIPT_PREFIX + s.id,
      title: scripts.titleOf(s.id),
      modified: s.modified ? new Date(s.modified).toISOString() : undefined,
      on_charts: charts.flatMap((c, i) => (c.hasIndicator(SCRIPT_PREFIX + s.id) ? [i] : [])),
    })),
  );
}

async function readScript(a: Args): Promise<ToolResult> {
  await scripts.ready();
  const id = str(a, "script_id") ?? "";
  const s = scripts.get(id.startsWith(SCRIPT_PREFIX) ? id.slice(SCRIPT_PREFIX.length) : id);
  if (!s) throw new ToolError(`No script "${id}". See list_scripts.`);
  return text(s.code);
}

async function saveScript(h: ToolHost, a: Args): Promise<ToolResult> {
  const source = str(a, "source");
  if (!source) throw new ToolError("source is required");
  await scripts.ready();
  let sid = str(a, "script_id");
  if (sid?.startsWith(SCRIPT_PREFIX)) sid = sid.slice(SCRIPT_PREFIX.length);
  let replaced = false;
  if (sid && scripts.get(sid)) {
    await scripts.save(sid, source);
    replaced = true;
  } else sid = await scripts.create(str(a, "name") ?? sid ?? "ai-script", source);
  const head = { saved: true, script_id: sid, indicator_id: SCRIPT_PREFIX + sid, replaced_existing: replaced };
  // A check run on the active chart, so the AI hears about errors straight away.
  const ctx = h.workspace.activeChart.computeContext();
  if (!ctx || !ctx.n) return json(head);
  try {
    const r = await scripts.run(sid, ctx, {});
    return text(`${JSON.stringify(head, null, 1)}\n\n# check run\n${describeRun(r, ctx, 0)}`);
  } catch (e) {
    return text(`${JSON.stringify(head, null, 1)}\n\n# check run\n${describeError(e)}`);
  }
}

async function listIndicators(a: Args): Promise<ToolResult> {
  await scripts.ready();
  const q = (str(a, "query") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const all = allIndicators();
  if (!q.length) return text(["id,name,category", ...all.map((d) => [d.id, csvCell(d.name), csvCell(d.category)].join(","))].join("\n"));
  const hits = all.filter((d) => {
    const hay = `${d.id} ${d.name} ${d.short ?? ""} ${d.category}`.toLowerCase();
    return q.every((w) => hay.includes(w));
  });
  if (!hits.length) return text(`No indicator matches "${a.query}". Call list_indicators without a query to see them all.`);
  return json(
    hits.slice(0, 30).map((d) => {
      const o: Record<string, unknown> = { id: d.id, name: d.name, category: d.category, pane: d.placement === "pane", inputs: inputsOf(d) };
      const enh = d.inputs.filter((i) => isEnh(i.id));
      if (enh.length) o.enhancement_inputs = `${enh.length} more (enh_*: adaptive length and signal settings, off by default)`;
      return o;
    }),
  );
}

async function addIndicator(h: ToolHost, a: Args): Promise<ToolResult> {
  const { chart, index } = chartAt(h, a);
  const def = await resolveIndicator(str(a, "id") ?? "");
  const raw = inputsArg(a);
  const inputs = raw ? checkInputs(def, raw) : undefined;
  const uid = chart.addIndicator(def.id, inputs ? { inputs } : undefined);
  if (!uid) throw new ToolError(`Couldn't add ${def.name}.`);
  // Give it a moment to compute so an error can be reported.
  for (let k = 0; k < 40; k++) {
    const inst = chart.getIndicator(uid);
    if (!inst || inst.out || inst.error) break;
    await sleep(50);
  }
  const inst = chart.getIndicator(uid);
  const o: Record<string, unknown> = { added: def.name, uid, chart: index, inputs: inst ? changedInputs(def, inst.inputs) : undefined };
  if (inst?.error) o.error = inst.error;
  return json(o);
}

function updateIndicator(h: ToolHost, a: Args): ToolResult {
  const { chart, index } = chartAt(h, a);
  const uid = str(a, "uid") ?? "";
  const inst = chart.getIndicator(uid);
  if (!inst) throw new ToolError(`Chart ${index} has no indicator "${uid}".`);
  const raw = inputsArg(a);
  if (!raw) throw new ToolError("inputs is required");
  chart.updateIndicator(uid, { ...inst.inputs, ...checkInputs(inst.def, raw) }, inst.styles);
  const now = chart.getIndicator(uid);
  return json({ updated: inst.def.name, uid, chart: index, inputs: now ? changedInputs(now.def, now.inputs) : undefined });
}

function removeIndicator(h: ToolHost, a: Args): ToolResult {
  const { chart, index } = chartAt(h, a);
  const uid = str(a, "uid") ?? "";
  const inst = chart.getIndicator(uid);
  if (!inst) throw new ToolError(`Chart ${index} has no indicator "${uid}".`);
  chart.removeIndicator(uid);
  return json({ removed: inst.def.name, uid, chart: index });
}

async function setChart(h: ToolHost, a: Args): Promise<ToolResult> {
  const ws = h.workspace;
  const { index } = chartAt(h, a);
  const symbol = str(a, "symbol");
  const tf = str(a, "timeframe");
  const type = str(a, "chart_type");
  if (!symbol && !tf && !type) throw new ToolError("Give symbol, timeframe or chart_type.");
  let spec = symbol ? findSymbol(symbol) ?? findSymbol(symbol.toUpperCase()) : undefined;
  if (symbol) {
    const have = h.feedSymbols();
    if (!spec || (have && !have.includes(spec.symbol))) throw new ToolError(`The data source doesn't have "${symbol}". Use search_symbols to find one it has.`);
  }
  if (tf && !findTimeframe(tf)) throw new ToolError(`Unknown timeframe "${tf}". Use one of ${TIMEFRAMES.map((t) => t.id).join(", ")}, or a custom one like "90s" or "7m".`);
  if (type && !CHART_TYPES.some((t) => t.id === type)) throw new ToolError(`Unknown chart type "${type}". Chart types: ${CHART_TYPES.map((t) => t.id).join(", ")}.`);
  const prev = ws.charts.indexOf(ws.activeChart);
  if (index !== prev) ws.setActive(index);
  try {
    if (spec) ws.setSymbol(spec.symbol);
    if (tf) ws.setTimeframe(tf);
    if (type) ws.setChartType(type);
  } finally {
    if (index !== prev) ws.setActive(prev);
  }
  // Wait for the new data so the next call sees it.
  const chart = ws.charts[index];
  for (let k = 0; k < 100; k++) {
    const ctx = chart.computeContext();
    if (ctx && ctx.n && (!spec || ctx.spec.symbol === spec.symbol)) break;
    await sleep(50);
  }
  const ctx = chart.computeContext();
  const st = ws.serialize().slots[index];
  return json({ chart: index, symbol: ctx?.spec.symbol ?? st.symbol, timeframe: ctx?.tf.label ?? st.tf, chart_type: findChartType(st.type).id, bars: ctx?.n ?? 0, loading: !ctx?.n });
}

function searchSymbols(h: ToolHost, a: Args): ToolResult {
  const q = (str(a, "query") ?? "").toLowerCase();
  const limit = int(a, "limit", 20, 1, 100);
  const have = h.feedSymbols();
  const pool = have ? have.map((s) => findSymbol(s)).filter((s): s is NonNullable<typeof s> => !!s) : SYMBOLS;
  const hits = pool
    .filter((s) => !q || s.symbol.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
    .sort((x, y) => (x.symbol.toLowerCase() === q ? -1 : 0) - (y.symbol.toLowerCase() === q ? -1 : 0) || (x.rank ?? 1e9) - (y.rank ?? 1e9))
    .slice(0, limit);
  return json(hits.map((s) => ({ symbol: s.symbol, description: s.description, exchange: s.exchange, tick_size: s.tickSize })));
}

// ---------------------------------------------------------------- alerts

const OP_NAMES: Record<string, Op> = {
  cross: "cross",
  cross_up: "crossUp",
  cross_down: "crossDown",
  greater: "gt",
  less: "lt",
  enter_channel: "enter",
  exit_channel: "exit",
  inside_channel: "inside",
  outside_channel: "outside",
  moving_up: "up",
  moving_down: "down",
  moving_up_pct: "upPct",
  moving_down_pct: "downPct",
};
const SERIES_NAMES: Record<string, OperandKind> = {
  close: "close",
  price: "close",
  open: "open",
  high: "high",
  low: "low",
  volume: "volume",
  delta: "delta",
  buy_volume: "buyVolume",
  sell_volume: "sellVolume",
  largest_trade: "largestTrade",
  stacked_buy: "stackedBuy",
  stacked_sell: "stackedSell",
};
const FREQ_NAMES: Record<string, Frequency> = { once: "once", bar: "bar", bar_close: "close", minute: "minute" };

function alertEngine(h: ToolHost): AlertEngine {
  const e = h.alerts?.();
  if (!e) throw new ToolError("Alerts run in the main FutureCharts window only.");
  return e;
}

function alertOperand(h: ToolHost, v: unknown, where: string, fallbackChart: number, ratio: number | undefined): Operand {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new ToolError(`${where} must be a finite number.`);
    return { kind: "value", value: v };
  }
  if (typeof v === "string") {
    const n = Number(v);
    if (v.trim() !== "" && Number.isFinite(n)) return { kind: "value", value: n };
    const kind = SERIES_NAMES[v.toLowerCase()];
    if (!kind) throw new ToolError(`${where}: unknown series "${v}". Use one of ${Object.keys(SERIES_NAMES).join(", ")}, a number, or {indicator_uid, plot}.`);
    return kind === "stackedBuy" || kind === "stackedSell" ? { kind, ratio: ratio ?? 3 } : { kind };
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Args;
    const uid = str(o, "indicator_uid");
    const plot = str(o, "plot");
    if (!uid || !plot) throw new ToolError(`${where}: an indicator needs indicator_uid and plot.`);
    const { chart, index } = chartAt(h, { chart: o.chart ?? fallbackChart });
    const inst = chart.getIndicator(uid);
    if (!inst) throw new ToolError(`${where}: chart ${index} has no indicator "${uid}". Its indicators: ${chart.engine.instances.map((i) => `${i.uid} (${i.def.name})`).join(", ") || "none"}.`);
    const p = (inst.def.plots ?? []).find((x) => x.id === plot);
    if (!p) throw new ToolError(`${where}: ${inst.def.name} has no plot "${plot}". Its plots: ${(inst.def.plots ?? []).map((x) => `${x.id} (${x.label})`).join(", ")}.`);
    const title = chart.indicatorTitles().find((t) => t.uid === uid)?.title ?? inst.def.name;
    return { kind: "indicator", indicator: { id: inst.def.id, inputs: JSON.parse(JSON.stringify(inst.inputs)) as Inputs, plot: p.id, label: `${title} · ${p.label}` } };
  }
  throw new ToolError(`${where} is missing.`);
}

function createAlert(h: ToolHost, a: Args): ToolResult {
  const e = alertEngine(h);
  const { chart, index } = chartAt(h, a);
  const ctx = chart.computeContext();
  const st = h.workspace.serialize().slots[index];
  const symRaw = str(a, "symbol") ?? ctx?.spec.symbol ?? st.symbol;
  const spec = findSymbol(symRaw) ?? findSymbol(symRaw.toUpperCase());
  const have = h.feedSymbols();
  if (!spec || (have && !have.includes(spec.symbol))) throw new ToolError(`The data source doesn't have "${symRaw}". Use search_symbols to find one it has.`);
  const tfId = str(a, "timeframe") ?? ctx?.tf.id ?? st.tf;
  const tf = findTimeframe(tfId);
  if (!tf) throw new ToolError(`Unknown timeframe "${tfId}". Use one of ${TIMEFRAMES.map((t) => t.id).join(", ")}.`);
  const rule: AlertRule = blankRule(spec.symbol, tf.id);
  const sid = str(a, "script_id");
  const conds = a.conditions;
  if (sid && conds !== undefined) throw new ToolError("Give conditions or script_id, not both.");
  if (sid) {
    if (!scripts.get(sid)) throw new ToolError(`No script "${sid}". See list_scripts.`);
    const condition = str(a, "script_condition") ?? null;
    const known = scripts.alertConditionsOf(sid);
    if (condition && known.length && !known.includes(condition)) throw new ToolError(`The script has no alertcondition "${condition}". Its conditions: ${known.join(", ")}.`);
    const inst = chart.engine.instances.find((x) => x.def.id === SCRIPT_PREFIX + sid);
    rule.when = { kind: "script", scriptId: sid, inputs: inst ? (JSON.parse(JSON.stringify(inst.inputs)) as Inputs) : {}, condition };
  } else {
    if (!Array.isArray(conds) || !conds.length) throw new ToolError("Give conditions (a list) or script_id.");
    if (conds.length > 10) throw new ToolError("At most 10 conditions.");
    const join = str(a, "join") ?? "and";
    if (join !== "and" && join !== "or") throw new ToolError('join must be "and" or "or".');
    const items: Leaf[] = conds.map((c, k) => {
      if (!c || typeof c !== "object" || Array.isArray(c)) throw new ToolError(`conditions[${k}] must be an object.`);
      const o = c as Args;
      const opName = str(o, "op") ?? "";
      const op = OP_NAMES[opName];
      if (!op) throw new ToolError(`conditions[${k}].op: unknown "${opName}". Use one of ${Object.keys(OP_NAMES).join(", ")}.`);
      const ratio = o.ratio === undefined ? undefined : Number(o.ratio);
      if (ratio !== undefined && !(ratio > 1)) throw new ToolError(`conditions[${k}].ratio must be more than 1.`);
      const leaf: Leaf = { kind: "cond", left: alertOperand(h, o.left, `conditions[${k}].left`, index, ratio), op };
      if (op === "up" || op === "down" || op === "upPct" || op === "downPct") {
        const amount = Number(o.amount);
        if (!Number.isFinite(amount) || amount < 0) throw new ToolError(`conditions[${k}].amount must be a number ≥ 0.`);
        leaf.amount = amount;
        leaf.bars = o.bars === undefined ? 1 : Math.max(1, Math.round(Number(o.bars)) || 1);
      } else if (op === "enter" || op === "exit" || op === "inside" || op === "outside") {
        leaf.lower = alertOperand(h, o.lower, `conditions[${k}].lower`, index, undefined);
        leaf.upper = alertOperand(h, o.upper, `conditions[${k}].upper`, index, undefined);
      } else {
        leaf.right = alertOperand(h, o.right, `conditions[${k}].right`, index, undefined);
      }
      return leaf;
    });
    rule.when = { kind: "group", join, items };
  }
  const freq = str(a, "frequency") ?? "once";
  if (!FREQ_NAMES[freq]) throw new ToolError(`frequency must be one of ${Object.keys(FREQ_NAMES).join(", ")}.`);
  rule.frequency = FREQ_NAMES[freq];
  const exp = str(a, "expires_at");
  if (exp) {
    const t = Date.parse(exp);
    if (!Number.isFinite(t)) throw new ToolError(`expires_at "${exp}" isn't a date and time (use ISO 8601).`);
    if (t <= Date.now()) throw new ToolError("expires_at has already passed.");
    rule.expires = t;
  }
  const hours = str(a, "hours");
  if (hours && hours !== "all") {
    if (hours.toLowerCase() === "rth") rule.session = "rth";
    else {
      const m = /^\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/.exec(hours);
      if (!m) throw new ToolError('hours must be "rth" or "HH:MM-HH:MM".');
      const pad = (x: string) => x.padStart(5, "0");
      rule.session = { from: pad(m[1]), to: pad(m[2]), tz: h.tz?.() ?? "America/New_York" };
    }
  }
  rule.name = str(a, "name") ?? "";
  rule.message = str(a, "message") ?? "";
  const sound = str(a, "sound");
  if (sound) {
    if (!SOUNDS.some((s) => s.id === sound)) throw new ToolError(`sound must be one of ${SOUNDS.map((s) => s.id).join(", ")}.`);
    rule.sound = sound;
  }
  if (a.notify !== undefined) rule.notify = a.notify !== false;
  e.upsert(rule);
  return json({ created: rule.id, ...alertInfo(e, rule) });
}

function alertInfo(e: AlertEngine, r: AlertRule) {
  const st = e.status(r.id);
  const tick = findSymbol(r.symbol)?.tickSize;
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    symbol: r.symbol,
    timeframe: r.tf,
    when: whenSummary(r.when, (v) => fmtNum(v, tick), (id) => scripts.titleOf(id)),
    frequency: r.frequency === "close" ? "bar_close" : r.frequency,
    hours: r.session === "all" ? "all" : r.session === "rth" ? "rth" : `${r.session.from}-${r.session.to} ${r.session.tz}`,
    expires_at: r.expires ? new Date(r.expires).toISOString() : null,
    status: st.state === "ok" ? "checking" : `${st.state}: ${st.text}`,
    fired: r.fired,
    last_fired: r.lastFired ? new Date(r.lastFired).toISOString() : null,
  };
}

function listAlerts(h: ToolHost, a: Args): ToolResult {
  const e = alertEngine(h);
  const n = int(a, "log", 0, 0, 100);
  const out: Record<string, unknown> = { alerts: e.rules.map((r) => alertInfo(e, r)) };
  if (n) out.log = e.log.slice(0, n).map((ev) => ({ alert: ev.ruleId, name: ev.name, symbol: ev.symbol, timeframe: ev.tf, fired_at: new Date(ev.time).toISOString(), bar_time: new Date(ev.bar * 1000).toISOString(), price: ev.price, message: ev.message, values: ev.values }));
  return json(out);
}

/** Alerts deleted by a tool, for Undo. */
const deletedRules = new Map<string, AlertRule>();

/** Undo for an alert tool's change (alerts aren't in the undo history). */
export function alertUndo(h: ToolHost, name: string, r: ToolResult): (() => void) | null {
  const e = h.alerts?.();
  if (!e || r.isError || r.content[0]?.type !== "text") return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(r.content[0].text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (name === "create_alert" && typeof o.created === "string") {
    const id = o.created;
    return () => void e.remove(id);
  }
  if (name === "delete_alert" && typeof o.deleted === "string") {
    const rule = deletedRules.get(o.deleted);
    return rule ? () => e.upsert(rule) : null;
  }
  return null;
}

function deleteAlert(h: ToolHost, a: Args): ToolResult {
  const e = alertEngine(h);
  const id = str(a, "id") ?? "";
  const r = e.remove(id);
  if (!r) throw new ToolError(`No alert "${id}". See list_alerts.`);
  deletedRules.set(r.id, r);
  return json({ deleted: id, name: r.name });
}

// ---------------------------------------------------------------- dispatch

const IMPL: Record<string, (h: ToolHost, a: Args) => ToolResult | Promise<ToolResult>> = {
  get_chart: (h) => getChart(h),
  get_bars: getBars,
  get_indicator_values: getIndicatorValues,
  chart_snapshot: snapshot,
  chartscript_reference: () => reference(),
  run_script: runScript,
  list_scripts: (h) => listScripts(h),
  read_script: (_h, a) => readScript(a),
  save_script: saveScript,
  list_indicators: (_h, a) => listIndicators(a),
  add_indicator: addIndicator,
  update_indicator: updateIndicator,
  remove_indicator: removeIndicator,
  set_chart: setChart,
  search_symbols: searchSymbols,
  create_alert: createAlert,
  list_alerts: listAlerts,
  delete_alert: deleteAlert,
};

for (const d of TOOL_DEFS) if (!IMPL[d.name]) console.error(`MCP tool ${d.name} has no implementation`);

/** Tools that change something (the app shows what they did, with Undo where it applies). */
export const isChange = (name: string): boolean => TOOL_DEFS.find((d) => d.name === name)?.annotations?.readOnlyHint === false;

/** Runs a tool. Request problems and failures come back as error results, not exceptions. */
export async function runTool(h: ToolHost, name: string, args: unknown): Promise<ToolResult> {
  const fn = IMPL[name];
  if (!fn) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  const a = (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as Args;
  try {
    return await fn(h, a);
  } catch (e) {
    const msg = e instanceof ToolError ? e.message : `FutureCharts hit an error running ${name}: ${e instanceof Error ? e.message : String(e)}`;
    if (!(e instanceof ToolError)) console.error(`MCP tool ${name} failed`, e);
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}
