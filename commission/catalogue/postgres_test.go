package catalogue

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func postgresTestService(t *testing.T) *HTTPService {
	t.Helper()
	dsn := os.Getenv("COMMISSION_TEST_PG_DSN")
	if dsn == "" {
		t.Skip("COMMISSION_TEST_PG_DSN required (migrated isolated loopback PostgreSQL)")
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Host != "127.0.0.1" && cfg.Host != "localhost" && cfg.Host != "::1" {
		t.Fatal("Commission PostgreSQL acceptance requires a loopback database")
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	tx := db.Begin()
	if tx.Error != nil {
		t.Fatal(tx.Error)
	}
	t.Cleanup(func() {
		if err := tx.Rollback().Error; err != nil && !strings.Contains(err.Error(), "already been committed or rolled back") {
			t.Errorf("rollback Commission PostgreSQL acceptance transaction: %v", err)
		}
	})

	seed := time.Now().UnixNano()
	service := NewHTTPService(NewStore(tx, &sequenceIDs{next: seed}), tokenAuth{
		"postgres-seller": seed + 1,
		"postgres-buyer":  seed + 2,
	})
	service.SetAdminToken("postgres-operator")
	return service
}

// TestPostgresZeroPriceLifecycle proves that the migrated PostgreSQL schema and
// the catalogue store agree on the provider-independent acceptance path. The
// transaction is always rolled back, so the test does not retain Orders,
// Wallet rows, receipts, audit events, or outbox messages.
func TestPostgresZeroPriceLifecycle(t *testing.T) {
	service := postgresTestService(t)
	handler := service.Handler()
	input := validInput("PostgreSQL zero-price acceptance")
	input.RequiresMaterials = false
	input.PriceFen = 0

	createdResponse, createdEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions", "postgres-seller", "pg-create", map[string]any{"input": input})
	created := commissionFrom(t, createdEnvelope)
	if createdResponse.Code != http.StatusCreated {
		t.Fatalf("create = %d %s", createdResponse.Code, createdResponse.Body.String())
	}
	commissionID := strconv.FormatInt(created.Definition.CommissionID, 10)

	publishedResponse, publishedEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions/"+commissionID+"/publish", "postgres-seller", "pg-publish", map[string]any{"expected_draft_version": 1})
	var submission PublishResult
	if publishedResponse.Code != http.StatusAccepted || json.Unmarshal(publishedEnvelope.Data, &submission) != nil {
		t.Fatalf("publish = %d %s", publishedResponse.Code, publishedResponse.Body.String())
	}
	approved, _ := perform(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer postgres-operator")
		handler.ServeHTTP(w, r)
	}), http.MethodPost, "/internal/v1/moderations/"+strconv.FormatInt(submission.Moderation.ID, 10)+"/resolve", "", "", map[string]any{
		"decision": "pass", "reviewer": "postgres-acceptance", "reason": "isolated database acceptance",
	})
	if approved.Code != http.StatusOK {
		t.Fatalf("approve = %d %s", approved.Code, approved.Body.String())
	}

	orderResponse, orderEnvelope := perform(t, handler, http.MethodPost, "/api/v1/orders", "postgres-buyer", "pg-order", map[string]any{"commission_id": created.Definition.CommissionID})
	order := orderFrom(t, orderEnvelope)
	if orderResponse.Code != http.StatusCreated || order.State != "awaiting_seller" {
		t.Fatalf("order = %d %#v", orderResponse.Code, order)
	}
	orderPath := "/api/v1/orders/" + strconv.FormatInt(order.OrderID, 10)
	acceptedResponse, acceptedEnvelope := perform(t, handler, http.MethodPost, orderPath+"/accept", "postgres-seller", "pg-accept", map[string]any{"expected_version": order.Version})
	accepted := orderFrom(t, acceptedEnvelope)
	if acceptedResponse.Code != http.StatusOK || accepted.State != "in_progress" || accepted.PaymentState != "paid" || accepted.PriceFen != 0 {
		t.Fatalf("accept = %d %#v", acceptedResponse.Code, accepted)
	}

	now := service.store.now().UnixMilli()
	objectID, err := service.store.ids.NextID()
	if err != nil {
		t.Fatal(err)
	}
	if err := service.store.db.Create(&workspaceObjectRow{
		ObjectID: objectID, OrderID: &order.OrderID, UploaderAgentID: order.SellerAgentID,
		FileRole: "output", LogicalPath: "outputs/report.txt", ObjectKey: "postgres-acceptance/report",
		SHA256: strings.Repeat("a", 64), Status: "confirmed", ByteSize: 1, CreatedAt: now, ConfirmedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := service.store.db.Create(&workspaceSnapshotEntryRow{SnapshotID: accepted.CurrentSnapshotID, LogicalPath: "outputs/report.txt", ObjectID: objectID, FileRole: "output"}).Error; err != nil {
		t.Fatal(err)
	}

	deliveredResponse, deliveredEnvelope := perform(t, handler, http.MethodPost, orderPath+"/deliver", "postgres-seller", "pg-deliver", map[string]any{"expected_version": accepted.Version})
	delivered := orderFrom(t, deliveredEnvelope)
	if deliveredResponse.Code != http.StatusOK || delivered.State != "validating" {
		t.Fatalf("deliver = %d %#v", deliveredResponse.Code, delivered)
	}
	validated, err := service.store.ResolveDeliveryValidation(context.Background(), order.OrderID, "pass", "")
	if err != nil || validated.State != "awaiting_buyer_confirmation" {
		t.Fatalf("validate = %#v err=%v", validated, err)
	}
	completedResponse, completedEnvelope := perform(t, handler, http.MethodPost, orderPath+"/complete", "postgres-buyer", "pg-complete", map[string]any{"expected_version": validated.Version})
	completed := orderFrom(t, completedEnvelope)
	if completedResponse.Code != http.StatusOK || completed.State != "completed" || completed.SettlementState != "unmatured" {
		t.Fatalf("complete = %d %#v", completedResponse.Code, completed)
	}

	var events, credits int64
	if err := service.store.db.Model(&orderEventRow{}).Where("order_id = ?", order.OrderID).Count(&events).Error; err != nil {
		t.Fatal(err)
	}
	if err := service.store.db.Model(&walletCreditRow{}).Where("order_id = ?", order.OrderID).Count(&credits).Error; err != nil {
		t.Fatal(err)
	}
	if events != 5 || credits != 1 {
		t.Fatalf("durable lifecycle evidence: events=%d credits=%d", events, credits)
	}
}
