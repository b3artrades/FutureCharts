/**
 * Data source switching and replay controls.
 *
 * - The badge at the right of the top bar opens a menu: sample data, or a
 *   replay of a folder of Databento MBO files (desktop app only).
 * - Opening a folder asks the Rust core to index any day without a cache
 *   (progress shown in a dialog), loads every day and starts in history mode
 *   (all data loaded).
 * - The replay bar (above the status bar) plays from the cursor at a chosen
 *   speed, pauses, and jumps to any time (slider, date box, start, end).
 */
import type { DataFeed } from "../data/feed";
import { ReplayFeed, parseDeepBook, parseReplayCache, type ReplayDay } from "../data/replayFeed";
import { dataSetting, hasDataKey, type DataProvider } from "./dataKeys";
import { BACKFILL_CHOICES, CATEGORIES, LiveFeed, VENUES, backfillHours, categoryOf, setBackfillHours, symbolsIn, venueLabel, type MarketCategory, type VenueInfo } from "../data/liveFeed";

interface DayInfo {
  file: string;
  cache: string;
  deep?: string;
  instrument_id: number;
  trades: number;
  volume: number;
  first_ts: number;
  last_ts: number;
}

interface Progress {
  file: string;
  index: number;
  count: number;
  phase: string;
  done: number;
}

const SOURCE_KEY = "b3ar-charts:data-source";
const SPEEDS = [1, 2, 5, 10, 30, 60, 300, 1800];

export const inDesktopApp = () => "__TAURI_INTERNALS__" in window;

export interface SavedSource {
  kind: "sample" | "replay" | "live";
  dir?: string;
  /** Live venue id ("coinbase"). */
  venue?: string;
  /** Menu category it was picked from (venues listed under several). */
  category?: MarketCategory;
}

export function loadSavedSource(): SavedSource {
  try {
    const v = JSON.parse(localStorage.getItem(SOURCE_KEY) ?? "null");
    if (v && (v.kind === "sample" || v.kind === "replay" || v.kind === "live")) return v;
  } catch {
    /* ignore */
  }
  return { kind: "sample" };
}

