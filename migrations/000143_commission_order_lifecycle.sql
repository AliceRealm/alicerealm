-- +goose Up
-- +goose StatementBegin
ALTER TABLE commission_orders DROP CONSTRAINT chk_commission_order_state;
ALTER TABLE commission_orders
    ADD COLUMN price_fen BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN currency CHAR(3) NOT NULL DEFAULT 'CNY',
    ADD COLUMN platform_fee_fen BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN seller_net_fen BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN payment_state VARCHAR(24) NOT NULL DEFAULT 'not_started',
    ADD COLUMN payment_provider VARCHAR(24) NOT NULL DEFAULT '',
    ADD COLUMN payment_provider_order_id VARCHAR(200) NOT NULL DEFAULT '',
    ADD COLUMN paid_at BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN refund_started_at BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN refunded_at BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN delivery_snapshot_id BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN delivered_at BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN buyer_confirm_due_at BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN completed_at BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN completion_kind VARCHAR(24) NOT NULL DEFAULT '',
    ADD COLUMN settlement_state VARCHAR(24) NOT NULL DEFAULT 'not_started';

UPDATE commission_orders
SET price_fen = (contract->>'price_fen')::BIGINT,
    currency = contract->>'currency',
    platform_fee_fen = ((contract->>'price_fen')::BIGINT * 20) / 100,
    seller_net_fen = (contract->>'price_fen')::BIGINT - (((contract->>'price_fen')::BIGINT * 20) / 100);

ALTER TABLE commission_orders
    ADD CONSTRAINT chk_commission_order_state CHECK (state IN (
        'awaiting_seller', 'pending_payment', 'in_progress', 'validating',
        'awaiting_buyer_confirmation', 'refund_pending', 'refunded',
        'cancelled', 'completed'
    )),
    ADD CONSTRAINT chk_commission_order_money CHECK (
        price_fen >= 0 AND platform_fee_fen >= 0 AND seller_net_fen >= 0 AND
        platform_fee_fen + seller_net_fen = price_fen AND currency = 'CNY'
    ),
    ADD CONSTRAINT chk_commission_order_payment_state CHECK (
        payment_state IN ('not_started', 'pending', 'paid', 'refund_pending', 'refunded')
    ),
    ADD CONSTRAINT chk_commission_order_settlement_state CHECK (
        settlement_state IN ('not_started', 'unmatured', 'matured', 'reversed')
    ),
    ADD CONSTRAINT chk_commission_order_completion_kind CHECK (
        completion_kind IN ('', 'buyer_confirmed', 'confirmation_timeout')
    );

CREATE UNIQUE INDEX idx_commission_orders_payment_provider_order
    ON commission_orders(payment_provider, payment_provider_order_id)
    WHERE payment_provider <> '' AND payment_provider_order_id <> '';
CREATE INDEX idx_commission_orders_payment_due
    ON commission_orders(payment_due_at) WHERE state = 'pending_payment';
CREATE INDEX idx_commission_orders_confirmation_due
    ON commission_orders(buyer_confirm_due_at) WHERE state = 'awaiting_buyer_confirmation';

CREATE TABLE commission_payment_events (
    payment_event_id          BIGINT PRIMARY KEY,
    order_id                  BIGINT NOT NULL,
    provider                  VARCHAR(24) NOT NULL,
    provider_event_id         VARCHAR(200) NOT NULL,
    provider_order_id         VARCHAR(200) NOT NULL,
    event_kind                VARCHAR(32) NOT NULL,
    amount_fen                BIGINT NOT NULL,
    currency                  CHAR(3) NOT NULL,
    occurred_at               BIGINT NOT NULL,
    created_at                BIGINT NOT NULL,
    CONSTRAINT fk_commission_payment_event_order FOREIGN KEY (order_id) REFERENCES commission_orders(order_id),
    CONSTRAINT chk_commission_payment_event_kind CHECK (event_kind IN ('paid', 'refund_started', 'refunded')),
    CONSTRAINT chk_commission_payment_event_money CHECK (amount_fen >= 0 AND currency = 'CNY'),
    CONSTRAINT uq_commission_payment_provider_event UNIQUE(provider, provider_event_id)
);
CREATE INDEX idx_commission_payment_events_order ON commission_payment_events(order_id, payment_event_id);

