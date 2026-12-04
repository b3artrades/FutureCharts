/**
 * Left drawing toolbar (like TradingView's): cursor modes, tool groups with
 * flyout menus that remember the last tool used, the ruler, magnet, stay in
 * drawing mode, lock / hide all, and remove drawings. Also owns the drawing
 * keyboard shortcuts.
 */
import { motionOn } from "./motion";
import type { DrawingLayer } from "../drawings/layer";
import { GROUPS, findTool, toolsIn } from "../drawings/registry";
import { drawingState, type CursorMode } from "../drawings/state";
import { drawingStore } from "../drawings/store";
import { keymap } from "./keymap";

const svg = (path: string, size = 22) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;

const CURSORS: { id: CursorMode; name: string; icon: string }[] = [
  { id: "cross", name: "Cross", icon: "M12 3v18M3 12h18" },
  { id: "dot", name: "Dot", icon: "M12 11.2a.8.8 0 1 0 0 1.6a.8.8 0 1 0 0-1.6M12 3v4M12 17v4M3 12h4M17 12h4" },
  { id: "arrow", name: "Arrow", icon: "M6 3l12 9-5 1.2 3 6-2.4 1.2-3-6L6 18z" },
  { id: "eraser", name: "Eraser", icon: "M8 20h12M5 15l9-9 5 5-8 8H8z M10 10l5 5" },
];

/** Icon picker: symbols take the drawing's color; emoji keep their own colors. */
const ICON_SETS: { title: string; icons: string[] }[] = [
  { title: "Arrows", icons: ["⬆", "⬇", "⬅", "➡", "↗", "↘", "↙", "↖", "▲", "▼", "◀", "▶", "⇧", "⇩", "⤴", "⤵", "⟰", "⟱", "⮝", "⮟"] },
  { title: "Symbols", icons: ["★", "☆", "✓", "✗", "✚", "✖", "●", "○", "◆", "◇", "■", "□", "♥", "♦", "♣", "♠", "⚑", "⚐", "⚠", "⚡", "☀", "☾", "✦", "✱", "⊕", "⊗", "⦿", "⌖", "☂", "⌛", "☎", "✉", "✎", "⚙", "☑", "☒", "❗", "❓", "♫", "☯"] },
  { title: "Emoji", icons: ["😀", "🙂", "😐", "😟", "😱", "🤔", "👍", "👎", "👆", "👇", "👀", "💰", "💵", "💎", "🚀", "🐻", "🐂", "🔥", "🎯", "✅", "❌", "📈", "📉", "🛑", "🔔", "💡", "🏁", "🚩", "⭐", "❤️", "🌙", "⚠️", "⏰", "🧱", "🧲", "🪙"] },
];

const ICONS = {
  ruler: "M3 17L17 3l4 4L7 21zM7 13l2 2M10 10l2 2M13 7l2 2",
  magnet: "M6 4v8a6 6 0 0 0 12 0V4h-4v8a2 2 0 0 1-4 0V4zM6 8h4M14 8h4",
  stay: "M4 20L16 8M14 4l6 6M12 6l6 6M4 20l3-1M4 20l1-3",
  lock: "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5zM12 15v2",
  unlock: "M7 11V8a5 5 0 0 1 9.6-2M5 11h14v10H5zM12 15v2",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
  eyeOff: "M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3.2 3.9M6.6 6.6C3.8 8.4 2 12 2 12s4 7 10 7a9.6 9.6 0 0 0 5.4-1.6",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6",
};

export class DrawToolbar {
  private readonly flyout: HTMLDivElement;
  private readonly buttons = new Map<string, HTMLElement>();
  private lastMagnet: "weak" | "strong" = drawingState.magnet === "strong" ? "strong" : "weak";

  constructor(
    private readonly root: HTMLElement,
    private readonly activeLayer: () => DrawingLayer,
  ) {
    this.flyout = document.createElement("div");
    this.flyout.className = "dt-flyout hidden";
    document.body.append(this.flyout);
    this.flyout.addEventListener("pointerdown", (e) => e.stopPropagation());
    window.addEventListener("pointerdown", () => this.closeFlyout());
    window.addEventListener("resize", () => this.closeFlyout());
    this.build();
    drawingState.onChange(() => this.refresh());
    this.bindKeys();
    this.refresh();
  }

  // ----------------------------------------------------------------- build

