//! Time bars built from trades: OHLCV, buy / sell volume (delta), a
//! footprint (buy and sell volume per price) and session CVD.

use super::types::{Candle, Fixed, Side, Size, Trade};
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq)]
pub struct Bar {
    /// Start, unix seconds.
    pub t: i64,
    pub open: Fixed,
    pub high: Fixed,
    pub low: Fixed,
    pub close: Fixed,
    pub volume: Size,
    /// Aggressive buy volume (trades with no known side count half).
    pub buy: Size,
    /// Cumulative delta for the session at this bar's close.
    pub cvd: Size,
    /// Buy and sell volume per price. Empty for bars from REST history.
    pub footprint: BTreeMap<Fixed, (Size, Size)>,
    /// True when the bar came from trades (its delta is real), false for history candles.
    pub from_trades: bool,
}

impl Bar {
    pub fn sell(&self) -> Size {
        self.volume - self.buy
    }
    pub fn delta(&self) -> Size {
        2.0 * self.buy - self.volume
    }
}

/// Session boundaries: a day starting `offset` seconds after 00:00 UTC
/// (crypto: 0; CME futures would be 22:00 or 23:00 UTC).
#[derive(Clone, Copy, Debug)]
pub struct Session {
    pub offset: i64,
}

impl Session {
    pub const CRYPTO: Session = Session { offset: 0 };
    pub fn day(&self, t: i64) -> i64 {
        (t - self.offset).div_euclid(86400)
    }
}

pub struct BarAggregator {
    secs: i64,
    session: Session,
    pub bars: Vec<Bar>,
    cvd: Size,
    cvd_day: i64,
}

impl BarAggregator {
    pub fn new(secs: i64, session: Session) -> Self {
        Self { secs, session, bars: Vec::new(), cvd: 0.0, cvd_day: i64::MIN }
    }

    /// Adds history candles before any trades (delta unknown: counted as half buy).
    pub fn seed(&mut self, candles: &[Candle]) {
        for c in candles {
            let t = c.t.div_euclid(self.secs) * self.secs;
            if let Some(last) = self.bars.last() {
                if t <= last.t {
                    continue;
                }
            }
            self.bars.push(Bar {
                t,
                open: c.open,
                high: c.high,
                low: c.low,
                close: c.close,
                volume: c.volume,
                buy: c.volume / 2.0,
                cvd: self.cvd,
                footprint: BTreeMap::new(),
                from_trades: false,
            });
        }
    }

    /// Adds a trade. Returns true when it started a new bar. Trades older than the
    /// last bar are ignored (a feed hiccup must not rewrite closed bars).
    /// Puts bars built from older trades (all before this one's first trade) in front: the same
    /// bars as building from every trade, for the cost of the older ones only. The bar they share
    /// at the seam is joined, and the session's running delta carries into this one's bars.
    pub fn prepend(&mut self, mut older: BarAggregator) {
        let Some(seam) = older.bars.last().map(|b| b.t) else { return };
        if self.bars.is_empty() {
            *self = older;
            return;
        }
        let day = self.session.day(seam);
        // This one's bars on the older part's last day started counting delta from zero.
        let carry = if older.cvd_day == day { older.cvd } else { 0.0 };
        if carry != 0.0 {
            for b in self.bars.iter_mut() {
                if self.session.day(b.t) != day {
                    break;
                }
                b.cvd += carry;
            }
            if self.cvd_day == day {
                self.cvd += carry;
            }
        }
        if self.bars.first().is_some_and(|f| f.t == seam) {
            let first = self.bars.remove(0);
            let b = older.bars.last_mut().unwrap();
            b.high = b.high.max(first.high);
            b.low = b.low.min(first.low);
            b.close = first.close;
            b.volume += first.volume;
            b.buy += first.buy;
            b.cvd = first.cvd;
            for (px, (buy, sell)) in first.footprint {
                let e = b.footprint.entry(px).or_insert((0.0, 0.0));
                e.0 += buy;
                e.1 += sell;
            }
        }
        older.bars.append(&mut self.bars);
        self.bars = older.bars;
    }

