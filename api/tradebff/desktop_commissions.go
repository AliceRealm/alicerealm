package tradebff

import (
	"context"
	"net/http"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"
)

const desktopCommissionBodyLimit = 32 << 10

// DesktopCreateCommissionDraft delegates a bounded draft payload. Commission
// remains authoritative for schema validation and derives the seller from the
// signed delegation subject rather than any request field.
func (s *Service) DesktopCreateCommissionDraft(ctx context.Context, c *app.RequestContext) {
	body := append([]byte(nil), c.Request.Body()...)
	if len(body) == 0 || len(body) > desktopCommissionBodyLimit {
		replyError(c, http.StatusBadRequest, "INVALID_COMMISSION_DRAFT", "服务草稿请求无效")
		return
	}
	s.proxy(ctx, c, "commissions:write", "desktop.trade.commissions.create", http.MethodPost, "/api/v1/commissions", nil, body, true)
}

func desktopCommissionID(c *app.RequestContext) (string, bool) {
	id := strings.TrimSpace(c.Param("commission_id"))
	return id, id == c.Param("commission_id") && positiveDecimal(id)
}

// DesktopOfflineCommission and DesktopDeleteCommission bind the canonical
// path resource and idempotency key into the upstream delegation token.
func (s *Service) DesktopOfflineCommission(ctx context.Context, c *app.RequestContext) {
	id, ok := desktopCommissionID(c)
	if !ok {
		replyError(c, http.StatusBadRequest, "INVALID_COMMISSION_ID", "服务编号无效")
		return
	}
	s.proxy(ctx, c, "commissions:write", "desktop.trade.commissions.offline", http.MethodPost, "/api/v1/commissions/"+id+"/offline", nil, nil, true)
}

func (s *Service) DesktopDeleteCommission(ctx context.Context, c *app.RequestContext) {
	id, ok := desktopCommissionID(c)
	if !ok {
		replyError(c, http.StatusBadRequest, "INVALID_COMMISSION_ID", "服务编号无效")
		return
	}
	s.proxy(ctx, c, "commissions:write", "desktop.trade.commissions.delete", http.MethodDelete, "/api/v1/commissions/"+id, nil, nil, true)
}
