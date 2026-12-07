package catalogue

import (
	"context"
	"encoding/json"
	"log"
	"strconv"
	"strings"
	"time"
)

type StreamPublisher func(context.Context, string, map[string]interface{}) (string, error)

// RunOutbox keeps publication transactional: state changes commit with a durable
// event first, then this loop retries delivery to Redis until it is acknowledged.
func (s *Store) RunOutbox(ctx context.Context, publish StreamPublisher) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		s.dispatchOutboxBatch(ctx, publish)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Store) dispatchOutboxBatch(ctx context.Context, publish StreamPublisher) {
	rows, err := s.PendingOutbox(ctx, 100)
	if err != nil {
		log.Printf("Commission outbox read failed: %v", err)
		return
	}
	for _, row := range rows {
		values := map[string]interface{}{
			"event_id":          strconv.FormatInt(row.EventID, 10),
			"schema_version":    "1",
			"topic":             row.Topic,
			"aggregate_type":    row.AggregateType,
			"aggregate_id":      strconv.FormatInt(row.AggregateID, 10),
			"aggregate_version": strconv.FormatInt(row.AggregateVersion, 10),
			"occurred_at":       strconv.FormatInt(row.OccurredAt, 10),
			"payload_json":      string(row.PayloadJSON),
		}
		if row.AggregateType == "commission_order_notification" {
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(row.PayloadJSON, &fields); err != nil {
				_ = s.MarkOutboxFailed(ctx, row.EventID, err)
				break
			}
			read := func(name string) string {
				return string(fields[name])
			}
			eventKind := strings.Trim(read("event_kind"), "\"")
			recipientID := read("recipient_agent_id")
			orderID, orderVersion, occurredAt := read("order_id"), read("order_version"), read("occurred_at")
			values["outbox_id"], values["event_kind"] = strconv.FormatInt(row.EventID, 10), eventKind
			values["order_id"], values["order_version"], values["recipient_agent_id"], values["occurred_at"] = orderID, orderVersion, recipientID, occurredAt
			values["dedupe_key"] = "order:" + orderID + ":version:" + orderVersion + ":recipient:" + recipientID + ":event:" + eventKind
		}
		if _, err := publish(ctx, row.Stream, values); err != nil {
			if markErr := s.MarkOutboxFailed(ctx, row.EventID, err); markErr != nil {
				log.Printf("Commission outbox failure receipt failed for %d: %v", row.EventID, markErr)
			}
			break
		}
		if err := s.MarkOutboxPublished(ctx, row.EventID, time.Now().UnixMilli()); err != nil {
			log.Printf("Commission outbox publish receipt failed for %d: %v", row.EventID, err)
		}
	}
}
