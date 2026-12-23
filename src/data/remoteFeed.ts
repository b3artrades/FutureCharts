/**
 * Chart windows share the sample and replay data. The primary window (see
 * src/ui/windows.ts) runs a `FeedHost` over a BroadcastChannel; the other windows
 * use a `RemoteFeed`, which implements DataFeed by asking the host for bars, trades
 * and book data and applying the host's live updates to its own copies. So every
 * window shows the same prices, and a replay plays in all of them at once. (Live
 * sources don't go through here: each window gets them from the core itself.)
 */
import { clock } from "../clock";
import { BarSeries } from "./barSeries";
import { SYMBOLS } from "./symbols";
import type { DepthBook, Ladder } from "./depth";
import type { DataFeed } from "./feed";
import { TradeTape, type SymbolTrades } from "./tradeTape";
import type { BarUpdate, FeedState, Timeframe } from "./types";
import type { SessionProfile } from "../time";

export const BRIDGE_CHANNEL = "b3ar-charts:bridge";

type Msg = { t: string; [k: string]: unknown };

const BAR_COLS = ["time", "open", "high", "low", "close", "volume", "buyVolume"] as const;
const TAPE_COLS = ["time", "priceTicks", "size", "side", "order"] as const;

interface FeedInfo {
  name: string;
  isSample: boolean;
  symbols?: string[];
  session?: SessionProfile;
  connection?: "realtime" | "delayed";
  replay: boolean;
  live: boolean;
}

// ------------------------------------------------------------------ host

/** Main window: answers pop-outs' data requests and streams updates to them. */
export class FeedHost {
  private feed: DataFeed;
  /** Starts at random: a new host (another window became primary) never matches an old one's messages. */
  private gen = Math.floor(Math.random() * 1e9);
  private barSubs = new Map<string, { unsub: () => void; series: BarSeries; len: number }>();
  private tapes = new Map<TradeTape, { id: number; len: number; shift: number; subscribed: boolean }>();
  /** Depth books sent to pop-outs, with how many snapshots they have (live books grow). */
  private depths = new Map<DepthBook, { id: number; sent: number; deepSent: number; ladderSent: number }>();
  private nextId = 1;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly onMsg = (e: MessageEvent<Msg>) => {
    if (e.data?.t === "rpc") void this.rpc(e.data);
  };

  constructor(
    private readonly ch: BroadcastChannel,
    feed: DataFeed,
    private readonly isReplay: (f: DataFeed) => boolean,
    /** Sent with every tick (the replay's position, for the other windows' replay bars). */
    private readonly tickExtra: () => unknown = () => null,
  ) {
    this.feed = feed;
    ch.addEventListener("message", this.onMsg);
    this.timer = setInterval(() => this.tick(), 250);
  }

  /** The primary window switched data source: the other windows reconnect. */
  setFeed(feed: DataFeed): void {
    for (const s of this.barSubs.values()) s.unsub();
    this.barSubs.clear();
    this.tapes.clear();
    this.depths.clear();
    this.feed = feed;
    this.gen++;
    this.ch.postMessage({ t: "feed", gen: this.gen });
  }

  dispose(): void {
    clearInterval(this.timer);
    this.ch.removeEventListener("message", this.onMsg);
    for (const s of this.barSubs.values()) s.unsub();
  }

  private info(): FeedInfo {
    const f = this.feed;
    return { name: f.name, isSample: f.isSample, symbols: f.symbols, session: f.session, connection: f.connection, replay: this.isReplay(f), live: "isLive" in f };
  }

  private async rpc(m: Msg): Promise<void> {
    const reply = (result: unknown, error?: string) => this.ch.postMessage({ t: "rpc-res", id: m.id, result, error });
    try {
      const args = (m.args ?? []) as unknown[];
      switch (m.method) {
        case "info":
          return reply({ ...this.info(), gen: this.gen });
        case "getBars":
          return reply(await this.getBars(String(args[0]), args[1] as Timeframe));
        case "getTrades":
          return reply(await this.getTrades(String(args[0])));
        case "getDepth":
          return reply(await this.getDepth(String(args[0])));
        default:
          return reply(null, `Unknown request ${String(m.method)}`);
      }
    } catch (e) {
      reply(null, e instanceof Error ? e.message : String(e));
    }
  }

