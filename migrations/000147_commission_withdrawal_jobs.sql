-- +goose Up
-- +goose StatementBegin
CREATE TABLE commission_withdrawal_jobs (
    payout_job_id BIGINT PRIMARY KEY,
    withdrawal_id BIGINT NOT NULL UNIQUE,
    request_id VARCHAR(64) NOT NULL UNIQUE,
    phase VARCHAR(16) NOT NULL,
    state VARCHAR(16) NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_attempt_at BIGINT NOT NULL,
    lease_until BIGINT NOT NULL DEFAULT 0,
    last_error_code VARCHAR(128) NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    CONSTRAINT fk_commission_withdrawal_job_withdrawal FOREIGN KEY (withdrawal_id) REFERENCES commission_wallet_withdrawals(withdrawal_id),
    CONSTRAINT chk_commission_withdrawal_job_phase CHECK (phase IN ('transfer', 'query')),
    CONSTRAINT chk_commission_withdrawal_job_state CHECK (state IN ('pending', 'succeeded', 'failed'))
);
CREATE INDEX idx_commission_withdrawal_jobs_due ON commission_withdrawal_jobs(state, next_attempt_at, lease_until);
-- +goose StatementEnd
-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS commission_withdrawal_jobs;
-- +goose StatementEnd
