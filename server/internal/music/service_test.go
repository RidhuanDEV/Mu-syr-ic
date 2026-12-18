package music

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/fault"
	"github.com/google/uuid"
)

const artwork = "https://is1-ssl.mzstatic.com/image/thumb/Music/x/600x600bb.jpg"

func validRequest() DownloadRequest {
	return DownloadRequest{
		Album: Album{CollectionID: 1440857781, Artist: "Coldplay", Album: "Parachutes", CoverURLHQ: artwork, TrackCount: 10, Year: "2000"},
		Keys:  [][2]int{{1, 1}, {1, 2}},
		URLs:  map[string]string{"1-2": "https://www.youtube.com/watch?v=abc"},
	}
}

func TestValidateAcceptsAGoodRequest(t *testing.T) {
	if err := validRequest().Validate(); err != nil {
		t.Fatal(err)
	}
	noCover := validRequest()
	noCover.Album.CoverURLHQ = ""
	if err := noCover.Validate(); err != nil {
		t.Fatalf("an album without cover art must be accepted: %v", err)
	}
}

func TestValidateRejects(t *testing.T) {
	cases := map[string]func(*DownloadRequest){
		"internal cover url":   func(r *DownloadRequest) { r.Album.CoverURLHQ = "https://169.254.169.254/latest/meta-data" },
		"http cover url":       func(r *DownloadRequest) { r.Album.CoverURLHQ = "http://is1-ssl.mzstatic.com/a.jpg" },
		"look-alike cover":     func(r *DownloadRequest) { r.Album.CoverURLHQ = "https://mzstatic.com.evil.example/a.jpg" },
		"cover on other port":  func(r *DownloadRequest) { r.Album.CoverURLHQ = "https://is1-ssl.mzstatic.com:8443/a.jpg" },
		"no keys":              func(r *DownloadRequest) { r.Keys = nil },
		"negative key":         func(r *DownloadRequest) { r.Keys = [][2]int{{-1, 1}} },
		"empty artist":         func(r *DownloadRequest) { r.Album.Artist = "  " },
		"zero collection":      func(r *DownloadRequest) { r.Album.CollectionID = 0 },
		"url for unselected":   func(r *DownloadRequest) { r.URLs = map[string]string{"1-9": "https://youtu.be/abc"} },
		"url name not numeric": func(r *DownloadRequest) { r.URLs = map[string]string{"a-b": "https://youtu.be/abc"} },
		"non-youtube url":      func(r *DownloadRequest) { r.URLs = map[string]string{"1-2": "https://evil.example/watch?v=abc"} },
		"file url":             func(r *DownloadRequest) { r.URLs = map[string]string{"1-2": "file:///etc/passwd"} },
		"http youtube":         func(r *DownloadRequest) { r.URLs = map[string]string{"1-2": "http://www.youtube.com/watch?v=abc"} },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			r := validRequest()
			mutate(&r)
			err := r.Validate()
			var fe *fault.Error
			if !errors.As(err, &fe) || fe.Kind != fault.Invalid {
				t.Fatalf("want an invalid-input error, got %v", err)
			}
		})
	}
}

func TestYouTubeHostsAccepted(t *testing.T) {
	for _, link := range []string{"https://www.youtube.com/watch?v=a", "https://youtu.be/a", "https://music.youtube.com/watch?v=a", "https://m.youtube.com/watch?v=a"} {
		if !IsYouTubeURL(link) {
			t.Errorf("%s should be accepted", link)
		}
	}
}

func TestCleanTrackPath(t *testing.T) {
	good := []string{"Coldplay/Parachutes/01 - Shiver.m4a", "A/B/cover.jpg", "A/B/01 - x.lrc"}
	for _, p := range good {
		if _, err := CleanTrackPath(p, ".m4a", ".jpg", ".lrc"); err != nil {
			t.Errorf("%q should be accepted: %v", p, err)
		}
	}
	bad := []string{"", "../x.m4a", "a/../../x.m4a", "/etc/x.m4a", "a\\b.m4a", "C:/x.m4a", "a/./b.m4a", "a//b.m4a",
		"a/b.m4a\x00", "..", "a/engine/history.db", "a/b.exe", strings.Repeat("a", 1001) + ".m4a"}
	for _, p := range bad {
		if _, err := CleanTrackPath(p, ".m4a", ".jpg", ".lrc"); err == nil {
			t.Errorf("%q must be refused", p)
		}
	}
}