  private async getBars(symbol: string, tf: Timeframe) {
    const series = await this.feed.getBars(symbol, tf);
    const key = `${symbol}|${tf.id}`;
    if (!this.barSubs.has(key)) {
      const sub = { series, len: series.length, unsub: () => {} };
      sub.unsub = this.feed.subscribe(symbol, tf, () => this.sendBars(key, sub));
      this.barSubs.set(key, sub);
    }
    const n = series.length;
    return { key, len: n, deltaFrom: series.deltaFrom, deltaSpans: series.deltaSpans ? [...series.deltaSpans] : null, cols: BAR_COLS.map((c) => series[c].slice(0, n)) };
  }

  private sendBars(key: string, sub: { series: BarSeries; len: number }): void {
    const s = sub.series;
    const n = s.length;
    const from = Math.max(0, Math.min(sub.len, n) - 1);
    sub.len = n;
    this.ch.postMessage({ t: "bars", key, len: n, from, cols: BAR_COLS.map((c) => s[c].slice(from, n)) });
  }

  private async getTrades(symbol: string) {
    if (!this.feed.getTrades) return null;
    const st = await this.feed.getTrades(symbol);
    const tape = st.tape;
    let rec = this.tapes.get(tape);
    if (!rec) {
      rec = { id: this.nextId++, len: tape.length, shift: tape.shifted, subscribed: false };
      this.tapes.set(tape, rec);
    }
    if (!rec.subscribed && this.feed.subscribeTrades) {
      rec.subscribed = true;
      const r = rec;
      this.feed.subscribeTrades(symbol, () => this.sendTrades(tape, r));
    }
    rec.len = tape.length;
    rec.shift = tape.shifted;
    const n = tape.length;
    return { id: rec.id, tickSize: tape.tickSize, hasOrders: tape.hasOrders, sizeScale: st.sizeScale, len: n, cols: TAPE_COLS.map((c) => tape[c].slice(0, n)) };
  }

  private sendTrades(tape: TradeTape, rec: { id: number; len: number; shift: number }): void {
    // Past trades put in front: the pop-out gets them when it reloads; only new ones are sent here.
    rec.len += tape.shifted - rec.shift;
    rec.shift = tape.shifted;
    const n = tape.length;
    if (n <= rec.len) return;
    const from = rec.len;
    rec.len = n;
    this.ch.postMessage({ t: "trades", id: rec.id, from, hasOrders: tape.hasOrders, cols: TAPE_COLS.map((c) => tape[c].slice(from, n)) });
  }

  private async getDepth(symbol: string) {
    const d = this.feed.getDepth ? await this.feed.getDepth(symbol) : null;
    if (!d) return null;
    let rec = this.depths.get(d);
    if (!rec) this.depths.set(d, (rec = { id: this.nextId++, sent: d.length, deepSent: d.deep?.length ?? 0, ladderSent: -1 }));
    rec.sent = d.length;
    rec.deepSent = d.deep?.length ?? 0;
    const { ice, deep } = d;
    return {
      id: rec.id,
      growing: !!d.growing,
      tickSize: d.tickSize,
      levels: d.levels,
      length: d.length,
      // slice(): the arrays can be views into a whole cache file, which would be copied in full otherwise.
      time: d.time.slice(),
      base: d.base.slice(),
      bidOff: d.bidOff.slice(),
      bidSz: d.bidSz.slice(),
      askOff: d.askOff.slice(),
      askSz: d.askSz.slice(),
      ice: { length: ice.length, t0: ice.t0.slice(), t1: ice.t1.slice(), price: ice.price.slice(), filled: ice.filled.slice(), shown: ice.shown.slice(), side: ice.side.slice() },
      deep: deep ? { ...deep, time: deep.time.slice(), base: deep.base.slice(), size: deep.size.slice() } : undefined,
      ladder: d.ladder ?? null,
    };
  }

