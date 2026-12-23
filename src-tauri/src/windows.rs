//! Chart windows: any number of them, each showing its own layout tabs.
//!
//! The core keeps the list of open chart windows in the order they opened, with each one's size,
//! position and maximized state, in `windows.json` in the app data folder. At launch every window
//! that was open comes back where it was. The first window in the list is the primary: it runs
//! what only one window may run (the sample / replay feed the others show, alert checks). When it
//! closes, the next one becomes primary (`primary-changed` event).
//!
//! A window's id is the key of its saved tabs in the UI. The window from tauri.conf.json (label
//! "main") takes the first saved id; the others get the label `chart-<id>`.
//!
//! Closing a window removes it from the list unless it's the last one (closing the last window
//! quits, and the windows open then come back next time). `app_quit` closes them all and keeps
//! them all.
//!
//! Windows start hidden and are shown when their UI is ready (`app_ready`), so they don't flash.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// The window from tauri.conf.json.
pub const MAIN: &str = "main";
const PREFIX: &str = "chart-";
/// Show a window that never said it's ready after this long anyway.
const SHOW_FALLBACK: Duration = Duration::from_secs(10);

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub maximized: bool,
}

/// Position and size in CSS pixels (what a window's UI knows about itself).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct LogicalBounds {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Entry {
    pub id: String,
    #[serde(default)]
    pub bounds: Option<Bounds>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct SavedWindows {
    pub windows: Vec<Entry>,
}

/// Is the label one of the chart windows (not the splash screen)?
pub fn is_chart(label: &str) -> bool {
    label == MAIN || label.starts_with(PREFIX)
}

/// An id the UI can use as a storage key: letters, digits, '-' and '_'.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

// ---------------------------------------------------------------- the registry (no Tauri)

/// Open windows in the order they opened, with their ids and last normal bounds.
#[derive(Default, Debug)]
pub struct Registry {
    /// (label, id), oldest first. The first is the primary.
    open: Vec<(String, String)>,
    bounds: HashMap<String, Bounds>,
    /// Windows that start maximized when first shown (maximizing a hidden window would show it).
    start_maximized: Vec<String>,
    /// Quitting: the ids that were open then, in order (they all open again next time).
    snapshot: Option<Vec<String>>,
    /// The window whose close quits the app (it asked `closing` while it was the last one).
    last: Option<(String, String)>,
}

impl Registry {
    pub fn add(&mut self, label: &str, id: &str) {
        // Another window: the one that was about to be the last isn't any more.
        self.last = None;
        if !self.open.iter().any(|(l, _)| l == label) {
            self.open.push((label.to_string(), id.to_string()));
        }
    }

    pub fn id_of(&self, label: &str) -> Option<&str> {
        self.open.iter().find(|(l, _)| l == label).map(|(_, i)| i.as_str())
    }

    pub fn label_of(&self, id: &str) -> Option<&str> {
        self.open.iter().find(|(_, i)| i == id).map(|(l, _)| l.as_str())
    }

    pub fn primary(&self) -> Option<&str> {
        self.open.first().map(|(_, i)| i.as_str())
    }

    pub fn ids(&self) -> Vec<String> {
        self.open.iter().map(|(_, i)| i.clone()).collect()
    }

    pub fn is_empty(&self) -> bool {
        self.open.is_empty()
    }

    pub fn quitting(&self) -> bool {
        self.snapshot.is_some()
    }

    pub fn set_bounds(&mut self, id: &str, b: Bounds) {
        self.bounds.insert(id.to_string(), b);
    }

    /// A window asks whether its close quits the app (then it keeps its tabs as they are).
    pub fn closing(&mut self, label: &str) -> bool {
        if self.quitting() {
            return true;
        }
        let last = self.open.len() <= 1 || self.last.as_ref().is_some_and(|(l, _)| l == label);
        if last {
            if let Some(id) = self.id_of(label).map(str::to_string) {
                self.last = Some((label.to_string(), id));
            }
        }
        last
    }

    pub fn quit(&mut self) {
        if self.snapshot.is_none() {
            self.snapshot = Some(self.ids());
        }
    }

