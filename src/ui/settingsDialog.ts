import { toHex } from "../chart/drawIndicators";
import { tc } from "../chart/theme";
import { SYMBOLS, TIMEFRAMES } from "../data/symbols";
import { SOURCES, defaultInputs, type Instance } from "../indicators/engine";
import { LAYER_KEY, type IndicatorDef, type InputDef, type Inputs, type StyleOverride } from "../indicators/types";
import { userDefaults } from "../indicators/userDefaults";
import { isEnhInput, shownFor } from "../indicators/enhance";

type Apply = (inputs: Inputs, styles: Record<string, StyleOverride>) => void;

/** Indicator settings: Inputs, Enhancements (when the indicator has them) and Style tabs. Changes apply live; Cancel restores. */
export class SettingsDialog {
  private readonly backdrop: HTMLDivElement;
  private readonly title: HTMLSpanElement;
  private readonly body: HTMLDivElement;
  private readonly tabs: HTMLDivElement;
  private inst: Instance | null = null;
  private apply: Apply | null = null;
  private inputs: Inputs = {};
  private styles: Record<string, StyleOverride> = {};
  private original: { inputs: Inputs; styles: Record<string, StyleOverride> } | null = null;
  private tab: "inputs" | "enh" | "style" = "inputs";
  private inputsOnly = false;