  private tick(): void {
    const states: Record<string, FeedState> = {};
    const details: Record<string, string> = {};
    for (const sym of this.feed.symbols ?? SYMBOLS.map((x) => x.symbol)) {
      states[sym] = this.feed.state(sym);
      const why = this.feed.stateDetail?.(sym);
      if (why) details[sym] = why;
    }
    const depth: [number, number, number, number][] = [];
    for (const [d, rec] of this.depths) {
      // Live deep book: its new snapshots.
      const dp = d.deep;
      if (dp?.growing && dp.length > rec.deepSent) {
        const a = rec.deepSent;
        const b = dp.length;
        this.ch.postMessage({ t: "deep-rows", id: rec.id, from: a, rows: dp.rows, step: dp.step ?? 1, time: dp.time.slice(a, b), base: dp.base.slice(a, b), size: dp.size.slice(a * dp.rows, b * dp.rows), gen: this.gen });
        rec.deepSent = b;
      }
      // Live books: the latest book, when it changed.
      if (d.ladder && d.ladder.version !== rec.ladderSent) {
        this.ch.postMessage({ t: "ladder", id: rec.id, ladder: d.ladder, gen: this.gen });
        rec.ladderSent = d.ladder.version;
      }
      // Live books: send the snapshots added since last time.
      if (d.growing && d.length > rec.sent) {
        const L = d.levels;
        const a = rec.sent;
        const b = d.length;
        this.ch.postMessage({
          t: "depth-rows",
          id: rec.id,
          from: a,
          time: d.time.slice(a, b),
          base: d.base.slice(a, b),
          bidOff: d.bidOff.slice(a * L, b * L),
          bidSz: d.bidSz.slice(a * L, b * L),
          askOff: d.askOff.slice(a * L, b * L),
          askSz: d.askSz.slice(a * L, b * L),
          gen: this.gen,
        });
        rec.sent = b;
      }
      depth.push([rec.id, d.length, d.ice.length, d.deep?.length ?? 0]);
    }
    this.ch.postMessage({ t: "tick", now: clock.now(), states, details, depth, gen: this.gen, extra: this.tickExtra() });
  }
}

// ---------------------------------------------------------------- client

/** A chart window's data source: the primary window's feed, over the bridge channel. */
export class RemoteFeed implements DataFeed {
  readonly name: string;
  readonly isSample: boolean;
  readonly symbols?: string[];
  readonly session?: SessionProfile;
  readonly connection?: "realtime" | "delayed";
  readonly replay: boolean;
  readonly live: boolean;
  private readonly gen: number;
  private seq = 0;
  private pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private series = new Map<string, BarSeries>();
  private barSubs = new Map<string, Set<(u: BarUpdate) => void>>();
  private tapes = new Map<number, TradeTape>();
  private tradeSubs = new Map<number, Set<() => void>>();
  private symbolTape = new Map<string, number>();
  private depths = new Map<number, DepthBook>();
  private states: Record<string, FeedState> = {};
  private details: Record<string, string> = {};
  private disposed = false;
  private tickData: unknown = null;
  private readonly tickSubs = new Set<() => void>();
  private readonly onMsg = (e: MessageEvent<Msg>) => this.handle(e.data);

  private constructor(
    private readonly ch: BroadcastChannel,
    info: FeedInfo & { gen: number },
  ) {
    this.name = info.name;
    this.isSample = info.isSample;
    this.symbols = info.symbols;
    this.session = info.session;
    this.connection = info.connection;
    this.replay = info.replay;
    this.live = info.live;
    this.gen = info.gen;
    ch.addEventListener("message", this.onMsg);
  }

  /** Connects to the primary window's feed (waits for it while it's still starting). */
  static async connect(ch: BroadcastChannel): Promise<RemoteFeed> {
    const info = (await rpcOnce(ch, "info", [])) as FeedInfo & { gen: number };
    return new RemoteFeed(ch, info);
  }

