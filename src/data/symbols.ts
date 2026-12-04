import type { SymbolSpec, Timeframe } from "./types";

/** CME equity index futures (front month, continuous). */
export const CME_SYMBOLS: SymbolSpec[] = [
  { symbol: "MNQ", description: "Micro E-mini Nasdaq-100", exchange: "CME", tickSize: 0.25, tickValue: 0.5, underlying: "NQ" },
  { symbol: "NQ", description: "E-mini Nasdaq-100", exchange: "CME", tickSize: 0.25, tickValue: 5, underlying: "NQ" },
  { symbol: "MES", description: "Micro E-mini S&P 500", exchange: "CME", tickSize: 0.25, tickValue: 1.25, underlying: "ES" },
  { symbol: "ES", description: "E-mini S&P 500", exchange: "CME", tickSize: 0.25, tickValue: 12.5, underlying: "ES" },
];

/** Coinbase spot pairs (live feed). Tick = the pair's quote increment; tick value is per 1 unit of the coin. */
export const COINBASE_SYMBOLS: SymbolSpec[] = [
  { symbol: "BTC-USD", description: "Bitcoin / US Dollar", exchange: "Coinbase", tickSize: 0.01, tickValue: 0.01, underlying: "BTC-USD", kind: "crypto", contract: "spot" },
  { symbol: "ETH-USD", description: "Ethereum / US Dollar", exchange: "Coinbase", tickSize: 0.01, tickValue: 0.01, underlying: "ETH-USD", kind: "crypto", contract: "spot" },
  { symbol: "SOL-USD", description: "Solana / US Dollar", exchange: "Coinbase", tickSize: 0.01, tickValue: 0.01, underlying: "SOL-USD", kind: "crypto", contract: "spot" },
];

/** Kraken spot pairs (live feed; WebSocket v2 names). The full list loads from Kraken. */
export const KRAKEN_SYMBOLS: SymbolSpec[] = [
  { symbol: "BTC/USD", description: "BTC / USD", exchange: "Kraken", tickSize: 0.1, tickValue: 0.1, underlying: "BTC/USD", kind: "crypto", contract: "spot" },
  { symbol: "ETH/USD", description: "ETH / USD", exchange: "Kraken", tickSize: 0.01, tickValue: 0.01, underlying: "ETH/USD", kind: "crypto", contract: "spot" },
  { symbol: "SOL/USD", description: "SOL / USD", exchange: "Kraken", tickSize: 0.01, tickValue: 0.01, underlying: "SOL/USD", kind: "crypto", contract: "spot" },
];

/** Hyperliquid perpetuals (live feed; "<coin>-PERP", builder-deployed markets as "xyz:GOLD-PERP").
 * Ticks follow Hyperliquid's 5-significant-figure rule at the listed price. The full list loads from Hyperliquid. */
export const HYPERLIQUID_SYMBOLS: SymbolSpec[] = [
  { symbol: "BTC-PERP", description: "BTC perpetual · USDC", exchange: "Hyperliquid", tickSize: 1, tickValue: 1, underlying: "BTC-PERP", kind: "crypto", contract: "perp" },
  { symbol: "ETH-PERP", description: "ETH perpetual · USDC", exchange: "Hyperliquid", tickSize: 0.1, tickValue: 0.1, underlying: "ETH-PERP", kind: "crypto", contract: "perp" },
  { symbol: "SOL-PERP", description: "SOL perpetual · USDC", exchange: "Hyperliquid", tickSize: 0.01, tickValue: 0.01, underlying: "SOL-PERP", kind: "crypto", contract: "perp" },
];

/** Coinbase Derivatives (US futures and perps; live feed). A starter list: the real contracts
 * (with their expiries) load from Coinbase. Prices per unit; one nano BTC contract is 0.01 BTC. */
export const COINBASE_DERIV_SYMBOLS: SymbolSpec[] = [
  { symbol: "BIP-20DEC30-CDE", description: "nano Bitcoin Perp", exchange: "Coinbase Derivatives", tickSize: 5, tickValue: 0.05, underlying: "BIP-20DEC30-CDE", kind: "crypto", contract: "perp" },
  { symbol: "ETP-20DEC30-CDE", description: "nano Ether Perp", exchange: "Coinbase Derivatives", tickSize: 0.5, tickValue: 0.05, underlying: "ETP-20DEC30-CDE", kind: "crypto", contract: "perp" },
];

