//! Rust core of the app.
//!
//! The chart UI runs on a sample data feed written in TypeScript, or replays
//! Databento MBO files indexed here (see `replay`).
//!
//! Live data (see `live`): the core connects to a venue's WebSocket feed,
//! rebuilds the order book, keeps the trades and 1-minute bars, and sends the
//! UI a batch of changes every 100 ms ("live-data" events). The UI's
//! `LiveFeed` (src/data/liveFeed.ts) implements the same `DataFeed` interface
//! as the sample and replay feeds, so the chart code doesn't change.

pub mod ai;
pub mod live;
pub mod mcp;
pub mod replay;
pub mod scripts;
pub mod splash;
pub mod windows;

use serde::Serialize;
use std::path::PathBuf;
use tauri::{Emitter, Manager};

#[derive(Serialize)]
struct CoreInfo {
    version: &'static str,
    feed: &'static str,
}

/// Lets the UI confirm it is running inside the desktop app (vs. a browser).
#[tauri::command]
fn core_info() -> CoreInfo {
    CoreInfo {
        version: env!("CARGO_PKG_VERSION"),
        feed: "sample",
    }
}

/// Per window (label): how many of its charts view each (venue, symbol).
type ViewerCounts = std::collections::HashMap<String, std::collections::HashMap<(String, String), u32>>;

/// Live symbols each chart window has open (label -> (venue, symbol) -> count), so a window
/// that closes without unsubscribing still lets go of them.
#[derive(Default)]
struct LiveViewers(std::sync::Mutex<ViewerCounts>);

impl LiveViewers {
    fn add(&self, label: &str, venue: &str, symbol: &str) {
        *self.0.lock().unwrap().entry(label.to_string()).or_default().entry((venue.to_string(), symbol.to_string())).or_default() += 1;
    }

    /// False when the window had no such viewer (nothing to unsubscribe).
    fn remove(&self, label: &str, venue: &str, symbol: &str) -> bool {
        let mut all = self.0.lock().unwrap();
        let Some(w) = all.get_mut(label) else { return false };
        let key = (venue.to_string(), symbol.to_string());
        let Some(n) = w.get_mut(&key) else { return false };
        *n -= 1;
        if *n == 0 {
            w.remove(&key);
        }
        true
    }

    fn take(&self, label: &str) -> Vec<((String, String), u32)> {
        self.0.lock().unwrap().remove(label).map(|m| m.into_iter().collect()).unwrap_or_default()
    }
}

/// Adds a viewer of a live symbol and returns its history, trades and book so far.
/// `backfill_hours` of past trades load in the background (footprint history).
#[tauri::command]
/// Raw binary (see `Snapshot::encode`): a busy symbol's trades as JSON would stall the window.
async fn live_subscribe(window: tauri::Window, hub: tauri::State<'_, live::LiveHub>, viewers: tauri::State<'_, LiveViewers>, venue: String, symbol: String, minutes: u32, backfill_hours: u32) -> Result<tauri::ipc::Response, String> {
    let snap = hub.subscribe(&venue, &symbol, minutes, backfill_hours).await?;
    viewers.add(window.label(), &venue, &symbol);
    Ok(tauri::ipc::Response::new(snap.encode()))
}

/// An open symbol's data again (after past trades were added in front).
#[tauri::command]
async fn live_snapshot(hub: tauri::State<'_, live::LiveHub>, venue: String, symbol: String, minutes: u32) -> Result<tauri::ipc::Response, String> {
    let snap = hub.snapshot(&venue, &symbol, minutes).await?;
    Ok(tauri::ipc::Response::new(snap.encode()))
}

/// Past trades the window lacks, holding `have` of them (raw binary, see `live::encode_past`).
#[tauri::command]
fn live_past(hub: tauri::State<'_, live::LiveHub>, venue: String, symbol: String, have: u64) -> Result<tauri::ipc::Response, String> {
    let (total, trades) = hub.past(&venue, &symbol, have)?;
    Ok(tauri::ipc::Response::new(live::encode_past(total, &trades)))
}

/// History candles of one size for a live symbol: `count` before `end` (unix s; none = up to now).
#[tauri::command]
async fn live_candles(hub: tauri::State<'_, live::LiveHub>, venue: String, symbol: String, granularity: u32, end: Option<i64>, count: u32) -> Result<live::BarCols, String> {
    hub.candles(&venue, &symbol, granularity, end, count).await
}

/// Every symbol a live source lists, most traded first.
#[tauri::command]
async fn live_products(hub: tauri::State<'_, live::LiveHub>, venue: String) -> Result<Vec<live::conn::ProductInfo>, String> {
    hub.products(&venue).await
}

