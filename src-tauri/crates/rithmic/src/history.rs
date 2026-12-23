//! The history plant: past time bars and trades (tick replay), and live time bars.
//!
//! Rithmic answers a replay with at most about 10,000 rows, silently: "if the number of
//! returned bars is a round number (such as 10000), it is possible that the request was
//! truncated" (Reference Guide §4). So a round-numbered page is followed by another from where
//! it stopped. Ticks page by whole seconds (`start_index` is in seconds): a cut page leaves its
//! last second for the next one, so no second is split. One request at a time per connection.

use crate::error::Error;
use crate::plant::{Plant, Session};
use crate::proto::{rti, Template};
use std::sync::Arc;

/// Rithmic's (silent) cap on rows per replay.
pub const PAGE_ROWS: usize = 10_000;

/// A page that may have been cut short at the cap.
fn truncated(rows: usize) -> bool {
    rows >= 1000 && rows.is_multiple_of(1000)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BarKind {
    Second = 1,
    Minute = 2,
    Daily = 3,
    Weekly = 4,
}

/// A replayed or live time bar. `marker` is the time Rithmic stamps it with (Unix seconds):
/// the bar's end, per async_rithmic (`bar_end_datetime`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Bar {
    pub marker: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: u64,
    /// Traded at the bid (sellers hitting it) and at the ask (buyers lifting it).
    pub bid_volume: u64,
    pub ask_volume: u64,
    pub trades: u64,
}

impl Bar {
    fn from_replay(r: &rti::ResponseTimeBarReplay) -> Option<Bar> {
        Some(Bar {
            marker: i64::from(r.marker?),
            open: r.open_price?,
            high: r.high_price?,
            low: r.low_price?,
            close: r.close_price?,
            volume: r.volume(),
            bid_volume: r.bid_volume(),
            ask_volume: r.ask_volume(),
            trades: r.num_trades(),
        })
    }

