//! MCP server: lets AI apps the user already has (Claude Desktop, Codex, Cursor, Gemini CLI)
//! use FutureCharts' tools — read charts and bars, write and run Chartscript, add indicators.
//!
//! - `protocol`: the MCP messages. The tool list is `src/mcp/tools.json`.
//! - `http`: the app's endpoint on 127.0.0.1 (token-protected).
//! - `bridge`: `futurecharts --mcp`, the stdio program AI apps start; it forwards to the app.
//!
//! Tools run in a chart window (where the charts and scripts live): a call becomes an
//! "mcp-request" event to the chart window used last, and that window answers with `mcp_reply`.

pub mod bridge;
pub mod http;
pub mod protocol;

use protocol::Caller;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager};
use tokio::sync::{oneshot, watch};

/// The app's identifier (tauri.conf.json): its data folder's name.
pub const IDENTIFIER: &str = "com.b3ar.charts";
/// Port tried first, so HTTP clients configured with a URL keep working across restarts.
pub const DEFAULT_PORT: u16 = 47619;
/// The name AI apps list the server under.
pub const SERVER_KEY: &str = "futurecharts";
/// The name used before the rename: replaced when the app is added to an AI app again.
pub const LEGACY_KEY: &str = "b3ar-charts";
const CALL_TIMEOUT: Duration = Duration::from_secs(120);

/// The app's data folder, worked out the way Tauri does (the bridge runs without Tauri).
pub fn data_dir() -> Option<PathBuf> {
    let base = if cfg!(windows) {
        std::env::var_os("APPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"))
    } else {
        std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
    };
    base.map(|b| b.join(IDENTIFIER))
}

pub fn endpoint_file(data: &Path) -> PathBuf {
    data.join("mcp.json")
}

/// Where the copy of this program that AI apps start lives.
pub fn bridge_path(data: &Path) -> PathBuf {
    data.join("mcp").join(if cfg!(windows) { "futurecharts-mcp.exe" } else { "futurecharts-mcp" })
}

/// Copies this program into the data folder for AI apps to start (as `--mcp`). AI apps keep it
/// running while they're open, and Windows can't replace a running .exe: pointing them at the
/// app's own file would block updates and rebuilds of it. The copy is refreshed when the app
/// changes, unless it's running right then (it only forwards messages, so an older copy works).
pub fn ensure_bridge(data: &Path) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dst = bridge_path(data);
    let fresh = match (std::fs::metadata(&exe), std::fs::metadata(&dst)) {
        (Ok(a), Ok(b)) => a.len() == b.len() && b.modified().ok() >= a.modified().ok(),
        _ => false,
    };
    if fresh {
        return Ok(dst);
    }
    std::fs::create_dir_all(dst.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = dst.with_extension("new");
    let copied = std::fs::copy(&exe, &tmp).and_then(|_| std::fs::rename(&tmp, &dst));
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&tmp);
        if !dst.exists() {
            return Err(format!("Can't copy the AI connection program to {}: {e}", dst.display()));
        }
    }
    Ok(dst)
}

/// Port and token of a running, enabled app.
pub fn read_endpoint(file: &Path) -> Option<(u16, String)> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    let port = u16::try_from(v["port"].as_u64()?).ok()?;
    Some((port, v["token"].as_str()?.to_string()))
}

fn new_token() -> String {
    use std::hash::{BuildHasher, Hasher};
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    (0..4)
        .map(|i| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(nanos);
            h.write_u32(std::process::id());
            h.write_usize(i);
            format!("{:016x}", h.finish())
        })
        .collect()
}

/// The token in `mcp.json`, kept across restarts (made the first time).
fn load_token(file: &Path) -> String {
    std::fs::read_to_string(file)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["token"].as_str().map(str::to_string))
        .filter(|t| t.len() >= 32)
        .unwrap_or_else(new_token)
}

/// Whether AI connections were left on (they start again with the app).
fn read_enabled(file: &Path) -> bool {
    std::fs::read_to_string(file).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()).is_some_and(|v| v["enabled"] == true)
}

