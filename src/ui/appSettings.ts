/**
 * App settings dialog: Appearance (theme presets, colors, text sizes),
 * Keyboard (every shortcut, rebindable; also the "?" cheat sheet) and Backup
 * (export / import of everything the app saves), and AI (connections from AI apps).
 */
import { comboOf, keymap, showCombo, type Action } from "./keymap";
import { LOADING_IMAGE_ACCEPT, LOADING_IMAGE_MAX_BYTES, LOADING_IMAGE_SIZES, loadingImageName, loadingImageSize, loadingImageUrl, setLoadingImage, setLoadingImageSize } from "./loadingImage";
import { crossfade, motionSettings, setMotion, systemReducesMotion } from "./motion";
import { CHART_SIZES, COLOR_LABELS, THEME_PRESETS, UI_SIZES, appearance, setAppearance, themeColors, type ThemeColors, type ThemePreset } from "./themes";

export type SettingsTab = "appearance" | "keyboard" | "backup" | "data" | "ai";

export interface AppSettingsHandlers {
  exportSettings(): void;
  importSettings(file: File): void;
  /** Settings → Data sources (provider keys). */
  data?: { render(el: HTMLElement, rerender: () => void): void };
  /** Settings → AI (AI app connections). */
  ai?: { render(el: HTMLElement): void; onChange(fn: () => void): () => void };
}

const GROUP_ORDER = ["General", "Charts", "Layout tabs", "Replay", "Drawing tools"];

export class AppSettings {
  private readonly backdrop: HTMLDivElement;
  private readonly body: HTMLDivElement;
  private readonly tabs: HTMLDivElement;
  private tab: SettingsTab = "appearance";
  private filter = "";
  private recordingId: string | null = null;
  private note = "";

