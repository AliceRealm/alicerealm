package catalogue

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrPreparationNotFound  = errors.New("order preparation not found")
	ErrPreparationExpired   = errors.New("order preparation expired")
	ErrManifestMismatch     = errors.New("order material manifest changed")
	ErrWorkspaceObject      = errors.New("workspace object not found")
	ErrWorkspaceState       = errors.New("workspace object state conflict")
	ErrInvalidWorkspaceFile = errors.New("invalid workspace file")
)

const (
	preparationLifetime   = 24 * time.Hour
	maxWorkspaceFiles     = 32
	maxWorkspaceFileSize  = int64(100 << 20)
	maxWorkspaceTotalSize = int64(500 << 20)
)

var sha256Pattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

type FileManifest struct {
	LogicalPath string `json:"logical_path"`
	SHA256      string `json:"sha256"`
	ByteSize    int64  `json:"byte_size"`
}

type Preparation struct {
	PreparationID int64  `json:"preparation_id"`
	Contract      Input  `json:"contract"`
	ExpiresAt     int64  `json:"expires_at"`
	Order         *Order `json:"order,omitempty"`
}

type WorkspaceObject struct {
	ObjectID        int64  `json:"object_id"`
	LogicalPath     string `json:"logical_path"`
	SHA256          string `json:"sha256"`
	ByteSize        int64  `json:"byte_size"`
	FileRole        string `json:"file_role"`
	SnapshotID      int64  `json:"snapshot_id,omitempty"`
	UploaderAgentID int64  `json:"uploader_agent_id"`
	ObjectKey       string `json:"-"`
}

type preparationRow struct {
	PreparationID, BuyerAgentID, SellerAgentID, CommissionID, CommissionRevision int64
	Contract, InputManifest                                                      json.RawMessage `gorm:"type:jsonb"`
	ImpressionID                                                                 string
	FinalizedOrderID                                                             *int64
	ExpiresAt, CreatedAt, UpdatedAt                                              int64
}

func (preparationRow) TableName() string { return "commission_order_preparations" }

type workspaceReceiptRow struct {
	ActorAgentID              int64  `gorm:"primaryKey"`
	Operation, IdempotencyKey string `gorm:"primaryKey"`
	RequestHash               string
	ResourceID                int64
	ResponseJSON              json.RawMessage `gorm:"type:jsonb"`
	CreatedAt                 int64
}

func (workspaceReceiptRow) TableName() string { return "commission_workspace_receipts" }

type workspaceObjectRow struct {
	ObjectID                                         int64 `gorm:"primaryKey"`
	PreparationID, OrderID                           *int64
	UploaderAgentID                                  int64
	FileRole, LogicalPath, ObjectKey, SHA256, Status string
	ByteSize, CreatedAt, ConfirmedAt                 int64
}

func (workspaceObjectRow) TableName() string { return "commission_workspace_objects" }

type workspaceSnapshotRow struct {
	SnapshotID         int64 `gorm:"primaryKey"`
	OrderID, CreatedAt int64
}

func (workspaceSnapshotRow) TableName() string { return "commission_workspace_snapshots" }

type workspaceSnapshotEntryRow struct {
	SnapshotID  int64  `gorm:"primaryKey"`
	LogicalPath string `gorm:"primaryKey"`
	ObjectID    int64
	FileRole    string
}

func (workspaceSnapshotEntryRow) TableName() string { return "commission_workspace_snapshot_entries" }

