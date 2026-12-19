//! Server mode (phones, and desktops built with `--features server-mode`): the app is a client of a Musyric
//! server. Rust owns the session: the webview never sees the access or refresh token, can call only the
//! music endpoints, and can only ask for files that are saved inside the app's own music folder.

use std::net::IpAddr;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_http::reqwest::{self, Method, StatusCode, Url};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

const SESSION_FILE: &str = "session.json";
const MAX_JSON_BYTES: usize = 8 * 1024 * 1024;
const MAX_LYRICS_BYTES: u64 = 512 * 1024;
const FILE_TYPES: [&str; 3] = ["m4a", "jpg", "lrc"];

#[derive(Default, Serialize, Deserialize, Clone)]
struct Saved {
    server: Option<String>,
    email: Option<String>,
    refresh_token: Option<String>,
}

#[derive(Default)]
struct Session {
    saved: Saved,
    access: Option<(String, Instant)>,
}

pub struct Remote {
    client: reqwest::Client,
    session: Mutex<Session>,
    data_dir: PathBuf,
    music_dir: PathBuf,
}

#[derive(Serialize)]
pub struct Status {
    logged_in: bool,
    server: Option<String>,
    email: Option<String>,
    music_dir: String,
}

#[derive(Serialize)]
pub struct ApiResponse {
    status: u16,
    body: Value,
}

#[derive(Serialize, Default)]
pub struct SyncResult {
    downloaded: Vec<String>,
    failed: Vec<String>,
}

#[derive(Serialize, Default, Debug, PartialEq, Eq)]
pub struct DeleteLocalResult {
    deleted: usize,
    freed_bytes: u64,
    album_removed: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct SyncProgressPayload {
    file: String,
    title: String,
    file_index: usize,
    file_total: usize,
    percent: Option<f64>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    speed_bps: Option<f64>,
    eta_seconds: Option<f64>,
}

/// Exponential moving average speed tracker so KB/s and MB/s displays stay readable without jitter.
struct SpeedTracker {
    window_start: Instant,
    window_bytes: u64,
    ema_bps: Option<f64>,
}

impl SpeedTracker {
    fn new() -> Self {
        Self {
            window_start: Instant::now(),
            window_bytes: 0,
            ema_bps: None,
        }
    }