    /// A live bar (`Event::TimeBar`).
    pub fn from_live(r: &rti::TimeBar) -> Option<Bar> {
        Some(Bar {
            marker: i64::from(r.marker?),
            open: r.open_price?,
            high: r.high_price?,
            low: r.low_price?,
            close: r.close_price?,
            volume: r.volume(),
            bid_volume: r.bid_volume(),
            ask_volume: r.ask_volume(),
            trades: r.num_trades(),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Aggressor {
    Buy,
    Sell,
}

/// A past trade, from a one-tick bar of tick replay.
#[derive(Clone, Debug, PartialEq)]
pub struct Tick {
    pub ts_ns: i64,
    pub price: f64,
    pub size: u64,
    /// From which side the volume traded on: at the ask = a buyer lifted it.
    pub aggressor: Option<Aggressor>,
}

impl Tick {
    fn from_replay(r: &rti::ResponseTickBarReplay) -> Option<Tick> {
        // Each answer frame is one tick; its time is repeated in the arrays.
        let ss = i64::from(*r.data_bar_ssboe.first()?);
        let us = i64::from(r.data_bar_usecs.first().copied().unwrap_or(0));
        let price = r.close_price.or(r.open_price)?;
        let aggressor = match (r.bid_volume(), r.ask_volume()) {
            (0, a) if a > 0 => Some(Aggressor::Buy),
            (b, 0) if b > 0 => Some(Aggressor::Sell),
            _ => None,
        };
        Some(Tick { ts_ns: ss * 1_000_000_000 + us * 1000, price, size: r.volume(), aggressor })
    }
}

/// One page of tick replay.
#[derive(Clone, Debug, PartialEq)]
pub struct TickPage {
    /// Oldest first, whole seconds only.
    pub ticks: Vec<Tick>,
    /// Where the next page starts (Unix seconds) when this one was cut at the cap; None
    /// when it holds everything up to the end asked for.
    pub next: Option<i64>,
    /// The cap fell inside a single second, which can't be split: that second's ticks past
    /// the cap are missing (the next page starts after it).
    pub lossy: bool,
}

/// Cuts a page of ticks (sorted) at its last whole second.
pub fn cut_page(mut ticks: Vec<Tick>, start: i64) -> TickPage {
    if !truncated(ticks.len()) {
        return TickPage { ticks, next: None, lossy: false };
    }
    let sec = |t: &Tick| t.ts_ns.div_euclid(1_000_000_000);
    let last = sec(ticks.last().unwrap());
    if sec(&ticks[0]) == last || last <= start {
        return TickPage { ticks, next: Some(last + 1), lossy: true };
    }
    ticks.retain(|t| sec(t) < last);
    TickPage { ticks, next: Some(last), lossy: false }
}

#[derive(Clone)]
pub struct HistoryPlant {
    plant: Plant,
    /// One replay at a time: answers to concurrent ones would interleave.
    one: Arc<tokio::sync::Mutex<()>>,
}

impl HistoryPlant {
    pub(crate) fn new(plant: Plant) -> Self {
        HistoryPlant { plant, one: Arc::default() }
    }

    pub fn session(&self) -> Option<Session> {
        self.plant.session()
    }

    /// One replay of time bars in [start, end] (Unix seconds), oldest first: at most about
    /// 10,000 (see `time_bars`). `period`: bar size in `kind` units (Minute, 60 = hourly).
    pub async fn time_bar_page(&self, symbol: &str, exchange: &str, kind: BarKind, period: i32, start: i64, end: i64) -> Result<Vec<Bar>, Error> {
        let mut m = rti::RequestTimeBarReplay::new();
        m.symbol = Some(symbol.into());
        m.exchange = Some(exchange.into());
        m.bar_type = Some(kind as i32);
        m.bar_type_period = Some(period);
        m.start_index = Some(clamp_i32(start));
        m.finish_index = Some(clamp_i32(end));
        m.direction = Some(rti::request_time_bar_replay::Direction::First as i32);
        m.time_order = Some(rti::request_time_bar_replay::TimeOrder::Forwards as i32);
        let rows = {
            let _one = self.one.lock().await;
            self.plant.request(m).await?
        };
        let mut bars: Vec<Bar> = rows.iter().filter_map(Bar::from_replay).collect();
        bars.sort_by_key(|b| b.marker);
        Ok(bars)
    }

    /// Every time bar in [start, end], paging past Rithmic's cap.
    pub async fn time_bars(&self, symbol: &str, exchange: &str, kind: BarKind, period: i32, start: i64, end: i64) -> Result<Vec<Bar>, Error> {
        let mut out: Vec<Bar> = Vec::new();
        let mut from = start;
        loop {
            let page = self.time_bar_page(symbol, exchange, kind, period, from, end).await?;
            let (n, last) = (page.len(), page.last().map(|b| b.marker));
            for b in page {
                if out.last().is_none_or(|l| b.marker > l.marker) {
                    out.push(b);
                }
            }
            // The next page from the last bar (asked for again, and skipped, rather than risk a gap).
            match last {
                Some(m) if truncated(n) && m > from && m < end => from = m,
                _ => return Ok(out),
            }
        }
    }

    /// One replay of trades from `start` to `end` (Unix seconds).
    pub async fn tick_page(&self, symbol: &str, exchange: &str, start: i64, end: i64) -> Result<TickPage, Error> {
        let mut m = rti::RequestTickBarReplay::new();
        m.symbol = Some(symbol.into());
        m.exchange = Some(exchange.into());
        m.bar_type = Some(rti::request_tick_bar_replay::BarType::TickBar as i32);
        m.bar_sub_type = Some(rti::request_tick_bar_replay::BarSubType::Regular as i32);
        m.bar_type_specifier = Some("1".into());
        m.start_index = Some(clamp_i32(start));
        m.finish_index = Some(clamp_i32(end));
        m.direction = Some(rti::request_tick_bar_replay::Direction::First as i32);
        m.time_order = Some(rti::request_tick_bar_replay::TimeOrder::Forwards as i32);
        let rows = {
            let _one = self.one.lock().await;
            self.plant.request(m).await?
        };
        let mut ticks: Vec<Tick> = rows.iter().filter_map(Tick::from_replay).collect();
        ticks.sort_by_key(|t| t.ts_ns);
        Ok(cut_page(ticks, start))
    }

    /// Every trade from `start` to `end` (Unix seconds), oldest first.
    pub async fn ticks(&self, symbol: &str, exchange: &str, start: i64, end: i64) -> Result<Vec<Tick>, Error> {
        let mut out = Vec::new();
        let mut from = start;
        loop {
            let page = self.tick_page(symbol, exchange, from, end).await?;
            out.extend(page.ticks);
            match page.next {
                Some(n) if n > from && n <= end => from = n,
                _ => return Ok(out),
            }
        }
    }

    fn bar_update(symbol: &str, exchange: &str, kind: BarKind, period: i32, request: i32) -> rti::RequestTimeBarUpdate {
        let mut m = rti::RequestTimeBarUpdate::new();
        m.symbol = Some(symbol.into());
        m.exchange = Some(exchange.into());
        m.bar_type = Some(kind as i32);
        m.bar_type_period = Some(period);
        m.request = Some(request);
        m
    }

    /// Live time bars as they close (`Event::TimeBar`). Kept across reconnects.
    pub async fn subscribe_time_bars(&self, symbol: &str, exchange: &str, kind: BarKind, period: i32) -> Result<(), Error> {
        let kept = format!("tb|{exchange}|{symbol}|{}|{period}", kind as i32);
        self.plant.keep(&kept, &Self::bar_update(symbol, exchange, kind, period, 1));
        let r = self.plant.request(Self::bar_update(symbol, exchange, kind, period, 1)).await;
        if matches!(r, Err(Error::Rithmic { .. })) {
            self.plant.forget(&kept);
        }
        r.map(|_| ())
    }

    pub async fn unsubscribe_time_bars(&self, symbol: &str, exchange: &str, kind: BarKind, period: i32) -> Result<(), Error> {
        self.plant.forget(&format!("tb|{exchange}|{symbol}|{}|{period}", kind as i32));
        self.plant.request(Self::bar_update(symbol, exchange, kind, period, 2)).await.map(|_| ())
    }

    pub fn reconnect(&self) {
        self.plant.reconnect();
    }

    pub async fn close(&self) {
        self.plant.close().await;
    }
}

fn clamp_i32(v: i64) -> i32 {
    v.clamp(0, i64::from(i32::MAX)) as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(sec: i64, us: i64) -> Tick {
        Tick { ts_ns: sec * 1_000_000_000 + us * 1000, price: 1.0, size: 1, aggressor: None }
    }

    #[test]
    fn cuts_pages_at_whole_seconds() {
        // A short page is everything.
        let p = cut_page(vec![t(100, 0), t(101, 5)], 100);
        assert_eq!((p.ticks.len(), p.next, p.lossy), (2, None, false));
        // A full page: its last second goes to the next page.
        let mut full: Vec<Tick> = (0..PAGE_ROWS as i64).map(|i| t(100 + i / 4000, i % 4000)).collect();
        full.sort_by_key(|x| x.ts_ns);
        let p = cut_page(full, 100);
        assert_eq!(p.next, Some(102));
        assert_eq!(p.ticks.len(), 8000);
        assert!(p.ticks.iter().all(|x| x.ts_ns < 102_000_000_000));
        // A full page inside one second can't be split.
        let p = cut_page((0..PAGE_ROWS as i64).map(|i| t(100, i % 1000)).collect(), 100);
        assert_eq!((p.ticks.len(), p.next, p.lossy), (PAGE_ROWS, Some(101), true));
    }

    #[test]
    fn reads_replay_rows() {
        let r = rti::ResponseTickBarReplay { data_bar_ssboe: vec![1_700_000_000, 1_700_000_000], data_bar_usecs: vec![250, 250], close_price: Some(5000.25), volume: Some(3), ask_volume: Some(3), bid_volume: Some(0), ..Default::default() };
        assert_eq!(Tick::from_replay(&r), Some(Tick { ts_ns: 1_700_000_000_000_250_000, price: 5000.25, size: 3, aggressor: Some(Aggressor::Buy) }));
        // The end-of-answer frame has no tick.
        assert_eq!(Tick::from_replay(&rti::ResponseTickBarReplay::default()), None);
        let b = rti::ResponseTimeBarReplay { marker: Some(1_700_000_060), open_price: Some(1.0), high_price: Some(2.0), low_price: Some(0.5), close_price: Some(1.5), volume: Some(10), ..Default::default() };
        assert_eq!(Bar::from_replay(&b).map(|b| (b.marker, b.volume)), Some((1_700_000_060, 10)));
        assert!(truncated(10_000) && truncated(5000) && !truncated(9999) && !truncated(0));
    }
}
