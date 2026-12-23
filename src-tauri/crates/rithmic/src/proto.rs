//! The R|Protocol messages (generated from Rithmic's protos, package `rti`) and their template ids.

/// Messages generated from Rithmic's `.proto` files. They are proto2: optional fields are
/// `Option`s, with getters (`symbol()`) that give the default when unset.
#[allow(clippy::all, missing_docs, rustdoc::all)]
pub mod rti {
    include!(concat!(env!("OUT_DIR"), "/rti.rs"));
}

/// A message with its template id (every R|Protocol message names its type in field 154467).
pub trait Template: prost::Message + Default + Sized {
    const ID: i32;
    /// An empty message with the template id set.
    fn new() -> Self;
}

/// A request and the message type that answers it.
pub trait Request: Template {
    type Answer: Template;
    /// Sets `user_msg`, which the server echoes in its answer (it identifies the request).
    fn tag(&mut self, key: String);
}

macro_rules! templates {
    ($($name:ident = $id:literal),* $(,)?) => {
        $(impl Template for rti::$name {
            const ID: i32 = $id;
            fn new() -> Self {
                #[allow(clippy::needless_update)] // the messages with only a template id
                rti::$name { template_id: $id, ..Default::default() }
            }
        })*
    };
}

macro_rules! requests {
    ($($rq:ident => $rp:ident),* $(,)?) => {
        $(impl Request for rti::$rq {
            type Answer = rti::$rp;
            fn tag(&mut self, key: String) {
                self.user_msg = vec![key];
            }
        })*
    };
}

templates! {
    RequestLogin = 10, ResponseLogin = 11,
    RequestLogout = 12, ResponseLogout = 13,
    RequestReferenceData = 14, ResponseReferenceData = 15,
    RequestRithmicSystemInfo = 16, ResponseRithmicSystemInfo = 17,
    RequestHeartbeat = 18, ResponseHeartbeat = 19,
    RequestRithmicSystemGatewayInfo = 20, ResponseRithmicSystemGatewayInfo = 21,
    Reject = 75, ForcedLogout = 77,
    RequestMarketDataUpdate = 100, ResponseMarketDataUpdate = 101,
    RequestSearchSymbols = 109, ResponseSearchSymbols = 110,
    RequestFrontMonthContract = 113, ResponseFrontMonthContract = 114,
    RequestDepthByOrderSnapshot = 115, ResponseDepthByOrderSnapshot = 116,
    RequestDepthByOrderUpdates = 117, ResponseDepthByOrderUpdates = 118,
    LastTrade = 150, BestBidOffer = 151, OrderBook = 156,
    FrontMonthContractUpdate = 159, DepthByOrder = 160,
    RequestTimeBarUpdate = 200, ResponseTimeBarUpdate = 201,
    RequestTimeBarReplay = 202, ResponseTimeBarReplay = 203,
    RequestTickBarReplay = 206, ResponseTickBarReplay = 207,
    RequestResumeBars = 210, ResponseResumeBars = 211,
    TimeBar = 250, TickBar = 251,
}

requests! {
    RequestLogin => ResponseLogin,
    RequestLogout => ResponseLogout,
    RequestReferenceData => ResponseReferenceData,
    RequestRithmicSystemInfo => ResponseRithmicSystemInfo,
    RequestHeartbeat => ResponseHeartbeat,
    RequestRithmicSystemGatewayInfo => ResponseRithmicSystemGatewayInfo,
    RequestMarketDataUpdate => ResponseMarketDataUpdate,
    RequestSearchSymbols => ResponseSearchSymbols,
    RequestFrontMonthContract => ResponseFrontMonthContract,
    RequestDepthByOrderSnapshot => ResponseDepthByOrderSnapshot,
    RequestDepthByOrderUpdates => ResponseDepthByOrderUpdates,
    RequestTimeBarUpdate => ResponseTimeBarUpdate,
    RequestTimeBarReplay => ResponseTimeBarReplay,
    RequestTickBarReplay => ResponseTickBarReplay,
    RequestResumeBars => ResponseResumeBars,
}

/// The fields any message may carry: its template, and for answers the request id echoed back
/// and the response codes. Decoding a message as this skips everything else.
#[derive(Clone, PartialEq, prost::Message)]
pub struct Envelope {
    #[prost(int32, required, tag = "154467")]
    pub template_id: i32,
    #[prost(string, repeated, tag = "132760")]
    pub user_msg: Vec<String>,
    /// Present on every frame of an answer but the last: more frames follow.
    #[prost(string, repeated, tag = "132764")]
    pub rq_handler_rp_code: Vec<String>,
    /// Present on the last frame of an answer: "0", or an error code and its text.
    #[prost(string, repeated, tag = "132766")]
    pub rp_code: Vec<String>,
}

impl Envelope {
    /// The response code when this is the last frame of an answer.
    pub fn end(&self) -> Option<RpCode> {
        (self.rq_handler_rp_code.is_empty() && !self.rp_code.is_empty()).then(|| RpCode::from(&self.rp_code[..]))
    }
}

/// A response code: "0" (fine), or an error code and its text ("13", "permission denied").
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RpCode {
    pub code: String,
    pub text: String,
}

impl RpCode {
    pub fn is_ok(&self) -> bool {
        self.code == "0"
    }
    /// "7": the request was fine but there's nothing to send (no bars in the range, no front
    /// month during the maintenance window…).
    pub fn is_no_data(&self) -> bool {
        self.code == "7"
    }
}

impl From<&[String]> for RpCode {
    fn from(rp: &[String]) -> Self {
        RpCode { code: rp.first().cloned().unwrap_or_default(), text: rp.get(1..).map(|r| r.join(", ")).unwrap_or_default() }
    }
}
