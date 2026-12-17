# Mobile plan: Musyric server + Android/iPhone app

Status: **implemented** (server, server-mode app, CI/CD). Install steps: `desktop/INSTALL-MOBILE.md`; server
setup: `deploy/README.md`. Differences from the first draft below: the library is not copied into PostgreSQL
(each user's engine keeps its own history next to their files, and Go only serves files and runs jobs); the job
runner runs inside the API process; accounts are created by the admin, so there is no `invites` table.

## 1. Decision

| Question | Decision |
| --- | --- |
| Who uses it | The owner and a few invited friends, on Android **and** iPhone. Not a public service. |
| Where songs play | On the phone, from files stored on the phone (offline, background playback). |
| Where songs are downloaded | On a server (the owner's VPS), not on the phone. Phones cannot run the Python engine practically, and iPhone not at all. |
| Library | **Per user.** Each account sees and downloads only its own songs. |
| Server language | **Go** for the web layer, scaffolded with `create-ridhuan-backend@2.0.0` (Go template). The existing **Python engine** stays as the download worker. |
| Database | **PostgreSQL** (template default), chosen for low RAM: on the deploy VPS an existing PostgreSQL 18 container uses about 117 MiB, an existing MySQL 8.4 container about 447 MiB (measured 2026-12-16). |

Rejected: a phone-only remote for the desktop app (the user wants a real mobile app); Python inside the APK
(Android only, heavy, hard to update); a VPS without testing (see §8: tested, no bot block).

## 2. Architecture

```mermaid
flowchart LR
  subgraph Phone["Phone app (Tauri v2: Android + iOS)"]
    UI["React UI<br/>(same as desktop)"]
    Store[("Songs + lyrics<br/>on the phone")]
    Player["Native player<br/>background + lock screen"]
    UI --> Store --> Player
  end
  subgraph VPS["VPS (own containers, own volume)"]
    API["Go API<br/>auth, library, jobs, files"]
    W["Go worker"]
    Py["Python engine<br/>(musyric worker mode)<br/>yt-dlp + FFmpeg + mutagen"]
    DB[("PostgreSQL")]
    Files[("Per-user files<br/>/data/users/&lt;id&gt;/")]
    API --> DB
    W -- "claims job (lease)" --> DB
    W -- "JSON lines over stdin/stdout" --> Py --> Files
    API -- "owner-checked download" --> Files
  end
  UI -- "HTTPS + JWT" --> API
```

Why Go + Python and not Go only: yt-dlp, the album matching (thefuzz), tagging (mutagen) and lyric fetching exist
only in Python. Rewriting them in Go would be a fork of yt-dlp. Go owns everything long-running and multi-user
(HTTP, accounts, queue, files); Python runs only while a job is being processed.

## 3. Server (Go)

Scaffold with `npx create-ridhuan-backend@2.0.0`, choose **Go + PostgreSQL**, in a new `server/` folder.

Template features to keep: `auth` (JWT + rotating refresh tokens), rate limiting, the job worker pattern
(`FOR UPDATE SKIP LOCKED` + lease renewal), local storage (`UPLOAD_STORAGE=local`), audit log, Goose migrations,
sqlc, Huma (OpenAPI generated from the handlers).
Turn off unless needed: SMTP notifications, MinIO/S3, OpenTelemetry collector (enable later if useful).
Add modules with the template's own steps (`docs/module-guide.md`: migration → sqlc query → use case → wiring →
handler → audit/rate-limit policy → verification).

### New modules

| Module | Responsibility |
| --- | --- |
| `catalog` | Artist/album search and track lists (iTunes), proxied through the worker so the phone never calls third parties directly. Cached. |
| `downloads` | Create, list and cancel download jobs; progress per track. |
| `library` | The user's albums and tracks; file download (supports HTTP `Range` so phones can resume). |
| `lyrics` | Read, save and re-fetch `.lrc` lyrics and the sync offset for a track the user owns. |
| `invites` | Invite-only registration (admin creates an invite code; no open sign-up). |

### Data model (first draft)

- `download_jobs`: `id`, `user_id`, `album_json`, `track_keys`, `status` (`PENDING/PROCESSING/DONE/FAILED/CANCELLED`),
  `attempts`, `lease_id`, `lease_until`, `available_at`, `error_code`, timestamps. Same claim/lease/retry queries as
  the template's `email_jobs`.
- `job_tracks`: progress per track (`stage`, `detail`, `file_id`).
- `tracks`: `id`, `user_id`, album/artist/title/track number, `duration_ms`, `storage_key`, `size_bytes`,
  `sha256`, `lyrics_offset_ms`, `created_at`. Unique on (`user_id`, album id, track number).
- `invites`: `code_hash`, `created_by`, `used_by`, `expires_at`.

### API (first draft, under `/api/v1`)

```
POST   /auth/register            (invite code required)        POST /auth/login, /auth/refresh, /auth/logout
GET    /catalog/artists?q=        GET /catalog/albums/{id}/tracks
POST   /downloads                 GET /downloads                 GET /downloads/{id}      DELETE /downloads/{id}
GET    /library/albums            GET /library/tracks            GET /library/tracks/{id}/file   (Range)
GET    /library/tracks/{id}/lyrics    PUT /library/tracks/{id}/lyrics    PUT /library/tracks/{id}/lyrics-offset
DELETE /library/tracks/{id}
```

Progress: the phone polls `GET /downloads/{id}` every few seconds at first. Server-sent events can come later.

## 4. Python engine: worker mode

The engine today is single-user: one music folder from `~/.musyric/settings`, one history database. Needed changes
(small, in `musyric/`):

1. A `worker` entry point that reads one job per request over the existing JSON-lines protocol
   (`musyric/sidecar.py`) and takes the **output folder as a parameter** instead of the global setting.
2. No shared history database in worker mode: Go records results in PostgreSQL.
3. Keep the existing validation (`validate_youtube_url`, string length limits). Go validates again before
   enqueuing: never trust either side alone.
4. The desktop app keeps working unchanged (sidecar mode stays the default).

Go starts the worker with a timeout and kills it if it stops producing output (no hung jobs), and one worker process
per job at a time per user (`WORKER_CONCURRENCY` low, e.g. 2) so YouTube sees a gentle request rate.

## 5. Security rules (must hold before friends get access)

- **Ownership on every query.** Every library/lyrics/file/job query filters by `user_id` from the token, never from
  the request. A test must prove user A gets `404` for user B's track and job ids.
- Invite-only sign-up; rate limits on login and on job creation; per-user disk quota (e.g. 10 GB) checked before
  enqueuing.
- Files are stored under `/data/users/<user_id>/` with server-generated names; the API never accepts a path from
  the client.
- Secrets (`JWT_SECRET`, database password, any YouTube cookies) only in the server's environment, never in the
  repo or the app.
- Logs never contain tokens, passwords or full file paths of other users.

## 6. Deployment on the VPS

The VPS also hosts the quarantine area and other services, so Musyric must be isolated:

- The VPS runs Docker Swarm, so Musyric is deployed as **its own stack** (`api`, `worker`, `postgres`) with its
  own overlay network, its own named volumes (`/data` and the database), and memory limits per service. Nothing
  under the quarantine staging folder, no shared database with other apps.
- RAM budget (about 3.4 GB free on the VPS): `postgres:18-alpine` tuned for a small database
  (`shared_buffers=64MB`, `max_connections=20`, limit 192 MiB), Go API about 30–50 MiB, worker idle about 30 MiB
  plus one Python + FFmpeg process per running job (a few hundred MiB peak; limit the worker to 768 MiB and
  `WORKER_CONCURRENCY=2`). No Redis at first: the template's in-memory rate limiter is enough for one API
  instance. Measure after deploy and adjust.
- Worker image: Go binary + Python 3 + `yt-dlp[default]` (includes the EJS challenge solver) + Node 22 as the JS
  runtime (`--js-runtimes node`) + FFmpeg.
- HTTPS: reverse proxy already on the VPS, or Cloudflare Tunnel (no open ports). Tailscale is simpler but every
  friend must install it.
- Updating yt-dlp: rebuild the worker image (weekly, or when downloads start failing). This is the main advantage
  of a server: fixing YouTube breakage needs no app update.
- Backups: PostgreSQL dump daily; music files are re-downloadable, so backing them up is optional.

## 7. Mobile app

- Same React UI (`desktop/src`), built with Tauri v2 for Android and iOS. The engine calls go through one transport
  interface with two implementations: **sidecar** (desktop) and **HTTP** (mobile).
- Songs are downloaded from the server to app storage and played offline. Lyrics are cached with them.
- **Background playback needs native code:** the WebView `<audio>` stops when the screen locks. Android: a Media3
  `MediaSessionService` (foreground service, notification + lock-screen controls). iOS: `AVAudioSession` playback
  category + Now Playing info. Both as one small Tauri plugin; the React queue and lyric sync stay as they are and
  read the position from the plugin.
- Tokens stored in Android Keystore / iOS Keychain, never in plain storage.
- **iPhone distribution:** TestFlight needs an Apple Developer account (about USD 99/year) and a Mac or a cloud
  Mac build. Free alternative: a web app (PWA) added to the home screen, but locked-screen background playback in
  an iOS PWA is not verified and must be tested on a real iPhone first.
- Android: APK shared directly (Play Store not needed for friends).

## 8. YouTube risk (measured)

Probe on 2026-12-16 from a host with the same public IP as the deploy VPS (one public video, information only,
isolated run, cleaned up):

- No bot check ("Sign in to confirm you're not a bot"): YouTube answered normally; audio formats `140` and `251`
  were listed.
- Without the EJS solver the n-challenge failed (downloads may be slowed). Fix: `yt-dlp[default]` + Node (§6).
- Limit: one request on one day. Heavier use can still trigger blocking later. The worker must report
  `youtube_blocked` as a distinct error (not a silent retry) and the admin should see it.

## 9. Milestones

1. **Engine worker mode** (Python) with tests; desktop app unchanged.
2. **Server skeleton**: scaffold, auth with invites, `catalog`, `downloads`, `library`; ownership tests; runs locally with
   Docker Compose.
3. **Deploy to the VPS** (isolated Compose project, HTTPS) and download one album end to end.
4. **Mobile app**: HTTP transport, offline library, Android first (APK), then the background-playback plugin.
5. **iPhone**: decide TestFlight vs PWA after testing playback on a real device.

## 10. Open questions

- Should the server live in this repository (`server/`) or in a separate repository? This repo belongs to the
  upstream maintainer; a Go server is a big addition for a PR.
- Domain/HTTPS route: existing reverse proxy, Cloudflare Tunnel or Tailscale?
- Per-user disk quota and how many friends.
- Apple Developer account: yes or no?

## 11. Needs approval before doing

- Running the scaffold and adding the `server/` folder; installing Go and the Android SDK/NDK/JDK on this machine.
- Any deploy to the VPS, opening ports, DNS changes, or creating secrets there.
- Pushing branches or opening PRs.
