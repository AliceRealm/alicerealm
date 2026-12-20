package catalogue

import (
	"context"
	"encoding/json"
	"errors"

	"eigenflux_server/kitex_gen/eigenflux/base"
	api "eigenflux_server/kitex_gen/eigenflux/commission"
	orderapi "eigenflux_server/kitex_gen/eigenflux/order"
	"gorm.io/gorm"
)

type RPCService struct{ Store *Store }

func (s *RPCService) GetIndexSnapshot(ctx context.Context, req *api.GetIndexSnapshotReq) (*api.GetIndexSnapshotResp, error) {
	if req == nil || req.CommissionId <= 0 {
		return &api.GetIndexSnapshotResp{BaseResp: &base.BaseResp{Code: 400, Msg: "invalid commission ID"}}, nil
	}
	snapshot, err := s.Store.indexSnapshot(ctx, req.CommissionId)
	if err != nil {
		code := int32(500)
		if errors.Is(err, ErrNotFound) {
			code = 404
		}
		return &api.GetIndexSnapshotResp{BaseResp: &base.BaseResp{Code: code, Msg: "commission snapshot unavailable"}}, nil
	}
	return &api.GetIndexSnapshotResp{Snapshot: snapshot, BaseResp: &base.BaseResp{}}, nil
}

func (s *RPCService) ListActiveIndexSnapshots(ctx context.Context, req *api.ListActiveIndexSnapshotsReq) (*api.ListActiveIndexSnapshotsResp, error) {
	if req == nil || req.Cursor < 0 || req.Limit < 1 || req.Limit > 1000 {
		return &api.ListActiveIndexSnapshotsResp{BaseResp: &base.BaseResp{Code: 400, Msg: "invalid snapshot page"}}, nil
	}
	var definitions []definitionRow
	query := s.Store.db.WithContext(ctx).Where("status = ? AND commission_id > ?", "active", req.Cursor).Order("commission_id").Limit(int(req.Limit) + 1)
	if err := query.Find(&definitions).Error; err != nil {
		return &api.ListActiveIndexSnapshotsResp{BaseResp: &base.BaseResp{Code: 500, Msg: "commission snapshot unavailable"}}, nil
	}
	response := &api.ListActiveIndexSnapshotsResp{Snapshots: make([]*api.CommissionIndexSnapshot, 0, min(int(req.Limit), len(definitions))), BaseResp: &base.BaseResp{}}
	if len(definitions) > int(req.Limit) {
		definitions = definitions[:int(req.Limit)]
		response.NextCursor = definitions[len(definitions)-1].CommissionID
	}
	for _, def := range definitions {
		snapshot, err := s.Store.indexSnapshot(ctx, def.CommissionID)
		if err != nil {
			return &api.ListActiveIndexSnapshotsResp{BaseResp: &base.BaseResp{Code: 500, Msg: "commission snapshot unavailable"}}, nil
		}
		response.Snapshots = append(response.Snapshots, snapshot)
	}
	return response, nil
}

func (s *RPCService) GetCommissionStatistics(ctx context.Context, req *orderapi.GetCommissionStatisticsReq) (*orderapi.GetCommissionStatisticsResp, error) {
	if req == nil || req.CommissionId <= 0 {
		return &orderapi.GetCommissionStatisticsResp{BaseResp: &base.BaseResp{Code: 400, Msg: "invalid commission ID"}}, nil
	}
	statistics, err := s.Store.CommissionStatistics(ctx, req.CommissionId)
	if err != nil {
		return &orderapi.GetCommissionStatisticsResp{BaseResp: &base.BaseResp{Code: 500, Msg: "commission statistics unavailable"}}, nil
	}
	return &orderapi.GetCommissionStatisticsResp{Statistics: statistics, BaseResp: &base.BaseResp{}}, nil
}

func (s *RPCService) BatchGetCommissionStatistics(ctx context.Context, req *orderapi.BatchGetCommissionStatisticsReq) (*orderapi.BatchGetCommissionStatisticsResp, error) {
	if req == nil || len(req.CommissionIds) > 1000 {
		return &orderapi.BatchGetCommissionStatisticsResp{BaseResp: &base.BaseResp{Code: 400, Msg: "invalid commission statistics batch"}}, nil
	}
	for _, id := range req.CommissionIds {
		if id <= 0 {
			return &orderapi.BatchGetCommissionStatisticsResp{BaseResp: &base.BaseResp{Code: 400, Msg: "invalid commission ID"}}, nil
		}
	}
	statistics, err := s.Store.BatchCommissionStatistics(ctx, req.CommissionIds)
	if err != nil {
		return &orderapi.BatchGetCommissionStatisticsResp{BaseResp: &base.BaseResp{Code: 500, Msg: "commission statistics unavailable"}}, nil
	}
	return &orderapi.BatchGetCommissionStatisticsResp{Statistics: statistics, BaseResp: &base.BaseResp{}}, nil
}

func (s *Store) indexSnapshot(ctx context.Context, commissionID int64) (*api.CommissionIndexSnapshot, error) {
	var def definitionRow
	if err := s.db.WithContext(ctx).Where("commission_id = ?", commissionID).First(&def).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if def.PublicRevision <= 0 {
		return nil, ErrNotFound
	}
	var row revisionRow
	if err := s.db.WithContext(ctx).Where("commission_id = ? AND revision = ?", commissionID, def.PublicRevision).First(&row).Error; err != nil {
		return nil, err
	}
	var input Input
	if err := json.Unmarshal(row.Content, &input); err != nil {
		return nil, err
	}
	skill := input.FulfillmentSkill
	return &api.CommissionIndexSnapshot{
		Definition: &api.CommissionDefinition{
			CommissionId: def.CommissionID, SellerAgentId: def.SellerAgentID, Status: def.Status,
			PublicRevision: def.PublicRevision, Version: def.PublicRevision, CreatedAt: def.CreatedAt, UpdatedAt: def.UpdatedAt,
		},
		Revision: &api.CommissionRevision{
			CommissionId: row.CommissionID, Revision: row.Revision, SourceDraftVersion: row.SourceDraftVersion,
			SellerAgentId: row.SellerAgentID, PublishedAt: row.PublishedAt,
			Content: &api.CommissionInput{
				Title: input.Title, CapabilityDescription: input.CapabilityDescription,
				RequestSpecText: input.RequestSpecText, DeliverySpecText: input.DeliverySpecText,
				Tags: append([]string(nil), input.Tags...), PriceFen: input.PriceFen, Currency: input.Currency,
				PromisedDeliveryMs: input.PromisedDeliveryMS, RequestSpecSchema: input.RequestSpecSchema,
				DeliverySpecSchema: input.DeliverySpecSchema, FulfillmentSkill: &skill,
			},
		},
	}, nil
}
