/**
 * Side panel for the active chart: Object tree (indicators and drawings with
 * show / hide, lock, settings, delete) and Data window (every value at the
 * crosshair bar, or the last bar).
 */
import type { Chart } from "../chart/chart";
import { findTool } from "../drawings/registry";
import { drawingStore } from "../drawings/store";
import { decimalsFor } from "../chart/priceScale";

export interface ChartPanelHandlers {
  chart(): Chart;
  openSettings(chart: Chart, uid: string): void;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const OPEN_KEY = "b3ar-charts:chart-panel";

export class ChartPanel {
  readonly root = h("aside", "ofp cpanel hidden");
  readonly button = h("button", "tb-icon ofp-toggle");
  private readonly objView = h("div", "cp-view");
  private readonly dataView = h("div", "cp-view hidden");
  private tab: "objects" | "data" = "objects";
  private chart: Chart | null = null;
  private unsubBar: (() => void) | null = null;
  private raf = 0;

  constructor(private readonly cb: ChartPanelHandlers) {
    const tabs = h("div", "ofp-tabs");
    const objTab = h("button", "ofp-tab active", "Object tree");
    const dataTab = h("button", "ofp-tab", "Data window");
    objTab.onclick = () => this.setTab("objects", objTab, dataTab);
    dataTab.onclick = () => this.setTab("data", dataTab, objTab);
    tabs.append(objTab, dataTab);
    this.root.append(tabs, this.objView, this.dataView);
    this.button.title = "Object tree and data window";
    this.button.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M12 3l9 5-9 5-9-5z"/><path d="M3 12.5l9 5 9-5M3 17l9 5 9-5"/></svg>`;
    this.button.onclick = () => this.toggle();
    const saved = localStorage.getItem(OPEN_KEY);
    if (saved === "objects" || saved === "data") {
      this.root.classList.remove("hidden");
      this.button.classList.add("active");
      if (saved === "data") this.setTab("data", dataTab, objTab);
    }
    drawingStore.onChange(() => this.refresh());
  }

  get open(): boolean {
    return !this.root.classList.contains("hidden");
  }

  toggle(tab?: "objects" | "data"): void {
    if (tab && this.open && this.tab !== tab) {
      this.root.querySelectorAll<HTMLButtonElement>(".ofp-tab")[tab === "objects" ? 0 : 1].click();
      return;
    }
    this.root.classList.toggle("hidden");
    if (tab && this.open && this.tab !== tab) this.root.querySelectorAll<HTMLButtonElement>(".ofp-tab")[tab === "objects" ? 0 : 1].click();
    this.button.classList.toggle("active", this.open);
    this.saveOpen();
    window.dispatchEvent(new Event("resize"));
    this.refresh();
  }

  /** Opens the panel on a tab (does nothing if it's already showing it). */
  show(tab: "objects" | "data"): void {
    if (this.open && this.tab === tab) return;
    this.toggle(tab);
  }

  /** Follow the active chart (call when it changes). */
  attach(): void {
    const chart = this.cb.chart();
    if (chart === this.chart) {
      this.refresh();
      return;
    }
    this.unsubBar?.();
    this.chart = chart;
    this.unsubBar = chart.onLegendBar(() => {
      if (this.open && this.tab === "data") this.schedule();
    });
    this.refresh();
  }

  /** Redraw after indicators, drawings or the selection changed. */
  refresh(): void {
    if (!this.open) return;
    if (this.tab === "objects") this.renderObjects();
    else this.schedule();
  }

  private saveOpen(): void {
    localStorage.setItem(OPEN_KEY, this.open ? this.tab : "");
  }

  private setTab(tab: "objects" | "data", on: HTMLElement, off: HTMLElement): void {
    this.tab = tab;
    on.classList.add("active");
    off.classList.remove("active");
    this.objView.classList.toggle("hidden", tab !== "objects");
    this.dataView.classList.toggle("hidden", tab !== "data");
    this.saveOpen();
    this.refresh();
  }