  constructor() {
    this.backdrop = document.createElement("div");
    this.backdrop.className = "modal-backdrop hidden";
    this.backdrop.innerHTML = `
      <div class="modal settings-dialog" role="dialog">
        <div class="modal-head"><span class="modal-title"></span><button class="modal-close" title="Close">✕</button></div>
        <div class="settings-tabs"><button data-tab="inputs">Inputs</button><button data-tab="enh">Enhancements</button><button data-tab="style">Style</button></div>
        <div class="settings-body"></div>
        <div class="settings-foot">
          <button class="btn defaults">Defaults ▾</button>
          <span class="spacer"></span>
          <button class="btn cancel">Cancel</button>
          <button class="btn primary ok">Ok</button>
        </div>
      </div>`;
    document.body.append(this.backdrop);
    this.title = this.backdrop.querySelector(".modal-title")!;
    this.body = this.backdrop.querySelector(".settings-body")!;
    this.tabs = this.backdrop.querySelector(".settings-tabs")!;
    this.backdrop.querySelector(".modal-close")!.addEventListener("click", () => this.cancel());
    this.backdrop.querySelector(".cancel")!.addEventListener("click", () => this.cancel());
    this.backdrop.querySelector(".ok")!.addEventListener("click", () => this.close());
    const defBtn = this.backdrop.querySelector<HTMLButtonElement>(".defaults")!;
    defBtn.addEventListener("click", () => this.openDefaultsMenu(defBtn));
    this.tabs.addEventListener("click", (e) => {
      const t = (e.target as HTMLElement).dataset.tab as "inputs" | "enh" | "style" | undefined;
      if (t) {
        this.tab = t;
        this.render();
      }
    });
    this.backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === this.backdrop) this.close();
    });
    this.backdrop.addEventListener("keydown", (e) => {
      const tag = (e.target as HTMLElement).tagName;
      if (e.key === "Enter" && tag !== "SELECT" && tag !== "TEXTAREA") this.close();
      e.stopPropagation();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.inst) this.cancel();
    });
  }

  /** Settings without a Style tab (chart types). */
  openInputs(title: string, inputs: InputDef[], values: Inputs, apply: (v: Inputs) => void): void {
    const def = { id: "_", name: title, category: "", placement: "overlay", inputs, compute: () => ({}) } as IndicatorDef;
    const inst: Instance = { uid: "_", def, inputs: { ...values }, styles: {}, visible: true, paneWeight: 1, out: null, error: null, costMs: 0, lastRun: 0 };
    this.open(inst, (v) => apply(v), true);
  }

  open(inst: Instance, apply: Apply, inputsOnly = false): void {
    this.inputsOnly = inputsOnly;
    this.tabs.classList.toggle("hidden", inputsOnly);
    this.inst = inst;
    this.apply = apply;
    this.inputs = { ...inst.inputs };
    this.styles = JSON.parse(JSON.stringify(inst.styles));
    this.original = { inputs: { ...this.inputs }, styles: JSON.parse(JSON.stringify(this.styles)) };
    this.tab = inst.def.inputs.some((d) => !isEnhInput(d.id)) || inputsOnly ? "inputs" : "style";
    this.tabs.querySelector<HTMLElement>('[data-tab="enh"]')!.classList.toggle("hidden", !inst.def.inputs.some((d) => isEnhInput(d.id)));
    this.title.textContent = inst.def.name;
    this.backdrop.classList.remove("hidden");
    this.render();
  }

  /** Defaults ▾: reset, save these settings as the default for new copies, back to factory settings. */
  private openDefaultsMenu(anchor: HTMLElement): void {
    const inst = this.inst;
    if (!inst) return;
    const id = inst.def.id;
    const factory = () => {
      this.inputs = defaultInputs(inst.def);
      this.styles = {};
      this.push();
      this.render();
    };
    if (this.inputsOnly) {
      factory();
      return;
    }
    const saved = userDefaults.get(id);
    const items: [string, () => void][] = [
      [
        saved ? "Reset to my defaults" : "Reset to defaults",
        () => {
          if (!saved) return factory();
          this.inputs = { ...defaultInputs(inst.def), ...saved.inputs };
          this.styles = JSON.parse(JSON.stringify(saved.styles));
          this.push();
          this.render();
        },
      ],
      [
        "Save as default",
        () => {
          userDefaults.set(id, { inputs: this.inputs, styles: this.styles });
          this.flash(`Saved: new ${inst.def.short ?? inst.def.name} indicators start with these settings.`);
        },
      ],
      ["Reset to factory settings", factory],
    ];
    if (saved)
      items.push([
        "Forget my defaults",
        () => {
          userDefaults.clear(id);
          this.flash("Saved defaults removed: new copies use the factory settings.");
        },
      ]);
    const m = document.createElement("div");
    m.className = "link-menu";
    for (const [label, fn] of items) {
      const b = document.createElement("button");
      b.className = "link-item";
      b.textContent = label;
      b.addEventListener("click", () => {
        m.remove();
        fn();
      });
      m.append(b);
    }
    const r = anchor.getBoundingClientRect();
    m.style.left = `${r.left}px`;
    m.style.bottom = `${window.innerHeight - r.top + 4}px`;
    m.style.zIndex = "120";
    document.body.append(m);
    const close = (e: PointerEvent) => {
      if (m.contains(e.target as Node)) return;
      m.remove();
      window.removeEventListener("pointerdown", close, true);
    };
    setTimeout(() => window.addEventListener("pointerdown", close, true), 0);
  }

  private flash(text: string): void {
    const foot = this.backdrop.querySelector(".settings-foot .spacer") as HTMLElement | null;
    if (!foot) return;
    foot.textContent = text;
    foot.classList.add("settings-flash");
    setTimeout(() => {
      foot.textContent = "";
      foot.classList.remove("settings-flash");
    }, 3500);
  }

  private push(): void {
    this.apply?.({ ...this.inputs }, JSON.parse(JSON.stringify(this.styles)));
  }

  private cancel(): void {
    if (this.original && this.apply) this.apply(this.original.inputs, this.original.styles);
    this.close();
  }

  private close(): void {
    this.backdrop.classList.add("hidden");
    this.inst = null;
  }

  private render(): void {
    for (const b of this.tabs.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("active", b.dataset.tab === this.tab);
    this.body.innerHTML = "";
    if (this.tab === "inputs") this.renderInputs(false);
    else if (this.tab === "enh") this.renderInputs(true);
    else this.renderStyle();
  }

  private renderInputs(enh: boolean): void {
    const def = this.inst!.def;
    const list = def.inputs.filter((d) => isEnhInput(d.id) === enh && shownFor(d, this.inputs, def.inputs));
    if (enh) {
      const note = document.createElement("div");
      note.className = "settings-note";
      note.textContent = "Optional extras: a signal line, and a length that adapts bar by bar. Off by default; hover a setting for details.";
      this.body.append(note);
    }
    if (!list.length) {
      this.body.innerHTML = `<div class="settings-empty">${this.inputsOnly ? "Nothing to set for this chart type." : "This indicator has no inputs."}</div>`;
      return;
    }
    let group = "";
    for (const d of list) {
      if (!enh && d.group && d.group !== group) {
        group = d.group;
        const h = document.createElement("div");
        h.className = "settings-group";
        h.textContent = group;
        this.body.append(h);
      }
      this.body.append(this.inputRow(d));
    }
  }

  private inputRow(d: InputDef): HTMLElement {
    const row = document.createElement("label");
    row.className = "settings-row";
    if (d.tooltip) row.title = d.tooltip;
    const name = document.createElement("span");
    name.textContent = d.label;
    let control: HTMLElement;
    const v = this.inputs[d.id];
    const set = (val: number | string | boolean) => {
      this.inputs[d.id] = val;
      this.push();
      // Other settings shown only for some values of this one: redraw the list.
      if (this.inst?.def.inputs.some((x) => x.when && (Array.isArray(x.when) ? x.when : [x.when]).some((c) => c.id === d.id))) {
        const top = this.body.scrollTop;
        this.render();
        this.body.scrollTop = top;
      }
    };
    switch (d.type) {
      case "bool": {
        const c = document.createElement("input");
        c.type = "checkbox";
        c.checked = Boolean(v);
        c.addEventListener("change", () => set(c.checked));
        control = c;
        row.classList.add("check");
        break;
      }
      case "int":
      case "float": {
        const c = document.createElement("input");
        c.type = "number";
        c.value = String(v);
        if (d.min !== undefined) c.min = String(d.min);
        if (d.max !== undefined) c.max = String(d.max);
        c.step = String(d.step ?? (d.type === "int" ? 1 : 0.1));
        c.addEventListener("input", () => {
          let x = Number(c.value);
          if (!isFinite(x) || c.value === "") return;
          if (d.type === "int") x = Math.round(x);
          if (d.min !== undefined) x = Math.max(d.min, x);
          if (d.max !== undefined) x = Math.min(d.max, x);
          set(x);
        });
        control = c;
        break;
      }
      case "select":
      case "source":
      case "symbol":
      case "timeframe": {
        const c = document.createElement("select");
        const opts = d.type === "source" ? SOURCES : d.type === "symbol" ? SYMBOLS.map((s) => s.symbol) : d.type === "timeframe" ? TIMEFRAMES.map((t) => t.id) : (d.options ?? []);
        for (const o of opts) {
          const op = document.createElement("option");
          op.value = o;
          op.textContent = o;
          c.append(op);
        }
        c.value = String(v);
        c.addEventListener("change", () => set(c.value));
        control = c;
        break;
      }
      case "color": {
        const c = document.createElement("input");
        c.type = "color";
        c.value = toHex(tc(String(v))); // shows the color as drawn in this theme
        c.addEventListener("input", () => set(c.value));
        control = c;
        break;
      }
      case "textarea": {
        const c = document.createElement("textarea");
        c.rows = 4;
        c.value = String(v);
        c.addEventListener("input", () => set(c.value));
        control = c;
        row.classList.add("wide");
        break;
      }
      default: {
        const c = document.createElement("input");
        c.type = "text";
        c.value = String(v);
        c.placeholder = d.type === "datetime" ? "YYYY-MM-DD HH:MM" : "";
        c.addEventListener("change", () => set(c.value));
        control = c;
      }
    }
    row.append(name, control);
    return row;
  }

  private renderStyle(): void {
    const def = this.inst!.def;
    const mkRow = (label: string, key: string, visibleDefault: boolean, color: string, extra?: HTMLElement[]) => {
      const row = document.createElement("div");
      row.className = "settings-row style-row";
      const st = (this.styles[key] ??= {});
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = st.visible ?? visibleDefault;
      cb.addEventListener("change", () => {
        (this.styles[key] ??= {}).visible = cb.checked;
        this.push();
      });
      const name = document.createElement("span");
      name.textContent = label;
      const col = document.createElement("input");
      col.type = "color";
      col.value = toHex(tc(st.color ?? color));
      col.addEventListener("input", () => {
        (this.styles[key] ??= {}).color = col.value;
        this.push();
      });
      row.append(cb, name, col, ...(extra ?? []));
      this.body.append(row);
    };
    const plots = (def.plots ?? []).filter((p) => p.display !== "none");
    // Price chart overlays with lines: above or below the candles.
    if (def.placement === "overlay" && !def.ownScale && (plots.length || def.hlines?.length)) {
      this.heading("Visual order");
      const row = document.createElement("label");
      row.className = "settings-row";
      const name = document.createElement("span");
      name.textContent = "Lines";
      const sel = document.createElement("select");
      const cur = this.styles[LAYER_KEY]?.order ?? def.order ?? "above";
      sel.add(new Option(`Above the candles${(def.order ?? "above") === "above" ? " (default)" : ""}`, "above", false, cur === "above"));
      sel.add(new Option(`Below the candles${def.order === "below" ? " (default)" : ""}`, "below", false, cur === "below"));
      sel.addEventListener("change", () => {
        this.styles[LAYER_KEY] = { order: sel.value as "above" | "below" };
        this.push();
      });
      row.append(name, sel);
      this.body.append(row);
    }
    if (plots.length) this.heading("Plots");
    for (const p of plots) {
      const w = document.createElement("select");
      for (const n of [1, 2, 3, 4]) {
        const o = document.createElement("option");
        o.value = String(n);
        o.textContent = `${n}px`;
        w.append(o);
      }
      w.value = String(this.styles[p.id]?.width ?? p.width ?? 1);
      w.addEventListener("change", () => {
        (this.styles[p.id] ??= {}).width = Number(w.value);
        this.push();
      });
      mkRow(p.label, p.id, !p.hidden, p.color, p.style === "columns" || p.style === "histogram" ? [] : [w]);
    }
    const hl = def.hlines ?? [];
    if (hl.length) this.heading("Levels");
    for (const h of hl) {
      const val = document.createElement("input");
      val.type = "number";
      val.step = "any";
      val.value = String(this.styles[h.id]?.value ?? h.value);
      val.addEventListener("input", () => {
        const x = Number(val.value);
        if (val.value === "" || !isFinite(x)) return;
        (this.styles[h.id] ??= {}).value = x;
        this.push();
      });
      mkRow(h.label, h.id, true, h.color, [val]);
    }
    const fills = def.fills ?? [];
    if (fills.length) this.heading("Fills");
    fills.forEach((f, k) => mkRow(f.gradient ? `Gradient ${labelOf(def, f.a)} / ${labelOf(def, f.b)}` : `Fill ${labelOf(def, f.a)} / ${labelOf(def, f.b)}`, `fill${k}`, true, f.color));
    if (!plots.length && !hl.length && !fills.length) this.body.innerHTML = `<div class="settings-empty">This indicator draws levels and shapes; adjust them under Inputs.</div>`;
  }

  private heading(text: string): void {
    const h = document.createElement("div");
    h.className = "settings-group";
    h.textContent = text;
    this.body.append(h);
  }
}

function labelOf(def: Instance["def"], id: string): string {
  return def.plots?.find((p) => p.id === id)?.label ?? def.hlines?.find((h) => h.id === id)?.label ?? id;
}