  private build(): void {
    const r = this.root;
    r.innerHTML = "";

    // Cursor modes
    r.append(
      this.groupButton(
        "cursor",
        "Cursor",
        () => CURSORS.find((c) => c.id === drawingState.cursor)!.icon,
        () => drawingState.set({ tool: null }),
        () =>
          this.menu([
            {
              title: "",
              items: CURSORS.map((c) => ({
                icon: c.icon,
                name: c.name,
                active: !drawingState.tool && drawingState.cursor === c.id,
                pick: () => drawingState.set({ tool: null, cursor: c.id }),
              })),
            },
          ]),
      ),
    );
    r.append(sep());

    for (const g of GROUPS) {
      const current = () => findTool(drawingState.lastInGroup[g.id]) ?? findTool(g.first)!;
      r.append(
        this.groupButton(
          g.id,
          g.title,
          () => current().icon,
          () => this.pickTool(current().id),
          () => {
            const tools = toolsIn(g.id);
            const sections = [...new Set(tools.map((t) => t.section))];
            return this.menu(
              sections.map((s) => ({
                title: s,
                items: tools
                  .filter((t) => t.section === s)
                  .map((t) => ({ icon: t.icon, name: t.name, hotkey: keymap.keys(`tool:${t.id}`)[0], active: drawingState.tool === t.id, pick: () => this.pickTool(t.id) })),
              })),
            );
          },
        ),
      );
    }
    r.append(
      this.groupButton(
        "icons",
        "Icons",
        () => "M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.5A4 4 0 0 1 19 10c0 5.5-7 10-7 10z",
        () => this.pickIcon(drawingState.icon),
        () => this.iconPicker(),
      ),
    );
    r.append(sep());

    r.append(this.simpleButton("ruler", "Measure (date and price range)", ICONS.ruler, () => this.pickTool(drawingState.tool === "datepricerange" ? null : "datepricerange")));
    r.append(sep());

    r.append(
      this.groupButton(
        "magnet",
        "Magnet: snap to open / high / low / close",
        () => ICONS.magnet,
        () => drawingState.set({ magnet: drawingState.magnet === "off" ? this.lastMagnet : "off" }),
        () =>
          this.menu([
            {
              title: "Magnet",
              items: (["weak", "strong"] as const).map((m) => ({
                icon: ICONS.magnet,
                name: m === "weak" ? "Weak magnet (snaps when close)" : "Strong magnet (always snaps)",
                active: drawingState.magnet === m,
                pick: () => {
                  this.lastMagnet = m;
                  drawingState.set({ magnet: m });
                },
              })),
            },
          ]),
      ),
    );
    r.append(this.simpleButton("stay", "Stay in drawing mode", ICONS.stay, () => drawingState.set({ stay: !drawingState.stay })));
    r.append(this.simpleButton("lockAll", "Lock all drawings", ICONS.unlock, () => drawingState.set({ lockAll: !drawingState.lockAll })));
    r.append(this.simpleButton("hideAll", "Hide all drawings", ICONS.eye, () => drawingState.set({ hideAll: !drawingState.hideAll })));
    r.append(sep());
    r.append(
      this.simpleButton("trash", "Remove all drawings on this symbol (Ctrl+Z to undo)", ICONS.trash, () => {
        const sym = this.activeLayer().symbol;
        if (sym) drawingStore.removeAll(sym);
      }),
    );
  }

  pickTool(id: string | null): void {
    const t = findTool(id);
    if (t) drawingState.lastInGroup[t.group] = t.id;
    drawingState.set({ tool: drawingState.tool === id && id ? null : id });
    this.closeFlyout();
  }

  private pickIcon(glyph: string): void {
    drawingState.icon = glyph;
    drawingState.set({ tool: "icon" });
    this.closeFlyout();
  }

  private iconPicker(): HTMLElement {
    const m = document.createElement("div");
    m.className = "dt-icons";
    for (const set of ICON_SETS) {
      const h = document.createElement("div");
      h.className = "dt-section";
      h.textContent = set.title;
      const grid = document.createElement("div");
      grid.className = "dt-icon-grid";
      for (const g of set.icons) {
        const b = document.createElement("button");
        b.className = `dt-icon${drawingState.icon === g ? " active" : ""}`;
        b.textContent = g;
        b.addEventListener("click", () => this.pickIcon(g));
        grid.append(b);
      }
      m.append(h, grid);
    }
    return m;
  }

