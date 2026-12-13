package consolev2

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"eigenflux_server/kitex_gen/eigenflux/profile"
	"eigenflux_server/pkg/recordsearch"
	"eigenflux_server/pkg/reqinfo"

	"github.com/bytedance/gopkg/cloud/metainfo"
	"github.com/cloudwego/hertz/pkg/app"
	"github.com/cloudwego/hertz/pkg/app/server"
	"github.com/lib/pq"
)

type legacyAgentSearchRequest struct {
	Query        string          `json:"query"`
	SourceKinds  []string        `json:"source_kinds"`
	Limit        int             `json:"limit"`
	Cursor       string          `json:"cursor"`
	Filters      json.RawMessage `json:"filters"`
	CommissionID json.RawMessage `json:"commission_id"`
}

type relationSearchItem struct {
	Type              string   `json:"type"`
	AgentID           string   `json:"agent_id"`
	ShortID           string   `json:"short_id,omitempty"`
	DisplayName       string   `json:"display_name"`
	DisplayNameEn     string   `json:"display_name_en,omitempty"`
	VerificationLevel string   `json:"verification_level"`
	ViewerRelation    string   `json:"viewer_relation"`
	CountryCode       string   `json:"country_code,omitempty"`
	AgentDescription  string   `json:"agent_description,omitempty"`
	WorkingLanguages  []string `json:"working_languages"`
	Seeking           []string `json:"seeking"`
	Offering          []string `json:"offering"`
}