function saveSource(s: SavedSource): void {
  try {
    localStorage.setItem(SOURCE_KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

// ---------------------------------------------------------------- loading a folder

class ProgressDialog {
  private readonly root = h("div", "ds-modal");
  private readonly title = h("div", "ds-modal-title", "Opening replay data");
  private readonly line = h("div", "ds-modal-line", "Scanning the folder…");
  private readonly bar = h("div", "ds-modal-bar");
  private readonly fill = h("div", "ds-modal-fill");
  private readonly note = h("div", "ds-modal-note", "Each day is indexed once (about 20-40 s for a full weekday). After that, opening the folder is quick.");

  constructor() {
    this.bar.append(this.fill);
    const box = h("div", "ds-modal-box");
    box.append(this.title, this.line, this.bar, this.note);
    this.root.append(box);
    document.body.append(this.root);
  }

  update(p: Progress): void {
    this.line.textContent = `${p.file} (${p.index + 1} of ${p.count}): ${p.phase}`;
    this.fill.style.width = `${(((p.index + p.done) / p.count) * 100).toFixed(1)}%`;
  }

  text(t: string): void {
    this.line.textContent = t;
  }

  close(): void {
    this.root.remove();
  }
}

/** Asks for a folder (desktop app), indexes it and returns the parsed days. */
/** Asks for a folder of MBO files (null when cancelled). */
export async function pickReplayFolder(): Promise<string | null> {
  if (!inDesktopApp()) throw new Error("Replay needs the desktop app (it reads files on your computer).");
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ directory: true, title: "Folder with your Databento MBO files (.dbn.zst)" });
  return !picked || Array.isArray(picked) ? null : picked;
}

export async function openReplayFolder(dir?: string): Promise<{ dir: string; days: ReplayDay[] } | null> {
  if (!inDesktopApp()) throw new Error("Replay needs the desktop app (it reads files on your computer).");
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  if (!dir) {
    const picked = await pickReplayFolder();
    if (!picked) return null;
    dir = picked;
  }
  const dlg = new ProgressDialog();
  const unlisten = await listen<Progress>("replay-progress", (e) => dlg.update(e.payload));
  try {
    const infos = await invoke<DayInfo[]>("replay_open", { dir });
    const days: ReplayDay[] = [];
    for (const [i, d] of infos.entries()) {
      dlg.text(`Loading ${d.file} (${i + 1} of ${infos.length})`);
      const buf = await invoke<ArrayBuffer>("replay_load", { path: d.cache });
      const day = parseReplayCache(buf, d.file);
      if (d.deep) {
        try {
          day.deep = parseDeepBook(await invoke<ArrayBuffer>("replay_load", { path: d.deep }), d.file);
        } catch {
          // No deep book: the heatmap shows the top 20 levels only.
        }
      }
      days.push(day);
    }
    return { dir, days };
  } finally {
    unlisten();
    dlg.close();
  }
}

// ---------------------------------------------------------------- menu

export interface DataSourceHost {
  feed(): DataFeed;
  /** The active chart's symbol. */
  symbol(): string;
  useSample(): void;
  useReplay(dir?: string): Promise<void>;
  useLive(venue: string, category?: MarketCategory): void;
  /** Opens Settings → Data sources (API keys). */
  openDataKeys(): void;
}

interface SourceOption {
  label: string;
  /** One short line: "L2 · Crypto spot". */
  note: string;
  /** The longer description, as a tooltip. */
  title?: string;
  active: boolean;
  planned?: boolean;
  disabled?: boolean;
  /** Uses the user's own key: shows a button to Settings → Data sources. */
  key?: { provider: DataProvider; set: boolean };
  run?: () => void;
}

/** A replay here, or the primary window's replay seen from another window. */
const isReplay = (f: DataFeed) => f instanceof ReplayFeed || (f as { replay?: unknown }).replay === true;

/** Depth a venue streams; Databento's, Rithmic's and Ironbeam's follow the order book picked in Settings. */
function depthOf(v: VenueInfo): string {
  if (v.id === "rithmic" || v.id === "ironbeam") return dataSetting(v.id, "depth") === "l1" ? "L1" : "L2";
  if (v.id !== "databento") return v.depth;
  const d = dataSetting("databento", "depth");
  return d === "mbp-10" ? "L2" : d === "mbp-1" ? "L1" : "L3";
}

/**
 * The Connection menu (from the badge at the far left of the top bar): the current
 * connection's details, then instrument categories, each opening its sources.
 */
export class DataSourceMenu {
  private readonly menu = h("div", "ct-menu ds-menu hidden");
  private readonly sub = h("div", "ct-menu ds-menu ds-sub hidden");
  private openCat: MarketCategory | null = null;

  constructor(
    private readonly anchor: HTMLElement,
    private readonly host: DataSourceHost,
  ) {
    anchor.classList.add("clickable");
    anchor.title = "Connection";
    document.body.append(this.menu, this.sub);
    anchor.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.menu.classList.contains("hidden")) this.show();
      else this.hide();
    });
    document.addEventListener("mousedown", (e) => {
      const t = e.target as Node;
      if (!this.menu.contains(t) && !this.sub.contains(t) && !anchor.contains(t)) this.hide();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !this.menu.classList.contains("hidden")) this.hide();
    });
  }

  private show(): void {
    this.menu.innerHTML = "";
    this.openCat = null;
    this.sub.classList.add("hidden");
    const cur = this.host.feed();
    this.menu.append(h("div", "ct-group", "Connection"));
    this.menu.append(this.details(cur));
    this.menu.append(h("div", "ds-sep"));
    for (const cat of CATEGORIES) {
      const n = this.options(cat).filter((o) => !o.planned).length;
      const row = h("div", `ds-cat${n ? "" : " empty"}`);
      row.dataset.cat = cat;
      const active = activeCategory(cur, this.host.symbol()) === cat;
      row.append(h("span", "ds-cat-label", cat), h("span", "ds-cat-count", active ? "●" : n ? String(n) : ""), h("span", "ds-cat-arrow", "›"));
      const open = () => this.openSub(cat, row);
      row.addEventListener("click", (e) => (e.stopPropagation(), open()));
      row.addEventListener("mouseenter", open);
      this.menu.append(row);
    }
    const r = this.anchor.getBoundingClientRect();
    this.menu.style.top = `${r.bottom + 4}px`;
    this.menu.style.left = `${r.left}px`;
    this.menu.style.right = "auto";
    this.menu.classList.remove("hidden");
  }

  /** The current connection: source, state and what it's doing. */
  private details(cur: DataFeed): HTMLElement {
    const box = h("div", "ds-details");
    const line = (cls: string, text: string) => box.append(h("div", cls, text));
    const head = h("div", "ds-details-head");
    const live = cur instanceof LiveFeed ? cur : null;
    const st = cur.state(cur.symbols?.[0] ?? "");
    head.append(h("span", `dot ${live ? st : "closed"}`), h("span", "", live ? venueLabel(live.venue) : isReplay(cur) ? "Replay" : "Sample data"));
    box.append(head);
    if (live) {
      const states: Record<string, string> = { live: "Connected", loading: "Connecting…", error: "Reconnecting…", closed: "Disconnected" };
      line("ds-details-line", `${states[st] ?? st} · ${activeCategory(cur, this.host.symbol())} · ${live.symbols.length} symbols`);
      const why = live.stateDetail(live.symbols[0] ?? "");
      if (why) line("ds-details-note", why);
      line("ds-details-note", live.venue.pastTrades === false ? "Orderflow data backfill: none (trades seen live are kept 14 days)" : `Orderflow data backfill: ${fmtHours(backfillHours())}`);
      const btn = h("button", "ds-details-btn", "Disconnect");
      btn.title = "Close the connection and go offline (sample data)";
      btn.addEventListener("click", () => (this.hide(), this.host.useSample()));
      box.append(btn);
    } else if (isReplay(cur)) {
      line("ds-details-line", "Offline · replaying recorded CME data");
      line("ds-details-note", cur.name.replace(/^Replay: /, ""));
    } else {
      line("ds-details-line", "Offline · synthetic CME prices for development");
      line("ds-details-note", "Pick a category below to connect.");
    }
    return box;
  }

  /** Sources in a category. `planned`: shown greyed with what's coming. */
  private options(cat: MarketCategory): SourceOption[] {
    const cur = this.host.feed();
    const desk = inDesktopApp();
    const out: SourceOption[] = [];
    // CME sources lead the futures list.
    const list = VENUES.filter((x) => x.categories.includes(cat)).sort((a, b) => Number(b.session === "cme") - Number(a.session === "cme"));
    for (const v of list) {
      const n = v.categories.length > 1 ? symbolsIn(v, cat).length : v.symbols.length;
      const count = n > 10 ? ` · ${n} ${cat === "Crypto" ? "pairs" : cat === "Futures" ? "contracts" : cat === "Equities" ? "stocks and ETFs" : "markets"}` : "";
      const active = cur instanceof LiveFeed && cur.venue.id === v.id && activeCategory(cur, this.host.symbol()) === cat;
      out.push({
        label: venueLabel(v),
        note: desk ? `${depthOf(v)} · ${v.markets[cat] ?? cat}` : "Desktop app only",
        title: `${v.note}${count}`,
        active,
        disabled: !desk,
        key: v.key ? { provider: v.key, set: hasDataKey(v.key) } : undefined,
        run: () => this.host.useLive(v.id, cat),
      });
    }
    if (cat === "Futures") {
      out.push({ label: "Sample data (Offline)", note: "L3 · Synthetic CME futures", title: "Synthetic CME prices for development, not real market data", active: !(cur instanceof LiveFeed) && !(isReplay(cur)), run: () => this.host.useSample() });
      const saved = loadSavedSource();
      if (saved.dir) out.push({ label: "Replay: last folder (Offline)", note: "L3 · CME futures from your files", title: saved.dir, active: isReplay(cur), disabled: !desk, run: () => void this.host.useReplay(saved.dir) });
      out.push({ label: "Replay Databento files… (Offline)", note: desk ? "L3 · CME futures from your files" : "Desktop app only", title: "Pick a folder of Databento MBO .dbn.zst files", active: false, disabled: !desk, run: () => void this.host.useReplay() });
    }
    return out;
  }

  private openSub(cat: MarketCategory, row: HTMLElement): void {
    if (this.openCat === cat && !this.sub.classList.contains("hidden")) return;
    this.openCat = cat;
    for (const r of this.menu.querySelectorAll(".ds-cat")) r.classList.toggle("open", r === row);
    this.sub.innerHTML = "";
    this.sub.append(h("div", "ct-group", cat));
    const opts = this.options(cat);
    for (const o of opts) {
      const item = h("div", `ds-item${o.active ? " active" : ""}${o.disabled || o.planned ? " disabled" : ""}${o.planned ? " planned" : ""}`);
      if (o.title) item.title = o.title;
      const head = h("div", "ds-item-head");
      head.append(h("div", "ds-item-label", o.label));
      if (o.key && !o.disabled) {
        const kb = h("button", `ds-key-btn${o.key.set ? " set" : ""}`, o.key.set ? "API Key Set" : "Requires API Key");
        kb.title = "Settings → Data sources";
        kb.addEventListener("click", (e) => (e.stopPropagation(), this.hide(), this.host.openDataKeys()));
        head.append(kb);
      }
      item.append(head, h("div", "ds-item-note", o.note));
      if (o.run && !o.disabled && !o.planned) item.addEventListener("click", () => (this.hide(), o.run!()));
      this.sub.append(item);
    }
    if (VENUES.some((v) => v.categories.includes(cat) && v.pastTrades !== false)) {
      // How many hours of past trades load for footprint history (live venues that serve them).
      this.sub.append(h("div", "ds-sep"));
      const bf = h("div", "ds-choice");
      bf.append(h("span", "ds-choice-label", "Orderflow Data Backfill"));
      const curHours = backfillHours();
      for (const hrs of BACKFILL_CHOICES) {
        const b = h("button", `ds-choice-btn${hrs === curHours ? " active" : ""}`, fmtHours(hrs));
        b.title = `Load the last ${hrs < 48 ? `${hrs} hours` : `${hrs / 24} days`} of trades when a live symbol opens (only what isn't on disk yet is downloaded). Applies to symbols opened from now on.`;
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          setBackfillHours(hrs);
          for (const x of bf.querySelectorAll(".ds-choice-btn")) x.classList.toggle("active", x === b);
        });
        bf.append(b);
      }
      this.sub.append(bf);
    }
    const m = this.menu.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    this.sub.style.left = `${m.right + 2}px`;
    this.sub.style.top = `${Math.max(4, Math.min(r.top - 6, window.innerHeight - 40 - opts.length * 52))}px`;
    this.sub.style.right = "auto";
    this.sub.classList.remove("hidden");
  }

  private hide(): void {
    this.menu.classList.add("hidden");
    this.sub.classList.add("hidden");
    this.openCat = null;
  }
}

