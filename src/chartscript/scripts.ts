/**
 * The user's Chartscript scripts as indicators: each script file `<id>.ts` is the indicator
 * `cs:<id>` in the Indicators dialog ("My Scripts") and in saved layouts.
 *
 * What a script declares (title, inputs, plots...) is only known after it runs, so each run's
 * declarations update its indicator definition, and the last known ones are kept in local
 * storage. That way a layout using a script restores straight away at startup, before the
 * script files have been read.
 */
import type { IndicatorDef, Output } from "../indicators/types";
import { ScriptRunError, scriptHost, type RunResult } from "./host";
import type { ScriptMeta } from "./protocol";
import { scriptStore, toId } from "./store";

export const SCRIPT_PREFIX = "cs:";
export const SCRIPT_CATEGORY = "My Scripts";
const META_KEY = "b3ar-charts:script-meta";

export interface LoadedScript {
  id: string;
  code: string;
  version: string;
  modified: number;
}

/** What a new script starts with. */
export const TEMPLATE = `indicator("My Script", { overlay: false });

const length = input.int(14, "Length", { min: 1 });
const src = input.source("close", "Source");

const value = ta.rsi(src, length);

plot(value, "RSI", { color: color.purple });
hline(70, "Overbought", { color: color.gray, linestyle: "dashed" });
hline(30, "Oversold", { color: color.gray, linestyle: "dashed" });
`;

/** Short content hash: a script's version (same text, same version). */
function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + s.length.toString(36);
}

type MetaCache = Record<string, ScriptMeta>;

function loadMetaCache(): MetaCache {
  try {
    return JSON.parse(localStorage.getItem(META_KEY) ?? "{}") as MetaCache;
  } catch {
    return {};
  }
}

/** Everything about a definition that, when it changes, changes the chart's panes or legend. */
const shape = (m: ScriptMeta) => JSON.stringify([m.title, m.shortTitle, m.overlay, m.format, m.inputs, m.plots, m.hlines, m.fills, m.alertConditions ?? []]);

class Scripts {
  private readonly loaded = new Map<string, LoadedScript>();
  private readonly defs = new Map<string, IndicatorDef>();
  private readonly metas: MetaCache = loadMetaCache();
  private readonly defListeners = new Set<(defId: string, codeChanged: boolean) => void>();
  private readonly listListeners = new Set<() => void>();
  private loadPromise: Promise<void> | null = null;

  constructor() {
    for (const [id, meta] of Object.entries(this.metas)) this.defs.set(SCRIPT_PREFIX + id, this.makeDef(id, meta));
    // Another window saved a script: pick up the change.
    window.addEventListener("storage", (e) => {
      if (e.key === META_KEY) void this.reload();
    });
  }

  /** Reads the script files (once; `reload` reads them again). */
  ready(): Promise<void> {
    return (this.loadPromise ??= this.reload());
  }

  /** Re-reads the files: new, changed and deleted scripts (e.g. edited in another editor). */
  async reload(): Promise<void> {
    const p = (async () => {
      let files: { id: string; modified: number }[] = [];
      try {
        files = await scriptStore.list();
      } catch (e) {
        console.error("Can't list scripts", e);
      }
      const ids = new Set(files.map((f) => f.id));
      let listChanged = false;
      for (const f of files) {
        const cur = this.loaded.get(f.id);
        if (cur && cur.modified === f.modified) continue;
        try {
          const code = await scriptStore.read(f.id);
          this.setCode(f.id, code, f.modified);
          listChanged ||= !cur;
        } catch (e) {
          console.error(`Can't read script ${f.id}`, e);
        }
      }
      for (const id of [...this.loaded.keys()]) {
        if (ids.has(id)) continue;
        this.loaded.delete(id);
        listChanged = true;
      }
      if (listChanged) for (const fn of this.listListeners) fn();
    })();
    this.loadPromise ??= p;
    return p;
  }

  list(): LoadedScript[] {
    return [...this.loaded.values()].sort((a, b) => this.titleOf(a.id).localeCompare(this.titleOf(b.id)));
  }

  get(id: string): LoadedScript | undefined {
    return this.loaded.get(id);
  }

  titleOf(id: string): string {
    return this.metas[id]?.title ?? id;
  }

  /** The alertcondition() titles a script declared on its last run. */
  alertConditionsOf(id: string): string[] {
    return [...new Set(this.metas[id]?.alertConditions ?? [])];
  }

  /** Indicator definitions of the scripts (for the Indicators dialog). */
  defsList(): IndicatorDef[] {
    return this.list().map((s) => this.defFor(SCRIPT_PREFIX + s.id)!);
  }

  /**
   * The indicator for `cs:<id>`. Unknown scripts still get one (a saved layout may name a script
   * not read yet, or deleted): it shows an error in the legend instead of vanishing.
   */
  defFor(defId: string): IndicatorDef | undefined {
    if (!defId.startsWith(SCRIPT_PREFIX)) return undefined;
    let d = this.defs.get(defId);
    if (!d) {
      const id = defId.slice(SCRIPT_PREFIX.length);
      d = this.makeDef(id, { title: id, overlay: false, inputs: [], plots: [], hlines: [], fills: [] });
      this.defs.set(defId, d);
    }
    return d;
  }

  /** A def's shape changed (plots, inputs, pane...) or its code did. */
  onDefChanged(fn: (defId: string, codeChanged: boolean) => void): () => void {
    this.defListeners.add(fn);
    return () => this.defListeners.delete(fn);
  }

