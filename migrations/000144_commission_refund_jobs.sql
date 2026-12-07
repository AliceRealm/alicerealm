-- +goose Up
-- +goose StatementBegin
CREATE TABLE commission_refund_jobs (
    refund_job_id              BIGINT PRIMARY KEY,
    order_id                   BIGINT NOT NULL UNIQUE,
    provider                   VARCHAR(24) NOT NULL,
    provider_order_id          VARCHAR(200) NOT NULL,
    out_request_no             VARCHAR(64) NOT NULL UNIQUE,
    amount_fen                 BIGINT NOT NULL,
    currency                   CHAR(3) NOT NULL,
    reason                     VARCHAR(500) NOT NULL DEFAULT '',
    phase                      VARCHAR(16) NOT NULL DEFAULT 'refund',
    state                      VARCHAR(16) NOT NULL DEFAULT 'pending',
    attempt_count              INTEGER NOT NULL DEFAULT 0,
    next_attempt_at            BIGINT NOT NULL,
    lease_until                BIGINT NOT NULL DEFAULT 0,
    last_error_code            VARCHAR(128) NOT NULL DEFAULT '',
    created_at                 BIGINT NOT NULL,
    updated_at                 BIGINT NOT NULL,
    CONSTRAINT fk_commission_refund_job_order FOREIGN KEY (order_id) REFERENCES commission_orders(order_id),
    CONSTRAINT chk_commission_refund_job_money CHECK (amount_fen > 0 AND currency = 'CNY'),
    CONSTRAINT chk_commission_refund_job_phase CHECK (phase IN ('refund', 'query')),
    CONSTRAINT chk_commission_refund_job_state CHECK (state IN ('pending', 'succeeded')),
    CONSTRAINT chk_commission_refund_job_attempts CHECK (attempt_count >= 0)
);
CREATE INDEX idx_commission_refund_jobs_ready
    ON commission_refund_jobs(next_attempt_at, refund_job_id)
    WHERE state = 'pending';
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS commission_refund_jobs;
-- +goose StatementEnd
