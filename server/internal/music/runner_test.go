package music

import (
	"encoding/json"
	"testing"
)

func TestLiveProgressStoreAndEventClassifier(t *testing.T) {
	store := NewLiveProgressStore()
	byteEvent := json.RawMessage(`{"disc":1,"track":1,"title":"Song","index":0,"total":1,"stage":"downloading","detail":null,"progress":{"percent":42.5,"downloaded_bytes":1000,"total_bytes":2350,"speed_bps":50000,"eta_seconds":1}}`)
	stageEvent := json.RawMessage(`{"disc":1,"track":1,"title":"Song","index":0,"total":1,"stage":"lyrics","detail":null}`)

	if !isByteProgressEvent(byteEvent) {
		t.Fatalf("expected downloading+progress event to be classified as byte progress")
	}
	if isByteProgressEvent(stageEvent) {
		t.Fatalf("expected lyrics stage event not to be classified as byte progress")
	}

	store.Set("job-1", byteEvent)
	if got := string(store.Get("job-1")); got != string(byteEvent) {
		t.Fatalf("expected stored live progress, got %q", got)
	}
	store.Delete("job-1")
	if got := store.Get("job-1"); len(got) != 0 {
		t.Fatalf("expected empty after delete, got %q", string(got))
	}
}