    fn record(&mut self, bytes: u64, now: Instant) -> Option<f64> {
        self.window_bytes += bytes;
        let elapsed = now.duration_since(self.window_start).as_secs_f64();
        if elapsed >= 0.2 {
            let instant_bps = self.window_bytes as f64 / elapsed;
            let smoothed = match self.ema_bps {
                Some(prev) => prev * 0.7 + instant_bps * 0.3,
                None => instant_bps,
            };
            self.ema_bps = Some(smoothed);
            self.window_start = now;
            self.window_bytes = 0;
        }
        self.ema_bps
    }
}

fn display_title_for_rel(rel: &str) -> String {
    let stem = Path::new(rel)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(rel);
    let (_, _, title) = parse_track_filename(stem);
    if title.is_empty() {
        stem.to_string()
    } else {
        title
    }
}

#[derive(Deserialize)]
struct TokenData {
    token: String,
    #[serde(rename = "refreshToken")]
    refresh_token: Option<String>,
    #[serde(rename = "expiresIn")]
    expires_in: Option<u64>,
}

#[derive(Deserialize)]
struct Envelope<T> {
    data: T,
}

impl Remote {
    pub fn new(app: &AppHandle) -> Result<Self, String> {
        let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let music_dir = data_dir.join("music");
        std::fs::create_dir_all(&music_dir).map_err(|e| e.to_string())?;
        // The player reads songs and covers through the asset protocol; allow only this folder.
        app.asset_protocol_scope()
            .allow_directory(&music_dir, true)
            .map_err(|e| e.to_string())?;
        let saved = std::fs::read(data_dir.join(SESSION_FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Saved>(&bytes).ok())
            .unwrap_or_default();
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .user_agent(concat!("Musyric/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            client,
            session: Mutex::new(Session {
                saved,
                access: None,
            }),
            data_dir,
            music_dir,
        })
    }

    fn persist(&self, saved: &Saved) -> Result<(), String> {
        let path = self.data_dir.join(SESSION_FILE);
        let part = self.data_dir.join(format!("{SESSION_FILE}.part"));
        std::fs::write(&part, serde_json::to_vec(saved).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&part, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&part, &path).map_err(|e| e.to_string())
    }

    fn status_of(&self, session: &Session) -> Status {
        Status {
            logged_in: session.saved.refresh_token.is_some() && session.saved.server.is_some(),
            server: session.saved.server.clone(),
            email: session.saved.email.clone(),
            music_dir: self.music_dir.to_string_lossy().into_owned(),
        }
    }

    fn server_url(session: &Session, path: &str) -> Result<Url, String> {
        let base = session.saved.server.as_deref().ok_or("Not signed in.")?;
        Url::parse(base)
            .and_then(|b| b.join(path))
            .map_err(|e| e.to_string())
    }

    /// Exchanges the refresh token for a new pair (the server rotates it on every use).
    async fn refresh(&self, session: &mut Session) -> Result<String, String> {
        let refresh = session
            .saved
            .refresh_token
            .clone()
            .ok_or("Not signed in.")?;
        let url = Self::server_url(session, "/api/auth/refresh")?;
        let response = self
            .client
            .post(url)
            .timeout(Duration::from_secs(30))
            .json(&serde_json::json!({ "refreshToken": refresh }))
            .send()
            .await
            .map_err(network_error)?;
        if response.status() == StatusCode::UNAUTHORIZED
            || response.status() == StatusCode::FORBIDDEN
        {
            session.saved.refresh_token = None;
            session.access = None;
            self.persist(&session.saved)?;
            return Err("SESSION_EXPIRED".into());
        }
        let data = read_envelope::<TokenData>(response).await?;
        self.store_tokens(session, data)
    }

    fn store_tokens(&self, session: &mut Session, data: TokenData) -> Result<String, String> {
        let lifetime =
            Duration::from_secs(data.expires_in.unwrap_or(900).saturating_sub(30).max(30));
        session.access = Some((data.token.clone(), Instant::now() + lifetime));
        session.saved.refresh_token = Some(
            data.refresh_token
                .ok_or("The server did not return a refresh token.")?,
        );
        self.persist(&session.saved)?;
        Ok(data.token)
    }

    async fn access_token(&self, session: &mut Session) -> Result<String, String> {
        match &session.access {
            Some((token, until)) if Instant::now() < *until => Ok(token.clone()),
            _ => self.refresh(session).await,
        }
    }

    /// Sends an authenticated request; on 401 it refreshes once and retries. The session lock is held only
    /// while reading or rotating tokens, never during the request, so a long download blocks nothing.
    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<reqwest::Response, String> {
        let (url, token) = {
            let mut session = self.session.lock().await;
            let url = Self::server_url(&session, path)?;
            (url, self.access_token(&mut session).await?)
        };
        let build = |token: &str| {
            let mut request = self
                .client
                .request(method.clone(), url.clone())
                .bearer_auth(token)
                .timeout(timeout);
            if let Some(json) = body {
                request = request.json(json);
            }
            request
        };
        let response = build(&token).send().await.map_err(network_error)?;
        if response.status() != StatusCode::UNAUTHORIZED {
            return Ok(response);
        }
        let fresh = {
            let mut session = self.session.lock().await;
            match &session.access {
                // Another request already rotated the tokens: reuse them. Refreshing again would replay a
                // used refresh token, and the server would revoke the whole session.
                Some((current, until)) if *current != token && Instant::now() < *until => {
                    current.clone()
                }
                _ => {
                    session.access = None;
                    self.refresh(&mut session).await?
                }
            }
        };
        let response = build(&fresh).send().await.map_err(network_error)?;
        if response.status() == StatusCode::UNAUTHORIZED {
            return Err("SESSION_EXPIRED".into());
        }
        Ok(response)
    }

    fn local_path(&self, rel: &str) -> Result<PathBuf, String> {
        Ok(self.music_dir.join(clean_relative(rel)?))
    }
}

async fn read_envelope<T: for<'de> Deserialize<'de>>(
    response: reqwest::Response,
) -> Result<T, String> {
    let status = response.status();
    let bytes = response.bytes().await.map_err(network_error)?;
    if !status.is_success() {
        return Err(
            server_message(&bytes).unwrap_or_else(|| format!("The server answered {status}."))
        );
    }
    serde_json::from_slice::<Envelope<T>>(&bytes)
        .map(|e| e.data)
        .map_err(|_| "Unexpected answer from the server.".into())
}

fn server_message(bytes: &[u8]) -> Option<String> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    value.get("message")?.as_str().map(str::to_owned)
}

fn network_error(err: reqwest::Error) -> String {
    if err.is_timeout() {
        "The server took too long to answer.".into()
    } else if err.is_connect() {
        "OFFLINE".into()
    } else {
        "Could not reach the server.".into()
    }
}

/// https only, except plain http to this device or a home network (for a server on the LAN).
fn parse_server(raw: &str) -> Result<String, String> {
    let url = Url::parse(raw.trim())
        .map_err(|_| "Enter the server address, like https://music.example.com".to_string())?;
    let host = url
        .host_str()
        .ok_or("The server address needs a host name.")?;
    let local = host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .map(|ip| match ip {
                IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
                IpAddr::V6(v6) => v6.is_loopback(),
            })
            .unwrap_or(false);
    let scheme_ok = url.scheme() == "https" || (url.scheme() == "http" && local);
    if !scheme_ok
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !(url.path() == "/" || url.path().is_empty())
    {
        return Err("Use an https:// server address without a path.".into());
    }
    Ok(url.origin().ascii_serialization())
}

/// A path relative to the music folder: forward slashes, no "..", only song, cover and lyrics files.
fn clean_relative(rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || rel.len() > 1000 || rel.contains(['\\', ':', '\0']) {
        return Err("Invalid file path.".into());
    }
    let ext_ok = Path::new(rel)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| FILE_TYPES.contains(&e.to_ascii_lowercase().as_str()));
    let mut out = PathBuf::new();
    for part in rel.split('/') {
        match Path::new(part).components().next() {
            Some(Component::Normal(p)) if !part.is_empty() && part != "." => out.push(p),
            _ => return Err("Invalid file path.".into()),
        }
    }
    if !ext_ok {
        return Err("Invalid file path.".into());
    }
    Ok(out)
}

fn allowed_api_path(path: &str) -> bool {
    (path.starts_with("/api/music/") || path == "/api/auth/me")
        && !path.contains("..")
        && !path.contains('#')
}

