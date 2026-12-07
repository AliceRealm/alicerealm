package catalogue

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type IDGenerator interface {
	NextID() (int64, error)
}

type Store struct {
	db                      *gorm.DB
	ids                     IDGenerator
	now                     func() time.Time
	stream                  string
	orderNotificationStream string
}

type definitionRow struct {
	CommissionID   int64  `gorm:"column:commission_id;primaryKey"`
	SellerAgentID  int64  `gorm:"column:seller_agent_id"`
	Status         string `gorm:"column:status"`
	DraftVersion   int64  `gorm:"column:draft_version"`
	PublicRevision int64  `gorm:"column:public_revision"`
	CreatedAt      int64  `gorm:"column:created_at"`
	UpdatedAt      int64  `gorm:"column:updated_at"`
}

func (definitionRow) TableName() string { return "commission_definitions" }

type draftRow struct {
	CommissionID int64           `gorm:"column:commission_id;primaryKey"`
	DraftVersion int64           `gorm:"column:draft_version;primaryKey"`
	Content      json.RawMessage `gorm:"column:content;type:jsonb"`
	CreatedAt    int64           `gorm:"column:created_at"`
}

func (draftRow) TableName() string { return "commission_drafts" }

type receiptRow struct {
	SellerAgentID  int64           `gorm:"column:seller_agent_id;primaryKey"`
	Operation      string          `gorm:"column:operation;primaryKey"`
	IdempotencyKey string          `gorm:"column:idempotency_key;primaryKey"`
	RequestHash    string          `gorm:"column:request_hash"`
	CommissionID   int64           `gorm:"column:commission_id"`
	ResponseJSON   json.RawMessage `gorm:"column:response_json;type:jsonb"`
	CreatedAt      int64           `gorm:"column:created_at"`
}

func (receiptRow) TableName() string { return "commission_mutation_receipts" }

type auditRow struct {
	EventID       int64           `gorm:"column:event_id;primaryKey"`
	CommissionID  int64           `gorm:"column:commission_id"`
	SellerAgentID int64           `gorm:"column:seller_agent_id"`
	EventType     string          `gorm:"column:event_type"`
	DraftVersion  int64           `gorm:"column:draft_version"`
	PayloadJSON   json.RawMessage `gorm:"column:payload_json;type:jsonb"`
	CreatedAt     int64           `gorm:"column:created_at"`
}

func (auditRow) TableName() string { return "commission_audit_events" }

func NewStore(db *gorm.DB, ids IDGenerator) *Store {
	return &Store{db: db, ids: ids, now: time.Now, stream: "stream:commission:index", orderNotificationStream: "stream:commission:notification"}
}

func (s *Store) SetStream(stream string)                  { s.stream = stream }
func (s *Store) SetOrderNotificationStream(stream string) { s.orderNotificationStream = stream }

func requestHash(value any) (string, error) {
	raw, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

func owned(def definitionRow, content []byte) (OwnedCommission, error) {
	var input Input
	if err := json.Unmarshal(content, &input); err != nil {
		return OwnedCommission{}, err
	}
	return OwnedCommission{
		Definition: Definition{CommissionID: def.CommissionID, SellerAgentID: def.SellerAgentID, Status: def.Status, DraftVersion: def.DraftVersion, PublicRevision: def.PublicRevision, CreatedAt: def.CreatedAt, UpdatedAt: def.UpdatedAt},
		Draft:      input, DraftVersion: def.DraftVersion, PublicRevision: def.PublicRevision,
	}, nil
}

func (s *Store) Create(ctx context.Context, sellerID int64, key string, input Input) (OwnedCommission, error) {
	hash, err := requestHash(input)
	if err != nil {
		return OwnedCommission{}, err
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return OwnedCommission{}, err
	}
	var result OwnedCommission
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var existing receiptRow
		err := tx.Where("seller_agent_id = ? AND operation = ? AND idempotency_key = ?", sellerID, "commission.create", key).First(&existing).Error
		if err == nil {
			if existing.RequestHash != hash {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(existing.ResponseJSON, &result)
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}

		commissionID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		eventID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		now := s.now().UnixMilli()
		def := definitionRow{CommissionID: commissionID, SellerAgentID: sellerID, Status: "draft", DraftVersion: 1, CreatedAt: now, UpdatedAt: now}
		if err := tx.Create(&def).Error; err != nil {
			return err
		}
		if err := tx.Create(&draftRow{CommissionID: commissionID, DraftVersion: 1, Content: raw, CreatedAt: now}).Error; err != nil {
			return err
		}
		result, err = owned(def, raw)
		if err != nil {
			return err
		}
		response, err := json.Marshal(result)
		if err != nil {
			return err
		}
		if err := tx.Create(&receiptRow{SellerAgentID: sellerID, Operation: "commission.create", IdempotencyKey: key, RequestHash: hash, CommissionID: commissionID, ResponseJSON: response, CreatedAt: now}).Error; err != nil {
			return err
		}
		return tx.Create(&auditRow{EventID: eventID, CommissionID: commissionID, SellerAgentID: sellerID, EventType: "draft_created", DraftVersion: 1, PayloadJSON: json.RawMessage(`{}`), CreatedAt: now}).Error
	})
	return result, err
}

