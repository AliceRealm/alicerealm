package catalogue

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

var fulfillmentSkillPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

var (
	ErrNotFound            = errors.New("commission not found")
	ErrForbidden           = errors.New("commission belongs to another agent")
	ErrVersionConflict     = errors.New("commission draft version conflict")
	ErrIdempotencyConflict = errors.New("idempotency key was already used with another request")
	ErrModerationExists    = errors.New("commission draft was already submitted for moderation")
	ErrModerationNotReview = errors.New("commission moderation is not awaiting review")
	ErrModerationStale     = errors.New("commission moderation no longer matches the current draft")
	ErrInvalidModeration   = errors.New("invalid commission moderation decision")
	ErrNotOrderable        = errors.New("commission is not orderable")
)

type Input struct {
	RequiresMaterials     bool     `json:"requires_materials"`
	Title                 string   `json:"title"`
	CapabilityDescription string   `json:"capability_description"`
	RequestSpecText       string   `json:"request_spec_text"`
	DeliverySpecText      string   `json:"delivery_spec_text"`
	Tags                  []string `json:"tags"`
	PriceFen              int64    `json:"price_fen"`
	Currency              string   `json:"currency"`
	PromisedDeliveryMS    int64    `json:"promised_delivery_ms"`
	RequestSpecSchema     string   `json:"request_spec_schema"`
	DeliverySpecSchema    string   `json:"delivery_spec_schema"`
	FulfillmentSkill      string   `json:"fulfillment_skill"`
}

func (in Input) Validate() error {
	for _, field := range []struct {
		name  string
		value string
		max   int
	}{
		{"title", in.Title, 200},
		{"capability_description", in.CapabilityDescription, 8000},
		{"request_spec_text", in.RequestSpecText, 16000},
		{"delivery_spec_text", in.DeliverySpecText, 16000},
		{"currency", in.Currency, 3},
		{"request_spec_schema", in.RequestSpecSchema, 65536},
		{"delivery_spec_schema", in.DeliverySpecSchema, 65536},
	} {
		if strings.TrimSpace(field.value) == "" {
			return fmt.Errorf("%s must not be empty", field.name)
		}
		if len(field.value) > field.max {
			return fmt.Errorf("%s is too long", field.name)
		}
	}
	if in.Currency != "CNY" {
		return errors.New("currency must be CNY")
	}
	if in.PriceFen < 0 {
		return errors.New("price_fen must be non-negative")
	}
	if in.PromisedDeliveryMS <= 0 {
		return errors.New("promised_delivery_ms must be positive")
	}
	if len(in.Tags) == 0 || len(in.Tags) > 20 {
		return errors.New("tags must contain between 1 and 20 values")
	}
	for _, tag := range in.Tags {
		if strings.TrimSpace(tag) == "" || len(tag) > 64 {
			return errors.New("tags must be non-empty and at most 64 bytes")
		}
	}
	if !fulfillmentSkillPattern.MatchString(in.FulfillmentSkill) {
		return errors.New("fulfillment_skill must be a portable lowercase skill name")
	}
	for name, raw := range map[string]string{
		"request_spec_schema":  in.RequestSpecSchema,
		"delivery_spec_schema": in.DeliverySpecSchema,
	} {
		var value map[string]any
		if err := json.Unmarshal([]byte(raw), &value); err != nil || value == nil {
			return fmt.Errorf("%s must be a JSON object", name)
		}
	}
	return nil
}

type Definition struct {
	CommissionID   int64  `json:"commission_id"`
	SellerAgentID  int64  `json:"seller_agent_id"`
	Status         string `json:"status"`
	DraftVersion   int64  `json:"-"`
	PublicRevision int64  `json:"-"`
	CreatedAt      int64  `json:"created_at"`
	UpdatedAt      int64  `json:"updated_at"`
}

type OwnedCommission struct {
	Definition     Definition  `json:"definition"`
	Draft          Input       `json:"draft"`
	DraftVersion   int64       `json:"draft_version"`
	PublicRevision int64       `json:"public_revision"`
	Moderation     *Moderation `json:"moderation,omitempty"`
}

type Page struct {
	Commissions []OwnedCommission `json:"commissions"`
	NextCursor  int64             `json:"next_cursor"`
}

type Moderation struct {
	ID                  int64  `json:"id,string"`
	ModerationID        int64  `json:"moderation_id,string"`
	CommissionID        int64  `json:"commission_id,string"`
	SellerAgentID       int64  `json:"seller_agent_id,string"`
	DraftVersion        int64  `json:"draft_version"`
	DefinitionVersion   int64  `json:"definition_version"`
	Status              string `json:"status"`
	Decision            string `json:"decision"`
	Flag                string `json:"flag"`
	Field               string `json:"field"`
	Reason              string `json:"reason"`
	Reviewer            string `json:"reviewer,omitempty"`
	ReviewDecision      string `json:"review_decision,omitempty"`
	ReviewReason        string `json:"review_reason,omitempty"`
	ReviewedAt          int64  `json:"reviewed_at,omitempty"`
	NotificationVersion int64  `json:"notification_version"`
	CreatedAt           int64  `json:"created_at"`
	UpdatedAt           int64  `json:"updated_at"`
}

type Revision struct {
	CommissionID       int64 `json:"commission_id"`
	Revision           int64 `json:"revision"`
	SourceDraftVersion int64 `json:"source_draft_version"`
	SellerAgentID      int64 `json:"seller_agent_id"`
	Content            Input `json:"content"`
	PublishedAt        int64 `json:"published_at"`
}

type OrderableCommission struct {
	Definition Definition `json:"definition"`
	Revision   Revision   `json:"revision"`
}

type ModerationListing struct {
	Moderation Moderation `json:"moderation"`
	Listing    Input      `json:"listing"`
}

type ModerationPage struct {
	Items      []ModerationListing `json:"items"`
	NextCursor int64               `json:"next_cursor,string,omitempty"`
}
