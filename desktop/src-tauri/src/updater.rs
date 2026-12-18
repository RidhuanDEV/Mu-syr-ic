//! In-app auto-updater for Windows desktop builds (`!SERVER_MODE`).
//!
//! All network, signature verification (Minisign Ed25519 via `tauri-plugin-updater`), and installer
//! execution run inside Rust so webview capabilities stay minimal and CSP stays strict.

use serde::Serialize;
use tauri::{AppHandle, State, ipc::Channel};
use tauri_plugin_updater::{Error as UpdaterError, Update, Updater, UpdaterExt};

const PLACEHOLDER_PUBKEY: &str = "REPLACE_WITH_TAURI_SIGNER_PUBKEY";
const RELEASES_PAGE: &str = "https://github.com/ilhamdsofyan/Mu-syr-ic/releases";

#[derive(Default)]
struct PendingUpdate {
    update: Option<Update>,
    bytes: Option<Vec<u8>>,
    busy: bool,
}

#[derive(Default)]
pub struct UpdaterState(tauri::async_runtime::Mutex<PendingUpdate>);

#[derive(Serialize)]
pub struct UpdateCheckResult {
    current_version: String,
    latest_version: String,
    has_update: bool,
    release_url: String,
    notes: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum DownloadEvent {
    Started {
        content_length: Option<u64>,
    },
    Progress {
        downloaded: u64,
        content_length: Option<u64>,
    },
    Verifying,
    Finished {
        bytes: usize,
    },
}

#[derive(Serialize)]
pub struct DownloadReady {
    version: String,
    bytes: usize,
}

pub(crate) fn is_local_test_endpoint(raw: &str) -> bool {
    raw.starts_with("http://127.0.0.1:") || raw.starts_with("http://localhost:")
}

pub(crate) fn validate_pubkey_config(pubkey: Option<&str>) -> Result<(), String> {
    match pubkey.map(str::trim) {
        Some(pk) if !pk.is_empty() && pk != PLACEHOLDER_PUBKEY => Ok(()),
        _ => Err("UPDATER_NOT_CONFIGURED".into()),
    }
}

pub(crate) fn classify_updater_error(err: &UpdaterError) -> String {
    match err {
        UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::SignedVersionMismatch { .. }
        | UpdaterError::MissingSignedVersion => "UPDATER_SIGNATURE_INVALID".into(),
        UpdaterError::Reqwest(_) | UpdaterError::Network(_) | UpdaterError::Http(_) => {
            "UPDATER_NETWORK_ERROR".into()
        }
        UpdaterError::ReleaseNotFound
        | UpdaterError::Serialization(_)
        | UpdaterError::TargetNotFound(_)
        | UpdaterError::TargetsNotFound(_)
        | UpdaterError::Semver(_)
        | UpdaterError::UrlParse(_)
        | UpdaterError::FormatDate
        | UpdaterError::EmptyEndpoints => "UPDATER_INVALID_MANIFEST".into(),
        other => format!("UPDATER_FAILED: {other}"),
    }
}

fn build_updater(app: &AppHandle) -> Result<Updater, String> {
    let updater_cfg = app.config().plugins.0.get("updater");
    let pubkey = updater_cfg
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str());
    validate_pubkey_config(pubkey)?;

    if let Some(endpoints) = updater_cfg
        .and_then(|v| v.get("endpoints"))
        .and_then(|v| v.as_array())
    {
        for ep in endpoints {
            if let Some(url) = ep.as_str() {
                if !url.starts_with("https://") && !is_local_test_endpoint(url) {
                    return Err("UPDATER_INVALID_MANIFEST".into());
                }
            }
        }
    }

    app.updater_builder()
        .build()
        .map_err(|err| classify_updater_error(&err))
}

