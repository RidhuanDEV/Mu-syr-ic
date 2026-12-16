//! iTunes Search API calls made by the phone itself (server mode).
//!
//! Apple allows about 20 Search API calls per minute per IP. A Musyric server has one IP for all its users, so
//! the app asks iTunes from the device's own connection and sends the answers to the server, which runs the
//! engine's search logic on them (musyric/itunes_client.py: provided_responses). This module only fetches
//! `https://itunes.apple.com/search?...` and `/lookup?...`, keeps answers in a small on-device cache, and stays
//! under 20 calls a minute.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_http::reqwest::{self, Url};
use tokio::sync::Mutex;

const ITUNES_ORIGIN: &str = "https://itunes.apple.com/";
const MAX_KEY_LEN: usize = 500;
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const CALLS_PER_WINDOW: usize = 20;
const WINDOW: Duration = Duration::from_secs(60);
const MAX_WAIT: Duration = Duration::from_secs(20);
const SEARCH_TTL_SECS: u64 = 24 * 60 * 60;
const LOOKUP_TTL_SECS: u64 = 7 * 24 * 60 * 60;

pub struct Itunes {
    client: reqwest::Client,
    cache_dir: PathBuf,
    calls: Mutex<VecDeque<Instant>>,
}

/// What the engine expects for one request: the HTTP status (0 = no connection) and the JSON body.
#[derive(Serialize, Deserialize, Clone)]
pub struct Answer {
    status: u16,
    body: Value,
}

#[derive(Serialize, Deserialize)]
struct Cached {
    key: String,
    fetched_at: u64,
    answer: Answer,
}

impl Itunes {
    pub fn new(app: &AppHandle) -> Result<Self, String> {
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| e.to_string())?
            .join("itunes");
        std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(15))
            .user_agent(concat!("Musyric/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            client,
            cache_dir,
            calls: Mutex::new(VecDeque::new()),
        })
    }

    fn cache_path(&self, key: &str) -> PathBuf {
        self.cache_dir.join(format!("{:016x}.json", fnv1a(key)))
    }

    fn cached(&self, key: &str) -> Option<Answer> {
        let bytes = std::fs::read(self.cache_path(key)).ok()?;
        let entry: Cached = serde_json::from_slice(&bytes).ok()?;
        let fresh = now_secs().saturating_sub(entry.fetched_at) < ttl_secs(key);
        (entry.key == key && fresh).then_some(entry.answer)
    }

    fn remember(&self, key: &str, answer: &Answer) {
        let entry = Cached {
            key: key.to_owned(),
            fetched_at: now_secs(),
            answer: answer.clone(),
        };
        let path = self.cache_path(key);
        let part = path.with_extension("json.part");
        if let Ok(bytes) = serde_json::to_vec(&entry) {
            if std::fs::write(&part, bytes).is_ok() {
                let _ = std::fs::rename(&part, &path);
            }
        }
    }

    /// Waits for a free slot in the last-minute window; refuses when that would take longer than MAX_WAIT.
    async fn take_slot(&self) -> Result<(), String> {
        loop {
            let wait = {
                let mut calls = self.calls.lock().await;
                let now = Instant::now();
                while calls
                    .front()
                    .is_some_and(|t| now.duration_since(*t) >= WINDOW)
                {
                    calls.pop_front();
                }
                if calls.len() < CALLS_PER_WINDOW {
                    calls.push_back(now);
                    return Ok(());
                }
                calls
                    .front()
                    .map(|oldest| WINDOW.saturating_sub(now.duration_since(*oldest)))
                    .unwrap_or_default()
            };
            if wait > MAX_WAIT {
                return Err(format!("ITUNES_BUSY:{}", wait.as_secs().max(1)));
            }
            tokio::time::sleep(wait + Duration::from_millis(50)).await;
        }
    }
}

/// Only iTunes search and lookup requests, as the engine keys them ("search?term=...", "lookup?id=...").
fn itunes_url(key: &str) -> Result<Url, String> {
    let well_formed = key.len() <= MAX_KEY_LEN
        && (key.starts_with("search?") || key.starts_with("lookup?"))
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"?=&%+-._~".contains(&b));
    if !well_formed {
        return Err("Not an iTunes search request.".into());
    }
    let url = Url::parse(ITUNES_ORIGIN)
        .and_then(|base| base.join(key))
        .map_err(|_| "Not an iTunes search request.".to_string())?;
    let path_ok = matches!(url.path(), "/search" | "/lookup");
    if url.host_str() != Some("itunes.apple.com") || url.scheme() != "https" || !path_ok {
        return Err("Not an iTunes search request.".into());
    }
    Ok(url)
}

fn ttl_secs(key: &str) -> u64 {
    if key.starts_with("lookup?") {
        LOOKUP_TTL_SECS
    } else {
        SEARCH_TTL_SECS
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// FNV-1a: a stable file name for a cache key (the key itself is stored and compared on read).
fn fnv1a(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// Fetches one iTunes request for the engine, from the cache when fresh. Errors that the engine knows how to
/// explain (no connection, rate limit, server error) come back as an Answer, so they reach the user in the
/// engine's words; only an invalid key or a full local rate window is an Err.
#[tauri::command]
pub async fn itunes_fetch(key: String, itunes: State<'_, Itunes>) -> Result<Answer, String> {
    let url = itunes_url(&key)?;
    if let Some(answer) = itunes.cached(&key) {
        return Ok(answer);
    }
    itunes.take_slot().await?;
    let response = match itunes.client.get(url).send().await {
        Ok(response) => response,
        Err(_) => {
            return Ok(Answer {
                status: 0,
                body: Value::Null,
            });
        }
    };
    let status = response.status().as_u16();
    if status != 200 {
        return Ok(Answer {
            status,
            body: Value::Null,
        });
    }
    let bytes = match response.bytes().await {
        Ok(bytes) if bytes.len() <= MAX_BODY_BYTES => bytes,
        _ => {
            return Ok(Answer {
                status: 502,
                body: Value::Null,
            });
        }
    };
    let answer = match serde_json::from_slice::<Value>(&bytes) {
        Ok(body) => Answer { status, body },
        Err(_) => Answer {
            status: 502,
            body: Value::Null,
        },
    };
    if answer.status == 200 {
        itunes.remember(&key, &answer);
    }
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_itunes_search_and_lookup() {
        let ok = itunes_url("search?country=ID&entity=musicArtist&limit=10&term=Coldplay").unwrap();
        assert_eq!(
            ok.as_str(),
            "https://itunes.apple.com/search?country=ID&entity=musicArtist&limit=10&term=Coldplay"
        );
        assert!(itunes_url("lookup?entity=song&id=1440").is_ok());
        assert!(itunes_url("search?term=sigur+r%C3%B3s").is_ok());
        for bad in [
            "https://evil.test/search?x=1",
            "//evil.test/search?x=1",
            "search/../../x?y",
            "lookup",
            "album?id=1",
            "search?term=a#frag",
            "search?term=a b",
            "search@evil.test/?x",
            "../search?x=1",
        ] {
            assert!(itunes_url(bad).is_err(), "accepted {bad}");
        }
        assert!(itunes_url(&format!("search?term={}", "a".repeat(600))).is_err());
    }

    #[test]
    fn lookups_live_longer_than_searches() {
        assert!(ttl_secs("lookup?id=1") > ttl_secs("search?term=x"));
    }

    #[test]
    fn cache_names_are_stable_and_distinct() {
        assert_eq!(fnv1a("search?term=a"), fnv1a("search?term=a"));
        assert_ne!(fnv1a("search?term=a"), fnv1a("search?term=b"));
    }
}
