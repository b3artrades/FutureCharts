use crate::wire::Framing;
use std::fmt;
use std::time::Duration;

/// Rithmic's test system: open to any app, no conformance review needed (it has no history).
pub const TEST_URL: &str = "wss://rituz00100.rithmic.com:443";
pub const TEST_SYSTEM: &str = "Rithmic Test";
/// Production entry point (it lists systems and their gateways; Chicago is the default gateway).
pub const PROD_URL: &str = "wss://rprotocol.rithmic.com:443";
/// The protocol version this crate's protos are (SDK 0.91.0.0, `proto/change_log`).
pub const TEMPLATE_VERSION: &str = "5.55";

#[derive(Clone, Default)]
pub struct Credentials {
    pub user: String,
    pub password: String,
    /// "Rithmic Test", "Rithmic 01", a prop firm's system… (see `list_systems`).
    pub system_name: String,
    /// The app name Rithmic approved (with its 4-character prefix, e.g. "abcd:MyApp"); any
    /// name works on Rithmic Test.
    pub app_name: String,
    pub app_version: String,
}

impl fmt::Debug for Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Credentials")
            .field("user", &self.user)
            .field("password", &"***")
            .field("system_name", &self.system_name)
            .field("app_name", &self.app_name)
            .field("app_version", &self.app_version)
            .finish()
    }
}

/// How a plant reconnects after its connection drops: exponential backoff from `first` up to
/// `max`, with up to a quarter more at random so plants don't retry in lockstep.
#[derive(Clone, Debug)]
pub struct Reconnect {
    pub first: Duration,
    pub max: Duration,
    /// Give up after this many failed attempts in a row (None: never).
    pub max_attempts: Option<u32>,
}

impl Default for Reconnect {
    fn default() -> Self {
        Reconnect { first: Duration::from_secs(1), max: Duration::from_secs(60), max_attempts: None }
    }
}

impl Reconnect {
    /// The wait before attempt `n` (1 = the first retry).
    pub fn delay(&self, n: u32) -> Duration {
        let base = self.first.saturating_mul(1u32 << n.saturating_sub(1).min(16)).min(self.max);
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
        base + base.mul_f64(f64::from(nanos % 1000) / 4000.0)
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    /// The gateway, `wss://host:port` (`TEST_URL`, or one from `list_gateways`).
    pub url: String,
    pub credentials: Credentials,
    pub framing: Framing,
    pub reconnect: Reconnect,
    /// Longest wait for an answer, and between the frames of a long one (history).
    pub request_timeout: Duration,
    /// Shortest time between two logins of this client's plants: logging in several plants
    /// a fraction of a second apart can get them logged out.
    pub login_gap: Duration,
    /// A second forced logout within this time means another app holds the login: the plant
    /// then waits for `reconnect()` instead of logging in again.
    pub forced_logout_window: Duration,
    /// Wait before logging in again after a (first) forced logout.
    pub forced_logout_retry: Duration,
    /// Ticker plant: ask for aggregated quotes (None leaves it to the server: tick by tick).
    pub aggregated_quotes: Option<bool>,
}

impl Config {
    pub fn new(url: impl Into<String>, credentials: Credentials) -> Self {
        Config {
            url: url.into(),
            credentials,
            framing: Framing::Raw,
            reconnect: Reconnect::default(),
            request_timeout: Duration::from_secs(30),
            login_gap: Duration::from_millis(1500),
            forced_logout_window: Duration::from_secs(600),
            forced_logout_retry: Duration::from_secs(5),
            aggregated_quotes: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backs_off_and_hides_the_password() {
        let r = Reconnect::default();
        let d1 = r.delay(1);
        assert!(d1 >= Duration::from_secs(1) && d1 <= Duration::from_millis(1250), "{d1:?}");
        let d3 = r.delay(3);
        assert!(d3 >= Duration::from_secs(4) && d3 <= Duration::from_secs(5), "{d3:?}");
        assert!(r.delay(30) <= Duration::from_secs(75));
        let c = Credentials { user: "u".into(), password: "hunter2".into(), ..Default::default() };
        assert!(!format!("{c:?}").contains("hunter2"));
    }
}
