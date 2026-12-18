package updates

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultAPIBase = "https://api.github.com"
	defaultWebBase = "https://github.com"
	maxBodyBytes   = 2 * 1024 * 1024
)

var repoPattern = regexp.MustCompile(`^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$`)

// CheckRequest identifies the calling app platform, architecture, and installed version.
type CheckRequest struct {
	Platform           string
	Arch               string
	CurrentVersion     string
	CurrentVersionCode int
}

// CheckResult is the normalized response returned by GET /api/updates/check.
type CheckResult struct {
	Platform           string  `json:"platform"`
	Arch               string  `json:"arch"`
	CurrentVersion     string  `json:"current_version"`
	CurrentVersionCode *int    `json:"current_version_code,omitempty"`
	LatestVersion      string  `json:"latest_version"`
	LatestVersionCode  *int    `json:"latest_version_code,omitempty"`
	HasUpdate          bool    `json:"has_update"`
	Mandatory          bool    `json:"mandatory"`
	ReleaseNotes       *string `json:"release_notes,omitempty"`
	PublishedAt        *string `json:"published_at,omitempty"`
	ReleaseURL         string  `json:"release_url"`
	DownloadURL        *string `json:"download_url"`
	SHA256             *string `json:"sha256,omitempty"`
	SizeBytes          *int64  `json:"size_bytes,omitempty"`
	Signature          *string `json:"signature,omitempty"`
}

// TauriUpdate matches the Tauri v2 Updater dynamic endpoint JSON contract (200 OK).
type TauriUpdate struct {
	Version   string `json:"version"`
	Notes     string `json:"notes,omitempty"`
	PubDate   string `json:"pub_date,omitempty"`
	URL       string `json:"url"`
	Signature string `json:"signature"`
}

type githubAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Size               int64  `json:"size"`
}

type githubRelease struct {
	TagName     string        `json:"tag_name"`
	Body        string        `json:"body"`
	HTMLURL     string        `json:"html_url"`
	PublishedAt string        `json:"published_at"`
	Draft       bool          `json:"draft"`
	Prerelease  bool          `json:"prerelease"`
	Assets      []githubAsset `json:"assets"`
}

type tauriManifestPlatform struct {
	Signature string `json:"signature"`
	URL       string `json:"url"`
}

type tauriManifest struct {
	Version   string                           `json:"version"`
	Notes     string                           `json:"notes"`
	PubDate   string                           `json:"pub_date"`
	Platforms map[string]tauriManifestPlatform `json:"platforms"`
}

type androidManifest struct {
	Version     string `json:"version"`
	VersionCode int    `json:"version_code"`
	MinSDK      int    `json:"min_sdk"`
	APKURL      string `json:"apk_url"`
	SHA256      string `json:"sha256"`
	SizeBytes   int64  `json:"size_bytes"`
	Notes       string `json:"notes"`
	PublishedAt string `json:"published_at"`
	Mandatory   bool   `json:"mandatory"`
}

type cachedRelease struct {
	fetchedAt time.Time
	desktop   *desktopChannel
	android   *androidChannel
}

type desktopChannel struct {
	Version     string
	Notes       string
	PublishedAt string
	ReleaseURL  string
	FallbackURL map[string]string
	Platforms   map[string]tauriManifestPlatform
}

type androidChannel struct {
	Version     string
	VersionCode int
	Notes       string
	PublishedAt string
	ReleaseURL  string
	APKURL      string
	SHA256      string
	SizeBytes   int64
	Mandatory   bool
}

// Service caches GitHub Release metadata in memory and serves update checks for Desktop and Android clients.
type Service struct {
	DesktopRepo string
	AndroidRepo string
	GitHubToken string
	CacheTTL    time.Duration
	HTTPClient  *http.Client
	APIBaseURL  string
	WebBaseURL  string

	mu      sync.RWMutex
	desktop *cachedRelease
	android *cachedRelease
}

func (s *Service) apiBase() string {
	if s.APIBaseURL != "" {
		return strings.TrimRight(s.APIBaseURL, "/")
	}
	return defaultAPIBase
}

