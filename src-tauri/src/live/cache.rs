//! Trades kept on disk, so footprint history survives restarts and the next
//! launch only downloads what it missed.
//!
//! Layout: `<root>/<venue>/<symbol>/<utc day number>.trades` holds 33-byte
//! records (ts ns, price as i64, size as f64, trade id, side), appended in any order, and
//! `segments.json` lists the time ranges known to be complete (every trade in
//! them is on disk). Ranges merge as they grow; holes between them are
//! stretches the app wasn't running and didn't backfill.

use super::types::{Side, Trade};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub(crate) const REC: usize = 33;
const DAY_NS: i64 = 86_400 * 1_000_000_000;

pub struct TradeCache {
    root: PathBuf,
}

fn clean(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

fn encode(t: &Trade, out: &mut Vec<u8>) {
    out.extend_from_slice(&t.ts_ns.to_le_bytes());
    out.extend_from_slice(&t.px.to_le_bytes());
    out.extend_from_slice(&t.qty.to_le_bytes());
    out.extend_from_slice(&t.id.to_le_bytes());
    out.push(Side::sign(t.side) as u8);
}

fn decode(b: &[u8]) -> Trade {
    let i = |k: usize| i64::from_le_bytes(b[k..k + 8].try_into().unwrap());
    let side = match b[32] as i8 {
        1 => Some(Side::Buy),
        -1 => Some(Side::Sell),
        _ => None,
    };
    Trade { ts_ns: i(0), px: i(8), qty: f64::from_le_bytes(b[16..24].try_into().unwrap()), id: u64::from_le_bytes(b[24..32].try_into().unwrap()), side }
}

/// Sorted, merged ranges. Ranges that touch or overlap become one.
pub fn merge(mut segs: Vec<(i64, i64)>) -> Vec<(i64, i64)> {
    segs.retain(|s| s.1 >= s.0);
    segs.sort();
    let mut out: Vec<(i64, i64)> = Vec::new();
    for s in segs {
        match out.last_mut() {
            Some(l) if s.0 <= l.1 => l.1 = l.1.max(s.1),
            _ => out.push(s),
        }
    }
    out
}

impl TradeCache {
    pub fn new(root: PathBuf) -> Self {
        TradeCache { root }
    }

    pub(crate) fn dir(&self, venue: &str, symbol: &str) -> PathBuf {
        self.root.join(clean(venue)).join(clean(symbol))
    }

    fn seg_path(dir: &Path) -> PathBuf {
        dir.join("segments.json")
    }

    pub fn segments(&self, venue: &str, symbol: &str) -> Vec<(i64, i64)> {
        let p = Self::seg_path(&self.dir(venue, symbol));
        fs::read_to_string(p).ok().and_then(|s| serde_json::from_str::<Vec<(i64, i64)>>(&s).ok()).map(merge).unwrap_or_default()
    }

    /// Records that every trade in [from, to] (ns) is now on disk.
    pub fn add_segments(&self, venue: &str, symbol: &str, add: &[(i64, i64)]) -> std::io::Result<()> {
        if add.is_empty() {
            return Ok(());
        }
        let dir = self.dir(venue, symbol);
        fs::create_dir_all(&dir)?;
        let mut segs = self.segments(venue, symbol);
        segs.extend_from_slice(add);
        let segs = merge(segs);
        let tmp = dir.join("segments.json.tmp");
        fs::write(&tmp, serde_json::to_string(&segs).unwrap_or_else(|_| "[]".into()))?;
        fs::rename(tmp, Self::seg_path(&dir))
    }

    /// Appends trades to their day files.
    pub fn append(&self, venue: &str, symbol: &str, trades: &[Trade]) -> std::io::Result<()> {
        if trades.is_empty() {
            return Ok(());
        }
        let dir = self.dir(venue, symbol);
        fs::create_dir_all(&dir)?;
        let mut by_day: std::collections::BTreeMap<i64, Vec<u8>> = Default::default();
        for t in trades {
            encode(t, by_day.entry(t.ts_ns.div_euclid(DAY_NS)).or_default());
        }
        for (day, bytes) in by_day {
            let mut f = OpenOptions::new().create(true).append(true).open(dir.join(format!("{day}.trades")))?;
            f.write_all(&bytes)?;
        }
        Ok(())
    }

    /// Trades with from <= ts < to, in time order (repeats removed).
    pub fn load(&self, venue: &str, symbol: &str, from: i64, to: i64) -> Vec<Trade> {
        let dir = self.dir(venue, symbol);
        let mut out = Vec::new();
        for day in from.div_euclid(DAY_NS)..=to.div_euclid(DAY_NS) {
            let Ok(mut f) = fs::File::open(dir.join(format!("{day}.trades"))) else { continue };
            let mut buf = Vec::new();
            if f.read_to_end(&mut buf).is_err() {
                continue;
            }
            // A partly written last record (crash mid-write) is skipped.
            for rec in buf.chunks_exact(REC) {
                let t = decode(rec);
                if t.ts_ns >= from && t.ts_ns < to {
                    out.push(t);
                }
            }
        }
        out.sort_by_key(|t| (t.ts_ns, t.id, t.px, t.qty.to_bits()));
        out.dedup();
        out
    }

    /// Deletes day files (and ranges) older than `keep_days`.
    pub fn prune(&self, now_ns: i64, keep_days: i64) {
        let cutoff_day = now_ns.div_euclid(DAY_NS) - keep_days;
        let Ok(venues) = fs::read_dir(&self.root) else { return };
        for v in venues.flatten() {
            let Ok(syms) = fs::read_dir(v.path()) else { continue };
            for s in syms.flatten() {
                let dir = s.path();
                let Ok(files) = fs::read_dir(&dir) else { continue };
                for f in files.flatten() {
                    let name = f.file_name().to_string_lossy().to_string();
                    if let Some(day) = name.strip_suffix(".trades").and_then(|d| d.parse::<i64>().ok()) {
                        if day < cutoff_day {
                            let _ = fs::remove_file(f.path());
                        }
                    }
                }
                let p = Self::seg_path(&dir);
                if let Some(segs) = fs::read_to_string(&p).ok().and_then(|t| serde_json::from_str::<Vec<(i64, i64)>>(&t).ok()) {
                    let start = cutoff_day * DAY_NS;
                    let kept: Vec<(i64, i64)> = segs.into_iter().filter(|s| s.1 >= start).map(|s| (s.0.max(start), s.1)).collect();
                    let _ = fs::write(&p, serde_json::to_string(&kept).unwrap_or_else(|_| "[]".into()));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::types::SCALE;

    #[test]
    fn segments_merge() {
        assert_eq!(merge(vec![(5, 9), (1, 3), (3, 4), (8, 12), (20, 19)]), vec![(1, 4), (5, 12)]);
    }

    #[test]
    fn round_trip_days_and_prune() {
        let root = std::env::temp_dir().join(format!("b3ar-cache-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let c = TradeCache::new(root.clone());
        let day = 20_420 * DAY_NS;
        let t = |ts: i64, id: u64, side: Option<Side>| Trade { ts_ns: ts, px: 91_000 * SCALE + 10_000_000, qty: 0.012345, side, id };
        // Across midnight, out of order, with a repeat.
        c.append("coinbase", "BTC-USD", &[t(day + 5, 3, Some(Side::Buy)), t(day - 5, 1, Some(Side::Sell))]).unwrap();
        c.append("coinbase", "BTC-USD", &[t(day - 1, 2, None), t(day + 5, 3, Some(Side::Buy))]).unwrap();
        let all = c.load("coinbase", "BTC-USD", day - 10, day + 10);
        assert_eq!(all.iter().map(|x| x.id).collect::<Vec<_>>(), vec![1, 2, 3]);
        assert_eq!(all[0].side, Some(Side::Sell));
        assert_eq!(all[1].side, None);
        assert_eq!(all[2].px, 91_000 * SCALE + 10_000_000);
        assert_eq!(c.load("coinbase", "BTC-USD", day, day + 10).len(), 1);
        c.add_segments("coinbase", "BTC-USD", &[(day - 5, day)]).unwrap();
        c.add_segments("coinbase", "BTC-USD", &[(day, day + 5), (day + 100, day + 200)]).unwrap();
        assert_eq!(c.segments("coinbase", "BTC-USD"), vec![(day - 5, day + 5), (day + 100, day + 200)]);
        // Keep 0 days back from day 20420: the day before goes.
        c.prune(day + 1, 0);
        assert_eq!(c.load("coinbase", "BTC-USD", day - 10, day + 10).len(), 1);
        assert_eq!(c.segments("coinbase", "BTC-USD"), vec![(day, day + 5), (day + 100, day + 200)]);
        let _ = fs::remove_dir_all(root);
    }
}
