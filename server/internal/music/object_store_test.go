package music

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeS3 struct {
	mu      sync.Mutex
	objects map[string][]byte
	deleted []string
}

func newFakeS3() *fakeS3 {
	return &fakeS3{objects: map[string][]byte{}}
}

func (f *fakeS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	key := strings.TrimPrefix(r.URL.Path, "/musyric-media/")
	switch r.Method {
	case http.MethodPut:
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		f.objects[key] = body
		f.mu.Unlock()
		w.Header().Set("ETag", `"test-etag"`)
		w.WriteHeader(http.StatusOK)
	case http.MethodHead:
		f.mu.Lock()
		data, ok := f.objects[key]
		f.mu.Unlock()
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Length", itoa(len(data)))
		w.WriteHeader(http.StatusOK)
	case http.MethodGet:
		f.mu.Lock()
		data, ok := f.objects[key]
		f.mu.Unlock()
		if !ok {
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`<Error><Code>NoSuchKey</Code><Message>not found</Message></Error>`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	case http.MethodDelete:
		f.mu.Lock()
		delete(f.objects, key)
		f.deleted = append(f.deleted, key)
		f.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestObjectKeysRejectTraversalAndBadUserID(t *testing.T) {
	uid := "11111111-1111-1111-1111-111111111111"
	if _, _, err := mediaObjectKey("not-a-uuid", "Artist/Album/01 - Song.m4a"); err == nil {
		t.Fatal("expected bad uuid error")
	}
	if _, _, err := mediaObjectKey(uid, "../other/01 - Song.m4a"); err == nil {
		t.Fatal("expected traversal error")
	}
	if _, _, err := mediaObjectKey(uid, "Artist/Album/evil.exe"); err == nil {
		t.Fatal("expected disallowed extension error")
	}
	if _, err := engineObjectKey(uid, "secrets.env"); err == nil {
		t.Fatal("expected unsupported engine file error")
	}
	key, clean, err := mediaObjectKey(uid, "Artist/Album/01 - Song.m4a")
	if err != nil || clean != "Artist/Album/01 - Song.m4a" || key != "media/"+uid+"/Artist/Album/01 - Song.m4a" {
		t.Fatalf("unexpected key=%q clean=%q err=%v", key, clean, err)
	}
}

func TestObjectStoreUploadEvictRestorePresignDelete(t *testing.T) {
	fake := newFakeS3()
	srv := httptest.NewServer(fake)
	defer srv.Close()

	store, err := NewObjectStore(ObjectStoreConfig{
		Endpoint:     srv.URL,
		Region:       "auto",
		Bucket:       "musyric-media",
		AccessKey:    "test-access",
		SecretKey:    "test-secret",
		PresignTTL:   15 * time.Minute,
		UsePathStyle: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	uid := "22222222-2222-2222-2222-222222222222"
	tmp := t.TempDir()
	musicDir := filepath.Join(tmp, "music")
	dataDir := filepath.Join(tmp, "engine")
	albumDir := filepath.Join(musicDir, "Coldplay", "Parachutes")
	if err := os.MkdirAll(albumDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(albumDir, "01 - Yellow.m4a"), []byte("audio-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(albumDir, "01 - Yellow.lrc"), []byte("[00:01.00]Look at the stars"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(albumDir, "cover.jpg"), []byte("jpg-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "history.db"), []byte("sqlite-stub"), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	if err := store.UploadAndEvictMedia(ctx, uid, musicDir, dataDir); err != nil {
		t.Fatalf("UploadAndEvictMedia: %v", err)
	}
	if _, err := os.Stat(filepath.Join(albumDir, "01 - Yellow.m4a")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("expected local m4a evicted after upload")
	}

	// Verify objects exist under separated prefixes.
	for _, wantKey := range []string{
		"media/" + uid + "/Coldplay/Parachutes/01 - Yellow.m4a",
		"media/" + uid + "/Coldplay/Parachutes/01 - Yellow.lrc",
		"media/" + uid + "/Coldplay/Parachutes/cover.jpg",
		"engine/" + uid + "/history.db",
		"engine/" + uid + "/remote_media.json",
	} {
		fake.mu.Lock()
		_, ok := fake.objects[wantKey]
		fake.mu.Unlock()
		if !ok {
			t.Fatalf("missing uploaded key %q", wantKey)
		}
	}

	// Presign returns signed URL for existing object, ErrNotExist for missing object.
	signed, err := store.PresignMediaGet(ctx, uid, "Coldplay/Parachutes/01 - Yellow.m4a")
	if err != nil {
		t.Fatalf("PresignMediaGet: %v", err)
	}
	if !strings.Contains(signed, "X-Amz-Signature=") || !strings.Contains(signed, "X-Amz-Expires=900") ||
		!strings.Contains(signed, "response-content-type=audio%2Fmp4") {
		t.Fatalf("unexpected presigned url: %s", signed)
	}
	if _, err := store.PresignMediaGet(ctx, uid, "Coldplay/Parachutes/missing.m4a"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected ErrNotExist, got %v", err)
	}

	// Restore into a brand-new engine dir (simulates stateless container cold start).
	freshEngine := filepath.Join(tmp, "fresh-engine")
	if err := store.RestoreEngine(ctx, uid, freshEngine); err != nil {
		t.Fatalf("RestoreEngine: %v", err)
	}
	// Reset restored cache so fresh dir is actually fetched.
	store.mu.Lock()
	delete(store.restored, uid)
	store.mu.Unlock()
	if err := store.RestoreEngine(ctx, uid, freshEngine); err != nil {
		t.Fatalf("RestoreEngine after reset: %v", err)
	}
	rawDB, err := os.ReadFile(filepath.Join(freshEngine, "history.db"))
	if err != nil || string(rawDB) != "sqlite-stub" {
		t.Fatalf("restored history.db = %q err=%v", string(rawDB), err)
	}

	// DeleteMedia deduplicates keys and removes objects.
	if err := store.DeleteMedia(ctx, uid, []string{
		"Coldplay/Parachutes/01 - Yellow.m4a",
		"Coldplay/Parachutes/01 - Yellow.m4a",
		"Coldplay/Parachutes/01 - Yellow.lrc",
	}); err != nil {
		t.Fatalf("DeleteMedia: %v", err)
	}
	fake.mu.Lock()
	_, stillExists := fake.objects["media/"+uid+"/Coldplay/Parachutes/01 - Yellow.m4a"]
	deletedCount := len(fake.deleted)
	fake.mu.Unlock()
	if stillExists || deletedCount != 2 {
		t.Fatalf("stillExists=%v deletedCount=%d", stillExists, deletedCount)
	}
}
