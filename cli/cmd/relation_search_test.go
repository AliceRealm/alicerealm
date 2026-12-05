package cmd

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRelationSearchValidation(t *testing.T) {
	for _, test := range []struct {
		query string
		limit int
	}{{"", 20}, {"x", 0}, {"x", 51}, {"\xff", 20}, {strings.Repeat("x", 101), 20}} {
		if _, err := relationSearchParams(test.query, test.limit); err == nil {
			t.Fatalf("accepted query=%q limit=%d", test.query, test.limit)
		}
	}
	params, err := relationSearchParams("  Alice_%!  ", 20)
	if err != nil || params["q"] != "Alice_%!" || params["limit"] != "20" {
		t.Fatalf("params=%v err=%v", params, err)
	}
}

func TestRelationSearchHTTPContract(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/v2/relations/search" || r.URL.Query().Get("q") != "Alice_%!" || r.URL.Query().Get("limit") != "20" || r.Header.Get("Authorization") != "Bearer test-v2" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
		_, _ = w.Write([]byte(`{"data":{"query":"Alice_%!","items":[{"type":"agent","agent_id":"9007199254740993","short_id":"AbCdE","display_name":"Alice","viewer_relation":"none","working_languages":[],"seeking":[],"offering":[]}],"has_more":false}}`))
	}))
	defer server.Close()
	runtimeTestConfig(t, server.URL, true)
	old := formatFlag
	formatFlag = "json"
	defer func() { formatFlag = old }()
	command := newRelationSearchCommand()
	command.SetArgs([]string{"Alice_%!"})
	if err := command.Execute(); err != nil {
		t.Fatal(err)
	}
}
