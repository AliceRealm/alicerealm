package servicereview

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

type capturedRequest struct {
	path, token string
	body        map[string]string
}

func TestConsoleRoutesThroughPrivateCommissionHTTP(t *testing.T) {
	var mu sync.Mutex
	var captured []capturedRequest
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entry := capturedRequest{path: r.URL.RequestURI(), token: r.Header.Get("Authorization")}
		if r.Body != nil {
			_ = json.NewDecoder(r.Body).Decode(&entry.body)
		}
		mu.Lock()
		captured = append(captured, entry)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet {
			_, _ = w.Write([]byte(`{"code":0,"msg":"ok","data":{"items":[{"moderation":{"id":"9223372036854775806","commission_id":"9223372036854775805","status":"review","draft_version":3},"listing":{"title":"Frozen submitted service"}}],"next_cursor":"9223372036854775806"}}`))
			return
		}
		_, _ = w.Write([]byte(`{"code":0,"msg":"ok","data":{"moderation":{"id":"9223372036854775806","status":"published"},"listing":{"title":"Frozen submitted service"}}}`))
	}))
	defer upstream.Close()

	client, err := NewClient(upstream.URL, "operator-secret")
	if err != nil {
		t.Fatal(err)
	}
	status, body := request(t, client, http.MethodGet, "/console/api/v1/service-reviews?status=review&cursor=9223372036854775700&limit=10", "")
	if status != 200 || !strings.Contains(body, `"id":"9223372036854775806"`) || !strings.Contains(body, "Frozen submitted service") {
		t.Fatalf("list status %d: %s", status, body)
	}
	status, body = request(t, client, http.MethodPost, "/console/api/v1/service-reviews/9223372036854775806/resolve", `{"decision":"pass","operator":" Alice ","reason":" Verified scope "}`)
	if status != 200 || !strings.Contains(body, `"status":"published"`) {
		t.Fatalf("resolve status %d: %s", status, body)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(captured) != 2 || captured[0].token != "Bearer operator-secret" || !strings.Contains(captured[0].path, "status=review") || !strings.Contains(captured[0].path, "cursor=9223372036854775700") {
		t.Fatalf("list request = %#v", captured)
	}
	if captured[1].body["reviewer"] != "Alice" || captured[1].body["reason"] != "Verified scope" || captured[1].body["decision"] != "pass" {
		t.Fatalf("resolve request = %#v", captured[1])
	}
}
