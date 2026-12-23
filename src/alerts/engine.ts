/**
 * The alert engine: keeps every enabled rule checked, fires it, and says when it can't.
 *
 * Rules are checked from the data itself, not from charts: each symbol and timeframe a rule
 * watches gets its own live series (shared with charts through the series hub), its own
 * indicators, and the trade tape when it needs one. So alerts work whatever layout tab is open
 * or whether a chart shows that symbol at all.
 *
 * Health: a rule is fine while it is being checked on live data. When it can't be (data source
 * down, an indicator failing, a drawing deleted) for a minute, a notification says so; another
 * one says when it's back, with the time that may have been missed.
 */
import type { BarSeries } from "../data/barSeries";
import type { DataFeed } from "../data/feed";
import type { SeriesHub } from "../data/seriesHub";
import { findSymbol, findTimeframe } from "../data/symbols";
import type { SymbolTrades } from "../data/tradeTape";
import { scaledSize } from "../data/tradeTape";
import type { SymbolSpec, Timeframe } from "../data/types";
import type { Drawing } from "../drawings/types";
import { IndicatorEngine, type Instance } from "../indicators/engine";
import { findIndicator } from "../indicators/registry";
import type { Inputs } from "../indicators/types";
import { Rows, footprintFor, mergeRows } from "../orderflow/footprint";
import { SCRIPT_PREFIX, scripts } from "../chartscript/scripts";
import { decimalsFor } from "../chart/priceScale";
import { check, type Reader, type Sample, type Shape } from "./evaluate";
import { inSession, leaves, loadAlerts, newId, operandLabel, renderTemplate, saveAlerts, whenSummary, type AlertEvent, type AlertRule, type Operand } from "./model";

export interface RuleStatus {
  state: "ok" | "waiting" | "error" | "feed" | "paused" | "ended";
  text: string;
  /** When it entered this state (ms). */
  since: number;
}

export interface EngineHost {
  hub(): SeriesHub;
  feed(): DataFeed;
  tz(): string;
  drawing(symbol: string, id: string): Drawing | undefined;
  /** A system notification (Windows toast). */
  notify(title: string, body: string): void;
}

/** Drawings alerts can follow, and how they're read. */
export const ALERT_DRAWINGS: Record<string, "line" | "band" | "levels"> = {
  hline: "line",
  hray: "line",
  trendline: "line",
  ray: "line",
  extended: "line",
  infoline: "line",
  trendangle: "line",
  parallelchannel: "band",
  rectangle: "band",
  fibretracement: "levels",
};

const DEFAULT_EXTEND: Record<string, [boolean, boolean]> = { ray: [false, true], extended: [true, true] };
const FIB_LEVELS = "0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618, 3.618, 4.236";
/** A rule that can't be checked for this long gets a notification. */
const OUTAGE_NOTIFY_MS = 60_000;

interface Watch {
  key: string;
  symbol: string;
  tf: Timeframe;
  spec: SymbolSpec;
  series: BarSeries | null;
  engine: IndicatorEngine;
  /** Indicator instances by indicatorKey. */
  inst: Map<string, Instance>;
  trades: SymbolTrades | null;
  tradeIdx: number;
  /** Largest print since the last check (live checks). */
  bigTrade: number;
  unsub: (() => void) | null;
  unsubTrades: (() => void) | null;
  error: string | null;
  pending: ReturnType<typeof setTimeout> | null;
}

interface Runtime {
  memory: Map<string, Sample>;
  /** Bars when last checked (bar-close rules check when this grows). */
  lastLen: number;
  firedBar: number;
  firedAt: number;
  /** alert() calls already fired ("barTime|message"). */
  seen: Set<string>;
  checked: boolean;
}

const indicatorKey = (id: string, inputs: Inputs) => `${id}|${JSON.stringify(inputs)}`;
const watchKey = (symbol: string, tf: string) => `${symbol}|${tf}`;

