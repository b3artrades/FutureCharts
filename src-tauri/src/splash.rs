//! The splash screen: a small borderless window with the FutureCharts banner, shown as soon as
//! the program starts. The main window loads hidden behind it and is shown, and the splash
//! closed, when the UI says it's ready (`app_ready`), or after `FALLBACK` if it never does.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "splash";
/// Shortest time the splash stays up, so it doesn't just flash.
const MIN_SHOWN: Duration = Duration::from_millis(1800);
/// The main window is shown under the splash this long before the splash closes, so it has
/// painted by then (a hidden window doesn't paint).
const PAINT: Duration = Duration::from_millis(450);
/// Show the main window anyway if the UI hasn't said it's ready by then.
const FALLBACK: Duration = Duration::from_secs(12);

pub struct Splash {
    opened: Instant,
    done: AtomicBool,
}

/// Opens the splash window and starts the fallback timer.
pub fn open<R: Runtime>(app: &AppHandle<R>) {
    app.manage(Splash { opened: Instant::now(), done: AtomicBool::new(false) });
    let b = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("splash.html".into()))
        .title("FutureCharts")
        .inner_size(640.0, 230.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .shadow(false)
        .center()
        .always_on_top(true)
        .focused(true);
    // Rounded card corners need a see-through window (on macOS that's a private API, so it's square there).
    #[cfg(not(target_os = "macos"))]
    let b = b.transparent(true);
    let _ = b.build();
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FALLBACK);
        reveal(&handle);
    });
}

/// Shows the main window and closes the splash (once).
pub fn reveal<R: Runtime>(app: &AppHandle<R>) {
    let Some(s) = app.try_state::<Splash>() else {
        if let Some(main) = app.get_webview_window("main") {
            crate::windows::show(&main);
        }
        return;
    };
    if s.done.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(main) = app.get_webview_window("main") {
        crate::windows::show(&main);
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(PAINT);
        if let Some(w) = app.get_webview_window(LABEL) {
            let _ = w.close();
        }
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_focus();
        }
    });
}

/// A chart window's UI has started: show it. The main window keeps the splash up for at least
/// `MIN_SHOWN` first.
#[tauri::command]
pub async fn app_ready(app: AppHandle, window: tauri::WebviewWindow) {
    // Other chart windows show at once (the splash is only for launching the app).
    if window.label() != "main" {
        if crate::windows::is_chart(window.label()) {
            crate::windows::show(&window);
        }
        return;
    }
    if let Some(s) = app.try_state::<Splash>() {
        let left = MIN_SHOWN.saturating_sub(s.opened.elapsed());
        if !left.is_zero() {
            tokio::time::sleep(left).await;
        }
    }
    reveal(&app);
}