  onListChanged(fn: () => void): () => void {
    this.listListeners.add(fn);
    return () => this.listListeners.delete(fn);
  }

  /** Saves the script and re-runs it everywhere it's on a chart. */
  async save(id: string, code: string): Promise<LoadedScript> {
    const modified = await scriptStore.write(id, code);
    const isNew = !this.loaded.has(id);
    const s = this.setCode(id, code, modified);
    if (isNew) for (const fn of this.listListeners) fn();
    this.touchMeta();
    return s;
  }

  /** A new script from the template, with a name not taken yet. Returns its id. */
  async create(name = "my-script", code = TEMPLATE): Promise<string> {
    await this.ready();
    const base = toId(name);
    let id = base;
    for (let k = 2; this.loaded.has(id); k++) id = `${base}-${k}`;
    await this.save(id, code);
    return id;
  }

  async remove(id: string): Promise<void> {
    await scriptStore.remove(id);
    this.loaded.delete(id);
    delete this.metas[id];
    this.saveMeta();
    for (const fn of this.listListeners) fn();
  }

  /** Runs a script once on a chart's data without it being on the chart (the editor's check). */
  run(id: string, ctx: Parameters<IndicatorDef["compute"]>[0], inputs: Record<string, unknown>): Promise<RunResult> {
    const s = this.loaded.get(id);
    if (!s) return Promise.reject(new Error(`No script "${id}"`));
    return scriptHost.run(id, s.code, s.version, ctx, inputs).then((r) => {
      this.applyMeta(id, r.meta);
      return r;
    });
  }

  private setCode(id: string, code: string, modified: number): LoadedScript {
    const prev = this.loaded.get(id);
    const s: LoadedScript = { id, code, modified, version: `${id}:${hash(code)}` };
    this.loaded.set(id, s);
    if (prev?.version !== s.version) {
      // Scripts that read the visible range re-run when the chart scrolls.
      this.defFor(SCRIPT_PREFIX + id)!.visibleRange = /\bchart\.(firstVisible|lastVisible)\b/.test(code);
      for (const fn of this.defListeners) fn(SCRIPT_PREFIX + id, true);
    }
    return s;
  }

  private makeDef(id: string, meta: ScriptMeta): IndicatorDef {
    const def: IndicatorDef = {
      id: SCRIPT_PREFIX + id,
      name: meta.title,
      category: SCRIPT_CATEGORY,
      placement: meta.overlay ? "overlay" : "pane",
      inputs: meta.inputs,
      plots: meta.plots,
      hlines: meta.hlines,
      fills: meta.fills,
      compute: async (ctx, inputs): Promise<Output> => {
        await this.ready();
        const s = this.loaded.get(id);
        if (!s) throw new Error(`The script "${id}" isn't in your Scripts folder.`);
        let r: RunResult;
        try {
          r = await scriptHost.run(id, s.code, s.version, ctx, inputs);
        } catch (e) {
          throw e instanceof ScriptRunError ? new Error(e.message) : e;
        }
        this.applyMeta(id, r.meta);
        return toOutput(r);
      },
    };
    applyShape(def, meta);
    return def;
  }

  /** A run's declarations: update the definition when they changed, and remember them. */
  private applyMeta(id: string, meta: ScriptMeta): void {
    const old = this.metas[id];
    if (old && shape(old) === shape(meta)) return;
    this.metas[id] = meta;
    this.saveMeta();
    const def = this.defFor(SCRIPT_PREFIX + id)!;
    applyShape(def, meta);
    for (const fn of this.defListeners) fn(def.id, false);
    for (const fn of this.listListeners) fn();
  }

  private saveMeta(): void {
    try {
      localStorage.setItem(META_KEY, JSON.stringify(this.metas));
    } catch {
      /* full: the definitions are still rebuilt by running the scripts */
    }
  }

  /** Tells other windows a script changed (they re-read the files). */
  private touchMeta(): void {
    try {
      localStorage.setItem(META_KEY, JSON.stringify({ ...this.metas }));
      localStorage.setItem(`${META_KEY}:saved`, String(Date.now()));
    } catch {
      /* ignore */
    }
  }
}

function applyShape(def: IndicatorDef, m: ScriptMeta): void {
  def.name = m.title;
  def.short = m.shortTitle;
  def.placement = m.overlay ? "overlay" : "pane";
  def.inputs = m.inputs;
  def.plots = m.plots;
  def.hlines = m.hlines;
  def.fills = m.fills;
  // Values show as prices on the price chart unless the script says otherwise.
  const f = m.format ?? (m.overlay ? "price" : undefined);
  def.format = f === "price" || f === "volume" || f === "percent" ? f : undefined;
}

function toOutput(r: RunResult): Output {
  const o = r.out;
  const out: Output = { plots: o.plots, colors: o.colors, offsets: o.offsets, fillColors: o.fillColors };
  if (o.background) out.background = o.background;
  if (o.barColors) out.barColors = o.barColors;
  if (o.markers.length) out.markers = o.markers;
  if (o.labels.length) out.labels = o.labels;
  if (o.boxes.length) out.boxes = o.boxes;
  if (o.lines.length) out.lines = o.lines;
  if (o.alerts?.length) out.alerts = o.alerts;
  if (o.alertConds?.length) out.alertConds = o.alertConds;
  if (r.meta.hlines.length) out.hlineValues = Object.fromEntries(r.meta.hlines.map((h) => [h.id, h.value]));
  return out;
}

export const scripts = new Scripts();
