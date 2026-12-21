//! Desktop window modes (Windows and macOS builds; phones have one fixed window): the floating
//! compact mini player with expandable bottom drawer, opacity, free positioning (no auto-snap),
//! and custom close.

use std::sync::Mutex;

use tauri::{AppHandle, LogicalSize, PhysicalPosition, PhysicalSize, State, WebviewWindow};

const MINI_MIN_WIDTH: f64 = 320.0;
const MINI_MAX_WIDTH: f64 = 480.0;
const MINI_MIN_HEIGHT: f64 = 120.0;
const MINI_MAX_HEIGHT: f64 = 680.0;
const MINI_DEFAULT_WIDTH: f64 = 376.0;
const MINI_DEFAULT_HEIGHT: f64 = 176.0;
const MAIN_MIN_WIDTH: f64 = 820.0;
const MAIN_MIN_HEIGHT: f64 = 560.0;
const MAIN_DEFAULT_WIDTH: f64 = 1120.0;
const MAIN_DEFAULT_HEIGHT: f64 = 760.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WorkRect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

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

struct SavedWindowBounds {
    was_maximized: bool,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
}

struct WindowMode {
    in_mini: bool,
    drawer_open: bool,
    drawer_anchor: Option<PhysicalPosition<i32>>,
    saved_mini_pos: Option<PhysicalPosition<i32>>,
    opacity: f64,
    saved_main: Option<SavedWindowBounds>,
}

impl Default for WindowMode {
    fn default() -> Self {
        Self {
            in_mini: false,
            drawer_open: false,
            drawer_anchor: None,
            saved_mini_pos: None,
            opacity: 1.0,
            saved_main: None,
        }
    }
}

#[derive(Default)]
pub struct WindowModeState(Mutex<WindowMode>);

fn clamp_mini_dims_for_work_area(
    width: f64,
    height: f64,
    scale: f64,
    work_area: Option<WorkRect>,
) -> (f64, f64) {
    let mut w = if width.is_finite() {
        width.clamp(MINI_MIN_WIDTH, MINI_MAX_WIDTH)
    } else {
        MINI_DEFAULT_WIDTH
    };
    let mut h = if height.is_finite() {
        height.clamp(MINI_MIN_HEIGHT, MINI_MAX_HEIGHT)
    } else {
        MINI_DEFAULT_HEIGHT
    };

    if let Some(area) = work_area {
        if scale.is_finite() && scale > 0.0 && area.width > 0 && area.height > 0 {
            let max_w = (area.width as f64) / scale;
            let max_h = (area.height as f64) / scale;
            if max_w < w {
                w = max_w.max(120.0);
            }
            if max_h < h {
                h = max_h.max(MINI_MIN_HEIGHT.min(max_h).max(80.0));
            }
        }
    }

    (w, h)
}

fn monitor_work_rects(window: &WebviewWindow) -> Vec<WorkRect> {
    let Ok(monitors) = window.available_monitors() else {
        return Vec::new();
    };
    monitors
        .into_iter()
        .map(|m| {
            let area = m.work_area();
            WorkRect {
                x: area.position.x,
                y: area.position.y,
                width: area.size.width as i32,
                height: area.size.height as i32,
            }
        })
        .collect()
}

fn active_work_rect(window: &WebviewWindow) -> Option<WorkRect> {
    window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.available_monitors().ok().and_then(|mut ms| ms.drain(..).next()))
        .map(|m| {
            let area = m.work_area();
            WorkRect {
                x: area.position.x,
                y: area.position.y,
                width: area.size.width as i32,
                height: area.size.height as i32,
            }
        })
}

fn clamp_to_rect(x: i32, y: i32, w: i32, h: i32, rect: WorkRect) -> PhysicalPosition<i32> {
    let max_x = rect.x + (rect.width - w).max(0);
    let max_y = rect.y + (rect.height - h).max(0);
    PhysicalPosition::new(x.clamp(rect.x, max_x), y.clamp(rect.y, max_y))
}

fn pick_rect_for_point(x: i32, y: i32, w: i32, h: i32, rects: &[WorkRect]) -> Option<WorkRect> {
    if rects.is_empty() {
        return None;
    }
    let cx = x + w / 2;
    let cy = y + h / 2;
    rects
        .iter()
        .find(|r| cx >= r.x && cx < r.x + r.width && cy >= r.y && cy < r.y + r.height)
        .or_else(|| {
            rects.iter().min_by_key(|r| {
                let mx = r.x + r.width / 2;
                let my = r.y + r.height / 2;
                (cx - mx).abs() as i64 + (cy - my).abs() as i64
            })
        })
        .copied()
}