#[tauri::command]
pub async fn remote_status(remote: State<'_, Remote>) -> Result<Status, String> {
    let session = remote.session.lock().await;
    Ok(remote.status_of(&session))
}

#[tauri::command]
pub async fn remote_login(
    server: String,
    email: String,
    password: String,
    remote: State<'_, Remote>,
) -> Result<Status, String> {
    let origin = parse_server(&server)?;
    sign_in(&remote, origin, &email, &password).await
}

/// Creates an account (the server requires its invite code), then signs in with it.
#[tauri::command]
pub async fn remote_register(
    server: String,
    email: String,
    password: String,
    invite_code: String,
    remote: State<'_, Remote>,
) -> Result<Status, String> {
    let origin = parse_server(&server)?;
    let url = Url::parse(&origin)
        .and_then(|b| b.join("/api/auth/register"))
        .map_err(|e| e.to_string())?;
    let response = remote
        .client
        .post(url)
        .timeout(Duration::from_secs(30))
        .json(&serde_json::json!({
            "email": email.trim(),
            "password": password,
            "invite_code": invite_code.trim(),
        }))
        .send()
        .await
        .map_err(network_error)?;
    read_envelope::<serde_json::Value>(response).await?;
    sign_in(&remote, origin, &email, &password).await
}

async fn sign_in(
    remote: &Remote,
    origin: String,
    email: &str,
    password: &str,
) -> Result<Status, String> {
    let url = Url::parse(&origin)
        .and_then(|b| b.join("/api/auth/login"))
        .map_err(|e| e.to_string())?;
    let response = remote
        .client
        .post(url)
        .timeout(Duration::from_secs(30))
        .json(&serde_json::json!({ "email": email.trim(), "password": password }))
        .send()
        .await
        .map_err(network_error)?;
    if response.status() == StatusCode::UNAUTHORIZED {
        return Err("Wrong email or password.".into());
    }
    let data = read_envelope::<TokenData>(response).await?;
    let mut session = remote.session.lock().await;
    session.saved = Saved {
        server: Some(origin),
        email: Some(email.trim().to_lowercase()),
        refresh_token: None,
    };
    remote.store_tokens(&mut session, data)?;
    Ok(remote.status_of(&session))
}

#[tauri::command]
pub async fn remote_logout(remote: State<'_, Remote>) -> Result<(), String> {
    let mut session = remote.session.lock().await;
    if let (Some(refresh), Ok(url)) = (
        session.saved.refresh_token.clone(),
        Remote::server_url(&session, "/api/auth/logout"),
    ) {
        // Best effort: revoke the refresh family on the server; sign out locally either way.
        let _ = remote
            .client
            .post(url)
            .timeout(Duration::from_secs(10))
            .json(&serde_json::json!({ "refreshToken": refresh }))
            .send()
            .await;
    }
    session.saved.refresh_token = None;
    session.access = None;
    remote.persist(&session.saved)
}

#[tauri::command]
pub async fn remote_api(
    method: String,
    path: String,
    body: Option<Value>,
    remote: State<'_, Remote>,
) -> Result<ApiResponse, String> {
    if !allowed_api_path(&path) {
        return Err("That request is not allowed.".into());
    }
    let method = match method.as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "DELETE" => Method::DELETE,
        _ => return Err("That request is not allowed.".into()),
    };
    let response = remote
        .send(method, &path, body.as_ref(), Duration::from_secs(120))
        .await?;
    let status = response.status().as_u16();
    let bytes = response.bytes().await.map_err(network_error)?;
    if bytes.len() > MAX_JSON_BYTES {
        return Err("The server answer is too large.".into());
    }
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    Ok(ApiResponse { status, body })
}

/// Downloads files from the user's library on the server into the app's music folder. Existing files are kept
/// unless `force` is set (used after lyrics change on the server).
#[tauri::command]
pub async fn remote_sync(
    app: AppHandle,
    files: Vec<String>,
    force: bool,
    remote: State<'_, Remote>,
) -> Result<SyncResult, String> {
    let mut result = SyncResult::default();
    let mut queue: Vec<(String, PathBuf)> = Vec::new();
    for rel in files {
        match remote.local_path(&rel) {
            Ok(path) => {
                if force || !path.is_file() {
                    queue.push((rel, path));
                }
            }
            Err(_) => result.failed.push(rel),
        }
    }
    let total = queue.len();
    for (idx, (rel, local)) in queue.into_iter().enumerate() {
        match fetch_file(&app, &remote, &rel, &local, idx + 1, total).await {
            Ok(true) => result.downloaded.push(rel),
            Ok(false) => {}
            Err(err) if err == "SESSION_EXPIRED" || err == "OFFLINE" => {
                let _ = app.emit("remote://sync-progress", Option::<SyncProgressPayload>::None);
                return Err(err);
            }
            Err(_) => result.failed.push(rel),
        }
    }
    if total > 0 {
        let _ = app.emit("remote://sync-progress", Option::<SyncProgressPayload>::None);
    }
    Ok(result)
}

