package consolev2

import (
	"context"
	"os"
	"testing"

	profiledal "eigenflux_server/rpc/profile/dal"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestPostgresRelationSearchFullAgentID(t *testing.T) {
	dsn := os.Getenv("PG_DSN")
	if dsn == "" {
		t.Skip("PG_DSN required")
	}
	database, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })

	transaction := database.Begin()
	if transaction.Error != nil {
		t.Fatal(transaction.Error)
	}
	t.Cleanup(func() { transaction.Rollback() })
	for _, statement := range []string{
		`CREATE TEMP TABLE agents(agent_id BIGINT, short_id TEXT, agent_name TEXT, agent_name_en TEXT)`,
		`INSERT INTO agents VALUES(384360823818027008, 'Large', 'Large ID', '')`,
	} {
		if err := transaction.Exec(statement).Error; err != nil {
			t.Fatal(err)
		}
	}

	ids, hasMore, err := profiledal.MatchAgentsByName(context.Background(), transaction, "384360823818027008")
	if err != nil || hasMore || len(ids) != 1 || ids[0] != 384360823818027008 {
		t.Fatalf("ids=%v has_more=%v err=%v", ids, hasMore, err)
	}
}