#[tauri::command]
fn live_unsubscribe(window: tauri::Window, hub: tauri::State<'_, live::LiveHub>, viewers: tauri::State<'_, LiveViewers>, venue: String, symbol: String) {
    if viewers.remove(window.label(), &venue, &symbol) {
        hub.unsubscribe(&venue, &symbol);
    }
}

#[tauri::command]
fn live_status(hub: tauri::State<'_, live::LiveHub>) -> Vec<live::VenueStatus> {
    hub.status()
}

#[derive(Serialize)]
struct Recording {
    path: String,
    messages: u64,
    active: bool,
}

/// Starts (`on`) or stops recording every raw live message to a file in the
/// app's data folder ("recordings"). Returns the file.
#[tauri::command]
fn live_record(app: tauri::AppHandle, hub: tauri::State<'_, live::LiveHub>, on: bool) -> Result<Option<Recording>, String> {
    if on {
        if let Some((p, n)) = hub.recorder.active() {
            return Ok(Some(Recording { path: p.display().to_string(), messages: n, active: true }));
        }
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("recordings");
        let p = hub.recorder.start(&dir)?;
        Ok(Some(Recording { path: p.display().to_string(), messages: 0, active: true }))
    } else {
        Ok(hub.recorder.stop().map(|(p, n)| Recording { path: p.display().to_string(), messages: n, active: false }))
    }
}

