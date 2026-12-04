/// <reference lib="webworker" />
/**
 * Chartscript worker: compiles scripts (TypeScript to JavaScript with Sucrase), keeps each
 * chart's bars between runs, and runs scripts away from the UI thread. The app stops this
 * worker if a run takes too long, so an endless loop can't freeze the charts.
 *
 * Scripts get no network or storage: those globals are removed before any script runs.
 */
import { transform } from "sucrase";
import { COLUMNS, type Column, type DataPatch, type RunRequest, type RunResponse, type ScriptError, type SymbolMeta } from "./protocol";
import { SCOPE_NAMES, buildScope, usedNames } from "./runtime";

for (const k of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts", "indexedDB", "caches", "BroadcastChannel", "Request", "Response", "navigator"]) {
  try {
    Object.defineProperty(self, k, { value: undefined, configurable: false, writable: false });
  } catch {
    /* not present */
  }
}

/** The script body sits after the function header and the "use strict" line. */
const HEADER_LINES = 3;
const SOURCE_URL = "chartscript.ts";

interface Compiled {
  fn: (...args: unknown[]) => unknown;
  used: Set<string>;
}
const compiled = new Map<string, Compiled | ScriptError>();

function compile(code: string, version: string): Compiled | ScriptError {
  const hit = compiled.get(version);
  if (hit) return hit;
  let res: Compiled | ScriptError;
  try {
    const js = transform(code, { transforms: ["typescript"], disableESTransforms: true }).code;
    const fn = new Function(...SCOPE_NAMES, `"use strict";\n${js}\n//# sourceURL=${SOURCE_URL}`) as Compiled["fn"];
    res = { fn, used: usedNames(code) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const m = /\((\d+):(\d+)\)/.exec(msg);
    res = { kind: "syntax", message: msg.replace(/^Error transforming [^:]*: /, "").replace(/\s*\(\d+:\d+\)\s*$/, ""), ...(m && { line: Number(m[1]), col: Number(m[2]) + 1 }) };
  }
  if (compiled.size > 40) compiled.delete(compiled.keys().next().value!);
  compiled.set(version, res);
  return res;
}

// ---------------------------------------------------------------- datasets

interface Dataset {
  n: number;
  cols: Partial<Record<Column, Float64Array>>;
  meta: SymbolMeta;
  used: number;
}
const datasets = new Map<number, Dataset>();
let useCounter = 0;

function apply(p: DataPatch): Dataset {
  let d = datasets.get(p.key);
  if (!d || p.full) {
    d = { n: 0, cols: {}, meta: p.meta, used: 0 };
    datasets.set(p.key, d);
  }
  d.meta = p.meta;
  for (const c of COLUMNS) {
    const part = p.cols[c];
    if (!part) continue;
    let arr = d.cols[c];
    if (!arr || arr.length < p.n) {
      const grown = new Float64Array(Math.max(p.n, Math.ceil((arr?.length ?? 0) * 1.25)));
      if (arr && !p.full) grown.set(arr.subarray(0, Math.min(arr.length, p.from)));
      arr = grown;
      d.cols[c] = arr;
    }
    arr.set(part, p.full ? 0 : p.from);
  }
  d.n = p.n;
  d.used = ++useCounter;
  // Charts that went away: keep the 16 most recently used.
  if (datasets.size > 16) {
    const oldest = [...datasets.entries()].sort((a, b) => a[1].used - b[1].used)[0][0];
    datasets.delete(oldest);
  }
  return d;
}

// ---------------------------------------------------------------- runs

function errorAt(e: unknown): ScriptError {
  const msg = e instanceof Error ? e.message : String(e);
  const stack = e instanceof Error ? (e.stack ?? "") : "";
  const m = new RegExp(`${SOURCE_URL.replace(".", "\\.")}:(\\d+):(\\d+)`).exec(stack);
  return { kind: "runtime", message: msg, ...(m && { line: Number(m[1]) - HEADER_LINES, col: Number(m[2]) }) };
}

self.onmessage = (e: MessageEvent<RunRequest>) => {
  const req = e.data;
  if (req?.type !== "run") return;
  const t0 = performance.now();
  const d = apply(req.data);
  const c = compile(req.code, req.version);
  const reply = (r: RunResponse, transfer: Transferable[] = []) => self.postMessage(r, transfer);
  if ("kind" in c) {
    reply({ type: "done", job: req.job, ok: false, error: c, logs: [], ms: performance.now() - t0 });
    return;
  }
  const n = d.n;
  const col = (k: Column) => {
    const a = d.cols[k];
    return a ? a.slice(0, n) : new Float64Array(n).fill(NaN);
  };
  const { scope, state } = buildScope(n, col, d.meta, req.inputs, req.fp);
  const args = (scope as (() => unknown)[]).map((get, k) => (c.used.has(SCOPE_NAMES[k]) ? get() : undefined));
  try {
    c.fn(...args);
  } catch (err) {
    reply({ type: "done", job: req.job, ok: false, error: errorAt(err), logs: state.logs, ms: performance.now() - t0 });
    return;
  }
  const transfer = new Set<ArrayBuffer>();
  for (const a of Object.values(state.out.plots)) transfer.add(a.buffer as ArrayBuffer);
  reply({ type: "done", job: req.job, ok: true, meta: state.meta, out: state.out, logs: state.logs, ms: performance.now() - t0 }, [...transfer]);
};
