-- +goose Up
-- +goose StatementBegin
CREATE TABLE commission_definitions (
    commission_id     BIGINT PRIMARY KEY,
    seller_agent_id   BIGINT NOT NULL,
    status            VARCHAR(16) NOT NULL DEFAULT 'draft',
    draft_version     BIGINT NOT NULL DEFAULT 1,
    public_revision   BIGINT NOT NULL DEFAULT 0,
    created_at        BIGINT NOT NULL,
    updated_at        BIGINT NOT NULL,

    CONSTRAINT chk_commission_definition_status
        CHECK (status IN ('draft', 'active', 'offline')),
    CONSTRAINT chk_commission_draft_version CHECK (draft_version > 0),
    CONSTRAINT chk_commission_public_revision CHECK (public_revision >= 0)
);
CREATE INDEX idx_commission_definitions_seller
    ON commission_definitions(seller_agent_id, commission_id DESC);

CREATE TABLE commission_drafts (
    commission_id BIGINT NOT NULL,
    draft_version BIGINT NOT NULL,
    content       JSONB NOT NULL,
    created_at    BIGINT NOT NULL,

    PRIMARY KEY (commission_id, draft_version),
    CONSTRAINT fk_commission_drafts_definition
        FOREIGN KEY (commission_id) REFERENCES commission_definitions(commission_id),
    CONSTRAINT chk_commission_drafts_version CHECK (draft_version > 0),
    CONSTRAINT chk_commission_drafts_object CHECK (jsonb_typeof(content) = 'object')
);

CREATE TABLE commission_mutation_receipts (
    seller_agent_id BIGINT NOT NULL,
    operation       VARCHAR(64) NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    request_hash    CHAR(64) NOT NULL,
    commission_id   BIGINT NOT NULL,
    response_json   JSONB NOT NULL,
    created_at      BIGINT NOT NULL,

    PRIMARY KEY (seller_agent_id, operation, idempotency_key),
    CONSTRAINT fk_commission_receipt_definition
        FOREIGN KEY (commission_id) REFERENCES commission_definitions(commission_id),
    CONSTRAINT chk_commission_receipt_response CHECK (jsonb_typeof(response_json) = 'object')
);

CREATE TABLE commission_audit_events (
    event_id        BIGINT PRIMARY KEY,
    commission_id   BIGINT NOT NULL,
    seller_agent_id BIGINT NOT NULL,
    event_type      VARCHAR(32) NOT NULL,
    draft_version   BIGINT NOT NULL,
    payload_json    JSONB NOT NULL DEFAULT '{}'::JSONB,
    created_at      BIGINT NOT NULL,

    CONSTRAINT fk_commission_audit_definition
        FOREIGN KEY (commission_id) REFERENCES commission_definitions(commission_id),
    CONSTRAINT chk_commission_audit_version CHECK (draft_version > 0),
    CONSTRAINT chk_commission_audit_payload CHECK (jsonb_typeof(payload_json) = 'object')
);
CREATE INDEX idx_commission_audit_commission
    ON commission_audit_events(commission_id, event_id);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS commission_audit_events;
DROP TABLE IF EXISTS commission_mutation_receipts;
DROP TABLE IF EXISTS commission_drafts;
DROP TABLE IF EXISTS commission_definitions;
-- +goose StatementEnd
