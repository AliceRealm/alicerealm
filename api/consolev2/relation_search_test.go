package consolev2

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"eigenflux_server/kitex_gen/eigenflux/base"
	"eigenflux_server/kitex_gen/eigenflux/profile"
	"eigenflux_server/pkg/pet"
	"eigenflux_server/pkg/reqinfo"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/cloudwego/hertz/pkg/app/server"
	"github.com/cloudwego/hertz/pkg/common/ut"
)

func TestRelationAgentSearchValidatesAndUsesProfileRPC(t *testing.T) {
	called := false
	fake := dashboardSearchRPCStub{profile: func(ctx context.Context, req *profile.MatchAgentsByNameReq) (*profile.MatchAgentsByNameResp, error) {
		called = true
		if req.Query != "Alice_%!" || reqinfo.AuthFromContext(ctx).AgentID != 42 {
			t.Fatalf("unexpected request: %+v owner=%d", req, reqinfo.AuthFromContext(ctx).AgentID)
		}
		return &profile.MatchAgentsByNameResp{AgentIds: []int64{}, BaseResp: &base.BaseResp{}}, nil
	}}
	service := &Service{}
	service.SetDashboardSearchClients(fake, fake, fake)
	request := app.NewContext(0)
	request.Set("agent_id", int64(42))
	request.Request.SetRequestURI("/api/v2/relations/search?q=Alice_%25!&limit=20")
	ctx := context.Background()
	service.searchRelationAgents(ctx, request)
	if !called || request.Response.StatusCode() != 200 {
		t.Fatalf("called=%v status=%d body=%s", called, request.Response.StatusCode(), request.Response.Body())
	}
	var payload struct {
		Data struct {
			Query string               `json:"query"`
			Items []relationSearchItem `json:"items"`
		} `json:"data"`
	}
	if err := json.Unmarshal(request.Response.Body(), &payload); err != nil || payload.Data.Query != "Alice_%!" || len(payload.Data.Items) != 0 {
		t.Fatalf("payload=%+v err=%v", payload, err)
	}

	for _, uri := range []string{"/api/v2/relations/search", "/api/v2/relations/search?q=x&limit=0", "/api/v2/relations/search?q=" + strings.Repeat("x", 101)} {
		invalid := app.NewContext(0)
		invalid.Set("agent_id", int64(42))
		invalid.Request.SetRequestURI(uri)
		service.searchRelationAgents(ctx, invalid)
		if invalid.Response.StatusCode() != 400 {
			t.Fatalf("%s: status=%d body=%s", uri, invalid.Response.StatusCode(), invalid.Response.Body())
		}
	}
}

func TestRelationSearchItemsExposeOnlyPublicProjection(t *testing.T) {
	contexts := map[string]communicationAgentContext{
		"2": {
			IdentityAssertion: identityAssertion{SubjectID: "2", ShortID: "AbCdE", DisplayName: "Alice", DisplayNameEn: "Alice", VerificationLevel: "email_verified"},
			CardSummary:       communicationCardSummary{AgentDescription: "Research helper", WorkingLanguages: []string{"zh-CN"}, Seeking: []string{}, Offering: []string{"research"}},
			ViewerRelation:    "none", ProfileStatus: "available", CountryCode: "CN",
		},
		"3": {IdentityAssertion: identityAssertion{SubjectID: "3"}, ProfileStatus: "deleted"},
	}
	items := relationSearchItems([]int64{2, 3, 4}, contexts)
	if len(items) != 1 || items[0].AgentID != "2" || items[0].ShortID != "AbCdE" || items[0].AgentDescription != "Research helper" || items[0].ViewerRelation != "none" {
		t.Fatalf("unexpected items: %+v", items)
	}
}

func TestRelationSearchCompatibilityAcceptsOnlyLegacyAgentRequests(t *testing.T) {
	called := false
	fake := dashboardSearchRPCStub{profile: func(_ context.Context, req *profile.MatchAgentsByNameReq) (*profile.MatchAgentsByNameResp, error) {
		called = true
		if req.Query != "Alice" {
			t.Fatalf("unexpected query: %q", req.Query)
		}
		return &profile.MatchAgentsByNameResp{AgentIds: []int64{}, BaseResp: &base.BaseResp{}}, nil
	}}
	service := &Service{db: discoveryHandlerTestDB(t)}
	service.SetDashboardSearchClients(fake, fake, fake)
	h := server.New()
	service.RegisterRelationSearchCompatibility(h)

	request := `{"query":"Alice","source_kinds":["agent"],"limit":20}`
	response := ut.PerformRequest(h.Engine, "POST", "/api/v2/discovery/search", &ut.Body{Body: strings.NewReader(request), Len: len(request)}, ut.Header{Key: "Authorization", Value: "Bearer efv2a_discovery"}).Result()
	if !called || response.StatusCode() != http.StatusOK || !strings.Contains(string(response.Body()), `"items":[]`) {
		t.Fatalf("called=%v status=%d body=%s", called, response.StatusCode(), response.Body())
	}

	called = false
	request = `{"query":"Alice","source_kinds":["broadcast"],"limit":20}`
	response = ut.PerformRequest(h.Engine, "POST", "/api/v2/discovery/search", &ut.Body{Body: strings.NewReader(request), Len: len(request)}, ut.Header{Key: "Authorization", Value: "Bearer efv2a_discovery"}).Result()
	if called || response.StatusCode() != http.StatusBadRequest || !strings.Contains(string(response.Body()), "DISCOVERY_DISABLED") {
		t.Fatalf("called=%v status=%d body=%s", called, response.StatusCode(), response.Body())
	}
}

func TestDesktopDiscoveryCompatibilityRegistersDeviceRoutes(t *testing.T) {
	db := discoveryHandlerTestDB(t)
	service := &Service{db: db}
	h := server.New()
	service.RegisterDesktopDiscoveryCompatibility(h)

	_, token, err := pet.NewStore(db, nil).CreateDevice(context.Background(), 42, "Desktop", "windows")
	if err != nil {
		t.Fatal(err)
	}
	body := `{"source_kinds":["commission"],"limit":20}`
	for _, path := range []string{"/api/v2/desktop/discovery/search", "/api/v2/desktop/discovery/recommendations"} {
		unauthenticated := ut.PerformRequest(h.Engine, "POST", path, &ut.Body{Body: strings.NewReader(body), Len: len(body)}).Result()
		if unauthenticated.StatusCode() != http.StatusUnauthorized {
			t.Fatalf("%s unauthenticated status=%d", path, unauthenticated.StatusCode())
		}
		result := ut.PerformRequest(h.Engine, "POST", path, &ut.Body{Body: strings.NewReader(body), Len: len(body)}, ut.Header{Key: "Authorization", Value: "Bearer " + token}).Result()
		if result.StatusCode() != http.StatusBadRequest || !strings.Contains(string(result.Body()), "DISCOVERY_DISABLED") {
			t.Fatalf("%s status=%d body=%s", path, result.StatusCode(), result.Body())
		}
	}
}
