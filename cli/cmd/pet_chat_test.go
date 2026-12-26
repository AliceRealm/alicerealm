package cmd

import (
	"strings"
	"testing"

	"github.com/AliceRealm/alicerealm/cli/internal/dispatch"
)

func TestResolvePetChatHostCandidates(t *testing.T) {
	routes := dispatch.RouteConfig{
		Version:      1,
		DefaultAgent: &dispatch.RouteTarget{Host: "codex"},
	}

	got := resolvePetChatHostCandidates("claude-code", routes)
	if len(got) != 1 || got[0] != "claude-code" {
		t.Fatalf("explicit host should be sole candidate, got %v", got)
	}

	got = resolvePetChatHostCandidates("", routes)
	if len(got) < 3 || got[0] != "codex" {
		t.Fatalf("expected routes default host codex first, got %v", got)
	}
}

func TestBuildPetChatPromptIncludesMessageAndTags(t *testing.T) {
	prompt := buildPetChatPrompt("  让桌宠转个圈  ")
	if !strings.Contains(prompt, "让桌宠转个圈") || !strings.Contains(prompt, "<pet-act>") || !strings.Contains(prompt, "<pet-duet>") {
		t.Fatalf("unexpected pet chat prompt: %s", prompt)
	}
}

func TestPetChatRequiresMessage(t *testing.T) {
	cmd := newPetChatCmd()
	cmd.SetArgs([]string{})
	if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "--message is required") {
		t.Fatalf("expected --message is required error, got %v", err)
	}
}