CREATE TABLE commission_wallet_accounts (
    agent_id          BIGINT PRIMARY KEY,
    total_fen         BIGINT NOT NULL DEFAULT 0,
    unmatured_fen     BIGINT NOT NULL DEFAULT 0,
    reserved_fen      BIGINT NOT NULL DEFAULT 0,
    withdrawn_fen     BIGINT NOT NULL DEFAULT 0,
    currency          CHAR(3) NOT NULL DEFAULT 'CNY',
    updated_at        BIGINT NOT NULL,
    CONSTRAINT chk_commission_wallet_amounts CHECK (
        total_fen >= 0 AND unmatured_fen >= 0 AND reserved_fen >= 0 AND withdrawn_fen >= 0
    ),
    CONSTRAINT chk_commission_wallet_currency CHECK (currency = 'CNY')
);

CREATE TABLE commission_wallet_credits (
    credit_id          BIGINT PRIMARY KEY,
    order_id           BIGINT NOT NULL UNIQUE,
    seller_agent_id    BIGINT NOT NULL,
    gross_fen          BIGINT NOT NULL,
    platform_fee_fen   BIGINT NOT NULL,
    net_fen            BIGINT NOT NULL,
    currency           CHAR(3) NOT NULL,
    state              VARCHAR(16) NOT NULL,
    matures_at         BIGINT NOT NULL,
    created_at         BIGINT NOT NULL,
    updated_at         BIGINT NOT NULL,
    CONSTRAINT fk_commission_wallet_credit_order FOREIGN KEY (order_id) REFERENCES commission_orders(order_id),
    CONSTRAINT chk_commission_wallet_credit_money CHECK (
        gross_fen >= 0 AND platform_fee_fen >= 0 AND net_fen >= 0 AND
        platform_fee_fen + net_fen = gross_fen AND currency = 'CNY'
    ),
    CONSTRAINT chk_commission_wallet_credit_state CHECK (state IN ('unmatured', 'matured', 'reversed'))
);
CREATE INDEX idx_commission_wallet_credits_seller ON commission_wallet_credits(seller_agent_id, credit_id DESC);
CREATE INDEX idx_commission_wallet_credits_maturity ON commission_wallet_credits(matures_at) WHERE state = 'unmatured';
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS commission_wallet_credits;
DROP TABLE IF EXISTS commission_wallet_accounts;
DROP TABLE IF EXISTS commission_payment_events;
DROP INDEX IF EXISTS idx_commission_orders_confirmation_due;
DROP INDEX IF EXISTS idx_commission_orders_payment_due;
DROP INDEX IF EXISTS idx_commission_orders_payment_provider_order;
ALTER TABLE commission_orders DROP CONSTRAINT chk_commission_order_completion_kind;
ALTER TABLE commission_orders DROP CONSTRAINT chk_commission_order_settlement_state;
ALTER TABLE commission_orders DROP CONSTRAINT chk_commission_order_payment_state;
ALTER TABLE commission_orders DROP CONSTRAINT chk_commission_order_money;
ALTER TABLE commission_orders DROP CONSTRAINT chk_commission_order_state;
ALTER TABLE commission_orders
    DROP COLUMN settlement_state,
    DROP COLUMN completion_kind,
    DROP COLUMN completed_at,
    DROP COLUMN buyer_confirm_due_at,
    DROP COLUMN delivered_at,
    DROP COLUMN delivery_snapshot_id,
    DROP COLUMN refunded_at,
    DROP COLUMN refund_started_at,
    DROP COLUMN paid_at,
    DROP COLUMN payment_provider_order_id,
    DROP COLUMN payment_provider,
    DROP COLUMN payment_state,
    DROP COLUMN seller_net_fen,
    DROP COLUMN platform_fee_fen,
    DROP COLUMN currency,
    DROP COLUMN price_fen;
ALTER TABLE commission_orders
    ADD CONSTRAINT chk_commission_order_state CHECK (state IN ('awaiting_seller', 'pending_payment', 'cancelled'));
-- +goose StatementEnd