/// Indexes any MBO day files in `dir` that have no cache yet (progress is sent as
/// "replay-progress" events) and returns every day in date order.
#[tauri::command]
async fn replay_open(app: tauri::AppHandle, dir: String) -> Result<Vec<replay::DayInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut last = std::time::Instant::now();
        replay::open_folder(&PathBuf::from(dir), &mut |p| {
            if last.elapsed().as_millis() >= 150 || p.done >= 0.99 {
                last = std::time::Instant::now();
                let _ = app.emit("replay-progress", p);
            }
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Raw bytes of one day's cache (see replay::write_cache for the layout).
#[tauri::command]
async fn replay_load(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || std::fs::read(&path).map_err(|e| format!("Can't read {path}: {e}")))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Decodes a header value sent with encodeURIComponent.
fn decode_header(req: &tauri::ipc::Request<'_>, name: &str, default: &str) -> String {
    let raw = req.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or(default);
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(b) = u8::from_str_radix(&raw[i + 1..i + 3], 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| default.to_string())
}

/// Asks where to save (a Save dialog) and writes the bytes sent as the request
/// body there: settings backups, chart images. Returns the path, or None when
/// cancelled. Only paths the user picked in the dialog are written.
#[tauri::command]
async fn save_file(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("expected the file's bytes".into());
    };
    let data = data.clone();
    let name = decode_header(&request, "x-name", "futurecharts");
    let kind = decode_header(&request, "x-kind", "File");
    let ext: String = decode_header(&request, "x-ext", "").chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let (tx, rx) = std::sync::mpsc::channel();
    let mut dialog = app.dialog().file().set_file_name(name);
    if !ext.is_empty() {
        dialog = dialog.add_filter(kind, &[ext.as_str()]);
    }
    dialog.save_file(move |p| {
        let _ = tx.send(p);
    });
    tauri::async_runtime::spawn_blocking(move || {
        let Some(fp) = rx.recv().ok().flatten() else {
            return Ok(None);
        };
        let path = fp.into_path().map_err(|e| e.to_string())?;
        std::fs::write(&path, &data).map_err(|e| format!("Can't write {}: {e}", path.display()))?;
        Ok(Some(path.display().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------- Chartscript files

fn scripts_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(scripts::scripts_dir(app.path().app_data_dir().map_err(|e| e.to_string())?))
}

#[tauri::command]
fn scripts_list(app: tauri::AppHandle) -> Result<Vec<scripts::ScriptFile>, String> {
    scripts::list(&scripts_dir(&app)?)
}

#[tauri::command]
fn script_read(app: tauri::AppHandle, id: String) -> Result<String, String> {
    scripts::read(&scripts_dir(&app)?, &id)
}

#[tauri::command]
fn script_write(app: tauri::AppHandle, id: String, code: String) -> Result<u64, String> {
    scripts::write(&scripts_dir(&app)?, &id, &code)
}

#[tauri::command]
fn script_remove(app: tauri::AppHandle, id: String) -> Result<(), String> {
    scripts::remove(&scripts_dir(&app)?, &id)
}

#[tauri::command]
fn script_rename(app: tauri::AppHandle, from: String, to: String) -> Result<(), String> {
    scripts::rename(&scripts_dir(&app)?, &from, &to)
}

#[tauri::command]
fn script_history(app: tauri::AppHandle, id: String) -> Result<Vec<u64>, String> {
    scripts::history(&scripts_dir(&app)?, &id)
}

#[tauri::command]
fn script_read_version(app: tauri::AppHandle, id: String, ts: u64) -> Result<String, String> {
    scripts::read_version(&scripts_dir(&app)?, &id, ts)
}

/// The scripts folder (to show the user where the files are).
#[tauri::command]
fn scripts_folder(app: tauri::AppHandle) -> Result<String, String> {
    let d = scripts_dir(&app)?;
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d.to_string_lossy().into_owned())
}

/// A system notification for an alert (Windows toast). Errors are only logged: an alert still
/// shows in the app and plays its sound.
#[tauri::command]
fn alert_notify(app: tauri::AppHandle, title: String, body: String) {
    use tauri_plugin_notification::NotificationExt;
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        eprintln!("notification failed: {e}");
    }
}

/// Data source keys as the window may see them (secrets masked).
#[tauri::command]
fn data_keys(keys: tauri::State<'_, live::keys::DataKeys>) -> live::keys::KeyMap {
    keys.masked()
}

/// Saves a data source's settings (empty values remove them) and reconnects it.
#[tauri::command]
fn data_set_keys(keys: tauri::State<'_, live::keys::DataKeys>, hub: tauri::State<'_, live::LiveHub>, provider: String, values: std::collections::HashMap<String, String>) -> Result<(), String> {
    keys.set(&provider, &values)?;
    // Every venue on this account ("massive" and "massive-futures").
    for v in hub.venue_ids() {
        if v == provider || v.starts_with(&format!("{provider}-")) {
            hub.reconnect(&v);
        }
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let data_keys_store = live::keys::DataKeys::default();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(live::LiveHub::with_default_venues(data_keys_store.clone()))
        .manage(data_keys_store)
        .manage(windows::Windows::default())
        .manage(LiveViewers::default())
        .manage(mcp::McpState::default())
        .manage(ai::AiState::default())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // The main window starts hidden (tauri.conf.json): put it where the first chart window
            // was, and reopen the others. Each is shown when its UI is ready; until the main one
            // is, the splash screen shows the banner.
            windows::restore(app.handle());
            splash::open(app.handle());
            // AI connections (MCP) come back on if they were on.
            app.state::<mcp::McpState>().autostart(app.handle());
            let hub = app.state::<live::LiveHub>().inner().clone();
            // Trades on disk: footprint history survives restarts.
            if let Ok(dir) = app.path().app_data_dir() {
                app.state::<live::keys::DataKeys>().load(dir.join("data-keys.json"));
                // v1.12.0 stored sizes as fixed-point integers ("trades"); v1.12.1 stores f64.
                let _ = std::fs::remove_dir_all(dir.join("trades"));
                hub.set_cache_dir(dir.join("trades-v2"));
            }
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                hub.start(std::sync::Arc::new(move |batch| {
                    let _ = handle.emit("live-data", batch);
                }));
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![core_info, replay_open, replay_load, save_file, live_subscribe, live_snapshot, live_past, live_candles, live_products, live_unsubscribe, live_status, live_record, scripts_list, script_read, script_write, script_remove, script_rename, script_history, script_read_version, scripts_folder, mcp::mcp_set_enabled, mcp::mcp_status, mcp::mcp_ready, mcp::mcp_reply, mcp::mcp_install, ai::ai_keys, ai::ai_set_key, ai::ai_models, ai::ai_stream, ai::ai_cancel, alert_notify, data_keys, data_set_keys, splash::app_ready, windows::window_info, windows::window_open, windows::window_focus, windows::window_closing, windows::app_quit])
        // Chart windows: remember where they are; the app quits with the last one.
        .on_window_event(|window, event| {
            if !windows::is_chart(window.label()) {
                return;
            }
            match event {
                tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => windows::track(window),
                tauri::WindowEvent::Focused(true) => window.app_handle().state::<mcp::McpState>().window_focused(window.label()),
                tauri::WindowEvent::CloseRequested { .. } => windows::close_requested(window),
                tauri::WindowEvent::Destroyed => {
                    let app = window.app_handle();
                    app.state::<mcp::McpState>().window_closed(window.label());
                    // Live symbols it still had open.
                    let hub = app.state::<live::LiveHub>();
                    for ((venue, symbol), n) in app.state::<LiveViewers>().take(window.label()) {
                        for _ in 0..n {
                            hub.unsubscribe(&venue, &symbol);
                        }
                    }
                    windows::destroyed(window);
                }
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running FutureCharts");
}
