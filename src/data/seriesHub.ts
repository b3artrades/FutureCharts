/**
 * One place charts and indicators get bar series from.
 *
 * Plain timeframe ids ("2m", "45s") go straight to the feed. Derived keys
 * build a series from feed data and keep it live:
 *
 *   "ha@2m", "lrc:11@2m", "lrha:11@2m", "rsa:10@2m", "lb:3@2m"   from time bars
 *   "renko:20,1", "mrenko:20,1", "uni:8,16,4,1",       from trades (in ticks;
 *   "range:20", "tick:500", "vol:1000", "delta:200"     history before the
 *                                                       trade tape: 1m bars)
 */
import type { BarSeries } from "./barSeries";
import {
  DeltaBars,
  LineBreakBars,
  RangeBars,
  RenkoBars,
  SessionBars,
  TickBars,
  TransformedBars,
  UniRenkoBars,
  VolumeBars,
  type DerivedBuilder,
  type TradeBuilder,
} from "./barBuilders";
import type { DataFeed } from "./feed";
import { scaledSize } from "./tradeTape";
import { findSymbol, findTimeframe } from "./symbols";
import type { BarUpdate, Timeframe } from "./types";

export interface DerivedSpec {
  type: string;
  params: number[];
  tf?: string;
}

export const derivedKey = (d: DerivedSpec) => `${d.type}:${d.params.join(",")}${d.tf ? `@${d.tf}` : ""}`;

export function parseDerivedKey(key: string): DerivedSpec | null {
  const m = /^([a-z]+):([-\d.,]*)(?:@(.+))?$/.exec(key);
  if (!m) return null;
  return { type: m[1], params: m[2] ? m[2].split(",").map(Number) : [], tf: m[3] };
}

const TIME_BASED = new Set(["ha", "lrc", "lrha", "rsa", "lb"]);

interface Entry {
  series: BarSeries;
  subs: Set<(u: BarUpdate) => void>;
  unsub: () => void;
  used: number;
}

const MAX_IDLE_ENTRIES = 12;
/** Trade-built charts keep at most this many bars of history (small boxes over 90 days make millions). */
export const MAX_BUILT_BARS = 100_000;

export class SeriesHub {
  private entries = new Map<string, Promise<Entry>>();

  constructor(private readonly feed: DataFeed) {}

  /** Bars for a timeframe id or derived key. */
  async get(symbol: string, key: string): Promise<BarSeries> {
    const tf = findTimeframe(key);
    if (tf) return this.feed.getBars(symbol, tf);
    return (await this.entry(symbol, key)).series;
  }

  subscribe(symbol: string, key: string, cb: (u: BarUpdate) => void): () => void {
    const tf = findTimeframe(key);
    if (tf) return this.feed.subscribe(symbol, tf, cb);
    let entry: Entry | null = null;
    let gone = false;
    void this.entry(symbol, key).then((e) => {
      if (gone) return;
      entry = e;
      e.subs.add(cb);
    });
    return () => {
      gone = true;
      entry?.subs.delete(cb);
      this.evict();
    };
  }

  private entry(symbol: string, key: string): Promise<Entry> {
    const id = `${symbol}|${key}`;
    let p = this.entries.get(id);
    if (!p) {
      p = this.build(symbol, key);
      this.entries.set(id, p);
      p.catch(() => this.entries.delete(id));
    }
    void p.then((e) => (e.used = performance.now()));
    return p;
  }

