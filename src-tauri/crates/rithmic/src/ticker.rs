//! The ticker plant: live market data. Trades, best bid/offer and the order book by price
//! level come from market data subscriptions (`subscribe`); the book by order (every resting
//! order, MBO) from depth-by-order subscriptions and snapshots.

use crate::error::Error;
use crate::plant::{Plant, Session};
use crate::proto::{rti, Template};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Market data subscription bits (`RequestMarketDataUpdate.update_bits`).
pub mod bits {
    pub const LAST_TRADE: u32 = 1;
    pub const BBO: u32 = 2;
    pub const ORDER_BOOK: u32 = 4;
    pub const OPEN: u32 = 8;
    pub const OPENING_INDICATOR: u32 = 16;
    pub const HIGH_LOW: u32 = 32;
    pub const HIGH_BID_LOW_ASK: u32 = 64;
    pub const CLOSE: u32 = 128;
    pub const CLOSING_INDICATOR: u32 = 256;
    pub const SETTLEMENT: u32 = 512;
    pub const MARKET_MODE: u32 = 1024;
    pub const OPEN_INTEREST: u32 = 2048;
}

const SUBSCRIBE: i32 = 1;
const UNSUBSCRIBE: i32 = 2;

/// Rithmic's answer to subscribing to something already subscribed ("update bit type already exists").
fn already(e: &Error) -> bool {
    matches!(e, Error::Rithmic { code, text } if code == "1029" || text.contains("already exists"))
}

#[derive(Clone)]
pub struct TickerPlant {
    plant: Plant,
    /// Bits subscribed per (symbol, exchange), sent again after a reconnect.
    subs: Arc<Mutex<HashMap<(String, String), u32>>>,
}

impl TickerPlant {
    pub(crate) fn new(plant: Plant) -> Self {
        TickerPlant { plant, subs: Arc::default() }
    }

    pub fn session(&self) -> Option<Session> {
        self.plant.session()
    }

    fn md(symbol: &str, exchange: &str, request: i32, bits: u32) -> rti::RequestMarketDataUpdate {
        let mut m = rti::RequestMarketDataUpdate::new();
        m.symbol = Some(symbol.into());
        m.exchange = Some(exchange.into());
        m.request = Some(request);
        m.update_bits = Some(bits);
        m
    }

    /// Subscribes to market data (`bits::LAST_TRADE | bits::BBO`…) for a contract ("ESZ6", "CME").
    /// Added to what's already subscribed for it; kept across reconnects.
    pub async fn subscribe(&self, symbol: &str, exchange: &str, bits: u32) -> Result<(), Error> {
        let key = (symbol.to_string(), exchange.to_string());
        let all = {
            let mut s = self.subs.lock().unwrap();
            let e = s.entry(key.clone()).or_insert(0);
            *e |= bits;
            *e
        };
        let kept = format!("md|{exchange}|{symbol}");
        self.plant.keep(&kept, &Self::md(symbol, exchange, SUBSCRIBE, all));
        match self.plant.request(Self::md(symbol, exchange, SUBSCRIBE, bits)).await {
            Ok(_) => Ok(()),
            Err(e) if already(&e) => Ok(()),
            Err(e @ Error::Rithmic { .. }) => {
                // Refused (no permission for the exchange…): don't send it again on reconnect.
                let left = {
                    let mut s = self.subs.lock().unwrap();
                    let v = s.get(&key).copied().unwrap_or(0) & !bits;
                    if v == 0 {
                        s.remove(&key);
                    } else {
                        s.insert(key, v);
                    }
                    v
                };
                if left == 0 {
                    self.plant.forget(&kept);
                } else {
                    self.plant.keep(&kept, &Self::md(symbol, exchange, SUBSCRIBE, left));
                }
                Err(e)
            }
            Err(e) => Err(e),
        }
    }

