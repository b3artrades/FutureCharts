/**
 * Named layouts as tabs (above the charts). Each tab is a whole workspace:
 * layout, charts, indicators, sync settings. Click to switch, double-click to
 * rename, drag to reorder, right-click (or ▾) for Rename / Duplicate / Pop out
 * / Close. A popped-out tab lives in its own window; clicking it brings that
 * window to the front.
 */
import type { WorkspaceState } from "../workspace/workspace";
import { motionOn } from "./motion";

export interface TabState {
  id: string;
  name: string;
  workspace: WorkspaceState;
  /** Shown in its own window. */
  popped?: boolean;
  /** Last pop-out window position and size (CSS px). */
  bounds?: { x: number; y: number; w: number; h: number };
}

export interface TabHandlers {
  onSwitch(id: string): void;
  onNew(): void;
  onRename(id: string, name: string): void;
  onDuplicate(id: string): void;
  onClose(id: string): void;
  onPopOut(id: string): void;
  onMove(id: string, toIndex: number): void;
}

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
      b.className = `ltab${t.id === this.active && !t.popped ? " active" : ""}${t.popped ? " popped" : ""}`;
      b.dataset.id = t.id;
      b.draggable = true;
      b.title = t.popped ? `${t.name}: open in its own window (click to bring it to the front)` : `${t.name}: double-click to rename, right-click for more`;
      b.innerHTML = `${t.popped ? `<span class="ltab-pop">⧉</span>` : ""}<span class="ltab-name"></span><button class="ltab-more" title="Tab menu">▾</button>`;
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
        if ((e.target as HTMLElement).closest(".ltab-more") || t.popped) return;
        this.rename(t.id);
      });
      b.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.openMenu(t, b);
      });
      b.addEventListener("dragstart", (e) => {
        this.dragId = t.id;
        e.dataTransfer?.setData("text/plain", t.id);
        b.classList.add("dragging");
      });
      b.addEventListener("dragend", () => {
        this.dragId = null;
        this.render();
      });
      b.addEventListener("dragover", (e) => {
        if (!this.dragId || this.dragId === t.id) return;
        e.preventDefault();
        const r = b.getBoundingClientRect();
        b.classList.toggle("drop-before", e.clientX < r.left + r.width / 2);
        b.classList.toggle("drop-after", e.clientX >= r.left + r.width / 2);
      });
      b.addEventListener("dragleave", () => b.classList.remove("drop-before", "drop-after"));
      b.addEventListener("drop", (e) => {
        e.preventDefault();
        const id = this.dragId;
        if (!id || id === t.id) return;
        const r = b.getBoundingClientRect();
        const after = e.clientX >= r.left + r.width / 2;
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
      b.disabled = disabled;
      b.addEventListener("click", () => {
        m.remove();
        this.menu = null;
        fn();
      });
      m.append(b);
    };
    item("Rename", () => this.rename(t.id), !!t.popped);
    item("Duplicate", () => this.h.onDuplicate(t.id));
    item(t.popped ? "Bring window to front" : "Pop out to a new window", () => this.h.onPopOut(t.id));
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
