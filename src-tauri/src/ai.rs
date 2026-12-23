//! The in-app AI panel's connection to AI providers (Claude, Gemini, OpenAI), with the user's
//! own API keys.
//!
//! The window builds each provider's request and reads its streamed reply; this module adds the
//! key and sends it. Keys stay here: the window only learns whether one is set (and its last
//! characters), requests can only go to the providers' own API addresses, and the key file
//! is readable by the user alone where the system supports it.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager};

pub const PROVIDERS: [&str; 3] = ["anthropic", "gemini", "openai"];
/// No data for this long while streaming: the request is given up.
const IDLE: Duration = Duration::from_secs(180);

#[derive(Default)]
pub struct AiState {
    running: Mutex<HashMap<u64, tauri::async_runtime::JoinHandle<()>>>,
}

fn keys_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("ai-keys.json"))
}

fn read_keys(file: &Path) -> HashMap<String, String> {
    std::fs::read_to_string(file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn write_keys(file: &Path, keys: &HashMap<String, String>) -> Result<(), String> {
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    std::fs::write(file, serde_json::to_string_pretty(keys).unwrap()).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// "sk-ant-…a1b2": enough to recognize a key, not to use it.
pub fn mask(key: &str) -> String {
    let tail: String = key.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
    let head: String = key.chars().take(6).collect();
    if key.chars().count() <= 12 {
        format!("…{tail}")
    } else {
        format!("{head}…{tail}")
    }
}

fn check_provider(p: &str) -> Result<(), String> {
    if PROVIDERS.contains(&p) {
        Ok(())
    } else {
        Err(format!("Unknown AI provider: {p}"))
    }
}

/// A model id safe to put in a URL path.
fn check_model(m: &str) -> Result<(), String> {
    if !m.is_empty() && m.len() < 120 && m.chars().all(|c| c.is_ascii_alphanumeric() || "._-:/".contains(c)) && !m.contains("..") {
        Ok(())
    } else {
        Err(format!("Not a model name: {m}"))
    }
}

/// A request ready to send: URL, headers, body.
pub type Request = (String, Vec<(String, String)>, Value);

/// The request for a streamed reply: URL, headers, and the body as the provider wants it.
pub fn stream_request(provider: &str, model: &str, key: &str, mut body: Value) -> Result<Request, String> {
    check_model(model)?;
    match provider {
        "anthropic" => {
            body["model"] = json!(model);
            body["stream"] = json!(true);
            Ok(("https://api.anthropic.com/v1/messages".into(), vec![("x-api-key".into(), key.into()), ("anthropic-version".into(), "2023-06-01".into())], body))
        }
        "gemini" => {
            let m = model.trim_start_matches("models/");
            Ok((format!("https://generativelanguage.googleapis.com/v1beta/models/{m}:streamGenerateContent?alt=sse"), vec![("x-goog-api-key".into(), key.into())], body))
        }
        "openai" => {
            body["model"] = json!(model);
            body["stream"] = json!(true);
            Ok(("https://api.openai.com/v1/chat/completions".into(), vec![("authorization".into(), format!("Bearer {key}"))], body))
        }
        p => Err(format!("Unknown AI provider: {p}")),
    }
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder().connect_timeout(Duration::from_secs(15)).build().map_err(|e| e.to_string())
}

/// The message in a provider's error reply, or the reply itself.
fn error_text(status: u16, body: &str) -> String {
    let msg = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            let e = if v.is_array() { v[0]["error"].clone() } else { v["error"].clone() };
            e["message"].as_str().map(str::to_string).or_else(|| e.as_str().map(str::to_string))
        })
        .unwrap_or_else(|| body.chars().take(400).collect());
    let hint = match status {
        401 | 403 => " (check the API key in Settings → AI)",
        429 => " (rate limit or quota reached: wait a moment, or check your plan)",
        _ => "",
    };
    format!("HTTP {status}: {msg}{hint}")
}

#[derive(Serialize)]
pub struct KeyInfo {
    provider: &'static str,
    /// The key's start and end, or None when no key is set.
    key: Option<String>,
}

/// Which providers have a key.
#[tauri::command]
pub fn ai_keys(app: tauri::AppHandle) -> Result<Vec<KeyInfo>, String> {
    let keys = read_keys(&keys_file(&app)?);
    Ok(PROVIDERS.iter().map(|p| KeyInfo { provider: p, key: keys.get(*p).map(|k| mask(k)) }).collect())
}

/// Sets (or with None removes) a provider's API key.
#[tauri::command]
pub fn ai_set_key(app: tauri::AppHandle, provider: String, key: Option<String>) -> Result<(), String> {
    check_provider(&provider)?;
    let file = keys_file(&app)?;
    let mut keys = read_keys(&file);
    match key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty()) {
        Some(k) => keys.insert(provider, k),
        None => keys.remove(&provider),
    };
    write_keys(&file, &keys)
}