    /// A window is gone. Returns (whether the saved list changed, whether no window is left).
    pub fn remove(&mut self, label: &str) -> (bool, bool) {
        let Some(k) = self.open.iter().position(|(l, _)| l == label) else { return (false, self.open.is_empty()) };
        let keep = self.quitting() || self.open.len() == 1 || self.last.as_ref().is_some_and(|(l, _)| l == label);
        let (_, id) = self.open.remove(k);
        if keep {
            // Still saved: it opens again next time.
            if !self.quitting() {
                self.last = Some((label.to_string(), id));
            }
            return (false, self.open.is_empty());
        }
        self.bounds.remove(&id);
        (true, self.open.is_empty())
    }

    /// What to save: the open windows; while quitting, the ones open then; after the last one
    /// closed, that one.
    pub fn saved(&self) -> SavedWindows {
        let ids = match &self.snapshot {
            Some(s) => s.clone(),
            None => {
                let mut v = self.ids();
                if let Some((_, id)) = &self.last {
                    if v.is_empty() {
                        v.push(id.clone());
                    }
                }
                v
            }
        };
        SavedWindows { windows: ids.into_iter().map(|id| Entry { bounds: self.bounds.get(&id).copied(), id }).collect() }
    }
}

/// The registry, as app state.
#[derive(Default)]
pub struct Windows {
    pub reg: Mutex<Registry>,
}

// ---------------------------------------------------------------- the file

fn file(app_data: PathBuf) -> PathBuf {
    app_data.join("windows.json")
}

pub fn load(path: &Path) -> Option<SavedWindows> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

pub fn store(path: &Path, s: &SavedWindows) {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(t) = serde_json::to_string(s) {
        let _ = std::fs::write(path, t);
    }
}

/// Before several windows (v1.35 and earlier): the main window's bounds in window.json.
fn load_legacy(app_data: &Path) -> Option<Bounds> {
    serde_json::from_str(&std::fs::read_to_string(app_data.join("window.json")).ok()?).ok()
}

fn save<R: Runtime>(app: &AppHandle<R>) {
    let Some(st) = app.try_state::<Windows>() else { return };
    let s = st.reg.lock().unwrap().saved();
    if let Ok(dir) = app.path().app_data_dir() {
        store(&file(dir), &s);
    }
}

/// Monitor work areas as (x, y, w, h).
type Area = (i32, i32, u32, u32);

/// The saved bounds if enough of the window's title bar is on a screen (a monitor may have been
/// unplugged since), with the size limited to that screen.
pub fn fit(b: Bounds, screens: &[Area]) -> Option<Bounds> {
    if b.w < 200 || b.h < 150 {
        return None;
    }
    // The top 40 px (title bar) must overlap a screen by at least 100 px wide, or it can't be dragged.
    let s = screens.iter().find(|(sx, sy, sw, sh)| {
        let left = b.x.max(*sx);
        let right = (b.x + b.w as i32).min(sx + *sw as i32);
        let top = b.y.max(*sy);
        let bottom = (b.y + 40).min(sy + *sh as i32);
        right - left >= 100 && bottom > top
    })?;
    Some(Bounds { w: b.w.min(s.2), h: b.h.min(s.3), ..b })
}

fn screens<R: Runtime>(win: &WebviewWindow<R>) -> Vec<Area> {
    win.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let (p, s) = (m.position(), m.size());
            (p.x, p.y, s.width, s.height)
        })
        .collect()
}

/// Puts a (still hidden) window at its saved bounds, if they still fit on a screen.
fn place<R: Runtime>(win: &WebviewWindow<R>, id: &str, b: Bounds) {
    let Some(b) = fit(b, &screens(win)) else { return };
    let _ = win.set_size(PhysicalSize::new(b.w, b.h));
    let _ = win.set_position(PhysicalPosition::new(b.x, b.y));
    let st = win.app_handle().state::<Windows>();
    let mut reg = st.reg.lock().unwrap();
    reg.set_bounds(id, Bounds { maximized: false, ..b });
    if b.maximized {
        reg.start_maximized.push(win.label().to_string());
    }
}

