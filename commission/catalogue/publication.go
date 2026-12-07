package catalogue

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"eigenflux_server/pkg/notificationpayload"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	commissionPublishedTopic = "commission.published.v1"
	commissionOfflineTopic   = "commission.offline.v1"
)

type moderationRow struct {
	ModerationID        int64           `gorm:"column:moderation_id;primaryKey"`
	CommissionID        int64           `gorm:"column:commission_id"`
	SellerAgentID       int64           `gorm:"column:seller_agent_id"`
	DraftVersion        int64           `gorm:"column:draft_version"`
	DefinitionVersion   int64           `gorm:"column:definition_version"`
	Snapshot            json.RawMessage `gorm:"column:snapshot;type:jsonb"`
	Status              string          `gorm:"column:status"`
	Decision            string          `gorm:"column:decision"`
	Flag                string          `gorm:"column:flag"`
	Field               string          `gorm:"column:field"`
	Reason              string          `gorm:"column:reason"`
	Reviewer            string          `gorm:"column:reviewer"`
	ReviewDecision      string          `gorm:"column:review_decision"`
	ReviewReason        string          `gorm:"column:review_reason"`
	ReviewedAt          int64           `gorm:"column:reviewed_at"`
	NotificationVersion int64           `gorm:"column:notification_version"`
	CreatedAt           int64           `gorm:"column:created_at"`
	UpdatedAt           int64           `gorm:"column:updated_at"`
}

func (moderationRow) TableName() string { return "commission_moderations" }

type revisionRow struct {
	CommissionID       int64           `gorm:"column:commission_id;primaryKey"`
	Revision           int64           `gorm:"column:revision;primaryKey"`
	SourceDraftVersion int64           `gorm:"column:source_draft_version"`
	SellerAgentID      int64           `gorm:"column:seller_agent_id"`
	Content            json.RawMessage `gorm:"column:content;type:jsonb"`
	PublishedAt        int64           `gorm:"column:published_at"`
}

func (revisionRow) TableName() string { return "commission_revisions" }

type outboxRow struct {
	EventID          int64           `gorm:"column:event_id;primaryKey"`
	Stream           string          `gorm:"column:stream"`
	Topic            string          `gorm:"column:topic"`
	AggregateType    string          `gorm:"column:aggregate_type"`
	AggregateID      int64           `gorm:"column:aggregate_id"`
	AggregateVersion int64           `gorm:"column:aggregate_version"`
	PayloadJSON      json.RawMessage `gorm:"column:payload_json;type:jsonb"`
	OccurredAt       int64           `gorm:"column:occurred_at"`
	PublishedAt      int64           `gorm:"column:published_at"`
	PublishAttempts  int             `gorm:"column:publish_attempts"`
	LastError        string          `gorm:"column:last_error"`
}

func (outboxRow) TableName() string { return "commission_outbox" }

type PublishResult struct {
	CommissionID int64      `json:"commission_id"`
	Moderation   Moderation `json:"moderation"`
}

func moderationFromRow(row moderationRow) Moderation {
	return Moderation{
		ID: row.ModerationID, ModerationID: row.ModerationID, CommissionID: row.CommissionID, SellerAgentID: row.SellerAgentID,
		DraftVersion: row.DraftVersion, DefinitionVersion: row.DefinitionVersion,
		Status: row.Status, Decision: row.Decision, Flag: row.Flag, Field: row.Field, Reason: row.Reason,
		Reviewer: row.Reviewer, ReviewDecision: row.ReviewDecision, ReviewReason: row.ReviewReason,
		ReviewedAt: row.ReviewedAt, NotificationVersion: row.NotificationVersion,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
	}
}

func revisionFromRow(row revisionRow) (Revision, error) {
	var input Input
	if err := json.Unmarshal(row.Content, &input); err != nil {
		return Revision{}, err
	}
	return Revision{CommissionID: row.CommissionID, Revision: row.Revision, SourceDraftVersion: row.SourceDraftVersion, SellerAgentID: row.SellerAgentID, Content: input, PublishedAt: row.PublishedAt}, nil
}

func (s *Store) latestModeration(ctx context.Context, commissionID int64) (*Moderation, error) {
	var row moderationRow
	err := s.db.WithContext(ctx).Where("commission_id = ?", commissionID).Order("moderation_id DESC").First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	result := moderationFromRow(row)
	return &result, nil
}