fn write_endpoint(file: &Path, port: Option<u16>, token: &str) -> Result<(), String> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let v = json!({ "enabled": port.is_some(), "port": port, "token": token, "pid": std::process::id(), "note": "FutureCharts AI connections (MCP). Delete this file to make a new token." });
    std::fs::write(file, serde_json::to_string_pretty(&v).unwrap()).map_err(|e| e.to_string())
}

#[derive(Default)]
struct Inner {
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    seq: AtomicU64,
    server: Mutex<Option<(u16, watch::Sender<bool>)>>,
    /// The last AI app that connected (its clientInfo name).
    client: Mutex<String>,
    /// Chart windows listening for calls (labels, set by `mcp_ready`), oldest first.
    ready: Mutex<Vec<String>>,
    /// The chart window that had the focus last: calls go there.
    focused: Mutex<Option<String>>,
}

impl Inner {
    /// Where a call goes: the window used last if it listens, else the oldest that does.
    fn target(&self) -> Option<String> {
        let ready = self.ready.lock().unwrap();
        let focused = self.focused.lock().unwrap();
        match focused.as_ref() {
            Some(f) if ready.contains(f) => Some(f.clone()),
            _ => ready.first().cloned(),
        }
    }
}

#[derive(Clone, Default)]
pub struct McpState {
    inner: Arc<Inner>,
}

#[derive(Serialize)]
pub struct Status {
    enabled: bool,
    port: Option<u16>,
    client: String,
    /// What AI apps run: this program with `--mcp`.
    command: String,
    args: Vec<&'static str>,
    file: String,
    url: Option<String>,
    token: Option<String>,
}

impl McpState {
    /// A chart window got the focus: AI calls go to it from now on.
    pub fn window_focused(&self, label: &str) {
        *self.inner.focused.lock().unwrap() = Some(label.to_string());
    }

    /// A chart window closed: it no longer answers calls.
    pub fn window_closed(&self, label: &str) {
        self.inner.ready.lock().unwrap().retain(|l| l != label);
        let mut f = self.inner.focused.lock().unwrap();
        if f.as_deref() == Some(label) {
            *f = None;
        }
    }

    /// At startup: turns AI connections back on if they were on when the app closed.
    pub fn autostart(&self, app: &tauri::AppHandle) {
        let Ok(dir) = app.path().app_data_dir() else { return };
        if read_enabled(&endpoint_file(&dir)) {
            if let Err(e) = self.start(app) {
                eprintln!("MCP server: {e}");
            }
        }
    }

    fn status(&self, app: &tauri::AppHandle) -> Status {
        let port = self.inner.server.lock().unwrap().as_ref().map(|(p, _)| *p);
        let data = app.path().app_data_dir().unwrap_or_default();
        let file = endpoint_file(&data);
        let bridge = bridge_path(&data);
        let command = if bridge.exists() { bridge } else { std::env::current_exe().unwrap_or_default() };
        let token = port.and_then(|_| read_endpoint(&file).map(|(_, t)| t));
        Status {
            enabled: port.is_some(),
            port,
            client: self.inner.client.lock().unwrap().clone(),
            command: command.display().to_string(),
            args: vec!["--mcp"],
            file: file.display().to_string(),
            url: port.map(|p| format!("http://127.0.0.1:{p}/mcp")),
            token,
        }
    }

    fn start(&self, app: &tauri::AppHandle) -> Result<(), String> {
        if self.inner.server.lock().unwrap().is_some() {
            return Ok(());
        }
        let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let file = endpoint_file(&data);
        let token = load_token(&file);
        // Keep the copy AI apps start up to date (best effort: it may be running).
        if let Err(e) = ensure_bridge(&data) {
            eprintln!("MCP bridge: {e}");
        }
        let listener = std::net::TcpListener::bind(("127.0.0.1", DEFAULT_PORT))
            .or_else(|_| std::net::TcpListener::bind(("127.0.0.1", 0)))
            .map_err(|e| format!("Can't open a local port: {e}"))?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        write_endpoint(&file, Some(port), &token)?;
        let (tx, rx) = watch::channel(false);
        let (inner, handle) = (self.inner.clone(), app.clone());
        let call: Arc<Caller> = Arc::new(move |name, args| {
            let (inner, handle) = (inner.clone(), handle.clone());
            Box::pin(async move { forward(&inner, &handle, name, args).await })
        });
        let inner = self.inner.clone();
        let on_client: Arc<http::OnClient> = Arc::new(move |name| *inner.client.lock().unwrap() = name);
        tauri::async_runtime::spawn(async move {
            match tokio::net::TcpListener::from_std(listener) {
                Ok(l) => http::serve(l, token, call, on_client, rx).await,
                Err(e) => eprintln!("MCP server: {e}"),
            }
        });
        *self.inner.server.lock().unwrap() = Some((port, tx));
        Ok(())
    }

