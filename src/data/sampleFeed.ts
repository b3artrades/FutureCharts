/**
 * Synthetic CME equity index data, for building the platform before a live
 * feed is connected. Not real market data.
 *
 * Model (per underlying, so MNQ/NQ and MES/ES share one price path):
 * - Log price random walk with volatility that follows the trading day
 *   (quiet overnight, London pickup, 08:30 ET data, busy RTH open/close).
 * - Volatility clustering (mean-reverting log-vol) and slowly changing trend
 *   (mean-reverting drift), so charts show real-looking trends and ranges.
 * - Globex session hours with the daily 16:00-17:00 CT halt and weekend close.
 * - History: 90 days of 1-minute bars + the last 4 days at trade level
 *   (so second timeframes work), then live simulated trades in real time.
 */
import { BarSeries } from "./barSeries";
import type { DataFeed } from "./feed";
import { CME_SYMBOLS, findSymbol } from "./symbols";
import { TradeTape, type SymbolTrades } from "./tradeTape";
import type { BarUpdate, FeedState, SymbolSpec, Timeframe } from "./types";
import { bucketStart, isSessionOpen, wallClock } from "../time";

interface UnderlyingParams {
  basePrice: number;
  /** Typical regular-session daily volatility (fraction of price). */
  dailyVol: number;
  /** Average trades per second during regular hours. */
  tradesPerSec: number;
  /** Average trade size in the reference contract. */
  avgSize: number;
  seed: number;
}

const UNDERLYINGS: Record<string, UnderlyingParams> = {
  NQ: { basePrice: 21500, dailyVol: 0.013, tradesPerSec: 9, avgSize: 2.2, seed: 1337 },
  ES: { basePrice: 6050, dailyVol: 0.009, tradesPerSec: 8, avgSize: 3.0, seed: 4242 },
};

/** Volume multiplier per contract relative to the generated trade size. */
const VOLUME_SCALE: Record<string, number> = { MNQ: 2.0, NQ: 1.0, MES: 1.6, ES: 1.0 };

const HISTORY_DAYS = 90;
const TRADE_LEVEL_DAYS = 4;
const RTH_SECONDS = 23400;
const LIVE_INTERVAL_MS = 100;

/** Seeded PRNG (mulberry32) so sample history is the same on every launch. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Relative trading activity by New York time of day (RTH average is about 1). */
function activityAt(tSec: number): number {
  const w = wallClock(tSec, "America/New_York");
  const m = w.hour * 60 + w.minute;
  if (m >= 570 && m < 600) return 2.2; // 09:30-10:00 open
  if (m >= 600 && m < 690) return 1.3;
  if (m >= 690 && m < 840) return 0.7; // lunch
  if (m >= 840 && m < 900) return 0.9;
  if (m >= 900 && m < 950) return 1.1;
  if (m >= 950 && m < 960) return 1.8; // close
  if (m >= 960 && m < 1020) return 0.3;
  if (m >= 1080 && m < 1085) return 0.6; // Globex reopen
  if (m >= 1080 && m < 1200) return 0.25;
  if (m >= 1200 || m < 120) return 0.15; // Asia
  if (m < 180) return 0.25;
  if (m < 480) return 0.35; // London
  if (m >= 510 && m < 515) return 2.0; // 08:30 data
  if (m < 510) return 0.5;
  return 0.6; // 08:35-09:30
}

/** Session state and activity change at most once a minute; cache the last lookup. */
class MarketClock {
  private key = NaN;
  private open = false;
  private act = 0;
  get(tSec: number): { open: boolean; activity: number } {
    const k = Math.floor(tSec / 60);
    if (k !== this.key) {
      this.key = k;
      this.open = isSessionOpen(tSec);
      this.act = this.open ? activityAt(tSec) : 0;
    }
    return { open: this.open, activity: this.act };
  }
}

/** Latent price process for one underlying. */
class PriceProcess {
  private x: number; // log price
  private drift = 0;
  private logVol = 0;
  private spare: number | null = null;
  private readonly sigmaSec: number;
  private readonly driftStd: number;
  private readonly logBase: number;
  private static readonly TAU_DRIFT = 1800;
  private static readonly TAU_VOL = 7200;
  private static readonly VOL_STD = 0.35;
  private static readonly KAPPA = 1 / (10 * 86400);