// ---------------------------------------------------------------- startup

/// At launch: the main window takes the first saved window's id and place; the other saved
/// windows open (hidden until their UI is ready).
pub fn restore<R: Runtime>(app: &AppHandle<R>) {
    let dir = app.path().app_data_dir().ok();
    let saved = dir.as_deref().and_then(|d| load(&file(d.to_path_buf()))).unwrap_or_default();
    let mut entries: Vec<Entry> = saved.windows.into_iter().filter(|e| valid_id(&e.id)).collect();
    if entries.is_empty() {
        entries.push(Entry { id: MAIN.into(), bounds: dir.as_deref().and_then(load_legacy) });
    }
    let first = entries.remove(0);
    if let Some(main) = app.get_webview_window(MAIN) {
        app.state::<Windows>().reg.lock().unwrap().add(MAIN, &first.id);
        if let Some(b) = first.bounds {
            place(&main, &first.id, b);
        }
    }
    for e in entries {
        if let Err(err) = create(app, &e.id, e.bounds.map(Placement::Physical)) {
            eprintln!("Couldn't reopen a chart window: {err}");
        }
    }
    save(app);
}

pub enum Placement {
    Physical(Bounds),
    Logical(LogicalBounds),
}

/// Opens a chart window for `id` (hidden: it shows itself when its UI is ready).
pub fn create<R: Runtime>(app: &AppHandle<R>, id: &str, at: Option<Placement>) -> Result<(), String> {
    if !valid_id(id) {
        return Err(format!("Bad window id {id}"));
    }
    let label = format!("{PREFIX}{id}");
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    let mut b = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("FutureCharts")
        .inner_size(1400.0, 820.0)
        .min_inner_size(800.0, 500.0)
        .background_color(tauri::window::Color(0x13, 0x17, 0x22, 0xff))
        .visible(false);
    match &at {
        Some(Placement::Logical(l)) => b = b.inner_size(l.w.max(800.0), l.h.max(500.0)).position(l.x, l.y),
        Some(Placement::Physical(_)) => {}
        None => b = b.center(),
    }
    let win = b.build().map_err(|e| e.to_string())?;
    app.state::<Windows>().reg.lock().unwrap().add(&label, id);
    match at {
        Some(Placement::Physical(p)) => place(&win, id, p),
        Some(Placement::Logical(l)) => {
            // Still on a screen? Otherwise centre it.
            let f = win.scale_factor().unwrap_or(1.0);
            let p = Bounds { x: (l.x * f) as i32, y: (l.y * f) as i32, w: (l.w * f) as u32, h: (l.h * f) as u32, maximized: false };
            if fit(p, &screens(&win)).is_none() {
                let _ = win.center();
            }
        }
        None => {}
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(SHOW_FALLBACK);
        if let Some(w) = handle.get_webview_window(&label) {
            if !w.is_visible().unwrap_or(true) {
                show(&w);
            }
        }
    });
    save(app);
    Ok(())
}

/// Shows a window, maximized if it was last time.
pub fn show<R: Runtime>(win: &WebviewWindow<R>) {
    let max = {
        let st = win.app_handle().state::<Windows>();
        let mut reg = st.reg.lock().unwrap();
        let k = reg.start_maximized.iter().position(|l| l == win.label());
        k.map(|k| reg.start_maximized.remove(k)).is_some()
    };
    let _ = win.show();
    if max {
        let _ = win.maximize();
    }
}

// ---------------------------------------------------------------- window events

/// After a move or resize: remember the bounds (only while the window is in its normal state).
pub fn track<R: Runtime>(win: &tauri::Window<R>) {
    if win.is_minimized().unwrap_or(false) || win.is_maximized().unwrap_or(false) || !win.is_visible().unwrap_or(false) {
        return;
    }
    let (Ok(p), Ok(s)) = (win.outer_position(), win.inner_size()) else { return };
    let st = win.app_handle().state::<Windows>();
    let mut reg = st.reg.lock().unwrap();
    if let Some(id) = reg.id_of(win.label()).map(str::to_string) {
        reg.set_bounds(&id, Bounds { x: p.x, y: p.y, w: s.width, h: s.height, maximized: false });
    }
}

