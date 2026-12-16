use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.musyric.audio";

/// Initializes the native Android background audio plugin.
/// On non-Android platforms this is a lightweight no-op so desktop builds and tests stay unchanged.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("musyric-audio")
        .setup(|_app, api| {
            #[cfg(target_os = "android")]
            {
                let _handle = api.register_android_plugin(PLUGIN_IDENTIFIER, "MusyricAudioPlugin")?;
                let _ = _handle;
            }
            #[cfg(not(target_os = "android"))]
            let _ = api;
            Ok(())
        })
        .build()
}