export class AlertEngine {
  rules: AlertRule[];
  log: AlertEvent[];
  private readonly watches = new Map<string, Watch>();
  private readonly runtime = new Map<string, Runtime>();
  private readonly statuses = new Map<string, RuleStatus>();
  private readonly changeListeners = new Set<() => void>();
  private readonly fireListeners = new Set<(r: AlertRule, e: AlertEvent) => void>();
  /** Rules down for long enough to have been reported, with when the outage started. */
  private readonly reported = new Map<string, number>();
  private readonly rows = new Rows();
  private timer: ReturnType<typeof setInterval> | null = null;
  /**
   * Checking rules. Only one window checks (the primary); the others edit and show the same
   * rules (saved in localStorage) and show the checking window's statuses (`setStatuses`).
   */
  private running = false;

  constructor(private readonly host: EngineHost) {
    const d = loadAlerts();
    this.rules = d.rules;
    this.log = d.log;
  }

  get checking(): boolean {
    return this.running;
  }

  /** Starts checking (after the data source is ready). */
  start(): void {
    this.running = true;
    this.sync();
    this.timer ??= setInterval(() => this.everySecond(), 1000);
    keepAwake();
  }

  onChange(fn: () => void): () => void {
    this.changeListeners.add(fn);
    return () => this.changeListeners.delete(fn);
  }

  onFire(fn: (r: AlertRule, e: AlertEvent) => void): () => void {
    this.fireListeners.add(fn);
    return () => this.fireListeners.delete(fn);
  }

  private changed(): void {
    saveAlerts({ rules: this.rules, log: this.log });
    for (const fn of this.changeListeners) fn();
  }

  /**
   * Another window changed the saved rules or log: take them, keeping the checks of rules
   * that didn't change.
   */
  reload(): void {
    const d = loadAlerts();
    const before = new Map(this.rules.map((r) => [r.id, JSON.stringify(r)]));
    for (const r of d.rules) {
      if (before.get(r.id) === JSON.stringify(r)) continue;
      this.runtime.delete(r.id);
      this.statuses.delete(r.id);
      this.reported.delete(r.id);
    }
    const now = new Set(d.rules.map((r) => r.id));
    for (const id of before.keys())
      if (!now.has(id)) {
        this.runtime.delete(id);
        this.statuses.delete(id);
        this.reported.delete(id);
      }
    this.rules = d.rules;
    this.log = d.log;
    this.sync();
  }

  /** Every rule's status (the checking window sends them to the others). */
  statusSnapshot(): Record<string, RuleStatus> {
    return Object.fromEntries(this.statuses);
  }

  /** Statuses from the window that checks (this one doesn't). */
  setStatuses(all: Record<string, RuleStatus>): void {
    if (this.running) return;
    if (JSON.stringify(Object.fromEntries(this.statuses)) === JSON.stringify(all)) return;
    this.statuses.clear();
    for (const [k, v] of Object.entries(all)) this.statuses.set(k, v);
    for (const fn of this.changeListeners) fn();
  }

  status(id: string): RuleStatus {
    return this.statuses.get(id) ?? { state: "waiting", text: "Starting…", since: Date.now() };
  }

  get(id: string): AlertRule | undefined {
    return this.rules.find((r) => r.id === id);
  }

  /** Adds or replaces a rule (editing starts its checks afresh). */
  upsert(rule: AlertRule): void {
    const k = this.rules.findIndex((r) => r.id === rule.id);
    if (!rule.name.trim()) rule.name = autoName(rule);
    if (k >= 0) this.rules[k] = rule;
    else this.rules.unshift(rule);
    this.runtime.delete(rule.id);
    this.statuses.delete(rule.id);
    this.reported.delete(rule.id);
    this.changed();
    this.sync();
  }

  remove(id: string): AlertRule | undefined {
    const r = this.get(id);
    this.rules = this.rules.filter((x) => x.id !== id);
    this.runtime.delete(id);
    this.statuses.delete(id);
    this.reported.delete(id);
    this.changed();
    this.sync();
    return r;
  }