    fn stop(&self, app: &tauri::AppHandle) {
        if let Some((_, tx)) = self.inner.server.lock().unwrap().take() {
            let _ = tx.send(true);
        }
        if let Ok(d) = app.path().app_data_dir() {
            let file = endpoint_file(&d);
            let token = load_token(&file);
            let _ = write_endpoint(&file, None, &token);
        }
        // Calls still waiting get an answer.
        for (_, tx) in self.inner.pending.lock().unwrap().drain() {
            let _ = tx.send(Err("AI connections were turned off in FutureCharts.".into()));
        }
    }
}

/// Runs a tool in the chart window used last and waits for its answer.
async fn forward(inner: &Inner, app: &tauri::AppHandle, name: String, args: Value) -> Result<Value, String> {
    // Right after launch the window may still be loading.
    let mut target = inner.target();
    for _ in 0..150 {
        if target.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        target = inner.target();
    }
    let Some(target) = target else {
        return Err("FutureCharts is still starting. Try again in a moment.".into());
    };
    let id = inner.seq.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = oneshot::channel();
    inner.pending.lock().unwrap().insert(id, tx);
    let client = inner.client.lock().unwrap().clone();
    if let Err(e) = app.emit_to(target.as_str(), "mcp-request", json!({ "id": id, "name": name, "args": args, "client": client })) {
        inner.pending.lock().unwrap().remove(&id);
        return Err(format!("FutureCharts couldn't run the tool: {e}"));
    }
    match tokio::time::timeout(CALL_TIMEOUT, rx).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => Err("FutureCharts dropped the call.".into()),
        Err(_) => {
            inner.pending.lock().unwrap().remove(&id);
            Err(format!("FutureCharts didn't answer within {} s.", CALL_TIMEOUT.as_secs()))
        }
    }
}

// ---------------------------------------------------------------- commands

/// Turns the local MCP endpoint on or off (Settings → AI). Returns the status.
#[tauri::command]
pub fn mcp_set_enabled(app: tauri::AppHandle, state: tauri::State<'_, McpState>, on: bool) -> Result<Status, String> {
    if on {
        state.start(&app)?;
    } else {
        state.stop(&app);
    }
    Ok(state.status(&app))
}

/// A chart window is listening for "mcp-request" events.
#[tauri::command]
pub fn mcp_ready(window: tauri::Window, state: tauri::State<'_, McpState>) {
    let mut ready = state.inner.ready.lock().unwrap();
    if !ready.iter().any(|l| l == window.label()) {
        ready.push(window.label().to_string());
    }
}

#[tauri::command]
pub fn mcp_status(app: tauri::AppHandle, state: tauri::State<'_, McpState>) -> Status {
    state.status(&app)
}

/// The window's answer to an "mcp-request": a CallToolResult, or an error message.
#[tauri::command]
pub fn mcp_reply(state: tauri::State<'_, McpState>, id: u64, result: Option<Value>, error: Option<String>) {
    if let Some(tx) = state.inner.pending.lock().unwrap().remove(&id) {
        let _ = tx.send(match (result, error) {
            (_, Some(e)) => Err(e),
            (Some(r), None) => Ok(r),
            (None, None) => Err("The tool returned nothing.".into()),
        });
    }
}

/// Adds FutureCharts to an AI app's settings ("claude", "cursor", "gemini", "codex").
/// Returns the files changed.
#[tauri::command]
pub fn mcp_install(app: tauri::AppHandle, client: String) -> Result<Vec<String>, String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let exe = ensure_bridge(&data)?.display().to_string();
    install(&client, &exe, home_dir().as_deref())
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