func (s *Store) SubmitForReview(ctx context.Context, sellerID, commissionID, expectedVersion int64, key, stream string) (PublishResult, error) {
	request := struct {
		CommissionID    int64 `json:"commission_id"`
		ExpectedVersion int64 `json:"expected_draft_version"`
	}{commissionID, expectedVersion}
	hash, err := requestHash(request)
	if err != nil {
		return PublishResult{}, err
	}
	var result PublishResult
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt receiptRow
		err := tx.Where("seller_agent_id = ? AND operation = ? AND idempotency_key = ?", sellerID, "commission.publish", key).First(&receipt).Error
		if err == nil {
			if receipt.RequestHash != hash || receipt.CommissionID != commissionID {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}

		var def definitionRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("commission_id = ?", commissionID).First(&def).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrNotFound
			}
			return err
		}
		if def.SellerAgentID != sellerID {
			return ErrForbidden
		}
		if def.DraftVersion != expectedVersion {
			return ErrVersionConflict
		}
		var existing moderationRow
		if err := tx.Where("commission_id = ? AND draft_version = ?", commissionID, expectedVersion).First(&existing).Error; err == nil {
			return ErrModerationExists
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var draft draftRow
		if err := tx.Where("commission_id = ? AND draft_version = ?", commissionID, expectedVersion).First(&draft).Error; err != nil {
			return err
		}
		moderationID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		now := s.now().UnixMilli()
		row := moderationRow{
			ModerationID: moderationID, CommissionID: commissionID, SellerAgentID: sellerID,
			DraftVersion: expectedVersion, DefinitionVersion: expectedVersion, Snapshot: draft.Content,
			Status: "review", Decision: "review", Reason: "Awaiting AliceRealm operator review.",
			NotificationVersion: 1, CreatedAt: now, UpdatedAt: now,
		}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		if err := s.enqueueModeration(tx, row, stream, now); err != nil {
			return err
		}
		result = PublishResult{CommissionID: commissionID, Moderation: moderationFromRow(row)}
		response, err := json.Marshal(result)
		if err != nil {
			return err
		}
		if err := tx.Create(&receiptRow{SellerAgentID: sellerID, Operation: "commission.publish", IdempotencyKey: key, RequestHash: hash, CommissionID: commissionID, ResponseJSON: response, CreatedAt: now}).Error; err != nil {
			return err
		}
		return s.audit(tx, commissionID, sellerID, "moderation_submitted", expectedVersion, now)
	})
	return result, err
}

func (s *Store) ResolveModeration(ctx context.Context, moderationID int64, decision, reviewer, reason, stream string) (ModerationListing, error) {
	reviewer, reason = strings.TrimSpace(reviewer), strings.TrimSpace(reason)
	if moderationID <= 0 || (decision != "pass" && decision != "reject") || reviewer == "" || len(reviewer) > 200 || reason == "" || len(reason) > 8000 {
		return ModerationListing{}, ErrInvalidModeration
	}
	var result ModerationListing
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var row moderationRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("moderation_id = ?", moderationID).First(&row).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrNotFound
			}
			return err
		}
		if row.Status != "review" {
			return ErrModerationNotReview
		}
		var def definitionRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("commission_id = ?", row.CommissionID).First(&def).Error; err != nil {
			return err
		}
		if def.DraftVersion != row.DraftVersion {
			return ErrModerationStale
		}
		now := s.now().UnixMilli()
		row.Reviewer, row.ReviewDecision, row.ReviewReason, row.ReviewedAt = reviewer, decision, reason, now
		row.Reason, row.UpdatedAt, row.NotificationVersion = reason, now, row.NotificationVersion+1
		if decision == "reject" {
			row.Status, row.Decision = "reject", "reject"
		} else {
			nextRevision := def.PublicRevision + 1
			revision := revisionRow{CommissionID: row.CommissionID, Revision: nextRevision, SourceDraftVersion: row.DraftVersion, SellerAgentID: row.SellerAgentID, Content: row.Snapshot, PublishedAt: now}
			if err := tx.Create(&revision).Error; err != nil {
				return err
			}
			updates := map[string]any{"status": "active", "public_revision": nextRevision, "updated_at": now}
			if result := tx.Model(&definitionRow{}).Where("commission_id = ? AND draft_version = ?", row.CommissionID, row.DraftVersion).Updates(updates); result.Error != nil || result.RowsAffected != 1 {
				if result.Error != nil {
					return result.Error
				}
				return ErrModerationStale
			}
			def.Status, def.PublicRevision, def.UpdatedAt = "active", nextRevision, now
			row.Status, row.Decision = "published", "pass"
			if err := s.enqueueCatalogue(tx, stream, commissionPublishedTopic, row.CommissionID, nextRevision, now); err != nil {
				return err
			}
		}
		if err := tx.Save(&row).Error; err != nil {
			return err
		}
		if err := s.enqueueModeration(tx, row, stream, now); err != nil {
			return err
		}
		if err := json.Unmarshal(row.Snapshot, &result.Listing); err != nil {
			return err
		}
		result.Moderation = moderationFromRow(row)
		return s.audit(tx, row.CommissionID, row.SellerAgentID, "moderation_"+row.Status, row.DraftVersion, now)
	})
	return result, err
}