func (s *Service) webBase() string {
	if s.WebBaseURL != "" {
		return strings.TrimRight(s.WebBaseURL, "/")
	}
	return defaultWebBase
}

func (s *Service) client() *http.Client {
	if s.HTTPClient != nil {
		return s.HTTPClient
	}
	return &http.Client{Timeout: 10 * time.Second}
}

func (s *Service) ttl() time.Duration {
	if s.CacheTTL > 0 {
		return s.CacheTTL
	}
	return 5 * time.Minute
}

func (s *Service) allowedReleasePrefix(repo string) string {
	return s.webBase() + "/" + repo + "/releases/"
}

func (s *Service) isAllowedURL(repo, raw string) bool {
	if raw == "" {
		return false
	}
	return strings.HasPrefix(raw, s.allowedReleasePrefix(repo))
}

func normalizePlatform(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "windows", "win", "win32":
		return "windows", nil
	case "darwin", "macos", "osx":
		return "darwin", nil
	case "linux":
		return "linux", nil
	case "android":
		return "android", nil
	default:
		return "", fmt.Errorf("unsupported platform %q", raw)
	}
}

func normalizeArch(platform, raw string) string {
	a := strings.ToLower(strings.TrimSpace(raw))
	if a == "" {
		if platform == "android" {
			return "universal"
		}
		return "x86_64"
	}
	switch a {
	case "amd64", "x64", "x86_64":
		return "x86_64"
	case "arm64", "aarch64":
		return "aarch64"
	case "armv7", "armeabi-v7a", "arm":
		return "armv7"
	case "universal":
		return "universal"
	default:
		return a
	}
}

// ParseVersion extracts numeric SemVer components (stripping leading v/android- prefix and prerelease suffixes).
func ParseVersion(raw string) []int {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "android-")
	s = strings.TrimLeft(s, "vV")
	if i := strings.IndexAny(s, "-+"); i >= 0 {
		s = s[:i]
	}
	if s == "" {
		return nil
	}
	parts := strings.Split(s, ".")
	out := make([]int, 0, len(parts))
	for _, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return nil
		}
		out = append(out, n)
	}
	return out
}

// IsNewerVersion returns true when candidate > current using numeric SemVer comparison.
func IsNewerVersion(current, candidate string) bool {
	cur := ParseVersion(current)
	lat := ParseVersion(candidate)
	if len(cur) == 0 || len(lat) == 0 {
		return false
	}
	n := max(len(cur), len(lat))
	for i := 0; i < n; i++ {
		c, l := 0, 0
		if i < len(cur) {
			c = cur[i]
		}
		if i < len(lat) {
			l = lat[i]
		}
		if l != c {
			return l > c
		}
	}
	return false
}

