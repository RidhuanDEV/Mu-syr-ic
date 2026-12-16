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
