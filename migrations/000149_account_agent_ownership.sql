-- +goose Up
-- +goose StatementBegin
-- Account ownership is introduced as a compatibility layer. Existing agent
-- records remain the source of truth for the current APIs; this migration
-- only creates the account boundary and records the current one-to-one links.
CREATE TABLE alice_accounts (
  account_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  normalized_email VARCHAR(255) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CONSTRAINT uq_alice_accounts_normalized_email UNIQUE (normalized_email),
  CONSTRAINT chk_alice_accounts_status CHECK (status IN ('active', 'suspended', 'closed'))
);

CREATE TABLE alice_account_agents (
  account_id BIGINT NOT NULL REFERENCES alice_accounts(account_id),
  agent_id BIGINT NOT NULL REFERENCES agents(agent_id),
  role VARCHAR(16) NOT NULL DEFAULT 'executor',
  status VARCHAR(16) NOT NULL DEFAULT 'approved',
  approved_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (account_id, agent_id),
  CONSTRAINT chk_alice_account_agents_role CHECK (role IN ('owner', 'executor')),
  CONSTRAINT chk_alice_account_agents_status CHECK (status IN ('pending', 'approved', 'revoked'))
);

CREATE UNIQUE INDEX uq_alice_account_agents_agent
  ON alice_account_agents(agent_id)
  WHERE status <> 'revoked';
CREATE INDEX idx_alice_account_agents_account_status
  ON alice_account_agents(account_id, status, agent_id);

INSERT INTO alice_accounts (email, normalized_email, created_at, updated_at)
SELECT min(email), lower(btrim(email)), min(created_at), max(updated_at)
FROM agents
GROUP BY lower(btrim(email));

INSERT INTO alice_account_agents (account_id, agent_id, role, status, approved_at, created_at, updated_at)
SELECT a.account_id, g.agent_id, 'owner', 'approved', g.created_at, g.created_at, g.updated_at
FROM agents g
JOIN alice_accounts a ON a.normalized_email = lower(btrim(g.email));
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS alice_account_agents;
DROP TABLE IF EXISTS alice_accounts;
-- +goose StatementEnd