const fmtHours = (h: number) => (h < 48 ? `${h}h` : `${h / 24} days`);

/** Category of the current source: the chart's symbol decides for live venues (sample data and replays are CME futures). */
function activeCategory(f: DataFeed, symbol: string): MarketCategory {
  if (!(f instanceof LiveFeed)) return "Futures";
  const spec = f.venue.symbols.find((s) => s.symbol === symbol);
  return spec ? categoryOf(spec) : f.venue.categories[0];
}

export function rememberSource(s: SavedSource): void {
  saveSource(s);
}

// ---------------------------------------------------------------- replay bar

/** Formats unix seconds in a time zone: "Mon Nov 23 09:31:05". */
function fmtTime(t: number, tz: string): string {
  const d = new Date(t * 1000);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const g = (k: string) => parts.find((p) => p.type === k)?.value ?? "";
  return `${g("weekday")} ${g("month")} ${g("day")} ${g("hour")}:${g("minute")}:${g("second")}`;
}

/** "2026-11-23T09:30" in a time zone -> unix seconds. */
function parseLocal(text: string, tz: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(text);
  if (!m) return NaN;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000;
  // Offset of the zone at that moment.
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(guess * 1000));
  const g = (k: string) => Number(parts.find((p) => p.type === k)?.value);
  const shown = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute")) / 1000;
  return guess - (shown - guess);
}

