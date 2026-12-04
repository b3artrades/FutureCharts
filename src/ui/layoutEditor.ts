/**
 * Layout editing (Templates menu → Edit layout, Ctrl+Shift+E), like rearranging a phone's
 * home screen: every chart becomes a card over its place in the layout.
 *
 * - Drag a card onto another to swap the two charts; hold Ctrl (or Alt) to copy it there instead.
 * - Drag an indicator chip to another card to move it, with Ctrl to copy; within a card to reorder.
 * - Chip and card menus: copy / move to a chart or all of them, hide, remove, clear.
 * - Arrangement, equal sizes, undo (Ctrl+Z); Done (Enter) keeps it, Cancel (Esc) puts it back.
 *
 * Dividers between charts still resize them while editing. The whole edit is one step in the
 * app's undo history.
 *
 * With animations on, cards pop in when editing starts and fade on the way out, swapped charts
 * slide to their new places, a moved or copied indicator flies to where it lands, and a removed
 * one shrinks away.
 */
import type { Workspace, WorkspaceState } from "../workspace/workspace";
import { LAYOUT_GROUPS, layoutIcon, layoutName } from "../workspace/layouts";
import { history, type Target } from "../history";
import { toast } from "./toast";
import { motionOn } from "./motion";

export interface LayoutEditorHost {
  readonly workspace: Workspace;
  /** Something changed: save, refresh the toolbar. */
  changed(): void;
}

type Drag =
  | { kind: "chart"; from: number; x0: number; y0: number; live: boolean }
  | {
      kind: "ind";
      from: number;
      uid: string;
      title: string;
      x0: number;
      y0: number;
      live: boolean;
    };

const THRESHOLD = 5;

/** How an edit is animated once the cards are redrawn. */
interface Anim {
  /** Charts that traded places (each card and chart slides from the other's place). */
  swap?: [number, number];
  /** Where an indicator came from: it flies from here to where it landed. */
  flyFrom?: DOMRect;
  /** Charts that were replaced (copied onto): their cards pop. */
  pop?: number[];
  /** The indicator that flies when none is new (reordered within its chart). */
  uid?: string;
}

/** Before an edit: where each card was and which indicators each had. */
interface Before {
  cards: Map<number, DOMRect>;
  slots: DOMRect[];
  chips: Map<number, Set<string>>;
}

const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";

/** Runs a Web Animation when interface motion is on (null otherwise). */
function animate(el: Element, frames: Keyframe[], opts: KeyframeAnimationOptions): Animation | null {
  if (!motionOn.ui() || typeof el.animate !== "function") return null;
  return el.animate(frames, opts);
}

/**
 * Where an element sits, leaving out any animation moving it (a chart or card mid-slide):
 * cards placed from a sliding chart would otherwise be left where the slide happened to be.
 */
function trueRect(el: HTMLElement): DOMRect {
  const p = el.offsetParent;
  const o = p ? p.getBoundingClientRect() : { left: 0, top: 0 };
  return new DOMRect(o.left + el.offsetLeft + (p?.clientLeft ?? 0), o.top + el.offsetTop + (p?.clientTop ?? 0), el.offsetWidth, el.offsetHeight);
}

