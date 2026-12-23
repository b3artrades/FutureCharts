/**
 * Named layouts as tabs (above the charts). Each tab is a whole workspace:
 * layout, charts, indicators, sync settings. Click to switch, double-click to
 * rename, drag to reorder, right-click (or ▾) for Rename / Duplicate / Move to
 * another window / Close. Every chart window has its own tabs: drag one out of the window
 * for a new window, or onto another window's tabs to move it there.
 */
import type { WorkspaceState } from "../workspace/workspace";
import { motionOn } from "./motion";

export interface TabState {
  id: string;
  name: string;
  workspace: WorkspaceState;
  /** v1 only (before windows had their own tabs): shown in a pop-out window. */
  popped?: boolean;
  /** v1 only: the pop-out window's position and size (CSS px). */
  bounds?: { x: number; y: number; w: number; h: number };
}

/** Another window a tab can move to. */
export interface TabTarget {
  id: string;
  title: string;
}

export interface TabHandlers {
  onSwitch(id: string): void;
  onNew(): void;
  onRename(id: string, name: string): void;
  onDuplicate(id: string): void;
  onClose(id: string): void;
  /** Moves a tab to another window (`to` = its id), or to a new window (null). */
  onMoveToWindow(id: string, to: string | null): void;
  onMove(id: string, toIndex: number): void;
  /** The other open windows. */
  windows(): TabTarget[];
  /** What a dragged tab carries (another window's tab bar gets it on a drop). */
  dragData?(id: string): string;
  /** A tab was dropped outside the window (screen coordinates). */
  onDragOut?(id: string, screenX: number, screenY: number): void;
  /** Another window's tab was dropped here, before tab `index`. False: not taken. */
  onDropIn?(data: string, index: number): boolean;
}

/** A dragged tab's data type (so other windows' tab bars know it). */
const TAB_MIME = "application/x-futurecharts-tab";
const foreignDrag = (e: DragEvent) => !!e.dataTransfer?.types.includes(TAB_MIME);