#[tauri::command]
pub async fn updater_check(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, String> {
    {
        let mut guard = state.0.lock().await;
        if guard.busy {
            return Err("UPDATER_BUSY".into());
        }
        guard.busy = true;
    }

    let current_version = app.package_info().version.to_string();
    let check_res = match build_updater(&app) {
        Ok(updater) => updater
            .check()
            .await
            .map_err(|err| classify_updater_error(&err)),
        Err(err) => Err(err),
    };

    let mut guard = state.0.lock().await;
    guard.busy = false;
    match check_res {
        Ok(Some(update)) => {
            let latest_version = update.version.clone();
            let notes = update.body.clone();
            let release_url = format!("{RELEASES_PAGE}/tag/v{latest_version}");
            guard.update = Some(update);
            guard.bytes = None;
            Ok(UpdateCheckResult {
                current_version,
                latest_version,
                has_update: true,
                release_url,
                notes,
            })
        }
        Ok(None) => {
            guard.update = None;
            guard.bytes = None;
            Ok(UpdateCheckResult {
                current_version: current_version.clone(),
                latest_version: current_version,
                has_update: false,
                release_url: RELEASES_PAGE.into(),
                notes: None,
            })
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub async fn updater_download(
    state: State<'_, UpdaterState>,
    on_event: Channel<DownloadEvent>,
) -> Result<DownloadReady, String> {
    let update = {
        let mut guard = state.0.lock().await;
        if guard.busy {
            return Err("UPDATER_BUSY".into());
        }
        let Some(update) = guard.update.take() else {
            return Err("UPDATER_NOT_CHECKED".into());
        };
        guard.bytes = None;
        guard.busy = true;
        update
    };

    let version = update.version.clone();
    let mut started = false;
    let mut downloaded: u64 = 0;

    let download_res = update
        .download(
            |chunk_len, content_length| {
                if !started {
                    started = true;
                    let _ = on_event.send(DownloadEvent::Started { content_length });
                }
                downloaded = downloaded.saturating_add(chunk_len as u64);
                let _ = on_event.send(DownloadEvent::Progress {
                    downloaded,
                    content_length,
                });
            },
            || {
                let _ = on_event.send(DownloadEvent::Verifying);
            },
        )
        .await;

    let mut guard = state.0.lock().await;
    guard.busy = false;
    match download_res {
        Ok(bytes) => {
            let len = bytes.len();
            let _ = on_event.send(DownloadEvent::Finished { bytes: len });
            guard.update = Some(update);
            guard.bytes = Some(bytes);
            Ok(DownloadReady { version, bytes: len })
        }
        Err(err) => {
            guard.update = Some(update);
            Err(classify_updater_error(&err))
        }
    }
}

#[tauri::command]
pub async fn updater_install(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<(), String> {
    let (update, bytes) = {
        let mut guard = state.0.lock().await;
        if guard.busy {
            return Err("UPDATER_BUSY".into());
        }
        let Some(bytes) = guard.bytes.take() else {
            return Err("UPDATER_NOT_DOWNLOADED".into());
        };
        let Some(update) = guard.update.take() else {
            guard.bytes = Some(bytes);
            return Err("UPDATER_NOT_DOWNLOADED".into());
        };
        guard.busy = true;
        (update, bytes)
    };

    crate::sidecar::stop_and_wait(&app).await;

    match update.install(&bytes) {
        Ok(()) => {
            let mut guard = state.0.lock().await;
            guard.busy = false;
            // On Windows, Update::install launches the passive NSIS installer and exits; fallback if still alive.
            app.restart();
        }
        Err(err) => {
            let code = classify_updater_error(&err);
            crate::sidecar::setup(&app);
            let mut guard = state.0.lock().await;
            guard.update = Some(update);
            guard.bytes = Some(bytes);
            guard.busy = false;
            Err(code)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_local_mock_endpoints_only() {
        assert!(is_local_test_endpoint("http://127.0.0.1:8787/latest.json"));
        assert!(is_local_test_endpoint("http://localhost:9000/latest.json"));
        assert!(!is_local_test_endpoint("http://example.com/latest.json"));
        assert!(!is_local_test_endpoint("https://127.0.0.1:8787/latest.json"));
    }

    #[test]
    fn validates_pubkey_config() {
        assert!(validate_pubkey_config(None).is_err());
        assert!(validate_pubkey_config(Some("")).is_err());
        assert!(validate_pubkey_config(Some(PLACEHOLDER_PUBKEY)).is_err());
        assert!(validate_pubkey_config(Some("dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk=")).is_ok());
    }

    #[test]
    fn classifies_signature_network_and_manifest_errors() {
        assert_eq!(
            classify_updater_error(&UpdaterError::MissingSignedVersion),
            "UPDATER_SIGNATURE_INVALID"
        );
        assert_eq!(
            classify_updater_error(&UpdaterError::SignatureUtf8("bad".into())),
            "UPDATER_SIGNATURE_INVALID"
        );
        assert_eq!(
            classify_updater_error(&UpdaterError::SignedVersionMismatch {
                signed: "0.1.3".into(),
                announced: "0.1.4".into(),
            }),
            "UPDATER_SIGNATURE_INVALID"
        );
        assert_eq!(
            classify_updater_error(&UpdaterError::Network("reset".into())),
            "UPDATER_NETWORK_ERROR"
        );
        assert_eq!(
            classify_updater_error(&UpdaterError::ReleaseNotFound),
            "UPDATER_INVALID_MANIFEST"
        );
    }
}