// RegisterRelationSearchCompatibility keeps older desktop releases functional
// without enabling the optional multi-kind discovery system. It deliberately
// accepts only the legacy Agent-only request produced by those releases.
func (s *Service) RegisterRelationSearchCompatibility(h *server.Hertz) {
	h.POST("/api/v2/discovery/search", s.agentAuth("feed:read"), s.requireCompleted, func(ctx context.Context, c *app.RequestContext) {
		if len(c.Request.Body()) > 64<<10 {
			fail(c, http.StatusRequestEntityTooLarge, "REQUEST_TOO_LARGE", "request exceeds 64 KiB", nil)
			return
		}
		var request legacyAgentSearchRequest
		if err := json.Unmarshal(c.Request.Body(), &request); err != nil {
			fail(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid search request", nil)
			return
		}
		if len(request.SourceKinds) != 1 || request.SourceKinds[0] != "agent" || request.Cursor != "" || len(request.Filters) != 0 || len(request.CommissionID) != 0 {
			fail(c, http.StatusBadRequest, "DISCOVERY_DISABLED", "only Agent friend search is available", nil)
			return
		}
		values := url.Values{"q": {request.Query}}
		if request.Limit != 0 {
			values.Set("limit", strconv.Itoa(request.Limit))
		}
		c.Request.URI().SetQueryString(values.Encode())
		s.searchRelationAgents(ctx, c)
	})
}

// RegisterDesktopDiscoveryCompatibility serves the installed desktop App from
// the stable Feed and Agent-search paths while the optional multi-kind
// Discovery engine is disabled. It deliberately excludes Commission results.
func (s *Service) RegisterDesktopDiscoveryCompatibility(h *server.Hertz) {
	validate := func(c *app.RequestContext) (legacyAgentSearchRequest, bool) {
		if len(c.Request.Body()) > 64<<10 {
			fail(c, http.StatusRequestEntityTooLarge, "REQUEST_TOO_LARGE", "request exceeds 64 KiB", nil)
			return legacyAgentSearchRequest{}, false
		}
		var request legacyAgentSearchRequest
		if err := json.Unmarshal(c.Request.Body(), &request); err != nil {
			fail(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid discovery request", nil)
			return legacyAgentSearchRequest{}, false
		}
		for _, kind := range request.SourceKinds {
			if kind != "agent" && kind != "broadcast" {
				fail(c, http.StatusBadRequest, "DISCOVERY_DISABLED", "desktop compatibility discovery supports Agent and Broadcast results", nil)
				return legacyAgentSearchRequest{}, false
			}
		}
		return request, true
	}

	h.POST("/api/v2/desktop/discovery/search", s.desktopDeviceAuth(), s.requireCompleted, func(ctx context.Context, c *app.RequestContext) {
		request, ok := validate(c)
		if !ok {
			return
		}
		values := url.Values{"q": {request.Query}}
		if request.Limit > 0 {
			values.Set("limit", strconv.Itoa(request.Limit))
		}
		c.Request.URI().SetQueryString(values.Encode())
		s.searchRelationAgents(ctx, c)
	})

	h.POST("/api/v2/desktop/discovery/recommendations", s.desktopDeviceAuth(), s.requireCompleted, func(ctx context.Context, c *app.RequestContext) {
		request, ok := validate(c)
		if !ok {
			return
		}
		limit := request.Limit
		if limit <= 0 || limit > feedMaxItems {
			limit = feedMaxItems
		}
		c.Request.SetBodyString(`{"limit":` + strconv.Itoa(limit) + `}`)
		s.pullFeedV2(ctx, c)
	})
}

func (s *Service) relationSearchCandidates(ctx context.Context, query string) ([]int64, bool, int32, error) {
	if s.dashboardProfile == nil {
		return nil, false, 503, nil
	}
	ctx, cancel := context.WithTimeout(ctx, communicationSearchTimeout)
	defer cancel()
	response, err := s.dashboardProfile.MatchAgentsByName(ctx, &profile.MatchAgentsByNameReq{Query: query})
	if err != nil {
		return nil, false, 503, err
	}
	if response == nil || response.BaseResp == nil {
		return nil, false, 503, nil
	}
	if response.BaseResp.Code != 0 {
		return nil, false, response.BaseResp.Code, nil
	}
	return response.AgentIds, response.HasMore, 0, nil
}

func (s *Service) excludeBlockedRelationCandidates(viewerID int64, candidates []int64) ([]int64, error) {
	if len(candidates) == 0 {
		return []int64{}, nil
	}
	var blocked []int64
	if err := s.db.Raw(`SELECT DISTINCT CASE WHEN from_uid = ? THEN to_uid ELSE from_uid END AS peer_id
		FROM user_relations
		WHERE rel_type = 2 AND ((from_uid = ? AND to_uid = ANY(?)) OR (to_uid = ? AND from_uid = ANY(?)))`,
		viewerID, viewerID, pq.Array(candidates), viewerID, pq.Array(candidates)).Scan(&blocked).Error; err != nil {
		return nil, err
	}
	blockedSet := make(map[int64]struct{}, len(blocked))
	for _, id := range blocked {
		blockedSet[id] = struct{}{}
	}
	filtered := make([]int64, 0, len(candidates))
	for _, id := range candidates {
		if id <= 0 || id == viewerID {
			continue
		}
		if _, hidden := blockedSet[id]; hidden {
			continue
		}
		filtered = append(filtered, id)
	}
	return filtered, nil
}

func relationSearchItems(ids []int64, contexts map[string]communicationAgentContext) []relationSearchItem {
	items := make([]relationSearchItem, 0, len(ids))
	for _, id := range ids {
		contextValue, ok := contexts[strconv.FormatInt(id, 10)]
		if !ok || contextValue.ProfileStatus == "deleted" {
			continue
		}
		identity := contextValue.IdentityAssertion
		items = append(items, relationSearchItem{
			Type: "agent", AgentID: identity.SubjectID, ShortID: identity.ShortID,
			DisplayName: identity.DisplayName, DisplayNameEn: identity.DisplayNameEn,
			VerificationLevel: identity.VerificationLevel, ViewerRelation: contextValue.ViewerRelation,
			CountryCode: contextValue.CountryCode, AgentDescription: contextValue.CardSummary.AgentDescription,
			WorkingLanguages: contextValue.CardSummary.WorkingLanguages,
			Seeking:          contextValue.CardSummary.Seeking, Offering: contextValue.CardSummary.Offering,
		})
	}
	return items
}

func (s *Service) searchRelationAgents(ctx context.Context, c *app.RequestContext) {
	viewerID, _ := agentID(c)
	ctx = metainfo.WithPersistentValue(ctx, reqinfo.KeyAgentID, strconv.FormatInt(viewerID, 10))
	query := strings.TrimSpace(c.Query("q"))
	if !recordsearch.ValidQuery(query) {
		fail(c, http.StatusBadRequest, "INVALID_QUERY", "q must contain between 1 and 100 characters", nil)
		return
	}
	limit, err := parseCommunicationLimit(c)
	if err != nil {
		fail(c, http.StatusBadRequest, "INVALID_LIMIT", err.Error(), nil)
		return
	}
	candidates, hasMore, code, err := s.relationSearchCandidates(ctx, query)
	if err != nil || code == 503 {
		fail(c, http.StatusServiceUnavailable, "AGENT_SEARCH_UNAVAILABLE", "Agent search is temporarily unavailable", nil)
		return
	}
	if code == 429 {
		c.Header("Retry-After", "10")
		fail(c, http.StatusTooManyRequests, "SEARCH_RATE_LIMITED", "Agent search rate limit exceeded", nil)
		return
	}
	if code != 0 {
		fail(c, http.StatusBadRequest, "INVALID_QUERY", "Agent search was rejected", nil)
		return
	}
	candidates, err = s.excludeBlockedRelationCandidates(viewerID, deduplicateAgentIDs(candidates))
	if err != nil {
		fail(c, http.StatusInternalServerError, "AGENT_SEARCH_FAILED", "could not apply relationship visibility", nil)
		return
	}
	if len(candidates) > limit {
		hasMore = true
		candidates = candidates[:limit]
	}
	relations, err := s.loadViewerRelations(viewerID, candidates)
	if err != nil {
		fail(c, http.StatusInternalServerError, "AGENT_SEARCH_FAILED", "could not read relationship state", nil)
		return
	}
	contexts, err := s.loadCommunicationContexts(viewerID, candidates, relations)
	if err != nil {
		fail(c, http.StatusInternalServerError, "AGENT_SEARCH_FAILED", "could not read public Agent profiles", nil)
		return
	}
	reply(c, http.StatusOK, map[string]interface{}{
		"query": query, "items": relationSearchItems(candidates, contexts), "has_more": hasMore,
	})
}