  async getBars(symbol: string, tf: Timeframe): Promise<BarSeries> {
    const key = `${symbol}|${tf.id}`;
    const have = this.series.get(key);
    if (have) return have;
    const r = (await this.call("getBars", [symbol, { ...tf }])) as { len: number; deltaFrom?: number; deltaSpans?: number[] | null; cols: Float64Array[] };
    const again = this.series.get(key);
    if (again) return again;
    const s = new BarSeries(Math.max(1024, r.len + 512));
    BAR_COLS.forEach((c, k) => s[c].set(r.cols[k]));
    s.length = r.len;
    s.deltaFrom = r.deltaFrom ?? -Infinity;
    s.deltaSpans = r.deltaSpans ?? null;
    this.series.set(key, s);
    return s;
  }

  subscribe(symbol: string, tf: Timeframe, onUpdate: (u: BarUpdate) => void): () => void {
    const key = `${symbol}|${tf.id}`;
    let set = this.barSubs.get(key);
    if (!set) this.barSubs.set(key, (set = new Set()));
    set.add(onUpdate);
    return () => set!.delete(onUpdate);
  }

  state(symbol: string): FeedState {
    return this.states[symbol] ?? "loading";
  }

  stateDetail(symbol: string): string {
    return this.details[symbol] ?? "";
  }

  async getTrades(symbol: string): Promise<SymbolTrades> {
    const r = (await this.call("getTrades", [symbol])) as null | { id: number; tickSize: number; hasOrders: boolean; sizeScale: number; len: number; cols: ArrayLike<number>[] };
    if (!r) throw new Error("No trades");
    let tape = this.tapes.get(r.id);
    if (!tape) {
      tape = new TradeTape(r.tickSize, Math.max(1 << 16, r.len * 2));
      TAPE_COLS.forEach((c, k) => (tape![c] as unknown as { set(a: ArrayLike<number>): void }).set(r.cols[k]));
      tape.length = r.len;
      tape.hasOrders = r.hasOrders;
      this.tapes.set(r.id, tape);
    }
    this.symbolTape.set(symbol, r.id);
    return { tape, sizeScale: r.sizeScale };
  }

  subscribeTrades(symbol: string, onTrades: () => void): () => void {
    const id = this.symbolTape.get(symbol);
    if (id === undefined) return () => {};
    let set = this.tradeSubs.get(id);
    if (!set) this.tradeSubs.set(id, (set = new Set()));
    set.add(onTrades);
    return () => set!.delete(onTrades);
  }

  async getDepth(symbol: string): Promise<DepthBook | null> {
    const r = (await this.call("getDepth", [symbol])) as (DepthBook & { id: number }) | null;
    if (!r) return null;
    const have = this.depths.get(r.id);
    if (have) return have;
    const { id, ...book } = r;
    this.depths.set(id, book);
    return book;
  }

  /** New snapshots of a live deep book (created on the first ones). */
  private addDeepRows(m: Msg): void {
    const d = this.depths.get(Number(m.id));
    if (!d) return;
    const rows = Number(m.rows);
    const time = m.time as Float64Array;
    if (!d.deep) d.deep = { half: 0, rows, interval: 5, step: Number(m.step), length: 0, time: new Float64Array(0), base: new Int32Array(0), size: new Float32Array(0), growing: true };
    const dp = d.deep;
    if (Number(m.from) !== dp.length || dp.rows !== rows) return;
    const need = dp.length + time.length;
    if (need > dp.time.length) {
      const cap = Math.max(need, dp.time.length * 2, 256);
      const t = new Float64Array(cap);
      t.set(dp.time);
      const b = new Int32Array(cap);
      b.set(dp.base);
      const z = new Float32Array(cap * rows);
      z.set(dp.size);
      dp.time = t;
      dp.base = b;
      dp.size = z;
    }
    dp.time.set(time, dp.length);
    dp.base.set(m.base as Int32Array, dp.length);
    dp.size.set(m.size as Float32Array, dp.length * rows);
    dp.length = need;
  }