fn clamp_to_work_rects(x: i32, y: i32, w: i32, h: i32, rects: &[WorkRect]) -> PhysicalPosition<i32> {
    match pick_rect_for_point(x, y, w, h, rects) {
        Some(rect) => clamp_to_rect(x, y, w, h, rect),
        None => PhysicalPosition::new(x, y),
    }
}

fn top_center_in_rect(w: i32, h: i32, rect: WorkRect) -> PhysicalPosition<i32> {
    let x = rect.x + ((rect.width - w) / 2).max(0);
    let y = rect.y;
    clamp_to_rect(x, y, w, h, rect)
}

/// Computes the target mini-player position when resizing or opening/closing the vertical drawer.
/// Opening the drawer captures the pre-drawer anchor position and shifts the window upward if
/// needed to stay inside the work area; closing restores that anchor. Never snaps back to top-center.
fn resolve_mini_resize_position(
    current_pos: PhysicalPosition<i32>,
    was_drawer_open: bool,
    next_drawer_open: Option<bool>,
    anchor: &mut Option<PhysicalPosition<i32>>,
    phys_w: i32,
    phys_h: i32,
    active_rect: Option<WorkRect>,
    rects: &[WorkRect],
) -> Option<PhysicalPosition<i32>> {
    let base_pos = match (was_drawer_open, next_drawer_open) {
        (false, Some(true)) => {
            *anchor = Some(current_pos);
            current_pos
        }
        (true, Some(false)) => anchor.take().unwrap_or(current_pos),
        _ => current_pos,
    };

    if rects.is_empty() {
        return active_rect.map(|rect| clamp_to_rect(base_pos.x, base_pos.y, phys_w, phys_h, rect));
    }

    Some(clamp_to_work_rects(base_pos.x, base_pos.y, phys_w, phys_h, rects))
}

