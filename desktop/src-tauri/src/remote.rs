//! Server mode (phones, and desktops built with `--features server-mode`): the app is a client of a Musyric
//! server. Rust owns the session: the webview never sees the access or refresh token, can call only the
//! music endpoints, and can only ask for files that are saved inside the app's own music folder.

use std::net::IpAddr;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State};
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
    files: Vec<String>,
    force: bool,
    remote: State<'_, Remote>,
) -> Result<SyncResult, String> {
    let mut result = SyncResult::default();
    for rel in files {
        let local = match remote.local_path(&rel) {
            Ok(path) => path,
            Err(_) => {
                result.failed.push(rel);
                continue;
            }
        };
        if !force && local.is_file() {
            continue;
        }
        match fetch_file(&remote, &rel, &local).await {
            Ok(true) => result.downloaded.push(rel),
            Ok(false) => {}
            Err(err) if err == "SESSION_EXPIRED" || err == "OFFLINE" => return Err(err),
            Err(_) => result.failed.push(rel),
        }
    }
    Ok(result)
}

async fn fetch_file(remote: &Remote, rel: &str, local: &Path) -> Result<bool, String> {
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
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(network_error)?;
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
    }
    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);
    tokio::fs::rename(&part, local)
        .await
        .map_err(|e| e.to_string())?;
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

fn cleanup_empty_album_dirs_local(album_dir: &Path, music_dir: &Path) {
    let Ok(base) = music_dir.canonicalize() else { return };
    if !album_dir.is_dir() || is_symlink_path(album_dir) {
        return;
    }
    let Ok(resolved_album) = album_dir.canonicalize() else { return };
    if resolved_album == base || !resolved_album.starts_with(&base) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(album_dir) else { return };
    let mut covers = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else { return };
        if ft.is_symlink() {
            return;
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if ft.is_file() && matches!(name.as_str(), "cover.jpg" | "cover.jpeg" | "cover.png") {
            covers.push(path);
            continue;
        }
        return;
    }
    for cov in covers {
        let _ = std::fs::remove_file(cov);
    }
    if std::fs::remove_dir(album_dir).is_ok() {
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
}

fn delete_local_tracks(music_dir: &Path, paths: Vec<String>) -> Vec<String> {
    let mut removed = Vec::new();
    let mut album_dirs = Vec::new();
    for rel in paths {
        let Ok(clean) = clean_relative(&rel) else { continue };
        if clean.extension().and_then(|e| e.to_str()).is_none_or(|e| !e.eq_ignore_ascii_case("m4a")) {
            continue;
        }
        let full = music_dir.join(&clean);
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
            continue;
        }
        let ok = if full.is_file() {
            std::fs::remove_file(&full).is_ok()
        } else {
            !full.exists()
        };
        if ok {
            let lrc = full.with_extension("lrc");
            if lrc.is_file() && !is_symlink_path(&lrc) {
                let _ = std::fs::remove_file(&lrc);
            }
            if let Some(parent) = full.parent() {
                if !album_dirs.iter().any(|p| p == parent) {
                    album_dirs.push(parent.to_path_buf());
                }
            }
            removed.push(rel);
        }
    }
    for dir in album_dirs {
        cleanup_empty_album_dirs_local(&dir, music_dir);
    }
    removed
}

/// Removes deleted songs (and empty cover/album folders) from this device's local cache folder.
#[tauri::command]
pub async fn remote_delete_local(
    paths: Vec<String>,
    remote: State<'_, Remote>,
) -> Result<Vec<String>, String> {
    let dir = remote.music_dir.clone();
    tokio::task::spawn_blocking(move || delete_local_tracks(&dir, paths))
        .await
        .map_err(|e| e.to_string())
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
        let base = std::env::temp_dir().join(format!("musyric-del-test-{}", std::process::id()));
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

        let removed = delete_local_tracks(
            &base,
            vec![
                "../escape.m4a".into(),
                "Artist/Album/01 - One.m4a".into(),
                "Artist/Keep/01 - Two.m4a".into(),
            ],
        );
        assert_eq!(removed, vec!["Artist/Album/01 - One.m4a", "Artist/Keep/01 - Two.m4a"]);
        assert!(!album_dir.exists());
        assert!(keep_dir.join("notes.txt").is_file());
        let _ = std::fs::remove_dir_all(&base);
    }
}
