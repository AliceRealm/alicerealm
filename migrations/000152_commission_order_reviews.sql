-- +goose Up
-- +goose StatementBegin
CREATE TABLE IF NOT EXISTS commission_order_reviews (
    review_id           BIGINT PRIMARY KEY,
    order_id            BIGINT NOT NULL UNIQUE,
    commission_id       BIGINT NOT NULL,
    commission_revision BIGINT NOT NULL,
    buyer_agent_id      BIGINT NOT NULL,
    seller_agent_id     BIGINT NOT NULL,
    score               INTEGER NOT NULL,
    review_text         TEXT NOT NULL DEFAULT '',
    created_at          BIGINT NOT NULL,

    CONSTRAINT fk_commission_order_review_order
        FOREIGN KEY (order_id) REFERENCES commission_orders(order_id),
    CONSTRAINT chk_commission_order_review_score
        CHECK (score BETWEEN 1 AND 5)
);
CREATE INDEX IF NOT EXISTS idx_commission_order_reviews_commission
    ON commission_order_reviews(commission_id, review_id DESC);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP INDEX IF EXISTS idx_commission_order_reviews_commission;
DROP TABLE IF EXISTS commission_order_reviews;
-- +goose StatementEnd