  constructor(params: UnderlyingParams, readonly rng: () => number) {
    this.x = Math.log(params.basePrice);
    this.logBase = this.x;
    this.sigmaSec = params.dailyVol / Math.sqrt(RTH_SECONDS);
    this.driftStd = (0.7 * this.sigmaSec) / Math.sqrt(PriceProcess.TAU_DRIFT);
  }

  get price(): number {
    return Math.exp(this.x);
  }

  /** Moves the price (after a sweep walked the book). */
  setPrice(p: number): void {
    this.x = Math.log(p);
  }

  gauss(): number {
    if (this.spare !== null) {
      const s = this.spare;
      this.spare = null;
      return s;
    }
    let u = 0;
    while (u === 0) u = this.rng();
    const v = this.rng();
    const r = Math.sqrt(-2 * Math.log(u));
    this.spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  }

  /** Advance `dt` seconds at the given activity level. */
  step(dt: number, activity: number): void {
    const { TAU_DRIFT, TAU_VOL, VOL_STD, KAPPA } = PriceProcess;
    this.drift += (-this.drift * dt) / TAU_DRIFT + this.driftStd * Math.sqrt((2 * dt) / TAU_DRIFT) * this.gauss();
    this.logVol += (-this.logVol * dt) / TAU_VOL + VOL_STD * Math.sqrt((2 * dt) / TAU_VOL) * this.gauss();
    const sigma = this.sigmaSec * Math.sqrt(activity) * Math.exp(this.logVol);
    const meanRev = -KAPPA * (this.x - this.logBase);
    this.x += (this.drift * activity + meanRev) * dt + sigma * Math.sqrt(dt) * this.gauss();
  }

  /** Volatility regime multiplier; volume rises with volatility. */
  get volFactor(): number {
    return Math.exp(this.logVol);
  }

  /** Current trend direction, used to bias aggressor side. */
  get trend(): number {
    return Math.tanh(this.drift / (this.driftStd || 1));
  }
}

interface SymbolData {
  spec: SymbolSpec;
  scale: number;
  second: BarSeries;
  minute: BarSeries;
  /** Timeframe id -> aggregated series handed to charts. */
  tfSeries: Map<string, { tf: Timeframe; series: BarSeries }>;
  subs: Map<string, Set<(u: BarUpdate) => void>>;
}

interface UnderlyingSim {
  params: UnderlyingParams;
  proc: PriceProcess;
  rng: () => number;
  clock: MarketClock;
  symbols: SymbolData[];
  /** Every simulated trade since the start of trade-level history (sizes in the reference contract). */
  tape: TradeTape;
  /** Last aggressor order number handed out. */
  orderSeq: number;
  tradeSubs: Set<() => void>;
  lastPrice: number;
  simTime: number; // unix seconds simulated up to
}

