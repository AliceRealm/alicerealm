package catalogue

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"testing"
	"time"
)

type fakePayoutGateway struct{}

func (fakePayoutGateway) VerifyAuthorization(context.Context, string) (PayoutAccount, error) {
	return PayoutAccount{ProviderUserID: "2088000000000000", MaskedDisplay: "2088********0000"}, nil
}

func TestWithdrawalGetIsOwnerScoped(t *testing.T) {
	service := testService(t)
	now := time.Date(2026, time.December, 7, 10, 0, 0, 0, time.UTC)
	service.store.now = func() time.Time { return now }
	seedWithdrawableWallet(t, service, now, 1000)
	withdrawal := createTestWithdrawal(t, service, 300)
	path := "/api/v1/wallet/withdrawals/" + strconv.FormatInt(withdrawal.WithdrawalID, 10)

	owner, envelope := perform(t, service.Handler(), http.MethodGet, path, "seller-a", "", nil)
	if owner.Code != http.StatusOK {
		t.Fatalf("owner get = %d %s", owner.Code, owner.Body.String())
	}
	var data struct {
		Withdrawal Withdrawal `json:"withdrawal"`
	}
	if err := json.Unmarshal(envelope.Data, &data); err != nil || data.Withdrawal.WithdrawalID != withdrawal.WithdrawalID {
		t.Fatalf("owner response=%s err=%v", owner.Body.String(), err)
	}
	other, _ := perform(t, service.Handler(), http.MethodGet, path, "seller-b", "", nil)
	if other.Code != http.StatusNotFound {
		t.Fatalf("cross-owner get = %d %s", other.Code, other.Body.String())
	}
}

func TestWithdrawalFailsClosedWhenOnlyAccountBindingIsConfigured(t *testing.T) {
	service := testService(t)
	service.SetPayoutGateway(fakePayoutGateway{})

	response, _ := perform(t, service.Handler(), http.MethodPost, "/api/v1/wallet/withdrawals", "seller-a", "withdraw-disabled-1", map[string]any{
		"amount_fen": 100,
	})
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("withdrawal with binding-only gateway = %d %s", response.Code, response.Body.String())
	}
	var count int64
	if err := service.store.db.Model(&withdrawalRow{}).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("disabled withdrawal persisted %d records", count)
	}
}