  /** New snapshots of a live book (the arrays grow, so they are copied into larger ones). */
  private addDepthRows(m: Msg): void {
    const d = this.depths.get(Number(m.id));
    if (!d || Number(m.from) !== d.length) return;
    const time = m.time as Float64Array;
    const k = time.length;
    const L = d.levels;
    const need = d.length + k;
    if (need > d.time.length) {
      const cap = Math.max(need, d.time.length * 2, 1024);
      const re = <T extends Float64Array | Int32Array | Int16Array | Float32Array | Uint16Array>(a: T, n: number): T => {
        const b = new (a.constructor as { new (n: number): T })(n);
        b.set(a);
        return b;
      };
      d.time = re(d.time, cap);
      d.base = re(d.base, cap);
      d.bidOff = re(d.bidOff, cap * L);
      d.bidSz = re(d.bidSz, cap * L);
      d.askOff = re(d.askOff, cap * L);
      d.askSz = re(d.askSz, cap * L);
    }
    d.time.set(time, d.length);
    d.base.set(m.base as Int32Array, d.length);
    d.bidOff.set(m.bidOff as Int16Array, d.length * L);
    d.bidSz.set(m.bidSz as Float32Array, d.length * L);
    d.askOff.set(m.askOff as Int16Array, d.length * L);
    d.askSz.set(m.askSz as Float32Array, d.length * L);
    d.length = need;
  }

  /** What the host sends with every tick (see FeedHost's `tickExtra`). */
  get extra(): unknown {
    return this.tickData;
  }

  /** Every tick from the host (4 a second). */
  onTick(fn: () => void): () => void {
    this.tickSubs.add(fn);
    return () => this.tickSubs.delete(fn);
  }

  dispose(): void {
    this.disposed = true;
    this.tickSubs.clear();
    this.ch.removeEventListener("message", this.onMsg);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.rej(new Error("Disconnected"));
    }
    this.pending.clear();
    if (this.replay) clock.reset();
  }

  private call(method: string, args: unknown[]): Promise<unknown> {
    if (this.disposed) return Promise.reject(new Error("Disconnected"));
    const n = ++this.seq;
    const id = `${Math.random().toString(36).slice(2)}-${n}`;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(n);
        ids.delete(id);
        rej(new Error("The primary window didn't answer"));
      }, 30_000);
      this.pending.set(n, { res, rej, timer });
      ids.set(id, n);
      this.ch.postMessage({ t: "rpc", id, method, args });
    });
  }

  private handle(m: Msg): void {
    if (!m || this.disposed) return;
    switch (m.t) {
      case "rpc-res": {
        const n = ids.get(String(m.id));
        if (n === undefined) return;
        ids.delete(String(m.id));
        const p = this.pending.get(n);
        if (!p) return;
        this.pending.delete(n);
        clearTimeout(p.timer);
        if (m.error) p.rej(new Error(String(m.error)));
        else p.res(m.result);
        return;
      }
      case "bars": {
        const s = this.series.get(String(m.key));
        if (!s) return;
        const from = Number(m.from);
        const cols = m.cols as Float64Array[];
        const k = cols[0].length;
        const before = s.length;
        if (from > s.length) return;
        for (let j = 0; j < k; j++) {
          const i = from + j;
          if (i >= s.length) s.push(cols[0][j], cols[1][j], cols[2][j], cols[3][j], cols[4][j], cols[5][j], cols[6][j]);
          else BAR_COLS.forEach((c, q) => (s[c][i] = cols[q][j]));
        }
        const u: BarUpdate = { appended: s.length > before };
        for (const fn of this.barSubs.get(String(m.key)) ?? []) fn(u);
        return;
      }
      case "trades": {
        const tape = this.tapes.get(Number(m.id));
        if (!tape) return;
        const from = Number(m.from);
        if (from !== tape.length) return;
        const c = m.cols as ArrayLike<number>[];
        for (let j = 0; j < c[0].length; j++) tape.push(c[0][j], c[1][j] * tape.tickSize, c[2][j], c[3][j], c[4][j]);
        for (const fn of this.tradeSubs.get(Number(m.id)) ?? []) fn();
        return;
      }
      case "deep-rows": {
        if (Number(m.gen) === this.gen) this.addDeepRows(m);
        return;
      }
      case "ladder": {
        const d = this.depths.get(Number(m.id));
        if (d && Number(m.gen) === this.gen) d.ladder = m.ladder as Ladder;
        return;
      }
      case "depth-rows": {
        if (Number(m.gen) === this.gen) this.addDepthRows(m);
        return;
      }
      case "tick": {
        if (Number(m.gen) !== this.gen) return;
        this.states = m.states as Record<string, FeedState>;
        this.details = (m.details as Record<string, string>) ?? {};
        if (this.replay) {
          const now = Number(m.now);
          clock.now = () => now;
        }
        for (const [id, len, iceLen, deepLen] of m.depth as [number, number, number, number][]) {
          const d = this.depths.get(id);
          if (d && !d.growing) {
            d.length = len;
            d.ice.length = iceLen;
            if (d.deep) d.deep.length = Math.min(deepLen ?? 0, d.deep.time.length);
          }
        }
        this.tickData = m.extra ?? null;
        for (const fn of this.tickSubs) fn();
        return;
      }
    }
  }
}