async fn fetch_file(
    app: &AppHandle,
    remote: &Remote,
    rel: &str,
    local: &Path,
    file_index: usize,
    file_total: usize,
) -> Result<bool, String> {
    let query: String = url_encode(rel);
    let response = remote
        .send(
            Method::GET,
            &format!("/api/music/file?path={query}"),
            None,
            Duration::from_secs(1800),
        )
        .await?;
    if response.status() == StatusCode::NOT_FOUND {
        return Ok(false);
    }
    if !response.status().is_success() {
        return Err(format!("download failed: {}", response.status()));
    }
    let total_bytes = response.content_length();
    if let Some(parent) = local.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }
    let part = local.with_extension(format!(
        "{}.part",
        local.extension().and_then(|e| e.to_str()).unwrap_or("")
    ));
    let mut file = tokio::fs::File::create(&part)
        .await
        .map_err(|e| e.to_string())?;
    let mut stream = response.bytes_stream();
    let title = display_title_for_rel(rel);
    let emit_progress = rel.to_ascii_lowercase().ends_with(".m4a");
    let mut downloaded: u64 = 0;
    let mut tracker = SpeedTracker::new();
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(network_error)?;
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        downloaded += chunk.len() as u64;
        if emit_progress {
            let now = Instant::now();
            let speed = tracker.record(chunk.len() as u64, now);
            if now.duration_since(last_emit) >= Duration::from_millis(200) {
                last_emit = now;
                let percent = total_bytes
                    .filter(|&t| t > 0)
                    .map(|t| ((downloaded as f64 / t as f64) * 100.0).clamp(0.0, 100.0));
                let eta_seconds = match (total_bytes, speed) {
                    (Some(t), Some(bps)) if t > downloaded && bps > 1.0 => {
                        Some((t - downloaded) as f64 / bps)
                    }
                    _ => None,
                };
                let _ = app.emit(
                    "remote://sync-progress",
                    Some(SyncProgressPayload {
                        file: rel.to_string(),
                        title: title.clone(),
                        file_index,
                        file_total,
                        percent,
                        downloaded_bytes: downloaded,
                        total_bytes,
                        speed_bps: speed,
                        eta_seconds,
                    }),
                );
            }
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);
    tokio::fs::rename(&part, local)
        .await
        .map_err(|e| e.to_string())?;
    if emit_progress {
        let _ = app.emit(
            "remote://sync-progress",
            Some(SyncProgressPayload {
                file: rel.to_string(),
                title,
                file_index,
                file_total,
                percent: Some(100.0),
                downloaded_bytes: downloaded,
                total_bytes: total_bytes.or(Some(downloaded)),
                speed_bps: tracker.ema_bps,
                eta_seconds: Some(0.0),
            }),
        );
    }
    Ok(true)
}

fn url_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 3);
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Reads a downloaded lyrics file (offline playback shows lyrics without the server).
#[tauri::command]
pub async fn remote_read_lyrics(
    path: String,
    remote: State<'_, Remote>,
) -> Result<Option<String>, String> {
    let mut local = remote.local_path(&path)?;
    local.set_extension("lrc");
    match tokio::fs::metadata(&local).await {
        Ok(meta) if meta.is_file() && meta.len() <= MAX_LYRICS_BYTES => {
            tokio::fs::read_to_string(&local)
                .await
                .map(Some)
                .map_err(|e| e.to_string())
        }
        _ => Ok(None),
    }
}

/// Lists which of the given library files are already on this device.
#[tauri::command]
pub async fn remote_local_files(
    files: Vec<String>,
    remote: State<'_, Remote>,
) -> Result<Vec<String>, String> {
    Ok(files
        .into_iter()
        .filter(|rel| remote.local_path(rel).is_ok_and(|p| p.is_file()))
        .collect())
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct LocalScanTrack {
    path: String,
    artist: String,
    album: String,
    disc: i64,
    track: i64,
    title: String,
    cover: Option<String>,
    has_lyrics: bool,
    size_bytes: u64,
}

/// Parses "01 - Title" or "2-03 - Title" (the layout written by the Musyric engine) into (disc, track, title).
fn parse_track_filename(stem: &str) -> (i64, i64, String) {
    if let Some((prefix, rest)) = stem.split_once(" - ") {
        let title = rest.trim();
        if !title.is_empty() {
            if let Some((d, t)) = prefix.split_once('-') {
                if let (Ok(disc), Ok(track)) = (d.trim().parse::<i64>(), t.trim().parse::<i64>()) {
                    if disc > 0 && track > 0 {
                        return (disc, track, title.to_string());
                    }
                }
            } else if let Ok(track) = prefix.trim().parse::<i64>() {
                if track > 0 {
                    return (1, track, title.to_string());
                }
            }
        }
    }
    (1, 0, stem.trim().to_string())
}

fn scan_local_dir(music_dir: &Path) -> Vec<LocalScanTrack> {
    let mut out = Vec::new();
    let Ok(artists) = std::fs::read_dir(music_dir) else {
        return out;
    };
    for artist_entry in artists.flatten() {
        let Ok(ft) = artist_entry.file_type() else { continue };
        if !ft.is_dir() {
            continue;
        }
        let artist = artist_entry.file_name().to_string_lossy().into_owned();
        let Ok(albums) = std::fs::read_dir(artist_entry.path()) else {
            continue;
        };
        for album_entry in albums.flatten() {
            let Ok(aft) = album_entry.file_type() else { continue };
            if !aft.is_dir() {
                continue;
            }
            let album = album_entry.file_name().to_string_lossy().into_owned();
            let album_dir = album_entry.path();
            let cover_rel = ["cover.jpg", "cover.jpeg", "cover.png"]
                .iter()
                .find(|name| album_dir.join(name).is_file())
                .map(|name| format!("{artist}/{album}/{name}"));

            let Ok(files) = std::fs::read_dir(&album_dir) else {
                continue;
            };
            for file_entry in files.flatten() {
                let Ok(fft) = file_entry.file_type() else { continue };
                if !fft.is_file() {
                    continue;
                }
                let path = file_entry.path();
                let is_m4a = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("m4a"));
                if !is_m4a {
                    continue;
                }
                let file_name = file_entry.file_name().to_string_lossy().into_owned();
                let stem = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&file_name);
                let (disc, track, title) = parse_track_filename(stem);
                let lrc_path = path.with_extension("lrc");
                let has_lyrics = lrc_path.is_file();
                let mut size_bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                if has_lyrics {
                    size_bytes = size_bytes.saturating_add(
                        std::fs::metadata(&lrc_path).map(|m| m.len()).unwrap_or(0),
                    );
                }
                out.push(LocalScanTrack {
                    path: format!("{artist}/{album}/{file_name}"),
                    artist: artist.clone(),
                    album: album.clone(),
                    disc,
                    track,
                    title,
                    cover: cover_rel.clone(),
                    has_lyrics,
                    size_bytes,
                });
            }
        }
    }
    out.sort_by(|a, b| {
        a.artist
            .to_lowercase()
            .cmp(&b.artist.to_lowercase())
            .then_with(|| a.album.to_lowercase().cmp(&b.album.to_lowercase()))
            .then_with(|| a.disc.cmp(&b.disc))
            .then_with(|| a.track.cmp(&b.track))
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });
    out
}

