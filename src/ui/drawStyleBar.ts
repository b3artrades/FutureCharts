/**
 * Floating bar above the chart for the selected drawing: color, line width,
 * line style, settings, lock, clone and delete (like TradingView's).
 */
import { toHex } from "../chart/drawIndicators";
import type { DrawingLayer } from "../drawings/layer";
import { drawingUi } from "../drawings/layer";
import { findTool } from "../drawings/registry";
import { drawingStore } from "../drawings/store";

const svg = (path: string) =>
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;

const ICON = {
  gear: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
  lock: "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5z",
  unlock: "M7 11V8a5 5 0 0 1 9.6-2M5 11h14v10H5z",
  clone: "M8 8h12v12H8zM4 16V4h12",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  bell: "M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0",
};

export class DrawStyleBar {
  private readonly el: HTMLDivElement;
  private layer: DrawingLayer | null = null;
  private checkpointed = false;

  constructor(private readonly chartElementOf: (layer: DrawingLayer) => HTMLElement | null) {
    this.el = document.createElement("div");
    this.el.className = "ds-bar hidden";
    document.body.append(this.el);
    this.el.addEventListener("pointerdown", (e) => e.stopPropagation());
    drawingStore.onChange(() => {
      if (this.layer && !this.layer.selectedDrawing) this.show(null);
    });
    window.addEventListener("resize", () => this.position());
  }

  show(layer: DrawingLayer | null): void {
    this.layer = layer;
    this.checkpointed = false;
    const d = layer?.selectedDrawing;
    if (!layer || !d) {
      this.el.classList.add("hidden");
      return;
    }
    const tool = findTool(d.tool);
    const sym = layer.symbol!;
    const has = (id: string) => tool?.props.some((p) => p.id === id);
    const set = (k: string, val: string | number) => {
      const cur = drawingStore.find(sym, d.id);
      if (!cur) return;
      if (!this.checkpointed) {
        drawingStore.checkpoint(sym, "Change drawing style");
        this.checkpointed = true;
      }
      cur.props[k] = val;
      drawingStore.changed(sym);
    };
    this.el.innerHTML = "";
    const title = document.createElement("span");
    title.className = "ds-title";
    title.textContent = tool?.name ?? d.tool;
    this.el.append(title);
    if (has("color")) {
      const c = document.createElement("input");
      c.type = "color";
      c.title = "Color";
      c.value = toHex(String(d.props.color ?? "#2962FF"));
      c.addEventListener("input", () => set("color", c.value));
      this.el.append(c);
    }
    if (has("width")) {
      const w = document.createElement("select");
      w.title = "Line width";
      for (const n of [1, 2, 3, 4]) w.append(new Option(`${n}px`, String(n)));
      w.value = String(d.props.width ?? 1);
      w.addEventListener("change", () => set("width", Number(w.value)));
      this.el.append(w);
    }
    if (has("style")) {
      const st = document.createElement("select");
      st.title = "Line style";
      for (const [v, label] of [
        ["Solid", "───"],
        ["Dashed", "– – –"],
        ["Dotted", "·····"],
      ])
        st.append(new Option(label, v));
      st.value = String(d.props.style ?? "Solid");
      st.addEventListener("change", () => set("style", st.value));
      this.el.append(st);
    }
    const btn = (icon: string, titleText: string, fn: () => void, active = false) => {
      const b = document.createElement("button");
      b.className = `ds-btn${active ? " active" : ""}`;
      b.title = titleText;
      b.innerHTML = svg(icon);
      b.addEventListener("click", fn);
      this.el.append(b);
    };
    btn(ICON.gear, "Settings (or double-click the drawing)", () => drawingUi.edit?.(layer, d));
    btn(d.locked ? ICON.lock : ICON.unlock, d.locked ? "Unlock" : "Lock", () => {
      const cur = drawingStore.find(sym, d.id);
      if (!cur) return;
      drawingStore.checkpoint(sym, cur.locked ? "Unlock drawing" : "Lock drawing");
      cur.locked = !cur.locked;
      drawingStore.changed(sym);
      this.show(layer);
    }, !!d.locked);
    if (drawingUi.alert && drawingUi.canAlert?.(d)) btn(ICON.bell, "Add alert", () => drawingUi.alert?.(sym, d));
    btn(ICON.clone, "Clone", () => layer.cloneSelected());
    btn(ICON.trash, "Remove (Delete)", () => layer.deleteSelected());
    this.el.classList.remove("hidden");
    this.position();
  }

  private position(): void {
    if (!this.layer || this.el.classList.contains("hidden")) return;
    const host = this.chartElementOf(this.layer);
    if (!host) return;
    const r = host.getBoundingClientRect();
    const w = this.el.offsetWidth;
    this.el.style.left = `${Math.max(r.left + 4, r.left + (r.width - w) / 2)}px`;
    this.el.style.top = `${r.top + 34}px`;
  }
}