#[derive(Serialize)]
pub struct ModelInfo {
    id: String,
    name: String,
    /// Unix seconds, when the provider says.
    created: Option<i64>,
}

/// The provider's models (also checks the key works).
#[tauri::command]
pub async fn ai_models(app: tauri::AppHandle, provider: String) -> Result<Vec<ModelInfo>, String> {
    check_provider(&provider)?;
    let key = read_keys(&keys_file(&app)?).remove(&provider).ok_or("No API key set")?;
    let c = client()?;
    let req = match provider.as_str() {
        "anthropic" => c.get("https://api.anthropic.com/v1/models?limit=100").header("x-api-key", &key).header("anthropic-version", "2023-06-01"),
        "gemini" => c.get("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000").header("x-goog-api-key", &key),
        _ => c.get("https://api.openai.com/v1/models").header("authorization", format!("Bearer {key}")),
    };
    let r = req.timeout(Duration::from_secs(30)).send().await.map_err(|e| format!("Can't reach the provider: {e}"))?;
    let status = r.status().as_u16();
    let text = r.text().await.map_err(|e| e.to_string())?;
    if status >= 300 {
        return Err(error_text(status, &text));
    }
    let v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    Ok(parse_models(&provider, &v))
}

pub fn parse_models(provider: &str, v: &Value) -> Vec<ModelInfo> {
    let mut out = Vec::new();
    if provider == "gemini" {
        for m in v["models"].as_array().into_iter().flatten() {
            let methods = m["supportedGenerationMethods"].as_array();
            if !methods.is_some_and(|a| a.iter().any(|x| x == "generateContent")) {
                continue;
            }
            let id = m["name"].as_str().unwrap_or("").trim_start_matches("models/").to_string();
            let name = m["displayName"].as_str().unwrap_or(&id).to_string();
            out.push(ModelInfo { id, name, created: None });
        }
    } else {
        for m in v["data"].as_array().into_iter().flatten() {
            let id = m["id"].as_str().unwrap_or("").to_string();
            let name = m["display_name"].as_str().unwrap_or(&id).to_string();
            let created = m["created"].as_i64().or_else(|| m["created_at"].as_str().and_then(parse_rfc3339));
            out.push(ModelInfo { id, name, created });
        }
    }
    out
}

/// Seconds from "2026-02-05T00:00:00Z" (the date part is enough to sort models).
fn parse_rfc3339(s: &str) -> Option<i64> {
    let y: i64 = s.get(0..4)?.parse().ok()?;
    let m: i64 = s.get(5..7)?.parse().ok()?;
    let d: i64 = s.get(8..10)?.parse().ok()?;
    Some(((y - 1970) * 372 + (m - 1) * 31 + (d - 1)) * 86400)
}

/// Sends a request and streams the reply's lines to the window that asked as "ai-event"
/// {id, lines} batches, then {id, done} or {id, error}.
#[tauri::command]
pub fn ai_stream(app: tauri::AppHandle, window: tauri::Window, state: tauri::State<'_, AiState>, id: u64, provider: String, model: String, body: Value) -> Result<(), String> {
    check_provider(&provider)?;
    let key = read_keys(&keys_file(&app)?).remove(&provider).ok_or_else(|| "No API key set for this provider (Settings → AI)".to_string())?;
    let (url, headers, body) = stream_request(&provider, &model, &key, body)?;
    let handle = app.clone();
    let label = window.label().to_string();
    let task = tauri::async_runtime::spawn(async move {
        let emit = |v: Value| {
            let _ = handle.emit_to(label.as_str(), "ai-event", v);
        };
        match run_stream(&url, &headers, &body, |lines| emit(json!({ "id": id, "lines": lines }))).await {
            Ok(()) => emit(json!({ "id": id, "done": true })),
            Err(e) => emit(json!({ "id": id, "error": e })),
        }
        if let Some(st) = handle.try_state::<AiState>() {
            st.running.lock().unwrap().remove(&id);
        }
    });
    state.running.lock().unwrap().insert(id, task);
    Ok(())
}

