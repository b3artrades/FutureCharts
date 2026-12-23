//! CME Group futures the app lists for futures data sources (Massive, Databento, Rithmic, Ironbeam):
//! root code, name, dollars per point, price step and exchange. In the order they're listed.

pub struct Product {
    pub code: &'static str,
    pub name: &'static str,
    /// Dollars per 1.0 of price (a tick is worth tick × this).
    pub per_point: f64,
    pub tick: f64,
    /// The CME Group exchange it's listed on (CME, CBOT, NYMEX, COMEX), as Rithmic names it.
    pub exchange: &'static str,
}

const fn p(code: &'static str, name: &'static str, per_point: f64, tick: f64, exchange: &'static str) -> Product {
    Product { code, name, per_point, tick, exchange }
}

pub const PRODUCTS: &[Product] = &[
    p("NQ", "E-mini Nasdaq-100", 20.0, 0.25, "CME"),
    p("ES", "E-mini S&P 500", 50.0, 0.25, "CME"),
    p("MNQ", "Micro E-mini Nasdaq-100", 2.0, 0.25, "CME"),
    p("MES", "Micro E-mini S&P 500", 5.0, 0.25, "CME"),
    p("YM", "E-mini Dow", 5.0, 1.0, "CBOT"),
    p("MYM", "Micro E-mini Dow", 0.5, 1.0, "CBOT"),
    p("RTY", "E-mini Russell 2000", 50.0, 0.1, "CME"),
    p("M2K", "Micro E-mini Russell 2000", 5.0, 0.1, "CME"),
    p("CL", "Crude Oil", 1000.0, 0.01, "NYMEX"),
    p("MCL", "Micro WTI Crude Oil", 100.0, 0.01, "NYMEX"),
    p("NG", "Natural Gas", 10000.0, 0.001, "NYMEX"),
    p("GC", "Gold", 100.0, 0.1, "COMEX"),
    p("MGC", "Micro Gold", 10.0, 0.1, "COMEX"),
    p("SI", "Silver", 5000.0, 0.005, "COMEX"),
    p("HG", "Copper", 25000.0, 0.0005, "COMEX"),
    p("ZN", "10-Year T-Note", 1000.0, 0.015625, "CBOT"),
    p("ZB", "30-Year T-Bond", 1000.0, 0.03125, "CBOT"),
    p("ZF", "5-Year T-Note", 1000.0, 0.0078125, "CBOT"),
    p("ZT", "2-Year T-Note", 2000.0, 0.00390625, "CBOT"),
    p("6E", "Euro FX", 125000.0, 0.00005, "CME"),
    p("6J", "Japanese Yen", 12500000.0, 0.0000005, "CME"),
    p("6B", "British Pound", 62500.0, 0.0001, "CME"),
    p("ZC", "Corn", 50.0, 0.25, "CBOT"),
    p("ZS", "Soybeans", 50.0, 0.25, "CBOT"),
    p("ZW", "Wheat", 50.0, 0.25, "CBOT"),
    p("BTC", "Bitcoin", 5.0, 5.0, "CME"),
    p("MBT", "Micro Bitcoin", 0.1, 5.0, "CME"),
    p("ETH", "Ether", 50.0, 0.5, "CME"),
];

pub fn find(code: &str) -> Option<&'static Product> {
    PRODUCTS.iter().find(|x| x.code == code)
}

/// A chart symbol's product: a root ("NQ", meaning its front month) or a dated contract
/// ("NQM7": month code and the year's last digit). The bool is true for a dated contract.
pub fn product_of(symbol: &str) -> Option<(&'static Product, bool)> {
    if let Some(p) = find(symbol) {
        return Some((p, false));
    }
    let b = symbol.as_bytes();
    if b.len() < 3 || !b[b.len() - 1].is_ascii_digit() || !MONTH_CODES.contains(&b[b.len() - 2]) {
        return None;
    }
    find(&symbol[..symbol.len() - 2]).map(|p| (p, true))
}

/// Futures month codes, January to December.
pub const MONTH_CODES: &[u8; 12] = b"FGHJKMNQUVXZ";

/// A price on its tick, as `Fixed`.
pub fn snap(px: f64, tick: f64) -> super::types::Fixed {
    use super::types::SCALE;
    if !(tick > 0.0) {
        return (px * SCALE as f64).round() as i64;
    }
    let step = (tick * SCALE as f64).round() as i64;
    (px / tick).round() as i64 * step
}

/// The exchange's market identifier code (ISO 10383), which Ironbeam puts in front of its
/// symbols ("XCME:NQ.H27").
pub fn mic(exchange: &str) -> &'static str {
    match exchange {
        "CBOT" => "XCBT",
        "NYMEX" => "XNYM",
        "COMEX" => "XCEC",
        _ => "XCME",
    }
}