func (s *Store) ListModerations(ctx context.Context, status string, cursor int64, limit int) (ModerationPage, error) {
	query := s.db.WithContext(ctx).Where("status = ?", status).Order("moderation_id DESC").Limit(limit + 1)
	if cursor > 0 {
		query = query.Where("moderation_id < ?", cursor)
	}
	var rows []moderationRow
	if err := query.Find(&rows).Error; err != nil {
		return ModerationPage{}, err
	}
	page := ModerationPage{Items: make([]ModerationListing, 0, min(limit, len(rows)))}
	if len(rows) > limit {
		page.NextCursor = rows[limit-1].ModerationID
		rows = rows[:limit]
	}
	for _, row := range rows {
		var input Input
		if err := json.Unmarshal(row.Snapshot, &input); err != nil {
			return ModerationPage{}, err
		}
		page.Items = append(page.Items, ModerationListing{Moderation: moderationFromRow(row), Listing: input})
	}
	return page, nil
}

func (s *Store) GetOrderable(ctx context.Context, commissionID int64) (OrderableCommission, error) {
	var result OrderableCommission
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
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
		var row revisionRow
		if err := tx.Where("commission_id = ? AND revision = ?", commissionID, def.PublicRevision).First(&row).Error; err != nil {
			return err
		}
		revision, err := revisionFromRow(row)
		if err != nil {
			return err
		}
		result = OrderableCommission{Definition: Definition{CommissionID: def.CommissionID, SellerAgentID: def.SellerAgentID, Status: def.Status, DraftVersion: def.DraftVersion, PublicRevision: def.PublicRevision, CreatedAt: def.CreatedAt, UpdatedAt: def.UpdatedAt}, Revision: revision}
		return nil
	})
	return result, err
}

func (s *Store) Offline(ctx context.Context, sellerID, commissionID int64, key, stream string) (OwnedCommission, error) {
	hash, err := requestHash(struct {
		CommissionID int64 `json:"commission_id"`
	}{commissionID})
	if err != nil {
		return OwnedCommission{}, err
	}
	var result OwnedCommission
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt receiptRow
		err := tx.Where("seller_agent_id = ? AND operation = ? AND idempotency_key = ?", sellerID, "commission.offline", key).First(&receipt).Error
		if err == nil {
			if receipt.RequestHash != hash || receipt.CommissionID != commissionID {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var def definitionRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("commission_id = ?", commissionID).First(&def).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrNotFound
			}
			return err
		}
		if def.SellerAgentID != sellerID {
			return ErrForbidden
		}
		if def.PublicRevision <= 0 {
			return ErrNotOrderable
		}
		now := s.now().UnixMilli()
		if err := tx.Model(&definitionRow{}).Where("commission_id = ?", commissionID).Updates(map[string]any{"status": "offline", "updated_at": now}).Error; err != nil {
			return err
		}
		def.Status, def.UpdatedAt = "offline", now
		var draft draftRow
		if err := tx.Where("commission_id = ? AND draft_version = ?", commissionID, def.DraftVersion).First(&draft).Error; err != nil {
			return err
		}
		result, err = owned(def, draft.Content)
		if err != nil {
			return err
		}
		response, err := json.Marshal(result)
		if err != nil {
			return err
		}
		if err := tx.Create(&receiptRow{SellerAgentID: sellerID, Operation: "commission.offline", IdempotencyKey: key, RequestHash: hash, CommissionID: commissionID, ResponseJSON: response, CreatedAt: now}).Error; err != nil {
			return err
		}
		if err := s.enqueueCatalogue(tx, stream, commissionOfflineTopic, commissionID, def.PublicRevision, now); err != nil {
			return err
		}
		return s.audit(tx, commissionID, sellerID, "commission_offline", def.DraftVersion, now)
	})
	return result, err
}