/** Moves `el` (now at `to`) as if it started at `from`: the FLIP technique. */
function slideFrom(el: Element, from: DOMRect, to: DOMRect, ms = 260): void {
  if (to.width < 1 || to.height < 1) return;
  const dx = from.left - to.left;
  const dy = from.top - to.top;
  const sx = from.width / to.width;
  const sy = from.height / to.height;
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) return;
  animate(
    el,
    [
      {
        transformOrigin: "0 0",
        transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`,
      },
      { transformOrigin: "0 0", transform: "none" },
    ],
    { duration: ms, easing: EASE },
  );
}

export class LayoutEditor {
  private layer: HTMLDivElement | null = null;
  private bar: HTMLDivElement | null = null;
  private ghost: HTMLDivElement | null = null;
  private menu: HTMLDivElement | null = null;
  private start = "";
  private undoStack: string[] = [];
  private drag: Drag | null = null;
  private observer: ResizeObserver | null = null;
  private watched: HTMLElement[] = [];
  private frame = 0;
  /** The next render is the first: cards pop in. */
  private entering = false;
  /** What the cards show; when only sizes change, they're moved rather than redrawn. */
  private shown = "";

  constructor(private readonly host: LayoutEditorHost) {}

  get editing(): boolean {
    return !!this.layer;
  }

  toggle(): void {
    if (this.layer) this.done();
    else this.enter();
  }

  enter(): void {
    if (this.layer) return;
    const ws = this.host.workspace;
    if (ws.maximized) ws.toggleMaximize();
    this.start = JSON.stringify(ws.serialize());
    this.undoStack = [];
    ws.setQuietHistory(true);
    const layer = document.createElement("div");
    layer.className = "edit-layer";
    document.body.append(layer);
    this.layer = layer;
    document.body.classList.add("layout-editing");
    this.observer = new ResizeObserver(() => this.later());
    this.observer.observe(ws.rootElement);
    window.addEventListener("keydown", this.keys, true);
    window.addEventListener("keyup", this.keyUp, true);
    window.addEventListener("pointermove", this.move);
    window.addEventListener("pointerup", this.up);
    window.addEventListener("resize", this.later);
    this.entering = true;
    this.render();
  }

  /** Keeps the changes. */
  done(): void {
    if (!this.layer) return;
    const ws = this.host.workspace;
    const now = JSON.stringify(ws.serialize());
    this.leave();
    if (now !== this.start) {
      // One undo step for the whole edit (charts were swapped or rebuilt: their own steps go).
      history.drop((k) => k.startsWith("ind:") || k.startsWith("type:"));
      history.record(this.target(), "Edit layout", { state: this.start });
      toast("Layout saved");
    }
    this.host.changed();
  }

  /** Puts everything back the way it was before editing. */
  cancel(): void {
    if (!this.layer) return;
    const ws = this.host.workspace;
    const changed = JSON.stringify(ws.serialize()) !== this.start;
    this.leave();
    if (changed) {
      ws.replaceState(JSON.parse(this.start) as WorkspaceState);
      history.drop((k) => k.startsWith("ind:") || k.startsWith("type:"));
    }
    this.host.changed();
  }

  /** Redraws the cards (the toolbar changed a chart while editing). */
  refresh(): void {
    if (this.layer && !this.drag?.live) this.later();
  }

  // ---------------------------------------------------------------- internals

  private leave(): void {
    this.host.workspace.setQuietHistory(false);
    this.closeMenu();
    this.ghost?.remove();
    this.ghost = null;
    this.drag = null;
    // The cards fade out over the charts rather than vanishing.
    const old = this.layer;
    if (old) {
      old.style.pointerEvents = "none";
      for (const c of old.querySelectorAll<HTMLElement>(".edit-card, .edit-bar")) c.style.pointerEvents = "none";
      const a = animate(old, [{ opacity: 1 }, { opacity: 0 }], {
        duration: 160,
        easing: "ease-out",
        fill: "forwards",
      });
      if (a) a.onfinish = () => old.remove();
      else old.remove();
    }
    this.layer = null;
    this.bar = null;
    this.shown = "";
    this.observer?.disconnect();
    this.observer = null;
    this.watched = [];
    cancelAnimationFrame(this.frame);
    document.body.classList.remove("layout-editing");
    window.removeEventListener("keydown", this.keys, true);
    window.removeEventListener("keyup", this.keyUp, true);
    window.removeEventListener("pointermove", this.move);
    window.removeEventListener("pointerup", this.up);
    window.removeEventListener("resize", this.later);
  }

  /** The workspace as an undo target (the whole edit as one step). */
  private target(): Target {
    const ws = this.host.workspace;
    return {
      key: "layout:edit",
      capture: () => JSON.stringify(ws.serialize()),
      restore: (state) => {
        ws.replaceState(JSON.parse(state) as WorkspaceState);
        history.drop((k) => k.startsWith("ind:") || k.startsWith("type:"));
        this.host.changed();
      },
    };
  }

  /** Runs one edit, saving the state before it for Undo. */
  private op(fn: () => void, anim: Anim = {}): void {
    const before = JSON.stringify(this.host.workspace.serialize());
    const was = this.snapshot();
    fn();
    if (JSON.stringify(this.host.workspace.serialize()) !== before) this.undoStack.push(before);
    this.host.changed();
    this.render();
    this.play(was, anim);
  }

  private snapshot(): Before {
    const cards = new Map<number, DOMRect>();
    const chips = new Map<number, Set<string>>();
    for (const c of this.layer?.querySelectorAll<HTMLElement>(".edit-card") ?? []) {
      const i = Number(c.dataset.slot);
      cards.set(i, c.getBoundingClientRect());
      chips.set(i, new Set([...c.querySelectorAll<HTMLElement>(".edit-chip")].map((x) => x.dataset.uid ?? "")));
    }
    return {
      cards,
      chips,
      slots: this.host.workspace.slotElements.map(trueRect),
    };
  }

  /** Animates the cards just drawn from how they were before the edit. */
  private play(was: Before, anim: Anim): void {
    const layer = this.layer;
    if (!layer || !motionOn.ui()) return;
    const ws = this.host.workspace;
    const from = (i: number) => (anim.swap ? (i === anim.swap[0] ? anim.swap[1] : i === anim.swap[1] ? anim.swap[0] : i) : i);
    for (const card of layer.querySelectorAll<HTMLElement>(".edit-card")) {
      const i = Number(card.dataset.slot);
      const now = trueRect(card);
      if (anim.pop?.includes(i)) {
        animate(
          card,
          [
            { scale: "0.94", opacity: 0.4 },
            { scale: "1", opacity: 1 },
          ],
          { duration: 240, easing: EASE },
        );
        continue;
      }
      const old = was.cards.get(from(i));
      // A chart the new arrangement added: it pops in.
      if (!old)
        animate(
          card,
          [
            { scale: "0.92", opacity: 0 },
            { scale: "1", opacity: 1 },
          ],
          { duration: 220, easing: EASE },
        );
      else slideFrom(card, old, now);
    }
    // The charts themselves slide too when two trade places.
    if (anim.swap) {
      for (const i of anim.swap) {
        const el = ws.slotElements[i];
        const old = was.slots[from(i)];
        if (el && old) slideFrom(el, old, trueRect(el));
      }
    }
    // Indicators that are new on a card: fly in from where they came from, or pulse.
    const landed: HTMLElement[] = [];
    for (const card of layer.querySelectorAll<HTMLElement>(".edit-card")) {
      const had = was.chips.get(from(Number(card.dataset.slot)));
      if (!had || anim.swap) continue;
      for (const c of card.querySelectorAll<HTMLElement>(".edit-chip")) if (!had.has(c.dataset.uid ?? "")) landed.push(c);
    }
    if (!landed.length && anim.flyFrom && anim.uid) {
      const c = layer.querySelector<HTMLElement>(`.edit-chip[data-uid="${anim.uid}"]`);
      if (c) landed.push(c);
    }
    for (const c of landed) {
      if (anim.flyFrom) this.fly(c, anim.flyFrom);
      else this.pulse(c);
    }
  }

  /** A copy of the chip travels from `from` to where the chip now is, then the chip pulses. */
  private fly(chip: HTMLElement, from: DOMRect): void {
    const to = chip.getBoundingClientRect();
    const clone = chip.cloneNode(true) as HTMLElement;
    clone.classList.add("edit-fly");
    clone.style.left = `${to.left}px`;
    clone.style.top = `${to.top}px`;
    clone.style.width = `${to.width}px`;
    document.body.append(clone);
    chip.style.opacity = "0";
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    const dist = Math.hypot(dx, dy);
    const a = animate(clone, [{ transform: `translate(${dx}px, ${dy}px) scale(1.06)` }, { transform: "translate(0, 0) scale(1)" }], {
      duration: Math.min(380, 180 + dist * 0.25),
      easing: EASE,
    });
    const land = () => {
      clone.remove();
      chip.style.opacity = "";
      this.pulse(chip);
    };
    if (!a) return land();
    let landed = false;
    const once = () => {
      if (landed) return;
      landed = true;
      land();
    };
    a.onfinish = once;
    a.oncancel = once;
    setTimeout(once, 450);
  }

  private pulse(el: HTMLElement): void {
    animate(
      el,
      [
        { scale: "1", boxShadow: "0 0 0 0 var(--accent)" },
        {
          scale: "1.08",
          boxShadow: "0 0 0 3px color-mix(in srgb, var(--accent) 45%, transparent)",
          offset: 0.35,
        },
        { scale: "1", boxShadow: "0 0 0 0 transparent" },
      ],
      {
        duration: 360,
        easing: "ease-out",
      },
    );
  }

  /** The chip's place on screen (where a menu copy or move flies from). */
  private chipRect(i: number, uid: string): DOMRect | undefined {
    return this.layer?.querySelector(`.edit-card[data-slot="${i}"] .edit-chip[data-uid="${uid}"]`)?.getBoundingClientRect();
  }

  /** Removes an indicator, after its chip shrinks away. */
  private removeChip(i: number, uid: string): void {
    const c = this.layer?.querySelector<HTMLElement>(`.edit-card[data-slot="${i}"] .edit-chip[data-uid="${uid}"]`);
    let gone = false;
    const go = () => {
      if (gone) return;
      gone = true;
      this.op(() => this.host.workspace.removeIndicatorAt(i, uid));
    };
    if (!c || c.classList.contains("removing")) return go();
    c.classList.add("removing");
    const a = animate(
      c,
      [
        { scale: "1", opacity: 1 },
        { scale: "0.5", opacity: 0 },
      ],
      { duration: 140, easing: "ease-in", fill: "forwards" },
    );
    if (!a) return go();
    // Whichever comes first: the animation ends, or it's dropped because the cards were redrawn.
    a.onfinish = go;
    a.oncancel = go;
    setTimeout(go, 220);
  }

  private undo(): void {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.host.workspace.replaceState(JSON.parse(prev) as WorkspaceState);
    this.host.changed();
    this.render();
  }

  private readonly later = () => {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.render());
  };

  /** Everything the cards and bar show, apart from where they are. */
  private content(): string {
    const ws = this.host.workspace;
    return JSON.stringify([ws.layout, ws.charts.indexOf(ws.activeChart), this.undoStack.length, ws.slotElements.map((_, i) => ws.slotInfo(i))]);
  }

  /** Same content, new sizes (a divider dragged, the window resized): the cards just move. */
  private place(): boolean {
    const layer = this.layer!;
    const ws = this.host.workspace;
    const cards = layer.querySelectorAll<HTMLElement>(".edit-card");
    const els = ws.slotElements;
    if (cards.length !== els.length) return false;
    for (const card of cards) {
      const el = els[Number(card.dataset.slot)];
      const r = el && trueRect(el);
      if (!r || r.width < 2 || r.height < 2) return false;
      card.style.left = `${r.left + 4}px`;
      card.style.top = `${r.top + 4}px`;
      card.style.width = `${r.width - 8}px`;
      card.style.height = `${r.height - 8}px`;
    }
    const root = ws.rootElement.getBoundingClientRect();
    if (this.bar) {
      this.bar.style.left = `${root.left + root.width / 2}px`;
      this.bar.style.top = `${root.bottom - 56}px`;
    }
    return true;
  }

  private readonly keys = (e: KeyboardEvent) => {
    if (!this.layer) return;
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (this.menu) this.closeMenu();
      else if (this.drag?.live) this.endDrag();
      else this.cancel();
      return;
    }
    if (typing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.done();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "e") {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.done();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.undo();
      return;
    }
    // Copy cue while dragging (Alt would otherwise focus the window menu).
    if (this.ghost && (e.key === "Control" || e.key === "Alt" || e.key === "Meta")) {
      e.preventDefault();
      this.ghost.classList.add("copy");
    }
    // Other shortcuts wait until editing is done (they'd change charts under the cards).
    e.stopImmediatePropagation();
  };

  private readonly keyUp = (e: KeyboardEvent) => {
    if (this.ghost && !(e.ctrlKey || e.altKey || e.metaKey)) this.ghost.classList.remove("copy");
  };

  // ------------------------------------------------------------------ render

  private render(): void {
    const layer = this.layer;
    if (!layer) return;
    const ws = this.host.workspace;
    // Cards follow their charts (a divider dragged while editing resizes the charts, not the root).
    // Re-watched only when the charts change: watching fires once, which would redraw again.
    const els = ws.slotElements;
    if (this.observer && (els.length !== this.watched.length || els.some((e, k) => e !== this.watched[k]))) {
      this.observer.disconnect();
      this.observer.observe(ws.rootElement);
      for (const el of els) this.observer.observe(el);
      this.watched = els;
    }
    // Redrawing would restart the cards' animations (a resize fires right after most edits).
    const shown = this.content();
    if (shown === this.shown && this.place()) return;
    this.shown = shown;
    layer.innerHTML = "";
    const root = ws.rootElement.getBoundingClientRect();
    this.bar = this.makeBar(root);
    layer.append(this.bar);
    ws.slotElements.forEach((el, i) => {
      const info = ws.slotInfo(i);
      if (!info) return;
      const r = trueRect(el);
      if (r.width < 2 || r.height < 2) return;
      const card = document.createElement("div");
      card.className = `edit-card${ws.charts[i] === ws.activeChart ? " active" : ""}`;
      card.dataset.slot = String(i);
      card.style.left = `${r.left + 4}px`;
      card.style.top = `${r.top + 4}px`;
      card.style.width = `${r.width - 8}px`;
      card.style.height = `${r.height - 8}px`;
      card.style.setProperty("--wiggle-delay", `${-(i * 0.13) % 0.5}s`);
      const inner = document.createElement("div");
      inner.className = "edit-inner";
      // Head: grip, title, chart type, link color, menu.
      const head = document.createElement("div");
      head.className = "edit-head";
      head.title = "Drag onto another chart to swap them (hold Ctrl to copy this chart there)";
      const grip = document.createElement("span");
      grip.className = "edit-grip";
      grip.textContent = "⠿";
      const title = document.createElement("span");
      title.className = "edit-title";
      title.textContent = info.title;
      const type = document.createElement("span");
      type.className = "edit-type";
      type.textContent = info.type;
      head.append(grip, title, type);
      if (info.link) {
        const dot = document.createElement("span");
        dot.className = "link-dot";
        dot.style.setProperty("--link", info.link);
        dot.title = "Link color";
        head.append(dot);
      }
      const more = document.createElement("button");
      more.className = "edit-more";
      more.textContent = "⋯";
      more.title = "Chart actions";
      more.addEventListener("click", (e) => {
        e.stopPropagation();
        this.cardMenu(i, more);
      });
      head.append(more);
      // Indicator chips.
      const chips = document.createElement("div");
      chips.className = "edit-chips";
      chips.dataset.slot = String(i);
      for (const ind of info.indicators) chips.append(this.chip(i, ind));
      if (!info.indicators.length) {
        const empty = document.createElement("div");
        empty.className = "edit-empty";
        empty.textContent = "No indicators: drop one here";
        chips.append(empty);
      }
      inner.append(head, chips);
      card.append(inner);
      card.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 || (e.target as HTMLElement).closest(".edit-chip, button")) return;
        e.preventDefault();
        this.drag = {
          kind: "chart",
          from: i,
          x0: e.clientX,
          y0: e.clientY,
          live: false,
        };
      });
      layer.append(card);
      if (this.entering)
        animate(
          card,
          [
            { scale: "0.9", opacity: 0 },
            { scale: "1", opacity: 1 },
          ],
          { duration: 260, delay: i * 40, easing: EASE, fill: "backwards" },
        );
    });
    if (this.entering)
      animate(
        this.bar,
        [
          { translate: "0 16px", opacity: 0 },
          { translate: "0 0", opacity: 1 },
        ],
        { duration: 240, delay: 80, easing: EASE, fill: "backwards" },
      );
    this.entering = false;
  }

  private chip(i: number, ind: { uid: string; title: string; visible: boolean; pane: boolean }): HTMLElement {
    const c = document.createElement("div");
    c.className = `edit-chip${ind.visible ? "" : " hidden"}`;
    c.dataset.uid = ind.uid;
    c.title = `${ind.title}${ind.pane ? " (own pane)" : ""}. Drag to another chart to move it (hold Ctrl to copy), or within this one to reorder.`;
    const name = document.createElement("span");
    name.className = "edit-chip-name";
    name.textContent = ind.title;
    const eye = document.createElement("button");
    eye.className = "edit-chip-btn";
    eye.title = ind.visible ? "Hide" : "Show";
    eye.innerHTML = ind.visible
      ? `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>`
      : `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/></svg>`;
    eye.addEventListener("click", (e) => {
      e.stopPropagation();
      this.op(() => this.host.workspace.setIndicatorVisibleAt(i, ind.uid, !ind.visible));
    });
    const menu = document.createElement("button");
    menu.className = "edit-chip-btn";
    menu.textContent = "⋯";
    menu.title = "Copy, move or remove";
    menu.addEventListener("click", (e) => {
      e.stopPropagation();
      this.chipMenu(i, ind.uid, ind.title, menu);
    });
    const del = document.createElement("button");
    del.className = "edit-chip-btn del";
    del.textContent = "✕";
    del.title = "Remove";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      this.removeChip(i, ind.uid);
    });
    c.append(name, eye, menu, del);
    c.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
      e.preventDefault();
      e.stopPropagation();
      this.drag = {
        kind: "ind",
        from: i,
        uid: ind.uid,
        title: ind.title,
        x0: e.clientX,
        y0: e.clientY,
        live: false,
      };
    });
    c.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.chipMenu(i, ind.uid, ind.title, c);
    });
    return c;
  }

  private makeBar(root: DOMRect): HTMLDivElement {
    const ws = this.host.workspace;
    const bar = document.createElement("div");
    bar.className = "edit-bar";
    // Bottom center: each card's title and indicators sit at its top.
    bar.style.left = `${root.left + root.width / 2}px`;
    bar.style.top = `${root.bottom - 56}px`;
    const label = document.createElement("span");
    label.className = "edit-bar-title";
    label.textContent = "Editing layout";
    const hint = document.createElement("span");
    hint.className = "edit-bar-hint";
    hint.textContent = "Drag charts to swap · drag indicators between charts · Ctrl copies";
    const btn = (text: string, title: string, fn: () => void, cls = "btn") => {
      const b = document.createElement("button");
      b.className = cls;
      b.textContent = text;
      b.title = title;
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        fn();
      });
      return b;
    };
    const arrange = btn("", `Arrangement: ${layoutName(ws.layout)}`, () => this.layoutMenu(arrange));
    arrange.innerHTML = `${layoutIcon(ws.layout, 22, 16)}<span>Arrangement</span>`;
    arrange.classList.add("edit-arrange");
    const undo = btn("Undo", "Undo the last change (Ctrl+Z)", () => this.undo());
    undo.disabled = !this.undoStack.length;
    bar.append(
      label,
      hint,
      arrange,
      btn("Equal sizes", "Make every chart the same size", () => this.op(() => ws.equalizeSizes())),
      undo,
      btn("Cancel", "Put everything back (Esc)", () => this.cancel()),
      btn("Done", "Keep the changes (Enter)", () => this.done(), "btn primary"),
    );
    bar.addEventListener("pointerdown", (e) => e.stopPropagation());
    return bar;
  }

  // ------------------------------------------------------------------- menus

  private openMenu(anchor: HTMLElement, build: (m: HTMLDivElement) => void): void {
    this.closeMenu();
    const m = document.createElement("div");
    m.className = "link-menu edit-menu";
    m.addEventListener("pointerdown", (e) => e.stopPropagation());
    build(m);
    document.body.append(m);
    const r = anchor.getBoundingClientRect();
    const h = m.getBoundingClientRect().height;
    m.style.left = `${Math.max(4, Math.min(window.innerWidth - m.offsetWidth - 4, r.left))}px`;
    m.style.top = `${r.bottom + 4 + h > window.innerHeight ? Math.max(4, r.top - h - 4) : r.bottom + 4}px`;
    this.menu = m;
    setTimeout(() => window.addEventListener("pointerdown", this.outside, true), 0);
  }

  private closeMenu(): void {
    this.menu?.remove();
    this.menu = null;
    window.removeEventListener("pointerdown", this.outside, true);
  }

  private readonly outside = (e: PointerEvent) => {
    if (this.menu && !this.menu.contains(e.target as Node)) this.closeMenu();
  };

  private item(m: HTMLDivElement, text: string, fn: () => void, disabled = false): void {
    const b = document.createElement("button");
    b.className = "link-item";
    b.innerHTML = `<span></span>`;
    b.firstElementChild!.textContent = text;
    b.disabled = disabled;
    b.addEventListener("click", () => {
      this.closeMenu();
      fn();
    });
    m.append(b);
  }

  private section(m: HTMLDivElement, text: string): void {
    const h = document.createElement("div");
    h.className = "edit-menu-head";
    h.textContent = text;
    m.append(h);
  }

  /** The other charts, as menu targets. */
  private others(i: number): { j: number; title: string }[] {
    const ws = this.host.workspace;
    return ws.charts.map((_, j) => ({ j, title: `${j + 1}. ${ws.slotInfo(j)?.title ?? ""}` })).filter((x) => x.j !== i);
  }

  private chipMenu(i: number, uid: string, title: string, anchor: HTMLElement): void {
    const ws = this.host.workspace;
    const others = this.others(i);
    this.openMenu(anchor, (m) => {
      this.section(m, title);
      const fly = () => ({ flyFrom: this.chipRect(i, uid) });
      this.item(m, "Duplicate on this chart", () => this.op(() => ws.transferIndicator(i, uid, i, false), fly()));
      if (others.length) {
        this.section(m, "Copy to");
        if (others.length > 1) this.item(m, "All other charts", () => this.op(() => others.forEach((o) => ws.transferIndicator(i, uid, o.j, false, undefined, true)), fly()));
        for (const o of others) this.item(m, o.title, () => this.op(() => ws.transferIndicator(i, uid, o.j, false), fly()));
        this.section(m, "Move to");
        for (const o of others) this.item(m, o.title, () => this.op(() => ws.transferIndicator(i, uid, o.j, true), fly()));
      }
      this.section(m, "");
      this.item(m, "Remove", () => this.removeChip(i, uid));
    });
  }

  private cardMenu(i: number, anchor: HTMLElement): void {
    const ws = this.host.workspace;
    const others = this.others(i);
    const inds = ws.slotInfo(i)?.indicators ?? [];
    this.openMenu(anchor, (m) => {
      this.section(m, ws.slotInfo(i)?.title ?? "Chart");
      this.item(m, "Make active", () => {
        ws.setActive(i);
        this.host.changed();
        this.render();
      });
      if (others.length) {
        this.section(m, "Copy this chart to");
        if (others.length > 1)
          this.item(m, "All other charts", () =>
            this.op(() => others.forEach((o) => ws.copyChart(i, o.j)), {
              pop: others.map((o) => o.j),
            }),
          );
        for (const o of others) this.item(m, o.title, () => this.op(() => ws.copyChart(i, o.j), { pop: [o.j] }));
        this.section(m, "Add its indicators to");
        if (others.length > 1) this.item(m, "All other charts", () => this.op(() => others.forEach((o) => inds.forEach((x) => ws.transferIndicator(i, x.uid, o.j, false, undefined, true)))), !inds.length);
        for (const o of others) this.item(m, o.title, () => this.op(() => inds.forEach((x) => ws.transferIndicator(i, x.uid, o.j, false, undefined, true))), !inds.length);
      }
      this.section(m, "");
      this.item(m, "Clear indicators", () => this.op(() => inds.forEach((x) => ws.removeIndicatorAt(i, x.uid))), !inds.length);
    });
  }

  private layoutMenu(anchor: HTMLElement): void {
    const ws = this.host.workspace;
    this.openMenu(anchor, (m) => {
      m.classList.add("edit-layouts");
      for (const g of LAYOUT_GROUPS) {
        const row = document.createElement("div");
        row.className = "edit-layout-row";
        const n = document.createElement("span");
        n.className = "edit-layout-count";
        n.textContent = String(g.count);
        row.append(n);
        for (const l of g.layouts) {
          const b = document.createElement("button");
          b.className = `edit-layout${l.id === ws.layout ? " active" : ""}`;
          b.title = layoutName(l.id);
          b.innerHTML = layoutIcon(l.id, 26, 20);
          b.addEventListener("click", () => {
            this.closeMenu();
            this.op(() => ws.setLayout(l.id));
          });
          row.append(b);
        }
        m.append(row);
      }
    });
  }

  // -------------------------------------------------------------------- drag

  private readonly move = (e: PointerEvent) => {
    const d = this.drag;
    if (!d) return;
    if (!d.live) {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < THRESHOLD) return;
      d.live = true;
      this.closeMenu();
      const g = document.createElement("div");
      g.className = `edit-ghost is-${d.kind}`;
      const what = document.createElement("span");
      what.className = "edit-ghost-what";
      what.textContent = d.kind === "chart" ? (this.host.workspace.slotInfo(d.from)?.title ?? "") : d.title;
      const mode = document.createElement("span");
      mode.className = "edit-ghost-mode";
      g.append(mode, what);
      document.body.append(g);
      document.body.classList.add("edit-dragging");
      this.ghost = g;
      this.layer?.querySelector(`.edit-card[data-slot="${d.from}"]`)?.classList.add("source");
      if (d.kind === "ind") this.layer?.querySelector(`.edit-chip[data-uid="${d.uid}"]`)?.classList.add("source");
    }
    const copy = e.ctrlKey || e.altKey || e.metaKey;
    const g = this.ghost!;
    g.classList.toggle("copy", copy);
    g.style.left = `${e.clientX + 12}px`;
    g.style.top = `${e.clientY + 10}px`;
    const t = this.dropTarget(e.clientX, e.clientY);
    for (const el of this.layer?.querySelectorAll(".drop, .drop-before, .drop-end") ?? []) el.classList.remove("drop", "drop-before", "drop-end");
    const mode = g.querySelector(".edit-ghost-mode") as HTMLElement;
    if (t.card === null || (d.kind === "chart" && t.card === d.from)) {
      mode.textContent = d.kind === "chart" ? "Drop on a chart" : "";
      return;
    }
    const card = this.layer?.querySelector(`.edit-card[data-slot="${t.card}"]`);
    card?.classList.add("drop");
    if (d.kind === "chart") {
      mode.textContent = copy ? "Copy onto" : "Swap with";
      return;
    }
    mode.textContent = t.card === d.from ? (copy ? "Duplicate" : "Reorder") : copy ? "Copy" : "Move";
    if (t.before) this.layer?.querySelector(`.edit-card[data-slot="${t.card}"] .edit-chip[data-uid="${t.before}"]`)?.classList.add("drop-before");
    else card?.querySelector(".edit-chips")?.classList.add("drop-end");
  };

  private readonly up = (e: PointerEvent) => {
    const d = this.drag;
    if (!d) return;
    const ws = this.host.workspace;
    if (!d.live) {
      // A click: that chart becomes the active one.
      this.drag = null;
      if (d.kind === "chart" && d.from !== ws.charts.indexOf(ws.activeChart)) {
        ws.setActive(d.from);
        this.host.changed();
        this.render();
      }
      return;
    }
    const copy = e.ctrlKey || e.altKey || e.metaKey;
    const t = this.dropTarget(e.clientX, e.clientY);
    const dropped = this.ghost?.getBoundingClientRect();
    this.endDrag();
    if (t.card === null) return;
    const j = t.card;
    if (d.kind === "chart") {
      if (j === d.from) return;
      if (copy) this.op(() => ws.copyChart(d.from, j), { pop: [j] });
      else this.op(() => ws.swapCharts(d.from, j), { swap: [d.from, j] });
      return;
    }
    if (j === d.from && !copy && t.before === d.uid) return;
    this.op(() => ws.transferIndicator(d.from, d.uid, j, !copy, t.before), {
      flyFrom: dropped,
      uid: d.uid,
    });
  };

  private endDrag(): void {
    this.drag = null;
    document.body.classList.remove("edit-dragging");
    this.ghost?.remove();
    this.ghost = null;
    for (const el of this.layer?.querySelectorAll(".drop, .drop-before, .drop-end, .source") ?? []) el.classList.remove("drop", "drop-before", "drop-end", "source");
  }

  /** The card under the pointer, and the chip a dropped indicator goes before (null: the end). */
  private dropTarget(x: number, y: number): { card: number | null; before: string | null } {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    const card = el?.closest(".edit-card") as HTMLElement | null;
    if (!card) return { card: null, before: null };
    const i = Number(card.dataset.slot);
    // Chips wrap in rows: the first chip below the pointer's row, or right of it on its row.
    let before: string | null = null;
    for (const c of card.querySelectorAll<HTMLElement>(".edit-chip")) {
      const r = c.getBoundingClientRect();
      if (y < r.top || (y <= r.bottom && x < r.left + r.width / 2)) {
        before = c.dataset.uid ?? null;
        break;
      }
    }
    return { card: i, before };
  }
}
