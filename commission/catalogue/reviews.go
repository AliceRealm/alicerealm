package catalogue

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	orderapi "eigenflux_server/kitex_gen/eigenflux/order"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const commissionStatisticsTopic = "commission.statistics.changed.v1"

var (
	ErrInvalidReview          = errors.New("invalid order review")
	ErrReviewAlreadySubmitted = errors.New("order review already submitted")
)

type orderReviewRow struct {
	ReviewID           int64  `gorm:"column:review_id;primaryKey"`
	OrderID            int64  `gorm:"column:order_id;uniqueIndex"`
	CommissionID       int64  `gorm:"column:commission_id"`
	CommissionRevision int64  `gorm:"column:commission_revision"`
	BuyerAgentID       int64  `gorm:"column:buyer_agent_id"`
	SellerAgentID      int64  `gorm:"column:seller_agent_id"`
	Score              int    `gorm:"column:score"`
	ReviewText         string `gorm:"column:review_text"`
	CreatedAt          int64  `gorm:"column:created_at"`
}

func (orderReviewRow) TableName() string { return "commission_order_reviews" }

type OrderReview struct {
	ReviewID           string `json:"review_id"`
	OrderID            string `json:"order_id"`
	CommissionID       string `json:"commission_id"`
	CommissionRevision int64  `json:"commission_revision"`
	BuyerAgentID       string `json:"buyer_agent_id"`
	SellerAgentID      string `json:"seller_agent_id"`
	Score              int    `json:"score"`
	Text               string `json:"text"`
	CreatedAt          int64  `json:"created_at"`
}

type CommissionStatisticsSummary struct {
	CommissionID            int64 `json:"commission_id"`
	SellerAgentID           int64 `json:"seller_agent_id"`
	EstablishedCount        int64 `json:"established_count"`
	CompletedCount          int64 `json:"completed_count"`
	RefundedCount           int64 `json:"refunded_count"`
	DeliveryDurationSumMS   int64 `json:"delivery_duration_sum_ms"`
	DeliveryDurationCount   int64 `json:"delivery_duration_count"`
	AverageDeliveryMS       int64 `json:"average_delivery_ms"`
	CompletionRateBPS       int32 `json:"completion_rate_bps"`
	RatingSum               int64 `json:"rating_sum"`
	RatingCount             int64 `json:"rating_count"`
	AverageRatingMilli      int32 `json:"average_rating_milli"`
	HasRating               bool  `json:"has_rating"`
	LastActivityAt          int64 `json:"last_activity_at"`
	StatisticsVersion       int64 `json:"statistics_version"`
}

func reviewFromRow(row orderReviewRow) OrderReview {
	return OrderReview{
		ReviewID:           strconv.FormatInt(row.ReviewID, 10),
		OrderID:            strconv.FormatInt(row.OrderID, 10),
		CommissionID:       strconv.FormatInt(row.CommissionID, 10),
		CommissionRevision: row.CommissionRevision,
		BuyerAgentID:       strconv.FormatInt(row.BuyerAgentID, 10),
		SellerAgentID:      strconv.FormatInt(row.SellerAgentID, 10),
		Score:              row.Score,
		Text:               row.ReviewText,
		CreatedAt:          row.CreatedAt,
	}
}

func (s *Store) SubmitOrderReview(ctx context.Context, buyerID, orderID int64, score int, text, key string) (OrderReview, error) {
	trimmedText := strings.TrimSpace(text)
	if score < 1 || score > 5 || len(trimmedText) > 4000 || !utf8.ValidString(trimmedText) {
		return OrderReview{}, ErrInvalidReview
	}
	hash, err := requestHash(map[string]any{"order_id": orderID, "score": score, "text": trimmedText})
	if err != nil {
		return OrderReview{}, err
	}
	var result OrderReview
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var receipt orderReceiptRow
		if err := tx.Where("actor_agent_id = ? AND operation = ? AND idempotency_key = ?", buyerID, "order.review", key).First(&receipt).Error; err == nil {
			if receipt.RequestHash != hash || receipt.OrderID != orderID {
				return ErrIdempotencyConflict
			}
			return json.Unmarshal(receipt.ResponseJSON, &result)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var order orderRow
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("order_id = ?", orderID).First(&order).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrOrderNotFound
			}
			return err
		}
		if order.BuyerAgentID != buyerID {
			return ErrOrderNotFound
		}
		if order.State != "completed" {
			return ErrOrderStateConflict
		}
		var existing orderReviewRow
		if err := tx.Where("order_id = ?", orderID).First(&existing).Error; err == nil {
			return ErrReviewAlreadySubmitted
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		reviewID, err := s.ids.NextID()
		if err != nil {
			return err
		}
		now := s.now().UnixMilli()
		row := orderReviewRow{
			ReviewID:           reviewID,
			OrderID:            order.OrderID,
			CommissionID:       order.CommissionID,
			CommissionRevision: order.CommissionRevision,
			BuyerAgentID:       order.BuyerAgentID,
			SellerAgentID:      order.SellerAgentID,
			Score:              score,
			ReviewText:         trimmedText,
			CreatedAt:          now,
		}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		if err := s.enqueueStatisticsIfStream(tx, order.CommissionID, now); err != nil {
			return err
		}
		result = reviewFromRow(row)
		raw, err := json.Marshal(result)
		if err != nil {
			return err
		}
		return tx.Create(&orderReceiptRow{
			ActorAgentID:   buyerID,
			Operation:      "order.review",
			IdempotencyKey: key,
			RequestHash:    hash,
			OrderID:        orderID,
			ResponseJSON:   raw,
			CreatedAt:      now,
		}).Error
	})
	return result, err
}