func validateManifest(files []FileManifest) ([]FileManifest, error) {
	if len(files) == 0 || len(files) > maxWorkspaceFiles {
		return nil, ErrInvalidWorkspaceFile
	}
	result := append([]FileManifest(nil), files...)
	sort.Slice(result, func(i, j int) bool { return result[i].LogicalPath < result[j].LogicalPath })
	var total int64
	for i, file := range result {
		if !validLogicalPath(file.LogicalPath) || !strings.HasPrefix(file.LogicalPath, "inputs/") || !sha256Pattern.MatchString(file.SHA256) || file.ByteSize < 0 || file.ByteSize > maxWorkspaceFileSize {
			return nil, ErrInvalidWorkspaceFile
		}
		if i > 0 && result[i-1].LogicalPath == file.LogicalPath {
			return nil, ErrInvalidWorkspaceFile
		}
		total += file.ByteSize
		if total > maxWorkspaceTotalSize {
			return nil, ErrInvalidWorkspaceFile
		}
	}
	return result, nil
}

func validLogicalPath(value string) bool {
	if value == "" || strings.HasPrefix(value, "/") || strings.ContainsAny(value, "\\\x00") {
		return false
	}
	parts := strings.Split(value, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}

func (s *Store) PrepareOrder(ctx context.Context, buyerID, commissionID int64, impressionID, key string, files []FileManifest) (Preparation, error) {
	files, err := validateManifest(files)
	if err != nil {
		return Preparation{}, err
	}
	hash, _ := requestHash(map[string]any{"commission_id": commissionID, "impression_id": strings.TrimSpace(impressionID), "input_files": files})
	var result Preparation
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt workspaceReceiptRow
		if err := tx.Where("actor_agent_id = ? AND operation = ? AND idempotency_key = ?", buyerID, "order.prepare", key).First(&receipt).Error; err == nil {
			if receipt.RequestHash != hash {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var def definitionRow
		if err := tx.Where("commission_id = ?", commissionID).First(&def).Error; err != nil {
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
		if !contract.RequiresMaterials {
			return ErrInvalidWorkspaceFile
		}
		id, err := s.ids.NextID()
		if err != nil {
			return err
		}
		now := s.now().UnixMilli()
		expires := s.now().Add(preparationLifetime).UnixMilli()
		manifest, _ := json.Marshal(files)
		row := preparationRow{PreparationID: id, BuyerAgentID: buyerID, SellerAgentID: def.SellerAgentID, CommissionID: commissionID, CommissionRevision: def.PublicRevision, Contract: revision.Content, InputManifest: manifest, ImpressionID: strings.TrimSpace(impressionID), ExpiresAt: expires, CreatedAt: now, UpdatedAt: now}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		result = Preparation{PreparationID: id, Contract: contract, ExpiresAt: expires}
		raw, _ := json.Marshal(result)
		return tx.Create(&workspaceReceiptRow{ActorAgentID: buyerID, Operation: "order.prepare", IdempotencyKey: key, RequestHash: hash, ResourceID: id, ResponseJSON: raw, CreatedAt: now}).Error
	})
	return result, err
}

func (s *Store) GetPreparation(ctx context.Context, buyerID, id int64) (Preparation, error) {
	var row preparationRow
	if err := s.db.WithContext(ctx).Where("preparation_id = ? AND buyer_agent_id = ?", id, buyerID).First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return Preparation{}, ErrPreparationNotFound
		}
		return Preparation{}, err
	}
	var contract Input
	if err := json.Unmarshal(row.Contract, &contract); err != nil {
		return Preparation{}, err
	}
	result := Preparation{PreparationID: id, Contract: contract, ExpiresAt: row.ExpiresAt}
	if row.FinalizedOrderID != nil {
		order, err := s.GetOrder(ctx, buyerID, *row.FinalizedOrderID)
		if err != nil {
			return Preparation{}, err
		}
		result.Order = &order
	}
	return result, nil
}

