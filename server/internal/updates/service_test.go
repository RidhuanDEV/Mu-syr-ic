package updates

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestDesktopCheckAndTauriEndpoint(t *testing.T) {
	var hits atomic.Int32
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/owner/repo/releases/latest":
			hits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":     "v0.2.0",
				"body":         "Auto update support",
				"html_url":     srv.URL + "/owner/repo/releases/tag/v0.2.0",
				"published_at": "2026-12-18T00:00:00Z",
				"assets": []map[string]any{
					{"name": "Musyric_0.2.0_x64-setup.exe", "browser_download_url": srv.URL + "/owner/repo/releases/download/v0.2.0/Musyric_0.2.0_x64-setup.exe"},
					{"name": "latest.json", "browser_download_url": srv.URL + "/owner/repo/releases/download/v0.2.0/latest.json"},
				},
			})
		case "/owner/repo/releases/download/v0.2.0/latest.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"version":  "0.2.0",
				"notes":    "Background updater",
				"pub_date": "2026-12-18T00:00:00Z",
				"platforms": map[string]any{
					"windows-x86_64": map[string]any{
						"signature": "dW50cnVzdGVkIGNvbW1lbnQ=",
						"url":       srv.URL + "/owner/repo/releases/download/v0.2.0/Musyric_0.2.0_x64-setup.exe",
					},
					"linux-x86_64": map[string]any{
						"signature": "evil-sig",
						"url":       "https://evil.example.com/malware.AppImage",
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	svc := &Service{
		DesktopRepo: "owner/repo",
		CacheTTL:    time.Minute,
		HTTPClient:  srv.Client(),
		APIBaseURL:  srv.URL,
		WebBaseURL:  srv.URL,
	}

	res, err := svc.Check(context.Background(), CheckRequest{Platform: "windows", Arch: "x86_64", CurrentVersion: "0.1.2"})
	if err != nil {
		t.Fatalf("Check failed: %v", err)
	}
	if !res.HasUpdate || res.LatestVersion != "0.2.0" || res.DownloadURL == nil {
		t.Fatalf("unexpected Check result: %+v", res)
	}

	// Second call must hit in-memory cache
	tauriUpd, err := svc.CheckTauri(context.Background(), "windows", "x86_64", "0.1.2")
	if err != nil || tauriUpd == nil || tauriUpd.Version != "0.2.0" || tauriUpd.Signature == "" {
		t.Fatalf("unexpected TauriUpdate: %+v, err=%v", tauriUpd, err)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 upstream fetch (cached), got %d", hits.Load())
	}

	// Up-to-date client gets nil (204 No Content)
	none, err := svc.CheckTauri(context.Background(), "windows", "x86_64", "0.2.0")
	if err != nil || none != nil {
		t.Fatalf("expected nil when up-to-date, got %+v err=%v", none, err)
	}

	// Precision probe: untrusted download URL in manifest must be rejected
	evilUpd, err := svc.CheckTauri(context.Background(), "linux", "x86_64", "0.1.0")
	if err != nil || evilUpd != nil {
		t.Fatalf("untrusted manifest URL should be dropped, got %+v", evilUpd)
	}
}

func TestAndroidManifestAndStaleWhileRevalidate(t *testing.T) {
	var failUpstream atomic.Bool
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failUpstream.Load() {
			http.Error(w, "rate limited", http.StatusTooManyRequests)
			return
		}
		switch r.URL.Path {
		case "/repos/fork/repo/releases":
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"tag_name":     "android-0.2.24",
					"body":         "Android release",
					"html_url":     srv.URL + "/fork/repo/releases/tag/android-0.2.24",
					"published_at": "2026-12-18T00:00:00Z",
					"assets": []map[string]any{
						{"name": "Musyric-android.apk", "browser_download_url": srv.URL + "/fork/repo/releases/download/android-0.2.24/Musyric-android.apk", "size": 25000000},
						{"name": "android-manifest.json", "browser_download_url": srv.URL + "/fork/repo/releases/download/android-0.2.24/android-manifest.json"},
					},
				},
			})
		case "/fork/repo/releases/download/android-0.2.24/android-manifest.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"version":      "0.2.24",
				"version_code": 24,
				"apk_url":      srv.URL + "/fork/repo/releases/download/android-0.2.24/Musyric-android.apk",
				"sha256":       "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				"size_bytes":   25000000,
				"notes":        "In-app APK updater",
				"published_at": "2026-12-18T00:00:00Z",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	svc := &Service{
		AndroidRepo: "fork/repo",
		CacheTTL:    10 * time.Millisecond,
		HTTPClient:  srv.Client(),
		APIBaseURL:  srv.URL,
		WebBaseURL:  srv.URL,
	}

	res, err := svc.Check(context.Background(), CheckRequest{
		Platform:           "android",
		Arch:               "universal",
		CurrentVersion:     "0.2.23",
		CurrentVersionCode: 23,
	})
	if err != nil {
		t.Fatalf("Android Check failed: %v", err)
	}
	if !res.HasUpdate || res.LatestVersionCode == nil || *res.LatestVersionCode != 24 || res.SHA256 == nil {
		t.Fatalf("unexpected Android result: %+v", res)
	}

	// Expire cache and simulate GitHub 429: stale cache must still succeed
	time.Sleep(20 * time.Millisecond)
	failUpstream.Store(true)
	stale, err := svc.Check(context.Background(), CheckRequest{
		Platform:           "android",
		CurrentVersion:     "0.2.24",
		CurrentVersionCode: 24,
	})
	if err != nil {
		t.Fatalf("stale-while-revalidate failed: %v", err)
	}
	if stale.HasUpdate {
		t.Fatalf("expected HasUpdate=false when version_code matches")
	}
}
