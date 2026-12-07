-- +goose Up
-- +goose StatementBegin
CREATE TABLE commission_wallet_kyc_browser_handoffs (
 handoff_id BIGINT PRIMARY KEY, verification_id BIGINT NOT NULL, agent_id BIGINT NOT NULL, binding_id BIGINT NOT NULL,
 ticket_hash CHAR(64) NOT NULL, state_hash CHAR(64) NOT NULL DEFAULT '', browser_hash CHAR(64) NOT NULL DEFAULT '',
 stage VARCHAR(16) NOT NULL, ticket_expires_at BIGINT NOT NULL, callback_expires_at BIGINT NOT NULL DEFAULT 0,
 consumed_at BIGINT NOT NULL DEFAULT 0, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
 CONSTRAINT fk_commission_wallet_kyc_browser_verification FOREIGN KEY (verification_id) REFERENCES commission_wallet_kyc_verifications(verification_id),
 CONSTRAINT chk_commission_wallet_kyc_browser_stage CHECK (stage IN ('issued','launched','consumed','expired'))
);
CREATE UNIQUE INDEX uq_commission_wallet_kyc_browser_ticket ON commission_wallet_kyc_browser_handoffs(ticket_hash);
CREATE INDEX idx_commission_wallet_kyc_browser_verification ON commission_wallet_kyc_browser_handoffs(verification_id, handoff_id DESC);
CREATE INDEX idx_commission_wallet_kyc_browser_expiry ON commission_wallet_kyc_browser_handoffs(stage, ticket_expires_at, callback_expires_at);
-- +goose StatementEnd
-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS commission_wallet_kyc_browser_handoffs;
-- +goose StatementEnd
