/**
 * Chart settings (right-click on a chart → Settings): session, bid / ask
 * lines, bar countdown, watermark and grid lines with their opacity. Changes
 * apply to the chart right away.
 */
import { FACTORY_CHART_SETTINGS, defaultChartSettings, saveDefaultChartSettings, type ChartSettings } from "../chart/chartSettings";
import { chartTheme, rgbOf } from "../chart/theme";
import { toast } from "./toast";

export interface ChartSettingsHandlers {
  get(): ChartSettings;
  set(s: ChartSettings, all: boolean): void;
  /** Title line ("MNQ · 2m"). */
  title(): string;
}

type OpacityKey = "watermarkOpacity" | "vGridOpacity" | "hGridOpacity";

export class ChartSettingsDialog {
  private readonly backdrop: HTMLDivElement;
  private readonly body: HTMLDivElement;
  private readonly titleEl: HTMLSpanElement;
  private s: ChartSettings = { ...FACTORY_CHART_SETTINGS };

  constructor(private readonly h: ChartSettingsHandlers) {
    this.backdrop = document.createElement("div");
    this.backdrop.className = "modal-backdrop hidden";
    this.backdrop.innerHTML = `
      <div class="modal settings-dialog chart-settings" role="dialog">
        <div class="modal-head"><span class="modal-title"></span><button class="modal-close" title="Close">✕</button></div>
        <div class="settings-body"></div>
        <div class="settings-foot">
          <button class="btn cs-reset" title="Back to the settings new charts start with">Reset</button>
          <button class="btn cs-default" title="New charts start with these settings">Save as default</button>
          <span class="spacer"></span>
          <button class="btn cs-all">Apply to all charts</button>
          <button class="btn primary cs-ok">Ok</button>
        </div>
      </div>`;
    document.body.append(this.backdrop);
    this.body = this.backdrop.querySelector(".settings-body")!;
    this.titleEl = this.backdrop.querySelector(".modal-title")!;
    const close = () => this.close();
    this.backdrop.querySelector(".modal-close")!.addEventListener("click", close);
    this.backdrop.querySelector(".cs-ok")!.addEventListener("click", close);
    this.backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === this.backdrop) close();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.isOpen) close();
    });
    this.backdrop.querySelector(".cs-reset")!.addEventListener("click", () => {
      this.s = defaultChartSettings();
      this.push();
      this.render();
    });
    this.backdrop.querySelector(".cs-default")!.addEventListener("click", () => {
      saveDefaultChartSettings(this.s);
      toast("Saved: new charts start with these settings");
    });
    this.backdrop.querySelector(".cs-all")!.addEventListener("click", () => {
      this.h.set(this.s, true);
      toast("Applied to every chart in this layout");
    });
  }

  get isOpen(): boolean {
    return !this.backdrop.classList.contains("hidden");
  }

  open(): void {
    this.s = this.h.get();
    this.titleEl.textContent = `Chart settings · ${this.h.title()}`;
    this.backdrop.classList.remove("hidden");
    this.render();
  }

  close(): void {
    this.backdrop.classList.add("hidden");
  }

  private push(): void {
    this.h.set({ ...this.s }, false);
  }

  /** The theme's own opacity for a setting left at its default (null). */
  private themeOpacity(k: OpacityKey): number {
    const th = chartTheme();
    const c = k === "watermarkOpacity" ? th.watermark : th.grid;
    return Math.round((rgbOf(c)?.[3] ?? 1) * 100);
  }

  private render(): void {
    const b = this.body;
    b.innerHTML = "";
    const group = (t: string) => {
      const g = document.createElement("div");
      g.className = "settings-group";
      g.textContent = t;
      b.append(g);
    };

    group("Session");
    const sRow = document.createElement("label");
    sRow.className = "settings-row";
    const sName = document.createElement("span");
    sName.textContent = "Trading hours";
    const sel = document.createElement("select");
    sel.add(new Option("Electronic hours (ETH)", "ETH", false, this.s.session === "ETH"));
    sel.add(new Option("Regular hours (RTH)", "RTH", false, this.s.session === "RTH"));
    sel.addEventListener("change", () => {
      this.s.session = sel.value === "RTH" ? "RTH" : "ETH";
      this.push();
    });
    sRow.append(sName, sel);
    b.append(sRow);
    const note = document.createElement("div");
    note.className = "settings-note";
    note.textContent = "ETH shows the full Globex session; RTH shows 9:30 to 16:00 ET only. RTH applies to intraday time-based charts and smoothed candles. Renko, range, tick and volume bars, and daily or longer charts, keep the full session.";
    b.append(note);

    group("Price scale and lines");
    this.check("Bid / ask lines", "bidAsk", "Dashed lines at the best bid and ask, with axis tags. From the order book in a replay; from the last buyer- and seller-initiated trades otherwise.");
    this.check("Bar countdown", "countdown", "Time left in the bar, under the last price tag.");

    group("Background");
    this.check("Symbol watermark", "watermark", undefined, "watermarkOpacity");
    this.check("Vertical grid lines", "vGrid", undefined, "vGridOpacity");
    this.check("Horizontal grid lines", "hGrid", undefined, "hGridOpacity");
  }

  private check(label: string, key: "bidAsk" | "countdown" | "watermark" | "vGrid" | "hGrid", tooltip?: string, opacity?: OpacityKey): void {
    const row = document.createElement("div");
    row.className = "settings-row cs-row";
    if (tooltip) row.title = tooltip;
    const lab = document.createElement("label");
    lab.className = "cs-check";
    const c = document.createElement("input");
    c.type = "checkbox";
    c.checked = this.s[key];
    const name = document.createElement("span");
    name.textContent = label;
    lab.append(c, name);
    row.append(lab);
    let slider: HTMLInputElement | null = null;
    if (opacity) {
      const wrap = document.createElement("span");
      wrap.className = "cs-opacity";
      const cap = document.createElement("span");
      cap.className = "cs-cap";
      cap.textContent = "Opacity";
      slider = document.createElement("input");
      slider.type = "range";
      slider.min = "0";
      slider.max = "100";
      const val = document.createElement("span");
      val.className = "cs-val";
      const cur = this.s[opacity] ?? this.themeOpacity(opacity);
      slider.value = String(cur);
      val.textContent = `${cur}%`;
      const reset = document.createElement("button");
      reset.className = "keys-undo";
      reset.title = "Theme default";
      reset.textContent = "↺";
      reset.style.visibility = this.s[opacity] === null ? "hidden" : "visible";
      slider.addEventListener("input", () => {
        this.s[opacity] = Number(slider!.value);
        val.textContent = `${slider!.value}%`;
        reset.style.visibility = "visible";
        this.push();
      });
      reset.addEventListener("click", () => {
        this.s[opacity] = null;
        this.push();
        this.render();
      });
      wrap.append(cap, slider, val, reset);
      row.append(wrap);
      slider.disabled = !this.s[key];
    }
    c.addEventListener("change", () => {
      this.s[key] = c.checked;
      if (slider) slider.disabled = !c.checked;
      this.push();
    });
    this.body.append(row);
  }
}
