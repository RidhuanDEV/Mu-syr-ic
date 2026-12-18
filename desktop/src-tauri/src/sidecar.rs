//! Tauri shell that owns the Python sidecar (`musyric-sidecar`).
//!
//! The webview never gets shell permissions. It calls `sidecar_send` with one JSON request line,
//! and receives every line the sidecar prints as a `sidecar://line` event. The sidecar is spawned
//! once at startup, bound to a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), and
//! killed cleanly when the app exits or before an update installer runs.

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_shell::ShellExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const SHUTDOWN_LINE: &str = "{\"id\":0,\"method\":\"shutdown\",\"params\":{}}\n";

#[cfg(windows)]
mod win_job {
    use std::ptr::null_mut;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        WaitForSingleObject,
    };

    pub struct SidecarJob {
        job: HANDLE,
        process: HANDLE,
    }

    // Kernel handles are safe to transfer across threads; ownership is unique to SidecarJob.
    unsafe impl Send for SidecarJob {}
    unsafe impl Sync for SidecarJob {}

    impl SidecarJob {
        pub fn attach(pid: u32) -> Result<Self, String> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Err("CreateJobObjectW failed".into());
                }

                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    CloseHandle(job);
                    return Err("SetInformationJobObject failed".into());
                }

                let process = OpenProcess(
                    PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                    0,
                    pid,
                );
                if process.is_null() {
                    CloseHandle(job);
                    return Err("OpenProcess failed".into());
                }

                if AssignProcessToJobObject(job, process) == 0 {
                    CloseHandle(process);
                    CloseHandle(job);
                    return Err("AssignProcessToJobObject failed".into());
                }

                Ok(Self { job, process })
            }
        }

        pub fn wait_exit(&self, timeout_ms: u32) -> bool {
            if self.process.is_null() {
                return true;
            }
            unsafe { WaitForSingleObject(self.process, timeout_ms) == 0 }
        }

        pub fn terminate_and_close(mut self) {
            unsafe {
                if !self.job.is_null() {
                    let _ = TerminateJobObject(self.job, 0);
                }
                if !self.process.is_null() {
                    let _ = WaitForSingleObject(self.process, 1500);
                    CloseHandle(self.process);
                    self.process = null_mut();
                }
                if !self.job.is_null() {
                    CloseHandle(self.job);
                    self.job = null_mut();
                }
            }
        }
    }

    impl Drop for SidecarJob {
        fn drop(&mut self) {
            unsafe {
                if !self.process.is_null() {
                    CloseHandle(self.process);
                    self.process = null_mut();
                }
                if !self.job.is_null() {
                    CloseHandle(self.job);
                    self.job = null_mut();
                }
            }
        }
    }
}

#[derive(Default)]
struct SidecarSlot {
    child: Option<CommandChild>,
    #[cfg(windows)]
    job: Option<win_job::SidecarJob>,
}

#[derive(Default)]
pub struct Sidecar(Mutex<SidecarSlot>);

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
        .child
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

    #[cfg(windows)]
    let job = match win_job::SidecarJob::attach(child.pid()) {
        Ok(job) => Some(job),
        Err(err) => {
            eprintln!("could not bind sidecar to Windows Job Object: {err}");
            None
        }
    };

    if let Ok(mut guard) = app.state::<Sidecar>().0.lock() {
        guard.child = Some(child);
        #[cfg(windows)]
        {
            guard.job = job;
        }
    }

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
                        guard.child = None;
                        #[cfg(windows)]
                        {
                            guard.job = None;
                        }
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

/// Stops the engine immediately (used by the custom close button, before the window goes away).
pub fn stop(app: &AppHandle) {
    let slot = app
        .state::<Sidecar>()
        .0
        .lock()
        .ok()
        .map(|mut guard| std::mem::take(&mut *guard));
    if let Some(mut slot) = slot {
        if let Some(child) = slot.child.take() {
            let _ = child.kill();
        }
        #[cfg(windows)]
        if let Some(job) = slot.job.take() {
            job.terminate_and_close();
        }
    }
}

/// Gracefully asks the sidecar to exit, forcibly terminates its entire Windows process tree
/// (PyInstaller parent, child Python interpreter, and any `ffmpeg.exe`), and waits until sidecar
/// binaries are no longer locked before an NSIS update runs.
#[cfg(windows)]
pub async fn stop_and_wait(app: &AppHandle) {
    let mut slot = app
        .state::<Sidecar>()
        .0
        .lock()
        .ok()
        .map(|mut guard| std::mem::take(&mut *guard))
        .unwrap_or_default();

    if let Some(ref mut child) = slot.child {
        let _ = child.write(SHUTDOWN_LINE.as_bytes());
    }

    let _ = tauri::async_runtime::spawn_blocking(move || {
        if let Some(ref job) = slot.job {
            let _ = job.wait_exit(1500);
        } else if slot.child.is_some() {
            std::thread::sleep(std::time::Duration::from_millis(300));
        }

        if let Some(child) = slot.child.take() {
            let _ = child.kill();
        }
        if let Some(job) = slot.job.take() {
            job.terminate_and_close();
        }

        if let Some(dir) = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|p| p.to_path_buf()))
        {
            let binaries = [dir.join("musyric-sidecar.exe"), dir.join("ffmpeg.exe")];
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(3000);
            loop {
                let any_locked = binaries.iter().any(|path| {
                    if !path.is_file() {
                        return false;
                    }
                    match std::fs::OpenOptions::new().read(true).write(true).open(path) {
                        Err(err) => err.raw_os_error() == Some(32),
                        Ok(_) => false,
                    }
                });
                if !any_locked || std::time::Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
    })
    .await;
}

/// Release page the update checker fallback button may open (Settings > Updates, Windows build only).
const ALLOWED_RELEASE_URL_PREFIX: &str = "https://github.com/ilhamdsofyan/Mu-syr-ic/releases";

#[tauri::command]
pub fn open_release_url(app: AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    if !url.starts_with(ALLOWED_RELEASE_URL_PREFIX) {
        return Err("unsupported release url".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}
