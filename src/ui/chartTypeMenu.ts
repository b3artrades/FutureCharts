/**
 * Chart type button in the top bar and its dropdown (like TradingView's).
 * Each row picks a type; the gear opens that type's settings.
 */
import { CHART_TYPES, type ChartTypeDef } from "../chart/chartTypes";

export interface ChartTypeMenuHandlers {
  onPick(id: string): void;
  onSettings(id: string): void;
}

const svg = (path: string) =>
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;

const GROUP_NOTES: Record<string, string> = {
  "Smoothed candles": "Uses the chart interval",
  "Price-based": "Line break uses the interval; the rest are built from trades",
  "Activity-based": "Built from trades",
  "Order flow": "Uses the interval; needs trade data",
};

export class ChartTypeMenu {
  readonly button: HTMLButtonElement;
  private readonly panel: HTMLDivElement;
  private current = "candles";

  constructor(private readonly h: ChartTypeMenuHandlers) {
    this.button = document.createElement("button");
    this.button.className = "tb-charttype";
    this.button.title = "Chart type";
    this.button.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.panel.classList.contains("hidden")) this.open();
      else this.close();
    });

    this.panel = document.createElement("div");
    this.panel.className = "ct-menu hidden";
    document.body.append(this.panel);
    this.panel.addEventListener("pointerdown", (e) => e.stopPropagation());
    window.addEventListener("pointerdown", () => this.close());
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.close();
    });
    window.addEventListener("resize", () => this.close());
  }

  update(def: ChartTypeDef, label: string): void {
    this.current = def.id;
    this.button.innerHTML = `${svg(def.icon)}<span class="ct-label">${escapeHtml(label)}</span><span class="caret">▾</span>`;
    this.button.title = `Chart type: ${def.name}`;
    if (!this.panel.classList.contains("hidden")) this.render();
  }

  private open(): void {
    this.render();
    const r = this.button.getBoundingClientRect();
    this.panel.style.left = `${Math.max(4, r.left)}px`;
    this.panel.style.top = `${r.bottom + 4}px`;
    this.panel.style.maxHeight = `${window.innerHeight - r.bottom - 16}px`;
    this.panel.classList.remove("hidden");
  }

  private close(): void {
    this.panel.classList.add("hidden");
  }

  private render(): void {
    this.panel.innerHTML = "";
    let group = "";
    for (const def of CHART_TYPES) {
      if (def.group !== group) {
        group = def.group;
        const h = document.createElement("div");
        h.className = "ct-group";
        h.innerHTML = `<span>${group}</span>${GROUP_NOTES[group] ? `<small>${GROUP_NOTES[group]}</small>` : ""}`;
        this.panel.append(h);
      }
      const row = document.createElement("div");
      row.className = `ct-row${def.id === this.current ? " active" : ""}`;
      row.innerHTML = `${svg(def.icon)}<span class="ct-name">${def.name}</span>`;
      row.addEventListener("click", () => {
        this.close();
        this.h.onPick(def.id);
      });
      if (def.settings.length) {
        const gear = document.createElement("button");
        gear.className = "ct-gear";
        gear.title = `${def.name} settings`;
        gear.textContent = "⚙";
        gear.addEventListener("click", (e) => {
          e.stopPropagation();
          this.close();
          this.h.onSettings(def.id);
        });
        row.append(gear);
      }
      this.panel.append(row);
    }
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}
