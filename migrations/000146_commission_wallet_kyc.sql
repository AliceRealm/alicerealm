-- +goose Up
-- +goose StatementBegin
CREATE TABLE commission_wallet_kyc_verifications (
 verification_id BIGINT PRIMARY KEY, agent_id BIGINT NOT NULL, binding_id BIGINT NOT NULL,
 provider VARCHAR(24) NOT NULL, provider_verification_id VARCHAR(200) NOT NULL,
 state VARCHAR(24) NOT NULL, expires_at BIGINT NOT NULL, authorization_expires_at BIGINT NOT NULL DEFAULT 0,
 verified_at BIGINT NOT NULL DEFAULT 0, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
 CONSTRAINT fk_commission_wallet_kyc_binding FOREIGN KEY (binding_id) REFERENCES commission_wallet_bindings(binding_id),
 CONSTRAINT chk_commission_wallet_kyc_provider CHECK (provider='alipay'),
 CONSTRAINT chk_commission_wallet_kyc_state CHECK (state IN ('preparing','pending','verified','rejected','failed','expired'))
);
CREATE UNIQUE INDEX uq_commission_wallet_kyc_active_binding ON commission_wallet_kyc_verifications(binding_id) WHERE state IN ('preparing','pending');
CREATE INDEX idx_commission_wallet_kyc_agent ON commission_wallet_kyc_verifications(agent_id, verification_id DESC);
-- +goose StatementEnd
-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS commission_wallet_kyc_verifications;
-- +goose StatementEnd