  setEnabled(id: string, on: boolean): void {
    const r = this.get(id);
    if (!r) return;
    r.enabled = on;
    if (on) delete r.ended;
    this.runtime.delete(id);
    this.changed();
    this.sync();
  }

  clearLog(): void {
    this.log = [];
    this.changed();
  }

  /** Puts cleared log entries back (Undo), after anything that fired since. */
  restoreLog(events: AlertEvent[]): void {
    const have = new Set(this.log.map((e) => e.id));
    this.log = this.log.concat(events.filter((e) => !have.has(e.id)));
    this.changed();
  }

  /** The data source changed: every watch starts over on the new one. */
  resetData(): void {
    for (const w of this.watches.values()) this.dropWatch(w);
    this.watches.clear();
    this.runtime.clear();
    this.sync();
  }

  // ---------------------------------------------------------------- watches

  /** Opens watches the enabled rules need, closes the rest, and sets up their indicators. */
  private sync(): void {
    // Not the checking window: only show the change.
    if (!this.running) {
      for (const fn of this.changeListeners) fn();
      return;
    }
    const need = new Map<string, AlertRule[]>();
    for (const r of this.rules) {
      if (!r.enabled) {
        this.statuses.set(r.id, { state: r.ended ? "ended" : "paused", text: r.ended ?? "Paused", since: Date.now() });
        continue;
      }
      const k = watchKey(r.symbol, r.tf);
      (need.get(k) ?? need.set(k, []).get(k)!).push(r);
    }
    for (const [k, w] of this.watches) {
      if (!need.has(k)) {
        this.dropWatch(w);
        this.watches.delete(k);
      }
    }
    for (const [k, rules] of need) {
      let w = this.watches.get(k);
      if (!w) {
        const created = this.openWatch(rules[0].symbol, rules[0].tf);
        if (!created) {
          for (const r of rules) this.setStatus(r.id, "error", `${rules[0].symbol} ${rules[0].tf} isn't available from this data source`);
          continue;
        }
        w = created;
        this.watches.set(k, w);
      }
      this.syncIndicators(w, rules);
    }
    for (const fn of this.changeListeners) fn();
  }

  private openWatch(symbol: string, tfId: string): Watch | null {
    const spec = findSymbol(symbol);
    const tf = findTimeframe(tfId);
    const feed = this.host.feed();
    if (!spec || !tf || (feed.symbols && !feed.symbols.includes(symbol))) return null;
    const hub = this.host.hub();
    const w: Watch = {
      key: watchKey(symbol, tfId),
      symbol,
      tf,
      spec,
      series: null,
      engine: null as unknown as IndicatorEngine,
      inst: new Map(),
      trades: null,
      tradeIdx: 0,
      bigTrade: 0,
      unsub: null,
      unsubTrades: null,
      error: null,
      pending: null,
    };
    w.engine = new IndicatorEngine((s, k) => hub.get(s, k), () => this.schedule(w, false));
    void (async () => {
      try {
        const series = await hub.get(symbol, tf.id);
        if (this.watches.get(w.key) !== w) return;
        w.series = series;
        if (feed.getTrades) {
          try {
            w.trades = await feed.getTrades(symbol);
            w.tradeIdx = w.trades.tape.length;
            w.engine.setTrades(w.trades);
            if (feed.subscribeTrades) w.unsubTrades = feed.subscribeTrades(symbol, () => this.onTrades(w));
          } catch {
            w.trades = null;
          }
        }
        w.engine.setContext(series, spec, tf, this.host.tz());
        w.engine.setVisible(Math.max(0, series.length - 300), series.length - 1);
        w.unsub = hub.subscribe(symbol, tf.id, (u) => {
          w.engine.onData(u.appended);
          this.schedule(w, u.appended);
        });
        this.schedule(w, false);
      } catch (e) {
        w.error = `Couldn't load ${symbol} ${tf.label}: ${e instanceof Error ? e.message : String(e)}`;
        this.schedule(w, false);
      }
    })();
    return w;
  }

