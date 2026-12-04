//! `futurecharts --mcp`: the program AI apps start (Claude Desktop, Codex, Cursor, Gemini CLI).
//!
//! It speaks MCP over stdin/stdout (one JSON message per line) and passes each message to
//! the running app's local endpoint (port and token from `mcp.json`). When the app isn't
//! running, it still answers: the AI app sees the tools, and calling one says to open
//! FutureCharts. Nothing but protocol messages is written to stdout.

use super::http::{post, PostError};
use super::protocol::{self, Caller};
use serde_json::Value;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub fn run(file: PathBuf) -> i32 {
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let (out, file) = (out.clone(), file.clone());
        // Each message on its own thread: a ping isn't stuck behind a slow script run.
        std::thread::spawn(move || {
            if let Some(reply) = answer(&line, &file) {
                let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
                let _ = writeln!(o, "{reply}");
                let _ = o.flush();
            }
        });
    }
    0
}

/// The reply to one line (None for notifications).
pub fn answer(line: &str, file: &std::path::Path) -> Option<String> {
    let msg: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => return Some(protocol::error(&Value::Null, -32700, &format!("Parse error: {e}")).to_string()),
    };
    let why = match super::read_endpoint(file) {
        Some((port, token)) => match post(port, &token, line) {
            Ok(body) => return (!body.trim().is_empty()).then(|| body.trim().to_string()),
            Err(PostError::Unreachable(_)) => "FutureCharts isn't running. Open it, then try again.".to_string(),
            Err(PostError::Unauthorized) => "FutureCharts refused the connection (its access token changed). Restart this AI app.".to_string(),
            Err(PostError::Failed(e)) => format!("FutureCharts didn't answer: {e}"),
        },
        None => "FutureCharts isn't running, or AI connections are turned off (Settings → AI in FutureCharts). Turn them on and try again.".to_string(),
    };
    // Answer here: tools are listed, and calls explain what to do.
    let why = Arc::new(why);
    let call: Box<Caller> = Box::new(move |_, _| {
        let why = why.clone();
        Box::pin(async move { Err((*why).clone()) })
    });
    let rt = tokio::runtime::Builder::new_current_thread().build().ok()?;
    rt.block_on(protocol::handle_body(&msg, &*call)).map(|v| v.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn answers_while_the_app_is_closed() {
        let file = std::env::temp_dir().join(format!("b3ar-mcp-test-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&file);
        let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}).to_string();
        let r: Value = serde_json::from_str(&answer(&init, &file).unwrap()).unwrap();
        assert_eq!(r["result"]["serverInfo"]["name"], "futurecharts");
        let list: Value = serde_json::from_str(&answer(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}).to_string(), &file).unwrap()).unwrap();
        assert!(list["result"]["tools"].as_array().unwrap().len() >= 10);
        let call: Value = serde_json::from_str(&answer(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_chart"}}).to_string(), &file).unwrap()).unwrap();
        assert_eq!(call["result"]["isError"], true);
        assert!(call["result"]["content"][0]["text"].as_str().unwrap().contains("isn't running"));
        assert!(answer(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}).to_string(), &file).is_none());
        // A port nobody listens on: same, with "isn't running".
        std::fs::write(&file, json!({"port": 1, "token": "x"}).to_string()).unwrap();
        let call: Value = serde_json::from_str(&answer(&json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_chart"}}).to_string(), &file).unwrap()).unwrap();
        assert!(call["result"]["content"][0]["text"].as_str().unwrap().contains("isn't running"));
        let _ = std::fs::remove_file(&file);
    }
}
