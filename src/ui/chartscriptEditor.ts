/**
 * The Chartscript editor: a panel docked under the charts (opened from the code button at the
 * bottom of the left toolbar, or Alt+E).
 *
 * - Ctrl+S saves the script and runs it: on every chart it's on, or once on the active chart
 *   if it's on none, so errors show right away.
 * - The output column shows the last run (errors with their line, `log()` output, timing).
 * - Scripts are files (see chartscript/store.ts); each save keeps the previous version.
 */
import type * as M from "monaco-editor";
import { scriptHost, type RunReport } from "../chartscript/host";
import type { Monaco } from "../chartscript/monaco";
import { SCRIPT_PREFIX, scripts } from "../chartscript/scripts";
import { scriptStore } from "../chartscript/store";
import type { ComputeContext } from "../indicators/types";
import { toast } from "./toast";

export interface ChartscriptEditorHost {
  /** Data of the active chart (to run a script that isn't on any chart). */
  activeContext(): ComputeContext | null;
  /** Whether the indicator is on any chart. */
  onAnyChart(defId: string): boolean;
  addToChart(defId: string): void;
}

const UI_KEY = "b3ar-charts:chartscript-ui";
const ICON = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"/></svg>`;

interface UiState {
  open: boolean;
  height: number;
  current: string | null;
}

function loadUi(): UiState {
  try {
    return { open: false, height: 320, current: null, ...(JSON.parse(localStorage.getItem(UI_KEY) ?? "{}") as Partial<UiState>) };
  } catch {
    return { open: false, height: 320, current: null };
  }
}

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};

const fmtWhen = (ms: number) => {
  const d = new Date(ms);
  const today = new Date();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === today.toDateString() ? `Today ${time}` : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
};

export class ChartscriptEditor {
  /** The toggle button for the left toolbar. */
  readonly button = h("button", "dt-btn single cs-toggle");
  private readonly panel: HTMLElement;
  private readonly picker = h("button", "cs-picker");
  private readonly dirtyDot = h("span", "cs-dirty", "●");
  private readonly saveBtn = h("button", "cs-btn primary", "Save");
  private readonly addBtn = h("button", "cs-btn", "Add to chart");
  private readonly historyBtn = h("button", "cs-btn", "History");
  private readonly status = h("div", "cs-status");
  private readonly logs = h("div", "cs-logs");
  /** Tips for common mistakes the type checker finds (series math). */
  private readonly hint = h("div", "cs-hint hidden");
  private readonly host_: HTMLDivElement = h("div", "cs-editor");
  private readonly menu = h("div", "cs-menu hidden");
  private monaco: Monaco | null = null;
  private editor: M.editor.IStandaloneCodeEditor | null = null;
  private readonly models = new Map<string, M.editor.ITextModel>();
  /** Text of each script as last saved (to tell unsaved changes). */
  private readonly savedText = new Map<string, string>();
  private ui = loadUi();

  constructor(
    panel: HTMLElement,
    private readonly host: ChartscriptEditorHost,
  ) {
    this.panel = panel;
    this.button.innerHTML = ICON;
    this.button.title = "Chartscript editor (Alt+E)";
    this.button.addEventListener("click", () => this.toggle());
    this.build();
    scriptHost.onReport((r) => this.onReport(r));
    scripts.onListChanged(() => this.renderPicker());
    if (this.ui.open) void this.open();
  }

  /** For tests: set the editor text, read its markers ("chartscript" = run errors, "typescript" = type errors). */
  readonly debug = {
    setText: (code: string) => {
      const id = this.current;
      if (id) this.models.get(id)?.setValue(code);
    },
    markers: (owner = "chartscript") => {
      const id = this.current;
      const model = id ? this.models.get(id) : null;
      if (!this.monaco || !model) return [];
      return this.monaco.editor.getModelMarkers({ resource: model.uri, owner }).map((m) => ({ line: m.startLineNumber, message: m.message }));
    },
  };

  get isOpen(): boolean {
    return this.ui.open;
  }

  toggle(): void {
    if (this.ui.open) this.close();
    else void this.open();
  }

  /** Opens the panel, on a given script if asked. */
  async open(id?: string): Promise<void> {
    this.ui.open = true;
    this.saveUi();
    this.panel.classList.remove("hidden");
    this.panel.style.height = `${this.clampHeight(this.ui.height)}px`;
    this.button.classList.add("active");
    await scripts.ready();
    const list = scripts.list();
    let target = id ?? (this.ui.current && scripts.get(this.ui.current) ? this.ui.current : list[0]?.id);
    if (!target) target = await scripts.create("my-script");
    await this.ensureEditor();
    this.show(target);
    this.editor?.focus();
  }

