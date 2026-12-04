/**
 * Columnar time & sales storage. Kept compact (about 17 bytes a trade) because
 * a busy NQ day is hundreds of thousands of prints.
 */
export class TradeTape {
  time: Float64Array; // unix seconds (fractional)
  /** Price in ticks (price / tickSize), exact for any tick size. */
  priceTicks: Int32Array;
  /** Contracts, or units of the base asset for crypto (fractional: 0.0012 BTC). */
  size: Float32Array;
  /** +1 buyer-initiated, -1 seller-initiated, 0 no aggressor (opening / auction prints: counted half buy, half sell). */
  side: Int8Array;
  /**
   * Aggressor order number, assigned by the feed: prints from the same
   * aggressive order share it (from MBO data, where CME sends one trade per
   * price level an order hit, tagged with the aggressor's order ID). 0 = unknown.
   */
  order: Int32Array;
  /** True once the feed supplies aggressor order numbers (order-level data). */
  hasOrders = false;
  length = 0;
  /**
   * Trades ever put in front (past trades loaded later). Every index into the tape moves up by
   * the number put in front: anything keeping an index compares this with its own copy.
   */
  shifted = 0;

  constructor(
    readonly tickSize: number,
    capacity = 1 << 16,
  ) {
    this.time = new Float64Array(capacity);
    this.priceTicks = new Int32Array(capacity);
    this.size = new Float32Array(capacity);
    this.side = new Int8Array(capacity);
    this.order = new Int32Array(capacity);
  }

  push(t: number, price: number, size: number, side: number, order = 0): void {
    if (this.length === this.time.length) this.grow();
    const i = this.length++;
    this.time[i] = t;
    this.priceTicks[i] = Math.round(price / this.tickSize);
    this.size[i] = size;
    this.side[i] = side;
    this.order[i] = order;
    if (order) this.hasOrders = true;
  }

  price(i: number): number {
    return this.priceTicks[i] * this.tickSize;
  }

  /** Puts older trades in front (live feeds loading history newest first). Arrays are replaced. */
  prepend(t: ArrayLike<number>, price: ArrayLike<number>, size: ArrayLike<number>, side: ArrayLike<number>): void {
    const n = t.length;
    if (!n) return;
    const len = this.length + n;
    let cap = this.time.length;
    while (cap < len) cap *= 2;
    const time = new Float64Array(cap);
    const pt = new Int32Array(cap);
    const sz = new Float32Array(cap);
    const sd = new Int8Array(cap);
    const od = new Int32Array(cap);
    for (let i = 0; i < n; i++) {
      time[i] = t[i];
      pt[i] = Math.round(price[i] / this.tickSize);
      sz[i] = size[i];
      sd[i] = side[i];
    }
    time.set(this.time.subarray(0, this.length), n);
    pt.set(this.priceTicks.subarray(0, this.length), n);
    sz.set(this.size.subarray(0, this.length), n);
    sd.set(this.side.subarray(0, this.length), n);
    od.set(this.order.subarray(0, this.length), n);
    this.time = time;
    this.priceTicks = pt;
    this.size = sz;
    this.side = sd;
    this.order = od;
    this.length = len;
    this.shifted += n;
  }

  private grow(): void {
    const cap = this.time.length * 2;
    const t = new Float64Array(cap);
    t.set(this.time);
    const p = new Int32Array(cap);
    p.set(this.priceTicks);
    const s = new Float32Array(cap);
    s.set(this.size);
    const d = new Int8Array(cap);
    d.set(this.side);
    this.time = t;
    this.priceTicks = p;
    this.size = s;
    this.side = d;
    const o = new Int32Array(cap);
    o.set(this.order);
    this.order = o;
  }
}

/** Trades for one symbol: the tape is shared by an underlying (MNQ and NQ), sizes scale per contract. */
export interface SymbolTrades {
  tape: TradeTape;
  /** Contract size = max(1, round(tape size * sizeScale)); exactly the tape size when 1. */
  sizeScale: number;
}

/** A print's size for a symbol: scaled to whole contracts, or as is (fractional crypto sizes) when the scale is 1. */
export function scaledSize(size: number, scale: number): number {
  return scale === 1 ? size : Math.max(1, Math.round(size * scale));
}