func TestOpenFileStaysInsideTheCallersFolder(t *testing.T) {
	data := t.TempDir()
	engine := Engine{DataDir: data}
	svc := &Service{Engine: engine}
	alice, bob := uuid.NewString(), uuid.NewString()
	aliceMusic, _, _ := engine.UserDirs(alice)
	bobMusic, _, _ := engine.UserDirs(bob)
	for _, dir := range []string{filepath.Join(aliceMusic, "A", "B"), filepath.Join(bobMusic, "A", "B")} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(bobMusic, "A", "B", "secret.m4a"), []byte("bob"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(aliceMusic, "A", "B", "mine.m4a"), []byte("alice"), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := svc.OpenFile(alice, "A/B/mine.m4a")
	if err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	if _, err = svc.OpenFile(alice, "A/B/secret.m4a"); err == nil {
		t.Fatal("alice must not see bob's file name in her own folder")
	}
	if _, err = svc.OpenFile(alice, "../../"+bob+"/music/A/B/secret.m4a"); err == nil {
		t.Fatal("a relative path must not reach another user's folder")
	}
	if _, err = svc.OpenFile("not-a-uuid", "A/B/mine.m4a"); err == nil {
		t.Fatal("a non-UUID user id must be refused")
	}
	if runtime.GOOS != "windows" { // creating symlinks needs extra rights on Windows
		link := filepath.Join(aliceMusic, "A", "B", "link.m4a")
		if err = os.Symlink(filepath.Join(bobMusic, "A", "B", "secret.m4a"), link); err != nil {
			t.Fatal(err)
		}
		if _, err = svc.OpenFile(alice, "A/B/link.m4a"); err == nil {
			t.Fatal("a symlink must not lead out of the caller's folder")
		}
	}
}

func TestWorkerEnvironmentCarriesNoServerSecrets(t *testing.T) {
	t.Setenv("JWT_SECRET", "top-secret-value")
	t.Setenv("DATABASE_URL", "postgres://user:pass@db/app")
	t.Setenv("ADMIN_PASSWORD", "admin-password")
	engine := Engine{Python: "python3", EngineDir: t.TempDir(), DataDir: t.TempDir()}
	env, home, err := engine.environment(uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(env, "\n")
	for _, secret := range []string{"top-secret-value", "user:pass", "admin-password", "JWT_SECRET", "DATABASE_URL"} {
		if strings.Contains(joined, secret) {
			t.Fatalf("worker environment leaks %q", secret)
		}
	}
	for _, want := range []string{"MUSYRIC_MUSIC_DIR=", "MUSYRIC_DATA_DIR=", "PYTHONPATH=", "HOME=" + home} {
		if !strings.Contains(joined, want) {
			t.Fatalf("worker environment misses %q", want)
		}
	}
	if _, _, err = engine.environment("../escape"); err == nil {
		t.Fatal("a non-UUID user id must be refused")
	}
}

func TestItunesAnswersValidate(t *testing.T) {
	ok := ItunesAnswers{"search?entity=musicArtist&term=x": json.RawMessage(`{"status":200}`), "lookup?id=1": json.RawMessage(`{}`)}
	if err := ok.Validate(); err != nil {
		t.Fatal(err)
	}
	for name, bad := range map[string]ItunesAnswers{
		"other host path": {"https://evil.test/x": json.RawMessage(`{}`)},
		"not search":      {"album?id=1": json.RawMessage(`{}`)},
		"long key":        {"search?" + strings.Repeat("a", 600): json.RawMessage(`{}`)},
	} {
		if bad.Validate() == nil {
			t.Fatalf("%s: accepted", name)
		}
	}
	many := ItunesAnswers{}
	for i := 0; i <= MaxItunesAnswers; i++ {
		many[fmt.Sprintf("lookup?id=%d", i)] = json.RawMessage(`{}`)
	}
	if many.Validate() == nil {
		t.Fatal("too many answers accepted")
	}
	var none ItunesAnswers
	if none.Validate() != nil {
		t.Fatal("no answers must be fine (the server asks iTunes itself)")
	}
}

func TestDownloadParamsCarryTheAppsItunesAnswers(t *testing.T) {
	request := DownloadRequest{Keys: [][2]int{{1, 1}}, Itunes: ItunesAnswers{"lookup?entity=song&id=1": json.RawMessage(`{"status":200}`)}}
	if _, ok := request.workerParams()["itunes"]; !ok {
		t.Fatal("itunes answers were not passed to the worker")
	}
	request.Itunes = nil
	if _, ok := request.workerParams()["itunes"]; ok {
		t.Fatal("without answers the worker must fetch iTunes itself")
	}
	raw, err := json.Marshal(DownloadRequest{Keys: [][2]int{{1, 1}}, Itunes: ItunesAnswers{"lookup?id=1": json.RawMessage(`{"status":200}`)}})
	if err != nil || !strings.Contains(string(raw), `"itunes"`) {
		t.Fatalf("answers must be stored with the queued job: %s %v", raw, err)
	}
}

func TestDeleteValidatesInputAndCollectionID(t *testing.T) {
	svc := &Service{Engine: Engine{DataDir: t.TempDir()}}
	uid := uuid.NewString()
	for _, bad := range []string{"", "../x.m4a", "a/../../x.m4a", "/etc/x.m4a", "a\\b.m4a", "a/b.exe"} {
		if _, err := svc.DeleteTrack(t.Context(), uid, bad); err == nil {
			t.Fatalf("expected error for bad path %q", bad)
		}
	}
	if _, err := svc.DeleteAlbum(t.Context(), uid, 0); err == nil {
		t.Fatal("expected error for collection_id 0")
	}
}