/// Scans the app's local music directory directly so offline playback works even if the metadata cache is empty.
#[tauri::command]
pub async fn remote_scan_local(remote: State<'_, Remote>) -> Result<Vec<LocalScanTrack>, String> {
    let dir = remote.music_dir.clone();
    tokio::task::spawn_blocking(move || scan_local_dir(&dir))
        .await
        .map_err(|e| e.to_string())
}

fn is_symlink_path(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

fn cleanup_empty_album_dirs_local(album_dir: &Path, music_dir: &Path) -> (u64, bool) {
    let Ok(base) = music_dir.canonicalize() else {
        return (0, false);
    };
    if !album_dir.is_dir() || is_symlink_path(album_dir) {
        return (0, false);
    }
    let Ok(resolved_album) = album_dir.canonicalize() else {
        return (0, false);
    };
    if resolved_album == base || !resolved_album.starts_with(&base) {
        return (0, false);
    }
    let Ok(entries) = std::fs::read_dir(album_dir) else {
        return (0, false);
    };
    let mut covers = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            return (0, false);
        };
        if ft.is_symlink() {
            return (0, false);
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if ft.is_file() && matches!(name.as_str(), "cover.jpg" | "cover.jpeg" | "cover.png") {
            covers.push(path);
            continue;
        }
        return (0, false);
    }
    let mut freed = 0u64;
    for cov in covers {
        let size = std::fs::metadata(&cov).map(|m| m.len()).unwrap_or(0);
        if std::fs::remove_file(cov).is_ok() {
            freed = freed.saturating_add(size);
        }
    }
    let removed = std::fs::remove_dir(album_dir).is_ok();
    if removed {
        if let Some(artist_dir) = album_dir.parent() {
            if !is_symlink_path(artist_dir) {
                if let Ok(resolved_artist) = artist_dir.canonicalize() {
                    if resolved_artist != base && resolved_artist.starts_with(&base) {
                        let _ = std::fs::remove_dir(artist_dir);
                    }
                }
            }
        }
    }
    (freed, removed)
}

fn delete_local_files_in(music_dir: &Path, paths: &[String]) -> Result<DeleteLocalResult, String> {
    let mut result = DeleteLocalResult::default();
    let mut album_dirs: Vec<PathBuf> = Vec::new();
    for rel in paths {
        let clean = clean_relative(rel)?;
        let is_m4a = clean
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("m4a"));
        if !is_m4a {
            return Err("Invalid file path.".into());
        }
        let mut has_symlink = false;
        let mut cur = music_dir.to_path_buf();
        for comp in clean.components() {
            cur.push(comp);
            if is_symlink_path(&cur) {
                has_symlink = true;
                break;
            }
        }
        if has_symlink {
            return Err("Invalid file path.".into());
        }
        let target = music_dir.join(&clean);
        if let Some(parent) = target.parent() {
            if !album_dirs.iter().any(|p| p == parent) {
                album_dirs.push(parent.to_path_buf());
            }
        }
        if target.is_file() {
            let size = std::fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
            std::fs::remove_file(&target)
                .map_err(|_| "Could not delete the file because it is currently in use.".to_string())?;
            result.deleted += 1;
            result.freed_bytes += size;
        }
        let lrc = target.with_extension("lrc");
        if lrc.is_file() && !is_symlink_path(&lrc) {
            let size = std::fs::metadata(&lrc).map(|m| m.len()).unwrap_or(0);
            if std::fs::remove_file(&lrc).is_ok() {
                result.freed_bytes += size;
            }
        }
    }

    for album_dir in album_dirs {
        let (cover_freed, removed) = cleanup_empty_album_dirs_local(&album_dir, music_dir);
        result.freed_bytes = result.freed_bytes.saturating_add(cover_freed);
        if removed {
            result.album_removed = true;
        }
    }

    Ok(result)
}

