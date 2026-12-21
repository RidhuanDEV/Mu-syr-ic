package music

import (
	"strings"
	"testing"
)

func TestBaseEnvironmentPassesCookiePathButNeverServerSecrets(t *testing.T) {
	t.Setenv("MUSYRIC_COOKIES", "/tmp/musyric-cookies.txt")
	t.Setenv("JWT_SECRET", "must-not-leak")
	t.Setenv("DATABASE_URL", "postgres://u:p@h/db")
	t.Setenv("S3_SECRET_ACCESS_KEY", "must-not-leak-either")

	env, err := Engine{EngineDir: t.TempDir()}.baseEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(env, "\n")
	if !strings.Contains(joined, "MUSYRIC_COOKIES=/tmp/musyric-cookies.txt") {
		t.Fatalf("cookie path was not passed to the engine: %q", joined)
	}
	for _, leaked := range []string{"JWT_SECRET", "DATABASE_URL", "S3_SECRET_ACCESS_KEY", "must-not-leak"} {
		if strings.Contains(joined, leaked) {
			t.Fatalf("server secret %q reached the engine environment", leaked)
		}
	}
}
