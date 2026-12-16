//! Tauri shell that owns the Python sidecar (`musyric-sidecar`).
//!
//! The webview never gets shell permissions. It calls `sidecar_send` with one JSON request line,
//! and receives every line the sidecar prints as a `sidecar://line` event. The sidecar is spawned
//! once at startup and killed when the app exits (`kill_on_drop`).

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_shell::ShellExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};

const MAX_REQUEST_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub struct Sidecar(Mutex<Option<CommandChild>>);

#[tauri::command]
pub fn sidecar_send(line: String, sidecar: State<'_, Sidecar>) -> Result<(), String> {
    if line.len() > MAX_REQUEST_BYTES {
        return Err("request too large".into());
    }
    if line.contains('\n') || line.contains('\r') {
        return Err("request must be a single line".into());
    }
    let mut guard = sidecar
        .0
        .lock()
        .map_err(|_| "sidecar lock poisoned".to_string())?;
    let child = guard
        .as_mut()
        .ok_or_else(|| "the download engine is not running".to_string())?;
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
    let Ok(message) = serde_json::from_str::<serde_json::Value>(line) else {
        return;
    };
    if message.get("event").and_then(|v| v.as_str()) != Some("settings") {
        return;
    }
    let Some(dir) = message.pointer("/data/music_dir").and_then(|v| v.as_str()) else {
        return;
    };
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
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|p| p.to_path_buf()))
    {
        if dir.join("ffmpeg.exe").is_file() || dir.join("ffmpeg").is_file() {
            command = command.env("MUSYRIC_FFMPEG_DIR", dir);
        }
    }
    let (mut events, child) = command.spawn().map_err(|err| err.to_string())?;

    *app.state::<Sidecar>()
        .0
        .lock()
        .map_err(|_| "sidecar lock poisoned".to_string())? = Some(child);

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

pub fn setup(app: &AppHandle) {
    if let Err(err) = spawn_sidecar(app) {
        eprintln!("failed to start the download engine: {err}");
        let _ = app.emit("sidecar://terminated", Option::<i32>::None);
    }
}

/// Stops the engine now (used by the custom close button, before the window goes away).
pub fn stop(app: &AppHandle) {
    if let Ok(mut guard) = app.state::<Sidecar>().0.lock() {
        if let Some(child) = guard.take() {
            let _ = child.kill();
        }
    }
}

/// Release page the update checker may open (Settings > Updates, Windows build only).
const ALLOWED_RELEASE_URL_PREFIX: &str = "https://github.com/ilhamdsofyan/Mu-syr-ic/releases";

#[tauri::command]
pub fn open_release_url(app: AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    if !url.starts_with(ALLOWED_RELEASE_URL_PREFIX) {
        return Err("unsupported release url".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}
