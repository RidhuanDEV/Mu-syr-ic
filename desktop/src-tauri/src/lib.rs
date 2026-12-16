//! Tauri shell that owns the Python sidecar (`musyric-sidecar`).
//!
//! The webview never gets shell permissions. It calls `sidecar_send` with one JSON request line,
//! and receives every line the sidecar prints as a `sidecar://line` event. The sidecar is spawned
//! once at startup and killed when the app exits (`kill_on_drop`).

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, State, WebviewWindow};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const MINI_MIN_WIDTH: f64 = 280.0;
const MINI_MAX_WIDTH: f64 = 760.0;
const MINI_MIN_HEIGHT: f64 = 110.0;
const MINI_MAX_HEIGHT: f64 = 180.0;
const MINI_NOTCH_WIDTH: f64 = 160.0;
const MINI_NOTCH_HEIGHT: f64 = 12.0;
const MAIN_MIN_WIDTH: f64 = 820.0;
const MAIN_MIN_HEIGHT: f64 = 560.0;
const MAIN_DEFAULT_WIDTH: f64 = 1120.0;
const MAIN_DEFAULT_HEIGHT: f64 = 760.0;
const ALLOWED_RELEASE_URL_PREFIX: &str = "https://github.com/ilhamdsofyan/Mu-syr-ic/releases";