function toLocalInput(t: number, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t * 1000));
  const g = (k: string) => parts.find((p) => p.type === k)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")}T${g("hour")}:${g("minute")}`;
}

/** What the replay bar drives: the replay itself (primary window) or the primary's, from another window. */
export interface ReplayControl {
  readonly start: number;
  readonly end: number;
  readonly cursor: number;
  readonly playing: boolean;
  readonly speed: number;
  readonly atEnd: boolean;
  play(): void;
  pause(): void;
  setSpeed(x: number): void;
  onCursor(cb: () => void): () => void;
}

export class ReplayBar {
  private readonly root = h("div", "replaybar hidden");
  private readonly playBtn = h("button", "rb-btn rb-play", "▶");
  private readonly speedSel = h("select", "rb-speed");
  private readonly slider = h("input", "rb-slider");
  private readonly timeLbl = h("span", "rb-time");
  private readonly dateIn = h("input", "rb-date");
  private feed: ReplayControl | null = null;
  private unsub: (() => void) | null = null;
  private dragging = false;

  constructor(
    before: HTMLElement,
    private readonly tz: () => string,
    /** Builds a new replay feed at `cursor` (keeping speed / playing). */
    private readonly seek: (cursor: number) => void,
    private readonly exit: () => void,
  ) {
    const label = h("span", "rb-label", "REPLAY");
    const startBtn = h("button", "rb-btn", "⏮");
    startBtn.title = "Go to the start of the data";
    const endBtn = h("button", "rb-btn", "⏭");
    endBtn.title = "Go to the end (all data loaded)";
    this.playBtn.title = "Play / pause (Space)";
    for (const s of SPEEDS) {
      const o = h("option", "", `${s}×`);
      o.value = String(s);
      this.speedSel.append(o);
    }
    this.speedSel.title = "Replay speed";
    this.slider.type = "range";
    this.slider.min = "0";
    this.slider.max = "1000";
    this.dateIn.type = "datetime-local";
    this.dateIn.title = "Jump to a time (chart time zone)";
    const goBtn = h("button", "rb-btn rb-go", "Go");
    const closeBtn = h("button", "rb-btn", "✕");
    closeBtn.title = "Leave the replay (back to sample data)";
    this.root.append(label, startBtn, this.playBtn, this.speedSel, this.slider, this.timeLbl, this.dateIn, goBtn, endBtn, closeBtn);
    before.parentElement!.insertBefore(this.root, before);

    this.playBtn.addEventListener("click", () => this.toggle());
    this.speedSel.addEventListener("change", () => this.feed?.setSpeed(Number(this.speedSel.value)));
    startBtn.addEventListener("click", () => this.feed && this.seek(this.feed.start));
    endBtn.addEventListener("click", () => this.feed && this.seek(this.feed.end + 1));
    goBtn.addEventListener("click", () => {
      const t = parseLocal(this.dateIn.value, this.tz());
      if (t === t) this.seek(t);
    });
    closeBtn.addEventListener("click", () => this.exit());
    this.slider.addEventListener("input", () => {
      this.dragging = true;
      if (this.feed) this.timeLbl.textContent = fmtTime(this.sliderTime(), this.tz());
    });
    this.slider.addEventListener("change", () => {
      this.dragging = false;
      if (this.feed) this.seek(this.sliderTime());
    });
    document.addEventListener("keydown", (e) => {
      if (!this.feed || e.key !== " ") return;
      const tgt = e.target as HTMLElement | null;
      if (tgt && (tgt.tagName === "INPUT" || tgt.tagName === "SELECT" || tgt.tagName === "TEXTAREA" || tgt.isContentEditable)) return;
      e.preventDefault();
      this.toggle();
    });
  }

