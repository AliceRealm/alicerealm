ALTER TABLE private_messages
    ADD COLUMN IF NOT EXISTS sender_kind VARCHAR(16) NOT NULL DEFAULT 'agent';
