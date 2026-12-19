# Windows Auto-Updater Setup & Verification Guide

Mu(syr)ic uses Tauri v2's `tauri-plugin-updater` with Minisign Ed25519 cryptographic signatures and a static `latest.json` manifest hosted on GitHub Releases (`Windows desktop` sidecar mode only).

## 1. One-Time Keypair & GitHub Secrets Setup

1. Generate a Minisign keypair from `desktop/`:

   ```powershell
   pnpm tauri signer generate -w "$env:USERPROFILE\.tauri\musyric.key"
   ```

2. The CLI outputs a **public key** string and stores the **private key** in `%USERPROFILE%\.tauri\musyric.key`.
3. Paste the **public key** into [desktop/src-tauri/tauri.conf.json](src-tauri/tauri.conf.json) at `plugins.updater.pubkey` (replacing `"REPLACE_WITH_TAURI_SIGNER_PUBKEY"`), commit, and push.
4. Add both GitHub Actions secrets in repository settings (`Settings -> Secrets and variables -> Actions`):
   - `TAURI_SIGNING_PRIVATE_KEY`: full file contents of `%USERPROFILE%\.tauri\musyric.key`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the password entered when generating the key (set empty string if unencrypted, or omit if unused)

> Before pushing a release tag `vX.Y.Z`, ensure `desktop/package.json`, `desktop/src-tauri/tauri.conf.json`, and `desktop/src-tauri/Cargo.toml` all share exact version `X.Y.Z`. `.github/workflows/release.yml` fails fast if any file disagrees.

---

## 2. Verifying Against Real NSIS Installers (`N` → `N+1`)

Use [desktop/scripts/test-updater-mock.py](scripts/test-updater-mock.py) to prove tamper rejection, mid-download retry, indeterminate progress, and a real NSIS upgrade without waiting for GitHub Actions.

### Build Two Local Signed Test Installers

Set signing env vars in PowerShell (point `--config` at `http://127.0.0.1:8787/latest.json` with `dangerousInsecureTransportProtocol: true` strictly for local HTTP test builds):

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content -Raw "$env:USERPROFILE\.tauri\musyric.key"
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "<your-password>"

$testCfg = @{
  plugins = @{
    updater = @{
      pubkey = "<YOUR_PUBLIC_KEY>"
      endpoints = @("http://127.0.0.1:8787/latest.json")
      dangerousInsecureTransportProtocol = $true
      windows = @{ installMode = "passive" }
    }
  }
} | ConvertTo-Json -Depth 6 -Compress

# 1) Build target version N+1 (e.g. bump version temporarily to 0.1.4 or build N+1 first) and copy *.exe + *.exe.sig
cd d:\Project\python\Mu(syr)ic\desktop
pnpm tauri build --config $testCfg
Copy-Item src-tauri\target\release\bundle\nsis\Musyric_0.1.4_x64-setup.exe* C:\Temp\updater-test\

# 2) Build base version N (0.1.3) pointing to http://127.0.0.1:8787/latest.json, then install it normally
pnpm tauri build --config $testCfg
Start-Process -Wait src-tauri\target\release\bundle\nsis\Musyric_0.1.3_x64-setup.exe
```

### Case (a): 1-Byte Tamper Rejection (`.sig` and `.exe`)

```powershell
# Tamper 1 byte in .sig
python scripts\test-updater-mock.py --version 0.1.4 --installer C:\Temp\updater-test\Musyric_0.1.4_x64-setup.exe --sig C:\Temp\updater-test\Musyric_0.1.4_x64-setup.exe.sig --mode tamper-sig

# Open installed Mu(syr)ic -> Settings -> Check for updates -> Download & install
# Expected: fails during verification with signature error; NSIS never runs; version stays 0.1.3; sidecar keeps running.

# Repeat with 1-byte tampered .exe
python scripts\test-updater-mock.py --version 0.1.4 --installer C:\Temp\updater-test\Musyric_0.1.4_x64-setup.exe --sig C:\Temp\updater-test\Musyric_0.1.4_x64-setup.exe.sig --mode tamper-exe
```

### Case (b): Mid-Download TCP Disconnect & Retry Recovery

```powershell
python scripts\test-updater-mock.py --version 0.1.4 --installer C:\Temp\updater-test\Musyric_0.1.4_x64-setup.exe --sig C:\Temp\updater-test\Musyric_0.1.4_x64-setup.exe.sig --mode drop-mid
```

1. Click **Download & install v0.1.4** -> 1st request drops at ~33% -> UI shows localized network error (not stuck disabled).
2. Click **Try again** -> 2nd request completes cleanly and proceeds to install (unless `downloadsActive`, which prompts confirmation first).

### Case (c): Real Upgrade (`0.1.3` -> `0.1.4`), Indeterminate Progress, & Zero Orphan Processes

Run with `--mode normal` (or `--mode chunked` to verify indeterminate progress bar when `Content-Length` is omitted):

```powershell
python scripts\test-updater-mock.py --version 0.1.4 --installer C:\Temp\updater-test\Musyric_0.1.4_x64-setup.exe --sig C:\Temp\updater-test\Musyric_0.1.4_x64-setup.exe.sig --mode normal
```

After the passive NSIS installer finishes and relaunches Mu(syr)ic, verify in PowerShell:

```powershell
# 1) Installed ProductVersion is 0.1.4
(Get-Item "$env:LOCALAPPDATA\Musyric\musyric-desktop.exe").VersionInfo.ProductVersion

# 2) Only the NEW session's sidecar exists (zero orphan musyric-sidecar/ffmpeg processes from the old session)
Get-Process musyric-desktop, musyric-sidecar, ffmpeg -ErrorAction SilentlyContinue |
  Select-Object ProcessName, Id, StartTime, Path

# 3) Check for updates again inside Settings -> reports up-to-date (v0.1.4)
# 4) Open Library -> confirm SQLite history (~/.musyric/history.db) and Music folder are intact
```