  constructor(private readonly h: AppSettingsHandlers) {
    this.backdrop = document.createElement("div");
    this.backdrop.className = "modal-backdrop hidden";
    this.backdrop.innerHTML = `
      <div class="modal app-settings" role="dialog">
        <div class="modal-head"><span class="modal-title">Settings</span><button class="modal-close" title="Close">✕</button></div>
        <div class="settings-tabs"><button data-tab="appearance">Appearance</button><button data-tab="keyboard">Keyboard</button><button data-tab="backup">Backup</button><button data-tab="data">Data sources</button><button data-tab="ai">AI</button></div>
        <div class="settings-body"></div>
      </div>`;
    document.body.append(this.backdrop);
    this.body = this.backdrop.querySelector(".settings-body")!;
    this.tabs = this.backdrop.querySelector(".settings-tabs")!;
    this.backdrop.querySelector(".modal-close")!.addEventListener("click", () => this.close());
    this.backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === this.backdrop) this.close();
    });
    this.tabs.addEventListener("click", (e) => {
      const t = (e.target as HTMLElement).dataset.tab as SettingsTab | undefined;
      if (t) this.show(t);
    });
    window.addEventListener(
      "keydown",
      (e) => {
        if (this.backdrop.classList.contains("hidden")) return;
        if (this.recordingId) {
          this.record(e);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          this.close();
        }
      },
      true,
    );
    h.ai?.onChange(() => {
      if (this.isOpen && this.tab === "ai") h.ai!.render(this.body);
    });
    keymap.onChange(() => {
      if (this.isOpen && this.tab === "keyboard" && !this.recordingId) this.renderKeys();
    });
  }

  get isOpen(): boolean {
    return !this.backdrop.classList.contains("hidden");
  }

  open(tab: SettingsTab = this.tab): void {
    this.backdrop.classList.remove("hidden");
    this.show(tab);
  }

  close(): void {
    this.stopRecording();
    this.backdrop.classList.add("hidden");
  }

  private show(tab: SettingsTab): void {
    this.tab = tab;
    this.stopRecording();
    for (const b of this.tabs.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("active", b.dataset.tab === tab);
    this.note = "";
    if (tab === "appearance") this.renderAppearance();
    else if (tab === "keyboard") this.renderKeyboard();
    else if (tab === "ai") this.h.ai?.render(this.body);
    else if (tab === "data") this.renderData();
    else this.renderBackup();
  }

  private renderData(): void {
    this.body.innerHTML = "";
    this.h.data?.render(this.body, () => {
      if (this.isOpen && this.tab === "data") this.renderData();
    });
  }

  // ------------------------------------------------------------ appearance

  private renderAppearance(): void {
    const a = appearance();
    const colors = themeColors(a);
    this.body.innerHTML = "";
    const head = (t: string) => {
      const d = document.createElement("div");
      d.className = "settings-group";
      d.textContent = t;
      this.body.append(d);
    };
    head("Theme");
    const cards = document.createElement("div");
    cards.className = "theme-cards";
    for (const p of THEME_PRESETS) {
      const b = document.createElement("button");
      b.className = `theme-card${p.id === a.preset ? " active" : ""}`;
      b.innerHTML = `${presetPreview(p)}<b style='font-family:${p.font.replace(/"/g, "&quot;")}'>${p.name}</b><span>${p.desc}</span>`;
      b.addEventListener("click", () => {
        crossfade(() => setAppearance({ ...appearance(), preset: p.id, overrides: {} }));
        this.renderAppearance();
      });
      cards.append(b);
    }
    this.body.append(cards);

    head("Colors");
    const grid = document.createElement("div");
    grid.className = "theme-colors";
    for (const k of Object.keys(COLOR_LABELS) as (keyof ThemeColors)[]) {
      const row = document.createElement("label");
      row.className = "settings-row";
      const name = document.createElement("span");
      name.textContent = COLOR_LABELS[k] + (a.overrides[k] ? " •" : "");
      name.title = a.overrides[k] ? "Changed from the preset" : "";
      const c = document.createElement("input");
      c.type = "color";
      c.value = colors[k];
      c.addEventListener("input", () => {
        const cur = appearance();
        setAppearance({ ...cur, overrides: { ...cur.overrides, [k]: c.value } });
        name.textContent = COLOR_LABELS[k] + " •";
      });
      row.append(name, c);
      grid.append(row);
    }
    this.body.append(grid);
    const reset = document.createElement("button");
    reset.className = "btn";
    reset.textContent = "Reset colors to the preset";
    reset.disabled = !Object.keys(a.overrides).length;
    reset.addEventListener("click", () => {
      setAppearance({ ...appearance(), overrides: {} });
      this.renderAppearance();
    });
    const note = document.createElement("div");
    note.className = "settings-note";
    note.textContent = "Candles, volume and indicators that use the standard colors follow the theme. Colors you picked yourself in an indicator's or chart type's settings stay as they are.";
    this.body.append(reset, note);

    head("Text size");
    const sel = (label: string, values: number[], value: number, def: number, set: (v: number) => void) => {
      const row = document.createElement("label");
      row.className = "settings-row";
      const name = document.createElement("span");
      name.textContent = label;
      const s = document.createElement("select");
      for (const v of values) s.add(new Option(`${v}px${v === def ? " (default)" : ""}`, String(v), false, v === value));
      s.addEventListener("change", () => set(Number(s.value)));
      row.append(name, s);
      this.body.append(row);
    };
    sel("Interface", UI_SIZES, a.uiSize, 13, (v) => setAppearance({ ...appearance(), uiSize: v }));
    sel("Chart axes", CHART_SIZES, a.chartSize, 12, (v) => setAppearance({ ...appearance(), chartSize: v }));

    head("Animations");
    this.renderMotion();

    head("Loading picture");
    this.renderLoadingPicture();
  }

  /** Animations: the switch, the theme background and its strength, price flash, big print effects. */
  private renderMotion(): void {
    const old = this.body.querySelector(".motion-box");
    const box = document.createElement("div");
    box.className = "motion-box";
    const m = motionSettings();
    const sw = (label: string, on: boolean, set: (v: boolean) => void, hint = "", disabled = false) => {
      const row = document.createElement("label");
      row.className = `settings-row${disabled ? " disabled" : ""}`;
      const name = document.createElement("span");
      name.textContent = label;
      if (hint) name.title = hint;
      const input = document.createElement("input");
      input.type = "checkbox";
      input.className = "switch";
      input.checked = on;
      input.disabled = disabled;
      input.addEventListener("change", () => {
        set(input.checked);
        this.renderMotion();
      });
      row.append(name, input);
      box.append(row);
    };
    sw("Animations", m.enabled, (v) => setMotion({ enabled: v }), "Turns every animation on or off");
    const off = !m.enabled;
    sw("Animated background", m.background, (v) => setMotion({ background: v }), "Each theme has its own (Matrix rain, snow, a neon grid…), drawn behind the charts", off);
    // Strength of the background.
    const row = document.createElement("div");
    row.className = `settings-row motion-opacity${off || !m.background ? " disabled" : ""}`;
    const name = document.createElement("span");
    name.textContent = "Background strength";
    const range = document.createElement("input");
    range.type = "range";
    range.min = "0";
    range.max = "100";
    range.step = "5";
    range.value = String(m.bgOpacity);
    range.disabled = off || !m.background;
    const val = document.createElement("span");
    val.className = "motion-opacity-val";
    val.textContent = `${m.bgOpacity}%`;
    range.addEventListener("input", () => {
      val.textContent = `${range.value}%`;
      setMotion({ bgOpacity: Number(range.value) });
    });
    row.append(name, range, val);
    box.append(row);
    sw("Click effects", m.clicks, (v) => setMotion({ clicks: v }), "Clicking a chart sets off a quick effect in the theme's background (Matrix lights up the code around it)", off || !m.background);
    sw("Momentum scrolling", m.momentum, (v) => setMotion({ momentum: v }), "Flick a chart and it keeps gliding, then slows to a stop. A click or press stops it.", off);
    sw("Smooth zoom and scaling", m.smoothChart, (v) => setMotion({ smoothChart: v }), "Mouse-wheel zoom, auto-fit and the » button ease into place instead of jumping", off);
    sw("Live market cues", m.liveCues, (v) => setMotion({ liveCues: v }), "The countdown pulses in the last 5 seconds, new bars light up, footprint imbalances and POC moves highlight, the DOM and tape flash", off);
    sw("Opening and closing bell", m.bell, (v) => setMotion({ bell: v }), "A line sweeps across the charts at the 9:30 ET open and the 16:00 ET close (weekdays)", off);
    sw("Price flash", m.priceFlash, (v) => setMotion({ priceFlash: v }), "The last-price label glows green or red when price ticks", off);
    sw("Big print effects", m.bigPrints, (v) => setMotion({ bigPrints: v }), "New Large Trades and heatmap bubbles on the live bar pop in with a ripple", off);
    if (systemReducesMotion()) {
      sw("Follow Windows' animation setting", m.followSystem, (v) => setMotion({ followSystem: v }), "Windows' Animation effects are off. While this is on, the app doesn't animate either.", off);
      if (m.followSystem && m.enabled) {
        const note = document.createElement("div");
        note.className = "settings-note";
        note.textContent = "Windows' Animation effects are off, so animations are paused. Turn off \"Follow Windows' animation setting\" to animate anyway.";
        box.append(note);
      }
    }
    if (old) old.replaceWith(box);
    else this.body.append(box);
  }

  /** A GIF (or other picture) shown instead of the spinner while a chart loads. */
  private renderLoadingPicture(err = ""): void {
    this.body.querySelector(".loadpic")?.remove();
    const box = document.createElement("div");
    box.className = "loadpic";
    const pic = loadingImageUrl();
    const row = document.createElement("div");
    row.className = "loadpic-row";
    const prev = document.createElement("div");
    prev.className = "loadpic-preview";
    if (pic) {
      const img = document.createElement("img");
      img.src = pic;
      img.alt = "Loading picture";
      prev.append(img);
    } else {
      const spin = document.createElement("div");
      spin.className = "chart-loading-spin";
      prev.append(spin);
    }
    const side = document.createElement("div");
    side.className = "loadpic-side";
    const nameEl = document.createElement("div");
    nameEl.className = "loadpic-name";
    nameEl.textContent = pic ? loadingImageName() || "Your picture" : "Standard spinner";
    const btns = document.createElement("div");
    btns.className = "loadpic-btns";
    const file = document.createElement("input");
    file.type = "file";
    file.accept = LOADING_IMAGE_ACCEPT;
    file.hidden = true;
    const choose = document.createElement("button");
    choose.className = "btn loadpic-choose";
    choose.textContent = pic ? "Change…" : "Upload a GIF…";
    choose.addEventListener("click", () => file.click());
    file.addEventListener("change", async () => {
      const f = file.files?.[0];
      if (!f) return;
      try {
        await setLoadingImage(f);
        this.renderLoadingPicture();
      } catch (e) {
        this.renderLoadingPicture(e instanceof Error ? e.message : String(e));
      }
    });
    btns.append(choose);
    if (pic) {
      const reset = document.createElement("button");
      reset.className = "btn loadpic-reset";
      reset.textContent = "Use the spinner";
      reset.addEventListener("click", async () => {
        await setLoadingImage(null).catch(() => {});
        this.renderLoadingPicture();
      });
      btns.append(reset);
    }
    const sizeRow = document.createElement("label");
    sizeRow.className = "settings-row";
    const sizeName = document.createElement("span");
    sizeName.textContent = "Size";
    const size = document.createElement("select");
    size.className = "loadpic-size";
    for (const s of LOADING_IMAGE_SIZES) size.add(new Option(`${s.label} (${s.px}px)`, String(s.px), false, s.px === loadingImageSize()));
    size.disabled = !pic;
    size.addEventListener("change", () => setLoadingImageSize(Number(size.value)));
    sizeRow.append(sizeName, size);
    const errEl = document.createElement("div");
    errEl.className = "loadpic-err";
    errEl.textContent = err;
    side.append(nameEl, btns, errEl);
    row.append(prev, side, file);
    const note = document.createElement("div");
    note.className = "settings-note";
    note.textContent = `Shown in the middle of a chart while it loads. GIF, PNG, WebP, AVIF or JPEG, up to ${LOADING_IMAGE_MAX_BYTES / 1048576} MB. Kept on this computer (not in backups).`;
    box.append(row, sizeRow, note);
    this.body.append(box);
  }

  // -------------------------------------------------------------- keyboard

  private renderKeyboard(): void {
    this.body.innerHTML = `
      <div class="keys-top">
        <input class="keys-filter" type="text" placeholder="Search shortcuts" spellcheck="false">
        <button class="btn keys-reset">Reset all</button>
      </div>
      <div class="keys-note">Click a shortcut to change it, then press the new keys. Esc cancels, Backspace removes it. Typing a letter on a chart opens symbol search; Esc, Enter and Delete work on drawings.</div>
      <div class="keys-msg"></div>
      <div class="keys-list"></div>`;
    const f = this.body.querySelector<HTMLInputElement>(".keys-filter")!;
    f.value = this.filter;
    f.addEventListener("input", () => {
      this.filter = f.value;
      this.renderKeys();
    });
    this.body.querySelector(".keys-reset")!.addEventListener("click", () => {
      if (!confirm("Reset every shortcut to its default?")) return;
      keymap.reset();
      this.note = "All shortcuts reset.";
      this.renderKeys();
    });
    this.renderKeys();
    setTimeout(() => f.focus(), 0);
  }

  private renderKeys(): void {
    const list = this.body.querySelector<HTMLDivElement>(".keys-list");
    const msg = this.body.querySelector<HTMLDivElement>(".keys-msg");
    if (!list || !msg) return;
    msg.textContent = this.note;
    const q = this.filter.trim().toLowerCase();
    const groups = new Map<string, Action[]>();
    for (const a of keymap.all()) {
      const keys = keymap.keys(a.id).join(" ");
      if (q && !`${a.label} ${a.group} ${keys}`.toLowerCase().includes(q)) continue;
      if (!groups.has(a.group)) groups.set(a.group, []);
      groups.get(a.group)!.push(a);
    }
    const order = [...groups.keys()].sort((x, y) => (GROUP_ORDER.indexOf(x) + 99) % 99 - ((GROUP_ORDER.indexOf(y) + 99) % 99));
    list.innerHTML = "";
    for (const g of order) {
      const head = document.createElement("div");
      head.className = "settings-group";
      head.textContent = g;
      list.append(head);
      const acts = groups.get(g)!;
      // Drawing tools: the ones with keys first.
      if (g === "Drawing tools") acts.sort((x, y) => Number(!keymap.keys(x.id).length) - Number(!keymap.keys(y.id).length) || x.label.localeCompare(y.label));
      for (const a of acts) {
        const row = document.createElement("div");
        row.className = "keys-row";
        const name = document.createElement("span");
        name.className = "keys-name";
        name.textContent = a.label;
        const chip = document.createElement("button");
        chip.className = "keys-chip";
        const keys = keymap.keys(a.id);
        if (this.recordingId === a.id) {
          chip.textContent = "Press keys…";
          chip.classList.add("recording");
        } else if (keys.length) chip.textContent = keys.map(showCombo).join("  or  ");
        else {
          chip.textContent = "—";
          chip.classList.add("none");
        }
        chip.addEventListener("click", () => {
          this.recordingId = a.id;
          keymap.recording = true;
          this.note = `Press the new keys for "${a.label}".`;
          this.renderKeys();
        });
        row.append(name, chip);
        if (keymap.isCustom(a.id)) {
          const r = document.createElement("button");
          r.className = "keys-undo";
          r.title = `Back to the default (${a.defaults.map(showCombo).join(", ") || "none"})`;
          r.textContent = "↺";
          r.addEventListener("click", () => {
            keymap.reset(a.id);
            this.renderKeys();
          });
          row.append(r);
        }
        list.append(row);
      }
    }
    if (!order.length) list.innerHTML = `<div class="settings-empty">No shortcut matches.</div>`;
  }

  private record(e: KeyboardEvent): void {
    const id = this.recordingId!;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === "Escape") {
      this.note = "";
      this.stopRecording();
      this.renderKeys();
      return;
    }
    const label = keymap.get(id)?.label ?? id;
    if (e.key === "Backspace" || e.key === "Delete") {
      keymap.bind(id, null);
      this.note = `"${label}" has no shortcut now.`;
      this.stopRecording();
      this.renderKeys();
      return;
    }
    const combo = comboOf(e);
    if (!combo) return;
    if (/^(Shift\+)?[A-Z0-9]$/.test(combo)) {
      this.note = "Plain letters and digits are used for symbol search: add Ctrl or Alt.";
      this.renderKeys();
      return;
    }
    const taken = keymap.bind(id, combo);
    this.note = taken ? `${showCombo(combo)} was used by "${keymap.get(taken)?.label}"; that one has no shortcut now.` : `"${label}": ${showCombo(combo)}.`;
    this.stopRecording();
    this.renderKeys();
  }

  private stopRecording(): void {
    this.recordingId = null;
    keymap.recording = false;
  }

  // ---------------------------------------------------------------- backup

  private renderBackup(): void {
    this.body.innerHTML = `
      <div class="settings-group">Export</div>
      <div class="settings-note">One file with everything the app saves: layout tabs and their charts, indicators and their settings, chart types, drawings, appearance, shortcuts, favorites, custom intervals and the data source folder.</div>
      <button class="btn primary backup-export">Export settings…</button>
      <div class="settings-group">Import</div>
      <div class="settings-note">Replaces your current settings with the ones in the file, then reloads the app. Export first if you want to keep what you have.</div>
      <button class="btn backup-import">Import settings…</button>
      <input type="file" accept=".json,application/json" class="hidden backup-file">`;
    const file = this.body.querySelector<HTMLInputElement>(".backup-file")!;
    this.body.querySelector(".backup-export")!.addEventListener("click", () => this.h.exportSettings());
    this.body.querySelector(".backup-import")!.addEventListener("click", () => file.click());
    file.addEventListener("change", () => {
      const f = file.files?.[0];
      file.value = "";
      if (f) this.h.importSettings(f);
    });
  }
}

