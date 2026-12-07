package servicereview

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	api "console.eigenflux.ai/kitex_gen/eigenflux/commission"
	"github.com/cloudwego/hertz/pkg/app"
	"github.com/cloudwego/kitex/client/callopt"
)

type Client interface {
	ListModerations(context.Context, *api.ListModerationsReq, ...callopt.Option) (*api.ListModerationsResp, error)
	ResolveModeration(context.Context, *api.ResolveModerationReq, ...callopt.Option) (*api.ResolveModerationResp, error)
}

type httpClient struct {
	baseURL string
	token   string
	client  *http.Client
}

func NewClient(baseURL, token string) (Client, error) {
	baseURL, token = strings.TrimRight(strings.TrimSpace(baseURL), "/"), strings.TrimSpace(token)
	parsed, err := url.Parse(baseURL)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return nil, fmt.Errorf("invalid Commission internal URL")
	}
	if token == "" {
		return nil, fmt.Errorf("COMMISSION_ADMIN_TOKEN is required")
	}
	return &httpClient{baseURL: baseURL, token: token, client: &http.Client{Timeout: 10 * time.Second}}, nil
}

type internalEnvelope struct {
	Code int             `json:"code"`
	Msg  string          `json:"msg"`
	Data json.RawMessage `json:"data"`
}

func (c *httpClient) request(ctx context.Context, method, path string, body any) (internalEnvelope, error) {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return internalEnvelope{}, err
		}
		reader = strings.NewReader(string(raw))
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, reader)
	if err != nil {
		return internalEnvelope{}, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	response, err := c.client.Do(req)
	if err != nil {
		return internalEnvelope{}, err
	}
	defer response.Body.Close()
	var envelope internalEnvelope
	if err := json.NewDecoder(io.LimitReader(response.Body, 2<<20)).Decode(&envelope); err != nil {
		return internalEnvelope{}, err
	}
	if response.StatusCode >= 500 {
		return internalEnvelope{}, fmt.Errorf("Commission internal API returned %d", response.StatusCode)
	}
	return envelope, nil
}

func reviewBase(envelope internalEnvelope) *api.ReviewBaseResp {
	code := int32(envelope.Code)
	if code == 0 {
		return &api.ReviewBaseResp{Code: 0, Msg: "ok"}
	}
	return &api.ReviewBaseResp{Code: code, Msg: envelope.Msg}
}

func (c *httpClient) ListModerations(ctx context.Context, req *api.ListModerationsReq, _ ...callopt.Option) (*api.ListModerationsResp, error) {
	query := url.Values{"status": {req.Status}, "cursor": {strconv.FormatInt(req.Cursor, 10)}, "limit": {strconv.FormatInt(int64(req.Limit), 10)}}
	envelope, err := c.request(ctx, http.MethodGet, "/internal/v1/moderations?"+query.Encode(), nil)
	if err != nil {
		return nil, err
	}
	return &api.ListModerationsResp{ResultJson: string(envelope.Data), BaseResp: reviewBase(envelope)}, nil
}

func (c *httpClient) ResolveModeration(ctx context.Context, req *api.ResolveModerationReq, _ ...callopt.Option) (*api.ResolveModerationResp, error) {
	body := map[string]string{"decision": req.Decision, "reviewer": req.Reviewer, "reason": req.Reason}
	path := "/internal/v1/moderations/" + strconv.FormatInt(req.ModerationId, 10) + "/resolve"
	envelope, err := c.request(ctx, http.MethodPost, path, body)
	if err != nil {
		return nil, err
	}
	return &api.ResolveModerationResp{ResultJson: string(envelope.Data), BaseResp: reviewBase(envelope)}, nil
}

type Handler struct{ rpc Client }

func NewHandler(rpc Client) *Handler { return &Handler{rpc: rpc} }

func (h *Handler) List(ctx context.Context, c *app.RequestContext) {
	status := c.DefaultQuery("status", "review")
	switch status {
	case "review", "pending", "processing", "pass", "reject", "failed", "stale", "published":
	default:
		respondError(c, 400, "Invalid review status")
		return
	}
	cursor, err := decimalID(c.DefaultQuery("cursor", "0"))
	if err != nil {
		respondError(c, 400, "Invalid cursor")
		return
	}
	limit, err := strconv.ParseInt(c.DefaultQuery("limit", "20"), 10, 32)
	if err != nil || limit < 1 || limit > 100 {
		respondError(c, 400, "Limit must be between 1 and 100")
		return
	}
	response, err := h.rpc.ListModerations(ctx, &api.ListModerationsReq{Status: status, Cursor: cursor, Limit: int32(limit)})
	if err != nil || response == nil {
		respondError(c, 503, "Review service unavailable")
		return
	}
	respond(c, response.BaseResp, response.ResultJson)
}

func (h *Handler) Resolve(ctx context.Context, c *app.RequestContext) {
	id, err := decimalID(c.Param("id"))
	if err != nil || id == 0 {
		respondError(c, 400, "Invalid moderation ID")
		return
	}
	mediaType, _, err := mime.ParseMediaType(string(c.ContentType()))
	if err != nil || mediaType != "application/json" {
		respondError(c, 400, "JSON body required")
		return
	}
	var input struct {
		Decision string `json:"decision"`
		Operator string `json:"operator"`
		Reason   string `json:"reason"`
	}
	if err := json.Unmarshal(c.Request.Body(), &input); err != nil {
		respondError(c, 400, "Invalid review decision")
		return
	}
	input.Operator, input.Reason = strings.TrimSpace(input.Operator), strings.TrimSpace(input.Reason)
	if (input.Decision != "pass" && input.Decision != "reject") || input.Operator == "" || len(input.Operator) > 200 || input.Reason == "" || len(input.Reason) > 8000 {
		respondError(c, 400, "A pass/reject decision, operator (up to 200 bytes), and reason (up to 8000 bytes) are required")
		return
	}
	response, err := h.rpc.ResolveModeration(ctx, &api.ResolveModerationReq{ModerationId: id, Decision: input.Decision, Reviewer: input.Operator, Reason: input.Reason})
	if err != nil || response == nil {
		respondError(c, 503, "Review service unavailable")
		return
	}
	respond(c, response.BaseResp, response.ResultJson)
}

func decimalID(value string) (int64, error) {
	if value == "" {
		return 0, fmt.Errorf("empty ID")
	}
	for _, r := range value {
		if r < '0' || r > '9' {
			return 0, fmt.Errorf("invalid ID")
		}
	}
	return strconv.ParseInt(value, 10, 64)
}

func respond(c *app.RequestContext, result *api.ReviewBaseResp, payload string) {
	if result == nil {
		respondError(c, 503, "Review service unavailable")
		return
	}
	switch result.Code {
	case 0:
		if !json.Valid([]byte(payload)) {
			respondError(c, 503, "Invalid review service response")
			return
		}
		c.JSON(200, map[string]any{"code": 0, "msg": "success", "data": json.RawMessage(payload)})
	case 400:
		respondError(c, 400, "Invalid review request")
	case 403:
		respondError(c, 403, "Review operation forbidden")
	case 404:
		respondError(c, 404, "Review no longer exists")
	case 409:
		respondError(c, 409, "Review changed or is no longer awaiting a decision. Refresh the queue.")
	default:
		respondError(c, 503, "Review service unavailable")
	}
}

func respondError(c *app.RequestContext, status int, message string) {
	c.JSON(status, map[string]any{"code": 1, "msg": message})
}