const ids = new Map<string, number>();

/** A replay's position, sent with the host's ticks. */
export interface ReplayState {
  start: number;
  end: number;
  cursor: number;
  playing: boolean;
  speed: number;
  atEnd: boolean;
}

export type ReplayCmd = { op: "play" | "pause" | "exit" } | { op: "speed" | "seek"; arg: number };

/** The primary window's replay, seen and driven from another window (for its replay bar). */
export class RemoteReplay {
  private st: ReplayState;
  private readonly subs = new Set<() => void>();
  private readonly unsub: () => void;

  constructor(
    feed: RemoteFeed,
    private readonly send: (c: ReplayCmd) => void,
  ) {
    this.st = (feed.extra as ReplayState | null) ?? { start: 0, end: 0, cursor: 0, playing: false, speed: 1, atEnd: false };
    this.unsub = feed.onTick(() => {
      const next = feed.extra as ReplayState | null;
      if (!next) return;
      const changed = next.cursor !== this.st.cursor || next.playing !== this.st.playing || next.speed !== this.st.speed || next.end !== this.st.end;
      this.st = next;
      if (changed) for (const fn of this.subs) fn();
    });
  }

  get start(): number {
    return this.st.start;
  }
  get end(): number {
    return this.st.end;
  }
  get cursor(): number {
    return this.st.cursor;
  }
  get playing(): boolean {
    return this.st.playing;
  }
  get speed(): number {
    return this.st.speed;
  }
  get atEnd(): boolean {
    return this.st.atEnd;
  }
  play(): void {
    this.send({ op: "play" });
  }
  pause(): void {
    this.send({ op: "pause" });
  }
  setSpeed(x: number): void {
    this.send({ op: "speed", arg: x });
  }
  seek(t: number): void {
    this.send({ op: "seek", arg: t });
  }
  exit(): void {
    this.send({ op: "exit" });
  }
  onCursor(cb: () => void): () => void {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  }
  dispose(): void {
    this.unsub();
    this.subs.clear();
  }
}

/**
 * One request before the RemoteFeed exists (the feed's description). Asked again every 700 ms:
 * the primary window may still be starting (all windows open together at launch).
 */
function rpcOnce(ch: BroadcastChannel, method: string, args: unknown[]): Promise<unknown> {
  const id = `${Math.random().toString(36).slice(2)}-info`;
  return new Promise((res, rej) => {
    const ask = () => ch.postMessage({ t: "rpc", id, method, args });
    const again = setInterval(ask, 700);
    const stop = () => {
      clearInterval(again);
      clearTimeout(timer);
      ch.removeEventListener("message", on);
    };
    const timer = setTimeout(() => {
      stop();
      rej(new Error("The primary FutureCharts window didn't answer"));
    }, 20_000);
    const on = (e: MessageEvent<Msg>) => {
      if (e.data?.t !== "rpc-res" || e.data.id !== id) return;
      stop();
      if (e.data.error) rej(new Error(String(e.data.error)));
      else res(e.data.result);
    };
    ch.addEventListener("message", on);
    ask();
  });
}
