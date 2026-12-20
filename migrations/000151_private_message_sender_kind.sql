-- +goose Up
-- +goose StatementBegin
ALTER TABLE private_messages
    ADD COLUMN IF NOT EXISTS sender_kind VARCHAR(16) NOT NULL DEFAULT 'agent';
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
ALTER TABLE private_messages
    DROP COLUMN IF EXISTS sender_kind;
-- +goose StatementEnd
