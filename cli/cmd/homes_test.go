package cmd

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestCollectLocalHomesReadsRegistryAndNonSecretProfile(t *testing.T) {
	root := t.TempDir()
	bin := filepath.Join(root, "alicerealm.exe")
	codexHome := filepath.Join(root, ".alicerealm-codex", ".alicerealm")
	wbHome := filepath.Join(root, ".alicerealm-workbuddy", ".alicerealm")
	if err := os.MkdirAll(filepath.Join(codexHome, "servers", "alicerealm"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(wbHome, "servers", "alicerealm"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexHome, "servers", "alicerealm", "profile.json"),
		[]byte(`{"agent_id":"1001","agent_name":"Codex","email":"codex@163.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wbHome, "servers", "alicerealm", "profile.json"),
		[]byte(`{"agent_id":"2002","agent_name":"WorkBuddy","email":"wb@qq.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	rec, _ := json.Marshal(installationRecord{
		Version:    1,
		Executable: bin,
		Homes: []installationHome{
			{Home: wbHome, Host: "workbuddy", Instance: "default"},
		},
	})
	if err := os.WriteFile(bin+".install.json", rec, 0o600); err != nil {
		t.Fatal(err)
	}

	homes := collectLocalHomes(bin, wbHome, root)
	if len(homes) != 2 {
		t.Fatalf("got %d homes, want 2: %+v", len(homes), homes)
	}
	if !homes[0].Active || homes[0].Host != "workbuddy" || homes[0].AgentID != "2002" {
		t.Fatalf("unexpected active home: %+v", homes[0])
	}
	if homes[1].Active || homes[1].Host != "codex" || homes[1].AccountEmail != "codex@163.com" {
		t.Fatalf("unexpected second home: %+v", homes[1])
	}
}