  close(): void {
    this.ui.open = false;
    this.saveUi();
    this.panel.classList.add("hidden");
    this.button.classList.remove("active");
    this.menu.classList.add("hidden");
  }

  /** Follows the app theme. */
  refreshTheme(): void {
    if (!this.monaco) return;
    const css = getComputedStyle(document.documentElement);
    const v = (k: string, d: string) => css.getPropertyValue(k).trim() || d;
    const bg = v("--bg", "#131722");
    const dark = luminance(bg) < 0.5;
    this.monaco.editor.defineTheme("b3ar", {
      base: dark ? "vs-dark" : "vs",
      inherit: true,
      rules: [],
      colors: {
        "editor.background": toHex(bg),
        "editorGutter.background": toHex(bg),
        "editor.lineHighlightBackground": dark ? "#ffffff0a" : "#0000000a",
        "editorWidget.background": toHex(v("--panel", "#1e222d")),
      },
    });
    this.monaco.editor.setTheme("b3ar");
  }

  // ---------------------------------------------------------------- building

  private build(): void {
    const p = this.panel;
    p.classList.add("cs-panel");
    if (!this.ui.open) p.classList.add("hidden");
    const resize = h("div", "cs-resize");
    resize.title = "Drag to resize";
    resize.addEventListener("pointerdown", (e) => this.startResize(e));
    const head = h("div", "cs-head");
    const logo = h("span", "cs-logo", "Chartscript");
    this.picker.title = "Switch script";
    this.picker.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openPickerMenu();
    });
    this.dirtyDot.title = "Unsaved changes";
    this.saveBtn.title = "Save and run (Ctrl+S)";
    this.saveBtn.addEventListener("click", () => void this.save());
    this.addBtn.title = "Add this script to the active chart";
    this.addBtn.addEventListener("click", () => this.addToChart());
    this.historyBtn.title = "Earlier versions";
    this.historyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.openHistoryMenu();
    });
    const close = h("button", "cs-btn icon", "✕");
    close.title = "Close (Alt+E)";
    close.addEventListener("click", () => this.close());
    head.append(logo, this.picker, this.dirtyDot, h("div", "tb-spacer"), this.historyBtn, this.addBtn, this.saveBtn, close);
    const body = h("div", "cs-body");
    const side = h("div", "cs-side");
    const outHead = h("div", "cs-side-head", "Output");
    side.append(outHead, this.status, this.hint, this.logs);
    body.append(this.host_, side);
    p.append(resize, head, body);
    document.body.append(this.menu);
    document.addEventListener("pointerdown", (e) => {
      if (!this.menu.contains(e.target as Node)) this.menu.classList.add("hidden");
    });
    // Keys typed in the editor are the editor's, not the app's shortcuts (except Alt+E to close).
    p.addEventListener("keydown", (e) => {
      if (e.altKey && !e.ctrlKey && (e.key === "e" || e.key === "E")) {
        e.preventDefault();
        this.close();
      }
      e.stopPropagation();
    });
    this.setStatus("idle", "Save (Ctrl+S) to run the script on the active chart.");
  }

  private async ensureEditor(): Promise<void> {
    if (this.editor) return;
    this.setStatus("idle", "Loading the editor…");
    const { loadMonaco } = await import("../chartscript/monaco");
    const monaco = await loadMonaco();
    this.monaco = monaco;
    this.refreshTheme();
    this.editor = monaco.editor.create(this.host_, {
      automaticLayout: true,
      fontSize: 13,
      fontFamily: "Consolas, 'Cascadia Code', 'JetBrains Mono', monospace",
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      tabSize: 2,
      theme: "b3ar",
      fixedOverflowWidgets: true,
    });
    this.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void this.save());
    this.editor.onDidChangeModelContent(() => this.renderDirty());
    monaco.editor.onDidChangeMarkers(() => this.renderHint());
    this.setStatus("idle", "Save (Ctrl+S) to run the script on the active chart.");
  }

  // ---------------------------------------------------------------- scripts

  private get current(): string | null {
    return this.ui.current;
  }

  private show(id: string): void {
    const s = scripts.get(id);
    if (!s || !this.monaco || !this.editor) return;
    let model = this.models.get(id);
    if (!model) {
      model = this.monaco.editor.createModel(s.code, "typescript", this.monaco.Uri.parse(`file:///scripts/${id}.ts`));
      this.models.set(id, model);
      this.savedText.set(id, s.code);
    } else if (model.getValue() === this.savedText.get(id) && s.code !== model.getValue()) {
      // Changed on disk (another editor) and not edited here: take the new text.
      model.setValue(s.code);
      this.savedText.set(id, s.code);
    }
    this.editor.setModel(model);
    this.ui.current = id;
    this.saveUi();
    this.setStatus("idle", "Save (Ctrl+S) to run the script on the active chart.");
    this.logs.innerHTML = "";
    this.renderPicker();
    this.renderDirty();
  }

  private async save(): Promise<void> {
    const id = this.current;
    const model = id ? this.models.get(id) : null;
    if (!id || !model) return;
    const code = model.getValue();
    this.setStatus("busy", "Saving…");
    try {
      await scripts.save(id, code);
    } catch (e) {
      this.setStatus("error", `Couldn't save: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.savedText.set(id, code);
    this.renderDirty();
    const defId = SCRIPT_PREFIX + id;
    // On a chart: saving re-ran it there (its report arrives). Otherwise run it once here.
    if (this.host.onAnyChart(defId)) {
      this.setStatus("busy", "Running…");
      return;
    }
    const ctx = this.host.activeContext();
    if (!ctx) {
      this.setStatus("idle", "Saved. Open a chart to run it.");
      return;
    }
    this.setStatus("busy", "Running…");
    scripts.run(id, ctx, {}).catch(() => {
      /* the report shows the error */
    });
  }

  private addToChart(): void {
    const id = this.current;
    if (!id) return;
    const model = this.models.get(id);
    const add = () => this.host.addToChart(SCRIPT_PREFIX + id);
    if (model && model.getValue() !== this.savedText.get(id)) void this.save().then(add);
    else add();
  }

  // ---------------------------------------------------------------- output

  private onReport(r: RunReport): void {
    if (r.scriptId !== this.current) return;
    const s = scripts.get(r.scriptId);
    // Only the current text's runs (an older version may still finish).
    if (s && r.version !== s.version) return;
    const model = this.models.get(r.scriptId);
    if (this.monaco && model) {
      const markers: M.editor.IMarkerData[] = [];
      if (!r.ok && r.error?.line) {
        const line = Math.max(1, Math.min(model.getLineCount(), r.error.line));
        markers.push({ severity: this.monaco.MarkerSeverity.Error, message: r.error.message, startLineNumber: line, startColumn: r.error.col ?? 1, endLineNumber: line, endColumn: r.error.col ? r.error.col + 1 : model.getLineMaxColumn(line) });
      }
      this.monaco.editor.setModelMarkers(model, "chartscript", markers);
    }
    const where = `${r.symbol} · ${r.tf} · ${r.bars.toLocaleString()} bars`;
    if (r.ok) this.setStatus("ok", `Ran on ${where} in ${r.ms < 10 ? r.ms.toFixed(1) : Math.round(r.ms)} ms.`);
    else {
      const err = r.error!;
      this.setStatus("error", `${err.kind === "syntax" ? "Syntax error" : err.kind === "timeout" ? "Stopped" : "Error"}${err.line ? ` on line ${err.line}` : ""}: ${err.message}`, err.line);
    }
    this.logs.innerHTML = "";
    for (const l of r.logs) this.logs.append(h("div", "cs-log", l));
    if (!r.logs.length) this.logs.append(h("div", "cs-log muted", "log() output shows here."));
  }

  private setStatus(kind: "idle" | "busy" | "ok" | "error", text: string, line?: number): void {
    this.status.className = `cs-status ${kind}`;
    this.status.textContent = text;
    this.status.onclick = null;
    this.status.classList.toggle("link", !!line);
    if (line) {
      this.status.title = "Go to the line";
      this.status.onclick = () => {
        this.editor?.revealLineInCenter(line);
        this.editor?.setPosition({ lineNumber: line, column: 1 });
        this.editor?.focus();
      };
    } else this.status.title = "";
  }

  /**
   * Plain-language tips for the type errors people hit most: math on whole series (Pine's
   * `close - open`) and comparing series.
   */
  private renderHint(): void {
    const id = this.current;
    const model = id ? this.models.get(id) : null;
    if (!this.monaco || !model) return;
    const ts = this.monaco.editor.getModelMarkers({ resource: model.uri, owner: "typescript" });
    const math = ts.find((m) => /arithmetic operation|Operator '[<>]=?' cannot be applied/.test(m.message));
    this.hint.classList.toggle("hidden", !math);
    if (math)
      this.hint.textContent = `Line ${math.startLineNumber}: series are arrays, so Pine-style math like close - open doesn't work on them. Build a series per bar instead: series(i => close[i] - open[i]). Inside it, close[i - 1] is Pine's close[1].`;
  }

  // ---------------------------------------------------------------- header

  private renderPicker(): void {
    const id = this.current;
    this.picker.textContent = id ? `${scripts.titleOf(id)}  ▾` : "No script  ▾";
    this.picker.title = id ? `${id}.ts · switch script` : "Switch script";
  }

  private renderDirty(): void {
    const id = this.current;
    const model = id ? this.models.get(id) : null;
    const dirty = !!model && model.getValue() !== this.savedText.get(id!);
    this.dirtyDot.classList.toggle("on", dirty);
  }

  private openMenu(anchor: HTMLElement, fill: (m: HTMLElement) => void): void {
    const m = this.menu;
    m.innerHTML = "";
    fill(m);
    m.classList.remove("hidden");
    const r = anchor.getBoundingClientRect();
    const mh = m.offsetHeight;
    m.style.left = `${Math.min(r.left, window.innerWidth - m.offsetWidth - 8)}px`;
    m.style.top = `${Math.max(8, r.top - mh - 4)}px`;
  }

  private item(m: HTMLElement, text: string, run: () => void, cls = ""): HTMLButtonElement {
    const b = h("button", `cs-menu-item ${cls}`.trim(), text);
    b.addEventListener("click", () => {
      run();
    });
    m.append(b);
    return b;
  }

  private openPickerMenu(): void {
    this.openMenu(this.picker, (m) => {
      for (const s of scripts.list()) {
        const b = this.item(m, scripts.titleOf(s.id), () => {
          m.classList.add("hidden");
          this.show(s.id);
        });
        b.classList.toggle("active", s.id === this.current);
        const file = h("span", "cs-menu-sub", `${s.id}.ts`);
        b.append(file);
      }
      m.append(h("div", "cs-menu-sep"));
      this.item(m, "New script", () => {
        m.classList.add("hidden");
        // Run it once so it shows by its title.
        void scripts.create("my-script").then((id) => {
          this.show(id);
          void this.save();
        });
      });
      if (scriptStore.kind === "files")
        this.item(m, "Where are my scripts?", () => {
          m.classList.add("hidden");
          void scriptStore.folder().then((f) => f && toast(`Scripts are .ts files in ${f}`));
        });
      const id = this.current;
      if (id) {
        let armed = false;
        const del = this.item(
          m,
          "Delete this script…",
          () => {
            if (!armed) {
              armed = true;
              del.textContent = "Click again to delete it";
              return;
            }
            m.classList.add("hidden");
            void this.remove(id);
          },
          "danger",
        );
      }
    });
  }

  private async remove(id: string): Promise<void> {
    try {
      await scripts.remove(id);
    } catch (e) {
      toast(`Couldn't delete: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.models.get(id)?.dispose();
    this.models.delete(id);
    this.savedText.delete(id);
    toast(`Deleted ${id}.ts (an earlier version is kept in the script's history).`);
    const next = scripts.list()[0]?.id ?? (await scripts.create("my-script"));
    this.show(next);
  }

  private async openHistoryMenu(): Promise<void> {
    const id = this.current;
    if (!id) return;
    let versions: number[] = [];
    try {
      versions = await scriptStore.history(id);
    } catch {
      versions = [];
    }
    this.openMenu(this.historyBtn, (m) => {
      if (!versions.length) {
        m.append(h("div", "cs-menu-note", "No earlier versions yet. Each save keeps the one before it."));
        return;
      }
      m.append(h("div", "cs-menu-note", "Open an earlier version (save to keep it):"));
      for (const ts of versions.slice(0, 30)) {
        this.item(m, fmtWhen(ts), () => {
          m.classList.add("hidden");
          void scriptStore.readVersion(id, ts).then((code) => {
            this.models.get(id)?.setValue(code);
            toast(`Opened the version from ${fmtWhen(ts)}. Save to keep it.`);
          });
        });
      }
    });
  }

  // ---------------------------------------------------------------- resize

  private clampHeight(px: number): number {
    return Math.round(Math.max(140, Math.min(window.innerHeight * 0.75, px)));
  }

  private startResize(e: PointerEvent): void {
    e.preventDefault();
    const startY = e.clientY;
    const start = this.panel.offsetHeight;
    const move = (ev: PointerEvent) => {
      this.panel.style.height = `${this.clampHeight(start + (startY - ev.clientY))}px`;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      this.ui.height = this.panel.offsetHeight;
      this.saveUi();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  private saveUi(): void {
    try {
      localStorage.setItem(UI_KEY, JSON.stringify(this.ui));
    } catch {
      /* ignore */
    }
  }
}

function parseRgb(c: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})/i.exec(c);
  if (m) return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)];
  const r = /rgba?\(([^)]+)\)/.exec(c);
  if (r) {
    const p = r[1].split(",").map((x) => parseFloat(x));
    return [p[0] || 0, p[1] || 0, p[2] || 0];
  }
  return [19, 23, 34];
}

function luminance(c: string): number {
  const [r, g, b] = parseRgb(c);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function toHex(c: string): string {
  const [r, g, b] = parseRgb(c);
  return `#${[r, g, b].map((x) => Math.round(x).toString(16).padStart(2, "0")).join("")}`;
}