/** Kraken Futures (Kraken Derivatives, live feed): linear perps "PF_XBTUSD" and dated "FF_XBTUSD_261225". Full list loads from Kraken. */
export const KRAKEN_FUTURES_SYMBOLS: SymbolSpec[] = [
  { symbol: "PF_XBTUSD", description: "BTC perpetual · USD", exchange: "Kraken Futures", tickSize: 1, tickValue: 1, underlying: "PF_XBTUSD", kind: "crypto", contract: "perp" },
  { symbol: "PF_ETHUSD", description: "ETH perpetual · USD", exchange: "Kraken Futures", tickSize: 0.1, tickValue: 0.1, underlying: "PF_ETHUSD", kind: "crypto", contract: "perp" },
  { symbol: "PF_SOLUSD", description: "SOL perpetual · USD", exchange: "Kraken Futures", tickSize: 0.01, tickValue: 0.01, underlying: "PF_SOLUSD", kind: "crypto", contract: "perp" },
];

/** Binance spot (live feed; Binance's own names, "BTCUSDT"). Full list loads from Binance. */
export const BINANCE_SYMBOLS: SymbolSpec[] = [
  { symbol: "BTCUSDT", description: "BTC / USDT", exchange: "Binance", tickSize: 0.01, tickValue: 0.01, underlying: "BTCUSDT", kind: "crypto", contract: "spot" },
  { symbol: "ETHUSDT", description: "ETH / USDT", exchange: "Binance", tickSize: 0.01, tickValue: 0.01, underlying: "ETHUSDT", kind: "crypto", contract: "spot" },
  { symbol: "SOLUSDT", description: "SOL / USDT", exchange: "Binance", tickSize: 0.01, tickValue: 0.01, underlying: "SOLUSDT", kind: "crypto", contract: "spot" },
];

/** US stocks and ETFs (Alpaca and Massive): a starter list until the full list loads. */
export const STOCK_SYMBOLS: SymbolSpec[] = (
  [
    ["SPY", "SPDR S&P 500 ETF Trust"],
    ["QQQ", "Invesco QQQ Trust (Nasdaq-100)"],
    ["NVDA", "NVIDIA Corporation"],
    ["TSLA", "Tesla, Inc."],
    ["AAPL", "Apple Inc."],
    ["MSFT", "Microsoft Corporation"],
    ["AMZN", "Amazon.com, Inc."],
    ["META", "Meta Platforms, Inc."],
  ] as const
).map(([symbol, description], i) => ({ symbol, description, exchange: "US stocks", tickSize: 0.01, tickValue: 0.01, underlying: symbol, kind: "stock" as const, rank: i }));

/** Every symbol the app knows (each feed lists the ones it has). Live sources add theirs (`registerSymbols`). */
export const SYMBOLS: SymbolSpec[] = [...CME_SYMBOLS, ...STOCK_SYMBOLS, ...COINBASE_SYMBOLS, ...KRAKEN_SYMBOLS, ...HYPERLIQUID_SYMBOLS, ...COINBASE_DERIV_SYMBOLS, ...KRAKEN_FUTURES_SYMBOLS, ...BINANCE_SYMBOLS];
CME_SYMBOLS.forEach((s, i) => (s.rank = i));

const index = new Map<string, SymbolSpec>(SYMBOLS.map((s) => [s.symbol, s]));

/** Adds or updates symbols (a live source's product list). */
export function registerSymbols(list: SymbolSpec[]): void {
  for (const s of list) {
    const have = index.get(s.symbol);
    if (have) Object.assign(have, s);
    else {
      SYMBOLS.push(s);
      index.set(s.symbol, s);
    }
  }
}

/** A venue's product (live::conn::ProductInfo). */
export interface ProductInfo {
  symbol: string;
  base: string;
  quote: string;
  tick: number;
  price: number;
  volume_24h: number;
  /** "spot", "future" or "perp" (missing: spot, or perp for "-PERP" symbols). */
  contract?: "spot" | "future" | "perp";
  /** Readable name ("nano Bitcoin Futures · Dec 2026"). */
  name?: string;
  /** Units of the underlying per contract: a tick is worth tick × size dollars. */
  contract_size?: number;
  expiry?: number;
  /** "crypto", "metals", "energy", "indices", "stocks"... */
  asset?: string;
}

