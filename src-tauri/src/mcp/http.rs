//! The app's MCP endpoint: Streamable HTTP on 127.0.0.1, one POST per JSON-RPC message
//! (or batch), answered with plain JSON. No server-sent events: every tool answers once.
//!
//! Only this computer can connect (it listens on the loopback address), every request
//! needs the token from `mcp.json`, and requests a web page could send (an `Origin` that
//! isn't local) are refused.

use super::protocol::{self, Caller};
use serde_json::Value;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

const MAX_BODY: usize = 8 << 20;
const MAX_HEAD: usize = 32 << 10;

pub type OnClient = dyn Fn(String) + Send + Sync;

/// Accepts connections until `stop` turns true.
pub async fn serve(listener: TcpListener, token: String, call: Arc<Caller>, on_client: Arc<OnClient>, mut stop: watch::Receiver<bool>) {
    let token = Arc::new(token);
    loop {
        tokio::select! {
            _ = stop.changed() => {
                if *stop.borrow() { return; }
            }
            r = listener.accept() => {
                let Ok((sock, _)) = r else { continue };
                let (token, call, on_client, stop) = (token.clone(), call.clone(), on_client.clone(), stop.clone());
                tokio::spawn(async move {
                    let _ = connection(sock, &token, &*call, &*on_client, stop).await;
                });
            }
        }
    }
}

struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

/// Reads one request; None at a clean end of the connection.
async fn read_request(sock: &mut TcpStream, buf: &mut Vec<u8>) -> std::io::Result<Option<Request>> {
    let head_end = loop {
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p;
        }
        if buf.len() > MAX_HEAD {
            return Err(std::io::Error::other("request head too large"));
        }
        let mut chunk = [0u8; 8192];
        let n = sock.read(&mut chunk).await?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let method = first.next().unwrap_or("").to_string();
    let path = first.next().unwrap_or("").to_string();
    let headers: Vec<(String, String)> = lines.filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))).collect();
    let len: usize = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-length")).and_then(|(_, v)| v.parse().ok()).unwrap_or(0);
    if len > MAX_BODY {
        return Err(std::io::Error::other("request body too large"));
    }
    buf.drain(..head_end + 4);
    while buf.len() < len {
        let mut chunk = vec![0u8; (len - buf.len()).min(65536)];
        let n = sock.read(&mut chunk).await?;
        if n == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = buf.drain(..len).collect();
    Ok(Some(Request { method, path, headers, body }))
}

async fn respond(sock: &mut TcpStream, status: &str, kind: &str, body: &[u8], extra: &str) -> std::io::Result<()> {
    let head = format!("HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\n{extra}\r\n", body.len());
    sock.write_all(head.as_bytes()).await?;
    sock.write_all(body).await?;
    sock.flush().await
}

/// Browsers send Origin; the MCP clients we serve don't (or send a local one).
fn origin_ok(origin: Option<&str>) -> bool {
    match origin {
        None | Some("null") => true,
        Some(o) => {
            let host = o.split("://").nth(1).unwrap_or("").split(['/', ':']).next().unwrap_or("");
            host == "127.0.0.1" || host == "localhost" || host == "[::1]"
        }
    }
}

