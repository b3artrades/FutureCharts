/**
 * One chart's drawing layer: creates drawings with the active tool, selects,
 * drags anchors or whole drawings, hit-tests and renders. Drawings live in the
 * shared store (per symbol), so every chart of a symbol shows them.
 */
import { findTool } from "./registry";
import { motionOn } from "../ui/motion";
import { drawingState } from "./state";
import { drawingStore, newDrawingId } from "./store";
import { shiftAnchor } from "./tools/common";
import type { Anchor, Drawing, Handle, Props, ToolDef, View } from "./types";

export interface LayerHost {
  /** Price pane view, or null when there is no data. */
  view(): View | null;
  symbol(): string | null;
  requestRender(): void;
  addIndicator(id: string, inputs: Record<string, string>): void;
}

/** App hooks: open settings for a drawing; selection changed (for the floating style bar). */
export const drawingUi: {
  edit?: (layer: DrawingLayer, d: Drawing) => void;
  selection?: (layer: DrawingLayer | null) => void;
  /** "Add alert" on a drawing (only offered for drawings alerts can follow). */
  alert?: (symbol: string, d: Drawing) => void;
  canAlert?: (d: Drawing) => boolean;
} = {};

let selectedLayer: DrawingLayer | null = null;

const HANDLE_R = 5;
/** Animations (with Animations on): a new drawing pops in, a deleted one fades, a hovered handle grows. */
const BORN_MS = 260;
const FADE_MS = 200;
const GROW_MS = 120;
const ease = (k: number) => 1 - (1 - k) ** 3;
const HIT_PX = 6;
const MAGNET_PX = 30;

export function defaultProps(tool: ToolDef): Props {
  const out: Props = {};
  for (const p of tool.props) out[p.id] = p.default;
  return out;
}

interface Creating {
  d: Drawing;
  tool: ToolDef;
  placed: number;
  downX: number;
  downY: number;
  /** Freehand stroke in progress (mouse button held). */
  drawing?: boolean;
}

interface Drag {
  id: string;
  handle: number | null;
  x0: number;
  y0: number;
  orig: Anchor[];
  moved: boolean;
}

export class DrawingLayer {
  selected: string | null = null;
  private hover: { id: string; handle: number | null } | null = null;
  /** Drawings just placed (id → when). */
  private readonly born = new Map<string, number>();
  /** Drawings just deleted, still fading. */
  private dying: { d: Drawing; t0: number }[] = [];
  /** When the hovered handle started growing. */
  private hoverAt = 0;
  private creating: Creating | null = null;
  private drag: Drag | null = null;
  private readonly unsubs: (() => void)[] = [];
  private lastTool: string | null = drawingState.tool;

  constructor(private readonly host: LayerHost) {
    this.unsubs.push(
      drawingStore.onChange((sym) => {
        if (sym !== host.symbol()) return;
        if (this.selected && !drawingStore.find(sym, this.selected)) this.select(null);
        host.requestRender();
      }),
      drawingState.onChange(() => {
        if (drawingState.tool !== this.lastTool) {
          this.creating = null;
          this.lastTool = drawingState.tool;
          // Picking a tool clears the selection (and its floating style bar), like TradingView.
          if (drawingState.tool) this.select(null);
        }
        host.requestRender();
      }),
    );
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    if (selectedLayer === this) {
      selectedLayer = null;
      drawingUi.selection?.(null);
    }
  }

  get symbol(): string | null {
    return this.host.symbol();
  }

  get drawings(): Drawing[] {
    const s = this.host.symbol();
    return s ? drawingStore.list(s) : [];
  }

  get selectedDrawing(): Drawing | undefined {
    const s = this.host.symbol();
    return s && this.selected ? drawingStore.find(s, this.selected) : undefined;
  }

  get busy(): boolean {
    return !!this.creating || !!this.drag;
  }

  /** Symbol changed: drop selection and any half-made drawing. */
  reset(): void {
    this.creating = null;
    this.drag = null;
    this.hover = null;
    this.select(null);
  }

  // ------------------------------------------------------------- selection

