-- +goose Up
-- +goose StatementBegin
CREATE TABLE commission_wallet_bindings (
    binding_id BIGINT PRIMARY KEY,
    agent_id BIGINT NOT NULL,
    provider VARCHAR(24) NOT NULL,
    provider_user_id VARCHAR(200) NOT NULL,
    masked_display VARCHAR(200) NOT NULL,
    state VARCHAR(16) NOT NULL,
    kyc_status VARCHAR(24) NOT NULL DEFAULT 'not_assessed',
    cooling_until BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    CONSTRAINT chk_commission_wallet_binding_provider CHECK (provider = 'alipay'),
    CONSTRAINT chk_commission_wallet_binding_state CHECK (state IN ('active', 'superseded')),
    CONSTRAINT chk_commission_wallet_binding_kyc CHECK (kyc_status IN ('not_assessed', 'pending', 'verified', 'rejected', 'failed', 'expired'))
);
CREATE UNIQUE INDEX uq_commission_wallet_binding_active_agent ON commission_wallet_bindings(agent_id) WHERE state = 'active';

CREATE TABLE commission_payout_authorizations (
    authorization_hash CHAR(64) PRIMARY KEY,
    agent_id BIGINT NOT NULL,
    provider VARCHAR(24) NOT NULL,
    provider_user_id VARCHAR(200) NOT NULL,
    masked_display VARCHAR(200) NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    CONSTRAINT chk_commission_payout_authorization_provider CHECK (provider = 'alipay')
);
CREATE INDEX idx_commission_payout_authorizations_expiry ON commission_payout_authorizations(expires_at);

CREATE TABLE commission_wallet_withdrawals (
    withdrawal_id BIGINT PRIMARY KEY,
    agent_id BIGINT NOT NULL,
    binding_id BIGINT NOT NULL,
    amount_fen BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    state VARCHAR(16) NOT NULL,
    provider VARCHAR(24) NOT NULL,
    provider_operation_reference VARCHAR(200) NOT NULL DEFAULT '',
    last_error_code VARCHAR(128) NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    settled_at BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT fk_commission_wallet_withdrawal_binding FOREIGN KEY (binding_id) REFERENCES commission_wallet_bindings(binding_id),
    CONSTRAINT chk_commission_wallet_withdrawal_money CHECK (amount_fen > 0 AND currency = 'CNY'),
    CONSTRAINT chk_commission_wallet_withdrawal_state CHECK (state IN ('pending', 'unknown', 'succeeded', 'failed')),
    CONSTRAINT chk_commission_wallet_withdrawal_provider CHECK (provider = 'alipay')
);
CREATE INDEX idx_commission_wallet_withdrawals_agent ON commission_wallet_withdrawals(agent_id, withdrawal_id DESC);

CREATE TABLE commission_wallet_mutation_receipts (
    agent_id BIGINT NOT NULL,
    operation VARCHAR(80) NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    request_hash CHAR(64) NOT NULL,
    response_json JSONB NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY(agent_id, operation, idempotency_key)
);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS commission_wallet_mutation_receipts;
DROP TABLE IF EXISTS commission_wallet_withdrawals;
DROP TABLE IF EXISTS commission_payout_authorizations;
DROP TABLE IF EXISTS commission_wallet_bindings;
-- +goose StatementEnd
