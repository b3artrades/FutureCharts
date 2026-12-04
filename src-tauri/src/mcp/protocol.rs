//! MCP messages (JSON-RPC 2.0): initialize, ping, tools/list and tools/call.
//!
//! The tool list is `src/mcp/tools.json`, shared with the UI that runs the tools. Calls go
//! to a `Caller`: the running app forwards them to its window; the stdio bridge forwards
//! them to the app, or answers with an error when the app isn't reachable.

use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::OnceLock;

/// Protocol versions this server speaks, newest first.
pub const VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const TOOLS_JSON: &str = include_str!("../../../src/mcp/tools.json");

/// What a connected AI app reads when it connects (shared with the in-app AI panel).
pub const INSTRUCTIONS: &str = include_str!("../../../src/mcp/instructions.md");

pub type CallFuture = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;

/// Runs a tool by name with its arguments and returns the MCP CallToolResult (content, isError).
pub type Caller = dyn Fn(String, Value) -> CallFuture + Send + Sync;

pub fn tools() -> &'static Value {
    static TOOLS: OnceLock<Value> = OnceLock::new();
    TOOLS.get_or_init(|| serde_json::from_str(TOOLS_JSON).expect("src/mcp/tools.json is valid JSON"))
}

fn has_tool(name: &str) -> bool {
    tools().as_array().is_some_and(|a| a.iter().any(|t| t["name"] == name))
}

fn ok(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

pub fn error(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// A tool result that is only an error message (the AI sees it and can react).
pub fn tool_error(message: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": message }], "isError": true })
}

/// The `clientInfo.name` of an initialize request, if it is one.
pub fn client_name(msg: &Value) -> Option<String> {
    if msg["method"] == "initialize" {
        let info = &msg["params"]["clientInfo"];
        let name = info["title"].as_str().or_else(|| info["name"].as_str())?;
        return Some(name.to_string());
    }
    None
}

/// Handles one message. Notifications and responses get no reply (None).
pub async fn handle(msg: &Value, call: &Caller) -> Option<Value> {
    let id = msg.get("id")?;
    let Some(method) = msg["method"].as_str() else {
        // A response to something we never sent: ignore it.
        return None;
    };
    let params = &msg["params"];
    Some(match method {
        "initialize" => {
            let asked = params["protocolVersion"].as_str().unwrap_or("");
            let version = if VERSIONS.contains(&asked) { asked } else { VERSIONS[0] };
            ok(
                id,
                json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "futurecharts", "title": "FutureCharts", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": INSTRUCTIONS,
                }),
            )
        }
        "ping" => ok(id, json!({})),
        "tools/list" => ok(id, json!({ "tools": tools() })),
        "tools/call" => {
            let Some(name) = params["name"].as_str() else {
                return Some(error(id, -32602, "tools/call needs a tool name"));
            };
            if !has_tool(name) {
                return Some(error(id, -32602, &format!("Unknown tool: {name}")));
            }
            let args = match &params["arguments"] {
                Value::Null => json!({}),
                v => v.clone(),
            };
            match call(name.to_string(), args).await {
                Ok(result) => ok(id, result),
                Err(e) => ok(id, tool_error(&e)),
            }
        }
        // Capabilities we don't offer: empty lists keep clients that ask anyway happy.
        "resources/list" => ok(id, json!({ "resources": [] })),
        "resources/templates/list" => ok(id, json!({ "resourceTemplates": [] })),
        "prompts/list" => ok(id, json!({ "prompts": [] })),
        _ => error(id, -32601, &format!("Method not found: {method}")),
    })
}

/// Handles a request body: one message or a batch. None when nothing needs a reply.
pub async fn handle_body(body: &Value, call: &Caller) -> Option<Value> {
    match body {
        Value::Array(list) => {
            let mut out = Vec::new();
            for m in list {
                if let Some(r) = handle(m, call).await {
                    out.push(r);
                }
            }
            (!out.is_empty()).then_some(Value::Array(out))
        }
        m => handle(m, call).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn echo() -> Box<Caller> {
        Box::new(|name, args| Box::pin(async move { Ok(json!({ "content": [{ "type": "text", "text": format!("{name} {args}") }] })) }))
    }

    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
    }

    #[test]
    fn tool_list_is_valid() {
        let list = tools().as_array().unwrap();
        assert!(list.len() >= 10);
        for t in list {
            let name = t["name"].as_str().unwrap();
            assert!(name.chars().all(|c| c.is_ascii_lowercase() || c == '_'), "{name}");
            assert!(t["description"].as_str().unwrap().len() > 20, "{name}");
            assert_eq!(t["inputSchema"]["type"], "object", "{name}");
        }
    }

    #[test]
    fn initialize_negotiates_the_version() {
        let call = echo();
        rt().block_on(async {
            let r = handle(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"claude-ai"}}}), &*call).await.unwrap();
            assert_eq!(r["result"]["protocolVersion"], "2025-06-18");
            assert_eq!(r["result"]["serverInfo"]["name"], "futurecharts");
            let r = handle(&json!({"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}), &*call).await.unwrap();
            assert_eq!(r["result"]["protocolVersion"], VERSIONS[0]);
        });
    }

    #[test]
    fn calls_and_errors() {
        let call = echo();
        rt().block_on(async {
            // Notifications get no reply.
            assert!(handle(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}), &*call).await.is_none());
            let r = handle(&json!({"jsonrpc":"2.0","id":"a","method":"tools/call","params":{"name":"get_bars","arguments":{"count":5}}}), &*call).await.unwrap();
            assert_eq!(r["id"], "a");
            assert_eq!(r["result"]["content"][0]["text"], "get_bars {\"count\":5}");
            let r = handle(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"rm_rf"}}), &*call).await.unwrap();
            assert_eq!(r["error"]["code"], -32602);
            let r = handle(&json!({"jsonrpc":"2.0","id":4,"method":"nope"}), &*call).await.unwrap();
            assert_eq!(r["error"]["code"], -32601);
            // A failing call is a tool error the AI can read, not a protocol error.
            let failing: Box<Caller> = Box::new(|_, _| Box::pin(async { Err("FutureCharts isn't running".to_string()) }));
            let r = handle(&json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"get_chart"}}), &*failing).await.unwrap();
            assert_eq!(r["result"]["isError"], true);
            let batch = json!([{"jsonrpc":"2.0","id":6,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"}]);
            let r = handle_body(&batch, &*call).await.unwrap();
            assert_eq!(r.as_array().unwrap().len(), 1);
        });
    }
}