    /// Stops these bits of a contract's market data (all of them: `u32::MAX`).
    pub async fn unsubscribe(&self, symbol: &str, exchange: &str, bits: u32) -> Result<(), Error> {
        let key = (symbol.to_string(), exchange.to_string());
        let (had, left) = {
            let mut s = self.subs.lock().unwrap();
            let had = s.get(&key).copied().unwrap_or(0);
            let left = had & !bits;
            if left == 0 {
                s.remove(&key);
            } else {
                s.insert(key, left);
            }
            (had, left)
        };
        let kept = format!("md|{exchange}|{symbol}");
        if left == 0 {
            self.plant.forget(&kept);
        } else {
            self.plant.keep(&kept, &Self::md(symbol, exchange, SUBSCRIBE, left));
        }
        let drop = had & bits;
        if drop == 0 {
            return Ok(());
        }
        self.plant.request(Self::md(symbol, exchange, UNSUBSCRIBE, drop)).await.map(|_| ())
    }

    fn dbo(symbol: &str, exchange: &str, request: i32) -> rti::RequestDepthByOrderUpdates {
        let mut m = rti::RequestDepthByOrderUpdates::new();
        m.symbol = Some(symbol.into());
        m.exchange = Some(exchange.into());
        m.request = Some(request);
        m
    }

    /// Subscribes to the book by order (`Event::DepthByOrder`) for every price of a contract.
    /// Kept across reconnects; take a fresh `depth_by_order_snapshot` after each one.
    pub async fn subscribe_depth_by_order(&self, symbol: &str, exchange: &str) -> Result<(), Error> {
        let kept = format!("dbo|{exchange}|{symbol}");
        self.plant.keep(&kept, &Self::dbo(symbol, exchange, SUBSCRIBE));
        match self.plant.request(Self::dbo(symbol, exchange, SUBSCRIBE)).await {
            Ok(_) => Ok(()),
            Err(e) if already(&e) => Ok(()),
            Err(e @ Error::Rithmic { .. }) => {
                self.plant.forget(&kept);
                Err(e)
            }
            Err(e) => Err(e),
        }
    }

    pub async fn unsubscribe_depth_by_order(&self, symbol: &str, exchange: &str) -> Result<(), Error> {
        self.plant.forget(&format!("dbo|{exchange}|{symbol}"));
        self.plant.request(Self::dbo(symbol, exchange, UNSUBSCRIBE)).await.map(|_| ())
    }

    /// The whole book by order now: a frame per price level (side, price, and each order's
    /// size, priority and exchange id), with the sequence number it's current to. Frames with
    /// no price (the last one, usually) carry nothing.
    pub async fn depth_by_order_snapshot(&self, symbol: &str, exchange: &str) -> Result<Vec<rti::ResponseDepthByOrderSnapshot>, Error> {
        let mut m = rti::RequestDepthByOrderSnapshot::new();
        m.symbol = Some(symbol.into());
        m.exchange = Some(exchange.into());
        self.plant.request(m).await
    }

    /// The front month of a product ("ES", "CME" → `trading_symbol` "ESZ6"). With `updates`,
    /// rolls come as `Event::FrontMonth` (kept across reconnects).
    pub async fn front_month(&self, product: &str, exchange: &str, updates: bool) -> Result<rti::ResponseFrontMonthContract, Error> {
        let mut m = rti::RequestFrontMonthContract::new();
        m.symbol = Some(product.into());
        m.exchange = Some(exchange.into());
        m.need_updates = Some(updates);
        let kept = format!("fm|{exchange}|{product}");
        if updates {
            self.plant.keep(&kept, &m);
        } else {
            self.plant.forget(&kept);
        }
        let rp = self.plant.request(m).await?.pop().unwrap_or_default();
        if rp.trading_symbol().is_empty() {
            // Empty during the nightly maintenance window, or for an unknown product.
            return Err(Error::Rithmic { code: "7".into(), text: format!("no front month for {product} on {exchange} now") });
        }
        Ok(rp)
    }

    /// A contract's reference data: tick size (`min_qprice_change`), point value
    /// (`single_point_value`), expiration…
    pub async fn reference_data(&self, symbol: &str, exchange: &str) -> Result<rti::ResponseReferenceData, Error> {
        let mut m = rti::RequestReferenceData::new();
        m.symbol = Some(symbol.into());
        m.exchange = Some(exchange.into());
        let rp = self.plant.request(m).await?.pop().unwrap_or_default();
        if rp.symbol.is_none() {
            return Err(Error::Rithmic { code: "7".into(), text: format!("no reference data for {symbol} on {exchange}") });
        }
        Ok(rp)
    }