  private dropWatch(w: Watch): void {
    w.unsub?.();
    w.unsubTrades?.();
    if (w.pending) clearTimeout(w.pending);
    w.engine.dispose();
  }

  /** Adds the indicators the watch's rules read, removes ones no rule reads anymore. */
  private syncIndicators(w: Watch, rules: AlertRule[]): void {
    const want = new Map<string, { id: string; inputs: Inputs }>();
    for (const r of rules) {
      if (r.when.kind === "script") want.set(indicatorKey(SCRIPT_PREFIX + r.when.scriptId, r.when.inputs), { id: SCRIPT_PREFIX + r.when.scriptId, inputs: r.when.inputs });
      for (const l of leaves(r.when))
        for (const o of [l.left, l.right, l.lower, l.upper]) if (o?.kind === "indicator" && o.indicator) want.set(indicatorKey(o.indicator.id, o.indicator.inputs), { id: o.indicator.id, inputs: o.indicator.inputs });
    }
    for (const [k, inst] of w.inst) {
      if (!want.has(k)) {
        w.engine.remove(inst.uid);
        w.inst.delete(k);
      }
    }
    for (const [k, v] of want) {
      if (w.inst.has(k)) continue;
      const def = findIndicator(v.id);
      if (!def) continue;
      w.inst.set(k, w.engine.add(def, { inputs: v.inputs }));
    }
  }

  private onTrades(w: Watch): void {
    const t = w.trades;
    if (!t) return;
    const tape = t.tape;
    for (let k = w.tradeIdx; k < tape.length; k++) w.bigTrade = Math.max(w.bigTrade, scaledSize(tape.size[k], t.sizeScale));
    w.tradeIdx = tape.length;
    this.schedule(w, false);
  }

  /** Checks soon (several updates in a burst make one check; a new bar checks at once). */
  private schedule(w: Watch, appended: boolean): void {
    if (appended) {
      if (w.pending) clearTimeout(w.pending);
      w.pending = null;
      this.checkWatch(w);
      return;
    }
    w.pending ??= setTimeout(() => {
      w.pending = null;
      this.checkWatch(w);
    }, 50);
  }

  // ---------------------------------------------------------------- reading data

  private reader(w: Watch, live: boolean): Reader {
    const s = w.series!;
    const n = s.length;
    return {
      num: (o, i) => this.num(w, o, i, live && i === n - 1),
      shape: (o, i) => this.shape(w, o, i),
    };
  }

  private num(w: Watch, o: Operand, i: number, liveBar: boolean): number {
    const s = w.series!;
    if (o.kind === "value") return o.value ?? NaN;
    if (i < 0 || i >= s.length) return NaN;
    switch (o.kind) {
      case "close":
        return s.close[i];
      case "open":
        return s.open[i];
      case "high":
        return s.high[i];
      case "low":
        return s.low[i];
      case "volume":
        return s.volume[i];
      case "buyVolume":
        return s.deltaKnown(i) ? s.buyVolume[i] : NaN;
      case "sellVolume":
        return s.deltaKnown(i) ? s.volume[i] - s.buyVolume[i] : NaN;
      case "delta":
        return s.deltaKnown(i) ? 2 * s.buyVolume[i] - s.volume[i] : NaN;
      case "largestTrade":
        return liveBar ? w.bigTrade : this.largestIn(w, i);
      case "stackedBuy":
      case "stackedSell":
        return this.stacked(w, i, o.kind === "stackedBuy", o.ratio ?? 3);
      case "indicator": {
        if (!o.indicator) return NaN;
        const inst = w.inst.get(indicatorKey(o.indicator.id, o.indicator.inputs));
        const v = inst?.out?.plots?.[o.indicator.plot]?.[i];
        return v === undefined ? NaN : v;
      }
      case "drawing": {
        const sh = this.shape(w, o, i);
        return sh?.kind === "line" ? sh.price : NaN;
      }
    }
    return NaN;
  }

