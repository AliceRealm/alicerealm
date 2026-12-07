-- +goose Up
-- +goose StatementBegin
CREATE TABLE commission_orders (
    order_id              BIGINT PRIMARY KEY,
    commission_id         BIGINT NOT NULL,
    commission_revision   BIGINT NOT NULL,
    buyer_agent_id        BIGINT NOT NULL,
    seller_agent_id       BIGINT NOT NULL,
    version               BIGINT NOT NULL DEFAULT 1,
    state                 VARCHAR(40) NOT NULL,
    current_snapshot_id   BIGINT NOT NULL,
    execution_revision    BIGINT NOT NULL DEFAULT 1,
    contract              JSONB NOT NULL,
    buyer_input           TEXT NOT NULL DEFAULT '',
    impression_id         VARCHAR(128) NOT NULL DEFAULT '',
    reason                TEXT NOT NULL DEFAULT '',
    payment_due_at        BIGINT NOT NULL DEFAULT 0,
    created_at            BIGINT NOT NULL,
    updated_at            BIGINT NOT NULL,

    CONSTRAINT fk_commission_orders_revision
        FOREIGN KEY (commission_id, commission_revision)
        REFERENCES commission_revisions(commission_id, revision),
    CONSTRAINT chk_commission_order_parties CHECK (buyer_agent_id > 0 AND seller_agent_id > 0 AND buyer_agent_id <> seller_agent_id),
    CONSTRAINT chk_commission_order_version CHECK (version > 0 AND commission_revision > 0 AND current_snapshot_id > 0 AND execution_revision > 0),
    CONSTRAINT chk_commission_order_state CHECK (state IN ('awaiting_seller', 'pending_payment', 'cancelled')),
    CONSTRAINT chk_commission_order_contract CHECK (jsonb_typeof(contract) = 'object')
);
CREATE INDEX idx_commission_orders_buyer ON commission_orders(buyer_agent_id, order_id DESC);
CREATE INDEX idx_commission_orders_seller ON commission_orders(seller_agent_id, order_id DESC);

CREATE TABLE commission_order_mutation_receipts (
    actor_agent_id  BIGINT NOT NULL,
    operation       VARCHAR(64) NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    request_hash    CHAR(64) NOT NULL,
    order_id        BIGINT NOT NULL,
    response_json   JSONB NOT NULL,
    created_at      BIGINT NOT NULL,

    PRIMARY KEY (actor_agent_id, operation, idempotency_key),
    CONSTRAINT fk_commission_order_receipt_order FOREIGN KEY (order_id) REFERENCES commission_orders(order_id),
    CONSTRAINT chk_commission_order_receipt_response CHECK (jsonb_typeof(response_json) = 'object')
);

CREATE TABLE commission_order_events (
    event_id       BIGINT PRIMARY KEY,
    order_id       BIGINT NOT NULL,
    order_version  BIGINT NOT NULL,
    event_kind     VARCHAR(64) NOT NULL,
    actor_agent_id BIGINT NOT NULL,
    actor_role     VARCHAR(16) NOT NULL,
    from_state     VARCHAR(40) NOT NULL,
    to_state       VARCHAR(40) NOT NULL,
    reason         TEXT NOT NULL DEFAULT '',
    occurred_at    BIGINT NOT NULL,

    CONSTRAINT fk_commission_order_event_order FOREIGN KEY (order_id) REFERENCES commission_orders(order_id),
    CONSTRAINT chk_commission_order_event_version CHECK (order_version > 0),
    CONSTRAINT chk_commission_order_event_role CHECK (actor_role IN ('buyer', 'seller', 'system'))
);
CREATE INDEX idx_commission_order_events_order ON commission_order_events(order_id, event_id);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS commission_order_events;
DROP TABLE IF EXISTS commission_order_mutation_receipts;
DROP TABLE IF EXISTS commission_orders;
-- +goose StatementEnd