func (s *Store) GetOrderReview(ctx context.Context, actorID, orderID int64) (*OrderReview, error) {
	var order orderRow
	if err := s.db.WithContext(ctx).Where("order_id = ?", orderID).First(&order).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrOrderNotFound
		}
		return nil, err
	}
	if actorID != order.BuyerAgentID && actorID != order.SellerAgentID {
		return nil, ErrOrderNotFound
	}
	var row orderReviewRow
	if err := s.db.WithContext(ctx).Where("order_id = ?", orderID).First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	review := reviewFromRow(row)
	return &review, nil
}

func (s *Store) ListCommissionReviews(ctx context.Context, commissionID, cursor int64, limit int) ([]OrderReview, string, error) {
	var def definitionRow
	if err := s.db.WithContext(ctx).Where("commission_id = ?", commissionID).First(&def).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, "", ErrNotFound
		}
		return nil, "", err
	}
	if limit < 1 || limit > 100 {
		limit = 20
	}
	query := s.db.WithContext(ctx).Where("commission_id = ?", commissionID).Order("review_id DESC").Limit(limit + 1)
	if cursor > 0 {
		query = query.Where("review_id < ?", cursor)
	}
	var rows []orderReviewRow
	if err := query.Find(&rows).Error; err != nil {
		return nil, "", err
	}
	nextCursor := ""
	if len(rows) > limit {
		nextCursor = strconv.FormatInt(rows[limit-1].ReviewID, 10)
		rows = rows[:limit]
	}
	out := make([]OrderReview, 0, len(rows))
	for _, row := range rows {
		out = append(out, reviewFromRow(row))
	}
	return out, nextCursor, nil
}

func (s *Store) enqueueStatisticsIfStream(tx *gorm.DB, commissionID, now int64) error {
	if strings.TrimSpace(s.stream) == "" || commissionID <= 0 {
		return nil
	}
	stats, err := s.computeCommissionStatisticsTx(tx, commissionID)
	if err != nil {
		return err
	}
	version := stats.StatisticsVersion
	if version <= 0 {
		version = 1
	}
	return s.enqueue(tx, s.stream, commissionStatisticsTopic, "commission_statistics", commissionID, version, json.RawMessage(`{}`), now)
}

func (s *Store) CommissionStatistics(ctx context.Context, commissionID int64) (*orderapi.CommissionStatistics, error) {
	return s.computeCommissionStatisticsTx(s.db.WithContext(ctx), commissionID)
}

func (s *Store) BatchCommissionStatistics(ctx context.Context, ids []int64) ([]*orderapi.CommissionStatistics, error) {
	out := make([]*orderapi.CommissionStatistics, 0, len(ids))
	for _, id := range ids {
		if id <= 0 {
			continue
		}
		stat, err := s.computeCommissionStatisticsTx(s.db.WithContext(ctx), id)
		if err != nil {
			return nil, err
		}
		out = append(out, stat)
	}
	return out, nil
}

func (s *Store) computeCommissionStatisticsTx(tx *gorm.DB, commissionID int64) (*orderapi.CommissionStatistics, error) {
	stat := &orderapi.CommissionStatistics{CommissionId: commissionID}
	var def definitionRow
	if err := tx.Where("commission_id = ?", commissionID).First(&def).Error; err == nil {
		stat.SellerAgentId = def.SellerAgentID
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}

	var orders []orderRow
	if err := tx.Where("commission_id = ?", commissionID).Find(&orders).Error; err != nil {
		return nil, err
	}
	var versionSum int64
	for _, row := range orders {
		if stat.SellerAgentId == 0 && row.SellerAgentID > 0 {
			stat.SellerAgentId = row.SellerAgentID
		}
		versionSum += row.Version
		if row.UpdatedAt > stat.LastActivityAt {
			stat.LastActivityAt = row.UpdatedAt
		}
		switch row.State {
		case "in_progress", "validating", "awaiting_buyer_confirmation", "refund_pending", "refunded", "completed":
			stat.EstablishedCount++
		}
		if row.State == "completed" {
			stat.CompletedCount++
			startAt := row.PaidAt
			if startAt <= 0 {
				startAt = row.CreatedAt
			}
			if row.DeliveredAt > 0 && startAt > 0 {
				dur := row.DeliveredAt - startAt
				if dur < 0 {
					dur = 0
				}
				stat.DeliveryDurationSumMs += dur
				stat.DeliveryDurationCount++
			}
		} else if row.State == "refunded" {
			stat.RefundedCount++
		}
	}
	if stat.DeliveryDurationCount > 0 {
		stat.AverageDeliveryMs = stat.DeliveryDurationSumMs / stat.DeliveryDurationCount
	}
	if resolved := stat.CompletedCount + stat.RefundedCount; resolved > 0 {
		stat.CompletionRateBps = int32((stat.CompletedCount * 10000) / resolved)
	}

	if tx.Migrator().HasTable(&orderReviewRow{}) {
		var reviews []orderReviewRow
		if err := tx.Where("commission_id = ?", commissionID).Find(&reviews).Error; err != nil {
			return nil, err
		}
		for _, rev := range reviews {
			stat.RatingSum += int64(rev.Score)
			stat.RatingCount++
			if rev.CreatedAt > stat.LastActivityAt {
				stat.LastActivityAt = rev.CreatedAt
			}
		}
		if stat.RatingCount > 0 {
			stat.HasRating = true
			stat.AverageRatingMilli = int32((stat.RatingSum * 1000) / stat.RatingCount)
		}
	}
	stat.StatisticsVersion = versionSum + stat.RatingCount
	return stat, nil
}