// Refresh clears cached release metadata and fetches fresh data from GitHub where configured.
func (s *Service) Refresh(ctx context.Context) error {
	s.mu.Lock()
	s.desktop = nil
	s.android = nil
	s.mu.Unlock()

	var errs []error
	if repoPattern.MatchString(s.DesktopRepo) {
		if _, err := s.getDesktop(ctx); err != nil {
			errs = append(errs, err)
		}
	}
	if repoPattern.MatchString(s.AndroidRepo) {
		if _, err := s.getAndroid(ctx); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// Check resolves the latest release for Desktop or Android and reports whether an update is available.
func (s *Service) Check(ctx context.Context, req CheckRequest) (CheckResult, error) {
	platform, err := normalizePlatform(req.Platform)
	if err != nil {
		return CheckResult{}, err
	}
	arch := normalizeArch(platform, req.Arch)
	curVer := strings.TrimSpace(req.CurrentVersion)
	if curVer == "" {
		curVer = "0.0.0"
	}

	if platform == "android" {
		ch, err := s.getAndroid(ctx)
		if err != nil {
			return CheckResult{}, err
		}
		hasUpdate := false
		if req.CurrentVersionCode > 0 && ch.VersionCode > 0 {
			hasUpdate = ch.VersionCode > req.CurrentVersionCode
		} else {
			hasUpdate = IsNewerVersion(curVer, ch.Version)
		}
		out := CheckResult{
			Platform:       platform,
			Arch:           arch,
			CurrentVersion: curVer,
			LatestVersion:  ch.Version,
			HasUpdate:      hasUpdate,
			Mandatory:      ch.Mandatory,
			ReleaseURL:     ch.ReleaseURL,
		}
		if req.CurrentVersionCode > 0 {
			v := req.CurrentVersionCode
			out.CurrentVersionCode = &v
		}
		if ch.VersionCode > 0 {
			v := ch.VersionCode
			out.LatestVersionCode = &v
		}
		if ch.Notes != "" {
			v := ch.Notes
			out.ReleaseNotes = &v
		}
		if ch.PublishedAt != "" {
			v := ch.PublishedAt
			out.PublishedAt = &v
		}
		if ch.APKURL != "" {
			v := ch.APKURL
			out.DownloadURL = &v
		}
		if ch.SHA256 != "" {
			v := ch.SHA256
			out.SHA256 = &v
		}
		if ch.SizeBytes > 0 {
			v := ch.SizeBytes
			out.SizeBytes = &v
		}
		return out, nil
	}

	ch, err := s.getDesktop(ctx)
	if err != nil {
		return CheckResult{}, err
	}
	hasUpdate := IsNewerVersion(curVer, ch.Version)
	key := platform + "-" + arch
	var dlURL *string
	var sig *string
	if entry, ok := ch.Platforms[key]; ok && entry.URL != "" {
		u := entry.URL
		dlURL = &u
		if entry.Signature != "" {
			sg := entry.Signature
			sig = &sg
		}
	} else if fb, ok := ch.FallbackURL[platform]; ok && fb != "" {
		u := fb
		dlURL = &u
	}

	out := CheckResult{
		Platform:       platform,
		Arch:           arch,
		CurrentVersion: curVer,
		LatestVersion:  ch.Version,
		HasUpdate:      hasUpdate,
		Mandatory:      false,
		ReleaseURL:     ch.ReleaseURL,
		DownloadURL:    dlURL,
		Signature:      sig,
	}
	if ch.Notes != "" {
		v := ch.Notes
		out.ReleaseNotes = &v
	}
	if ch.PublishedAt != "" {
		v := ch.PublishedAt
		out.PublishedAt = &v
	}
	return out, nil
}

// CheckTauri returns a TauriUpdate when a signed update is available for target-arch, or nil when up-to-date.
func (s *Service) CheckTauri(ctx context.Context, target, arch, currentVersion string) (*TauriUpdate, error) {
	platform, err := normalizePlatform(target)
	if err != nil || platform == "android" {
		return nil, fmt.Errorf("unsupported desktop target %q", target)
	}
	normArch := normalizeArch(platform, arch)
	ch, err := s.getDesktop(ctx)
	if err != nil {
		return nil, err
	}
	if !IsNewerVersion(currentVersion, ch.Version) {
		return nil, nil
	}
	key := platform + "-" + normArch
	entry, ok := ch.Platforms[key]
	if !ok || entry.URL == "" || entry.Signature == "" {
		return nil, nil
	}
	return &TauriUpdate{
		Version:   ch.Version,
		Notes:     ch.Notes,
		PubDate:   ch.PublishedAt,
		URL:       entry.URL,
		Signature: entry.Signature,
	}, nil
}

func (s *Service) getDesktop(ctx context.Context) (*desktopChannel, error) {
	if !repoPattern.MatchString(s.DesktopRepo) {
		return nil, errors.New("desktop update repository is not configured")
	}
	s.mu.RLock()
	cached := s.desktop
	s.mu.RUnlock()
	if cached != nil && cached.desktop != nil && time.Since(cached.fetchedAt) < s.ttl() {
		return cached.desktop, nil
	}

	fresh, err := s.fetchDesktop(ctx, s.DesktopRepo)
	if err != nil {
		if cached != nil && cached.desktop != nil {
			return cached.desktop, nil // stale-while-revalidate on transient GitHub failure
		}
		return nil, err
	}
	s.mu.Lock()
	s.desktop = &cachedRelease{fetchedAt: time.Now(), desktop: fresh}
	s.mu.Unlock()
	return fresh, nil
}

func (s *Service) getAndroid(ctx context.Context) (*androidChannel, error) {
	if !repoPattern.MatchString(s.AndroidRepo) {
		return nil, errors.New("android update repository is not configured")
	}
	s.mu.RLock()
	cached := s.android
	s.mu.RUnlock()
	if cached != nil && cached.android != nil && time.Since(cached.fetchedAt) < s.ttl() {
		return cached.android, nil
	}

	fresh, err := s.fetchAndroid(ctx, s.AndroidRepo)
	if err != nil {
		if cached != nil && cached.android != nil {
			return cached.android, nil
		}
		return nil, err
	}
	s.mu.Lock()
	s.android = &cachedRelease{fetchedAt: time.Now(), android: fresh}
	s.mu.Unlock()
	return fresh, nil
}

func (s *Service) fetchJSON(ctx context.Context, rawURL string, githubAPI bool, dst any) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("User-Agent", "Musyric-Server/1.0")
	if githubAPI {
		req.Header.Set("Accept", "application/vnd.github+json")
		if s.GitHubToken != "" {
			req.Header.Set("Authorization", "Bearer "+s.GitHubToken)
		}
	}
	resp, err := s.client().Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return resp.StatusCode, fmt.Errorf("upstream returned status %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes))
	if err != nil {
		return resp.StatusCode, err
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return resp.StatusCode, err
	}
	return resp.StatusCode, nil
}

func (s *Service) fetchDesktop(ctx context.Context, repo string) (*desktopChannel, error) {
	var rel githubRelease
	status, err := s.fetchJSON(ctx, fmt.Sprintf("%s/repos/%s/releases/latest", s.apiBase(), repo), true, &rel)
	if status == http.StatusNotFound {
		return &desktopChannel{
			Version:     "0.0.0",
			ReleaseURL:  s.webBase() + "/" + repo + "/releases",
			FallbackURL: map[string]string{},
			Platforms:   map[string]tauriManifestPlatform{},
		}, nil
	}
	if err != nil {
		return nil, err
	}

	version := strings.TrimLeft(strings.TrimSpace(rel.TagName), "vV")
	releaseURL := s.webBase() + "/" + repo + "/releases"
	if s.isAllowedURL(repo, rel.HTMLURL) {
		releaseURL = rel.HTMLURL
	}

	ch := &desktopChannel{
		Version:     version,
		Notes:       strings.TrimSpace(rel.Body),
		PublishedAt: rel.PublishedAt,
		ReleaseURL:  releaseURL,
		FallbackURL: map[string]string{},
		Platforms:   map[string]tauriManifestPlatform{},
	}

	var latestJSONURL string
	for _, a := range rel.Assets {
		name := strings.ToLower(a.Name)
		if !s.isAllowedURL(repo, a.BrowserDownloadURL) {
			continue
		}
		switch {
		case name == "latest.json":
			latestJSONURL = a.BrowserDownloadURL
		case strings.HasSuffix(name, ".exe") && ch.FallbackURL["windows"] == "":
			ch.FallbackURL["windows"] = a.BrowserDownloadURL
		case strings.HasSuffix(name, ".dmg") && ch.FallbackURL["darwin"] == "":
			ch.FallbackURL["darwin"] = a.BrowserDownloadURL
		case (strings.HasSuffix(name, ".appimage") || strings.HasSuffix(name, ".deb")) && ch.FallbackURL["linux"] == "":
			ch.FallbackURL["linux"] = a.BrowserDownloadURL
		}
	}

	if latestJSONURL != "" {
		var manifest tauriManifest
		if _, err := s.fetchJSON(ctx, latestJSONURL, false, &manifest); err == nil {
			if v := strings.TrimLeft(strings.TrimSpace(manifest.Version), "vV"); v != "" {
				ch.Version = v
			}
			if strings.TrimSpace(manifest.Notes) != "" {
				ch.Notes = strings.TrimSpace(manifest.Notes)
			}
			if strings.TrimSpace(manifest.PubDate) != "" {
				ch.PublishedAt = strings.TrimSpace(manifest.PubDate)
			}
			for key, plat := range manifest.Platforms {
				if s.isAllowedURL(repo, plat.URL) {
					ch.Platforms[strings.ToLower(key)] = plat
				}
			}
		}
	}
	return ch, nil
}

func (s *Service) fetchAndroid(ctx context.Context, repo string) (*androidChannel, error) {
	var releases []githubRelease
	status, err := s.fetchJSON(ctx, fmt.Sprintf("%s/repos/%s/releases?per_page=15", s.apiBase(), repo), true, &releases)
	if status == http.StatusNotFound {
		return &androidChannel{
			Version:    "0.0.0",
			ReleaseURL: s.webBase() + "/" + repo + "/releases",
		}, nil
	}
	if err != nil {
		return nil, err
	}

	var chosen *githubRelease
	for i := range releases {
		r := &releases[i]
		if r.Draft {
			continue
		}
		if strings.HasPrefix(strings.ToLower(r.TagName), "android-") {
			chosen = r
			break
		}
		for _, a := range r.Assets {
			if strings.HasSuffix(strings.ToLower(a.Name), ".apk") {
				chosen = r
				break
			}
		}
		if chosen != nil {
			break
		}
	}

	if chosen == nil {
		return &androidChannel{
			Version:    "0.0.0",
			ReleaseURL: s.webBase() + "/" + repo + "/releases",
		}, nil
	}

	version := strings.TrimLeft(strings.TrimPrefix(strings.TrimSpace(chosen.TagName), "android-"), "vV")
	releaseURL := s.webBase() + "/" + repo + "/releases"
	if s.isAllowedURL(repo, chosen.HTMLURL) {
		releaseURL = chosen.HTMLURL
	}
	ch := &androidChannel{
		Version:     version,
		VersionCode: inferAndroidVersionCode(version),
		Notes:       strings.TrimSpace(chosen.Body),
		PublishedAt: chosen.PublishedAt,
		ReleaseURL:  releaseURL,
	}

	var manifestURL string
	for _, a := range chosen.Assets {
		name := strings.ToLower(a.Name)
		if !s.isAllowedURL(repo, a.BrowserDownloadURL) {
			continue
		}
		if name == "android-manifest.json" {
			manifestURL = a.BrowserDownloadURL
		} else if strings.HasSuffix(name, ".apk") && ch.APKURL == "" {
			ch.APKURL = a.BrowserDownloadURL
			ch.SizeBytes = a.Size
		}
	}

	if manifestURL != "" {
		var manifest androidManifest
		if _, err := s.fetchJSON(ctx, manifestURL, false, &manifest); err == nil {
			if v := strings.TrimSpace(manifest.Version); v != "" {
				ch.Version = strings.TrimLeft(v, "vV")
			}
			if manifest.VersionCode > 0 {
				ch.VersionCode = manifest.VersionCode
			}
			if s.isAllowedURL(repo, manifest.APKURL) {
				ch.APKURL = manifest.APKURL
			}
			if len(manifest.SHA256) == 64 {
				ch.SHA256 = strings.ToLower(manifest.SHA256)
			}
			if manifest.SizeBytes > 0 {
				ch.SizeBytes = manifest.SizeBytes
			}
			if strings.TrimSpace(manifest.Notes) != "" {
				ch.Notes = strings.TrimSpace(manifest.Notes)
			}
			if strings.TrimSpace(manifest.PublishedAt) != "" {
				ch.PublishedAt = strings.TrimSpace(manifest.PublishedAt)
			}
			ch.Mandatory = manifest.Mandatory
		}
	}
	return ch, nil
}

// inferAndroidVersionCode extracts the trailing run_number from tags like "0.2.23" when no manifest exists yet.
func inferAndroidVersionCode(version string) int {
	parts := ParseVersion(version)
	if len(parts) == 3 && parts[0] == 0 && parts[1] == 2 && parts[2] > 0 {
		return parts[2]
	}
	return 0
}