  select(id: string | null): void {
    if (this.selected === id) return;
    this.selected = id;
    if (id) {
      if (selectedLayer && selectedLayer !== this) selectedLayer.select(null);
      selectedLayer = this;
      drawingUi.selection?.(this);
    } else if (selectedLayer === this) {
      selectedLayer = null;
      drawingUi.selection?.(null);
    }
    this.host.requestRender();
  }

  deleteSelected(): boolean {
    const s = this.host.symbol();
    const d = this.selectedDrawing;
    if (!s || !d) return false;
    this.fadeOut(d);
    drawingStore.remove(s, d.id);
    this.select(null);
    return true;
  }

  cloneSelected(): void {
    const s = this.host.symbol();
    const d = this.selectedDrawing;
    if (!s || !d) return;
    const copy: Drawing = JSON.parse(JSON.stringify(d));
    copy.id = newDrawingId();
    copy.locked = false;
    drawingStore.add(s, copy);
    this.popIn(copy.id);
    this.select(copy.id);
  }

  /** Cancels a drawing being placed (Escape). */
  cancel(): boolean {
    if (!this.creating) return false;
    this.creating = null;
    this.host.requestRender();
    return true;
  }

  // ------------------------------------------------------------------ input

  /** Anchor under the mouse: snapped to a bar, price to the tick (or to OHLC with the magnet). */
  anchorAt(v: View, x: number, y: number): Anchor {
    const idx = Math.round(v.ix(x));
    let p = v.p(y);
    const n = v.bars.length;
    if (drawingState.magnet !== "off" && idx >= 0 && idx < n) {
      const b = v.bars;
      let best = NaN;
      let bestD = Infinity;
      for (const c of [b.open[idx], b.high[idx], b.low[idx], b.close[idx]]) {
        const dd = Math.abs(v.y(c) - y);
        if (dd < bestD) {
          bestD = dd;
          best = c;
        }
      }
      if (drawingState.magnet === "strong" || bestD <= MAGNET_PX) p = best;
    }
    const tick = v.spec.tickSize;
    return { t: v.time(idx), p: Math.round(p / tick) * tick };
  }

  /** Unsnapped anchor (freehand strokes). */
  private anchorFree(v: View, x: number, y: number): Anchor {
    return { t: v.time(v.ix(x)), p: v.p(y) };
  }

  /** Finishes an open-ended drawing (path, polyline, ghost feed): double-click or Enter. */
  finishOpen(): boolean {
    const c = this.creating;
    const v = this.host.view();
    if (!c || !v || c.tool.anchors !== 0) return false;
    // Drop the point following the mouse and duplicates from the double-click.
    const pts = c.d.points.slice(0, c.placed).filter((a, k, arr) => k === 0 || a.t !== arr[k - 1].t || a.p !== arr[k - 1].p);
    if (pts.length < 2) {
      this.cancel();
      return true;
    }
    c.d.points = pts;
    this.finish(v);
    return true;
  }

  /** Returns true when the layer used the click (otherwise the chart pans). */
  pointerDown(x: number, y: number): boolean {
    const v = this.host.view();
    const sym = this.host.symbol();
    if (!v || !sym || y < v.top || y > v.bottom) return false;
    const tool = findTool(drawingState.tool);
    if (tool) {
      this.place(v, tool, x, y);
      return true;
    }
    if (drawingState.hideAll) return false;
    const h = this.hitTest(v, x, y);
    if (drawingState.cursor === "eraser") {
      if (!h) return false;
      const gone = drawingStore.find(sym, h.id);
      if (gone) this.fadeOut(gone);
      drawingStore.remove(sym, h.id);
      return true;
    }
    if (!h) {
      if (this.selected) this.select(null);
      return false;
    }
    this.select(h.id);
    const d = drawingStore.find(sym, h.id)!;
    if (!d.locked && !drawingState.lockAll) this.drag = { id: h.id, handle: h.handle, x0: x, y0: y, orig: d.points.map((a) => ({ ...a })), moved: false };
    return true;
  }