fn apply_size_and_pos(
    window: &WebviewWindow,
    width: f64,
    height: f64,
    current_pos: Option<PhysicalPosition<i32>>,
    target_pos: Option<PhysicalPosition<i32>>,
) -> Result<(), String> {
    let move_first = matches!((current_pos, target_pos), (Some(cur), Some(next)) if next.y < cur.y);
    if move_first {
        if let Some(pos) = target_pos {
            let _ = window.set_position(pos);
        }
        window.set_size(LogicalSize::new(width, height)).map_err(|e| e.to_string())?;
    } else {
        window.set_size(LogicalSize::new(width, height)).map_err(|e| e.to_string())?;
        if let (Some(pos), cur) = (target_pos, current_pos) {
            if cur != Some(pos) {
                let _ = window.set_position(pos);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn mini_enter(
    window: WebviewWindow,
    state: State<'_, WindowModeState>,
    width: f64,
    height: f64,
    opacity: Option<f64>,
    pos: Option<(i32, i32)>,
) -> Result<(), String> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let area = active_work_rect(&window);
    let rects = monitor_work_rects(&window);
    let (w, h) = clamp_mini_dims_for_work_area(width, height, scale, area);
    let op = opacity.filter(|v| v.is_finite()).unwrap_or(0.96).clamp(0.35, 1.0);
    let mut mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
    if !mode.in_mini {
        let was_maximized = window.is_maximized().unwrap_or(false);
        let main_pos = window.outer_position().unwrap_or(PhysicalPosition::new(80, 80));
        let main_size = window.outer_size().unwrap_or(PhysicalSize::new(1120, 760));
        mode.saved_main = Some(SavedWindowBounds {
            was_maximized,
            pos: main_pos,
            size: main_size,
        });
        if was_maximized {
            let _ = window.unmaximize();
        }
        mode.in_mini = true;
    }
    mode.drawer_open = false;
    mode.drawer_anchor = None;
    mode.opacity = op;

    let preferred_pos = mode
        .saved_mini_pos
        .or_else(|| pos.map(|(x, y)| PhysicalPosition::new(x, y)));
    drop(mode);

    let _ = window.set_min_size(Some(LogicalSize::new(120.0, 8.0)));
    window.set_decorations(false).map_err(|e| e.to_string())?;
    window.set_always_on_top(true).map_err(|e| e.to_string())?;
    window.set_resizable(false).map_err(|e| e.to_string())?;
    window.set_size(LogicalSize::new(w, h)).map_err(|e| e.to_string())?;

    let phys_w = (w * scale).round() as i32;
    let phys_h = (h * scale).round() as i32;
    let target_pos = match preferred_pos {
        Some(saved) => {
            if rects.is_empty() {
                area.map(|r| clamp_to_rect(saved.x, saved.y, phys_w, phys_h, r))
                    .or(Some(saved))
            } else {
                Some(clamp_to_work_rects(saved.x, saved.y, phys_w, phys_h, &rects))
            }
        }
        None => area.map(|r| top_center_in_rect(phys_w, phys_h, r)),
    };
    if let Some(p) = target_pos {
        let _ = window.set_position(p);
    }
    apply_window_opacity(&window, op);
    Ok(())
}

#[tauri::command]
pub fn mini_resize(
    window: WebviewWindow,
    state: State<'_, WindowModeState>,
    width: f64,
    height: f64,
    drawer_open: Option<bool>,
) -> Result<(), String> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let active_rect = active_work_rect(&window);
    let rects = monitor_work_rects(&window);
    let current_pos = window.outer_position().ok();

    let mut mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
    if !mode.in_mini {
        return Ok(());
    }
    let was_drawer_open = mode.drawer_open;
    let (w, h) = clamp_mini_dims_for_work_area(width, height, scale, active_rect);
    let phys_w = (w * scale).round() as i32;
    let phys_h = (h * scale).round() as i32;

    let target_pos = current_pos.and_then(|pos| {
        resolve_mini_resize_position(
            pos,
            was_drawer_open,
            drawer_open,
            &mut mode.drawer_anchor,
            phys_w,
            phys_h,
            active_rect,
            &rects,
        )
    });

    if let Some(open) = drawer_open {
        mode.drawer_open = open;
    }
    drop(mode);

    apply_size_and_pos(&window, w, h, current_pos, target_pos)
}

#[tauri::command]
pub fn mini_set_opacity(
    window: WebviewWindow,
    state: State<'_, WindowModeState>,
    opacity: f64,
) -> Result<(), String> {
    let mut mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
    if !mode.in_mini {
        return Ok(());
    }
    let op = if opacity.is_finite() { opacity.clamp(0.35, 1.0) } else { 0.96 };
    mode.opacity = op;
    drop(mode);
    apply_window_opacity(&window, op);
    Ok(())
}

#[tauri::command]
pub fn mini_exit(
    window: WebviewWindow,
    state: State<'_, WindowModeState>,
) -> Result<Option<(i32, i32)>, String> {
    let rects = monitor_work_rects(&window);
    let mut mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
    let mini_pos = if mode.in_mini {
        mode.drawer_anchor.take().or_else(|| window.outer_position().ok())
    } else {
        mode.saved_mini_pos
    };
    mode.saved_mini_pos = mini_pos;
    mode.in_mini = false;
    mode.drawer_open = false;
    mode.drawer_anchor = None;
    mode.opacity = 1.0;
    let saved = mode.saved_main.take();
    drop(mode);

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
            let clamped = clamp_to_work_rects(
                saved.pos.x,
                saved.pos.y,
                saved.size.width as i32,
                saved.size.height as i32,
                &rects,
            );
            let _ = window.set_position(clamped);
        }
    }
    Ok(mini_pos.map(|p| (p.x, p.y)))
}

#[tauri::command]
pub fn mini_drag(window: WebviewWindow, state: State<'_, WindowModeState>) -> Result<(), String> {
    {
        let mut mode = state.0.lock().map_err(|_| "window mode lock poisoned".to_string())?;
        if !mode.in_mini {
            return Ok(());
        }
        // Once the user drags the window manually, closing the drawer stays where they put it.
        mode.drawer_anchor = None;
    }
    window.start_dragging().map_err(|e| e.to_string())?;
    if let Ok(pos) = window.outer_position() {
        if let Ok(mut mode) = state.0.lock() {
            mode.saved_mini_pos = Some(pos);
        }
    }
    Ok(())
}