func (s *Store) BeginPreparationUpload(ctx context.Context, buyerID, id int64, file FileManifest, key string) (WorkspaceObject, error) {
	files, err := validateManifest([]FileManifest{file})
	if err != nil {
		return WorkspaceObject{}, err
	}
	file = files[0]
	hash, _ := requestHash(map[string]any{"preparation_id": id, "file": file})
	var result WorkspaceObject
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var prep preparationRow
		if err := tx.Where("preparation_id = ? AND buyer_agent_id = ?", id, buyerID).First(&prep).Error; err != nil {
			return ErrPreparationNotFound
		}
		if prep.FinalizedOrderID != nil || s.now().UnixMilli() >= prep.ExpiresAt {
			return ErrPreparationExpired
		}
		var receipt workspaceReceiptRow
		if err := tx.Where("actor_agent_id = ? AND operation = ? AND idempotency_key = ?", buyerID, "order.prepare.upload", key).First(&receipt).Error; err == nil {
			if receipt.RequestHash != hash {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var manifest []FileManifest
		if err := json.Unmarshal(prep.InputManifest, &manifest); err != nil {
			return err
		}
		matched := false
		for _, expected := range manifest {
			if expected == file {
				matched = true
				break
			}
		}
		if !matched {
			return ErrManifestMismatch
		}
		objectID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		now := s.now().UnixMilli()
		objectKey := fmt.Sprintf("preparations/%d/objects/%d", id, objectID)
		row := workspaceObjectRow{ObjectID: objectID, PreparationID: &id, UploaderAgentID: buyerID, FileRole: "input", LogicalPath: file.LogicalPath, ObjectKey: objectKey, ByteSize: file.ByteSize, SHA256: file.SHA256, Status: "pending", CreatedAt: now}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		result = WorkspaceObject{ObjectID: objectID, LogicalPath: file.LogicalPath, SHA256: file.SHA256, ByteSize: file.ByteSize, FileRole: "input", UploaderAgentID: buyerID, ObjectKey: objectKey}
		raw, _ := json.Marshal(result)
		return tx.Create(&workspaceReceiptRow{ActorAgentID: buyerID, Operation: "order.prepare.upload", IdempotencyKey: key, RequestHash: hash, ResourceID: objectID, ResponseJSON: raw, CreatedAt: now}).Error
	})
	return result, err
}

func (s *Store) PreparationObject(ctx context.Context, buyerID, prepID, objectID int64) (WorkspaceObject, error) {
	var row workspaceObjectRow
	err := s.db.WithContext(ctx).Joins("JOIN commission_order_preparations p ON p.preparation_id = commission_workspace_objects.preparation_id").Where("commission_workspace_objects.object_id = ? AND p.preparation_id = ? AND p.buyer_agent_id = ? AND p.finalized_order_id IS NULL AND p.expires_at > ?", objectID, prepID, buyerID, s.now().UnixMilli()).First(&row).Error
	if err != nil {
		return WorkspaceObject{}, ErrWorkspaceObject
	}
	return workspaceObjectFromRow(row, 0), nil
}

func (s *Store) PreparationFile(ctx context.Context, buyerID, prepID int64, logicalPath string) (WorkspaceObject, error) {
	var row workspaceObjectRow
	err := s.db.WithContext(ctx).Joins("JOIN commission_order_preparations p ON p.preparation_id = commission_workspace_objects.preparation_id").Where("p.preparation_id = ? AND p.buyer_agent_id = ? AND p.finalized_order_id IS NULL AND p.expires_at > ? AND commission_workspace_objects.logical_path = ? AND commission_workspace_objects.status = ?", prepID, buyerID, s.now().UnixMilli(), logicalPath, "confirmed").Order("commission_workspace_objects.object_id DESC").First(&row).Error
	if err != nil {
		return WorkspaceObject{}, ErrWorkspaceObject
	}
	return workspaceObjectFromRow(row, 0), nil
}

