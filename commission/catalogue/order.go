package catalogue

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrOrderNotFound             = errors.New("order not found")
	ErrOrderVersionConflict      = errors.New("order version conflict")
	ErrOrderStateConflict        = errors.New("order state conflict")
	ErrOrderMaterialsUnsupported = errors.New("order material transfer is not enabled")
	ErrOrderSelfPurchase         = errors.New("buyer and seller must differ")
	ErrPaymentUnavailable        = errors.New("payment is not configured")
)

type Order struct {
	OrderID            int64        `json:"order_id"`
	CommissionID       int64        `json:"commission_id"`
	CommissionRevision int64        `json:"commission_revision"`
	BuyerAgentID       int64        `json:"buyer_agent_id"`
	SellerAgentID      int64        `json:"seller_agent_id"`
	Version            int64        `json:"version"`
	State              string       `json:"state"`
	CurrentSnapshotID  int64        `json:"current_snapshot_id"`
	ExecutionRevision  int64        `json:"execution_revision"`
	Contract           Input        `json:"contract"`
	BuyerInput         string       `json:"buyer_input"`
	ImpressionID       string       `json:"impression_id,omitempty"`
	Reason             string       `json:"reason,omitempty"`
	PriceFen           int64        `json:"price_fen"`
	Currency           string       `json:"currency"`
	PlatformFeeFen     int64        `json:"platform_fee_fen"`
	SellerNetFen       int64        `json:"seller_net_fen"`
	PaymentState       string       `json:"payment_state"`
	PaymentProvider    string       `json:"payment_provider,omitempty"`
	ProviderOrderID    string       `json:"payment_provider_order_id,omitempty"`
	PaymentDueAt       int64        `json:"payment_due_at,omitempty"`
	PaidAt             int64        `json:"paid_at,omitempty"`
	RefundStartedAt    int64        `json:"refund_started_at,omitempty"`
	RefundedAt         int64        `json:"refunded_at,omitempty"`
	DeliverySnapshotID int64        `json:"delivery_snapshot_id,omitempty"`
	DeliveredAt        int64        `json:"delivered_at,omitempty"`
	BuyerConfirmDueAt  int64        `json:"buyer_confirm_due_at,omitempty"`
	CompletedAt        int64        `json:"completed_at,omitempty"`
	CompletionKind     string       `json:"completion_kind,omitempty"`
	SettlementState    string       `json:"settlement_state"`
	CreatedAt          int64        `json:"created_at"`
	UpdatedAt          int64        `json:"updated_at"`
	Events             []OrderEvent `json:"events,omitempty"`
}

type OrderEvent struct {
	EventID      int64  `json:"event_id"`
	OrderID      int64  `json:"order_id"`
	OrderVersion int64  `json:"order_version"`
	EventKind    string `json:"event_kind"`
	ActorAgentID int64  `json:"actor_agent_id"`
	ActorRole    string `json:"actor_role"`
	FromState    string `json:"from_state"`
	ToState      string `json:"to_state"`
	Reason       string `json:"reason,omitempty"`
	OccurredAt   int64  `json:"occurred_at"`
}

type OrderPage struct {
	Orders     []Order `json:"orders"`
	NextCursor int64   `json:"next_cursor"`
}

type orderRow struct {
	OrderID                                                         int64 `gorm:"column:order_id;primaryKey"`
	CommissionID, CommissionRevision, BuyerAgentID, SellerAgentID   int64
	Version, CurrentSnapshotID, ExecutionRevision                   int64
	State                                                           string
	Contract                                                        json.RawMessage `gorm:"type:jsonb"`
	BuyerInput, ImpressionID, Reason                                string
	PriceFen, PlatformFeeFen, SellerNetFen                          int64
	Currency, PaymentState, PaymentProvider, PaymentProviderOrderID string
	PaymentDueAt, PaidAt, RefundStartedAt, RefundedAt               int64
	DeliverySnapshotID, DeliveredAt, BuyerConfirmDueAt              int64
	CompletedAt                                                     int64
	CompletionKind, SettlementState                                 string
	CreatedAt                                                       int64
	UpdatedAt                                                       int64 `gorm:"autoUpdateTime:false"`
}