/// A window is about to close: note whether it's maximized and save the list.
pub fn close_requested<R: Runtime>(win: &tauri::Window<R>) {
    let app = win.app_handle();
    let st = app.state::<Windows>();
    {
        let mut reg = st.reg.lock().unwrap();
        if let Some(id) = reg.id_of(win.label()).map(str::to_string) {
            if let Some(b) = reg.bounds.get(&id).copied() {
                reg.set_bounds(&id, Bounds { maximized: win.is_maximized().unwrap_or(false), ..b });
            }
        }
    }
    save(app);
}

/// A window closed. The app exits with the last one; otherwise a new primary is announced.
pub fn destroyed<R: Runtime>(win: &tauri::Window<R>) {
    let app = win.app_handle();
    let st = app.state::<Windows>();
    let (before, after, changed, empty) = {
        let mut reg = st.reg.lock().unwrap();
        let before = reg.primary().map(str::to_string);
        let (changed, empty) = reg.remove(win.label());
        (before, reg.primary().map(str::to_string), changed, empty)
    };
    if changed || empty {
        save(app);
    }
    if empty {
        app.exit(0);
        return;
    }
    if before != after {
        if let Some(id) = after {
            let _ = app.emit("primary-changed", id);
        }
    }
}

// ---------------------------------------------------------------- commands

#[derive(Serialize)]
pub struct WindowInfo {
    id: String,
    primary: bool,
    ids: Vec<String>,
}

/// This window's id, whether it's the primary, and every open window's id.
#[tauri::command]
pub fn window_info(window: tauri::Window, state: tauri::State<'_, Windows>) -> Result<WindowInfo, String> {
    let mut reg = state.reg.lock().unwrap();
    let label = window.label().to_string();
    // A window opened some other way (shouldn't happen): give it an id from its label.
    if reg.id_of(&label).is_none() && is_chart(&label) {
        let id = label.strip_prefix(PREFIX).unwrap_or(&label).to_string();
        reg.add(&label, &id);
    }
    let id = reg.id_of(&label).ok_or("Not a chart window")?.to_string();
    Ok(WindowInfo { primary: reg.primary() == Some(id.as_str()), id, ids: reg.ids() })
}

/// Opens a chart window for `id` (its tabs are already saved under that id), or brings it to the front.
#[tauri::command]
pub async fn window_open(app: AppHandle, id: String, bounds: Option<LogicalBounds>) -> Result<(), String> {
    if let Some(label) = app.state::<Windows>().reg.lock().unwrap().label_of(&id).map(str::to_string) {
        if let Some(w) = app.get_webview_window(&label) {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
            return Ok(());
        }
    }
    create(&app, &id, bounds.map(Placement::Logical))
}

/// Brings another chart window to the front.
#[tauri::command]
pub fn window_focus(app: AppHandle, state: tauri::State<'_, Windows>, id: String) -> Result<(), String> {
    let label = state.reg.lock().unwrap().label_of(&id).map(str::to_string).ok_or("That window isn't open")?;
    let w = app.get_webview_window(&label).ok_or("That window isn't open")?;
    let _ = w.unminimize();
    let _ = w.set_focus();
    Ok(())
}

#[derive(Serialize)]
pub struct Closing {
    /// Closing this window quits the app: it keeps its tabs, and opens again next time.
    last: bool,
}

/// The window is closing: does that quit the app?
#[tauri::command]
pub fn window_closing(window: tauri::Window, state: tauri::State<'_, Windows>) -> Closing {
    Closing { last: state.reg.lock().unwrap().closing(window.label()) }
}