    pub fn trade(&mut self, tr: &Trade) -> bool {
        let ts = tr.ts_ns.div_euclid(1_000_000_000);
        let t = ts.div_euclid(self.secs) * self.secs;
        let day = self.session.day(ts);
        if day != self.cvd_day {
            self.cvd_day = day;
            self.cvd = 0.0;
        }
        let buy = match tr.side {
            Some(Side::Buy) => tr.qty,
            Some(Side::Sell) => 0.0,
            None => tr.qty / 2.0,
        };
        self.cvd += 2.0 * buy - tr.qty;
        let cvd = self.cvd;
        match self.bars.last_mut() {
            Some(b) if b.t == t => {
                if !b.from_trades {
                    // A history candle for the bar trades are now arriving in: keep its
                    // OHLCV (it covers the part before the feed started) and add to it.
                    b.from_trades = true;
                    b.footprint.clear();
                }
                b.high = b.high.max(tr.px);
                b.low = b.low.min(tr.px);
                b.close = tr.px;
                b.volume += tr.qty;
                b.buy += buy;
                b.cvd = cvd;
                let e = b.footprint.entry(tr.px).or_insert((0.0, 0.0));
                e.0 += buy;
                e.1 += tr.qty - buy;
                false
            }
            Some(b) if t < b.t => {
                // Late trade: count it in the session CVD, leave the bars alone.
                false
            }
            _ => {
                let mut footprint = BTreeMap::new();
                footprint.insert(tr.px, (buy, tr.qty - buy));
                self.bars.push(Bar { t, open: tr.px, high: tr.px, low: tr.px, close: tr.px, volume: tr.qty, buy, cvd, footprint, from_trades: true });
                true
            }
        }
    }
}

#[cfg(test)]
mod prepend_tests {
    use super::*;
    use crate::live::types::{Side, SCALE};

