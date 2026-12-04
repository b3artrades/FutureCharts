import { LAYOUT_GROUPS, layoutIcon } from "../workspace/layouts";
import type { SyncKey, SyncSettings } from "../workspace/workspace";

const SYNC_ITEMS: { key: SyncKey; label: string; help: string }[] = [
  { key: "symbol", label: "Symbol", help: "Changing the symbol on one chart changes it on every chart." },
  { key: "interval", label: "Interval", help: "Changing the timeframe on one chart changes it on every chart." },
  { key: "crosshair", label: "Crosshair", help: "The crosshair shows at the same time on every chart, and at the same price on charts of the same market (MNQ/NQ, MES/ES)." },
  { key: "time", label: "Time", help: "Scrolling one chart scrolls the others to the same time. Each chart keeps its own zoom." },
  { key: "dateRange", label: "Date range", help: "Scrolling or zooming one chart makes every chart show the same date range." },
];

export interface LayoutPickerHandlers {
  onLayout(id: string): void;
  onSync(key: SyncKey, on: boolean): void;
  /** Opens layout editing. */
  onEdit?(): void;
}

/** Toolbar button showing the current layout, with a dropdown of layouts and sync toggles. */
export class LayoutPicker {
  readonly button: HTMLButtonElement;
  private readonly panel: HTMLDivElement;
  private readonly switches = new Map<SyncKey, HTMLInputElement>();
  private current = "";

  constructor(private readonly h: LayoutPickerHandlers) {
    this.button = document.createElement("button");
    this.button.className = "tb-layout";
    this.button.title = "Chart layout";
    this.button.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggle();
    });

    this.panel = document.createElement("div");
    this.panel.className = "layout-panel hidden";
    this.panel.addEventListener("pointerdown", (e) => e.stopPropagation());

    const grid = document.createElement("div");
    grid.className = "layout-groups";
    for (const g of LAYOUT_GROUPS) {
      const rowEl = document.createElement("div");
      rowEl.className = "layout-row";
      const num = document.createElement("span");
      num.className = "layout-count";
      num.textContent = String(g.count);
      rowEl.append(num);
      for (const l of g.layouts) {
        const b = document.createElement("button");
        b.className = "layout-opt";
        b.dataset.layout = l.id;
        b.title = `${l.count} chart${l.count > 1 ? "s" : ""}`;
        b.innerHTML = layoutIcon(l.id, 22, 17);
        b.addEventListener("click", () => {
          this.h.onLayout(l.id);
          this.close();
        });
        rowEl.append(b);
      }
      grid.append(rowEl);
    }

    const syncTitle = document.createElement("div");
    syncTitle.className = "layout-sync-title";
    syncTitle.textContent = "Sync in layout";
    const syncBox = document.createElement("div");
    syncBox.className = "layout-sync";
    for (const item of SYNC_ITEMS) {
      const label = document.createElement("label");
      label.className = "sync-row";
      label.title = item.help;
      const text = document.createElement("span");
      text.innerHTML = `${item.label} <span class="sync-help">ⓘ</span>`;
      const input = document.createElement("input");
      input.type = "checkbox";
      input.className = "switch";
      input.addEventListener("change", () => this.h.onSync(item.key, input.checked));
      this.switches.set(item.key, input);
      label.append(text, input);
      syncBox.append(label);
    }

    this.panel.append(grid);
    if (h.onEdit) {
      const edit = document.createElement("button");
      edit.className = "btn layout-edit-btn";
      edit.textContent = "Edit layout…";
      edit.title = "Move charts and copy or move indicators between them (Ctrl+Shift+E)";
      edit.addEventListener("click", () => {
        this.close();
        h.onEdit?.();
      });
      this.panel.append(edit);
    }
    this.panel.append(syncTitle, syncBox);
    document.body.append(this.panel);

    window.addEventListener("pointerdown", () => this.close());
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.close();
    });
    window.addEventListener("resize", () => this.close());
  }

  update(layoutId: string, sync: SyncSettings): void {
    if (layoutId !== this.current) {
      this.current = layoutId;
      this.button.innerHTML = layoutIcon(layoutId, 20, 16);
      for (const b of this.panel.querySelectorAll<HTMLButtonElement>(".layout-opt")) {
        b.classList.toggle("active", b.dataset.layout === layoutId);
      }
    }
    for (const [key, input] of this.switches) input.checked = sync[key];
  }

  private toggle(): void {
    if (this.panel.classList.contains("hidden")) this.open();
    else this.close();
  }

  private open(): void {
    const r = this.button.getBoundingClientRect();
    this.panel.style.left = `${Math.max(4, r.left)}px`;
    this.panel.style.top = `${r.bottom + 4}px`;
    this.panel.classList.remove("hidden");
    this.button.classList.add("open");
  }

  private close(): void {
    // Drop focus from a toggle inside the panel so typing a symbol works right away.
    const focused = document.activeElement as HTMLElement | null;
    if (focused && this.panel.contains(focused)) focused.blur();
    this.panel.classList.add("hidden");
    this.button.classList.remove("open");
  }
}