  /** Returns true when the move was used (preview or drag). */
  pointerMove(x: number, y: number): boolean {
    const v = this.host.view();
    const sym = this.host.symbol();
    if (!v || !sym) return false;
    if (this.creating) {
      const c = this.creating;
      if (c.tool.freehand) {
        if (!c.drawing) return true;
        const last = c.d.points[c.d.points.length - 1];
        if (Math.hypot(v.x(last.t) - x, v.y(last.p) - y) >= 2) c.d.points.push(this.anchorFree(v, x, y));
        this.host.requestRender();
        return true;
      }
      const a = this.anchorAt(v, x, y);
      if (c.tool.anchors === 0) {
        c.d.points[c.placed] = a;
        this.host.requestRender();
        return true;
      }
      for (let k = c.placed; k < c.d.points.length && k < Math.max(c.tool.anchors, 1); k++) c.d.points[k] = { ...a };
      c.tool.preview?.(c.d, c.placed, v);
      this.host.requestRender();
      return true;
    }
    if (this.drag) {
      const g = this.drag;
      const d = drawingStore.find(sym, g.id);
      if (!d) return true;
      if (!g.moved) {
        if (Math.hypot(x - g.x0, y - g.y0) < 3) return true;
        drawingStore.checkpoint(sym, g.handle !== null ? "Edit drawing" : "Move drawing");
        g.moved = true;
      }
      const tool = findTool(d.tool);
      if (g.handle !== null && tool) {
        d.points = g.orig.map((a) => ({ ...a }));
        const a = this.anchorAt(v, x, y);
        if (tool.moveHandle) tool.moveHandle(d, g.handle, a, v);
        else d.points[g.handle] = a;
      } else {
        const bars = Math.round((x - g.x0) / v.barSpacing);
        const tick = v.spec.tickSize;
        const dp = Math.round((v.p(y) - v.p(g.y0)) / tick) * tick;
        d.points = g.orig.map((a) => shiftAnchor(v, a, bars, dp));
      }
      drawingStore.changed(sym);
      return true;
    }
    // Hover feedback.
    const h = drawingState.hideAll ? null : this.hitTest(v, x, y);
    if (h?.id !== this.hover?.id || h?.handle !== this.hover?.handle) {
      this.hover = h;
      this.hoverAt = performance.now();
      this.host.requestRender();
    }
    return false;
  }

  pointerUp(x: number, y: number): boolean {
    const v = this.host.view();
    if (this.creating && v) {
      const c = this.creating;
      if (c.tool.freehand) {
        if (c.d.points.length >= 2) this.finish(v);
        else this.cancel();
        return true;
      }
      // Press-drag-release places the second point too.
      if (c.placed === 1 && c.tool.anchors >= 2 && Math.hypot(x - c.downX, y - c.downY) > 5) this.place(v, c.tool, x, y);
      return true;
    }
    if (this.drag) {
      this.drag = null;
      return true;
    }
    return false;
  }

  /** Double click on a drawing opens its settings. */
  dblClick(x: number, y: number): boolean {
    if (this.creating?.tool.anchors === 0) return this.finishOpen();
    const v = this.host.view();
    const sym = this.host.symbol();
    if (!v || !sym || drawingState.tool) return false;
    const h = this.hitTest(v, x, y);
    if (!h) return false;
    const d = drawingStore.find(sym, h.id);
    if (d) drawingUi.edit?.(this, d);
    return !!d;
  }

  cursorAt(_x: number, y: number): string | null {
    if (drawingState.tool) return "crosshair";
    if (this.drag) return this.drag.handle !== null ? "move" : "grabbing";
    const v = this.host.view();
    if (!v || y < v.top || y > v.bottom) return null;
    if (drawingState.cursor === "eraser") return this.hover ? "pointer" : "default";
    if (this.hover) return this.hover.handle !== null ? "move" : "pointer";
    return null;
  }