/// Claude Desktop's settings folders (the Microsoft Store version keeps its own).
fn claude_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if cfg!(windows) {
        if let Some(a) = std::env::var_os("APPDATA") {
            out.push(PathBuf::from(a).join("Claude"));
        }
        if let Some(l) = std::env::var_os("LOCALAPPDATA") {
            if let Ok(rd) = std::fs::read_dir(PathBuf::from(l).join("Packages")) {
                for e in rd.flatten() {
                    if e.file_name().to_string_lossy().starts_with("Claude_") {
                        out.push(e.path().join("LocalCache").join("Roaming").join("Claude"));
                    }
                }
            }
        }
    } else if cfg!(target_os = "macos") {
        out.extend(home.map(|h| h.join("Library/Application Support/Claude")));
    } else {
        out.extend(home.map(|h| h.join(".config/Claude")));
    }
    out
}

pub fn install(client: &str, exe: &str, home: Option<&Path>) -> Result<Vec<String>, String> {
    let entry = json!({ "command": exe, "args": ["--mcp"] });
    let need_home = || home.ok_or_else(|| "Can't find your home folder".to_string());
    match client {
        "claude" => {
            let dirs: Vec<PathBuf> = claude_dirs(home).into_iter().filter(|d| d.is_dir()).collect();
            if dirs.is_empty() {
                return Err("Claude Desktop doesn't seem to be installed (no Claude settings folder). Install it from claude.ai/download, open it once, then try again.".into());
            }
            dirs.iter().map(|d| merge_json(&d.join("claude_desktop_config.json"), &entry)).collect()
        }
        "cursor" => {
            let dir = need_home()?.join(".cursor");
            if !dir.is_dir() {
                return Err("Cursor doesn't seem to be installed (no .cursor folder in your home folder).".into());
            }
            Ok(vec![merge_json(&dir.join("mcp.json"), &entry)?])
        }
        "gemini" => {
            let dir = need_home()?.join(".gemini");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            Ok(vec![merge_json(&dir.join("settings.json"), &entry)?])
        }
        "codex" => {
            let dir = need_home()?.join(".codex");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            Ok(vec![merge_codex(&dir.join("config.toml"), exe)?])
        }
        _ => Err(format!("Unknown AI app: {client}")),
    }
}

/// Copies a settings file once before the first change, next to it.
fn backup(path: &Path) {
    let bak = PathBuf::from(format!("{}.futurecharts-backup", path.display()));
    if path.exists() && !bak.exists() {
        let _ = std::fs::copy(path, &bak);
    }
}

/// Sets `mcpServers["futurecharts"]` in a JSON settings file (removing the old "b3ar-charts" entry), keeping everything else.
fn merge_json(path: &Path, entry: &Value) -> Result<String, String> {
    let mut v: Value = match std::fs::read_to_string(path) {
        Ok(s) if !s.trim().is_empty() => serde_json::from_str(&s).map_err(|e| format!("{} isn't valid JSON ({e}); not changing it.", path.display()))?,
        _ => json!({}),
    };
    let obj = v.as_object_mut().ok_or_else(|| format!("{} isn't a JSON object; not changing it.", path.display()))?;
    let servers = obj.entry("mcpServers").or_insert_with(|| json!({}));
    let servers = servers.as_object_mut().ok_or_else(|| format!("mcpServers in {} isn't an object; not changing it.", path.display()))?;
    servers.remove(LEGACY_KEY);
    servers.insert(SERVER_KEY.to_string(), entry.clone());
    backup(path);
    std::fs::write(path, serde_json::to_string_pretty(&v).unwrap() + "\n").map_err(|e| format!("Can't write {}: {e}", path.display()))?;
    Ok(path.display().to_string())
}

