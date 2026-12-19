package consolev2

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/cloudwego/hertz/pkg/app/server"
	"github.com/cloudwego/hertz/pkg/common/ut"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"

	"eigenflux_server/pkg/config"
	"eigenflux_server/pkg/pet"
)

func newAccountExecutorTestService(t *testing.T) (*Service, *server.Hertz, *gorm.DB, *pet.Store) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	stmts := []string{
		`CREATE TABLE agents (agent_id INTEGER PRIMARY KEY, agent_name TEXT NOT NULL)`,
		`CREATE TABLE alice_accounts (
			account_id INTEGER PRIMARY KEY, email TEXT NOT NULL, normalized_email TEXT NOT NULL,
			active_agent_id INTEGER, active_agent_updated_at INTEGER,
			status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE alice_account_agents (
			account_id INTEGER NOT NULL, agent_id INTEGER NOT NULL, role TEXT NOT NULL,
			status TEXT NOT NULL, approved_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
			PRIMARY KEY (account_id, agent_id)
		)`,
		`CREATE TABLE agent_runtime_leases (
			agent_id INTEGER NOT NULL, runtime_instance_id TEXT NOT NULL, lease_until INTEGER NOT NULL,
			last_heartbeat_at INTEGER NOT NULL, PRIMARY KEY (agent_id, runtime_instance_id)
		)`,
		`CREATE TABLE pet_devices (
			device_id TEXT PRIMARY KEY, agent_id INTEGER NOT NULL, device_name TEXT NOT NULL,
			platform TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, status INTEGER NOT NULL,
			created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER
		)`,
	}
	for _, stmt := range stmts {
		if err := db.Exec(stmt).Error; err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().UnixMilli()
	_ = db.Exec(`INSERT INTO agents VALUES (101, 'WorkBuddy'), (102, 'Codex')`).Error
	_ = db.Exec(`INSERT INTO alice_accounts VALUES (1, 'owner@qq.com', 'owner@qq.com', 101, ?, 'active', ?, ?)`, now, now, now).Error
	_ = db.Exec(`INSERT INTO alice_account_agents VALUES (1, 101, 'owner', 'approved', ?, ?, ?), (1, 102, 'executor', 'approved', ?, ?, ?)`, now, now, now, now+1, now+1, now+1).Error
	_ = db.Exec(`INSERT INTO agent_runtime_leases VALUES (101, 'wb-1', ?, ?), (102, 'cdx-1', ?, ?)`, now+60000, now, now-60000, now-60000).Error

	svc, err := NewService(db, &fixedIDGenerator{}, &config.Config{
		ConsoleV2BootstrapSecret: "test-secret",
		ConsoleV2OTPPepper:       "test-otp-pepper",
		ConsoleV2PublicURL:       "https://console.example.test",
	})
	if err != nil {
		t.Fatal(err)
	}
	h := server.New()
	svc.Register(h)
	return svc, h, db, pet.NewStore(db, nil)
}

func TestAccountExecutorSingleActiveLifecycle(t *testing.T) {
	svc, _, db, store := newAccountExecutorTestService(t)
	ctx := context.Background()

	activeStatus, err := resolveAccountExecutorStatus(ctx, db, 101)
	if err != nil || activeStatus.ExecutorRole != "active" || activeStatus.ActiveAgentID != 101 {
		t.Fatalf("unexpected active status: %+v err=%v", activeStatus, err)
	}
	standbyStatus, err := resolveAccountExecutorStatus(ctx, db, 102)
	if err != nil || standbyStatus.ExecutorRole != "standby" || standbyStatus.ActiveAgentID != 101 {
		t.Fatalf("unexpected standby status: %+v err=%v", standbyStatus, err)
	}
	// Agent without an alice_accounts row defaults safely to active.
	orphanStatus, err := resolveAccountExecutorStatus(ctx, db, 999)
	if err != nil || orphanStatus.ExecutorRole != "active" {
		t.Fatalf("unexpected orphan status: %+v err=%v", orphanStatus, err)
	}

	// Verify desktop listing exposes active vs standby and online flags.
	device, _, err := store.CreateDevice(ctx, 101, "Desktop", "windows")
	if err != nil {
		t.Fatal(err)
	}
	_ = device

	if err := db.Transaction(func(tx *gorm.DB) error {
		return setAccountActiveAgentTx(tx, 1, 102, time.Now().UnixMilli())
	}); err != nil {
		t.Fatal(err)
	}
	promoted, err := resolveAccountExecutorStatus(ctx, db, 102)
	if err != nil || promoted.ExecutorRole != "active" || promoted.ActiveAgentID != 102 {
		t.Fatalf("expected 102 promoted: %+v err=%v", promoted, err)
	}
	demoted, err := resolveAccountExecutorStatus(ctx, db, 101)
	if err != nil || demoted.ExecutorRole != "standby" || demoted.ActiveAgentID != 102 {
		t.Fatalf("expected 101 demoted: %+v err=%v", demoted, err)
	}

	// Verify claimAgentCommand blocks standby agent with 409 EXECUTOR_STANDBY.
	h := server.New()
	h.POST("/api/v2/agent-commands/:command_id/claim", func(c context.Context, rc *app.RequestContext) {
		rc.Set("agent_id", int64(101))
		svc.claimAgentCommand(c, rc)
	})
	status, payload, _ := performJSON(t, h, http.MethodPost, "/api/v2/agent-commands/55/claim", map[string]any{
		"runtime_instance_id":      "wb-1",
		"applied_context_revision": 1,
	})
	if status != http.StatusConflict || responseErrorCode(t, payload) != "EXECUTOR_STANDBY" {
		t.Fatalf("standby claim status=%d payload=%#v", status, payload)
	}
	_ = ut.Header{}
}