  private place(v: View, tool: ToolDef, x: number, y: number): void {
    if (tool.freehand) {
      const a = this.anchorFree(v, x, y);
      const d: Drawing = { id: newDrawingId(), tool: tool.id, points: [a], props: defaultProps(tool) };
      tool.initProps?.(d.props);
      this.creating = { d, tool, placed: 1, downX: x, downY: y, drawing: true };
      return;
    }
    const a = this.anchorAt(v, x, y);
    if (tool.anchors === 0) {
      // Open-ended: each click adds a point; the last point follows the mouse.
      if (!this.creating) {
        const d: Drawing = { id: newDrawingId(), tool: tool.id, points: [a, { ...a }], props: defaultProps(tool) };
        tool.initProps?.(d.props);
        this.creating = { d, tool, placed: 1, downX: x, downY: y };
      } else {
        const c = this.creating;
        const first = c.d.points[0];
        if (tool.closeOnFirst && c.placed >= 3 && Math.hypot(v.x(first.t) - x, v.y(first.p) - y) <= 8) {
          c.d.props.closed = true;
          c.d.points = c.d.points.slice(0, c.placed);
          this.finish(v);
          return;
        }
        c.d.points[c.placed] = a;
        c.placed++;
        c.d.points[c.placed] = { ...a };
      }
      this.host.requestRender();
      return;
    }
    const n = Math.max(1, tool.anchors);
    if (!this.creating) {
      const d: Drawing = { id: newDrawingId(), tool: tool.id, points: Array.from({ length: n }, () => ({ ...a })), props: defaultProps(tool) };
      tool.initProps?.(d.props);
      this.creating = { d, tool, placed: 1, downX: x, downY: y };
      tool.preview?.(d, 1, v);
      if (n === 1) this.finish(v);
      else this.host.requestRender();
      return;
    }
    const c = this.creating;
    c.d.points[c.placed] = a;
    c.placed++;
    if (c.placed >= n) this.finish(v);
    else {
      for (let k = c.placed; k < n; k++) c.d.points[k] = { ...a };
      tool.preview?.(c.d, c.placed, v);
      this.host.requestRender();
    }
  }

  private finish(v: View): void {
    const c = this.creating!;
    this.creating = null;
    // Final pass: tools can add derived points (curve control points...).
    if (c.tool.anchors > 1) c.tool.preview?.(c.d, c.tool.anchors, v);
    const sym = this.host.symbol()!;
    if (c.tool.action) {
      this.host.addIndicator(c.tool.action.indicator, c.tool.action.inputs(c.d.points, v.tz));
    } else {
      drawingStore.add(sym, c.d);
      this.popIn(c.d.id);
      this.select(c.d.id);
      if (c.tool.editOnCreate) drawingUi.edit?.(this, c.d);
    }
    if (!drawingState.stay) drawingState.set({ tool: null });
    this.host.requestRender();
  }

  // --------------------------------------------------------- hit testing

  private handlesOf(v: View, d: Drawing): Handle[] {
    const tool = findTool(d.tool);
    if (!tool) return [];
    return tool.handles ? tool.handles(v, d) : d.points.map((a, id) => ({ x: v.x(a.t), y: v.y(a.p), id }));
  }

  private hitTest(v: View, x: number, y: number): { id: string; handle: number | null } | null {
    const list = this.drawings;
    const sel = this.selectedDrawing;
    if (sel && !sel.hidden) {
      // Negative ids are markers only (brush ends): grabbing them moves the whole drawing.
      for (const h of this.handlesOf(v, sel)) if (Math.hypot(h.x - x, h.y - y) <= HANDLE_R + 3) return { id: sel.id, handle: h.id < 0 ? null : h.id };
    }
    for (let k = list.length - 1; k >= 0; k--) {
      const d = list[k];
      if (d.hidden) continue;
      const tool = findTool(d.tool);
      if (!tool) continue;
      let dist = Infinity;
      try {
        dist = tool.hit(v, d, x, y);
      } catch {
        /* a broken drawing must not block the others */
      }
      if (dist <= HIT_PX) return { id: d.id, handle: null };
    }
    return null;
  }

  // ------------------------------------------------------------- rendering

  private popIn(id: string): void {
    if (!motionOn.ui()) return;
    this.born.set(id, performance.now());
    this.host.requestRender();
  }

  private fadeOut(d: Drawing): void {
    if (!motionOn.ui() || d.hidden) return;
    this.dying.push({ d: JSON.parse(JSON.stringify(d)) as Drawing, t0: performance.now() });
    this.host.requestRender();
  }