export class SampleFeed implements DataFeed {
  readonly name = "Sample data";
  readonly isSample = true;
  readonly symbols = CME_SYMBOLS.map((s) => s.symbol);
  private sims = new Map<string, UnderlyingSim>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    this.timer = setInterval(() => this.tickLive(), LIVE_INTERVAL_MS);
  }

  async getBars(symbol: string, tf: Timeframe): Promise<BarSeries> {
    const sd = this.symbolData(symbol);
    const cached = sd.tfSeries.get(tf.id);
    if (cached) return cached.series;
    // Custom intervals that aren't whole minutes (45s, 90s) build from seconds.
    const base = tf.seconds < 60 || tf.seconds % 60 !== 0 ? sd.second : sd.minute;
    const series = aggregate(base, tf.seconds);
    sd.tfSeries.set(tf.id, { tf, series });
    return series;
  }

  subscribe(symbol: string, tf: Timeframe, onUpdate: (u: BarUpdate) => void): () => void {
    // A symbol without sample data never updates (`getBars` already reported it).
    if (!this.has(symbol)) return () => {};
    const sd = this.symbolData(symbol);
    let set = sd.subs.get(tf.id);
    if (!set) sd.subs.set(tf.id, (set = new Set()));
    set.add(onUpdate);
    return () => set!.delete(onUpdate);
  }

  async getTrades(symbol: string): Promise<SymbolTrades> {
    const sim = this.sim(this.underlyingOf(symbol));
    return { tape: sim.tape, sizeScale: VOLUME_SCALE[symbol] ?? 1 };
  }

  subscribeTrades(symbol: string, onTrades: () => void): () => void {
    if (!this.has(symbol)) return () => {};
    const subs = this.sim(this.underlyingOf(symbol)).tradeSubs;
    subs.add(onTrades);
    return () => subs.delete(onTrades);
  }

  state(_symbol: string): FeedState {
    return isSessionOpen(Date.now() / 1000) ? "live" : "closed";
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---------------------------------------------------------------- internals

  /** True when the sample data simulates this symbol (CME equity index futures only). */
  private has(symbol: string): boolean {
    return this.symbols.includes(symbol);
  }

  /**
   * The simulated underlying of a symbol. Other symbols (a layout saved on a live
   * source, such as BTC-USD) get an error that says what the sample data has.
   */
  private underlyingOf(symbol: string): string {
    if (!this.has(symbol)) throw new Error(`Sample data has ${this.symbols.join(", ")} only. Pick one of those, or connect a live source for ${symbol}.`);
    return findSymbol(symbol)!.underlying;
  }

  private symbolData(symbol: string): SymbolData {
    const sim = this.sim(this.underlyingOf(symbol));
    return sim.symbols.find((s) => s.spec.symbol === symbol)!;
  }

  /** Generates an underlying's history the first time one of its symbols is requested. */
  private sim(root: string): UnderlyingSim {
    let sim = this.sims.get(root);
    if (sim) return sim;
    const params = UNDERLYINGS[root];
    const rng = makeRng(params.seed);
    const symbols: SymbolData[] = CME_SYMBOLS.filter((s) => s.underlying === root).map((spec) => ({
      spec,
      scale: VOLUME_SCALE[spec.symbol] ?? 1,
      second: new BarSeries(1 << 16),
      minute: new BarSeries(1 << 16),
      tfSeries: new Map(),
      subs: new Map(),
    }));
    const proc = new PriceProcess(params, rng);
    sim = { params, proc, rng, clock: new MarketClock(), symbols, tape: new TradeTape(symbols[0].spec.tickSize, 1 << 20), orderSeq: 0, tradeSubs: new Set(), lastPrice: proc.price, simTime: 0 };
    this.generateHistory(sim);
    this.sims.set(root, sim);
    return sim;
  }

  private generateHistory(sim: UnderlyingSim): void {
    const now = Math.floor(Date.now() / 1000);
    const tradeLevelStart = Math.floor((now - TRADE_LEVEL_DAYS * 86400) / 60) * 60;
    const start = Math.floor((now - HISTORY_DAYS * 86400) / 60) * 60;
    const tick = sim.symbols[0].spec.tickSize;
    const round = (p: number) => Math.round(p / tick) * tick;
    const { proc, rng, params } = sim;
    const SUB = 12; // sub-steps per minute for OHLC shape

    // Phase 1: minute bars.
    for (let t = start; t < tradeLevelStart; t += 60) {
      const { open, activity } = sim.clock.get(t);
      if (!open) continue;
      const o = round(proc.price);
      let h = o;
      let l = o;
      for (let k = 0; k < SUB; k++) {
        proc.step(60 / SUB, activity);
        const p = round(proc.price);
        if (p > h) h = p;
        if (p < l) l = p;
      }
      const c = round(proc.price);
      const sigmaMin = (params.dailyVol / Math.sqrt(RTH_SECONDS)) * Math.sqrt(60 * activity) * o;
      let trades = params.tradesPerSec * activity * proc.volFactor * 60 * (0.7 + 0.6 * rng());
      if (rng() < 0.02) trades *= 2.5;
      const baseVol = Math.max(1, trades * params.avgSize * (0.8 + 0.4 * rng()));
      const buyFrac = Math.min(0.92, Math.max(0.08, 0.5 + 0.35 * Math.tanh((c - o) / (sigmaMin || 1)) + 0.05 * (rng() - 0.5)));
      for (const s of sim.symbols) {
        const v = Math.max(1, Math.round(baseVol * s.scale));
        s.minute.push(t, o, h, l, c, v, Math.round(v * buyFrac));
      }
      sim.lastPrice = c;
    }

    // Phase 2: trade level up to now.
    sim.simTime = tradeLevelStart;
    this.simulate(sim, now);
  }

  /** Simulates trades from `sim.simTime` to `to`, applying them to every series of the underlying. */
  private simulate(sim: UnderlyingSim, to: number, changed?: Set<string>): void {
    const { proc, rng, params } = sim;
    const tick = sim.symbols[0].spec.tickSize;
    const p = 1 / params.avgSize;
    const logq = Math.log(1 - p);
    let t = sim.simTime;
    while (t < to) {
      const step = Math.min(to - t, Math.floor(t) + 1 - t);
      const { open, activity } = sim.clock.get(t);
      if (open) {
        const n = poisson(params.tradesPerSec * activity * proc.volFactor * step, rng, proc);
        if (n === 0) proc.step(step, activity);
        for (let i = 0; i < n; i++) {
          proc.step(step / n, activity);
          const price = Math.round(proc.price / tick) * tick;
          // Occasional sweep: one aggressive order filling several price levels at the same timestamp.
          if (rng() < 0.00025) {
            const dir: 1 | -1 = rng() < 0.5 + 0.2 * proc.trend ? 1 : -1;
            const levels = 3 + Math.floor(rng() * 5);
            const ts = t + (step * (i + 1)) / n;
            let px = Math.round(proc.price / tick) * tick;
            const order = ++sim.orderSeq;
            for (let lv = 0; lv < levels; lv++) {
              this.applyTrade(sim, ts, px, 4 + Math.floor(rng() * 22), dir, changed, order);
              if (lv < levels - 1) px += dir * tick;
            }
            sim.lastPrice = px;
            proc.setPrice(px);
            continue;
          }
          let size = 1 + Math.floor(Math.log(1 - rng()) / logq);
          if (rng() < 0.0005) size *= 20; // occasional block print
          let side: 1 | -1;
          if (price > sim.lastPrice) side = 1;
          else if (price < sim.lastPrice) side = -1;
          else side = rng() < 0.5 + 0.15 * proc.trend ? 1 : -1;
          sim.lastPrice = price;
          this.applyTrade(sim, t + (step * (i + 1)) / n, price, size, side, changed, ++sim.orderSeq);
        }
      }
      t += step;
    }
    sim.simTime = to;
  }

  private applyTrade(sim: UnderlyingSim, tSec: number, price: number, size: number, side: 1 | -1, changed?: Set<string>, order = 0): void {
    sim.tape.push(tSec, price, size, side, order);
    const sec = Math.floor(tSec);
    const min = Math.floor(tSec / 60) * 60;
    for (const s of sim.symbols) {
      const sz = Math.max(1, Math.round(size * s.scale));
      s.second.applyTrade(sec, price, sz, side);
      s.minute.applyTrade(min, price, sz, side);
      for (const [id, entry] of s.tfSeries) {
        const appended = entry.series.applyTrade(bucketStart(tSec, entry.tf.seconds), price, sz, side);
        if (changed) {
          const key = `${s.spec.symbol}|${id}`;
          if (appended) changed.add(key + "|new");
          else changed.add(key);
        }
      }
    }
  }

  private tickLive(): void {
    const now = Date.now() / 1000;
    for (const sim of this.sims.values()) {
      const changed = new Set<string>();
      const before = sim.tape.length;
      this.simulate(sim, now, changed);
      if (sim.tape.length > before) for (const cb of sim.tradeSubs) cb();
      if (!changed.size) continue;
      for (const s of sim.symbols) {
        for (const [id, set] of s.subs) {
          const key = `${s.spec.symbol}|${id}`;
          const appended = changed.has(key + "|new");
          if (!appended && !changed.has(key)) continue;
          for (const cb of set) cb({ appended });
        }
      }
    }
  }
}

/** Rolls a base series up into bars of `tfSec` seconds. */
export function aggregate(base: BarSeries, tfSec: number): BarSeries {
  const out = new BarSeries(Math.max(1024, Math.ceil(base.length / Math.max(1, tfSec / 60))));
  let cur = NaN;
  for (let i = 0; i < base.length; i++) {
    const b = bucketStart(base.time[i], tfSec);
    if (b !== cur) {
      out.push(b, base.open[i], base.high[i], base.low[i], base.close[i], base.volume[i], base.buyVolume[i]);
      cur = b;
    } else {
      const j = out.length - 1;
      if (base.high[i] > out.high[j]) out.high[j] = base.high[i];
      if (base.low[i] < out.low[j]) out.low[j] = base.low[i];
      out.close[j] = base.close[i];
      out.volume[j] += base.volume[i];
      out.buyVolume[j] += base.buyVolume[i];
    }
  }
  return out;
}

function poisson(lambda: number, rng: () => number, proc: PriceProcess): number {
  if (lambda <= 0) return 0;
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * proc.gauss()));
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rng();
  } while (p > L);
  return k - 1;
}