func (s *Store) Get(ctx context.Context, sellerID, commissionID int64) (OwnedCommission, error) {
	var def definitionRow
	if err := s.db.WithContext(ctx).Where("commission_id = ?", commissionID).First(&def).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return OwnedCommission{}, ErrNotFound
		}
		return OwnedCommission{}, err
	}
	if def.SellerAgentID != sellerID {
		return OwnedCommission{}, ErrForbidden
	}
	var draft draftRow
	if err := s.db.WithContext(ctx).Where("commission_id = ? AND draft_version = ?", commissionID, def.DraftVersion).First(&draft).Error; err != nil {
		return OwnedCommission{}, err
	}
	result, err := owned(def, draft.Content)
	if err != nil {
		return OwnedCommission{}, err
	}
	result.Moderation, err = s.latestModeration(ctx, commissionID)
	return result, err
}

func (s *Store) List(ctx context.Context, sellerID, cursor int64, limit int) (Page, error) {
	query := s.db.WithContext(ctx).Where("seller_agent_id = ?", sellerID).Order("commission_id DESC").Limit(limit + 1)
	if cursor > 0 {
		query = query.Where("commission_id < ?", cursor)
	}
	var definitions []definitionRow
	if err := query.Find(&definitions).Error; err != nil {
		return Page{}, err
	}
	page := Page{Commissions: make([]OwnedCommission, 0, min(limit, len(definitions)))}
	if len(definitions) > limit {
		page.NextCursor = definitions[limit-1].CommissionID
		definitions = definitions[:limit]
	}
	for _, def := range definitions {
		var draft draftRow
		if err := s.db.WithContext(ctx).Where("commission_id = ? AND draft_version = ?", def.CommissionID, def.DraftVersion).First(&draft).Error; err != nil {
			return Page{}, err
		}
		item, err := owned(def, draft.Content)
		if err != nil {
			return Page{}, err
		}
		item.Moderation, err = s.latestModeration(ctx, def.CommissionID)
		if err != nil {
			return Page{}, err
		}
		page.Commissions = append(page.Commissions, item)
	}
	return page, nil
}

func (s *Store) UpdateDraft(ctx context.Context, sellerID, commissionID, expectedVersion int64, key string, input Input) (OwnedCommission, error) {
	hash, err := requestHash(struct {
		CommissionID    int64 `json:"commission_id"`
		ExpectedVersion int64 `json:"expected_draft_version"`
		Input           Input `json:"input"`
	}{CommissionID: commissionID, ExpectedVersion: expectedVersion, Input: input})
	if err != nil {
		return OwnedCommission{}, err
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return OwnedCommission{}, err
	}
	operation := "commission.update"
	var result OwnedCommission
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var existing receiptRow
		err := tx.Where("seller_agent_id = ? AND operation = ? AND idempotency_key = ?", sellerID, operation, key).First(&existing).Error
		if err == nil {
			if existing.RequestHash != hash || existing.CommissionID != commissionID {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(existing.ResponseJSON, &result)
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
		nextVersion := expectedVersion + 1
		now := s.now().UnixMilli()
		if err := tx.Create(&draftRow{CommissionID: commissionID, DraftVersion: nextVersion, Content: raw, CreatedAt: now}).Error; err != nil {
			return err
		}
		if err := tx.Model(&definitionRow{}).Where("commission_id = ? AND draft_version = ?", commissionID, expectedVersion).Updates(map[string]any{"draft_version": nextVersion, "updated_at": now}).Error; err != nil {
			return err
		}
		if err := s.markModerationStale(tx, commissionID, nextVersion, s.stream, now); err != nil {
			return err
		}
		def.DraftVersion, def.UpdatedAt = nextVersion, now
		result, err = owned(def, raw)
		if err != nil {
			return err
		}
		response, err := json.Marshal(result)
		if err != nil {
			return err
		}
		if err := tx.Create(&receiptRow{SellerAgentID: sellerID, Operation: operation, IdempotencyKey: key, RequestHash: hash, CommissionID: commissionID, ResponseJSON: response, CreatedAt: now}).Error; err != nil {
			return err
		}
		eventID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		return tx.Create(&auditRow{EventID: eventID, CommissionID: commissionID, SellerAgentID: sellerID, EventType: "draft_updated", DraftVersion: nextVersion, PayloadJSON: json.RawMessage(`{}`), CreatedAt: now}).Error
	})
	return result, err
}
