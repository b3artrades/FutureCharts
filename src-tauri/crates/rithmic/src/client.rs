//! The entry point: one `Client` per Rithmic user, opening a plant per service.

use crate::config::Config;
use crate::error::Error;
use crate::history::HistoryPlant;
use crate::plant::{self, Events, Gate, Infra, Plant};
use crate::proto::{rti, Envelope, Request, Template};
use crate::ticker::TickerPlant;
use crate::wire::{self, Framing};
use futures_util::{SinkExt, StreamExt};
use prost::Message as _;
use std::sync::Arc;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message as WsMessage;

/// A Rithmic system (environment) and whether it offers aggregated quotes.
#[derive(Clone, Debug, PartialEq)]
pub struct System {
    pub name: String,
    pub aggregated_quotes: bool,
}

/// A gateway (server location) of a system.
#[derive(Clone, Debug, PartialEq)]
pub struct Gateway {
    pub name: String,
    pub url: String,
}

#[derive(Clone)]
pub struct Client {
    cfg: Arc<Config>,
    /// Shared by the plants: Rithmic doesn't like logins in quick succession.
    gate: Arc<Gate>,
}

impl Client {
    pub fn new(cfg: Config) -> Self {
        let gate = Arc::new(Gate::new(cfg.login_gap));
        Client { cfg: Arc::new(cfg), gate }
    }

    pub fn config(&self) -> &Config {
        &self.cfg
    }

    async fn plant(&self, infra: Infra) -> Result<(Plant, Events), Error> {
        Plant::start(self.cfg.clone(), self.gate.clone(), infra).await
    }

    /// Logs in to the ticker plant (live market data).
    pub async fn ticker(&self) -> Result<(TickerPlant, Events), Error> {
        let (p, ev) = self.plant(Infra::Ticker).await?;
        Ok((TickerPlant::new(p), ev))
    }

    /// Logs in to the history plant (replays and live bars).
    pub async fn history(&self) -> Result<(HistoryPlant, Events), Error> {
        let (p, ev) = self.plant(Infra::History).await?;
        Ok((HistoryPlant::new(p), ev))
    }
}

/// The systems a gateway serves (no login needed).
pub async fn list_systems(url: &str) -> Result<Vec<System>, Error> {
    let rp = ask(url, rti::RequestRithmicSystemInfo::new()).await?;
    Ok(rp.iter().flat_map(|r| r.system_name.iter().enumerate().map(|(i, n)| System { name: n.clone(), aggregated_quotes: r.has_aggregated_quotes.get(i).copied().unwrap_or(false) })).collect())
}

/// The gateways of a system (no login needed).
pub async fn list_gateways(url: &str, system: &str) -> Result<Vec<Gateway>, Error> {
    let mut m = rti::RequestRithmicSystemGatewayInfo::new();
    m.system_name = Some(system.into());
    let rp = ask(url, m).await?;
    Ok(rp.iter().flat_map(|r| r.gateway_name.iter().zip(&r.gateway_uri).map(|(n, u)| Gateway { name: n.clone(), url: u.clone() })).collect())
}

/// One request on a fresh connection, without logging in; then the connection closes.
async fn ask<R: Request>(url: &str, mut m: R) -> Result<Vec<R::Answer>, Error> {
    let mut ws = plant::connect(url).await?;
    m.tag("ask".into());
    ws.send(WsMessage::binary(wire::frame(&m.encode_to_vec(), Framing::Raw))).await.map_err(|e| Error::Closed(e.to_string()))?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let mut out = Vec::new();
    let result = loop {
        let msg = match tokio::time::timeout_at(deadline, ws.next()).await {
            Err(_) => break Err(Error::Timeout(format!("template {}", R::ID))),
            Ok(None) | Ok(Some(Ok(WsMessage::Close(_)))) => break Err(Error::Closed("closed before answering".into())),
            Ok(Some(Err(e))) => break Err(Error::Closed(e.to_string())),
            Ok(Some(Ok(WsMessage::Binary(b)))) => b,
            Ok(Some(Ok(_))) => continue,
        };
        let body = wire::payload(&msg);
        if wire::template_id(body) != Some(R::Answer::ID) {
            continue;
        }
        let env = Envelope::decode(body).map_err(|e| Error::Decode(e.to_string()))?;
        out.push(R::Answer::decode(body).map_err(|e| Error::Decode(e.to_string()))?);
        match env.end() {
            // More frames follow.
            None if !env.rq_handler_rp_code.is_empty() => continue,
            Some(c) if !c.is_ok() && !c.is_no_data() => break Err(Error::Rithmic { code: c.code, text: c.text }),
            _ => break Ok(out),
        }
    };
    let _ = ws.close(None).await;
    result
}