async fn connection(mut sock: TcpStream, token: &str, call: &Caller, on_client: &OnClient, stop: watch::Receiver<bool>) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let bearer = format!("Bearer {token}");
    loop {
        if *stop.borrow() {
            return Ok(());
        }
        let Some(req) = read_request(&mut sock, &mut buf).await? else {
            return Ok(());
        };
        let close = req.header("connection").is_some_and(|v| v.eq_ignore_ascii_case("close"));
        let path = req.path.split('?').next().unwrap_or("");
        if path != "/mcp" {
            respond(&mut sock, "404 Not Found", "text/plain", b"Not found", "").await?;
        } else if !origin_ok(req.header("origin")) {
            respond(&mut sock, "403 Forbidden", "text/plain", b"Requests from web pages are not allowed", "").await?;
        } else if req.header("authorization") != Some(bearer.as_str()) {
            respond(&mut sock, "401 Unauthorized", "text/plain", b"Missing or wrong token (see mcp.json in the FutureCharts data folder)", "").await?;
        } else {
            match req.method.as_str() {
                "POST" => match serde_json::from_slice::<Value>(&req.body) {
                    Err(e) => {
                        let body = protocol::error(&Value::Null, -32700, &format!("Parse error: {e}"));
                        respond(&mut sock, "400 Bad Request", "application/json", body.to_string().as_bytes(), "").await?;
                    }
                    Ok(msg) => {
                        let first = if let Value::Array(a) = &msg { a.first().cloned().unwrap_or(Value::Null) } else { msg.clone() };
                        if let Some(name) = protocol::client_name(&first) {
                            on_client(name);
                        }
                        match protocol::handle_body(&msg, call).await {
                            Some(reply) => respond(&mut sock, "200 OK", "application/json", reply.to_string().as_bytes(), "").await?,
                            None => respond(&mut sock, "202 Accepted", "text/plain", b"", "").await?,
                        }
                    }
                },
                // No server-initiated stream; ending a session needs nothing.
                "GET" => respond(&mut sock, "405 Method Not Allowed", "text/plain", b"", "Allow: POST, DELETE\r\n").await?,
                "DELETE" => respond(&mut sock, "200 OK", "text/plain", b"", "").await?,
                _ => respond(&mut sock, "405 Method Not Allowed", "text/plain", b"", "Allow: POST, DELETE\r\n").await?,
            }
        }
        if close {
            return Ok(());
        }
    }
}

/// Sends one message to the app's endpoint and returns the reply body ("" for 202).
/// Blocking: the stdio bridge runs it on its own threads.
pub fn post(port: u16, token: &str, body: &str) -> Result<String, PostError> {
    use std::io::{Read, Write};
    use std::time::Duration;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2)).map_err(|e| PostError::Unreachable(e.to_string()))?;
    // Long enough for a slow script run; the app times out its own calls first.
    s.set_read_timeout(Some(Duration::from_secs(150))).ok();
    let req = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes()).map_err(|e| PostError::Unreachable(e.to_string()))?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).map_err(|e| PostError::Failed(e.to_string()))?;
    let text = String::from_utf8_lossy(&raw);
    let (head, rest) = text.split_once("\r\n\r\n").ok_or_else(|| PostError::Failed("bad reply".into()))?;
    let status: u16 = head.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    match status {
        200 => Ok(rest.to_string()),
        202 => Ok(String::new()),
        401 => Err(PostError::Unauthorized),
        _ => Err(PostError::Failed(format!("HTTP {status}: {}", rest.trim()))),
    }
}

#[derive(Debug)]
pub enum PostError {
    /// Nothing listening: the app isn't running or AI connections are off.
    Unreachable(String),
    Unauthorized,
    Failed(String),
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn origins() {
        assert!(origin_ok(None));
        assert!(origin_ok(Some("http://localhost:3000")));
        assert!(origin_ok(Some("http://127.0.0.1")));
        assert!(!origin_ok(Some("https://evil.example")));
        assert!(!origin_ok(Some("http://localhost.evil.example")));
    }

    #[test]
    fn serves_over_http() {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = watch::channel(false);
        let call: Arc<Caller> = Arc::new(|name, _| Box::pin(async move { Ok(json!({ "content": [{ "type": "text", "text": name }] })) }));
        let seen = Arc::new(std::sync::Mutex::new(String::new()));
        let s2 = seen.clone();
        rt.spawn(serve(listener, "tok".into(), call, Arc::new(move |n| *s2.lock().unwrap() = n), rx));

        let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"test-client"}}}).to_string();
        let r: Value = serde_json::from_str(&post(port, "tok", &init).unwrap()).unwrap();
        assert_eq!(r["result"]["serverInfo"]["name"], "futurecharts");
        assert_eq!(*seen.lock().unwrap(), "test-client");
        let call = json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_chart","arguments":{}}}).to_string();
        let r: Value = serde_json::from_str(&post(port, "tok", &call).unwrap()).unwrap();
        assert_eq!(r["result"]["content"][0]["text"], "get_chart");
        assert_eq!(post(port, "tok", &json!({"jsonrpc":"2.0","method":"notifications/initialized"}).to_string()).unwrap(), "");
        assert!(matches!(post(port, "wrong", &init), Err(PostError::Unauthorized)));
        tx.send(true).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(matches!(post(port, "tok", &init), Err(PostError::Unreachable(_))));
    }
}
