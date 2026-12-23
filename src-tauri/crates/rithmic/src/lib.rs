//! An async client for Rithmic's R|Protocol API (protobuf over WebSocket), after the Python
//! `async_rithmic`: market data only for now (ticker and history plants).
//!
//! The messages are generated from Rithmic's `.proto` files, which Rithmic licenses and which
//! aren't in this repository (see README.md). Without them the crate builds empty and
//! `AVAILABLE` is false.

/// Whether the crate was built with Rithmic's protos (and so does anything).
pub const AVAILABLE: bool = cfg!(rithmic_proto);

#[cfg(rithmic_proto)]
mod client;
#[cfg(rithmic_proto)]
pub mod config;
#[cfg(rithmic_proto)]
pub mod error;
#[cfg(rithmic_proto)]
pub mod history;
#[cfg(rithmic_proto)]
mod plant;
#[cfg(rithmic_proto)]
pub mod proto;
#[cfg(rithmic_proto)]
pub mod ticker;
#[cfg(rithmic_proto)]
pub mod wire;

#[cfg(rithmic_proto)]
pub use client::{list_gateways, list_systems, Client, Gateway, System};
#[cfg(rithmic_proto)]
pub use config::{Config, Credentials, Reconnect, PROD_URL, TEST_SYSTEM, TEST_URL};
#[cfg(rithmic_proto)]
pub use error::Error;
#[cfg(rithmic_proto)]
pub use wire::Framing;
#[cfg(rithmic_proto)]
pub use history::{Aggressor, Bar, BarKind, HistoryPlant, Tick, TickPage};
#[cfg(rithmic_proto)]
pub use plant::{Event, Events, Session, Status};
#[cfg(rithmic_proto)]
pub use proto::rti;
/// The protobuf library the messages use (to encode or decode them yourself).
#[cfg(rithmic_proto)]
pub use prost;
#[cfg(rithmic_proto)]
pub use ticker::{bits, TickerPlant};