func summaryFromRPCStatistics(stat *orderapi.CommissionStatistics) CommissionStatisticsSummary {
	if stat == nil {
		return CommissionStatisticsSummary{}
	}
	return CommissionStatisticsSummary{
		CommissionID:          stat.CommissionId,
		SellerAgentID:         stat.SellerAgentId,
		EstablishedCount:      stat.EstablishedCount,
		CompletedCount:        stat.CompletedCount,
		RefundedCount:         stat.RefundedCount,
		DeliveryDurationSumMS: stat.DeliveryDurationSumMs,
		DeliveryDurationCount: stat.DeliveryDurationCount,
		AverageDeliveryMS:     stat.AverageDeliveryMs,
		CompletionRateBPS:     stat.CompletionRateBps,
		RatingSum:             stat.RatingSum,
		RatingCount:           stat.RatingCount,
		AverageRatingMilli:    stat.AverageRatingMilli,
		HasRating:             stat.HasRating,
		LastActivityAt:        stat.LastActivityAt,
		StatisticsVersion:     stat.StatisticsVersion,
	}
}

func (s *HTTPService) createOrderReview(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	orderID, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		Score int    `json:"score"`
		Text  string `json:"text,omitempty"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	review, err := s.store.SubmitOrderReview(r.Context(), actor, orderID, body.Score, body.Text, key)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusCreated, 0, "ok", map[string]any{"review": review, "review_status": "submitted"})
}

func (s *HTTPService) getOrderReview(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.agentID(w, r)
	if !ok {
		return
	}
	orderID, ok := positivePathID(w, r, "order_id")
	if !ok {
		return
	}
	review, err := s.store.GetOrderReview(r.Context(), actor, orderID)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	status := "not_submitted"
	if review != nil {
		status = "submitted"
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"review": review, "review_status": status})
}

func (s *HTTPService) commissionReviews(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.agentID(w, r); !ok {
		return
	}
	s.serveCommissionReviews(w, r)
}

func (s *HTTPService) publicCommissionReviews(w http.ResponseWriter, r *http.Request) {
	s.serveCommissionReviews(w, r)
}

func (s *HTTPService) serveCommissionReviews(w http.ResponseWriter, r *http.Request) {
	id, ok := commissionID(w, r)
	if !ok {
		return
	}
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 1 || value > 100 {
			writeEnvelope(w, http.StatusBadRequest, 400, "limit must be between 1 and 100", nil)
			return
		}
		limit = value
	}
	var cursor int64
	if raw := strings.TrimSpace(r.URL.Query().Get("cursor")); raw != "" && raw != "0" {
		value, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || value <= 0 {
			writeEnvelope(w, http.StatusBadRequest, 400, "cursor must be a positive integer", nil)
			return
		}
		cursor = value
	}
	reviews, nextCursor, err := s.store.ListCommissionReviews(r.Context(), id, cursor, limit)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	payload := map[string]any{"reviews": reviews}
	if nextCursor != "" {
		payload["next_cursor"] = nextCursor
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", payload)
}

func (s *HTTPService) commissionStatistics(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.agentID(w, r); !ok {
		return
	}
	id, ok := commissionID(w, r)
	if !ok {
		return
	}
	var def definitionRow
	if err := s.store.db.WithContext(r.Context()).Where("commission_id = ?", id).First(&def).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			s.writeStoreError(w, ErrNotFound)
			return
		}
		s.writeStoreError(w, err)
		return
	}
	stat, err := s.store.CommissionStatistics(r.Context(), id)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeEnvelope(w, http.StatusOK, 0, "ok", map[string]any{"statistics": summaryFromRPCStatistics(stat)})
}
