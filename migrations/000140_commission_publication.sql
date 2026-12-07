-- +goose Up
-- +goose StatementBegin
CREATE TABLE commission_revisions (
    commission_id       BIGINT NOT NULL,
    revision            BIGINT NOT NULL,
    source_draft_version BIGINT NOT NULL,
    seller_agent_id     BIGINT NOT NULL,
    content             JSONB NOT NULL,
    published_at        BIGINT NOT NULL,

    PRIMARY KEY (commission_id, revision),
    CONSTRAINT fk_commission_revision_definition
        FOREIGN KEY (commission_id) REFERENCES commission_definitions(commission_id),
    CONSTRAINT chk_commission_revision_number CHECK (revision > 0),
    CONSTRAINT chk_commission_revision_draft CHECK (source_draft_version > 0),
    CONSTRAINT chk_commission_revision_content CHECK (jsonb_typeof(content) = 'object')
);

CREATE TABLE commission_moderations (
    moderation_id       BIGINT PRIMARY KEY,
    commission_id       BIGINT NOT NULL,
    seller_agent_id     BIGINT NOT NULL,
    draft_version       BIGINT NOT NULL,
    definition_version  BIGINT NOT NULL,
    snapshot             JSONB NOT NULL,
    status               VARCHAR(16) NOT NULL,
    decision             VARCHAR(16) NOT NULL DEFAULT '',
    flag                 VARCHAR(128) NOT NULL DEFAULT '',
    field                VARCHAR(128) NOT NULL DEFAULT '',
    reason               TEXT NOT NULL DEFAULT '',
    reviewer             VARCHAR(200) NOT NULL DEFAULT '',
    review_decision      VARCHAR(16) NOT NULL DEFAULT '',
    review_reason        TEXT NOT NULL DEFAULT '',
    reviewed_at          BIGINT NOT NULL DEFAULT 0,
    notification_version BIGINT NOT NULL DEFAULT 1,
    created_at           BIGINT NOT NULL,
    updated_at           BIGINT NOT NULL,

    CONSTRAINT fk_commission_moderation_definition
        FOREIGN KEY (commission_id) REFERENCES commission_definitions(commission_id),
    CONSTRAINT uq_commission_moderation_draft UNIQUE (commission_id, draft_version),
    CONSTRAINT chk_commission_moderation_draft CHECK (draft_version > 0),
    CONSTRAINT chk_commission_moderation_definition_version CHECK (definition_version > 0),
    CONSTRAINT chk_commission_moderation_snapshot CHECK (jsonb_typeof(snapshot) = 'object'),
    CONSTRAINT chk_commission_moderation_status
        CHECK (status IN ('pending', 'processing', 'pass', 'review', 'reject', 'failed', 'stale', 'published')),
    CONSTRAINT chk_commission_moderation_notification_version CHECK (notification_version > 0)
);
CREATE INDEX idx_commission_moderations_queue
    ON commission_moderations(status, moderation_id DESC);
CREATE INDEX idx_commission_moderations_owner
    ON commission_moderations(seller_agent_id, commission_id, moderation_id DESC);

CREATE TABLE commission_outbox (
    event_id          BIGINT PRIMARY KEY,
    stream            VARCHAR(128) NOT NULL,
    topic             VARCHAR(128) NOT NULL,
    aggregate_type    VARCHAR(64) NOT NULL,
    aggregate_id      BIGINT NOT NULL,
    aggregate_version BIGINT NOT NULL,
    payload_json      JSONB NOT NULL,
    occurred_at       BIGINT NOT NULL,
    published_at      BIGINT NOT NULL DEFAULT 0,
    publish_attempts  INTEGER NOT NULL DEFAULT 0,
    last_error        TEXT NOT NULL DEFAULT '',

    CONSTRAINT chk_commission_outbox_aggregate_id CHECK (aggregate_id > 0),
    CONSTRAINT chk_commission_outbox_aggregate_version CHECK (aggregate_version > 0),
    CONSTRAINT chk_commission_outbox_payload CHECK (jsonb_typeof(payload_json) = 'object')
);
CREATE INDEX idx_commission_outbox_pending
    ON commission_outbox(event_id) WHERE published_at = 0;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS commission_outbox;
DROP TABLE IF EXISTS commission_moderations;
DROP TABLE IF EXISTS commission_revisions;
-- +goose StatementEnd