  private groupButton(id: string, title: string, icon: () => string, click: () => void, flyout: () => HTMLElement): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "dt-btn-wrap";
    const b = document.createElement("button");
    b.className = "dt-btn";
    b.title = title;
    b.dataset.icon = "";
    b.addEventListener("click", click);
    const more = document.createElement("button");
    more.className = "dt-more";
    more.title = "More";
    more.innerHTML = "›";
    more.addEventListener("pointerdown", (e) => e.stopPropagation());
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!this.flyout.classList.contains("hidden") && this.flyout.dataset.owner === id) return this.closeFlyout();
      this.openFlyout(wrap, id, flyout());
    });
    wrap.append(b, more);
    (wrap as HTMLElement & { iconFn?: () => string }).iconFn = icon;
    this.buttons.set(id, wrap);
    return wrap;
  }

  private simpleButton(id: string, title: string, icon: string, click: () => void): HTMLElement {
    const b = document.createElement("button");
    b.className = "dt-btn single";
    b.title = title;
    b.innerHTML = svg(icon);
    b.addEventListener("click", click);
    this.buttons.set(id, b);
    return b;
  }

  private menu(sections: { title: string; items: { icon: string; name: string; hotkey?: string; active: boolean; pick: () => void }[] }[]): HTMLElement {
    const m = document.createElement("div");
    for (const s of sections) {
      if (s.title) {
        const h = document.createElement("div");
        h.className = "dt-section";
        h.textContent = s.title;
        m.append(h);
      }
      for (const it of s.items) {
        const row = document.createElement("div");
        row.className = `dt-item${it.active ? " active" : ""}`;
        row.innerHTML = `${svg(it.icon, 20)}<span class="dt-name">${it.name}</span>${it.hotkey ? `<span class="dt-key">${it.hotkey.replace(/\+/g, " + ")}</span>` : ""}`;
        row.addEventListener("click", () => {
          it.pick();
          this.closeFlyout();
        });
        m.append(row);
      }
    }
    return m;
  }

  private openFlyout(anchor: HTMLElement, owner: string, content: HTMLElement): void {
    this.flyout.innerHTML = "";
    this.flyout.append(content);
    this.flyout.dataset.owner = owner;
    const r = anchor.getBoundingClientRect();
    this.flyout.style.left = `${r.right + 4}px`;
    this.flyout.style.top = `${Math.max(4, r.top)}px`;
    this.flyout.style.maxHeight = `${window.innerHeight - Math.max(4, r.top) - 8}px`;
    this.flyout.classList.remove("hidden");
  }

  private closeFlyout(): void {
    this.flyout.classList.add("hidden");
  }

  // --------------------------------------------------------------- refresh

  /** Buttons that pick a tool (only one is active at a time): the highlight slides between them. */
  private static readonly PICKERS = new Set(["cursor", "icons", "ruler", ...GROUPS.map((g) => g.id)]);

  private activePicker(): HTMLElement | null {
    for (const [id, el] of this.buttons) if (DrawToolbar.PICKERS.has(id) && el.classList.contains("active")) return el;
    return null;
  }

  /** Slides a highlight from the old tool's button to the new one's. */
  private glide(from: HTMLElement, to: HTMLElement): void {
    const a = (from.classList.contains("dt-btn-wrap") ? from.querySelector(".dt-btn")! : from).getBoundingClientRect();
    const b = (to.classList.contains("dt-btn-wrap") ? to.querySelector(".dt-btn")! : to).getBoundingClientRect();
    if (!a.width || !b.width || typeof document.body.animate !== "function") return;
    const g = document.createElement("div");
    g.className = "dt-glide";
    Object.assign(g.style, { left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px` });
    document.body.append(g);
    to.classList.add("arriving");
    const anim = g.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)` }, { transform: "none" }], { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
    const end = () => {
      g.remove();
      to.classList.remove("arriving");
    };
    anim.onfinish = end;
    anim.oncancel = end;
  }

  private refresh(): void {
    const before = motionOn.ui() ? this.activePicker() : null;
    this.refreshButtons();
    const after = before ? this.activePicker() : null;
    if (before && after && before !== after) this.glide(before, after);
  }

  private refreshButtons(): void {
    const s = drawingState;
    const activeTool = findTool(s.tool);
    for (const [id, el] of this.buttons) {
      const iconFn = (el as HTMLElement & { iconFn?: () => string }).iconFn;
      const btn = el.classList.contains("dt-btn-wrap") ? (el.querySelector(".dt-btn") as HTMLElement) : el;
      if (iconFn) btn.innerHTML = svg(iconFn());
      let active = false;
      if (id === "cursor") active = !s.tool;
      else if (id === "icons") active = s.tool === "icon";
      else if (GROUPS.some((g) => g.id === id)) active = activeTool?.group === id && s.tool !== "datepricerange";
      else if (id === "ruler") active = s.tool === "datepricerange";
      else if (id === "magnet") active = s.magnet !== "off";
      else if (id === "stay") active = s.stay;
      else if (id === "lockAll") {
        active = s.lockAll;
        btn.innerHTML = svg(s.lockAll ? ICONS.lock : ICONS.unlock);
        btn.title = s.lockAll ? "Unlock all drawings" : "Lock all drawings";
      } else if (id === "hideAll") {
        active = s.hideAll;
        btn.innerHTML = svg(s.hideAll ? ICONS.eyeOff : ICONS.eye);
        btn.title = s.hideAll ? "Show all drawings" : "Hide all drawings";
      }
      el.classList.toggle("active", active);
      if (id === "magnet") el.classList.toggle("strong", s.magnet === "strong");
    }
  }

  // ------------------------------------------------------------- keyboard

  private bindKeys(): void {
    window.addEventListener("keydown", (e) => {
      const tgt = e.target as HTMLElement | null;
      if (tgt && (tgt.tagName === "INPUT" || tgt.tagName === "SELECT" || tgt.tagName === "TEXTAREA" || tgt.isContentEditable)) return;
      if (document.querySelector(".modal-backdrop:not(.hidden)")) return;
      const layer = this.activeLayer();
      if (e.key === "Enter" && layer.finishOpen()) {
        e.preventDefault();
        return;
      }
      if (e.key === "Escape") {
        if (layer.cancel()) return;
        if (drawingState.tool) drawingState.set({ tool: null });
        else layer.select(null);
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && layer.deleteSelected()) {
        e.preventDefault();
        return;
      }
      // Undo / redo and the tool hotkeys are in the app keymap (src/ui/keymap.ts).
    });
  }
}

function sep(): HTMLElement {
  const s = document.createElement("div");
  s.className = "dt-sep";
  return s;
}