func (s *Store) ConfirmPreparationObject(ctx context.Context, buyerID, prepID, objectID int64) error {
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var prep preparationRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("preparation_id = ? AND buyer_agent_id = ?", prepID, buyerID).First(&prep).Error; err != nil {
			return ErrPreparationNotFound
		}
		if prep.FinalizedOrderID != nil || s.now().UnixMilli() >= prep.ExpiresAt {
			return ErrPreparationExpired
		}
		var row workspaceObjectRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("object_id = ? AND preparation_id = ? AND uploader_agent_id = ?", objectID, prepID, buyerID).First(&row).Error; err != nil {
			return ErrWorkspaceObject
		}
		if row.Status == "confirmed" {
			return nil
		}
		var confirmed int64
		if err := tx.Model(&workspaceObjectRow{}).Where("preparation_id = ? AND logical_path = ? AND status = ? AND object_id <> ?", prepID, row.LogicalPath, "confirmed", objectID).Count(&confirmed).Error; err != nil {
			return err
		}
		if confirmed != 0 {
			return ErrWorkspaceState
		}
		now := s.now().UnixMilli()
		return tx.Model(&row).Updates(map[string]any{"status": "confirmed", "confirmed_at": now}).Error
	})
}

func workspaceObjectFromRow(row workspaceObjectRow, snapshotID int64) WorkspaceObject {
	return WorkspaceObject{ObjectID: row.ObjectID, LogicalPath: row.LogicalPath, SHA256: row.SHA256, ByteSize: row.ByteSize, FileRole: row.FileRole, SnapshotID: snapshotID, UploaderAgentID: row.UploaderAgentID, ObjectKey: row.ObjectKey}
}

func (s *Store) BeginOrderUpload(ctx context.Context, actorID, orderID int64, file FileManifest, key string) (WorkspaceObject, error) {
	if !validLogicalPath(file.LogicalPath) || !strings.HasPrefix(file.LogicalPath, "outputs/") || !sha256Pattern.MatchString(file.SHA256) || file.ByteSize < 0 || file.ByteSize > maxWorkspaceFileSize {
		return WorkspaceObject{}, ErrInvalidWorkspaceFile
	}
	hash, _ := requestHash(map[string]any{"order_id": orderID, "file": file})
	var result WorkspaceObject
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var order orderRow
		if err := tx.Where("order_id = ?", orderID).First(&order).Error; err != nil {
			return ErrOrderNotFound
		}
		if actorID != order.SellerAgentID || order.State != "in_progress" {
			return ErrOrderStateConflict
		}
		var receipt workspaceReceiptRow
		if err := tx.Where("actor_agent_id = ? AND operation = ? AND idempotency_key = ?", actorID, "order.upload", key).First(&receipt).Error; err == nil {
			if receipt.RequestHash != hash {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		objectID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		now := s.now().UnixMilli()
		objectKey := fmt.Sprintf("orders/%d/objects/%d", orderID, objectID)
		row := workspaceObjectRow{ObjectID: objectID, OrderID: &orderID, UploaderAgentID: actorID, FileRole: "output", LogicalPath: file.LogicalPath, ObjectKey: objectKey, ByteSize: file.ByteSize, SHA256: file.SHA256, Status: "pending", CreatedAt: now}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		result = workspaceObjectFromRow(row, 0)
		raw, _ := json.Marshal(result)
		return tx.Create(&workspaceReceiptRow{ActorAgentID: actorID, Operation: "order.upload", IdempotencyKey: key, RequestHash: hash, ResourceID: objectID, ResponseJSON: raw, CreatedAt: now}).Error
	})
	return result, err
}

func (s *Store) OrderObject(ctx context.Context, actorID, orderID, objectID int64) (WorkspaceObject, error) {
	var row workspaceObjectRow
	err := s.db.WithContext(ctx).Joins("JOIN commission_orders o ON o.order_id = commission_workspace_objects.order_id").Where("commission_workspace_objects.object_id = ? AND o.order_id = ? AND o.seller_agent_id = ? AND o.state = ?", objectID, orderID, actorID, "in_progress").First(&row).Error
	if err != nil {
		return WorkspaceObject{}, ErrWorkspaceObject
	}
	return workspaceObjectFromRow(row, 0), nil
}