func (s *Store) markModerationStale(tx *gorm.DB, commissionID, currentDraftVersion int64, stream string, now int64) error {
	var rows []moderationRow
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("commission_id = ? AND draft_version < ? AND status IN ?", commissionID, currentDraftVersion, []string{"pending", "processing", "pass", "review"}).Find(&rows).Error; err != nil {
		return err
	}
	for _, row := range rows {
		row.Status, row.Reason, row.UpdatedAt, row.NotificationVersion = "stale", "The draft changed after this moderation was submitted.", now, row.NotificationVersion+1
		if err := tx.Save(&row).Error; err != nil {
			return err
		}
		if err := s.enqueueModeration(tx, row, stream, now); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) audit(tx *gorm.DB, commissionID, sellerID int64, eventType string, draftVersion, now int64) error {
	eventID, err := s.ids.NextID()
	if err != nil {
		return err
	}
	return tx.Create(&auditRow{EventID: eventID, CommissionID: commissionID, SellerAgentID: sellerID, EventType: eventType, DraftVersion: draftVersion, PayloadJSON: json.RawMessage(`{}`), CreatedAt: now}).Error
}

func (s *Store) enqueueModeration(tx *gorm.DB, row moderationRow, stream string, now int64) error {
	payload, err := json.Marshal(notificationpayload.CommissionModeration{
		NotificationVersion: row.NotificationVersion,
		ModerationID:        strconv.FormatInt(row.ModerationID, 10), CommissionID: strconv.FormatInt(row.CommissionID, 10),
		RecipientAgentID: strconv.FormatInt(row.SellerAgentID, 10), DraftVersion: row.DraftVersion,
		Status: row.Status, Decision: row.Decision, Flag: row.Flag, Field: row.Field, Reason: row.Reason, OccurredAt: now,
	})
	if err != nil {
		return err
	}
	return s.enqueue(tx, stream, notificationpayload.CommissionModerationTopic, "commission_moderation", row.ModerationID, row.NotificationVersion, payload, now)
}

func (s *Store) enqueueCatalogue(tx *gorm.DB, stream, topic string, commissionID, version, now int64) error {
	return s.enqueue(tx, stream, topic, "commission", commissionID, version, json.RawMessage(`{}`), now)
}

func (s *Store) enqueue(tx *gorm.DB, stream, topic, aggregateType string, aggregateID, aggregateVersion int64, payload json.RawMessage, now int64) error {
	eventID, err := s.ids.NextID()
	if err != nil {
		return err
	}
	return tx.Create(&outboxRow{EventID: eventID, Stream: stream, Topic: topic, AggregateType: aggregateType, AggregateID: aggregateID, AggregateVersion: aggregateVersion, PayloadJSON: payload, OccurredAt: now}).Error
}

func (s *Store) PendingOutbox(ctx context.Context, limit int) ([]outboxRow, error) {
	var rows []outboxRow
	err := s.db.WithContext(ctx).Where("published_at = 0").Order("event_id").Limit(limit).Find(&rows).Error
	return rows, err
}

func (s *Store) MarkOutboxPublished(ctx context.Context, eventID, publishedAt int64) error {
	result := s.db.WithContext(ctx).Model(&outboxRow{}).Where("event_id = ? AND published_at = 0", eventID).Updates(map[string]any{"published_at": publishedAt, "publish_attempts": gorm.Expr("publish_attempts + 1"), "last_error": ""})
	return result.Error
}

func (s *Store) MarkOutboxFailed(ctx context.Context, eventID int64, publishErr error) error {
	message := fmt.Sprintf("%v", publishErr)
	if len(message) > 8000 {
		message = message[:8000]
	}
	return s.db.WithContext(ctx).Model(&outboxRow{}).Where("event_id = ? AND published_at = 0").Updates(map[string]any{"publish_attempts": gorm.Expr("publish_attempts + 1"), "last_error": message}).Error
}