  /** The largest print inside bar i (closed bars), from the trade tape. */
  private largestIn(w: Watch, i: number): number {
    const t = w.trades;
    const s = w.series!;
    if (!t) return NaN;
    const from = s.time[i];
    const to = i + 1 < s.length ? s.time[i + 1] : from + w.tf.seconds;
    const tape = t.tape;
    let best = 0;
    // Walk back from the end: bars that just closed are near it.
    for (let k = tape.length - 1; k >= 0; k--) {
      const tt = tape.time[k];
      if (tt < from) break;
      if (tt < to) best = Math.max(best, scaledSize(tape.size[k], t.sizeScale));
    }
    return best;
  }

  /** The longest run of diagonal imbalances in bar i (buy: ask at a price vs bid one tick lower). */
  private stacked(w: Watch, i: number, buySide: boolean, ratio: number): number {
    if (!w.trades || !w.series) return NaN;
    const fp = footprintFor(w.series, w.trades, w.tf.seconds);
    const r = this.rows;
    if (!mergeRows(fp, i, 1, r)) return NaN;
    let best = 0;
    let run = 0;
    for (let j = 0; j < r.n; j++) {
      const hit = buySide ? j > 0 && r.buy[j] > 0 && r.buy[j] >= ratio * r.sell[j - 1] : j + 1 < r.n && r.sell[j] > 0 && r.sell[j] >= ratio * r.buy[j + 1];
      run = hit ? run + 1 : 0;
      best = Math.max(best, run);
    }
    return best;
  }

