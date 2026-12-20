package workspace

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"
)

var (
	ErrDisabled = errors.New("commission workspace object storage is not configured")
	ErrMismatch = errors.New("workspace object content does not match the declared digest")
)

type Grant struct {
	Method    string            `json:"method"`
	URL       string            `json:"url"`
	Headers   map[string]string `json:"headers"`
	ExpiresAt int64             `json:"expires_at"`
}

type Store interface {
	UploadGrant(objectKey string, size int64, digest string) (Grant, error)
	DownloadGrant(objectKey string) (Grant, error)
	Verify(context.Context, string, int64, string) error
}

type DisabledStore struct{}

func (DisabledStore) UploadGrant(string, int64, string) (Grant, error)    { return Grant{}, ErrDisabled }
func (DisabledStore) DownloadGrant(string) (Grant, error)                 { return Grant{}, ErrDisabled }
func (DisabledStore) Verify(context.Context, string, int64, string) error { return ErrDisabled }

type R2Config struct {
	Endpoint, Bucket, AccessKeyID, SecretAccessKey string
	GrantTTL                                       time.Duration
	HTTPClient                                     *http.Client
	Now                                            func() time.Time
}

type R2Store struct {
	endpoint, bucket, accessKeyID, secretAccessKey string
	ttl                                            time.Duration
	client                                         *http.Client
	now                                            func() time.Time
}

func NewR2Store(cfg R2Config) (*R2Store, error) {
	endpoint := strings.TrimRight(strings.TrimSpace(cfg.Endpoint), "/")
	if endpoint == "" || strings.TrimSpace(cfg.Bucket) == "" || strings.TrimSpace(cfg.AccessKeyID) == "" || strings.TrimSpace(cfg.SecretAccessKey) == "" {
		return nil, ErrDisabled
	}
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || (parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, fmt.Errorf("invalid R2 endpoint")
	}
	bucket := strings.TrimSpace(cfg.Bucket)
	if strings.ContainsAny(bucket, "/\\") || bucket == "." || bucket == ".." {
		return nil, fmt.Errorf("invalid R2 bucket")
	}
	ttl := cfg.GrantTTL
	if ttl <= 0 || ttl > 15*time.Minute {
		ttl = 10 * time.Minute
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	return &R2Store{endpoint: endpoint, bucket: bucket, accessKeyID: strings.TrimSpace(cfg.AccessKeyID), secretAccessKey: strings.TrimSpace(cfg.SecretAccessKey), ttl: ttl, client: client, now: now}, nil
}

func (s *R2Store) UploadGrant(key string, size int64, digest string) (Grant, error) {
	headers := map[string]string{
		"Content-Length":    strconv.FormatInt(size, 10),
		"Content-Type":      "application/octet-stream",
		"If-None-Match":     "*",
		"x-amz-meta-sha256": digest,
	}
	return s.presign(http.MethodPut, key, headers)
}

func (s *R2Store) DownloadGrant(key string) (Grant, error) {
	return s.presign(http.MethodGet, key, nil)
}

func (s *R2Store) Verify(ctx context.Context, key string, expectedSize int64, expectedDigest string) error {
	grant, err := s.DownloadGrant(key)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, grant.URL, nil)
	if err != nil {
		return err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("read workspace object: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("read workspace object: HTTP %d", resp.StatusCode)
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(resp.Body, expectedSize+1))
	if err != nil {
		return fmt.Errorf("hash workspace object: %w", err)
	}
	if n != expectedSize || hex.EncodeToString(h.Sum(nil)) != expectedDigest {
		return ErrMismatch
	}
	return nil
}

func (s *R2Store) presign(method, objectKey string, headers map[string]string) (Grant, error) {
	if objectKey == "" || strings.Contains(objectKey, "..") {
		return Grant{}, fmt.Errorf("invalid object key")
	}
	now := s.now().UTC()
	date, timestamp := now.Format("20060102"), now.Format("20060102T150405Z")
	credentialScope := date + "/auto/s3/aws4_request"
	parsed, _ := url.Parse(s.endpoint)
	parsed.Path = path.Join("/", parsed.Path, s.bucket, objectKey)
	canonicalURI := parsed.EscapedPath()

	canonicalHeaders := map[string]string{"host": parsed.Host}
	for key, value := range headers {
		canonicalHeaders[strings.ToLower(key)] = strings.TrimSpace(value)
	}
	names := make([]string, 0, len(canonicalHeaders))
	for key := range canonicalHeaders {
		names = append(names, key)
	}
	sort.Strings(names)
	var headerBlock strings.Builder
	for _, name := range names {
		fmt.Fprintf(&headerBlock, "%s:%s\n", name, canonicalHeaders[name])
	}
	signedHeaders := strings.Join(names, ";")

	query := url.Values{}
	query.Set("X-Amz-Algorithm", "AWS4-HMAC-SHA256")
	query.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	query.Set("X-Amz-Credential", s.accessKeyID+"/"+credentialScope)
	query.Set("X-Amz-Date", timestamp)
	query.Set("X-Amz-Expires", strconv.FormatInt(int64(s.ttl/time.Second), 10))
	query.Set("X-Amz-SignedHeaders", signedHeaders)
	canonicalRequest := strings.Join([]string{method, canonicalURI, query.Encode(), headerBlock.String(), signedHeaders, "UNSIGNED-PAYLOAD"}, "\n")
	hash := sha256.Sum256([]byte(canonicalRequest))
	stringToSign := "AWS4-HMAC-SHA256\n" + timestamp + "\n" + credentialScope + "\n" + hex.EncodeToString(hash[:])
	signingKey := hmacSHA256([]byte("AWS4"+s.secretAccessKey), date)
	signingKey = hmacSHA256(signingKey, "auto")
	signingKey = hmacSHA256(signingKey, "s3")
	signingKey = hmacSHA256(signingKey, "aws4_request")
	query.Set("X-Amz-Signature", hex.EncodeToString(hmacSHA256(signingKey, stringToSign)))
	parsed.RawQuery = query.Encode()
	return Grant{Method: method, URL: parsed.String(), Headers: headers, ExpiresAt: now.Add(s.ttl).UnixMilli()}, nil
}

func hmacSHA256(key []byte, value string) []byte {
	h := hmac.New(sha256.New, key)
	_, _ = h.Write([]byte(value))
	return h.Sum(nil)
}
