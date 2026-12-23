use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    /// Couldn't reach the server (DNS, TCP, TLS or the WebSocket handshake).
    Connect(String),
    /// The connection dropped or was closed.
    Closed(String),
    /// Not connected right now (reconnecting, waiting for `reconnect()`, or closed).
    NotConnected,
    /// No answer (or no next frame of one) in time.
    Timeout(String),
    /// Rithmic refused the login: wrong user or password, no permission for the system or
    /// app name, an unsigned market data agreement…
    LoginRefused { code: String, text: String },
    /// Rithmic answered a request with an error code.
    Rithmic { code: String, text: String },
    /// A message couldn't be read.
    Decode(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Connect(e) => write!(f, "can't connect to Rithmic: {e}"),
            Error::Closed(e) => write!(f, "Rithmic connection closed: {e}"),
            Error::NotConnected => write!(f, "not connected to Rithmic"),
            Error::Timeout(e) => write!(f, "no answer from Rithmic: {e}"),
            Error::LoginRefused { code, text } => write!(f, "Rithmic refused the login: {} ({code})", if text.is_empty() { "no reason given" } else { text }),
            Error::Rithmic { code, text } => write!(f, "Rithmic error {code}: {text}"),
            Error::Decode(e) => write!(f, "unreadable message from Rithmic: {e}"),
        }
    }
}

impl std::error::Error for Error {}
