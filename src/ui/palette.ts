/**
 * Command palette (Ctrl+K): type to find any command — "add vwap", "go to 1m",
 * "layout 2x2", "theme terminal" — and press Enter. Commands come from the
 * keymap's actions plus lists built when the palette opens (indicators,
 * intervals, symbols, layouts...).
 */
import { keymap, showCombo } from "./keymap";

export interface Command {
  id: string;
  label: string;
  /** Shown on the right (category). */
  hint: string;
  /** Extra words that match. */
  keywords?: string;
  run(): void;
}

const RECENT_KEY = "b3ar-charts:palette-recent";
const MAX_SHOWN = 60;

const norm = (s: string) => s.toLowerCase().replace(/×/g, "x").replace(/[·:()]/g, " ");

export class CommandPalette {
  private readonly root: HTMLDivElement;
  private readonly input: HTMLInputElement;
  private readonly list: HTMLDivElement;
  private items: Command[] = [];
  private shown: Command[] = [];
  private sel = 0;
  private recent: string[] = [];

  constructor(private readonly source: () => Command[]) {
    this.root = document.createElement("div");
    this.root.className = "palette hidden";
    this.root.innerHTML = `<div class="palette-box"><input class="palette-input" type="text" spellcheck="false" placeholder="Type a command: add VWAP, go to 1m, layout 2x2, theme terminal…"><div class="palette-list"></div><div class="palette-foot">↑↓ to pick · Enter to run · Esc to close</div></div>`;
    document.body.append(this.root);
    this.input = this.root.querySelector(".palette-input")!;
    this.list = this.root.querySelector(".palette-list")!;
    try {
      this.recent = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]") as string[];
    } catch {
      this.recent = [];
    }
    this.root.addEventListener("pointerdown", (e) => {
      if (e.target === this.root) this.close();
    });
    this.input.addEventListener("input", () => {
      this.sel = 0;
      this.render();
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.close();
      else if (e.key === "ArrowDown") this.move(1);
      else if (e.key === "ArrowUp") this.move(-1);
      else if (e.key === "PageDown") this.move(8);
      else if (e.key === "PageUp") this.move(-8);
      else if (e.key === "Enter") this.runSel();
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    this.list.addEventListener("pointermove", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>(".palette-row");
      if (row && Number(row.dataset.i) !== this.sel) {
        this.sel = Number(row.dataset.i);
        this.paintSel();
      }
    });
    this.list.addEventListener("click", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>(".palette-row");
      if (row) {
        this.sel = Number(row.dataset.i);
        this.runSel();
      }
    });
  }

  get isOpen(): boolean {
    return !this.root.classList.contains("hidden");
  }

  open(text = ""): void {
    this.items = this.source();
    this.root.classList.remove("hidden");
    this.input.value = text;
    this.sel = 0;
    this.render();
    this.input.focus();
    this.input.select();
  }

  close(): void {
    this.root.classList.add("hidden");
    this.input.blur();
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  /** Commands that match `q`, best first (also used by tests). */
  match(q: string, items = this.items): Command[] {
    const words = norm(q).split(/\s+/).filter(Boolean);
    if (!words.length) {
      const rec = this.recent.map((id) => items.find((c) => c.id === id)).filter((c): c is Command => !!c);
      const rest = items.filter((c) => !rec.includes(c) && keymap.get(c.id));
      return [...rec, ...rest];
    }
    const scored: { c: Command; s: number }[] = [];
    for (const c of items) {
      const label = norm(c.label);
      const hay = `${label} ${norm(c.hint)} ${norm(c.keywords ?? "")}`;
      let s = 0;
      let ok = true;
      for (const w of words) {
        const at = hay.indexOf(w);
        if (at < 0) {
          ok = false;
          break;
        }
        const inLabel = label.indexOf(w);
        const wordStart = (str: string, i: number) => i === 0 || /\s|[-/]/.test(str[i - 1]);
        s += inLabel >= 0 ? (wordStart(label, inLabel) ? 10 : 5) : wordStart(hay, at) ? 3 : 1;
        if (inLabel >= 0 && label.length === w.length) s += 8;
        // Whole word match ("1m" shouldn't prefer "1mo").
        if (inLabel >= 0 && (inLabel + w.length === label.length || /\s/.test(label[inLabel + w.length]))) s += 4;
      }
      if (!ok) continue;
      // The words in this order, as typed ("add vwap" → "Add VWAP (session)" before "Add Anchored VWAP").
      const phrase = words.join(" ");
      const at = label.indexOf(phrase);
      if (words.length > 1 && at >= 0) s += at === 0 ? 16 : 12;
      const r = this.recent.indexOf(c.id);
      if (r >= 0) s += 6 - Math.min(5, r);
      s -= label.length / 200;
      scored.push({ c, s });
    }
    scored.sort((a, b) => b.s - a.s);
    return scored.map((x) => x.c);
  }

  private render(): void {
    this.shown = this.match(this.input.value).slice(0, MAX_SHOWN);
    if (!this.shown.length) {
      this.list.innerHTML = `<div class="palette-empty">No command matches.</div>`;
      return;
    }
    this.list.innerHTML = this.shown
      .map((c, i) => {
        const keys = keymap.keys(c.id);
        const key = keys.length ? `<kbd>${showCombo(keys[0])}</kbd>` : "";
        return `<div class="palette-row" data-i="${i}"><span class="palette-label">${esc(c.label)}</span>${key}<span class="palette-hint">${esc(c.hint)}</span></div>`;
      })
      .join("");
    this.paintSel();
  }

  private paintSel(): void {
    this.list.querySelectorAll(".palette-row").forEach((r, i) => r.classList.toggle("sel", i === this.sel));
    this.list.querySelector(".palette-row.sel")?.scrollIntoView({ block: "nearest" });
  }

  private move(d: number): void {
    if (!this.shown.length) return;
    this.sel = Math.max(0, Math.min(this.shown.length - 1, this.sel + d));
    this.paintSel();
  }

  private runSel(): void {
    const c = this.shown[this.sel];
    if (!c) return;
    this.close();
    this.recent = [c.id, ...this.recent.filter((x) => x !== c.id)].slice(0, 12);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(this.recent));
    } catch {
      /* ignore */
    }
    c.run();
  }
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
