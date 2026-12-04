//! Level 2 order book (size per price) rebuilt from a venue's snapshot and
//! level updates, plus a sequence checker for feeds that number messages.

use super::types::{BookSide, Fixed, LevelUpdate, Size};
use std::collections::BTreeMap;

/// (price, size) levels, best first.
pub type Levels = Vec<(Fixed, Size)>;

#[derive(Default, Debug, Clone)]
pub struct L2Book {
    bids: BTreeMap<Fixed, Size>,
    asks: BTreeMap<Fixed, Size>,
    /// False until the first snapshot, and again after the feed is lost.
    pub valid: bool,
}

impl L2Book {
    pub fn new() -> Self {
        Self::default()
    }

    /// Replaces the whole book.
    pub fn snapshot(&mut self, levels: &[LevelUpdate]) {
        self.bids.clear();
        self.asks.clear();
        self.valid = true;
        self.apply(levels);
    }

    /// Sets each level's size (0 removes it).
    pub fn apply(&mut self, levels: &[LevelUpdate]) {
        for l in levels {
            let side = match l.side {
                BookSide::Bid => &mut self.bids,
                BookSide::Ask => &mut self.asks,
            };
            if l.qty <= 0.0 {
                side.remove(&l.px);
            } else {
                side.insert(l.px, l.qty);
            }
        }
    }

    /// Marks the book stale (connection lost): it shows nothing until the next snapshot.
    pub fn invalidate(&mut self) {
        self.bids.clear();
        self.asks.clear();
        self.valid = false;
    }

    pub fn best_bid(&self) -> Option<(Fixed, Size)> {
        self.bids.iter().next_back().map(|(p, q)| (*p, *q))
    }

    pub fn best_ask(&self) -> Option<(Fixed, Size)> {
        self.asks.iter().next().map(|(p, q)| (*p, *q))
    }

    /// Up to `n` levels per side, best price first.
    pub fn top(&self, n: usize) -> (Levels, Levels) {
        let b = self.bids.iter().rev().take(n).map(|(p, q)| (*p, *q)).collect();
        let a = self.asks.iter().take(n).map(|(p, q)| (*p, *q)).collect();
        (b, a)
    }

    /// The book within `[lo, lo + rows × step)` summed into `rows` equal price buckets
    /// (bids and asks together; row 0 is the lowest price).
    pub fn buckets(&self, lo: Fixed, step: Fixed, rows: usize) -> Vec<f64> {
        let mut out = vec![0.0; rows];
        if step <= 0 || rows == 0 {
            return out;
        }
        let hi = lo.saturating_add(step.saturating_mul(rows as i64));
        for side in [&self.bids, &self.asks] {
            for (&p, &q) in side.range(lo..hi) {
                out[((p - lo) / step) as usize] += q;
            }
        }
        out
    }

    pub fn depth(&self) -> (usize, usize) {
        (self.bids.len(), self.asks.len())
    }

    /// True when the best bid is at or above the best ask (a sign of a bad book).
    pub fn crossed(&self) -> bool {
        matches!((self.best_bid(), self.best_ask()), (Some((b, _)), Some((a, _))) if b >= a)
    }
}

#[cfg(test)]
mod bucket_tests {
    use super::*;

    #[test]
    fn buckets_sum_both_sides() {
        let mut b = L2Book::new();
        let lv = |side, px: i64, qty| LevelUpdate { side, px, qty };
        b.snapshot(&[lv(BookSide::Bid, 99, 1.0), lv(BookSide::Bid, 98, 2.0), lv(BookSide::Bid, 90, 9.0), lv(BookSide::Ask, 101, 3.0), lv(BookSide::Ask, 103, 4.0), lv(BookSide::Ask, 200, 5.0)]);
        // Rows of 2 from 96: [96,98) [98,100) [100,102) [102,104); 90 and 200 are outside.
        assert_eq!(b.buckets(96, 2, 4), vec![0.0, 3.0, 3.0, 4.0]);
    }
}

/// Checks that numbered messages arrive one after another.
#[derive(Default, Debug)]
pub struct SeqCheck {
    last: Option<u64>,
}

impl SeqCheck {
    /// Ok when `seq` follows the last one (or is the first); Err((expected, got)) on a gap or repeat.
    pub fn next(&mut self, seq: u64) -> Result<(), (u64, u64)> {
        let r = match self.last {
            Some(l) if seq != l + 1 => Err((l + 1, seq)),
            _ => Ok(()),
        };
        self.last = Some(seq);
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::types::SCALE;

    fn lv(side: BookSide, px: i64, qty: i64) -> LevelUpdate {
        LevelUpdate { side, px: px * SCALE, qty: qty as f64 }
    }

    #[test]
    fn snapshot_updates_and_top() {
        let mut b = L2Book::new();
        assert!(!b.valid);
        b.snapshot(&[lv(BookSide::Bid, 100, 1), lv(BookSide::Bid, 99, 2), lv(BookSide::Bid, 98, 3), lv(BookSide::Ask, 101, 4), lv(BookSide::Ask, 102, 5)]);
        assert!(b.valid);
        assert_eq!(b.best_bid(), Some((100 * SCALE, 1.0)));
        assert_eq!(b.best_ask(), Some((101 * SCALE, 4.0)));
        // Size is the new total, 0 removes.
        b.apply(&[lv(BookSide::Bid, 100, 0), lv(BookSide::Bid, 99, 7), lv(BookSide::Ask, 100, 1)]);
        assert_eq!(b.best_bid(), Some((99 * SCALE, 7.0)));
        assert_eq!(b.best_ask(), Some((100 * SCALE, 1.0)));
        let (bids, asks) = b.top(2);
        assert_eq!(bids, vec![(99 * SCALE, 7.0), (98 * SCALE, 3.0)]);
        assert_eq!(asks, vec![(100 * SCALE, 1.0), (101 * SCALE, 4.0)]);
        assert!(!b.crossed());
        // A removal of a level that isn't there is harmless.
        b.apply(&[lv(BookSide::Ask, 150, 0)]);
        assert_eq!(b.depth(), (2, 3));
        // A new snapshot replaces everything.
        b.snapshot(&[lv(BookSide::Bid, 50, 1)]);
        assert_eq!(b.depth(), (1, 0));
        b.invalidate();
        assert!(!b.valid);
        assert_eq!(b.depth(), (0, 0));
    }

    #[test]
    fn crossed_book() {
        let mut b = L2Book::new();
        b.snapshot(&[lv(BookSide::Bid, 101, 1), lv(BookSide::Ask, 101, 1)]);
        assert!(b.crossed());
    }

    #[test]
    fn sequence_gaps() {
        let mut s = SeqCheck::default();
        assert!(s.next(5).is_ok());
        assert!(s.next(6).is_ok());
        assert_eq!(s.next(8), Err((7, 8)));
        assert!(s.next(9).is_ok());
        assert_eq!(s.next(9), Err((10, 9)));
    }
}
