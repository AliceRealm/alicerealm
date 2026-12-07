package catalogue

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"testing"

	api "eigenflux_server/kitex_gen/eigenflux/commission"
	"eigenflux_server/pkg/notificationpayload"
)

func approvedCommission(t *testing.T, service *HTTPService) (string, PublishResult) {
	t.Helper()
	handler := service.Handler()
	_, createdEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions", "seller-a", "projection-create", map[string]any{"input": validInput("Projection service")})
	created := commissionFrom(t, createdEnvelope)
	id := strconv.FormatInt(created.Definition.CommissionID, 10)
	_, publishEnvelope := perform(t, handler, http.MethodPost, "/api/v1/commissions/"+id+"/publish", "seller-a", "projection-publish", map[string]any{"expected_draft_version": 1})
	var submission PublishResult
	if err := json.Unmarshal(publishEnvelope.Data, &submission); err != nil {
		t.Fatal(err)
	}
	approved, _ := performAdmin(t, handler, http.MethodPost, "/internal/v1/moderations/"+strconv.FormatInt(submission.Moderation.ID, 10)+"/resolve", map[string]any{"decision": "pass", "reviewer": "operator", "reason": "Approved for projection."})
	if approved.Code != http.StatusOK {
		t.Fatalf("approve = %d %s", approved.Code, approved.Body.String())
	}
	return id, submission
}

func TestPublishedSnapshotUsesFrozenRevisionAndOfflineTombstoneState(t *testing.T) {
	service := testService(t)
	idText, _ := approvedCommission(t, service)
	id, _ := strconv.ParseInt(idText, 10, 64)
	rpc := &RPCService{Store: service.store}
	response, err := rpc.GetIndexSnapshot(context.Background(), &api.GetIndexSnapshotReq{CommissionId: id})
	if err != nil || response.BaseResp.Code != 0 || response.Snapshot.Definition.Status != "active" || response.Snapshot.Definition.Version != 1 || response.Snapshot.Revision.Content.Title != "Projection service" {
		t.Fatalf("active snapshot = %#v err=%v", response, err)
	}
	page, err := rpc.ListActiveIndexSnapshots(context.Background(), &api.ListActiveIndexSnapshotsReq{Limit: 20})
	if err != nil || page.BaseResp.Code != 0 || len(page.Snapshots) != 1 {
		t.Fatalf("active page = %#v err=%v", page, err)
	}

	offline, _ := perform(t, service.Handler(), http.MethodPost, "/api/v1/commissions/"+idText+"/offline", "seller-a", "projection-offline", nil)
	if offline.Code != http.StatusOK {
		t.Fatalf("offline = %d %s", offline.Code, offline.Body.String())
	}
	response, err = rpc.GetIndexSnapshot(context.Background(), &api.GetIndexSnapshotReq{CommissionId: id})
	if err != nil || response.BaseResp.Code != 0 || response.Snapshot.Definition.Status != "offline" || response.Snapshot.Revision.Content.Title != "Projection service" {
		t.Fatalf("offline snapshot = %#v err=%v", response, err)
	}
	page, err = rpc.ListActiveIndexSnapshots(context.Background(), &api.ListActiveIndexSnapshotsReq{Limit: 20})
	if err != nil || page.BaseResp.Code != 0 || len(page.Snapshots) != 0 {
		t.Fatalf("offline remained in active page = %#v err=%v", page, err)
	}
}

func TestTransactionalOutboxPublishesModerationAndCatalogueEnvelopes(t *testing.T) {
	service := testService(t)
	_, submission := approvedCommission(t, service)
	var events []map[string]interface{}
	service.store.dispatchOutboxBatch(context.Background(), func(_ context.Context, stream string, values map[string]interface{}) (string, error) {
		copy := make(map[string]interface{}, len(values)+1)
		for key, value := range values {
			copy[key] = value
		}
		copy["stream"] = stream
		events = append(events, copy)
		return strconv.Itoa(len(events)), nil
	})
	if len(events) != 3 {
		t.Fatalf("events = %#v", events)
	}
	if events[0]["topic"] != notificationpayload.CommissionModerationTopic || events[1]["topic"] != commissionPublishedTopic || events[2]["topic"] != notificationpayload.CommissionModerationTopic {
		t.Fatalf("event order/topics = %#v", events)
	}
	if events[1]["aggregate_id"] != strconv.FormatInt(submission.CommissionID, 10) || events[1]["aggregate_version"] != "1" || events[1]["schema_version"] != "1" {
		t.Fatalf("published envelope = %#v", events[1])
	}
	payload, err := notificationpayload.ParseCommissionModeration(events[2]["payload_json"].(string))
	if err != nil || payload.Status != "published" || payload.Decision != "pass" || payload.NotificationVersion != 2 {
		t.Fatalf("moderation payload = %#v err=%v", payload, err)
	}
	pending, err := service.store.PendingOutbox(context.Background(), 10)
	if err != nil || len(pending) != 0 {
		t.Fatalf("pending = %#v err=%v", pending, err)
	}
}
