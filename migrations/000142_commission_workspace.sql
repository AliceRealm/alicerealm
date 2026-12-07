-- +goose Up
-- +goose StatementBegin
CREATE TABLE commission_order_preparations (
    preparation_id       BIGINT PRIMARY KEY,
    buyer_agent_id       BIGINT NOT NULL,
    seller_agent_id      BIGINT NOT NULL,
    commission_id        BIGINT NOT NULL,
    commission_revision  BIGINT NOT NULL,
    contract             JSONB NOT NULL,
    impression_id        VARCHAR(128) NOT NULL DEFAULT '',
    input_manifest       JSONB NOT NULL,
    finalized_order_id   BIGINT,
    expires_at           BIGINT NOT NULL,
    created_at           BIGINT NOT NULL,
    updated_at           BIGINT NOT NULL,
    CONSTRAINT fk_commission_preparation_revision FOREIGN KEY (commission_id, commission_revision)
        REFERENCES commission_revisions(commission_id, revision),
    CONSTRAINT chk_commission_preparation_parties CHECK (buyer_agent_id > 0 AND seller_agent_id > 0 AND buyer_agent_id <> seller_agent_id),
    CONSTRAINT chk_commission_preparation_manifest CHECK (jsonb_typeof(input_manifest) = 'array')
);
CREATE INDEX idx_commission_order_preparations_buyer ON commission_order_preparations(buyer_agent_id, preparation_id DESC);

CREATE TABLE commission_workspace_receipts (
    actor_agent_id  BIGINT NOT NULL,
    operation       VARCHAR(64) NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    request_hash    CHAR(64) NOT NULL,
    resource_id     BIGINT NOT NULL,
    response_json   JSONB NOT NULL,
    created_at      BIGINT NOT NULL,
    PRIMARY KEY (actor_agent_id, operation, idempotency_key),
    CONSTRAINT chk_commission_workspace_receipt_response CHECK (jsonb_typeof(response_json) = 'object')
);

CREATE TABLE commission_workspace_objects (
    object_id          BIGINT PRIMARY KEY,
    preparation_id    BIGINT,
    order_id           BIGINT,
    uploader_agent_id  BIGINT NOT NULL,
    file_role          VARCHAR(16) NOT NULL,
    logical_path       TEXT NOT NULL,
    object_key         TEXT NOT NULL UNIQUE,
    byte_size          BIGINT NOT NULL,
    sha256             CHAR(64) NOT NULL,
    status             VARCHAR(16) NOT NULL,
    created_at         BIGINT NOT NULL,
    confirmed_at       BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT fk_commission_workspace_preparation FOREIGN KEY (preparation_id) REFERENCES commission_order_preparations(preparation_id),
    CONSTRAINT fk_commission_workspace_order FOREIGN KEY (order_id) REFERENCES commission_orders(order_id),
    CONSTRAINT chk_commission_workspace_owner CHECK ((preparation_id IS NOT NULL) <> (order_id IS NOT NULL)),
    CONSTRAINT chk_commission_workspace_role CHECK (file_role IN ('input', 'output')),
    CONSTRAINT chk_commission_workspace_status CHECK (status IN ('pending', 'confirmed')),
    CONSTRAINT chk_commission_workspace_size CHECK (byte_size >= 0)
);
CREATE INDEX idx_commission_workspace_preparation_path ON commission_workspace_objects(preparation_id, logical_path) WHERE preparation_id IS NOT NULL;
CREATE INDEX idx_commission_workspace_order_path ON commission_workspace_objects(order_id, logical_path) WHERE order_id IS NOT NULL;

CREATE TABLE commission_workspace_snapshots (
    snapshot_id BIGINT PRIMARY KEY,
    order_id    BIGINT NOT NULL,
    created_at  BIGINT NOT NULL,
    CONSTRAINT fk_commission_workspace_snapshot_order FOREIGN KEY (order_id) REFERENCES commission_orders(order_id)
);
CREATE INDEX idx_commission_workspace_snapshots_order ON commission_workspace_snapshots(order_id, snapshot_id);

CREATE TABLE commission_workspace_snapshot_entries (
    snapshot_id  BIGINT NOT NULL,
    logical_path TEXT NOT NULL,
    object_id    BIGINT NOT NULL,
    file_role    VARCHAR(16) NOT NULL,
    PRIMARY KEY (snapshot_id, logical_path),
    CONSTRAINT fk_commission_workspace_entry_snapshot FOREIGN KEY (snapshot_id) REFERENCES commission_workspace_snapshots(snapshot_id),
    CONSTRAINT fk_commission_workspace_entry_object FOREIGN KEY (object_id) REFERENCES commission_workspace_objects(object_id),
    CONSTRAINT chk_commission_workspace_entry_role CHECK (file_role IN ('input', 'output'))
);

INSERT INTO commission_workspace_snapshots(snapshot_id, order_id, created_at)
SELECT current_snapshot_id, order_id, created_at FROM commission_orders;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS commission_workspace_snapshot_entries;
DROP TABLE IF EXISTS commission_workspace_snapshots;
DROP TABLE IF EXISTS commission_workspace_objects;
DROP TABLE IF EXISTS commission_workspace_receipts;
DROP TABLE IF EXISTS commission_order_preparations;
-- +goose StatementEnd
