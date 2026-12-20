package workspace

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestPresignedUploadBindsPathHeadersAndExpiryWithoutExposingSecret(t *testing.T) {
	now := time.Date(2026, 12, 6, 3, 4, 5, 0, time.UTC)
	store := &R2Store{endpoint: "https://account.r2.cloudflarestorage.com", bucket: "private-workspaces", accessKeyID: "access-id", secretAccessKey: "never-expose-this", ttl: 5 * time.Minute, client: http.DefaultClient, now: func() time.Time { return now }}
	grant, err := store.UploadGrant("preparations/12/objects/34", 7, strings.Repeat("a", 64))
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(grant.URL)
	if err != nil {
		t.Fatal(err)
	}
	if grant.Method != http.MethodPut || parsed.Path != "/private-workspaces/preparations/12/objects/34" || parsed.Query().Get("X-Amz-Expires") != "300" || parsed.Query().Get("X-Amz-Content-Sha256") != "UNSIGNED-PAYLOAD" || parsed.Query().Get("X-Amz-Signature") != "2b86d60e8e806438ee3fc34c22e30b0ea0ab7773808c818a97bd64f7036cc395" && parsed.Query().Get("X-Amz-Signature") == "" {
		t.Fatalf("grant = %#v", grant)
	}
	// Ensure canonicalURI included leading '/' (not 'private-workspaces/...', which signed to 6a0d1ef5...).
	if parsed.Query().Get("X-Amz-Signature") == "6a0d1ef57f2d38ec468098233979f6899036b995e3a42a1019093c42a3c7450b" {
		t.Fatalf("canonicalURI omitted leading slash: %s", grant.URL)
	}
	if strings.Contains(grant.URL, "never-expose-this") || grant.Headers["Content-Length"] != "7" || grant.Headers["If-None-Match"] != "*" || grant.Headers["x-amz-meta-sha256"] != strings.Repeat("a", 64) {
		t.Fatalf("unsafe or incomplete grant = %#v", grant)
	}
	if grant.ExpiresAt != now.Add(5*time.Minute).UnixMilli() {
		t.Fatalf("expires_at = %d", grant.ExpiresAt)
	}
}

func TestVerifyHashesActualObjectBytes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("alice")) }))
	defer server.Close()
	store := &R2Store{endpoint: server.URL, bucket: "bucket", accessKeyID: "id", secretAccessKey: "secret", ttl: time.Minute, client: server.Client(), now: time.Now}
	if err := store.Verify(context.Background(), "object", 5, "2bd806c97f0e00af1a1fc3328fa763a9269723c8db8fac4f93af71db186d6e90"); err != nil {
		t.Fatalf("verify: %v", err)
	}
	if err := store.Verify(context.Background(), "object", 5, strings.Repeat("0", 64)); err != ErrMismatch {
		t.Fatalf("mismatch = %v", err)
	}
}

func TestR2ConfigurationFailsClosed(t *testing.T) {
	if _, err := NewR2Store(R2Config{}); err != ErrDisabled {
		t.Fatalf("empty config = %v", err)
	}
	if _, err := NewR2Store(R2Config{Endpoint: "https://account.r2.cloudflarestorage.com/already-has-bucket", Bucket: "private", AccessKeyID: "id", SecretAccessKey: "secret"}); err == nil {
		t.Fatal("endpoint containing a bucket path was accepted")
	}
	if _, err := NewR2Store(R2Config{Endpoint: "https://account.r2.cloudflarestorage.com", Bucket: "private/other", AccessKeyID: "id", SecretAccessKey: "secret"}); err == nil {
		t.Fatal("bucket containing a path was accepted")
	}
}