  private schedule(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.renderData();
    });
  }

  // ------------------------------------------------------------ object tree

  private renderObjects(): void {
    const chart = this.chart;
    const v = this.objView;
    v.innerHTML = "";
    if (!chart) return;
    const insts = chart.engine.instances;
    const sec = (title: string, count: number, extra?: HTMLElement) => {
      const s = h("div", "cp-sec");
      s.append(h("span", "", `${title} (${count})`));
      if (extra) s.append(extra);
      v.append(s);
    };
    const btn = (text: string, title: string, fn: () => void, cls = "") => {
      const b = h("button", `cp-btn ${cls}`, text);
      b.title = title;
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        fn();
      });
      return b;
    };

    sec("Indicators", insts.length);
    if (!insts.length) v.append(h("div", "cp-empty", "No indicators on this chart."));
    for (const inst of insts) {
      const row = h("div", `cp-row${inst.visible ? "" : " off"}`);
      const name = h("span", "cp-name", chart.indicatorTitle(inst.uid));
      name.title = `${inst.def.name}: click for settings`;
      name.addEventListener("click", () => this.cb.openSettings(chart, inst.uid));
      const tag = h("span", "cp-tag", inst.def.placement === "pane" ? "pane" : "");
      if (inst.error) {
        tag.textContent = "error";
        tag.classList.add("err");
        tag.title = inst.error;
      }
      row.append(
        btn(inst.visible ? "◉" : "○", inst.visible ? "Hide" : "Show", () => {
          chart.setIndicatorVisible(inst.uid, !inst.visible);
          this.refresh();
        }),
        name,
        tag,
        btn("⚙", "Settings", () => this.cb.openSettings(chart, inst.uid)),
        btn("✕", "Remove", () => {
          chart.removeIndicator(inst.uid);
          this.refresh();
        }),
      );
      v.append(row);
    }

    const layer = chart.drawings;
    const sym = layer.symbol;
    const list = sym ? drawingStore.list(sym) : [];
    const clear = list.length
      ? btn("Remove all", `Remove every drawing on ${sym}`, () => {
          if (sym) drawingStore.removeAll(sym);
        }, "cp-small")
      : undefined;
    sec(`Drawings${sym ? ` on ${sym}` : ""}`, list.length, clear);
    if (!list.length) v.append(h("div", "cp-empty", "No drawings on this symbol."));
    const sel = layer.selectedDrawing?.id;
    const dec = decimalsFor(chart.symbolSpec?.tickSize ?? 0.25);
    // Newest (topmost) first, like a layer list.
    for (const d of [...list].reverse()) {
      const tool = findTool(d.tool);
      const row = h("div", `cp-row${d.hidden ? " off" : ""}${d.id === sel ? " sel" : ""}`);
      const label = typeof d.props.text === "string" && d.props.text.trim() ? ` "${d.props.text.trim().slice(0, 24)}"` : "";
      const price = d.points.length ? ` @ ${d.points[0].p.toFixed(dec)}` : "";
      const name = h("span", "cp-name", `${tool?.name ?? d.tool}${label}${price}`);
      name.title = "Click to select it on the chart";
      name.addEventListener("click", () => {
        if (d.hidden) return;
        layer.select(d.id);
        this.refresh();
      });
      const change = (label2: string, fn: () => void) => {
        if (!sym) return;
        drawingStore.checkpoint(sym, label2);
        fn();
        drawingStore.changed(sym);
      };
      row.append(
        btn(d.hidden ? "○" : "◉", d.hidden ? "Show" : "Hide", () =>
          change(d.hidden ? "Show drawing" : "Hide drawing", () => {
            d.hidden = !d.hidden;
            if (d.hidden && layer.selectedDrawing?.id === d.id) layer.select(null);
          }),
        ),
        name,
        btn(d.locked ? "🔒" : "🔓", d.locked ? "Unlock" : "Lock (can't be moved)", () => change(d.locked ? "Unlock drawing" : "Lock drawing", () => (d.locked = !d.locked)), d.locked ? "on" : "dim"),
        btn("✕", "Remove", () => sym && drawingStore.remove(sym, d.id)),
      );
      v.append(row);
    }
  }

  // ------------------------------------------------------------ data window

  private renderData(): void {
    const chart = this.chart;
    if (!chart || !this.open || this.tab !== "data") return;
    const dw = chart.dataWindow();
    if (!dw) {
      this.dataView.innerHTML = `<div class="cp-empty">No data yet.</div>`;
      return;
    }
    const row = (r: { label: string; value: string; color?: string }) => `<div class="dw-row"><span class="dw-label">${esc(r.label)}</span><span class="dw-val"${r.color ? ` style="color:${r.color}"` : ""}>${esc(r.value)}</span></div>`;
    let html = `<div class="dw-time">${esc(dw.time)}</div><div class="cp-sec"><span>${esc(chart.symbolSpec?.symbol ?? "")}</span></div>`;
    html += dw.bar.map(row).join("");
    for (const ind of dw.indicators) {
      html += `<div class="cp-sec${ind.visible ? "" : " off"}"><span>${esc(ind.title)}</span></div>`;
      html += ind.rows.length ? ind.rows.map(row).join("") : `<div class="dw-row"><span class="dw-label">—</span></div>`;
    }
    this.dataView.innerHTML = html;
  }
}

