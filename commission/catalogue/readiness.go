package catalogue

import (
	"context"
	"net/http"
	"time"
)

type runtimeFeatureStatus struct {
	State string `json:"state"`
}

func configuredState(configured bool) runtimeFeatureStatus {
	if configured {
		return runtimeFeatureStatus{State: "configured"}
	}
	return runtimeFeatureStatus{State: "disabled"}
}

// runtimeReadiness reports local configuration and core database reachability.
// It deliberately does not call payment providers and therefore never labels a
// configured external product as live-verified.
func (s *HTTPService) runtimeReadiness(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	database := runtimeFeatureStatus{State: "unavailable"}
	httpStatus, code, message := http.StatusServiceUnavailable, http.StatusServiceUnavailable, "Commission database is unavailable"
	pingContext, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if sqlDB, err := s.store.db.DB(); err == nil && sqlDB.PingContext(pingContext) == nil {
		database.State = "ready"
		httpStatus, code, message = http.StatusOK, 0, "ok"
	}
	kycConfigured := s.kyc != nil && s.kycOrigin != "" && len(s.kycStateSecret) >= 32
	writeEnvelope(w, httpStatus, code, message, map[string]any{
		"database":                database,
		"checkout":                configuredState(s.payment != nil),
		"payout_binding":          configuredState(s.payout != nil),
		"kyc_browser":             configuredState(kycConfigured),
		"withdrawal":              configuredState(s.withdrawal != nil),
		"workspace_object_store":  configuredState(s.workspaceConfigured),
		"manual_kyc_completion":   runtimeFeatureStatus{State: "removed"},
		"external_provider_probe": runtimeFeatureStatus{State: "not_run"},
	})
}