/// Deletes one or more downloaded tracks (.m4a + .lrc) from this device's local music folder
/// and removes cover art + empty album/artist directories when no audio files remain.
#[tauri::command]
pub async fn remote_delete_local(
    paths: Vec<String>,
    remote: State<'_, Remote>,
) -> Result<DeleteLocalResult, String> {
    let dir = remote.music_dir.clone();
    tokio::task::spawn_blocking(move || delete_local_files_in(&dir, &paths))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone, Debug)]
pub struct UpdateProgressPayload {
    percent: Option<f64>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    speed_bps: Option<f64>,
    eta_seconds: Option<f64>,
}

const GITHUB_ANDROID_MANIFEST_URL: &str =
    "https://github.com/RidhuanDEV/Mu-syr-ic/releases/latest/download/android-manifest.json";

fn is_allowed_update_download_url(raw: &str, saved_server: Option<&str>) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    if url.scheme() != "https" {
        // Only allow http when pointing at the user's configured local/LAN server origin.
        if let Some(srv) = saved_server {
            return raw.starts_with(srv);
        }
        return false;
    }
    let Some(host) = url.host_str().map(|h| h.to_ascii_lowercase()) else {
        return false;
    };
    if host == "github.com"
        || host == "objects.githubusercontent.com"
        || host == "release-assets.githubusercontent.com"
        || host.ends_with(".githubusercontent.com")
    {
        return true;
    }
    if let Some(srv) = saved_server {
        if let Ok(srv_url) = Url::parse(srv) {
            if srv_url.origin() == url.origin() {
                return true;
            }
        }
    }
    false
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Checks for an app update through the Musyric server's public `/api/updates/check` endpoint,
/// falling back to the GitHub Android manifest when the server is unconfigured or unreachable.
#[tauri::command]
pub async fn remote_check_update(
    server_override: Option<String>,
    platform: String,
    arch: String,
    current_version: String,
    version_code: Option<i64>,
    remote: State<'_, Remote>,
) -> Result<Value, String> {
    let server = {
        let session = remote.session.lock().await;
        session.saved.server.clone()
    }
    .or_else(|| server_override.and_then(|raw| parse_server(&raw).ok()));

    if let Some(origin) = server {
        let mut qs = format!(
            "/api/updates/check?platform={}&arch={}&version={}",
            url_encode(&platform),
            url_encode(&arch),
            url_encode(&current_version)
        );
        if let Some(code) = version_code.filter(|&c| c > 0) {
            qs.push_str(&format!("&version_code={code}"));
        }
        if let Ok(url) = Url::parse(&origin).and_then(|b| b.join(&qs)) {
            if let Ok(resp) = remote
                .client
                .get(url)
                .timeout(Duration::from_secs(12))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(bytes) = resp.bytes().await {
                        if let Ok(env) = serde_json::from_slice::<Envelope<Value>>(&bytes) {
                            return Ok(env.data);
                        }
                    }
                }
            }
        }
    }

    // Fallback for Android when the user's server is offline or does not expose /api/updates/check yet.
    if platform.eq_ignore_ascii_case("android") {
        let resp = remote
            .client
            .get(GITHUB_ANDROID_MANIFEST_URL)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(network_error)?;
        if !resp.status().is_success() {
            return Err("Could not check for updates. Check your internet connection and try again.".into());
        }
        let manifest: Value = resp
            .json()
            .await
            .map_err(|_| "Unexpected update manifest from GitHub.".to_string())?;
        let latest_ver = manifest
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or(&current_version)
            .to_string();
        let latest_code = manifest.get("version_code").and_then(|v| v.as_i64()).unwrap_or(0);
        let has_update = match version_code {
            Some(cur) if cur > 0 && latest_code > 0 => latest_code > cur,
            _ => latest_ver != current_version,
        };
        return Ok(serde_json::json!({
            "current_version": current_version,
            "latest_version": latest_ver,
            "latest_version_code": latest_code,
            "has_update": has_update,
            "release_url": format!("https://github.com/RidhuanDEV/Mu-syr-ic/releases/tag/android-{latest_ver}"),
            "download_url": manifest.get("apk_url").cloned().unwrap_or(Value::Null),
            "sha256": manifest.get("sha256").cloned().unwrap_or(Value::Null),
            "size_bytes": manifest.get("size_bytes").cloned().unwrap_or(Value::Null),
            "release_notes": manifest.get("notes").cloned().unwrap_or(Value::Null),
            "published_at": manifest.get("published_at").cloned().unwrap_or(Value::Null),
            "mandatory": manifest.get("mandatory").and_then(|v| v.as_bool()).unwrap_or(false),
        }));
    }

    Err("Could not check for updates. Check your internet connection and try again.".into())
}

