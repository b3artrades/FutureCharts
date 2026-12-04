import { SYMBOLS, TIMEFRAMES, parseInterval } from "../data/symbols";
import type { FeedState, SymbolSpec, Timeframe } from "../data/types";

export interface ToolbarHandlers {
  onSymbol(symbol: string): void;
  onTimeframe(tfId: string): void;
}

/** Top bar: symbol search, timeframe buttons, feed badge. */
export class Toolbar {
  private readonly symbolBtn: HTMLButtonElement;
  private readonly tfGroup: HTMLDivElement;
  private readonly badge: HTMLSpanElement;
  private readonly status: HTMLSpanElement;
  private readonly picker: HTMLDivElement;
  private readonly search: HTMLInputElement;
  private readonly list: HTMLUListElement;
  private activeIndex = 0;
  private readonly tfBtn: HTMLButtonElement;
  private readonly tfMenu: HTMLDivElement;
  private customs: string[] = loadCustoms();
  private activeTf = "";

  constructor(
    root: HTMLElement,
    private readonly h: ToolbarHandlers,
    /** Extra controls placed after the timeframes (e.g. the layout picker). */
    extras: HTMLElement[] = [],
    /** Controls at the far right, after the data source badge (palette, settings). */
    trailing: HTMLElement[] = [],
  ) {
    root.innerHTML = "";
    this.symbolBtn = el("button", "tb-symbol") as HTMLButtonElement;
    this.symbolBtn.title = "Symbol search (or just start typing)";
    this.symbolBtn.addEventListener("click", () => this.openPicker(""));

    // Interval: one button ("2m ▾") opening a menu of every interval, custom ones included.
    this.tfGroup = el("div", "tb-tfs") as HTMLDivElement;
    this.tfBtn = el("button", "tb-tfbtn") as HTMLButtonElement;
    this.tfBtn.title = "Interval";
    this.tfGroup.append(this.tfBtn);
    this.tfMenu = el("div", "ct-menu tf-menu hidden") as HTMLDivElement;
    document.body.append(this.tfMenu);
    this.tfBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.tfMenu.classList.contains("hidden")) this.openTfMenu();
      else this.tfMenu.classList.add("hidden");
    });
    this.tfMenu.addEventListener("pointerdown", (e) => e.stopPropagation());
    window.addEventListener("pointerdown", () => this.tfMenu.classList.add("hidden"));
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.tfMenu.classList.add("hidden");
    });

    const spacer = el("div", "tb-spacer");
    this.badge = el("span", "tb-badge") as HTMLSpanElement;
    this.status = el("span", "tb-status") as HTMLSpanElement;
    const extraEls = extras.flatMap((x) => [el("span", "tb-sep"), x]);
    // Connection first, then symbol search: where the data comes from, then what you look at.
    root.append(this.badge, this.symbolBtn, el("span", "tb-sep"), this.tfGroup, ...extraEls, spacer, this.status, ...trailing);

    // Symbol picker
    this.picker = el("div", "picker hidden") as HTMLDivElement;
    const panel = el("div", "picker-panel");
    const title = el("div", "picker-title");
    title.textContent = "Symbol search";
    this.search = el("input", "picker-search") as HTMLInputElement;
    this.search.placeholder = "Search  (BTC, solana, MNQ...)";
    this.search.spellcheck = false;
    this.list = el("ul", "picker-list") as HTMLUListElement;
    panel.append(title, this.search, this.list);
    this.picker.append(panel);
    document.body.append(this.picker);

    this.picker.addEventListener("pointerdown", (e) => {
      if (e.target === this.picker) this.closePicker();
    });
    this.search.addEventListener("input", () => {
      this.activeIndex = 0;
      this.renderList();
    });
    this.search.addEventListener("keydown", (e) => {
      const items = this.matches().map((x) => x.s);
      if (e.key === "Escape") this.closePicker();
      else if (e.key === "ArrowDown") this.activeIndex = Math.min(items.length - 1, this.activeIndex + 1);
      else if (e.key === "ArrowUp") this.activeIndex = Math.max(0, this.activeIndex - 1);
      else if (e.key === "Enter" && items[this.activeIndex]) return void (e.preventDefault(), this.choose(items[this.activeIndex].symbol));
      else return;
      e.preventDefault();
      this.highlight(true);
    });

    // TradingView habit: typing anywhere opens symbol search.
    window.addEventListener("keydown", (e) => {
      if (!this.picker.classList.contains("hidden")) return;
      const tgt = e.target as HTMLElement | null;
      if (tgt && (tgt.tagName === "INPUT" || tgt.tagName === "SELECT" || tgt.tagName === "TEXTAREA" || tgt.isContentEditable || tgt.closest?.(".cs-panel"))) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector(".modal-backdrop:not(.hidden)")) return;
      if (/^[a-zA-Z]$/.test(e.key)) {
        e.preventDefault();
        this.openPicker(e.key.toUpperCase());
      }
    });
  }

  /** `intervalUsed` false (renko, tick...): the interval buttons are shown dimmed. */
  /** The data-source badge (opens the data source menu). */
  get badgeElement(): HTMLElement {
    return this.badge;
  }

  /** Symbols the current data source has (the picker lists only these). */
  private feedSymbols: string[] | undefined;

  setSymbols(list: string[] | undefined): void {
    this.feedSymbols = list;
  }

  private available(): SymbolSpec[] {
    const f = this.feedSymbols;
    return f ? SYMBOLS.filter((s) => f.includes(s.symbol)) : SYMBOLS;
  }

  update(spec: SymbolSpec, tf: Timeframe, source: "sample" | "live" | "replay", state: FeedState, intervalUsed = true, detail = "", progress = "", connection?: "realtime" | "delayed"): void {
    this.symbolBtn.innerHTML = `<span class="icon">⌕</span><b>${spec.symbol}</b>`;
    this.activeTf = tf.id;
    if (!TIMEFRAMES.some((t) => t.id === tf.id) && !this.customs.includes(tf.id) && parseInterval(tf.id)) {
      this.customs.push(tf.id);
      this.customs.sort((a, b) => parseInterval(a)!.seconds - parseInterval(b)!.seconds);
      saveCustoms(this.customs);
    }
    this.tfBtn.innerHTML = `<span>${intervalUsed ? (TIMEFRAMES.find((t) => t.id === tf.id)?.label ?? parseInterval(tf.id)?.label ?? tf.label) : "Interval"}</span><span class="caret">▾</span>`;
    this.tfGroup.classList.toggle("unused", !intervalUsed);
    this.tfBtn.title = intervalUsed ? "Interval" : "This chart type doesn't use the interval; picking one switches back to candles";
    // "Connection: Live - Realtime" (· 45% while past trades load), or "Connection: Offline".
    const live = source === "live" && connection;
    const text = live ? `Live - ${connection === "delayed" ? "Delayed" : "Realtime"}${progress ? ` · ${progress}` : ""}` : "Offline";
    this.badge.innerHTML = `<span class="dot ${live ? state : "closed"}"></span><span class="tb-conn-key">Connection:</span> ${text}`;
    this.badge.className = `tb-badge tb-conn ${live ? "live" : "offline"} clickable`;
    const what = source === "sample" ? "Sample data: synthetic prices for development, not real market data." : source === "replay" ? "Replaying recorded data." : "";
    this.badge.title = [what, detail, "Click to change the connection"].filter(Boolean).join("\n");
    // Live sources (crypto, stocks): connection words; CME data: market hours.
    const crypto = spec.kind === "crypto" || spec.kind === "stock";
    const label =
      source === "replay"
        ? state === "live"
          ? "Replaying"
          : "Replay paused"
        : crypto
          ? state === "live"
            ? `Live · ${spec.exchange}`
            : state === "loading"
              ? "Connecting…"
              : state === "error"
                ? "Reconnecting…"
                : "Disconnected"
          : state === "live"
            ? "Market open"
            : state === "closed"
              ? "Market closed"
              : state === "loading"
                ? "Loading…"
                : "Feed error";
    this.status.innerHTML = `<span class="dot ${state}"></span>${label}`;
    this.status.title = detail;
  }

  /** The interval menu: groups of standard intervals, then custom ones and a box to add one. */
  private openTfMenu(): void {
    const m = this.tfMenu;
    m.innerHTML = "";
    const groups: [string, (sec: number) => boolean][] = [
      ["Seconds", (x) => x < 60],
      ["Minutes", (x) => x >= 60 && x < 3600],
      ["Hours", (x) => x >= 3600 && x < 86400],
      ["Days", (x) => x >= 86400],
    ];
    const item = (tf: Timeframe, custom: boolean) => {
      const row = el("div", `tf-item${tf.id === this.activeTf ? " active" : ""}`);
      const name = el("span", "tf-item-label");
      name.textContent = tf.label;
      row.append(name);
      if (custom) {
        const rm = el("button", "tf-item-rm") as HTMLButtonElement;
        rm.textContent = "✕";
        rm.title = "Remove this custom interval";
        rm.addEventListener("click", (e) => {
          e.stopPropagation();
          this.customs = this.customs.filter((x) => x !== tf.id);
          saveCustoms(this.customs);
          this.openTfMenu();
        });
        row.append(rm);
      }
      row.addEventListener("click", () => {
        m.classList.add("hidden");
        this.h.onTimeframe(tf.id);
      });
      return row;
    };
    for (const [title, test] of groups) {
      const tfs = TIMEFRAMES.filter((t) => test(t.seconds));
      if (!tfs.length) continue;
      m.append(Object.assign(el("div", "ct-group"), { textContent: title }));
      const grid = el("div", "tf-grid");
      for (const t of tfs) grid.append(item(t, false));
      m.append(grid);
    }
    const customs = this.customs.map((id) => parseInterval(id)).filter((t): t is Timeframe => !!t);
    if (customs.length) {
      m.append(Object.assign(el("div", "ct-group"), { textContent: "Custom" }));
      const grid = el("div", "tf-grid");
      for (const t of customs) grid.append(item(t, true));
      m.append(grid);
    }
    // Add a custom interval.
    m.append(el("div", "ds-sep"));
    const row = el("div", "tf-add");
    const input = el("input", "custom-input") as HTMLInputElement;
    input.placeholder = "Custom: 45s, 7m, 3h…";
    input.spellcheck = false;
    const add = el("button", "btn primary") as HTMLButtonElement;
    add.textContent = "Add";
    const err = el("div", "custom-err");
    const submit = () => {
      const tf = parseInterval(input.value);
      if (!tf) {
        err.textContent = "Use a number and s, m, h or D (up to 7 days).";
        return;
      }
      if (!TIMEFRAMES.some((t) => t.id === tf.id) && !this.customs.includes(tf.id)) {
        this.customs.push(tf.id);
        this.customs.sort((a, b) => parseInterval(a)!.seconds - parseInterval(b)!.seconds);
        saveCustoms(this.customs);
      }
      m.classList.add("hidden");
      this.h.onTimeframe(tf.id);
    };
    add.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") submit();
      if (e.key === "Escape") m.classList.add("hidden");
    });
    row.append(input, add);
    m.append(row, err);
    const r = this.tfBtn.getBoundingClientRect();
    m.style.left = `${r.left}px`;
    m.style.top = `${r.bottom + 4}px`;
    m.classList.remove("hidden");
  }

  /**
   * What the list shows. Empty search: symbols picked recently, then the most
   * traded ones. Typing: matches, best first (exact, starts with, contains,
   * name contains), more traded first among equals.
   */
  private matches(): { s: SymbolSpec; section?: string }[] {
    const q = this.search.value.trim().toLowerCase();
    const all = this.available();
    const pop = (s: SymbolSpec) => s.rank ?? 1e9;
    if (!q) {
      const avail = new Map(all.map((s) => [s.symbol, s]));
      const recent = loadRecent().map((sym) => avail.get(sym)).filter((s): s is SymbolSpec => !!s).slice(0, RECENT_SHOWN);
      const seen = new Set(recent.map((s) => s.symbol));
      const popular = [...all].sort((a, b) => pop(a) - pop(b)).filter((s) => !seen.has(s.symbol)).slice(0, POPULAR_SHOWN);
      return [...recent.map((s, i) => ({ s, section: i ? undefined : "Recent" })), ...popular.map((s, i) => ({ s, section: i ? undefined : "Popular" }))];
    }
    // "BTC-USD", "BTC/USD", "BTC-PERP" -> "btc"; builder perps "xyz:GOLD-PERP" -> "gold".
    const base = (s: SymbolSpec) => s.symbol.toLowerCase().split(/[-/]/)[0].split(":").pop()!;
    const rank = (s: SymbolSpec) => {
      const sym = s.symbol.toLowerCase();
      if (sym === q) return 0;
      if (base(s) === q) return 1; // "btc" -> BTC-USD, BTC-EUR...
      if (sym.startsWith(q)) return 2;
      if (sym.includes(q)) return 3;
      if (s.description.toLowerCase().includes(q)) return 4;
      return -1;
    };
    return all
      .map((s) => ({ s, r: rank(s) }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r || pop(a.s) - pop(b.s))
      .slice(0, MAX_RESULTS)
      .map((x) => ({ s: x.s }));
  }

  openPicker(initial: string): void {
    this.picker.classList.remove("hidden");
    this.search.value = initial;
    this.activeIndex = 0;
    this.renderList();
    this.search.focus();
  }

  private closePicker(): void {
    this.picker.classList.add("hidden");
  }

  private choose(symbol: string): void {
    this.closePicker();
    rememberRecent(symbol);
    this.h.onSymbol(symbol);
  }

  private renderList(): void {
    const items = this.matches();
    this.list.innerHTML = "";
    if (!items.length) {
      const li = el("li", "empty");
      li.textContent = this.feedSymbols ? `No matches among this data source's ${this.feedSymbols.length} symbols.` : "No matches.";
      this.list.append(li);
      return;
    }
    items.forEach(({ s, section }, i) => {
      if (section) {
        const h = el("li", "section");
        h.textContent = section;
        this.list.append(h);
      }
      const li = el("li", i === this.activeIndex ? "item active" : "item");
      const b = el("b", "");
      b.textContent = s.symbol;
      const desc = el("span", "desc");
      desc.textContent = s.description;
      const exch = el("span", "exch");
      exch.textContent = `${s.exchange} · ${s.kind === "stock" ? "stock" : s.contract === "perp" ? "perp" : s.contract === "future" || s.kind !== "crypto" ? "futures" : "spot"}`;
      li.append(b, desc, exch);
      li.addEventListener("click", () => this.choose(s.symbol));
      li.addEventListener("mousemove", () => {
        if (this.activeIndex !== i) {
          this.activeIndex = i;
          this.highlight(false);
        }
      });
      this.list.append(li);
    });
  }

  /** Moves the highlight without rebuilding the list. */
  private highlight(scroll: boolean): void {
    const rows = this.list.querySelectorAll<HTMLElement>("li.item");
    rows.forEach((r, i) => r.classList.toggle("active", i === this.activeIndex));
    if (scroll) rows[this.activeIndex]?.scrollIntoView({ block: "nearest" });
  }
}

const RECENT_KEY = "b3ar-charts:recent-symbols";
const RECENT_KEEP = 20;
const RECENT_SHOWN = 6;
const POPULAR_SHOWN = 10;
const MAX_RESULTS = 80;

/** Symbols picked in search, most recent first. */
function loadRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function rememberRecent(symbol: string): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([symbol, ...loadRecent().filter((s) => s !== symbol)].slice(0, RECENT_KEEP)));
  } catch {
    /* ignore */
  }
}

const CUSTOM_KEY = "b3ar-charts:custom-intervals";

function loadCustoms(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(CUSTOM_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && parseInterval(x)) : [];
  } catch {
    return [];
  }
}

function saveCustoms(list: string[]): void {
  try {
    localStorage.setItem(CUSTOM_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

function el(tag: string, cls: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}