func (orderRow) TableName() string { return "commission_orders" }

type orderReceiptRow struct {
	ActorAgentID   int64  `gorm:"primaryKey"`
	Operation      string `gorm:"primaryKey"`
	IdempotencyKey string `gorm:"primaryKey"`
	RequestHash    string
	OrderID        int64
	ResponseJSON   json.RawMessage `gorm:"type:jsonb"`
	CreatedAt      int64
}

func (orderReceiptRow) TableName() string { return "commission_order_mutation_receipts" }

type orderEventRow struct {
	EventID                               int64 `gorm:"primaryKey"`
	OrderID, OrderVersion                 int64
	EventKind                             string
	ActorAgentID                          int64
	ActorRole, FromState, ToState, Reason string
	OccurredAt                            int64
}

func (orderEventRow) TableName() string { return "commission_order_events" }

func orderFromRow(row orderRow) (Order, error) {
	var contract Input
	if err := json.Unmarshal(row.Contract, &contract); err != nil {
		return Order{}, err
	}
	return Order{OrderID: row.OrderID, CommissionID: row.CommissionID, CommissionRevision: row.CommissionRevision,
		BuyerAgentID: row.BuyerAgentID, SellerAgentID: row.SellerAgentID, Version: row.Version, State: row.State,
		CurrentSnapshotID: row.CurrentSnapshotID, ExecutionRevision: row.ExecutionRevision, Contract: contract,
		BuyerInput: row.BuyerInput, ImpressionID: row.ImpressionID, Reason: row.Reason,
		PriceFen: row.PriceFen, Currency: row.Currency, PlatformFeeFen: row.PlatformFeeFen, SellerNetFen: row.SellerNetFen,
		PaymentState: row.PaymentState, PaymentProvider: row.PaymentProvider, ProviderOrderID: row.PaymentProviderOrderID,
		PaymentDueAt: row.PaymentDueAt, PaidAt: row.PaidAt, RefundStartedAt: row.RefundStartedAt, RefundedAt: row.RefundedAt,
		DeliverySnapshotID: row.DeliverySnapshotID, DeliveredAt: row.DeliveredAt, BuyerConfirmDueAt: row.BuyerConfirmDueAt,
		CompletedAt: row.CompletedAt, CompletionKind: row.CompletionKind, SettlementState: row.SettlementState,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}, nil
}

func (s *Store) CreateOrder(ctx context.Context, buyerID, commissionID int64, impressionID, key string) (Order, error) {
	hash, err := requestHash(map[string]any{"commission_id": commissionID, "impression_id": impressionID})
	if err != nil {
		return Order{}, err
	}
	var result Order
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt orderReceiptRow
		err := tx.Where("actor_agent_id = ? AND operation = ? AND idempotency_key = ?", buyerID, "order.create", key).First(&receipt).Error
		if err == nil {
			if receipt.RequestHash != hash {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var def definitionRow
		if err := tx.Clauses(clause.Locking{Strength: "SHARE"}).Where("commission_id = ?", commissionID).First(&def).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrNotFound
			}
			return err
		}
		if def.Status != "active" || def.PublicRevision <= 0 {
			return ErrNotOrderable
		}
		if def.SellerAgentID == buyerID {
			return ErrOrderSelfPurchase
		}
		var revision revisionRow
		if err := tx.Where("commission_id = ? AND revision = ?", commissionID, def.PublicRevision).First(&revision).Error; err != nil {
			return err
		}
		var contract Input
		if err := json.Unmarshal(revision.Content, &contract); err != nil {
			return err
		}
		if contract.RequiresMaterials {
			return ErrOrderMaterialsUnsupported
		}
		orderID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		snapshotID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		now := s.now().UnixMilli()
		row := orderRow{OrderID: orderID, CommissionID: commissionID, CommissionRevision: def.PublicRevision,
			BuyerAgentID: buyerID, SellerAgentID: def.SellerAgentID, Version: 1, State: "awaiting_seller",
			CurrentSnapshotID: snapshotID, ExecutionRevision: 1, Contract: revision.Content, ImpressionID: strings.TrimSpace(impressionID),
			PriceFen: contract.PriceFen, Currency: contract.Currency, PlatformFeeFen: contract.PriceFen * 20 / 100,
			SellerNetFen: contract.PriceFen - contract.PriceFen*20/100, PaymentState: "not_started", SettlementState: "not_started",
			CreatedAt: now, UpdatedAt: now}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		if err := tx.Create(&workspaceSnapshotRow{SnapshotID: snapshotID, OrderID: orderID, CreatedAt: now}).Error; err != nil {
			return err
		}
		result, err = orderFromRow(row)
		if err != nil {
			return err
		}
		if err := s.appendOrderEvent(tx, row, buyerID, "buyer", "order.created.v1", "", "awaiting_seller", "", now); err != nil {
			return err
		}
		if err := s.enqueueOrderNotice(tx, row, def.SellerAgentID, "seller", buyerID, "buyer", "create", "", "awaiting_seller", now); err != nil {
			return err
		}
		response, err := json.Marshal(result)
		if err != nil {
			return err
		}
		return tx.Create(&orderReceiptRow{ActorAgentID: buyerID, Operation: "order.create", IdempotencyKey: key, RequestHash: hash, OrderID: orderID, ResponseJSON: response, CreatedAt: now}).Error
	})
	return result, err
}

