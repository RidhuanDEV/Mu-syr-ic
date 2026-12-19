//! Musyric app shell. Two modes, chosen at build time:
//! - sidecar mode (Windows desktop, default): owns the bundled Python engine (`sidecar.rs`).
//! - server mode (Android, iOS, or desktop with `--features server-mode`): a client of a Musyric server
//!   (`remote.rs`); songs are downloaded into the app's own folder and played offline.
//!
//! Desktop builds of either mode also get the mini-player window modes (`window.rs`).

#[cfg(any(mobile, feature = "server-mode"))]
mod itunes;
#[cfg(any(mobile, feature = "server-mode"))]
mod remote;
#[cfg(all(desktop, not(feature = "server-mode")))]
mod sidecar;
#[cfg(all(target_os = "windows", not(feature = "server-mode")))]
mod updater;
#[cfg(desktop)]
mod window;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_musyric_audio::init());

    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(window::WindowModeState::default());

    #[cfg(all(desktop, not(feature = "server-mode")))]
    let builder = {
        let builder = builder
            .plugin(tauri_plugin_shell::init())
            .manage(sidecar::Sidecar::default())
            .setup(|app| {
                sidecar::setup(app.handle());
                Ok(())
            });
        #[cfg(target_os = "windows")]
        let builder = builder
            .manage(updater::UpdaterState::default())
            .invoke_handler(tauri::generate_handler![
                sidecar::sidecar_send,
                sidecar::open_release_url,
                updater::updater_check,
                updater::updater_download,
                updater::updater_install,
                window::mini_enter,
                window::mini_resize,
                window::mini_set_collapsed,
                window::mini_set_opacity,
                window::mini_exit,
                window::mini_drag,
                window::app_close
            ]);
        #[cfg(not(target_os = "windows"))]
        let builder = builder.invoke_handler(tauri::generate_handler![
            sidecar::sidecar_send,
            sidecar::open_release_url,
            window::mini_enter,
            window::mini_resize,
            window::mini_set_collapsed,
            window::mini_set_opacity,
            window::mini_exit,
            window::mini_drag,
            window::app_close
        ]);
        builder
    };

    #[cfg(any(mobile, feature = "server-mode"))]
    let builder = builder.setup(|app| {
        use tauri::Manager;
        let remote = remote::Remote::new(app.handle())?;
        app.manage(remote);
        app.manage(itunes::Itunes::new(app.handle())?);
        Ok(())
    });

    #[cfg(all(desktop, feature = "server-mode"))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        remote::remote_status,
        remote::remote_login,
        remote::remote_register,
        remote::remote_logout,
        remote::remote_api,
        remote::remote_sync,
        remote::remote_read_lyrics,
        remote::remote_local_files,
        remote::remote_scan_local,
        remote::remote_delete_local,
        remote::remote_check_update,
        remote::remote_download_apk,
        remote::remote_cleanup_updates,
        itunes::itunes_fetch,
        window::mini_enter,
        window::mini_resize,
        window::mini_set_collapsed,
        window::mini_set_opacity,
        window::mini_exit,
        window::mini_drag,
        window::app_close
    ]);

    #[cfg(mobile)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        remote::remote_status,
        remote::remote_login,
        remote::remote_register,
        remote::remote_logout,
        remote::remote_api,
        remote::remote_sync,
        remote::remote_read_lyrics,
        remote::remote_local_files,
        remote::remote_scan_local,
        remote::remote_delete_local,
        remote::remote_check_update,
        remote::remote_download_apk,
        remote::remote_cleanup_updates,
        itunes::itunes_fetch
    ]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
