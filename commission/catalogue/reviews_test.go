package catalogue

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"testing"

	orderapi "eigenflux_server/kitex_gen/eigenflux/order"
)

func TestOrderReviewsAndStatisticsRPC(t *testing.T) {
	service := testService(t)
	h := service.Handler()

	// Create and publish a 0-CNY non-material Commission so we can test completion, review, and OrderService RPC.
	in := validInput("Zero-CNY Reviewable Audit")
	in.RequiresMaterials = false
	in.PriceFen = 0
	_, createEnv := perform(t, h, http.MethodPost, "/api/v1/commissions", "seller-a", "rev-create-1", in)
	var created struct {
		Commission OwnedCommission `json:"commission"`
	}
	if err := json.Unmarshal(createEnv.Data, &created); err != nil {
		t.Fatal(err)
	}
	commissionID := created.Commission.Definition.CommissionID

	_, pubEnv := perform(t, h, http.MethodPost, "/api/v1/commissions/"+strconv.FormatInt(commissionID, 10)+"/publish", "seller-a", "rev-pub-1", map[string]any{"expected_draft_version": 1})
	var pub PublishResult
	if err := json.Unmarshal(pubEnv.Data, &pub); err != nil {
		t.Fatal(err)
	}
	performAdmin(t, h, http.MethodPost, "/internal/v1/moderations/"+strconv.FormatInt(pub.Moderation.ID, 10)+"/resolve", map[string]any{
		"decision": "pass", "reviewer": "operator", "reason": "ok",
	})

	// Initial statistics before any order.
	rpc := &RPCService{Store: service.store}
	initialStats, err := rpc.GetCommissionStatistics(context.Background(), &orderapi.GetCommissionStatisticsReq{CommissionId: commissionID})
	if err != nil || initialStats.BaseResp.Code != 0 || initialStats.Statistics.CommissionId != commissionID || initialStats.Statistics.CompletedCount != 0 {
		t.Fatalf("unexpected initial stats: %+v err=%v", initialStats, err)
	}

	// Create order as seller-b (buyer = 42), accept (0-CNY -> in_progress), seed output entry, deliver, validate, complete.
	order, err := service.store.CreateOrder(context.Background(), 42, commissionID, "imp-1", "ord-create-1")
	if err != nil {
		t.Fatal(err)
	}
	order, err = service.store.TransitionOrder(context.Background(), 41, order.OrderID, order.Version, "accept", "", "ord-accept-1")
	if err != nil || order.State != "in_progress" {
		t.Fatalf("order=%+v err=%v", order, err)
	}
	// Seed a confirmed output snapshot entry for delivery.
	if err := service.store.db.Create(&workspaceSnapshotEntryRow{
		SnapshotID: order.CurrentSnapshotID, LogicalPath: "outputs/report.md",
		ObjectID: 9001, FileRole: "output", ByteSize: 128, SHA256: "0000000000000000000000000000000000000000000000000000000000000000",
	}).Error; err != nil {
		t.Fatal(err)
	}
	order, err = service.store.DeliverOrder(context.Background(), 41, order.OrderID, order.Version, "ord-deliver-1")
	if err != nil || order.State != "validating" {
		t.Fatalf("deliver=%+v err=%v", order, err)
	}
	order, err = service.store.ResolveDeliveryValidation(context.Background(), order.OrderID, "pass", "")
	if err != nil || order.State != "awaiting_buyer_confirmation" {
		t.Fatalf("validate=%+v err=%v", order, err)
	}
	order, err = service.store.CompleteOrder(context.Background(), 42, order.OrderID, order.Version, "ord-complete-1")
	if err != nil || order.State != "completed" {
		t.Fatalf("complete=%+v err=%v", order, err)
	}

	// GET /api/v1/orders/{id}/review before submission -> not_submitted.
	getBeforeResp, getBeforeEnv := perform(t, h, http.MethodGet, "/api/v1/orders/"+strconv.FormatInt(order.OrderID, 10)+"/review", "seller-b", "", nil)
	if getBeforeResp.StatusCode != http.StatusOK {
		t.Fatalf("get review status=%d", getBeforeResp.StatusCode)
	}
	var beforeData struct {
		Review       *OrderReview `json:"review"`
		ReviewStatus string       `json:"review_status"`
	}
	if err := json.Unmarshal(getBeforeEnv.Data, &beforeData); err != nil || beforeData.ReviewStatus != "not_submitted" || beforeData.Review != nil {
		t.Fatalf("unexpected before review: %+v err=%v", beforeData, err)
	}

	// POST /api/v1/orders/{id}/review as buyer (seller-b).
	postResp, _ := perform(t, h, http.MethodPost, "/api/v1/orders/"+strconv.FormatInt(order.OrderID, 10)+"/review", "seller-b", "rev-submit-1", map[string]any{
		"score": 5, "text": "Accurate summary and clear audit recommendations.",
	})
	if postResp.StatusCode != http.StatusCreated {
		t.Fatalf("submit review status=%d", postResp.StatusCode)
	}

	// List reviews via GET /api/v1/commissions/{id}/reviews and check OrderService statistics RPC.
	listResp, listEnv := perform(t, h, http.MethodGet, "/api/v1/commissions/"+strconv.FormatInt(commissionID, 10)+"/reviews", "outsider", "", nil)
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("list reviews status=%d", listResp.StatusCode)
	}
	var listData struct {
		Reviews []OrderReview `json:"reviews"`
	}
	if err := json.Unmarshal(listEnv.Data, &listData); err != nil || len(listData.Reviews) != 1 || listData.Reviews[0].Score != 5 {
		t.Fatalf("unexpected reviews list: %+v err=%v", listData, err)
	}

	batchStats, err := rpc.BatchGetCommissionStatistics(context.Background(), &orderapi.BatchGetCommissionStatisticsReq{CommissionIds: []int64{commissionID}})
	if err != nil || batchStats.BaseResp.Code != 0 || len(batchStats.Statistics) != 1 {
		t.Fatalf("unexpected batch stats: %+v err=%v", batchStats, err)
	}
	st := batchStats.Statistics[0]
	if st.CompletedCount != 1 || st.CompletionRateBps != 10000 || !st.HasRating || st.AverageRatingMilli != 5000 || st.StatisticsVersion <= 0 {
		t.Fatalf("unexpected aggregated statistics: %+v", st)
	}
}