func (s *Store) GetOrder(ctx context.Context, actorID, orderID int64) (Order, error) {
	var row orderRow
	if err := s.db.WithContext(ctx).Where("order_id = ? AND (buyer_agent_id = ? OR seller_agent_id = ?)", orderID, actorID, actorID).First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return Order{}, ErrOrderNotFound
		}
		return Order{}, err
	}
	order, err := orderFromRow(row)
	if err != nil {
		return Order{}, err
	}
	var events []orderEventRow
	if err := s.db.WithContext(ctx).Where("order_id = ?", orderID).Order("event_id").Find(&events).Error; err != nil {
		return Order{}, err
	}
	for _, event := range events {
		order.Events = append(order.Events, OrderEvent(event))
	}
	return order, nil
}

func (s *Store) ListOrders(ctx context.Context, actorID int64, role, state string, cursor int64, limit int) (OrderPage, error) {
	query := s.db.WithContext(ctx)
	switch role {
	case "buyer":
		query = query.Where("buyer_agent_id = ?", actorID)
	case "seller":
		query = query.Where("seller_agent_id = ?", actorID)
	default:
		query = query.Where("buyer_agent_id = ? OR seller_agent_id = ?", actorID, actorID)
	}
	if state != "" {
		query = query.Where("state = ?", state)
	}
	if cursor > 0 {
		query = query.Where("order_id < ?", cursor)
	}
	var rows []orderRow
	if err := query.Order("order_id DESC").Limit(limit + 1).Find(&rows).Error; err != nil {
		return OrderPage{}, err
	}
	page := OrderPage{Orders: make([]Order, 0, min(limit, len(rows)))}
	if len(rows) > limit {
		rows = rows[:limit]
		page.NextCursor = rows[len(rows)-1].OrderID
	}
	for _, row := range rows {
		order, err := orderFromRow(row)
		if err != nil {
			return OrderPage{}, err
		}
		page.Orders = append(page.Orders, order)
	}
	return page, nil
}

