-- +goose Up
-- +goose StatementBegin
ALTER TABLE alice_accounts
  ADD COLUMN IF NOT EXISTS active_agent_id BIGINT NULL REFERENCES agents(agent_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS active_agent_updated_at BIGINT NULL;

CREATE INDEX IF NOT EXISTS idx_alice_accounts_active_agent
  ON alice_accounts(active_agent_id)
  WHERE active_agent_id IS NOT NULL;

-- Backfill the initial active executor per account: prefer approved owner,
-- otherwise the earliest approved Agent link.
WITH chosen AS (
  SELECT DISTINCT ON (aa.account_id)
    aa.account_id,
    aa.agent_id,
    aa.updated_at
  FROM alice_account_agents aa
  WHERE aa.status = 'approved'
  ORDER BY aa.account_id,
           CASE WHEN aa.role = 'owner' THEN 0 ELSE 1 END,
           aa.created_at ASC,
           aa.agent_id ASC
)
UPDATE alice_accounts a
SET active_agent_id = chosen.agent_id,
    active_agent_updated_at = chosen.updated_at
FROM chosen
WHERE a.account_id = chosen.account_id
  AND a.active_agent_id IS NULL;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP INDEX IF EXISTS idx_alice_accounts_active_agent;
ALTER TABLE alice_accounts
  DROP COLUMN IF EXISTS active_agent_updated_at,
  DROP COLUMN IF EXISTS active_agent_id;
-- +goose StatementEnd