/// Quits: closes every chart window, and they all open again next time.
#[tauri::command]
pub fn app_quit(app: AppHandle, state: tauri::State<'_, Windows>) {
    state.reg.lock().unwrap().quit();
    save(&app);
    for (label, w) in app.webview_windows() {
        if is_chart(&label) {
            let _ = w.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: Area = (0, 0, 1920, 1080);
    const RIGHT: Area = (1920, 0, 2560, 1440);

    #[test]
    fn keeps_bounds_on_a_screen() {
        let b = Bounds { x: 100, y: 80, w: 1400, h: 900, maximized: true };
        assert_eq!(fit(b, &[SCREEN]), Some(b));
        // On the second monitor.
        let b2 = Bounds { x: 2200, y: 100, w: 1600, h: 1000, maximized: false };
        assert_eq!(fit(b2, &[SCREEN, RIGHT]), Some(b2));
    }

    #[test]
    fn drops_bounds_off_every_screen() {
        // Second monitor unplugged.
        let b = Bounds { x: 2200, y: 100, w: 1600, h: 1000, maximized: false };
        assert_eq!(fit(b, &[SCREEN]), None);
        // Title bar above the top of the screen.
        assert_eq!(fit(Bounds { x: 100, y: -300, w: 1000, h: 200, maximized: false }, &[SCREEN]), None);
        // Too small to be a real window.
        assert_eq!(fit(Bounds { x: 0, y: 0, w: 50, h: 50, maximized: false }, &[SCREEN]), None);
    }

    #[test]
    fn shrinks_to_the_screen_and_round_trips() {
        let b = Bounds { x: 0, y: 0, w: 3000, h: 2000, maximized: false };
        assert_eq!(fit(b, &[SCREEN]).map(|x| (x.w, x.h)), Some((1920, 1080)));
        let p = std::env::temp_dir().join(format!("b3ar-windows-{}.json", std::process::id()));
        let s = SavedWindows { windows: vec![Entry { id: "main".into(), bounds: Some(b) }, Entry { id: "w2".into(), bounds: None }] };
        store(&p, &s);
        assert_eq!(load(&p), Some(s));
        let _ = std::fs::remove_file(p);
    }

    fn reg(ids: &[&str]) -> Registry {
        let mut r = Registry::default();
        for (k, id) in ids.iter().enumerate() {
            r.add(&if k == 0 { MAIN.to_string() } else { format!("{PREFIX}{id}") }, id);
        }
        r
    }

    #[test]
    fn the_oldest_window_is_primary() {
        let mut r = reg(&["a", "b", "c"]);
        assert_eq!(r.primary(), Some("a"));
        assert_eq!(r.label_of("b"), Some("chart-b"));
        // The primary closes (not the last one): the next one takes over and the list changes.
        assert!(!r.closing(MAIN));
        assert_eq!(r.remove(MAIN), (true, false));
        assert_eq!(r.primary(), Some("b"));
        assert_eq!(r.ids(), vec!["b", "c"]);
        // Closing a window in the middle keeps the order.
        r.add("chart-d", "d");
        assert_eq!(r.remove("chart-c"), (true, false));
        assert_eq!(r.ids(), vec!["b", "d"]);
    }

    #[test]
    fn the_last_window_stays_saved() {
        let mut r = reg(&["a", "b"]);
        r.set_bounds("a", Bounds { x: 1, y: 2, w: 900, h: 700, maximized: false });
        assert_eq!(r.remove("chart-b"), (true, false));
        assert!(r.closing(MAIN), "the only window left: closing it quits");
        assert_eq!(r.remove(MAIN), (false, true));
        let saved = r.saved();
        assert_eq!(saved.windows.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["a"]);
        assert_eq!(saved.windows[0].bounds.map(|b| b.w), Some(900));
    }

    #[test]
    fn quitting_keeps_every_window_in_order() {
        let mut r = reg(&["a", "b", "c"]);
        r.quit();
        for label in ["chart-b", MAIN, "chart-c"] {
            assert!(r.closing(label));
            assert!(!r.remove(label).0, "{label} stays saved");
        }
        assert!(r.is_empty());
        assert_eq!(r.saved().windows.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["a", "b", "c"]);
    }

    #[test]
    fn ids_are_storage_safe() {
        assert!(valid_id("w1a2b3"));
        assert!(valid_id("main"));
        assert!(!valid_id(""));
        assert!(!valid_id("../x"));
        assert!(!valid_id("a b"));
    }
}