/** Small chart picture in a preset's colors. */
function presetPreview(p: ThemePreset): string {
  const c = p.colors;
  const bars = [
    [10, 26, 18, 30, 1],
    [18, 34, 14, 22, 1],
    [26, 30, 12, 16, 0],
    [34, 24, 8, 12, 1],
    [42, 18, 6, 22, 0],
    [50, 26, 14, 30, 0],
    [58, 32, 18, 34, 1],
    [66, 22, 10, 26, 1],
  ];
  const candles = bars
    .map(([x, o, h, cl, up]) => {
      const col = up ? c.up : c.down;
      const top = Math.min(o, cl);
      return `<line x1="${x}" x2="${x}" y1="${h}" y2="${Math.max(o, cl) + 4}" stroke="${col}"/><rect x="${x - 2.5}" y="${top}" width="5" height="${Math.max(2, Math.abs(o - cl))}" fill="${col}"/>`;
    })
    .join("");
  return `<svg class="theme-prev" viewBox="0 0 76 44" width="152" height="88"><rect width="76" height="44" fill="${c.background}"/><path d="M0 15H76M0 29H76M25 0V44M50 0V44" stroke="${c.grid}" stroke-width="0.6"/>${candles}<polyline points="6,30 18,26 30,22 42,18 54,20 66,16 74,14" fill="none" stroke="${c.line}" stroke-width="1"/><rect width="76" height="6" fill="${c.panel}"/></svg>`;
}
