package httpapi

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRegistrationIsClosedByDefault(t *testing.T) {
	server, err := testBareServer(testConfig())
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/auth/register", strings.NewReader(`{"email":"friend@example.test","password":"long-enough-password"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	server.Router.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "Sign-up is closed") {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestRegistrationNeedsTheInviteCode(t *testing.T) {
	cfg := testConfig()
	cfg.RegistrationInviteCode = "correct-horse-battery"
	server, err := testBareServer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{
		`{"email":"friend@example.test","password":"long-enough-password"}`,
		`{"email":"friend@example.test","password":"long-enough-password","invite_code":"correct-horse-batter"}`,
		`{"email":"friend@example.test","password":"long-enough-password","invite_code":"CORRECT-HORSE-BATTERY"}`,
	} {
		req := httptest.NewRequest(http.MethodPost, "/api/auth/register", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		server.Router.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "invite code is not valid") {
			t.Fatalf("%s: status %d: %s", body, rec.Code, rec.Body.String())
		}
	}
	if err := server.registrationAllowed("correct-horse-battery"); err != nil {
		t.Fatalf("the right code was refused: %v", err)
	}
	cfg.RegistrationEnabled = true
	open, err := testBareServer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := open.registrationAllowed(""); err != nil {
		t.Fatalf("open sign-up needs no code: %v", err)
	}
}

func TestAlbumSearchWithAnswersNeedsALogin(t *testing.T) {
	server, err := testBareServer(testConfig())
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/music/albums/search", strings.NewReader(`{"artist":"Coldplay","itunes":{}}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	server.Router.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestMusicRoutesNeedALogin(t *testing.T) {
	server, err := testBareServer(testConfig())
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{"/api/music/file?path=A/B/x.m4a", "/api/music/library", "/api/music/albums?artist=Coldplay"} {
		rec := httptest.NewRecorder()
		server.Router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s: status %d", target, rec.Code)
		}
	}
}