/// Closes the app from the custom title bar. In sidecar mode the engine is stopped first, so a
/// download in progress does not leave a Python process behind.
#[tauri::command]
pub fn app_close(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    #[cfg(not(feature = "server-mode"))]
    crate::sidecar::stop(&app);
    #[cfg(feature = "server-mode")]
    let _ = app;
    window.close().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hd_work_area() -> WorkRect {
        // 1920x1080 with a 40px taskbar
        WorkRect { x: 0, y: 0, width: 1920, height: 1040 }
    }

    #[test]
    fn clamps_mini_dims_against_bounds_and_dpi_work_area() {
        // Normal 100% DPI allows both deck and expanded drawer heights
        assert_eq!(
            clamp_mini_dims_for_work_area(376.0, 432.0, 1.0, Some(hd_work_area())),
            (376.0, 432.0)
        );
        // Oversized values clamp to MINI_MAX_*
        assert_eq!(
            clamp_mini_dims_for_work_area(900.0, 1200.0, 1.0, Some(hd_work_area())),
            (MINI_MAX_WIDTH, MINI_MAX_HEIGHT)
        );
        // Non-finite falls back to defaults
        assert_eq!(
            clamp_mini_dims_for_work_area(f64::NAN, f64::INFINITY, 1.0, Some(hd_work_area())),
            (MINI_DEFAULT_WIDTH, MINI_DEFAULT_HEIGHT)
        );
        // 1280x720 at 150% DPI has logical height 680 / 1.5 = 453.3px -> clamps taller drawer
        let laptop_720p = WorkRect { x: 0, y: 0, width: 1280, height: 680 };
        let (w150, h150) = clamp_mini_dims_for_work_area(376.0, 520.0, 1.5, Some(laptop_720p));
        assert_eq!(w150, 376.0);
        assert!((h150 - (680.0 / 1.5)).abs() < 0.01);
        assert!((h150 * 1.5).round() as i32 <= laptop_720p.height);

        // 200% DPI on 1040px tall work area -> max logical height 520px
        let (_, h200) = clamp_mini_dims_for_work_area(376.0, 620.0, 2.0, Some(hd_work_area()));
        assert!((h200 - 520.0).abs() < 0.01);
    }

    #[test]
    fn opening_drawer_near_taskbar_saves_anchor_shifts_up_and_restores_on_close() {
        let rect = hd_work_area();
        let rects = [rect];
        let mut anchor = None;

        // Floating deck parked right above taskbar: y = 1040 - 176 = 864
        let deck_pos = PhysicalPosition::new(1400, 864);

        // Open playlist drawer (height grows to 432)
        let opened = resolve_mini_resize_position(
            deck_pos,
            false,
            Some(true),
            &mut anchor,
            376,
            432,
            Some(rect),
            &rects,
        )
        .unwrap();
        assert_eq!(anchor, Some(deck_pos));
        assert_eq!(opened, PhysicalPosition::new(1400, 608)); // shifted up to stay above taskbar

        // Switch from playlist to lyrics while open: keeps original anchor
        let switched = resolve_mini_resize_position(
            opened,
            true,
            Some(true),
            &mut anchor,
            376,
            432,
            Some(rect),
            &rects,
        )
        .unwrap();
        assert_eq!(anchor, Some(deck_pos));
        assert_eq!(switched, opened);

        // Close drawer: restores original pre-drawer anchor position
        let closed = resolve_mini_resize_position(
            switched,
            true,
            Some(false),
            &mut anchor,
            376,
            176,
            Some(rect),
            &rects,
        )
        .unwrap();
        assert_eq!(anchor, None);
        assert_eq!(closed, deck_pos);
    }

    #[test]
    fn moved_window_never_snaps_back_to_top_center() {
        let rect = hd_work_area();
        let rects = [rect];
        let mut anchor = None;
        // User placed the window near the top-left edge (not centered)
        let user_pos = PhysicalPosition::new(200, 10);
        let opened = resolve_mini_resize_position(
            user_pos,
            false,
            Some(true),
            &mut anchor,
            376,
            432,
            Some(rect),
            &rects,
        )
        .unwrap();
        assert_eq!(opened, user_pos);
        assert_eq!(anchor, Some(user_pos));

        let closed = resolve_mini_resize_position(
            opened,
            true,
            Some(false),
            &mut anchor,
            376,
            176,
            Some(rect),
            &rects,
        )
        .unwrap();
        assert_eq!(closed, user_pos);
        assert_eq!(anchor, None);
    }

    #[test]
    fn manual_drag_clears_anchor_so_close_stays_in_place() {
        let rect = hd_work_area();
        let rects = [rect];
        // Simulate anchor already cleared by mini_drag while drawer is open
        let mut anchor = None;
        let dragged_pos = PhysicalPosition::new(200, 180);
        let closed = resolve_mini_resize_position(
            dragged_pos,
            true,
            Some(false),
            &mut anchor,
            376,
            176,
            Some(rect),
            &rects,
        )
        .unwrap();
        assert_eq!(closed, dragged_pos);
    }
}