func (s *Store) ConfirmOrderObject(ctx context.Context, actorID, orderID, objectID int64) error {
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var order orderRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", orderID).First(&order).Error; err != nil {
			return ErrOrderNotFound
		}
		if actorID != order.SellerAgentID || order.State != "in_progress" {
			return ErrOrderStateConflict
		}
		var object workspaceObjectRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("object_id = ? AND order_id = ? AND uploader_agent_id = ?", objectID, orderID, actorID).First(&object).Error; err != nil {
			return ErrWorkspaceObject
		}
		if object.Status == "confirmed" {
			return nil
		}
		now := s.now().UnixMilli()
		snapshotID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		if err := tx.Create(&workspaceSnapshotRow{SnapshotID: snapshotID, OrderID: orderID, CreatedAt: now}).Error; err != nil {
			return err
		}
		if err := tx.Exec(`INSERT INTO commission_workspace_snapshot_entries (snapshot_id, logical_path, object_id, file_role)
			SELECT ?, logical_path, object_id, file_role FROM commission_workspace_snapshot_entries
			WHERE snapshot_id = ? AND logical_path <> ?`, snapshotID, order.CurrentSnapshotID, object.LogicalPath).Error; err != nil {
			return err
		}
		if err := tx.Create(&workspaceSnapshotEntryRow{SnapshotID: snapshotID, LogicalPath: object.LogicalPath, ObjectID: object.ObjectID, FileRole: "output"}).Error; err != nil {
			return err
		}
		if err := tx.Model(&object).Updates(map[string]any{"status": "confirmed", "confirmed_at": now}).Error; err != nil {
			return err
		}
		return tx.Model(&orderRow{}).Where("order_id = ?", orderID).Updates(map[string]any{"current_snapshot_id": snapshotID, "updated_at": now}).Error
	})
}

