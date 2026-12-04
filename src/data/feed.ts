import type { BarSeries } from "./barSeries";
import type { SymbolTrades } from "./tradeTape";
import type { BarUpdate, FeedState, Timeframe } from "./types";

/**
 * Everything the chart needs from a market data source.
 *
 * v0 ships `SampleFeed` (synthetic CME data, runs anywhere). A live feed
 * (Databento / Rithmic, running in the Rust core) implements this same
 * interface, so the chart and UI code don't change when it is plugged in.
 */
export interface DataFeed {
  readonly name: string;
  /** True for synthetic data; the UI shows a SAMPLE badge. */
  readonly isSample: boolean;
  /** Symbols this feed has (all known symbols when absent). */
  readonly symbols?: string[];
  /** Live connection's timing; absent for offline sources (sample data, replays). */
  readonly connection?: "realtime" | "delayed";
  /** Session calendar of its symbols (default "cme"). */
  readonly session?: import("../time").SessionProfile;

  /**
   * Bars for a symbol at a timeframe. The returned series is kept up to date
   * by the feed; `subscribe` to be told when it changes.
   */
  getBars(symbol: string, tf: Timeframe): Promise<BarSeries>;

  /** Called after the series from `getBars` changes. Returns an unsubscribe function. */
  subscribe(symbol: string, tf: Timeframe, onUpdate: (u: BarUpdate) => void): () => void;

  state(symbol: string): FeedState;
  /** Why the state is what it is ("reconnecting: no data for 15s"), for tooltips. */
  stateDetail?(symbol: string): string;

  /**
   * Time & sales for a symbol, when the feed has trade-level data (tick,
   * volume, delta, renko and range bars are built from it). The tape grows
   * as trades arrive; `subscribeTrades` is called after it grows.
   */
  getTrades?(symbol: string): Promise<SymbolTrades>;
  subscribeTrades?(symbol: string, onTrades: () => void): () => void;

  /** Order book snapshots and icebergs, when the feed has order book data (Databento MBO replay). */
  getDepth?(symbol: string): Promise<import("./depth").DepthBook | null>;

  /**
   * The chart was scrolled to its first bars: load older history if there is any.
   * Resolves true when some came (the feed then has charts on the symbol reload).
   */
  loadOlder?(symbol: string, tf: Timeframe): Promise<boolean>;

  /** Stops timers / connections. */
  dispose(): void;
}