    /// Futures whose name contains `text`, optionally on one exchange and of one product.
    pub async fn search_symbols(&self, text: &str, exchange: Option<&str>, product: Option<&str>) -> Result<Vec<rti::ResponseSearchSymbols>, Error> {
        let mut m = rti::RequestSearchSymbols::new();
        m.search_text = Some(text.into());
        m.exchange = exchange.map(str::to_string);
        m.product_code = product.map(str::to_string);
        m.instrument_type = Some(rti::request_search_symbols::InstrumentType::Future as i32);
        m.pattern = Some(rti::request_search_symbols::Pattern::Contains as i32);
        Ok(self.plant.request(m).await?.into_iter().filter(|r| r.symbol.is_some()).collect())
    }

    /// The product's listed contract that expires next (today or later), from a symbol search:
    /// for when `front_month` has none (Rithmic's test system often hasn't). Its symbol and exchange.
    pub async fn nearest_contract(&self, product: &str, exchange: &str) -> Result<(String, String), Error> {
        let rows = self.search_symbols(product, Some(exchange), Some(product)).await?;
        nearest(&rows, product, &today()).ok_or_else(|| Error::Rithmic { code: "7".into(), text: format!("no {product} contract listed on {exchange}") })
    }

    /// Drops the connection and logs in again now (also after a refused login or forced logout).
    pub fn reconnect(&self) {
        self.plant.reconnect();
    }

    /// Logs out and closes.
    pub async fn close(&self) {
        self.plant.close().await;
    }

    /// Sends any message, for templates this crate has no method for.
    pub fn send<T: Template>(&self, m: &T) -> Result<(), Error> {
        self.plant.send(m)
    }
}

/// The contract of `product` that expires first on or after `today` (YYYYMMDD), skipping
/// spreads and other products' contracts.
pub fn nearest(rows: &[rti::ResponseSearchSymbols], product: &str, today: &str) -> Option<(String, String)> {
    rows.iter()
        .filter(|r| {
            let sym = r.symbol();
            let ours = if r.product_code().is_empty() { sym.starts_with(product) } else { r.product_code() == product };
            ours && sym.len() > product.len() && !sym.contains(['-', ':', ' '])
        })
        .filter_map(|r| {
            let exp: String = r.expiration_date().chars().filter(char::is_ascii_digit).collect();
            (exp.len() == 8 && exp.as_str() >= today).then(|| (exp, r.symbol().to_string(), r.exchange().to_string()))
        })
        .min()
        .map(|(_, sym, exch)| (sym, exch))
}

/// Today's date (UTC) as YYYYMMDD.
fn today() -> String {
    let days = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() / 86_400) as i64;
    let (y, m, d) = civil(days);
    format!("{y:04}{m:02}{d:02}")
}

/// Days since 1970-01-01 → (year, month, day).
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_nearest_contract() {
        let row = |sym: &str, prod: &str, exp: &str| rti::ResponseSearchSymbols { symbol: Some(sym.into()), exchange: Some("CME".into()), product_code: Some(prod.into()), expiration_date: Some(exp.into()), ..Default::default() };
        let rows = [row("NQZ6", "NQ", "20261218"), row("NQM7", "NQ", "2027-06-18"), row("NQH7", "NQ", "20270319"), row("NQH7-NQM7", "NQ", "20270319"), row("MNQH7", "MNQ", "20270319")];
        assert_eq!(nearest(&rows, "NQ", "20261221"), Some(("NQH7".into(), "CME".into())));
        assert_eq!(nearest(&rows, "NQ", "20261218"), Some(("NQZ6".into(), "CME".into())));
        assert_eq!(nearest(&rows, "ES", "20261221"), None);
        assert_eq!(civil(0), (1970, 1, 1));
        assert_eq!(civil(20_808), (2026, 12, 21));
        assert_eq!(civil(11_016), (2000, 2, 29));
    }
}