func (s *Store) FinalizePreparedOrder(ctx context.Context, buyerID, commissionID, prepID int64, impressionID, key string, files []FileManifest) (Order, error) {
	files, err := validateManifest(files)
	if err != nil {
		return Order{}, err
	}
	hash, _ := requestHash(map[string]any{"commission_id": commissionID, "preparation_id": prepID, "impression_id": strings.TrimSpace(impressionID), "input_files": files})
	var result Order
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt orderReceiptRow
		if err := tx.Where("actor_agent_id = ? AND operation = ? AND idempotency_key = ?", buyerID, "order.create", key).First(&receipt).Error; err == nil {
			if receipt.RequestHash != hash {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var prep preparationRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("preparation_id = ? AND buyer_agent_id = ?", prepID, buyerID).First(&prep).Error; err != nil {
			return ErrPreparationNotFound
		}
		if prep.FinalizedOrderID != nil {
			return ErrIdempotencyConflict
		}
		if s.now().UnixMilli() >= prep.ExpiresAt {
			return ErrPreparationExpired
		}
		if prep.CommissionID != commissionID || prep.ImpressionID != strings.TrimSpace(impressionID) {
			return ErrManifestMismatch
		}
		var expected []FileManifest
		if err := json.Unmarshal(prep.InputManifest, &expected); err != nil {
			return err
		}
		expectedHash, _ := requestHash(expected)
		actualHash, _ := requestHash(files)
		if expectedHash != actualHash {
			return ErrManifestMismatch
		}
		var objects []workspaceObjectRow
		if err := tx.Where("preparation_id = ? AND status = ?", prepID, "confirmed").Find(&objects).Error; err != nil {
			return err
		}
		if len(objects) != len(files) {
			return ErrWorkspaceState
		}
		byPath := map[string]workspaceObjectRow{}
		for _, object := range objects {
			byPath[object.LogicalPath] = object
		}
		for _, file := range files {
			object, ok := byPath[file.LogicalPath]
			if !ok || object.ByteSize != file.ByteSize || object.SHA256 != file.SHA256 {
				return ErrManifestMismatch
			}
		}
		snapshotID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		now := s.now().UnixMilli()
		var contract Input
		if err := json.Unmarshal(prep.Contract, &contract); err != nil {
			return err
		}
		row := orderRow{OrderID: prepID, CommissionID: prep.CommissionID, CommissionRevision: prep.CommissionRevision, BuyerAgentID: buyerID, SellerAgentID: prep.SellerAgentID, Version: 1, State: "awaiting_seller", CurrentSnapshotID: snapshotID, ExecutionRevision: 1, Contract: prep.Contract, ImpressionID: prep.ImpressionID,
			PriceFen: contract.PriceFen, Currency: contract.Currency, PlatformFeeFen: contract.PriceFen * 20 / 100,
			SellerNetFen: contract.PriceFen - contract.PriceFen*20/100, PaymentState: "not_started", SettlementState: "not_started",
			CreatedAt: now, UpdatedAt: now}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		if err := tx.Create(&workspaceSnapshotRow{SnapshotID: snapshotID, OrderID: prepID, CreatedAt: now}).Error; err != nil {
			return err
		}
		for _, object := range objects {
			if err := tx.Create(&workspaceSnapshotEntryRow{SnapshotID: snapshotID, LogicalPath: object.LogicalPath, ObjectID: object.ObjectID, FileRole: "input"}).Error; err != nil {
				return err
			}
			if err := tx.Model(&workspaceObjectRow{}).Where("object_id = ?", object.ObjectID).Updates(map[string]any{"preparation_id": nil, "order_id": prepID}).Error; err != nil {
				return err
			}
		}
		if err := tx.Model(&preparationRow{}).Where("preparation_id = ?", prepID).Updates(map[string]any{"finalized_order_id": prepID, "updated_at": now}).Error; err != nil {
			return err
		}
		result, err = orderFromRow(row)
		if err != nil {
			return err
		}
		if err := s.appendOrderEvent(tx, row, buyerID, "buyer", "order.created.v1", "", "awaiting_seller", "", now); err != nil {
			return err
		}
		if err := s.enqueueOrderNotice(tx, row, prep.SellerAgentID, "seller", buyerID, "buyer", "create", "", "awaiting_seller", now); err != nil {
			return err
		}
		raw, _ := json.Marshal(result)
		return tx.Create(&orderReceiptRow{ActorAgentID: buyerID, Operation: "order.create", IdempotencyKey: key, RequestHash: hash, OrderID: prepID, ResponseJSON: raw, CreatedAt: now}).Error
	})
	return result, err
}

func (s *Store) OrderFiles(ctx context.Context, actorID, orderID, snapshotID int64) ([]WorkspaceObject, error) {
	var order orderRow
	if err := s.db.WithContext(ctx).Where("order_id = ? AND (buyer_agent_id = ? OR seller_agent_id = ?)", orderID, actorID, actorID).First(&order).Error; err != nil {
		return nil, ErrOrderNotFound
	}
	if snapshotID == 0 {
		snapshotID = order.CurrentSnapshotID
	}
	var rows []struct {
		ObjectID, UploaderAgentID, ByteSize, SnapshotID int64
		LogicalPath, ObjectKey, SHA256, FileRole        string
	}
	err := s.db.WithContext(ctx).Table("commission_workspace_snapshot_entries e").Select("o.*, e.snapshot_id").Joins("JOIN commission_workspace_objects o ON o.object_id = e.object_id").Where("e.snapshot_id = ? AND EXISTS (SELECT 1 FROM commission_workspace_snapshots s WHERE s.snapshot_id = e.snapshot_id AND s.order_id = ?)", snapshotID, orderID).Order("e.logical_path").Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	result := make([]WorkspaceObject, 0, len(rows))
	for _, row := range rows {
		result = append(result, WorkspaceObject{ObjectID: row.ObjectID, LogicalPath: row.LogicalPath, SHA256: row.SHA256, ByteSize: row.ByteSize, FileRole: row.FileRole, SnapshotID: row.SnapshotID, UploaderAgentID: row.UploaderAgentID, ObjectKey: row.ObjectKey})
	}
	return result, nil
}