/// Replaces (or adds) the `[mcp_servers.futurecharts]` table in Codex's config.toml, removing the old `b3ar-charts` one.
fn merge_codex(path: &Path, exe: &str) -> Result<String, String> {
    let old = std::fs::read_to_string(path).unwrap_or_default();
    let header = format!("[mcp_servers.{SERVER_KEY}]");
    let ours = |t: &str| [SERVER_KEY, LEGACY_KEY].iter().any(|k| t == format!("[mcp_servers.{k}]") || t.starts_with(&format!("[mcp_servers.{k}.")));
    let mut out = String::new();
    let mut skipping = false;
    for line in old.lines() {
        let t = line.trim();
        if ours(t) {
            skipping = true;
            continue;
        }
        if skipping && t.starts_with('[') {
            skipping = false;
        }
        if !skipping {
            out.push_str(line);
            out.push('\n');
        }
    }
    let out = out.trim_end().to_string();
    // A TOML literal string: no escaping of Windows backslashes.
    let block = format!("{header}\ncommand = '{exe}'\nargs = [\"--mcp\"]\n");
    let text = if out.is_empty() { block } else { format!("{out}\n\n{block}") };
    backup(path);
    std::fs::write(path, text).map_err(|e| format!("Can't write {}: {e}", path.display()))?;
    Ok(path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("b3ar-mcp-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn merges_json_settings() {
        let d = tmp("json");
        let f = d.join("claude_desktop_config.json");
        std::fs::write(&f, r#"{"mcpServers":{"other":{"command":"x"},"b3ar-charts":{"command":"old"}},"theme":"dark"}"#).unwrap();
        merge_json(&f, &json!({"command": "C:\\B3AR\\futurecharts.exe", "args": ["--mcp"]})).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&f).unwrap()).unwrap();
        assert_eq!(v["theme"], "dark");
        assert_eq!(v["mcpServers"]["other"]["command"], "x");
        assert_eq!(v["mcpServers"]["futurecharts"]["command"], "C:\\B3AR\\futurecharts.exe");
        assert!(v["mcpServers"].get("b3ar-charts").is_none(), "the old entry is removed");
        assert!(d.join("claude_desktop_config.json.futurecharts-backup").exists());
        // Broken JSON is left alone.
        std::fs::write(&f, "{ not json").unwrap();
        assert!(merge_json(&f, &json!({})).is_err());
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "{ not json");
    }

    #[test]
    fn merges_codex_toml() {
        let d = tmp("toml");
        let f = d.join("config.toml");
        std::fs::write(&f, "model = \"gpt-5\"\n\n[mcp_servers.b3ar-charts]\ncommand = 'old'\nargs = [\"--mcp\"]\n\n[mcp_servers.other]\ncommand = \"y\"\n").unwrap();
        merge_codex(&f, "C:\\B3AR\\futurecharts.exe").unwrap();
        let t = std::fs::read_to_string(&f).unwrap();
        assert!(t.contains("model = \"gpt-5\""));
        assert!(t.contains("[mcp_servers.other]\ncommand = \"y\""));
        assert!(!t.contains("'old'"));
        assert_eq!(t.matches("[mcp_servers.futurecharts]").count(), 1);
        assert!(!t.contains("[mcp_servers.b3ar-charts]"), "the old table is removed");
        assert!(t.contains("command = 'C:\\B3AR\\futurecharts.exe'"));
    }

    #[test]
    fn install_needs_the_app() {
        let d = tmp("home");
        assert!(install("cursor", "x", Some(&d)).is_err());
        std::fs::create_dir_all(d.join(".cursor")).unwrap();
        let files = install("cursor", "x", Some(&d)).unwrap();
        assert!(files[0].ends_with("mcp.json"));
        assert!(install("gemini", "x", Some(&d)).is_ok());
        assert!(install("nope", "x", Some(&d)).is_err());
    }

    #[test]
    fn endpoint_file_round_trip() {
        let d = tmp("ep");
        let f = endpoint_file(&d);
        assert!(read_endpoint(&f).is_none());
        let t = load_token(&f);
        assert_eq!(t.len(), 64);
        write_endpoint(&f, Some(4321), &t).unwrap();
        assert_eq!(read_endpoint(&f), Some((4321, t.clone())));
        assert_eq!(load_token(&f), t);
        assert!(read_enabled(&f));
        write_endpoint(&f, None, &t).unwrap();
        assert!(read_endpoint(&f).is_none());
        assert!(!read_enabled(&f));
    }
}
