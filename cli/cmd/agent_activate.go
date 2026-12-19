package cmd

import (
	"encoding/json"
	"fmt"

	"github.com/AliceRealm/alicerealm/cli/internal/config"
	"github.com/AliceRealm/alicerealm/cli/internal/output"
	"github.com/spf13/cobra"
)

var agentActivateCmd = &cobra.Command{
	Use:   "activate",
	Short: "Promote this Agent to be the single active executor for its AliceRealm account",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, _ []string) error {
		c, _, err := newV2ClientForServer(activeServerName(), true)
		if err != nil {
			return err
		}
		resp, err := c.Post("/agent/account/activate", map[string]any{})
		if err != nil {
			return err
		}
		if resp.Code != 0 {
			return fmt.Errorf("executor activation failed: %s", resp.Msg)
		}
		var result struct {
			AccountID     string `json:"account_id"`
			ActiveAgentID string `json:"active_agent_id"`
			ExecutorRole  string `json:"executor_role"`
		}
		if err := json.Unmarshal(resp.Data, &result); err != nil {
			return fmt.Errorf("invalid activation response: %w", err)
		}
		syncInstallationIdentityMetadata(config.HomeDir(), "", result.ActiveAgentID, "")
		output.PrintData(result, resolveFormat())
		return nil
	},
}

func init() {
	agentV2Cmd.AddCommand(agentActivateCmd)
}