  /** Fractional bar index of a time (past the last bar, counting whole timeframes). */
  private index(s: BarSeries, tfSec: number, t: number): number {
    const n = s.length;
    if (!n) return NaN;
    const last = s.time[n - 1];
    if (t >= last) return n - 1 + (t - last) / Math.max(1, tfSec);
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (s.time[m] < t) lo = m + 1;
      else hi = m;
    }
    if (lo === 0 || s.time[lo] === t) return lo;
    const t0 = s.time[lo - 1];
    return lo - 1 + (t - t0) / Math.max(1, s.time[lo] - t0);
  }

  private shape(w: Watch, o: Operand, i: number): Shape | null {
    if (!o.drawing || !w.series) return null;
    const d = this.host.drawing(w.symbol, o.drawing.id);
    if (!d || !d.points.length) return null;
    const s = w.series;
    const idx = (t: number) => this.index(s, w.tf.seconds, t);
    const prop = (k: string, def: boolean) => (typeof d.props[k] === "boolean" ? (d.props[k] as boolean) : def);
    const pts = d.points;
    switch (ALERT_DRAWINGS[d.tool]) {
      case "line": {
        if (d.tool === "hline") return { kind: "line", price: pts[0].p };
        if (d.tool === "hray") return i >= Math.floor(idx(pts[0].t)) ? { kind: "line", price: pts[0].p } : null;
        const [a, b] = pts;
        if (!b) return null;
        const [extL, extR] = [prop("extendLeft", DEFAULT_EXTEND[d.tool]?.[0] ?? false), prop("extendRight", DEFAULT_EXTEND[d.tool]?.[1] ?? false)];
        const ia = idx(a.t);
        const ib = idx(b.t);
        if (!extL && i < Math.min(ia, ib) - 0.5) return null;
        if (!extR && i > Math.max(ia, ib) + 0.5) return null;
        if (Math.abs(ib - ia) < 1e-9) return { kind: "line", price: a.p };
        return { kind: "line", price: a.p + ((b.p - a.p) * (i - ia)) / (ib - ia) };
      }
      case "band": {
        if (d.tool === "rectangle") {
          const [a, b] = pts;
          if (!b) return null;
          const i1 = idx(Math.min(a.t, b.t));
          const i2 = idx(Math.max(a.t, b.t));
          if (i < i1 - 0.5 || (i > i2 + 0.5 && !prop("extendRight", false))) return null;
          return { kind: "band", lo: Math.min(a.p, b.p), hi: Math.max(a.p, b.p) };
        }
        const [a, b, c] = pts;
        if (!b || !c) return null;
        const ia = idx(a.t);
        const ib = idx(b.t);
        const lineAt = (k: number) => (Math.abs(ib - ia) < 1e-9 ? a.p : a.p + ((b.p - a.p) * (k - ia)) / (ib - ia));
        if (!prop("extendLeft", false) && i < Math.min(ia, ib) - 0.5) return null;
        if (!prop("extendRight", false) && i > Math.max(ia, ib) + 0.5) return null;
        const off = c.p - lineAt(idx(c.t));
        const p1 = lineAt(i);
        return { kind: "band", lo: Math.min(p1, p1 + off), hi: Math.max(p1, p1 + off) };
      }
      case "levels": {
        let [a, b] = pts;
        if (!b) return null;
        if (prop("reverse", false)) [a, b] = [b, a];
        if (i < Math.min(idx(pts[0].t), idx(pts[1].t)) - 0.5) return null;
        const levels = String(d.props.levels ?? FIB_LEVELS)
          .split(/[,\s]+/)
          .map(Number)
          .filter((x) => Number.isFinite(x));
        return { kind: "levels", levels: levels.map((l) => ({ l, p: b.p + (a.p - b.p) * l })) };
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- checking

  private rt(id: string): Runtime {
    let r = this.runtime.get(id);
    if (!r) {
      r = { memory: new Map(), lastLen: 0, firedBar: NaN, firedAt: 0, seen: new Set(), checked: false };
      this.runtime.set(id, r);
    }
    return r;
  }

  private setStatus(id: string, state: RuleStatus["state"], text: string): void {
    const cur = this.statuses.get(id);
    if (cur && cur.state === state && cur.text === text) return;
    this.statuses.set(id, { state, text, since: cur?.state === state ? cur.since : Date.now() });
    for (const fn of this.changeListeners) fn();
  }

  private checkWatch(w: Watch): void {
    const now = Date.now();
    for (const rule of this.rules) {
      if (!rule.enabled || watchKey(rule.symbol, rule.tf) !== w.key) continue;
      if (w.error) {
        this.setStatus(rule.id, "error", w.error);
        continue;
      }
      if (!w.series || w.series.length < 3) {
        this.setStatus(rule.id, "waiting", "Waiting for data");
        continue;
      }
      if (rule.expires && now > rule.expires) {
        this.end(rule, "Expired");
        continue;
      }
      try {
        this.checkRule(rule, w, now);
      } catch (e) {
        this.setStatus(rule.id, "error", e instanceof Error ? e.message : String(e));
      }
    }
    w.bigTrade = 0;
  }

  private checkRule(rule: AlertRule, w: Watch, now: number): void {
    const s = w.series!;
    const n = s.length;
    const rt = this.rt(rule.id);
    const close = rule.frequency === "close";
    const grew = n > rt.lastLen;
    const first = !rt.checked;
    rt.checked = true;
    const prevLen = rt.lastLen;
    rt.lastLen = n;
    // Bar-close rules look at a bar once it has closed (and not on the first look).
    if (close && (!grew || first || prevLen === 0)) {
      if (rule.when.kind === "script" ? this.scriptMissing(rule, w) : null) return;
      this.setStatus(rule.id, "ok", "Watching");
      return;
    }
    const i = close ? n - 2 : n - 1;
    const barTime = s.time[i];
    const at = close ? (barTime + w.tf.seconds) * 1000 : now;
    let hit = false;
    let values: Record<string, number | string> = {};
    let message = "";
    if (rule.when.kind === "script") {
      const why = this.scriptMissing(rule, w);
      if (why) return;
      const inst = w.inst.get(indicatorKey(SCRIPT_PREFIX + rule.when.scriptId, rule.when.inputs))!;
      const out = inst.out!;
      if (rule.when.condition === null) {
        const fresh = (out.alerts ?? []).filter((a) => a.i === i && !rt.seen.has(`${barTime}|${a.message}`));
        if (fresh.length && !first) {
          hit = true;
          message = fresh.map((a) => a.message).join("\n");
        }
        for (const a of fresh) rt.seen.add(`${barTime}|${a.message}`);
        if (rt.seen.size > 500) rt.seen = new Set([...rt.seen].slice(-200));
      } else {
        const c = out.alertConds?.find((x) => x.title === (rule.when as { condition: string }).condition);
        if (!c) {
          this.setStatus(rule.id, "error", `The script has no alertcondition "${rule.when.condition}"`);
          return;
        }
        hit = c.cond[i] === 1;
        message = c.message;
      }
    } else {
      const res = check(rule.when, this.reader(w, !close), i, close ? "close" : "live", rt.memory);
      if (res.missing) {
        this.setStatus(rule.id, "waiting", res.missing);
        return;
      }
      hit = res.hit;
      values = res.values;
    }
    this.setStatus(rule.id, "ok", "Watching");
    if (!hit || !inSession(at, rule.session)) return;
    // How often it may fire.
    if ((rule.frequency === "bar" || rule.frequency === "close") && rt.firedBar === barTime) return;
    if (rule.frequency === "minute" && now - rt.firedAt < 60_000) return;
    rt.firedBar = barTime;
    rt.firedAt = now;
    this.fire(rule, w, i, values, message);
  }

  /** Why a script rule can't be checked (script missing, failing, still computing), or null. */
  private scriptMissing(rule: AlertRule, w: Watch): string | null {
    if (rule.when.kind !== "script") return null;
    const inst = w.inst.get(indicatorKey(SCRIPT_PREFIX + rule.when.scriptId, rule.when.inputs));
    let why: string | null = null;
    if (!inst) why = `The script ${rule.when.scriptId} isn't there anymore`;
    else if (inst.error) why = `The script failed: ${inst.error}`;
    else if (!inst.out) why = "The script is running…";
    if (why) this.setStatus(rule.id, inst?.error || !inst ? "error" : "waiting", why);
    return why;
  }

  private fire(rule: AlertRule, w: Watch, i: number, values: Record<string, number | string>, scriptMessage: string): void {
    const s = w.series!;
    const fmt = (v: number) => fmtNum(v, w.spec.tickSize);
    const first = leaves(rule.when)[0];
    const vars: Record<string, string | number | undefined> = {
      name: rule.name,
      symbol: rule.symbol,
      timeframe: w.tf.label,
      price: fmt(s.close[s.length - 1]),
      open: fmt(s.open[i]),
      high: fmt(s.high[i]),
      low: fmt(s.low[i]),
      close: fmt(s.close[i]),
      volume: fmtNum(s.volume[i]),
      delta: s.deltaKnown(i) ? fmtNum(2 * s.buyVolume[i] - s.volume[i]) : undefined,
      time: new Date(s.time[i] * 1000).toLocaleString(),
      value: first ? (typeof values[operandLabel(first.left)] === "number" ? fmt(values[operandLabel(first.left)] as number) : undefined) : undefined,
      level: values.level !== undefined ? String(values.level) : undefined,
      condition: whenSummary(rule.when, fmt, (id) => scripts.titleOf(id)),
    };
    const text = rule.message.trim() ? renderTemplate(rule.message, vars) : scriptMessage || `${rule.symbol} ${w.tf.label}: ${vars.condition}`;
    const rounded: Record<string, number | string> = {};
    for (const [k, v] of Object.entries(values)) rounded[k] = typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v;
    const ev: AlertEvent = { id: newId("ev"), ruleId: rule.id, name: rule.name, symbol: rule.symbol, tf: w.tf.label, time: Date.now(), bar: s.time[i], price: s.close[s.length - 1], message: text, values: rounded };
    this.log.unshift(ev);
    rule.fired++;
    rule.lastFired = ev.time;
    if (rule.frequency === "once") {
      rule.enabled = false;
      rule.ended = "Fired (only once)";
      this.statuses.set(rule.id, { state: "ended", text: rule.ended, since: Date.now() });
    }
    if (rule.notify) this.host.notify(`${rule.name}`, text);
    this.changed();
    for (const fn of this.fireListeners) fn(rule, ev);
    if (!rule.enabled) this.sync();
  }

  private end(rule: AlertRule, why: string): void {
    rule.enabled = false;
    rule.ended = why;
    this.statuses.set(rule.id, { state: "ended", text: why, since: Date.now() });
    this.changed();
    this.sync();
  }

  // ---------------------------------------------------------------- health

  private everySecond(): void {
    const now = Date.now();
    const feed = this.host.feed();
    const down: AlertRule[] = [];
    const back: { rule: AlertRule; since: number }[] = [];
    for (const r of this.rules) {
      if (!r.enabled) continue;
      if (r.expires && now > r.expires) {
        this.end(r, "Expired");
        continue;
      }
      const st = feed.state(r.symbol);
      if (st === "error") this.setStatus(r.id, "feed", `${feed.name}: ${feed.stateDetail?.(r.symbol) || "connection lost"}`);
      else if (this.statuses.get(r.id)?.state === "feed") this.setStatus(r.id, "waiting", "Reconnected, waiting for data");
      const s = this.status(r.id);
      const healthy = s.state === "ok";
      if (!healthy && now - s.since >= OUTAGE_NOTIFY_MS && !this.reported.has(r.id)) {
        this.reported.set(r.id, s.since);
        down.push(r);
      } else if (healthy && this.reported.has(r.id)) {
        back.push({ rule: r, since: this.reported.get(r.id)! });
        this.reported.delete(r.id);
      }
    }
    const t = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (down.length) {
      const why = this.status(down[0].id).text;
      this.host.notify(down.length === 1 ? `Alert not being checked: ${down[0].name}` : `${down.length} alerts not being checked`, `${why}. FutureCharts will say when they're back.`);
      for (const fn of this.changeListeners) fn();
    }
    if (back.length) {
      const from = Math.min(...back.map((b) => b.since));
      this.host.notify(back.length === 1 ? `Alert checked again: ${back[0].rule.name}` : `${back.length} alerts checked again`, `Anything between ${t(from)} and ${t(now)} may have been missed.`);
    }
  }

  /** Rules that can't be checked right now (for the panel's banner). */
  unhealthy(): AlertRule[] {
    return this.rules.filter((r) => r.enabled && this.status(r.id).state !== "ok" && Date.now() - this.status(r.id).since > 5000);
  }
}

/** The name a rule gets when none is given ("MNQ Price crossing 21500.25"). */
export function autoName(rule: AlertRule): string {
  return `${rule.symbol} ${whenSummary(rule.when, (v) => fmtNum(v, findSymbol(rule.symbol)?.tickSize), (id) => scripts.titleOf(id))}`.slice(0, 80);
}

export function fmtNum(v: number, tick?: number): string {
  if (!Number.isFinite(v)) return "—";
  if (tick) return v.toFixed(decimalsFor(tick));
  return Math.abs(v) >= 1000 ? Math.round(v).toLocaleString("en-US") : String(Math.round(v * 1e4) / 1e4);
}

/**
 * Asks the browser not to freeze or heavily throttle the window while it's in the background
 * (a held Web Lock is one of the things Chromium-based views respect).
 */
function keepAwake(): void {
  try {
    const locks = (navigator as Navigator & { locks?: { request(name: string, cb: () => Promise<void>): Promise<void> } }).locks;
    void locks?.request("b3ar-charts-alerts", () => new Promise<void>(() => {}));
  } catch {
    /* not supported */
  }
}
