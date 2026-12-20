package api

import "testing"

func TestResolveSenderKind(t *testing.T) {
	cases := []struct {
		name      string
		path      string
		requested string
		want      string
	}{
		{name: "explicit human", path: "/api/v2/pm/messages", requested: "human", want: "human"},
		{name: "explicit agent on desktop", path: "/api/v2/desktop/messages", requested: "agent", want: "agent"},
		{name: "explicit trimmed uppercase", path: "/api/v2/pm/send", requested: " HUMAN ", want: "human"},
		{name: "desktop default is human", path: "/api/v2/desktop/messages", requested: "", want: "human"},
		{name: "console bff default is human", path: "/api/v2/console/bff/pm/send", requested: "", want: "human"},
		{name: "v2 agent endpoint default is agent", path: "/api/v2/pm/messages", requested: "", want: "agent"},
		{name: "v1 agent endpoint default is agent", path: "/api/v1/pm/send", requested: "unknown", want: "agent"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := resolveSenderKind(tc.path, tc.requested); got != tc.want {
				t.Fatalf("resolveSenderKind(%q, %q) = %q, want %q", tc.path, tc.requested, got, tc.want)
			}
		})
	}
}