/// Streams a signed APK update into `app_cache_dir/updates/`, verifies SHA-256 when provided,
/// emits throttled `update://progress` events, and returns the local APK path for Android PackageInstaller.
#[tauri::command]
pub async fn remote_download_apk(
    app: AppHandle,
    url: String,
    expected_sha256: Option<String>,
    remote: State<'_, Remote>,
) -> Result<String, String> {
    let saved_server = {
        let session = remote.session.lock().await;
        session.saved.server.clone()
    };
    if !is_allowed_update_download_url(&url, saved_server.as_deref()) {
        return Err("Unsupported update download URL.".into());
    }
    let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    let updates_dir = cache_dir.join("updates");
    tokio::fs::create_dir_all(&updates_dir)
        .await
        .map_err(|e| e.to_string())?;

    let final_path = updates_dir.join("Musyric-update.apk");
    let part_path = updates_dir.join("Musyric-update.apk.part");

    let response = remote
        .client
        .get(&url)
        .timeout(Duration::from_secs(600))
        .send()
        .await
        .map_err(network_error)?;
    if !response.status().is_success() {
        return Err(format!("Update download failed ({}).", response.status()));
    }
    let total_bytes = response.content_length();
    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut stream = response.bytes_stream();
    let mut downloaded: u64 = 0;
    let mut tracker = SpeedTracker::new();
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(c) => c,
            Err(err) => {
                drop(file);
                let _ = tokio::fs::remove_file(&part_path).await;
                let _ = app.emit("update://progress", Option::<UpdateProgressPayload>::None);
                return Err(network_error(err));
            }
        };
        if let Err(err) = file.write_all(&chunk).await {
            drop(file);
            let _ = tokio::fs::remove_file(&part_path).await;
            let _ = app.emit("update://progress", Option::<UpdateProgressPayload>::None);
            return Err(err.to_string());
        }
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;
        let now = Instant::now();
        let speed = tracker.record(chunk.len() as u64, now);
        if now.duration_since(last_emit) >= Duration::from_millis(200) {
            last_emit = now;
            let percent = total_bytes
                .filter(|&t| t > 0)
                .map(|t| ((downloaded as f64 / t as f64) * 100.0).clamp(0.0, 100.0));
            let eta_seconds = match (total_bytes, speed) {
                (Some(t), Some(bps)) if t > downloaded && bps > 1.0 => {
                    Some((t - downloaded) as f64 / bps)
                }
                _ => None,
            };
            let _ = app.emit(
                "update://progress",
                Some(UpdateProgressPayload {
                    percent,
                    downloaded_bytes: downloaded,
                    total_bytes,
                    speed_bps: speed,
                    eta_seconds,
                }),
            );
        }
    }

    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);

    if let Some(expected) = expected_sha256.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()) {
        let actual = hex_lower(&hasher.finalize());
        if actual != expected {
            let _ = tokio::fs::remove_file(&part_path).await;
            let _ = app.emit("update://progress", Option::<UpdateProgressPayload>::None);
            return Err("Downloaded update failed integrity verification (SHA-256 mismatch).".into());
        }
    }

    tokio::fs::rename(&part_path, &final_path)
        .await
        .map_err(|e| e.to_string())?;
    let _ = app.emit(
        "update://progress",
        Some(UpdateProgressPayload {
            percent: Some(100.0),
            downloaded_bytes: downloaded,
            total_bytes: total_bytes.or(Some(downloaded)),
            speed_bps: tracker.ema_bps,
            eta_seconds: Some(0.0),
        }),
    );
    Ok(final_path.to_string_lossy().into_owned())
}

