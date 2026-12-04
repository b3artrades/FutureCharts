//! Remembers the main window's size, position and maximized state between runs
//! (`window.json` in the app data folder). The window starts hidden and is shown once it's in
//! place, so it doesn't jump at launch.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Manager, PhysicalPosition, PhysicalSize, Runtime, WebviewWindow};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub maximized: bool,
}

/// The last normal (not maximized, not minimized) bounds, kept as the window moves.
#[derive(Default)]
pub struct Saved(pub Mutex<Option<Bounds>>);

/// Maximize when the main window is first shown (maximizing a hidden window would show it).
#[derive(Default)]
pub struct StartMaximized(pub std::sync::atomic::AtomicBool);

fn file(app_data: PathBuf) -> PathBuf {
    app_data.join("window.json")
}

pub fn load(path: &Path) -> Option<Bounds> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

pub fn store(path: &Path, b: &Bounds) {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(s) = serde_json::to_string(b) {
        let _ = std::fs::write(path, s);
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

/// Puts the (still hidden) main window where it was last time. `show` shows it.
pub fn restore<R: Runtime>(win: &WebviewWindow<R>) {
    let app = win.app_handle();
    if let Ok(dir) = app.path().app_data_dir() {
        if let Some(b) = load(&file(dir)) {
            let screens: Vec<Area> = win
                .available_monitors()
                .unwrap_or_default()
                .iter()
                .map(|m| {
                    let (p, s) = (m.position(), m.size());
                    (p.x, p.y, s.width, s.height)
                })
                .collect();
            if let Some(b) = fit(b, &screens) {
                let _ = win.set_size(PhysicalSize::new(b.w, b.h));
                let _ = win.set_position(PhysicalPosition::new(b.x, b.y));
                *app.state::<Saved>().0.lock().unwrap() = Some(Bounds { maximized: false, ..b });
                if b.maximized {
                    app.state::<StartMaximized>().0.store(true, std::sync::atomic::Ordering::SeqCst);
                }
            }
        }
    }
}

/// Shows the main window, maximized if it was last time.
pub fn show<R: Runtime>(win: &WebviewWindow<R>) {
    let max = win.app_handle().try_state::<StartMaximized>().is_some_and(|m| m.0.swap(false, std::sync::atomic::Ordering::SeqCst));
    let _ = win.show();
    if max {
        let _ = win.maximize();
    }
}

/// After a move or resize: remember the bounds (only while the window is in its normal state).
pub fn track<R: Runtime>(win: &tauri::Window<R>) {
    if win.is_minimized().unwrap_or(false) || win.is_maximized().unwrap_or(false) {
        return;
    }
    let (Ok(p), Ok(s)) = (win.outer_position(), win.inner_size()) else { return };
    *win.app_handle().state::<Saved>().0.lock().unwrap() = Some(Bounds { x: p.x, y: p.y, w: s.width, h: s.height, maximized: false });
}

/// When the window closes: write the last normal bounds, and whether it was maximized.
pub fn save<R: Runtime>(win: &tauri::Window<R>) {
    let app = win.app_handle();
    let Some(b) = *app.state::<Saved>().0.lock().unwrap() else { return };
    if let Ok(dir) = app.path().app_data_dir() {
        store(&file(dir), &Bounds { maximized: win.is_maximized().unwrap_or(false), ..b });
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
        let p = std::env::temp_dir().join(format!("b3ar-window-{}.json", std::process::id()));
        store(&p, &b);
        assert_eq!(load(&p), Some(b));
        let _ = std::fs::remove_file(p);
    }
}
