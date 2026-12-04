//! CME Group futures the app lists for futures data sources (Massive, Databento):
//! root code, name, dollars per point, and price step. In the order they're listed.

pub struct Product {
    pub code: &'static str,
    pub name: &'static str,
    /// Dollars per 1.0 of price (a tick is worth tick × this).
    pub per_point: f64,
    pub tick: f64,
}

const fn p(code: &'static str, name: &'static str, per_point: f64, tick: f64) -> Product {
    Product { code, name, per_point, tick }
}

pub const PRODUCTS: &[Product] = &[
    p("NQ", "E-mini Nasdaq-100", 20.0, 0.25),
    p("ES", "E-mini S&P 500", 50.0, 0.25),
    p("MNQ", "Micro E-mini Nasdaq-100", 2.0, 0.25),
    p("MES", "Micro E-mini S&P 500", 5.0, 0.25),
    p("YM", "E-mini Dow", 5.0, 1.0),
    p("MYM", "Micro E-mini Dow", 0.5, 1.0),
    p("RTY", "E-mini Russell 2000", 50.0, 0.1),
    p("M2K", "Micro E-mini Russell 2000", 5.0, 0.1),
    p("CL", "Crude Oil", 1000.0, 0.01),
    p("MCL", "Micro WTI Crude Oil", 100.0, 0.01),
    p("NG", "Natural Gas", 10000.0, 0.001),
    p("GC", "Gold", 100.0, 0.1),
    p("MGC", "Micro Gold", 10.0, 0.1),
    p("SI", "Silver", 5000.0, 0.005),
    p("HG", "Copper", 25000.0, 0.0005),
    p("ZN", "10-Year T-Note", 1000.0, 0.015625),
    p("ZB", "30-Year T-Bond", 1000.0, 0.03125),
    p("ZF", "5-Year T-Note", 1000.0, 0.0078125),
    p("ZT", "2-Year T-Note", 2000.0, 0.00390625),
    p("6E", "Euro FX", 125000.0, 0.00005),
    p("6J", "Japanese Yen", 12500000.0, 0.0000005),
    p("6B", "British Pound", 62500.0, 0.0001),
    p("ZC", "Corn", 50.0, 0.25),
    p("ZS", "Soybeans", 50.0, 0.25),
    p("ZW", "Wheat", 50.0, 0.25),
    p("BTC", "Bitcoin", 5.0, 5.0),
    p("MBT", "Micro Bitcoin", 0.1, 5.0),
    p("ETH", "Ether", 50.0, 0.5),
];

pub fn find(code: &str) -> Option<&'static Product> {
    PRODUCTS.iter().find(|x| x.code == code)
}