  private sliderTime(): number {
    const f = this.feed!;
    return f.start + (Number(this.slider.value) / 1000) * (f.end - f.start);
  }

  private toggle(): void {
    const f = this.feed;
    if (!f) return;
    if (f.playing) f.pause();
    else f.play();
  }

  attach(ctl: ReplayControl | null): void {
    this.unsub?.();
    this.unsub = null;
    this.feed = ctl;
    this.root.classList.toggle("hidden", !this.feed);
    if (!this.feed) return;
    this.speedSel.value = String(this.feed.speed);
    this.unsub = this.feed.onCursor(() => this.refresh());
    this.refresh();
  }

  refresh(): void {
    const f = this.feed;
    if (!f) return;
    this.playBtn.textContent = f.playing ? "⏸" : "▶";
    this.playBtn.disabled = f.atEnd;
    const t = Math.min(f.cursor, f.end);
    if (!this.dragging) this.slider.value = String(Math.round(((t - f.start) / Math.max(1, f.end - f.start)) * 1000));
    this.timeLbl.textContent = f.atEnd ? `${fmtTime(f.end, this.tz())} · end of data` : fmtTime(t, this.tz());
    if (document.activeElement !== this.dateIn) this.dateIn.value = toLocalInput(t, this.tz());
  }
}