    #[test]
    fn prepending_older_bars_matches_building_from_every_trade() {
        // Three days of trades every 7 s around a session boundary, split at awkward points.
        let t0 = 1_795_900_000i64;
        let trades: Vec<Trade> = (0..3 * 86400 / 7)
            .map(|k| Trade { ts_ns: (t0 + k * 7) * 1_000_000_000, px: (91_000 + (k * 37 % 11)) * SCALE, qty: 0.01 * (1 + k % 5) as f64, side: Some(if k % 3 == 0 { Side::Sell } else { Side::Buy }), id: k as u64 + 1 })
            .collect();
        let build = |ts: &[Trade]| {
            let mut a = BarAggregator::new(60, Session::CRYPTO);
            for t in ts {
                a.trade(t);
            }
            a
        };
        let whole = build(&trades);
        for cut in [1usize, 5, 8, 1000, 12_345, 20_000, trades.len() - 1] {
            // Newest part first, then older parts put in front, the way past trades arrive.
            let mut a = build(&trades[cut..]);
            let mid = cut / 2;
            a.prepend(build(&trades[mid..cut]));
            a.prepend(build(&trades[..mid]));
            assert_eq!(a.bars.len(), whole.bars.len(), "cut {cut}");
            for (x, y) in a.bars.iter().zip(&whole.bars) {
                assert_eq!((x.t, x.open, x.high, x.low, x.close), (y.t, y.open, y.high, y.low, y.close), "cut {cut}");
                assert!((x.volume - y.volume).abs() < 1e-9 && (x.buy - y.buy).abs() < 1e-9, "cut {cut} at {}", x.t);
                assert!((x.cvd - y.cvd).abs() < 1e-9, "cut {cut}: cvd at {} {} vs {}", x.t, x.cvd, y.cvd);
                assert_eq!(x.footprint.len(), y.footprint.len());
                for ((pa, va), (pb, vb)) in x.footprint.iter().zip(&y.footprint) {
                    assert!(pa == pb && (va.0 - vb.0).abs() < 1e-9 && (va.1 - vb.1).abs() < 1e-9);
                }
            }
            // And live trades after it continue the same running delta.
            let next = Trade { ts_ns: trades.last().unwrap().ts_ns + 1_000_000_000, px: 91_000 * SCALE, qty: 1.0, side: Some(Side::Buy), id: 0 };
            let (mut a2, mut w2) = (a, build(&trades));
            a2.trade(&next);
            w2.trade(&next);
            assert!((a2.bars.last().unwrap().cvd - w2.bars.last().unwrap().cvd).abs() < 1e-9, "cut {cut}: running cvd {} vs {} (days {} {})", a2.bars.last().unwrap().cvd, w2.bars.last().unwrap().cvd, Session::CRYPTO.day(trades[cut / 2].ts_ns / 1_000_000_000), Session::CRYPTO.day(trades[cut].ts_ns / 1_000_000_000));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::types::SCALE;

    fn tr(secs: i64, px: i64, qty: i64, side: Option<Side>) -> Trade {
        Trade { ts_ns: secs * 1_000_000_000 + 123, px: px * SCALE, qty: qty as f64, side, id: 0 }
    }

    #[test]
    fn ohlcv_delta_footprint() {
        let mut a = BarAggregator::new(60, Session::CRYPTO);
        let base = 1_795_824_000; // 2026-11-28 00:00 UTC
        assert!(a.trade(&tr(base + 1, 100, 2, Some(Side::Buy))));
        assert!(!a.trade(&tr(base + 10, 103, 1, Some(Side::Buy))));
        assert!(!a.trade(&tr(base + 20, 99, 3, Some(Side::Sell))));
        assert!(!a.trade(&tr(base + 59, 101, 4, None)));
        assert!(a.trade(&tr(base + 60, 102, 1, Some(Side::Sell))));
        let b = &a.bars[0];
        assert_eq!((b.t, b.open, b.high, b.low, b.close), (base, 100 * SCALE, 103 * SCALE, 99 * SCALE, 101 * SCALE));
        assert_eq!(b.volume, 10.0);
        assert_eq!(b.buy, 5.0); // 2 + 1 + half of 4
        assert_eq!(b.sell(), 5.0);
        assert_eq!(b.delta(), 0.0);
        assert_eq!(b.footprint[&(99 * SCALE)], (0.0, 3.0));
        assert_eq!(b.footprint[&(101 * SCALE)], (2.0, 2.0));
        assert_eq!(b.cvd, 0.0);
        assert_eq!(a.bars[1].cvd, -1.0);
        assert_eq!(a.bars[1].t, base + 60);
        // A late trade doesn't touch closed bars.
        assert!(!a.trade(&tr(base + 30, 500, 1, Some(Side::Buy))));
        assert_eq!(a.bars[0].high, 103 * SCALE);
        assert_eq!(a.bars.len(), 2);
    }

    #[test]
    fn cvd_resets_at_session_start() {
        let mut a = BarAggregator::new(60, Session::CRYPTO);
        let midnight = 1_795_824_000;
        a.trade(&tr(midnight - 5, 100, 3, Some(Side::Buy)));
        assert_eq!(a.bars[0].cvd, 3.0);
        a.trade(&tr(midnight + 1, 100, 1, Some(Side::Sell)));
        assert_eq!(a.bars[1].cvd, -1.0);
        // A CME-style session (22:00 UTC) doesn't reset at midnight.
        let mut c = BarAggregator::new(60, Session { offset: 22 * 3600 });
        c.trade(&tr(midnight - 5, 100, 3, Some(Side::Buy)));
        c.trade(&tr(midnight + 1, 100, 1, Some(Side::Sell)));
        assert_eq!(c.bars[1].cvd, 2.0);
    }

    #[test]
    fn history_then_trades() {
        let mut a = BarAggregator::new(60, Session::CRYPTO);
        let t0 = 1_795_824_000;
        let c = |t: i64, o: i64, h: i64, l: i64, cl: i64, v: i64| Candle { t, open: o * SCALE, high: h * SCALE, low: l * SCALE, close: cl * SCALE, volume: v as f64 };
        a.seed(&[c(t0, 100, 105, 95, 101, 10), c(t0 + 60, 101, 102, 100, 100, 4)]);
        assert_eq!(a.bars.len(), 2);
        assert!(!a.bars[1].from_trades);
        // Trades in the last history minute extend it.
        a.trade(&tr(t0 + 90, 106, 2, Some(Side::Buy)));
        let b = &a.bars[1];
        assert!(b.from_trades);
        assert_eq!((b.open, b.high, b.low, b.close, b.volume), (101 * SCALE, 106 * SCALE, 100 * SCALE, 106 * SCALE, 6.0));
        assert_eq!(b.buy, 4.0);
        // Re-seeding older candles is ignored.
        a.seed(&[c(t0, 1, 1, 1, 1, 1)]);
        assert_eq!(a.bars.len(), 2);
    }
}