export const newTabId = () => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export class LayoutTabs {
  readonly root: HTMLDivElement;
  private tabs: TabState[] = [];
  private active = "";
  private menu: HTMLDivElement | null = null;
  private dragId: string | null = null;
  /** The active tab's underline: it slides from tab to tab. */
  private readonly ink = document.createElement("div");

  constructor(private readonly h: TabHandlers) {
    this.root = document.createElement("div");
    this.root.className = "layout-tabs";
    this.ink.className = "ltab-ink";
    new ResizeObserver(() => this.placeInk(false)).observe(this.root);
    // Another window's tab dropped past the last tab: it goes at the end.
    this.root.addEventListener("dragover", (e) => {
      if (this.dragId || !foreignDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    });
    this.root.addEventListener("drop", (e) => {
      if (this.dragId || !foreignDrag(e) || (e.target as HTMLElement).closest(".ltab")) return;
      e.preventDefault();
      this.h.onDropIn?.(e.dataTransfer!.getData(TAB_MIME), this.tabs.length);
    });
  }

  /** Under the active tab; `slide`: from where it was. */
  private placeInk(slide: boolean): void {
    const tab = this.root.querySelector<HTMLElement>(".ltab.active");
    if (!tab) {
      this.ink.style.display = "none";
      return;
    }
    const was = this.ink.style.display !== "none" && this.ink.isConnected ? { left: this.ink.offsetLeft, width: this.ink.offsetWidth } : null;
    this.ink.style.display = "";
    this.ink.style.left = `${tab.offsetLeft}px`;
    this.ink.style.width = `${tab.offsetWidth}px`;
    if (slide && was && was.width > 0 && (was.left !== tab.offsetLeft || was.width !== tab.offsetWidth) && motionOn.ui() && this.ink.animate) {
      const sx = was.width / tab.offsetWidth;
      this.ink.animate([{ transform: `translateX(${was.left - tab.offsetLeft}px) scaleX(${sx})` }, { transform: "none" }], { duration: 220, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
    }
  }

  update(tabs: TabState[], active: string): void {
    this.tabs = tabs;
    this.active = active;
    this.render();
  }

  /** Starts renaming a tab in place. */
  rename(id: string): void {
    const el = this.root.querySelector<HTMLElement>(`.ltab[data-id="${id}"] .ltab-name`);
    const tab = this.tabs.find((t) => t.id === id);
    if (!el || !tab) return;
    const input = document.createElement("input");
    input.className = "ltab-input";
    input.value = tab.name;
    input.spellcheck = false;
    el.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (save: boolean) => {
      if (done) return;
      done = true;
      const v = input.value.trim().slice(0, 40);
      if (save && v && v !== tab.name) this.h.onRename(id, v);
      else this.render();
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true);
      else if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  }

  private render(): void {
    // Keep the underline's position for the slide.
    const inkLeft = this.ink.isConnected ? this.ink.offsetLeft : NaN;
    const inkWidth = this.ink.isConnected ? this.ink.offsetWidth : NaN;
    this.root.innerHTML = "";
    for (const t of this.tabs) {
      const b = document.createElement("div");
      b.className = `ltab${t.id === this.active ? " active" : ""}`;
      b.dataset.id = t.id;
      b.draggable = true;
      b.title = `${t.name}: double-click to rename, right-click for more`;
      b.innerHTML = `<span class="ltab-name"></span><button class="ltab-more" title="Tab menu">▾</button>`;
      b.querySelector(".ltab-name")!.textContent = t.name;
      b.addEventListener("click", (e) => {
        if ((e.target as HTMLElement).closest(".ltab-more")) {
          e.stopPropagation();
          this.openMenu(t, b);
          return;
        }
        this.h.onSwitch(t.id);
      });
      b.addEventListener("dblclick", (e) => {
        if ((e.target as HTMLElement).closest(".ltab-more")) return;
        this.rename(t.id);
      });
      b.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.openMenu(t, b);
      });
      b.addEventListener("dragstart", (e) => {
        this.dragId = t.id;
        e.dataTransfer?.setData("text/plain", t.id);
        if (this.h.dragData) e.dataTransfer?.setData(TAB_MIME, this.h.dragData(t.id));
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        b.classList.add("dragging");
      });
      b.addEventListener("dragend", (e) => {
        this.dragId = null;
        this.render();
        // Dropped outside the window (not on anything that took it): a window of its own.
        const out = e.clientX < 0 || e.clientY < 0 || e.clientX > window.innerWidth || e.clientY > window.innerHeight;
        const known = e.screenX !== 0 || e.screenY !== 0;
        if (e.dataTransfer?.dropEffect === "none" && out && known) this.h.onDragOut?.(t.id, e.screenX, e.screenY);
      });
      b.addEventListener("dragover", (e) => {
        const foreign = !this.dragId && foreignDrag(e);
        if (!foreign && (!this.dragId || this.dragId === t.id)) return;
        e.preventDefault();
        if (foreign && e.dataTransfer) e.dataTransfer.dropEffect = "move";
        const r = b.getBoundingClientRect();
        b.classList.toggle("drop-before", e.clientX < r.left + r.width / 2);
        b.classList.toggle("drop-after", e.clientX >= r.left + r.width / 2);
      });
      b.addEventListener("dragleave", () => b.classList.remove("drop-before", "drop-after"));
      b.addEventListener("drop", (e) => {
        e.preventDefault();
        const id = this.dragId;
        const r = b.getBoundingClientRect();
        const after = e.clientX >= r.left + r.width / 2;
        if (!id && foreignDrag(e)) {
          b.classList.remove("drop-before", "drop-after");
          this.h.onDropIn?.(e.dataTransfer!.getData(TAB_MIME), this.tabs.indexOf(t) + (after ? 1 : 0));
          return;
        }
        if (!id || id === t.id) return;
        const order = this.tabs.filter((x) => x.id !== id);
        const at = order.findIndex((x) => x.id === t.id) + (after ? 1 : 0);
        this.h.onMove(id, at);
      });
      this.root.append(b);
    }
    const add = document.createElement("button");
    add.className = "ltab-add";
    add.title = "New layout tab";
    add.textContent = "+";
    add.addEventListener("click", () => this.h.onNew());
    this.root.append(add, this.ink);
    // Put the underline back where it was, then slide it to the active tab.
    if (inkLeft === inkLeft) {
      this.ink.style.left = `${inkLeft}px`;
      this.ink.style.width = `${inkWidth}px`;
    }
    this.placeInk(true);
  }

  private openMenu(t: TabState, anchor: HTMLElement): void {
    this.menu?.remove();
    const m = document.createElement("div");
    m.className = "link-menu ltab-menu";
    const item = (label: string, fn: () => void, disabled = false) => {
      const b = document.createElement("button");
      b.className = "link-item";
      b.textContent = label;
      b.title = label;
      b.disabled = disabled;
      b.addEventListener("click", () => {
        m.remove();
        this.menu = null;
        fn();
      });
      m.append(b);
    };
    const sep = () => m.append(Object.assign(document.createElement("div"), { className: "menu-sep" }));
    item("Rename", () => this.rename(t.id));
    item("Duplicate", () => this.h.onDuplicate(t.id));
    sep();
    // A window's only tab can go to another window (this one then closes), not to a new one.
    item("Move to new window", () => this.h.onMoveToWindow(t.id, null), this.tabs.length < 2);
    for (const w of this.h.windows()) item(`Move to “${w.title}”`, () => this.h.onMoveToWindow(t.id, w.id));
    sep();
    item("Close", () => this.h.onClose(t.id), this.tabs.length < 2);
    const r = anchor.getBoundingClientRect();
    m.style.left = `${r.left}px`;
    m.style.top = `${r.bottom + 2}px`;
    document.body.append(m);
    this.menu = m;
    const close = (e: PointerEvent) => {
      if (m.contains(e.target as Node)) return;
      m.remove();
      if (this.menu === m) this.menu = null;
      window.removeEventListener("pointerdown", close, true);
    };
    setTimeout(() => window.addEventListener("pointerdown", close, true), 0);
  }
}