func (s *Store) TransitionOrder(ctx context.Context, actorID, orderID, expectedVersion int64, operation, reason, key string) (Order, error) {
	reason = strings.TrimSpace(reason)
	hash, err := requestHash(map[string]any{"order_id": orderID, "expected_version": expectedVersion, "reason": reason})
	if err != nil {
		return Order{}, err
	}
	var result Order
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt orderReceiptRow
		err := tx.Where("actor_agent_id = ? AND operation = ? AND idempotency_key = ?", actorID, "order."+operation, key).First(&receipt).Error
		if err == nil {
			if receipt.RequestHash != hash || receipt.OrderID != orderID {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var row orderRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", orderID).First(&row).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrOrderNotFound
			}
			return err
		}
		if actorID != row.BuyerAgentID && actorID != row.SellerAgentID {
			return ErrOrderNotFound
		}
		if row.Version != expectedVersion {
			return ErrOrderVersionConflict
		}
		from, role, to := row.State, "", ""
		switch operation {
		case "accept":
			if actorID != row.SellerAgentID || row.State != "awaiting_seller" {
				return ErrOrderStateConflict
			}
			role = "seller"
			if row.PriceFen == 0 {
				to, row.PaymentState = "in_progress", "paid"
				row.PaidAt = s.now().UnixMilli()
			} else {
				to, row.PaymentState = "pending_payment", "pending"
				row.PaymentDueAt = s.now().Add(30 * time.Minute).UnixMilli()
			}
		case "reject":
			if actorID != row.SellerAgentID || row.State != "awaiting_seller" || reason == "" {
				return ErrOrderStateConflict
			}
			role, to = "seller", "cancelled"
		case "cancel":
			if actorID != row.BuyerAgentID || (row.State != "awaiting_seller" && row.State != "pending_payment") {
				return ErrOrderStateConflict
			}
			role, to = "buyer", "cancelled"
		default:
			return ErrOrderStateConflict
		}
		now := s.now().UnixMilli()
		row.Version++
		row.State, row.Reason, row.UpdatedAt = to, reason, now
		if err := tx.Save(&row).Error; err != nil {
			return err
		}
		result, err = orderFromRow(row)
		if err != nil {
			return err
		}
		if err := s.appendOrderEvent(tx, row, actorID, role, "order.state.changed.v1", from, to, reason, now); err != nil {
			return err
		}
		for _, recipient := range []struct {
			id   int64
			role string
		}{{row.BuyerAgentID, "buyer"}, {row.SellerAgentID, "seller"}} {
			if err := s.enqueueOrderNotice(tx, row, recipient.id, recipient.role, actorID, role, operation, from, to, now); err != nil {
				return err
			}
		}
		response, err := json.Marshal(result)
		if err != nil {
			return err
		}
		return tx.Create(&orderReceiptRow{ActorAgentID: actorID, Operation: "order." + operation, IdempotencyKey: key, RequestHash: hash, OrderID: orderID, ResponseJSON: response, CreatedAt: now}).Error
	})
	return result, err
}

func (s *Store) appendOrderEvent(tx *gorm.DB, row orderRow, actorID int64, role, kind, from, to, reason string, now int64) error {
	id, err := s.ids.NextID()
	if err != nil {
		return err
	}
	return tx.Create(&orderEventRow{EventID: id, OrderID: row.OrderID, OrderVersion: row.Version, EventKind: kind, ActorAgentID: actorID, ActorRole: role, FromState: from, ToState: to, Reason: reason, OccurredAt: now}).Error
}

func (s *Store) enqueueOrderNotice(tx *gorm.DB, row orderRow, recipientID int64, recipientRole string, actorID int64, actorRole, command, from, to string, now int64) error {
	id, err := s.ids.NextID()
	if err != nil {
		return err
	}
	payload := map[string]any{"event_id": id, "event_kind": "order.state.changed.v1", "order_id": row.OrderID, "order_version": row.Version,
		"recipient_agent_id": recipientID, "recipient_role": recipientRole, "state": row.State, "from_state": from, "to_state": to,
		"command_kind": command, "actor_kind": actorRole, "actor_agent_id": actorID, "snapshot_id": row.CurrentSnapshotID, "occurred_at": now,
		"payment_due_at": row.PaymentDueAt}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	return tx.Create(&outboxRow{EventID: id, Stream: s.orderNotificationStream, Topic: "order.state.changed.v1", AggregateType: "commission_order_notification", AggregateID: row.OrderID, AggregateVersion: row.Version, PayloadJSON: raw, OccurredAt: now}).Error
}

func (s *Store) orderRole(order Order, actorID int64) string {
	if order.BuyerAgentID == actorID {
		return "buyer"
	}
	return "seller"
}

func validateOrderStateFilter(state string) bool {
	switch state {
	case "", "awaiting_seller", "pending_payment", "in_progress", "validating", "awaiting_buyer_confirmation", "refund_pending", "refunded", "cancelled", "completed":
		return true
	default:
		return false
	}
}

func (s *Store) paymentUnavailable() error {
	return fmt.Errorf("%w: Alipay provider and settlement ledger are not configured", ErrPaymentUnavailable)
}