#[cfg(target_os = "windows")]
fn apply_window_opacity(window: &WebviewWindow, opacity: f64) {
    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_LAYERED: u32 = 0x0008_0000;
    const LWA_ALPHA: u32 = 0x0000_0002;
    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetWindowLongW(hwnd: isize, index: i32) -> i32;
        fn SetWindowLongW(hwnd: isize, index: i32, new_long: i32) -> i32;
        fn SetLayeredWindowAttributes(hwnd: isize, cr_key: u32, b_alpha: u8, dw_flags: u32) -> i32;
    }
    let Ok(hwnd) = window.hwnd() else { return };
    let raw = hwnd.0 as isize;
    let clamped = opacity.clamp(0.35, 1.0);
    unsafe {
        let ex = GetWindowLongW(raw, GWL_EXSTYLE) as u32;
        if clamped >= 0.995 {
            if (ex & WS_EX_LAYERED) != 0 {
                SetLayeredWindowAttributes(raw, 0, 255, LWA_ALPHA);
                SetWindowLongW(raw, GWL_EXSTYLE, (ex & !WS_EX_LAYERED) as i32);
            }
        } else {
            if (ex & WS_EX_LAYERED) == 0 {
                SetWindowLongW(raw, GWL_EXSTYLE, (ex | WS_EX_LAYERED) as i32);
            }
            let alpha = (clamped * 255.0).round() as u8;
            SetLayeredWindowAttributes(raw, 0, alpha, LWA_ALPHA);
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn apply_window_opacity(_window: &WebviewWindow, _opacity: f64) {}

#[derive(Default)]
struct Sidecar(Mutex<Option<CommandChild>>);

struct SavedWindowBounds {
    was_maximized: bool,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
}

struct WindowMode {
    in_mini: bool,
    docked_top: bool,
    collapsed: bool,
    opacity: f64,
    saved_main: Option<SavedWindowBounds>,
}

impl Default for WindowMode {
    fn default() -> Self {
        Self {
            in_mini: false,
            docked_top: true,
            collapsed: false,
            opacity: 1.0,
            saved_main: None,
        }
    }
}

#[derive(Default)]
struct WindowModeState(Mutex<WindowMode>);

fn clamp_mini_dims(width: f64, height: f64) -> (f64, f64) {
    let w = if width.is_finite() { width.clamp(MINI_MIN_WIDTH, MINI_MAX_WIDTH) } else { 348.0 };
    let h = if height.is_finite() { height.clamp(MINI_MIN_HEIGHT, MINI_MAX_HEIGHT) } else { 132.0 };
    (w, h)
}

fn monitor_work_rects(window: &WebviewWindow) -> Vec<(i32, i32, i32, i32)> {
    let Ok(monitors) = window.available_monitors() else {
        return Vec::new();
    };
    monitors
        .into_iter()
        .map(|m| {
            let area = m.work_area();
            (area.position.x, area.position.y, area.size.width as i32, area.size.height as i32)
        })
        .collect()
}

fn clamp_to_rect(x: i32, y: i32, w: i32, h: i32, rx: i32, ry: i32, rw: i32, rh: i32) -> PhysicalPosition<i32> {
    let max_x = rx + (rw - w).max(0);
    let max_y = ry + (rh - h).max(0);
    PhysicalPosition::new(x.clamp(rx, max_x), y.clamp(ry, max_y))
}

fn clamp_to_monitors(window: &WebviewWindow, x: i32, y: i32, w: i32, h: i32) -> PhysicalPosition<i32> {
    let rects = monitor_work_rects(window);
    if rects.is_empty() {
        return PhysicalPosition::new(x, y);
    }
    let cx = x + w / 2;
    let cy = y + h / 2;
    let target = rects
        .iter()
        .find(|&&(rx, ry, rw, rh)| cx >= rx && cx < rx + rw && cy >= ry && cy < ry + rh)
        .or_else(|| {
            rects.iter().min_by_key(|&&(rx, ry, rw, rh)| {
                let mx = rx + rw / 2;
                let my = ry + rh / 2;
                (cx - mx).abs() as i64 + (cy - my).abs() as i64
            })
        })
        .copied();

    match target {
        Some((rx, ry, rw, rh)) => clamp_to_rect(x, y, w, h, rx, ry, rw, rh),
        None => PhysicalPosition::new(x, y),
    }
}

fn top_center_pos(window: &WebviewWindow, w: i32, h: i32) -> Option<PhysicalPosition<i32>> {
    let monitor = window.current_monitor().ok().flatten().or_else(|| {
        window.available_monitors().ok().and_then(|mut ms| ms.drain(..).next())
    })?;
    let area = monitor.work_area();
    let x = area.position.x + ((area.size.width as i32 - w) / 2).max(0);
    let y = area.position.y;
    Some(clamp_to_rect(
        x,
        y,
        w,
        h,
        area.position.x,
        area.position.y,
        area.size.width as i32,
        area.size.height as i32,
    ))
}

#[tauri::command]
fn mini_enter(
    window: WebviewWindow,
    state: State<'_, WindowModeState>,
    width: f64,
    height: f64,
    opacity: Option<f64>,
) -> Result<(), String> {
    let (w, h) = clamp_mini_dims(width, height);
    let op = opacity.filter(|v| v.is_finite()).unwrap_or(0.95).clamp(0.35, 1.0);
    let mut mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
    if !mode.in_mini {
        let was_maximized = window.is_maximized().unwrap_or(false);
        let pos = window.outer_position().unwrap_or(PhysicalPosition::new(80, 80));
        let size = window.outer_size().unwrap_or(PhysicalSize::new(1120, 760));
        mode.saved_main = Some(SavedWindowBounds { was_maximized, pos, size });
        if was_maximized {
            let _ = window.unmaximize();
        }
        mode.in_mini = true;
    }
    mode.docked_top = true;
    mode.collapsed = false;
    mode.opacity = op;

    let _ = window.set_min_size(Some(LogicalSize::new(120.0, 8.0)));
    window.set_decorations(false).map_err(|e| e.to_string())?;
    window.set_always_on_top(true).map_err(|e| e.to_string())?;
    window.set_resizable(false).map_err(|e| e.to_string())?;
    window.set_size(LogicalSize::new(w, h)).map_err(|e| e.to_string())?;

    let scale = window.scale_factor().unwrap_or(1.0);
    let phys_w = (w * scale).round() as i32;
    let phys_h = (h * scale).round() as i32;
    if let Some(pos) = top_center_pos(&window, phys_w, phys_h) {
        let _ = window.set_position(pos);
    }
    apply_window_opacity(&window, op);
    Ok(())
}

#[tauri::command]
fn mini_resize(
    window: WebviewWindow,
    state: State<'_, WindowModeState>,
    width: f64,
    height: f64,
    snap_top: Option<bool>,
) -> Result<(), String> {
    let mut mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
    if !mode.in_mini || mode.collapsed {
        return Ok(());
    }
    if snap_top == Some(true) {
        mode.docked_top = true;
    }
    let docked_top = mode.docked_top;
    let (w, h) = clamp_mini_dims(width, height);
    window.set_size(LogicalSize::new(w, h)).map_err(|e| e.to_string())?;
    let scale = window.scale_factor().unwrap_or(1.0);
    let phys_w = (w * scale).round() as i32;
    let phys_h = (h * scale).round() as i32;
    if docked_top {
        if let Some(pos) = top_center_pos(&window, phys_w, phys_h) {
            let _ = window.set_position(pos);
        }
    } else if let Ok(pos) = window.outer_position() {
        let clamped = clamp_to_monitors(&window, pos.x, pos.y, phys_w, phys_h);
        if clamped != pos {
            let _ = window.set_position(clamped);
        }
    }
    Ok(())
}

#[tauri::command]
fn mini_set_collapsed(
    window: WebviewWindow,
    state: State<'_, WindowModeState>,
    collapsed: bool,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let mut mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
    if !mode.in_mini {
        return Ok(());
    }
    mode.collapsed = collapsed;
    if collapsed {
        mode.docked_top = true;
    }
    let docked_top = mode.docked_top;
    let op = mode.opacity;
    let (w, h) = if collapsed {
        (MINI_NOTCH_WIDTH, MINI_NOTCH_HEIGHT)
    } else {
        clamp_mini_dims(width, height)
    };
    window.set_size(LogicalSize::new(w, h)).map_err(|e| e.to_string())?;
    let scale = window.scale_factor().unwrap_or(1.0);
    let phys_w = (w * scale).round() as i32;
    let phys_h = (h * scale).round() as i32;
    if docked_top {
        if let Some(pos) = top_center_pos(&window, phys_w, phys_h) {
            let _ = window.set_position(pos);
        }
    } else if let Ok(pos) = window.outer_position() {
        let clamped = clamp_to_monitors(&window, pos.x, pos.y, phys_w, phys_h);
        if clamped != pos {
            let _ = window.set_position(clamped);
        }
    }
    apply_window_opacity(&window, if collapsed { op.max(0.8) } else { op });
    Ok(())
}

#[tauri::command]
fn mini_set_opacity(
    window: WebviewWindow,
    state: State<'_, WindowModeState>,
    opacity: f64,
) -> Result<(), String> {
    let mut mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
    if !mode.in_mini {
        return Ok(());
    }
    let op = if opacity.is_finite() { opacity.clamp(0.35, 1.0) } else { 0.95 };
    mode.opacity = op;
    let collapsed = mode.collapsed;
    apply_window_opacity(&window, if collapsed { op.max(0.8) } else { op });
    Ok(())
}

#[tauri::command]
fn mini_exit(window: WebviewWindow, state: State<'_, WindowModeState>) -> Result<(), String> {
    let mut mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
    mode.in_mini = false;
    mode.docked_top = true;
    mode.collapsed = false;
    mode.opacity = 1.0;
    let saved = mode.saved_main.take();

    apply_window_opacity(&window, 1.0);
    let _ = window.set_always_on_top(false);
    window.set_decorations(true).map_err(|e| e.to_string())?;
    window.set_resizable(true).map_err(|e| e.to_string())?;
    let _ = window.set_min_size(Some(LogicalSize::new(MAIN_MIN_WIDTH, MAIN_MIN_HEIGHT)));

    if let Some(saved) = saved {
        if saved.was_maximized {
            let _ = window.set_size(LogicalSize::new(MAIN_DEFAULT_WIDTH, MAIN_DEFAULT_HEIGHT));
            let _ = window.maximize();
        } else {
            let _ = window.set_size(saved.size);
            let clamped = clamp_to_monitors(
                &window,
                saved.pos.x,
                saved.pos.y,
                saved.size.width as i32,
                saved.size.height as i32,
            );
            let _ = window.set_position(clamped);
        }
    }
    Ok(())
}

#[tauri::command]
fn mini_drag(window: WebviewWindow, state: State<'_, WindowModeState>) -> Result<(), String> {
    {
        let mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
        if !mode.in_mini || mode.collapsed {
            return Ok(());
        }
    }
    window.start_dragging().map_err(|e| e.to_string())?;
    if let (Ok(pos), Ok(size), Ok(Some(monitor))) = (
        window.outer_position(),
        window.outer_size(),
        window.current_monitor(),
    ) {
        let area = monitor.work_area();
        let snap_px = (24.0 * monitor.scale_factor()).round() as i32;
        let near_top = (pos.y - area.position.y).abs() <= snap_px;
        if let Ok(mut mode) = state.0.lock() {
            mode.docked_top = near_top;
        }
        if near_top {
            if let Some(snapped) = top_center_pos(&window, size.width as i32, size.height as i32) {
                let _ = window.set_position(snapped);
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn app_close(window: WebviewWindow, sidecar: State<'_, Sidecar>) -> Result<(), String> {
    if let Ok(mut guard) = sidecar.0.lock() {
        if let Some(child) = guard.take() {
            let _ = child.kill();
        }
    }
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn open_release_url(app: AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with(ALLOWED_RELEASE_URL_PREFIX) {
        return Err("unsupported release url".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
fn sidecar_send(line: String, sidecar: State<'_, Sidecar>) -> Result<(), String> {
    if line.len() > MAX_REQUEST_BYTES {
        return Err("request too large".into());
    }
    if line.contains('\n') || line.contains('\r') {
        return Err("request must be a single line".into());
    }
    let mut guard = sidecar.0.lock().map_err(|_| "sidecar lock poisoned".to_string())?;
    let child = guard.as_mut().ok_or_else(|| "the download engine is not running".to_string())?;
    child
        .write(format!("{line}\n").as_bytes())
        .map_err(|err| format!("could not reach the download engine: {err}"))
}

/// The player reads audio and covers through the asset protocol, whose scope starts empty
/// (tauri.conf.json). Only the sidecar's own `settings` event widens it, to the music folder the
/// sidecar validated. The webview cannot forge sidecar output, so it cannot widen the scope itself.
fn allow_music_dir_for_playback(app: &AppHandle, line: &str) {
    if !line.contains("\"settings\"") {
        return;
    }
    let Ok(message) = serde_json::from_str::<serde_json::Value>(line) else { return };
    if message.get("event").and_then(|v| v.as_str()) != Some("settings") {
        return;
    }
    let Some(dir) = message.pointer("/data/music_dir").and_then(|v| v.as_str()) else { return };
    let path = std::path::Path::new(dir);
    if path.is_absolute() && path.is_dir() {
        if let Err(err) = app.asset_protocol_scope().allow_directory(path, true) {
            eprintln!("could not allow the music folder for playback: {err}");
        }
    }
}

fn spawn_sidecar(app: &AppHandle) -> Result<(), String> {
    let mut command = app
        .shell()
        .sidecar("musyric-sidecar")
        .map_err(|err| err.to_string())?
        .kill_on_drop(true);
    // Tauri places external binaries (the sidecar and the bundled LGPL ffmpeg.exe) next to the app
    // executable. Point yt-dlp at that folder so it does not depend on an ffmpeg on the user's PATH.
    if let Some(dir) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|p| p.to_path_buf())) {
        if dir.join("ffmpeg.exe").is_file() || dir.join("ffmpeg").is_file() {
            command = command.env("MUSYRIC_FFMPEG_DIR", dir);
        }
    }
    let (mut events, child) = command
        .spawn()
        .map_err(|err| err.to_string())?;

    *app.state::<Sidecar>().0.lock().map_err(|_| "sidecar lock poisoned".to_string())? = Some(child);

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = events.recv().await {
            match event {
                // Default (non-raw) mode delivers one line per event.
                CommandEvent::Stdout(bytes) => {
                    let line = String::from_utf8_lossy(&bytes).trim().to_string();
                    if !line.is_empty() {
                        allow_music_dir_for_playback(&handle, &line);
                        let _ = handle.emit("sidecar://line", line);
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    eprintln!("[sidecar] {}", String::from_utf8_lossy(&bytes).trim_end());
                }
                CommandEvent::Terminated(payload) => {
                    if let Ok(mut guard) = handle.state::<Sidecar>().0.lock() {
                        *guard = None;
                    }
                    let _ = handle.emit("sidecar://terminated", payload.code);
                }
                _ => {}
            }
        }
    });
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(Sidecar::default())
        .manage(WindowModeState::default())
        .setup(|app| {
            if let Err(err) = spawn_sidecar(app.handle()) {
                eprintln!("failed to start the download engine: {err}");
                let _ = app.handle().emit("sidecar://terminated", Option::<i32>::None);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            sidecar_send,
            mini_enter,
            mini_resize,
            mini_set_collapsed,
            mini_set_opacity,
            mini_exit,
            mini_drag,
            app_close,
            open_release_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
