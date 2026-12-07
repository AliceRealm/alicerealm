package config

import "testing"

func TestCommissionInternalReviewConfiguration(t *testing.T) {
	t.Setenv("COMMISSION_INTERNAL_URL", "http://127.0.0.1:18090")
	t.Setenv("COMMISSION_ADMIN_TOKEN", "operator-secret")
	config := Load()
	if config.CommissionInternalURL != "http://127.0.0.1:18090" || config.CommissionAdminToken != "operator-secret" {
		t.Fatalf("unexpected Commission review config: %#v", config)
	}
}