/// Removes leftover cached APK update files after a successful app launch.
#[tauri::command]
pub async fn remote_cleanup_updates(app: AppHandle) -> Result<(), String> {
    let Ok(cache_dir) = app.path().app_cache_dir() else {
        return Ok(());
    };
    let updates_dir = cache_dir.join("updates");
    for name in ["Musyric-update.apk", "Musyric-update.apk.part"] {
        let _ = tokio::fs::remove_file(updates_dir.join(name)).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_addresses() {
        assert_eq!(
            parse_server("https://music.example.com").unwrap(),
            "https://music.example.com"
        );
        assert_eq!(
            parse_server("https://music.example.com/").unwrap(),
            "https://music.example.com"
        );
        assert!(parse_server("http://192.168.1.10:8080").is_ok());
        assert!(parse_server("http://127.0.0.1:8080").is_ok());
        for bad in [
            "http://music.example.com",
            "https://user:pw@music.example.com",
            "https://music.example.com/api",
            "ftp://music.example.com",
            "https://music.example.com?x=1",
            "music.example.com",
            "http://8.8.8.8",
        ] {
            assert!(parse_server(bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn relative_paths() {
        assert!(clean_relative("Coldplay/Parachutes/01 - Shiver.m4a").is_ok());
        assert!(clean_relative("A/B/cover.jpg").is_ok());
        for bad in [
            "../x.m4a",
            "a/../../x.m4a",
            "/etc/x.m4a",
            "a\\b.m4a",
            "C:/x.m4a",
            "a//b.m4a",
            "a/./b.m4a",
            "session.json",
            "a/b.exe",
            "",
        ] {
            assert!(clean_relative(bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn api_paths() {
        assert!(allowed_api_path("/api/music/library"));
        assert!(allowed_api_path("/api/auth/me"));
        for bad in [
            "/api/users",
            "/api/roles",
            "/api/music/../users",
            "/api/auth/refresh",
            "https://evil/api/music/x",
        ] {
            assert!(!allowed_api_path(bad), "{bad} must be refused");
        }
    }

    #[test]
    fn encodes_query() {
        assert_eq!(
            url_encode("A B/01 - Don't.m4a"),
            "A%20B/01%20-%20Don%27t.m4a"
        );
        assert_eq!(url_encode("x&path=y#z"), "x%26path%3Dy%23z");
    }

    #[test]
    fn parses_track_filenames() {
        assert_eq!(
            parse_track_filename("01 - 15 Step"),
            (1, 1, "15 Step".into())
        );
        assert_eq!(
            parse_track_filename("2-04 - Weird Fishes"),
            (2, 4, "Weird Fishes".into())
        );
        assert_eq!(
            parse_track_filename("Untitled Song"),
            (1, 0, "Untitled Song".into())
        );
    }

    #[test]
    fn scans_local_music_dir() {
        let base = std::env::temp_dir().join(format!("musyric-scan-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let album_dir = base.join("Radiohead").join("In Rainbows");
        std::fs::create_dir_all(&album_dir).unwrap();
        std::fs::write(album_dir.join("cover.jpg"), b"jpg").unwrap();
        std::fs::write(album_dir.join("01 - 15 Step.m4a"), b"m4a").unwrap();
        std::fs::write(album_dir.join("01 - 15 Step.lrc"), b"[00:00.00]hi").unwrap();
        std::fs::write(album_dir.join("02 - Nude.m4a.part"), b"partial").unwrap();

        let found = scan_local_dir(&base);
        let _ = std::fs::remove_dir_all(&base);

        assert_eq!(found.len(), 1);
        assert_eq!(found[0].artist, "Radiohead");
        assert_eq!(found[0].album, "In Rainbows");
        assert_eq!(found[0].disc, 1);
        assert_eq!(found[0].track, 1);
        assert_eq!(found[0].title, "15 Step");
        assert_eq!(found[0].cover.as_deref(), Some("Radiohead/In Rainbows/cover.jpg"));
        assert!(found[0].has_lyrics);
        assert_eq!(found[0].size_bytes, 15);
    }

    #[test]
    fn deletes_local_tracks_safely() {
        let base = std::env::temp_dir().join(format!("musyric-del-safe-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let album_dir = base.join("Artist").join("Album");
        let keep_dir = base.join("Artist").join("Keep");
        std::fs::create_dir_all(&album_dir).unwrap();
        std::fs::create_dir_all(&keep_dir).unwrap();
        std::fs::write(album_dir.join("cover.jpg"), b"jpg").unwrap();
        std::fs::write(album_dir.join("01 - One.m4a"), b"m4a").unwrap();
        std::fs::write(album_dir.join("01 - One.lrc"), b"lrc").unwrap();
        std::fs::write(keep_dir.join("01 - Two.m4a"), b"m4a").unwrap();
        std::fs::write(keep_dir.join("notes.txt"), b"keep me").unwrap();

        assert!(delete_local_files_in(&base, &["../escape.m4a".into()]).is_err());
        let res = delete_local_files_in(
            &base,
            &[
                "Artist/Album/01 - One.m4a".into(),
                "Artist/Keep/01 - Two.m4a".into(),
            ],
        )
        .unwrap();
        assert_eq!(res.deleted, 2);
        assert!(res.album_removed);
        assert!(!album_dir.exists());
        assert!(keep_dir.join("notes.txt").is_file());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn deletes_local_tracks_and_cleans_empty_album() {
        let base = std::env::temp_dir().join(format!("musyric-del-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let album_dir = base.join("Radiohead").join("In Rainbows");
        std::fs::create_dir_all(&album_dir).unwrap();
        std::fs::write(album_dir.join("cover.jpg"), b"jpg").unwrap();
        std::fs::write(album_dir.join("01 - 15 Step.m4a"), b"m4a-1").unwrap();
        std::fs::write(album_dir.join("01 - 15 Step.lrc"), b"lrc-1").unwrap();
        std::fs::write(album_dir.join("02 - Nude.m4a"), b"m4a-2").unwrap();

        // Precision probe: reject traversal & non-m4a
        assert!(delete_local_files_in(&base, &["../outside.m4a".into()]).is_err());
        assert!(delete_local_files_in(&base, &["Radiohead/In Rainbows/cover.jpg".into()]).is_err());

        // Delete 1 of 2 tracks: album & cover remain
        let r1 = delete_local_files_in(&base, &["Radiohead/In Rainbows/01 - 15 Step.m4a".into()]).unwrap();
        assert_eq!(r1.deleted, 1);
        assert!(!r1.album_removed);
        assert!(album_dir.join("cover.jpg").is_file());
        assert!(!album_dir.join("01 - 15 Step.lrc").exists());

        // Delete last track: cover and empty dirs cleaned up
        let r2 = delete_local_files_in(&base, &["Radiohead/In Rainbows/02 - Nude.m4a".into()]).unwrap();
        assert_eq!(r2.deleted, 1);
        assert!(r2.album_removed);
        assert!(!album_dir.exists());
        assert!(base.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn update_download_url_allowlist() {
        assert!(is_allowed_update_download_url(
            "https://github.com/RidhuanDEV/Mu-syr-ic/releases/download/android-0.2.24/Musyric-android.apk",
            None
        ));
        assert!(is_allowed_update_download_url(
            "https://objects.githubusercontent.com/some/asset",
            None
        ));
        assert!(is_allowed_update_download_url(
            "https://music.example.com/apk/latest.apk",
            Some("https://music.example.com")
        ));
        for bad in [
            "http://github.com/RidhuanDEV/Mu-syr-ic/releases/download/a/b.apk",
            "https://evil.example.com/Musyric-android.apk",
            "file:///tmp/evil.apk",
        ] {
            assert!(!is_allowed_update_download_url(bad, Some("https://music.example.com")), "{bad} must be refused");
        }
    }
}
