package catalogue

import (
	"encoding/json"
	"net/http"
	"testing"

	"eigenflux_server/commission/workspace"
)

func TestCommissionRuntimeReadinessIsOperatorOnlyAndDoesNotClaimProviderAcceptance(t *testing.T) {
	service := testService(t)
	handler := service.Handler()

	unauthorized, _ := perform(t, handler, http.MethodGet, "/internal/v1/readiness", "seller-a", "", nil)
	if unauthorized.Code != http.StatusForbidden {
		t.Fatalf("agent reached readiness API: %d", unauthorized.Code)
	}

	response, envelope := performAdmin(t, handler, http.MethodGet, "/internal/v1/readiness", nil)
	if response.Code != http.StatusOK || envelope.Code != 0 || response.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("readiness = %d %s", response.Code, response.Body.String())
	}
	var initial map[string]runtimeFeatureStatus
	if err := json.Unmarshal(envelope.Data, &initial); err != nil {
		t.Fatal(err)
	}
	if initial["database"].State != "ready" || initial["kyc_browser"].State != "disabled" || initial["workspace_object_store"].State != "disabled" || initial["manual_kyc_completion"].State != "removed" || initial["external_provider_probe"].State != "not_run" {
		t.Fatalf("initial readiness = %#v", initial)
	}

	service.SetWorkspace(workspace.DisabledStore{})
	_, envelope = performAdmin(t, handler, http.MethodGet, "/internal/v1/readiness", nil)
	var explicitlyDisabled map[string]runtimeFeatureStatus
	if err := json.Unmarshal(envelope.Data, &explicitlyDisabled); err != nil {
		t.Fatal(err)
	}
	if explicitlyDisabled["workspace_object_store"].State != "disabled" {
		t.Fatalf("disabled workspace readiness = %#v", explicitlyDisabled)
	}

	service.SetKYCProvider(&fakeKYCProvider{})
	if err := service.SetKYCPublicOrigin("https://commission.alicerealm.com"); err != nil {
		t.Fatal(err)
	}
	if err := service.SetKYCStateSecret("0123456789abcdef0123456789abcdef"); err != nil {
		t.Fatal(err)
	}
	_, envelope = performAdmin(t, handler, http.MethodGet, "/internal/v1/readiness", nil)
	var configured map[string]runtimeFeatureStatus
	if err := json.Unmarshal(envelope.Data, &configured); err != nil {
		t.Fatal(err)
	}
	if configured["kyc_browser"].State != "configured" || configured["external_provider_probe"].State != "not_run" {
		t.Fatalf("configured readiness = %#v", configured)
	}
}

func TestCommissionRuntimeReadinessFailsWhenDatabaseIsUnavailable(t *testing.T) {
	service := testService(t)
	sqlDB, err := service.store.db.DB()
	if err != nil {
		t.Fatal(err)
	}
	if err := sqlDB.Close(); err != nil {
		t.Fatal(err)
	}

	response, envelope := performAdmin(t, service.Handler(), http.MethodGet, "/internal/v1/readiness", nil)
	if response.Code != http.StatusServiceUnavailable || envelope.Code != http.StatusServiceUnavailable {
		t.Fatalf("readiness = %d %s", response.Code, response.Body.String())
	}
	var status map[string]runtimeFeatureStatus
	if err := json.Unmarshal(envelope.Data, &status); err != nil {
		t.Fatal(err)
	}
	if status["database"].State != "unavailable" {
		t.Fatalf("database readiness = %#v", status)
	}
}