/** Symbol specs for stocks and ETFs (in the order given: popular first). Prices in cents. */
export function stockSpecs(products: ProductInfo[]): SymbolSpec[] {
  return products.map((p, i) => ({ symbol: p.symbol, description: p.name ?? p.symbol, exchange: "US stocks", tickSize: p.tick || 0.01, tickValue: p.tick || 0.01, underlying: p.symbol, kind: "stock" as const, rank: i }));
}

/** Symbol specs for CME futures: continuous front months ("NQ") or dated contracts ("NQZ6"). */
export function futuresSpecs(products: ProductInfo[]): SymbolSpec[] {
  return products.map((p, i) => {
    // Known symbols keep their price series (MNQ shares NQ's in replays).
    const underlying = index.get(p.symbol)?.underlying ?? (p.base || p.symbol);
    const spec: SymbolSpec = { symbol: p.symbol, description: p.name ?? p.symbol, exchange: "CME", tickSize: p.tick, tickValue: p.tick * (p.contract_size ?? 1), underlying, kind: "futures", rank: i };
    if (p.contract === "future") spec.contract = "future";
    if (p.expiry) spec.expiry = p.expiry;
    return spec;
  });
}

/** Symbol specs for a crypto venue's products (listed most traded first). */
export function cryptoSpecs(exchange: string, products: ProductInfo[]): SymbolSpec[] {
  return products.map((p, i) => {
    // Prices are stored as whole ticks in 32-bit integers: very fine steps on pricey pairs are coarsened.
    let tick = p.tick;
    while (p.price / tick > 1e9) tick *= 10;
    const contract = p.contract ?? (p.symbol.endsWith("-PERP") ? "perp" : "spot");
    const description = p.name ?? (contract === "perp" ? `${p.base} perpetual · ${p.quote}` : `${p.base} / ${p.quote}`);
    // Contracts: a tick is worth the tick times the contract size (nano BTC: $5 × 0.01 = $0.05).
    const tickValue = tick * (p.contract_size ?? 1);
    const spec: SymbolSpec = { symbol: p.symbol, description, exchange, tickSize: tick, tickValue, underlying: p.symbol, kind: "crypto", rank: i, contract };
    if (p.expiry) spec.expiry = p.expiry;
    return spec;
  });
}

export const TIMEFRAMES: Timeframe[] = [
  { id: "1s", label: "1s", seconds: 1 },
  { id: "5s", label: "5s", seconds: 5 },
  { id: "15s", label: "15s", seconds: 15 },
  { id: "30s", label: "30s", seconds: 30 },
  { id: "1m", label: "1m", seconds: 60 },
  { id: "2m", label: "2m", seconds: 120 },
  { id: "3m", label: "3m", seconds: 180 },
  { id: "5m", label: "5m", seconds: 300 },
  { id: "10m", label: "10m", seconds: 600 },
  { id: "15m", label: "15m", seconds: 900 },
  { id: "30m", label: "30m", seconds: 1800 },
  { id: "1h", label: "1H", seconds: 3600 },
  { id: "2h", label: "2H", seconds: 7200 },
  { id: "4h", label: "4H", seconds: 14400 },
  { id: "1D", label: "1D", seconds: 86400 },
];

export function findSymbol(symbol: string): SymbolSpec | undefined {
  return index.get(symbol);
}

export function findTimeframe(id: string): Timeframe | undefined {
  return TIMEFRAMES.find((t) => t.id === id) ?? parseInterval(id);
}

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, H: 3600, D: 86400, d: 86400 };

/** Custom intervals typed by the user: "45s", "90s", "7m", "3h", "2D". */
export function parseInterval(text: string): Timeframe | undefined {
  const m = /^\s*(\d{1,5})\s*([smhHdD])\s*$/.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = m[2];
  const seconds = n * UNIT_SECONDS[unit];
  if (n <= 0 || seconds > 7 * 86400) return undefined;
  const u = unit === "s" ? "s" : unit === "m" ? "m" : unit === "h" || unit === "H" ? "h" : "D";
  const id = `${n}${u}`;
  const std = TIMEFRAMES.find((t) => t.id === id);
  if (std) return std;
  return { id, label: u === "h" ? `${n}H` : id, seconds };
}