  render(v: View): void {
    const ctx = v.ctx;
    const now = performance.now();
    let more = false;
    if (!drawingState.hideAll) {
      for (const d of this.drawings) {
        if (d.hidden) continue;
        const tool = findTool(d.tool);
        if (!tool) continue;
        const selected = d.id === this.selected;
        const hovered = d.id === this.hover?.id;
        ctx.save();
        // Just placed: fades up from faint with a glow that dies away.
        const b = this.born.get(d.id);
        if (b !== undefined) {
          const k = (now - b) / BORN_MS;
          if (k >= 1) this.born.delete(d.id);
          else {
            ctx.globalAlpha = 0.35 + 0.65 * ease(k);
            ctx.shadowColor = typeof d.props.color === "string" ? (d.props.color as string) : "#2962FF";
            ctx.shadowBlur = 14 * (1 - k);
            more = true;
          }
        }
        try {
          tool.draw(v, d, { selected, hovered, creating: false });
        } catch (e) {
          console.error(`Drawing ${d.tool} failed`, e);
        }
        ctx.restore();
        if (selected || hovered) this.drawHandles(v, d, selected);
      }
      // Just deleted: fades out where it was.
      this.dying = this.dying.filter((x) => now - x.t0 < FADE_MS);
      for (const x of this.dying) {
        const tool = findTool(x.d.tool);
        if (!tool) continue;
        ctx.save();
        ctx.globalAlpha = 1 - ease((now - x.t0) / FADE_MS);
        try {
          tool.draw(v, x.d, { selected: false, hovered: false, creating: false });
        } catch {
          /* geometry the chart can't show any more */
        }
        ctx.restore();
        more = true;
      }
      if (this.hover?.handle !== null && this.hover && now - this.hoverAt < GROW_MS && motionOn.ui()) more = true;
    }
    if (more) this.host.requestRender();
    if (this.creating) {
      const { d, tool } = this.creating;
      ctx.save();
      try {
        tool.draw(v, d, { selected: true, hovered: false, creating: true });
      } catch {
        /* incomplete geometry while placing */
      }
      ctx.restore();
      if (!tool.freehand) this.drawHandles(v, d, true, this.creating.placed);
    }
  }

  private drawHandles(v: View, d: Drawing, selected: boolean, only?: number): void {
    const ctx = v.ctx;
    const locked = d.locked || drawingState.lockAll;
    let hs = this.handlesOf(v, d);
    if (only !== undefined) hs = hs.filter((h) => h.id < only);
    ctx.save();
    const hov = this.hover?.id === d.id ? this.hover.handle : null;
    const grow = motionOn.ui() ? ease(Math.min(1, (performance.now() - this.hoverAt) / GROW_MS)) : 1;
    for (const h of hs) {
      // The handle under the mouse grows a little: it's the one a drag will move.
      const r = hov !== null && h.id === hov ? HANDLE_R + 2 * grow : HANDLE_R;
      ctx.beginPath();
      ctx.arc(h.x, h.y, r, 0, Math.PI * 2);
      ctx.fillStyle = selected ? "#131722" : "rgba(19, 23, 34, 0.6)";
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = locked ? "#787B86" : "#2962FF";
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Price-axis tags: horizontal lines, positions, and the selected drawing's anchors. */
  axisTags(): { price: number; color: string }[] {
    if (drawingState.hideAll) return [];
    const out: { price: number; color: string }[] = [];
    for (const d of this.drawings) {
      if (d.hidden) continue;
      const tool = findTool(d.tool);
      const color = typeof d.props.color === "string" ? (d.props.color as string) : "#2962FF";
      for (const p of tool?.axisPrices?.(d) ?? []) out.push({ price: p, color });
      if (d.id === this.selected && !tool?.axisPrices) for (const a of d.points) out.push({ price: a.p, color: "#2962FF" });
    }
    if (this.creating) for (const a of this.creating.d.points.slice(0, this.creating.placed + 1)) out.push({ price: a.p, color: "#2962FF" });
    return out;
  }
}