async fn run_stream(url: &str, headers: &[(String, String)], body: &Value, mut on_lines: impl FnMut(Vec<String>)) -> Result<(), String> {
    let mut req = client()?.post(url).json(body);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    let mut r = req.send().await.map_err(|e| format!("Can't reach the provider (check your internet connection): {e}"))?;
    let status = r.status().as_u16();
    if status >= 300 {
        let text = r.text().await.unwrap_or_default();
        return Err(error_text(status, &text));
    }
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let chunk = match tokio::time::timeout(IDLE, r.chunk()).await {
            Err(_) => return Err("The provider stopped sending (timed out).".into()),
            Ok(Err(e)) => return Err(format!("The connection broke: {e}")),
            Ok(Ok(None)) => break,
            Ok(Ok(Some(c))) => c,
        };
        buf.extend_from_slice(&chunk);
        let mut lines = Vec::new();
        while let Some(p) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=p).collect();
            let s = String::from_utf8_lossy(&line).trim_end_matches(['\r', '\n']).to_string();
            if !s.is_empty() {
                lines.push(s);
            }
        }
        if !lines.is_empty() {
            on_lines(lines);
        }
    }
    let rest = String::from_utf8_lossy(&buf).trim().to_string();
    if !rest.is_empty() {
        on_lines(vec![rest]);
    }
    Ok(())
}

/// Stops a streaming request.
#[tauri::command]
pub fn ai_cancel(state: tauri::State<'_, AiState>, id: u64) {
    if let Some(t) = state.running.lock().unwrap().remove(&id) {
        t.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_keys() {
        assert_eq!(mask("sk-ant-api03-abcdefghijklmnop-wxyz"), "sk-ant…wxyz");
        assert_eq!(mask("short1234"), "…1234");
    }

    #[test]
    fn builds_requests() {
        let (url, h, b) = stream_request("anthropic", "claude-sonnet-5-5", "k", json!({"messages": []})).unwrap();
        assert_eq!(url, "https://api.anthropic.com/v1/messages");
        assert_eq!(b["model"], "claude-sonnet-5-5");
        assert_eq!(b["stream"], true);
        assert!(h.iter().any(|(k, v)| k == "x-api-key" && v == "k"));
        let (url, _, b) = stream_request("gemini", "models/gemini-3.6-flash", "k", json!({"contents": []})).unwrap();
        assert_eq!(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:streamGenerateContent?alt=sse");
        assert!(b.get("model").is_none());
        let (url, h, _) = stream_request("openai", "gpt-6.2-sol", "k", json!({})).unwrap();
        assert_eq!(url, "https://api.openai.com/v1/chat/completions");
        assert!(h.iter().any(|(k, v)| k == "authorization" && v == "Bearer k"));
        // Nothing can be steered elsewhere through the model name.
        assert!(stream_request("gemini", "../../x?", "k", json!({})).is_err());
        assert!(stream_request("gemini", "x@evil.example", "k", json!({})).is_err());
        assert!(stream_request("other", "m", "k", json!({})).is_err());
    }

    #[test]
    fn parses_model_lists() {
        let g = parse_models("gemini", &json!({"models": [
            {"name": "models/gemini-3.6-flash", "displayName": "Gemini 3.6 Flash", "supportedGenerationMethods": ["generateContent", "countTokens"]},
            {"name": "models/text-embedding-004", "supportedGenerationMethods": ["embedContent"]}
        ]}));
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].id, "gemini-3.6-flash");
        let a = parse_models("anthropic", &json!({"data": [{"id": "claude-sonnet-5-5", "display_name": "Claude Sonnet 5.5", "created_at": "2026-05-01T00:00:00Z"}]}));
        assert_eq!(a[0].name, "Claude Sonnet 5.5");
        assert!(a[0].created.is_some());
        let o = parse_models("openai", &json!({"data": [{"id": "gpt-6.2-sol", "created": 1763000000}]}));
        assert_eq!(o[0].created, Some(1763000000));
    }

    #[test]
    fn error_messages() {
        assert_eq!(error_text(401, r#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#), "HTTP 401: invalid x-api-key (check the API key in Settings → AI)");
        assert!(error_text(429, r#"[{"error":{"code":429,"message":"Quota exceeded"}}]"#).contains("Quota exceeded"));
        assert_eq!(error_text(500, "oops"), "HTTP 500: oops");
    }

    #[test]
    fn streams_lines_from_a_server() {
        // A tiny HTTP server that sends an SSE reply in odd-sized pieces.
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = s.read(&mut buf);
            let body = "event: a\r\ndata: {\"x\":1}\r\n\r\ndata: {\"x\":2}\n\ndata: [DONE]";
            let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n", body.len()).as_bytes());
            for piece in body.as_bytes().chunks(7) {
                let _ = s.write_all(piece);
                let _ = s.flush();
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        let mut got = Vec::new();
        rt.block_on(run_stream(&format!("http://127.0.0.1:{port}/"), &[], &json!({}), |l| got.extend(l))).unwrap();
        assert_eq!(got, vec!["event: a", "data: {\"x\":1}", "data: {\"x\":2}", "data: [DONE]"]);
    }
}