  /** Drops the least recently used derived series nobody is watching (settings tweaks create many). */
  private evict(): void {
    void Promise.all([...this.entries].map(async ([id, p]) => ({ id, e: await p }))).then((all) => {
      const idle = all.filter((x) => x.e.subs.size === 0).sort((a, b) => a.e.used - b.e.used);
      for (const x of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_ENTRIES))) {
        x.e.unsub();
        this.entries.delete(x.id);
      }
    });
  }

  private async build(symbol: string, key: string): Promise<Entry> {
    const d = parseDerivedKey(key);
    if (!d) throw new Error(`Unknown series ${key}`);
    const spec = findSymbol(symbol);
    if (!spec) throw new Error(`Unknown symbol ${symbol}`);
    const subs = new Set<(u: BarUpdate) => void>();
    const notify = (before: number, series: BarSeries) => {
      const u = { appended: series.length > before };
      for (const cb of subs) cb(u);
    };

    // Regular-hours bars (the chart's RTH session setting): "rth:@2m".
    if (d.type === "rth") {
      const tf = findTimeframe(d.tf ?? "");
      if (!tf) throw new Error(`Unknown timeframe in ${key}`);
      const src = findTimeframe(tf.seconds % 60 === 0 ? "1m" : "1s")!;
      const base = await this.feed.getBars(symbol, src);
      const b = new SessionBars(base, tf.seconds);
      const unsub = this.feed.subscribe(symbol, src, () => {
        const before = b.series.length;
        b.update();
        notify(before, b.series);
      });
      return { series: b.series, subs, unsub, used: performance.now() };
    }

    if (TIME_BASED.has(d.type)) {
      // The base is a time series, or regular-hours bars ("ha:@rth:@2m").
      const baseKey = d.tf ?? "";
      const tf = findTimeframe(baseKey);
      if (!tf && !baseKey.startsWith("rth:")) throw new Error(`Unknown timeframe in ${key}`);
      const base = tf ? await this.feed.getBars(symbol, tf) : await this.get(symbol, baseKey);
      const b: DerivedBuilder =
        d.type === "lb"
          ? new LineBreakBars(base, d.params[0] || 3)
          : new TransformedBars(base, d.type === "ha" ? "ha" : d.type === "lrc" ? "linreg" : d.type === "rsa" ? "r2-adaptive" : "linreg-ha", d.params[0] || (d.type === "rsa" ? 10 : 11));
      const onBase = () => {
        const before = b.series.length;
        b.update();
        notify(before, b.series);
      };
      const unsub = tf ? this.feed.subscribe(symbol, tf, onBase) : this.subscribe(symbol, baseKey, onBase);
      return { series: b.series, subs, unsub, used: performance.now() };
    }

    // Trade-built bars.
    if (!this.feed.getTrades || !this.feed.subscribeTrades) throw new Error("This feed has no trade data");
    const tick = spec.tickSize;
    const [a = 0, b2 = 0, c = 0, w = 1] = d.params;
    let builder: TradeBuilder;
    switch (d.type) {
      case "renko":
        builder = new RenkoBars({ box: a * tick, wicks: b2 !== 0 });
        break;
      case "mrenko":
        builder = new RenkoBars({ box: a * tick, wicks: b2 !== 0, mean: true });
        break;
      case "uni":
        builder = new UniRenkoBars({ trend: a * tick, reversal: b2 * tick, offset: c * tick, wicks: w !== 0 });
        break;
      case "range":
        builder = new RangeBars(a * tick, tick);
        break;
      case "tick":
        builder = new TickBars(Math.max(1, a));
        break;
      case "vol":
        builder = new VolumeBars(Math.max(1, a));
        break;
      case "delta":
        builder = new DeltaBars(Math.max(1, a));
        break;
      default:
        throw new Error(`Unknown bar type ${d.type}`);
    }
    const { tape, sizeScale } = await this.feed.getTrades(symbol);
    const tapeStart = tape.length ? tape.time[0] : Infinity;

    // Older history: replay 1-minute bars as four synthetic prints (open, extreme, extreme, close).
    if (!builder.needsRealTrades) {
      const m1 = await this.feed.getBars(symbol, findTimeframe("1m")!);
      for (let i = 0; i < m1.length && m1.time[i] + 60 <= tapeStart; i++) {
        const o = m1.open[i];
        const h = m1.high[i];
        const l = m1.low[i];
        const cl = m1.close[i];
        const v = m1.volume[i];
        const f = v > 0 ? m1.buyVolume[i] / v : 0.5;
        const q = v / 4;
        const t = m1.time[i];
        const path = cl >= o ? [o, l, h, cl] : [o, h, l, cl];
        for (let k = 0; k < 4; k++) builder.trade(t + k * 15, path[k], q, q * f);
      }
    }

    let next = 0;
    const consume = () => {
      for (; next < tape.length; next++) {
        const size = scaledSize(tape.size[next], sizeScale);
        builder.trade(tape.time[next], tape.price(next), size, tape.side[next] > 0 ? size : tape.side[next] === 0 ? size / 2 : 0);
      }
    };
    consume();
    // Builders only look at their last bar, so older bars can be dropped safely.
    if (builder.series.length > MAX_BUILT_BARS) builder.series.dropFront(builder.series.length - MAX_BUILT_BARS);
    const unsub = this.feed.subscribeTrades(symbol, () => {
      const before = builder.series.length;
      consume();
      notify(before, builder.series);
    });
    return { series: builder.series, subs, unsub, used: performance.now() };
  }
}

/** Timeframe descriptor for a derived key (label and nominal seconds for indicators / axis). */
export function derivedTimeframe(key: string, label: string, viewKey: string): Timeframe {
  const d = parseDerivedKey(key);
  const base = d?.tf ? findTimeframe(d.tf) : undefined;
  if (base && d && d.type !== "lb") return { id: key, label, seconds: base.seconds, viewKey };
  return { id: key, label, seconds: d?.type === "tick" ? 1 : base ? base.seconds : 60, nonTime: true, viewKey };
}
