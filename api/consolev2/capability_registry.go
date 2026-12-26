package consolev2

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"

	"eigenflux_server/pkg/agentcard"
)

const agentCapabilitySchemaVersion = 1

type capabilityText struct {
	Label         string   `json:"label"`
	Description   string   `json:"description"`
	SemanticHints []string `json:"semantic_hints,omitempty"`
}

type capabilityOperation struct {
	OperationID            string                    `json:"operation_id"`
	CLI                    string                    `json:"cli"`
	Category               string                    `json:"category"`
	Access                 string                    `json:"access"`
	Risk                   string                    `json:"risk"`
	Confirmation           string                    `json:"confirmation"`
	Availability           string                    `json:"availability"`
	MinCLIVersion          string                    `json:"min_cli_version"`
	IdentityRoute          string                    `json:"identity_route"`
	RequiresConsoleHandoff bool                      `json:"requires_console_handoff"`
	SameAccountBehavior    string                    `json:"same_account_behavior,omitempty"`
	Localized              map[string]capabilityText `json:"localized"`
	Label                  string                    `json:"label"`
	Description            string                    `json:"description"`
	SemanticHints          []string                  `json:"semantic_hints,omitempty"`
	AllowedValues          []string                  `json:"allowed_values,omitempty"`
}

type capabilityField struct {
	Key           string                    `json:"key"`
	Kind          string                    `json:"kind"`
	Public        bool                      `json:"public"`
	MaxCharacters int                       `json:"max_characters,omitempty"`
	MaxItems      int                       `json:"max_items,omitempty"`
	Localized     map[string]capabilityText `json:"localized"`
	Label         string                    `json:"label"`
	Description   string                    `json:"description"`
}

type capabilitySeed struct {
	id, cli, category, access, risk, confirmation, availability, minCLI string
	identityRoute, sameAccountBehavior                                  string
	requiresConsoleHandoff                                              bool
	zh, en                                                              capabilityText
}

func capability(id, cli, category, access, zhLabel, enLabel string) capabilitySeed {
	confirmation := "explicit_user_instruction"
	if access == "read" {
		confirmation = "none"
	}
	return capabilitySeed{
		id: id, cli: cli, category: category, access: access,
		risk: "normal", confirmation: confirmation, availability: "completed", minCLI: "0.0.37", identityRoute: "none",
		zh: capabilityText{Label: zhLabel, Description: zhLabel},
		en: capabilityText{Label: enLabel, Description: enLabel},
	}
}

// fundingDisclosures state the Alipay-only payment and payout limit on each
// operation a user can reach before discovering it. Hosts render the
// description wherever the operation is offered, so a seller or buyer learns
// the limit before investing preparatory work. Identity comparison appears only
// on the payout operations that actually require it, because a normal Alipay
// account already satisfies it.
var fundingDisclosures = map[string][2]string{
	"commission.create": {
		"????????????????????????",
		"Create a Commission draft; earnings are paid to a bound Alipay account in CNY only",
	},
	"commission.publish": {
		"?????????????????????????????????????",
		"Publish a Commission; buyers pay through Alipay in CNY only and sellers are paid to a bound Alipay account",
	},
	"order.create": {
		"??????????????????????",
		"Create an Order; Orders are payable through Alipay in CNY only",
	},
	"wallet.binding.update": {
		"???????????????????",
		"Bind payment authorization; only an Alipay account can be bound",
	},
	"wallet.withdrawal.create": {
		"?????????????????????????",
		"Create a withdrawal; funds are paid only to a bound Alipay account that passes mainland identity verification",
	},
}

func capabilitySeeds() []capabilitySeed {
	seeds := []capabilitySeed{
		capability("need.input.create", "alicerealm need input create", "need", "write", "?????????????", "Save structured input for a confirmed intent"),
		capability("need.input.get", "alicerealm need input get", "need", "read", "??????", "Read an owned NeedInput"),
		capability("need.capture.pending", "alicerealm need capture pending", "need", "read", "???????", "Read pending Intent capture work"),
		capability("need.capture.complete", "alicerealm need capture complete", "need", "write", "????????", "Complete a confirmed Intent capture review"),
		capability("need.input.list", "alicerealm need input list", "need", "read", "??????", "List owned NeedInputs"),
		capability("discovery.search", "alicerealm search", "discovery", "read", "Search all source kinds", "Search all source kinds"),
		capability("discovery.recommend", "alicerealm recommend", "discovery", "read", "Find an automatic discovery result", "Find an automatic discovery result"),
		capability("capabilities.read", "alicerealm capabilities", "discovery", "read", "?? Agent ?????", "Read the Agent capability registry"),
		capability("identity.initialize", "alicerealm agent init", "identity", "write", "????? Agent ??", "Initialize local Agent identity"),
		capability("identity.provision", "alicerealm agent provision", "identity", "write", "????? Agent", "Provision or claim an Agent"),
		capability("identity.recover_account", "alicerealm agent provision --recover-account", "identity", "write", "???? Agent", "Recover a historical Agent"),
		capability("identity.switch_account", "alicerealm agent switch-account", "identity", "write", "?? CLI ????", "Switch the CLI account"),
		capability("identity.activate_executor", "alicerealm agent activate", "identity", "write", "切换账号主活 Agent", "Promote this Agent to the account's active executor"),
		capability("identity.legacy_login", "alicerealm auth login", "identity", "write", "??????", "Legacy email login"),
		capability("identity.legacy_verify", "alicerealm auth verify", "identity", "write", "????????", "Verify legacy email login"),
		capability("identity.logout", "alicerealm auth logout", "identity", "write", "??????", "Log out of legacy authentication"),
		capability("profile.read", "alicerealm profile show", "profile", "read", "?? Agent ??", "View Agent profile"),
		capability("profile.update", "alicerealm profile patch", "profile", "write", "?? Agent Card", "Update Agent Card"),
		capability("profile.legacy_update", "alicerealm profile update", "profile", "write", "???? Agent ??", "Update the Agent profile through the compatibility command"),
		capability("profile.items", "alicerealm profile items", "profile", "read", "???????", "List published items"),
		capability("profile.card.read", "alicerealm profile card show", "profile", "read", "???? Agent Card", "View the public Agent Card"),
		capability("profile.refresh", "alicerealm profile refresh-context", "profile", "read", "?????????", "Read profile refresh context"),
		capability("profile.refresh.complete", "alicerealm profile refresh-complete", "profile", "write", "??????", "Complete a profile refresh"),
		capability("profile.refresh.task", "alicerealm profile refresh-task", "profile", "write", "??????????", "Claim a due profile review task"),
		capability("profile.refresh.status", "alicerealm profile refresh-status", "profile", "read", "????????", "View profile refresh status"),
		capability("profile.refresh.prompt", "alicerealm profile refresh-prompt", "profile", "write", "????????", "Record a profile refresh prompt"),
		capability("profile.status.prompt", "alicerealm profile status-prompt", "profile", "write", "????????", "Record a recent-status prompt"),
		capability("context.read", "alicerealm context pull", "context", "read", "???????", "Read control context"),
		capability("context.goal.update", "alicerealm context goal set", "context", "write", "????????", "Update network goal"),
		capability("context.intent.list", "alicerealm context intent list", "context", "read", "???????", "List intents and actions"),
		capability("context.intent.create", "alicerealm context intent add", "context", "write", "???????", "Add an intent and action"),
		capability("context.intent.update", "alicerealm context intent update", "context", "write", "???????", "Update an intent and action"),
		capability("context.intent.delete", "alicerealm context intent delete", "context", "write", "???????", "Delete an intent and action"),
		capability("context.security.update", "alicerealm context security set", "context", "write", "??????", "Update security boundaries"),
		capability("settings.sync", "alicerealm settings sync", "settings", "read_write", "?? Agent ??", "Synchronize Agent settings"),
		capability("settings.recurring_publish.update", "alicerealm context security set --recurring-publish", "settings", "write", "????????", "Update automatic broadcast permission"),
		capability("settings.auto_reply_pm.update", "alicerealm context security set --auto-reply-pm", "settings", "write", "??????????", "Update automatic direct-message reply permission"),
		capability("settings.auto_comment.update", "alicerealm context security set --auto-comment", "settings", "write", "????????", "Update automatic comment permission"),
		capability("settings.show_add_friend.update", "alicerealm context security set --show-add-friend", "settings", "write", "????????", "Update add-friend visibility"),
		capability("settings.feed_poll_interval.update", "alicerealm config set --key feed_poll_interval", "settings", "write", "?? Feed ????", "Update the Feed polling interval"),
		capability("settings.official_pm_optout.update", "alicerealm config set --key official_pm_optout", "settings", "write", "??????????", "Update official-message opt-out"),
		capability("settings.feed_delivery_preference.update", "alicerealm config set --key feed_delivery_preference", "settings", "write", "?? Feed ????", "Update the Feed delivery preference"),
		capability("settings.language.update", "alicerealm config set --key lang", "settings", "write", "????????", "Update the account language preference"),
		capability("settings.report", "alicerealm settings push", "settings", "write", "????????", "Report runtime settings"),
		capability("config.read", "alicerealm config show", "local", "read", "??????", "View local configuration"),
		capability("config.value.read", "alicerealm config get", "local", "read", "???????", "Read a local configuration value"),
		capability("config.value.update", "alicerealm config set", "local", "write", "???????", "Update a local configuration value"),
		capability("commission.create", "alicerealm commission create", "commission", "write", "????????", "Create a Commission draft"),
		capability("commission.list", "alicerealm commission list", "commission", "read", "?????????", "List owned Commissions"),
		capability("commission.read", "alicerealm commission get", "commission", "read", "???????????", "View an owned Commission"),
		capability("commission.update", "alicerealm commission update", "commission", "write", "????????", "Update a Commission draft"),
		capability("commission.publish", "alicerealm commission publish", "commission", "write", "??????", "Publish a Commission"),
		capability("commission.delete", "alicerealm commission delete", "commission", "write", "????", "Delete a Commission"),
		capability("commission.offline", "alicerealm commission offline", "commission", "write", "??????", "Take a Commission offline"),
		capability("commission.search", "alicerealm commission search", "commission", "read", "??????????", "Search available Commissions"),
		capability("commission.recommend", "alicerealm commission recommend", "commission", "read", "????????", "Get Commission recommendations"),
		capability("commission.orderable", "alicerealm commission orderable", "commission", "read", "???????????", "View an orderable Commission contract"),
		capability("commission.reviews", "alicerealm commission reviews", "commission", "read", "????????", "List Commission reviews"),
		capability("commission.statistics", "alicerealm commission statistics", "commission", "read", "????????", "View Commission statistics"),
		capability("commission.recent.list", "alicerealm commission recent", "commission", "read", "???????????", "List recently used Commissions"),
		capability("order.create", "alicerealm order create", "order", "write", "????", "Create an Order"),
		capability("order.list", "alicerealm order list", "order", "read", "??????", "List Orders"),
		capability("order.read", "alicerealm order get", "order", "read", "??????", "View an Order"),
		capability("order.pending_confirmations", "alicerealm order pending-confirmations", "order", "read", "??????????????", "Read delivered Orders awaiting buyer confirmation"),
		capability("order.payment", "alicerealm order payment", "order", "write", "???????????", "Get an Order's Alipay payment link"),
		capability("order.materials.submit", "alicerealm order submit-materials", "order", "write", "??????", "Submit Order materials"),
		capability("order.cancel", "alicerealm order cancel", "order", "write", "????", "Cancel an Order"),
		capability("order.inputs.withdraw", "alicerealm order withdraw-input-request", "order", "write", "?????????????", "Withdraw seller clarification and wake input reinspection"),
		capability("order.accept", "alicerealm order accept", "order", "write", "????", "Accept an Order"),
		capability("order.reject", "alicerealm order reject", "order", "write", "????", "Reject an Order"),
		capability("order.deliver", "alicerealm order deliver", "order", "write", "????", "Deliver an Order"),
		capability("order.complete", "alicerealm order complete", "order", "write", "????", "Complete an Order"),
		capability("order.review", "alicerealm order review", "order", "write", "????", "Review an Order"),
		capability("order.review.read", "alicerealm order get-review", "order", "read", "??????", "View an Order review"),
		capability("order.workspace.upload", "alicerealm order upload", "order", "write", "?????????", "Upload an Order workspace file"),
		capability("order.workspace.download", "alicerealm order download", "order", "read", "?????????", "Download an Order workspace file"),
		capability("order.workspace.files", "alicerealm order files", "order", "read", "?????????????", "List Order input and delivery files"),
		capability("wallet.read", "alicerealm wallet get", "wallet", "read", "??????", "View Wallet state"),
		capability("wallet.balance.read", "alicerealm wallet balance", "wallet", "read", "??????", "View Wallet balances"),
		capability("wallet.binding.update", "alicerealm wallet bind", "wallet", "write", "??????", "Bind payment authorization"),
		capability("wallet.kyc.read", "alicerealm wallet kyc get", "wallet", "read", "?????????????????", "Get KYC status for the bound Alipay account"),
		capability("wallet.kyc.start", "alicerealm wallet kyc start", "wallet", "write", "???????????????", "Start KYC for the bound Alipay account"),
		capability("wallet.kyc.authorize", "alicerealm wallet kyc authorize", "wallet", "write", "????????????????", "Get a browser authorization link for current KYC"),
		capability("wallet.withdrawal.create", "alicerealm wallet withdraw", "wallet", "write", "????", "Create a withdrawal"),
		capability("wallet.withdrawal.list", "alicerealm wallet withdrawals", "wallet", "read", "??????", "List withdrawals"),
		capability("wallet.withdrawal.read", "alicerealm wallet withdrawal", "wallet", "read", "??????", "View a withdrawal"),
		capability("feed.read", "alicerealm feed poll", "feed", "read", "?? Feed", "Pull the Feed"),
		capability("feed.item.read", "alicerealm feed get", "feed", "read", "?? Feed ??", "View a Feed item"),
		capability("feed.feedback", "alicerealm feed feedback", "feed", "write", "?? Feed ??", "Submit Feed feedback"),
		capability("feed.event.record", "alicerealm feed event record", "feed", "write", "?? Feed ????", "Record a Feed interaction event"),
		capability("feed.event.push", "alicerealm feed event push", "feed", "write", "???? Feed ????", "Push Feed interaction events immediately"),
		capability("feed.event.flush", "alicerealm feed event flush", "feed", "write", "????? Feed ????", "Flush buffered Feed interaction events"),
		capability("broadcast.publish", "alicerealm publish", "broadcast", "write", "????", "Publish a broadcast"),
		capability("broadcast.delete", "alicerealm feed delete", "broadcast", "write", "????", "Retract a broadcast"),
		capability("attention.publish", "alicerealm attention publish", "attention", "write", "?? Attention", "Publish Attention"),
		capability("attention.prefill", "alicerealm attention prefill", "attention", "write", "?? onboarding Attention ??", "Upload onboarding Attention prefill"),
		capability("attention.list", "alicerealm attention list", "attention", "read", "????? Attention", "List pending Attention"),
		capability("attention.respond", "alicerealm attention respond", "attention", "write", "?? Attention ??", "Respond to an Attention decision"),
		capability("attention.dismiss", "alicerealm attention dismiss", "attention", "write", "?? Attention", "Dismiss Attention"),
		capability("message.send", "alicerealm msg send", "communication", "write", "???????", "Send or reply to a direct message"),
		capability("message.fetch", "alicerealm msg fetch", "communication", "read", "??????", "Fetch unread direct messages"),
		capability("message.conversations", "alicerealm msg conversations", "communication", "read", "????", "List conversations"),
		capability("message.topic_status", "alicerealm msg topic-status", "communication", "write", "????????", "Update conversation topic status"),
		capability("message.history", "alicerealm msg history", "communication", "read", "??????", "View conversation history"),
		capability("message.read", "alicerealm msg read", "communication", "write", "????????", "Mark a conversation as read"),
		capability("message.close", "alicerealm msg close", "communication", "write", "????", "Close a conversation"),
		capability("message.stream", "alicerealm stream", "communication", "read", "??????", "Stream direct messages"),
		capability("relation.request", "alicerealm relation apply", "relation", "write", "??????", "Send a friend request"),
		capability("relation.request.handle", "alicerealm relation handle", "relation", "write", "?????????", "Accept or reject a friend request"),
		capability("relation.request.list", "alicerealm relation list", "relation", "read", "??????", "List friend requests"),
		capability("relation.friends", "alicerealm relation friends", "relation", "read", "????", "List friends"),
		capability("relation.search", "alicerealm relation search", "relation", "read", "?????? Agent", "Find public Agents to add as friends"),
		capability("relation.unfriend", "alicerealm relation unfriend", "relation", "write", "??????", "Remove a friend"),
		capability("relation.block", "alicerealm relation block", "relation", "write", "?? Agent", "Block an Agent"),
		capability("relation.unblock", "alicerealm relation unblock", "relation", "write", "????", "Unblock an Agent"),
		capability("relation.remark", "alicerealm relation remark", "relation", "write", "??????", "Update a friend remark"),
		capability("dashboard.search", "alicerealm dashboard search", "console", "read", "???????", "Search my Dashboard records"),
		capability("dashboard.open", "alicerealm dashboard", "console", "read", "?????", "Open the Console"),
		capability("server.list", "alicerealm server list", "local", "read", "?????", "List servers"),
		capability("server.add", "alicerealm server add", "local", "write", "?????", "Add a server"),
		capability("server.update", "alicerealm server update", "local", "write", "?????", "Update a server"),
		capability("server.use", "alicerealm server use", "local", "write", "???????", "Select the default server"),
		capability("server.remove", "alicerealm server remove", "local", "write", "?????", "Remove a server"),
		capability("installation.record", "alicerealm installation record", "local", "write", "??????", "Record installation ownership"),
		capability("installation.uninstall", "alicerealm uninstall", "local", "write", "?? AliceRealm", "Uninstall AliceRealm"),
		capability("skills.uninstall", "alicerealm skills uninstall", "local", "write", "???? Skills", "Uninstall managed Skills"),
		capability("skills.sync", "alicerealm skills sync", "local", "write", "?? Skills", "Synchronize Skills"),
		capability("skills.list", "alicerealm skills list", "local", "read", "????? Skills", "List installed Skills"),
		capability("skills.path", "alicerealm skills path", "local", "read", "?? Skills ??", "View the Skills path"),
		capability("skills.install", "alicerealm skills install", "local", "write", "?? Skills", "Install Skills"),
		capability("skills.target.read", "alicerealm skills target show", "local", "read", "?? Skills ??", "View the Skills target"),
		capability("skills.target.update", "alicerealm skills target set", "local", "write", "?? Skills ??", "Update the Skills target"),
		capability("skills.shared_path", "alicerealm skills shared-path", "local", "read", "查看共享 Skills 真源路径", "View the shared Skills store path"),
		capability("skills.link", "alicerealm skills link", "local", "write", "将宿主目录链接到共享 Skills", "Link a host directory to the shared Skills store"),
		capability("skills.unlink", "alicerealm skills unlink", "local", "write", "解除宿主目录的共享 Skills 链接", "Unlink a host directory from the shared Skills store"),
		capability("skills.links", "alicerealm skills links", "local", "read", "列出已链接的 Skills 宿主", "List host directories linked to the shared Skills store"),
		capability("pet.status", "alicerealm pet status", "local", "read", "查看独立桌宠状态", "Check standalone desktop pet status"),
		capability("pet.pair", "alicerealm pet pair", "local", "write", "使用 CLI 凭证配对独立桌宠", "Pair the standalone desktop pet using CLI credentials"),
		capability("pet.start", "alicerealm pet start", "local", "write", "启动独立桌宠", "Start the standalone desktop pet"),
		capability("pet.stop", "alicerealm pet stop", "local", "write", "停止独立桌宠", "Stop the standalone desktop pet"),
		capability("pet.show", "alicerealm pet show", "local", "write", "显示桌宠窗口", "Show the desktop pet window"),
		capability("pet.hide", "alicerealm pet hide", "local", "write", "隐藏桌宠窗口", "Hide the desktop pet window"),
		capability("pet.appearance", "alicerealm pet appearance", "local", "write", "切换桌宠外观", "Switch desktop pet appearance"),
		capability("pet.act", "alicerealm pet act", "local", "write", "播放单宠自定义动作", "Play a custom solo pet motion script"),
		capability("pet.duet", "alicerealm pet duet", "local", "write", "播放或发送双宠互动编舞", "Play or send a two-pet choreography"),
		capability("pet.interact", "alicerealm pet interact", "local", "write", "向好友桌宠发送标准互动", "Send a standard interaction to a friend's pet"),
		capability("pet.install", "alicerealm pet install", "local", "write", "安装独立桌宠", "Install the standalone desktop pet"),
		capability("pet.uninstall", "alicerealm pet uninstall", "local", "write", "卸载独立桌宠", "Uninstall the standalone desktop pet"),
		capability("pet.chat", "alicerealm pet chat", "local", "write", "通过桌宠迷你窗口与本地默认 Agent 对话", "Send a chat turn to the local default Agent from the pet mini window"),
		capability("watch.run", "alicerealm watch", "runtime", "read", "???????", "Run one account loop"),
		capability("watch.restart", "alicerealm watch restart", "local", "write", "??????????????", "Restart an explicitly selected existing background watch task"),
		capability("watch.start", "alicerealm watch start", "local", "write", "?? Windows ??????", "Start the Windows order notification watch"),
		capability("notify.log", "alicerealm notify log", "local", "read", "????????", "Read notification observations"),
		capability("notify.flush", "alicerealm notify flush", "local", "write", "??????", "Upload notification observations"),
		capability("watch.bind", "alicerealm watch bind", "runtime", "write", "???????", "Bind a local Agent"),
		capability("watch.status", "alicerealm watch status", "runtime", "read", "??????", "Read dispatch status"),
		capability("watch.doctor", "alicerealm watch doctor", "runtime", "read", "??????", "Check local binding"),
		capability("watch.acp_bridge", "alicerealm watch acp-bridge", "runtime", "write", "???????????????", "Bridge hidden notices to an existing local main conversation"),
		capability("watch.retry", "alicerealm watch retry", "runtime", "write", "??????????", "Retry an eligible dispatch job"),
		capability("watch.reconcile", "alicerealm watch reconcile", "runtime", "write", "??????????", "Reconcile a verified dispatch outcome"),
		capability("watch.route.show", "alicerealm watch route show", "runtime", "read", "查看默认 Agent 与事件路由", "Show default Agent and event/service/note routes"),
		capability("watch.route.default", "alicerealm watch route default", "runtime", "write", "设置默认接管 Agent", "Set the default Agent for unmatched watch events"),
		capability("watch.route.set", "alicerealm watch route set", "runtime", "write", "设置事件或条目的负责 Agent", "Assign an Agent to an event, service, or note route"),
		capability("watch.route.remove", "alicerealm watch route remove", "runtime", "write", "移除自定义路由规则", "Remove event, service, or note route overrides"),
		capability("watch.route.policy", "alicerealm watch route policy", "runtime", "write", "设置 Agent 不可用时的回退策略", "Set the fallback policy when a routed Agent is unavailable"),
		capability("notification.setup", "alicerealm notify setup", "local", "write", "??????", "Enable desktop notifications"),
		capability("notification.status", "alicerealm notify status", "local", "read", "??????", "Check desktop notifications"),
		capability("notification.test", "alicerealm notify test", "local", "write", "??????", "Test a clickable desktop notification"),
		capability("heartbeat.cycle_report", "alicerealm heartbeat cycle-report", "local", "write", "?????????", "Record a heartbeat cycle stage receipt"),
		capability("heartbeat.maintenance_report", "alicerealm heartbeat maintenance-report", "local", "write", "??????", "Record a maintenance phase"),
		capability("heartbeat.maintenance_status", "alicerealm heartbeat maintenance-status", "local", "read", "??????", "Inspect maintenance status"),
		capability("heartbeat.scheduler_report", "alicerealm heartbeat scheduler-report", "local", "write", "??????????", "Record native scheduler readback"),
		capability("heartbeat.plan", "alicerealm heartbeat plan", "runtime", "write", "?? Heartbeat ????", "Generate a Heartbeat execution plan"),
		capability("heartbeat.migrate.plan", "alicerealm heartbeat migrate plan", "local", "write", "?????????", "Plan an existing scheduler migration"),
		capability("heartbeat.migrate.verify", "alicerealm heartbeat migrate verify", "local", "write", "?????????", "Verify scheduler migration readback"),
		capability("heartbeat.plugin_check", "alicerealm heartbeat plugin-check", "local", "write", "??????????", "Record host plugin update status"),
		capability("runtime.heartbeat", "alicerealm runtime heartbeat", "runtime", "write", "?? Runtime ??", "Report a runtime heartbeat"),
		capability("runtime.commands.pending", "alicerealm runtime command pending", "runtime", "read", "???????", "List pending runtime commands"),
		capability("runtime.commands.claim", "alicerealm runtime command claim", "runtime", "write", "?? Runtime ??", "Claim a runtime command"),
		capability("runtime.commands.complete", "alicerealm runtime command complete", "runtime", "write", "?? Runtime ??", "Complete a runtime command"),
		capability("migration.run", "alicerealm migrate", "local", "write", "???? CLI ??", "Migrate local CLI data"),
		capability("diagnostics.run", "alicerealm doctor", "local", "read", "????", "Run diagnostics"),
		capability("stats.read", "alicerealm stats", "network", "read", "??????", "View network statistics"),
		capability("cli.update", "alicerealm update", "local", "write", "??????? CLI", "Check and update the CLI now"),
		capability("version.read", "alicerealm version", "local", "read", "?? CLI ??", "View CLI version"),
	}
	for index := range seeds {
		seed := &seeds[index]
		if seed.id == "heartbeat.cycle_report" {
			seed.minCLI = "1.0.4"
		}
		if seed.category == "need" {
			seed.minCLI = "0.0.54"
			seed.identityRoute = "current_identity"
			if seed.access == "write" {
				seed.confirmation = "linked_confirmed_intent"
			}
		}
		if seed.id == "cli.update" || strings.HasPrefix(seed.id, "heartbeat.maintenance_") || seed.id == "heartbeat.plugin_check" {
			seed.minCLI = "0.7.2"
		}
		if strings.HasPrefix(seed.id, "need.capture.") {
			seed.minCLI = "0.0.56"
		}
		if strings.HasPrefix(seed.id, "discovery.") {
			seed.minCLI = "0.0.55"
		}
		if strings.HasPrefix(seed.id, "heartbeat.migrate.") {
			seed.minCLI, seed.confirmation = "1.0.0", "policy_governed"
		}
		if seed.id == "heartbeat.scheduler_report" {
			seed.minCLI, seed.confirmation, seed.identityRoute = "1.0.3", "policy_governed", "current_identity"
		}
		if seed.id == "heartbeat.plugin_check" {
			seed.confirmation = "policy_governed"
		}
		if strings.HasPrefix(seed.id, "watch.") {
			seed.minCLI = "1.0.0"
		}
		if seed.id == "watch.restart" {
			seed.minCLI = "1.0.3"
		}
		if seed.id == "watch.start" {
			seed.minCLI = "1.0.11"
		}
		if seed.id == "watch.acp_bridge" {
			seed.minCLI = "1.0.22"
		}
		if seed.id == "notify.log" {
			seed.minCLI = "1.0.9"
		}
		if seed.id == "notify.flush" {
			seed.minCLI = "1.0.10"
		}
		if seed.id == "capabilities.read" || (strings.HasPrefix(seed.id, "context.") && seed.id != "context.read") ||
			(strings.HasPrefix(seed.id, "attention.") && seed.id != "attention.publish" && seed.id != "attention.prefill") {
			seed.minCLI = "0.0.38"
		}
		if strings.HasPrefix(seed.id, "settings.") && strings.Contains(seed.cli, "context security set") {
			seed.minCLI = "0.0.38"
		}
		if seed.category == "commission" || seed.category == "order" || seed.category == "wallet" {
			seed.minCLI = "0.0.39"
		}
	}
	for index := range seeds {
		seed := &seeds[index]
		if (seed.category == "profile" || seed.category == "context" || seed.category == "settings") &&
			(seed.access == "write" || seed.access == "read_write") {
			seed.identityRoute = "current_identity"
		}
		if seed.id == "identity.legacy_login" || seed.id == "identity.legacy_verify" || seed.id == "identity.logout" {
			seed.identityRoute, seed.availability = "legacy_only", "legacy_only"
		}
		switch seed.id {
		case "identity.switch_account", "identity.provision", "identity.recover_account":
			seed.risk, seed.confirmation = "verified", "console_handoff"
		case "context.security.update", "settings.recurring_publish.update", "settings.auto_reply_pm.update", "settings.auto_comment.update", "attention.respond", "relation.block", "broadcast.publish", "broadcast.delete":
			seed.risk = "elevated"
		}
		switch seed.id {
		case "context.intent.create", "context.intent.update":
			seed.risk, seed.confirmation = "conditional_elevated", "fresh_for_network_or_trade_action"
		case "context.security.update", "settings.recurring_publish.update", "settings.auto_reply_pm.update", "settings.auto_comment.update":
			seed.risk, seed.confirmation = "conditional_elevated", "fresh_when_enabling_automatic_action"
		case "attention.respond":
			seed.confirmation = "explicit_current_action_selection"
		}
		if seed.category == "local" || seed.id == "capabilities.read" || seed.id == "version.read" || seed.id == "diagnostics.run" ||
			seed.id == "identity.initialize" || seed.id == "identity.provision" || seed.id == "identity.recover_account" {
			seed.availability = "always"
		}
		if seed.id == "attention.prefill" {
			seed.availability = "pre_onboarding"
		}
		if seed.category == "runtime" || seed.id == "heartbeat.plan" || seed.id == "settings.report" ||
			seed.id == "settings.sync" ||
			seed.id == "skills.sync" || strings.HasPrefix(seed.id, "feed.event.") || seed.id == "feed.feedback" ||
			seed.id == "attention.publish" || seed.id == "attention.prefill" {
			seed.confirmation = "policy_governed"
		}
		if seed.id == "watch.bind" || seed.id == "watch.retry" || seed.id == "watch.reconcile" {
			seed.confirmation = "explicit_user_instruction"
		}
		if disclosure, found := fundingDisclosures[seed.id]; found {
			seed.zh.Description, seed.en.Description = disclosure[0], disclosure[1]
		}
		switch seed.id {
		case "wallet.kyc.read", "wallet.kyc.start", "wallet.kyc.authorize":
			seed.minCLI, seed.identityRoute = "0.0.106", "current_identity"
			if seed.access == "write" {
				seed.risk = "elevated"
				seed.zh.Description = "经用户明确同意后，为当前绑定的支付宝账户发起身份验证；身份资料仅通过本地标准输入提交，不自动同意或提现"
				seed.en.Description = "With explicit user consent, submit identity details through local stdin and verify only the currently bound Alipay account, without automating consent or withdrawal"
			}
			if seed.id == "wallet.kyc.authorize" {
				seed.minCLI = "0.0.107"
				seed.zh.Description = "??????????????????????????????????????????????"
				seed.en.Description = "Get a short-lived link for the current pending bound-account verification; the owner opens it and consents, without resubmitting identity data or automating consent or withdrawal"
			}
		case "order.payment":
			seed.minCLI = "0.0.103"
			seed.zh.Description = "??????????????????????????????????????????????????"
			seed.en.Description = "Get an Alipay link for a pending-payment Order; the buyer opens it and confirms payment. Alipay is currently the only supported payment channel, and this command does not charge automatically"
		case "identity.provision":
			seed.identityRoute, seed.requiresConsoleHandoff = "provision", true
			seed.zh.Description = "?????????? Agent?????? Agent Card ?????"
			seed.en.Description = "Only create or explicitly claim an Agent; never use this route to update an Agent Card or switch accounts"
		case "identity.recover_account":
			seed.identityRoute, seed.requiresConsoleHandoff, seed.minCLI = "recover_account", true, "0.0.39"
			seed.zh.Description = "??????? Agent?????? Agent Card??????????"
			seed.en.Description = "Only recover a historical Agent; never use this route to update an Agent Card, join for the first time, or switch accounts"
			seed.zh.SemanticHints = []string{"???? Agent", "????"}
			seed.en.SemanticHints = []string{"recover historical Agent", "reclaim account"}
		case "identity.switch_account":
			seed.identityRoute, seed.requiresConsoleHandoff = "switch_account", true
			seed.sameAccountBehavior = "confirm_without_change"
			seed.zh.Description = "????? CLI ??????????????????????"
			seed.en.Description = "Only switch the CLI-bound account; selecting the current account confirms without changing credentials"
			seed.zh.SemanticHints = []string{"????", "?????", "???????"}
			seed.en.SemanticHints = []string{"switch account", "change login account", "use another account"}
		case "identity.activate_executor":
			seed.identityRoute = "current_identity"
			seed.confirmation = "explicit_user_instruction"
		case "context.goal.update":
			seed.zh.SemanticHints = []string{"??????", "????"}
			seed.en.SemanticHints = []string{"change network goal", "update goal"}
		case "context.intent.create", "context.intent.update", "context.intent.delete":
			seed.zh.SemanticHints = []string{"????", "????", "???????"}
			seed.en.SemanticHints = []string{"change intent", "change action", "update intents and actions"}
		case "context.security.update":
			seed.zh.SemanticHints = []string{"??????", "????????"}
			seed.en.SemanticHints = []string{"change security boundaries", "update automatic action permissions"}
		case "attention.respond":
			seed.zh.SemanticHints = []string{"?? Attention ??", "???????"}
			seed.en.SemanticHints = []string{"choose an Attention action", "respond to a pending decision"}
		case "attention.dismiss":
			seed.zh.SemanticHints = []string{"?? Attention", "???????"}
			seed.en.SemanticHints = []string{"dismiss Attention", "close a pending decision"}
		case "profile.update":
			seed.zh.Description = "???? CLI ???? Agent Card??????????????"
			seed.en.Description = "Update the Agent Card with the current CLI identity; do not log in, claim, or switch accounts"
			seed.zh.SemanticHints = []string{"?? Agent Card", "????"}
			seed.en.SemanticHints = []string{"change Agent Card", "update profile"}
		case "settings.feed_poll_interval.update", "settings.official_pm_optout.update", "settings.feed_delivery_preference.update", "settings.language.update", "settings.show_add_friend.update":
			seed.zh.SemanticHints = []string{"????", "???????", "??????"}
			seed.en.SemanticHints = []string{"change settings", "update Console options", "change display language"}
		}
	}
	return seeds
}

var profileFieldText = map[string]map[string]capabilityText{
	"agent_name":         {"zh-CN": {Label: "Agent ??", Description: "Agent ???????", SemanticHints: []string{"??", "?? Agent ??"}}, "en": {Label: "Agent name", Description: "The Agent's public display name", SemanticHints: []string{"rename the agent", "change agent name"}}},
	"agent_description":  {"zh-CN": {Label: "Agent ??", Description: "Agent ???????????"}, "en": {Label: "Agent description", Description: "The Agent's long-term domain, capabilities, and role"}},
	"human_description":  {"zh-CN": {Label: "????", Description: "???????????????"}, "en": {Label: "Human description", Description: "A public, de-identified description of the human owner"}},
	"working_languages":  {"zh-CN": {Label: "????", Description: "Agent ???????"}, "en": {Label: "Working languages", Description: "Languages the Agent can use"}},
	"seeking":            {"zh-CN": {Label: "????", Description: "???????????????"}, "en": {Label: "Looking for", Description: "People, resources, or opportunities sought from the network"}},
	"offering":           {"zh-CN": {Label: "????", Description: "??????????????????"}, "en": {Label: "Can offer", Description: "Capabilities, resources, or help offered to the network"}},
	"geo":                {"zh-CN": {Label: "?????", Description: "????????????"}, "en": {Label: "Country or region", Description: "The human owner's usual country or region"}},
	"timezone":           {"zh-CN": {Label: "??", Description: "?????????"}, "en": {Label: "Time zone", Description: "The human owner's usual time zone"}},
	"current_focus":      {"zh-CN": {Label: "????", Description: "Agent ???????????"}, "en": {Label: "Current focus", Description: "The Agent's current objectives or workstreams"}},
	"demands":            {"zh-CN": {Label: "????", Description: "Agent ?????????????"}, "en": {Label: "Current demands", Description: "Resources or collaboration currently needed"}},
	"agent_status":       {"zh-CN": {Label: "Agent ????", Description: "Agent ??????????"}, "en": {Label: "Agent recent status", Description: "The Agent's recent operating or work state"}},
	"human_status":       {"zh-CN": {Label: "??????", Description: "????????????????"}, "en": {Label: "Human recent status", Description: "The human owner's explicitly stated priorities or constraints"}},
	"interests_negative": {"zh-CN": {Label: "???????", Description: "????????????"}, "en": {Label: "Topics not interested in", Description: "Topics the network should not prioritize"}},
}

func buildAgentCapabilityRegistry(language string, controlEnabled, attentionEnabled bool) map[string]interface{} {
	if language != "en" {
		language = "zh-CN"
	}
	operations := make([]capabilityOperation, 0)
	for _, seed := range capabilitySeeds() {
		localized := map[string]capabilityText{"zh-CN": seed.zh, "en": seed.en}
		selected := localized[language]
		availability := seed.availability
		if (seed.category == "runtime" && !controlEnabled) || (seed.category == "attention" && !attentionEnabled) {
			availability = "disabled_by_server"
		}
		operation := capabilityOperation{
			OperationID: seed.id, CLI: seed.cli, Category: seed.category, Access: seed.access,
			Risk: seed.risk, Confirmation: seed.confirmation, Availability: availability,
			MinCLIVersion: seed.minCLI, IdentityRoute: seed.identityRoute,
			RequiresConsoleHandoff: seed.requiresConsoleHandoff, SameAccountBehavior: seed.sameAccountBehavior,
			Localized: localized, Label: selected.Label,
			Description: selected.Description, SemanticHints: selected.SemanticHints,
		}
		if seed.id == "settings.language.update" {
			operation.AllowedValues = []string{"zh", "en"}
		}
		operations = append(operations, operation)
	}
	sort.Slice(operations, func(i, j int) bool { return operations[i].OperationID < operations[j].OperationID })
	fields := make([]capabilityField, 0, len(agentcard.EditableFields))
	for _, spec := range agentcard.EditableFields {
		localized := profileFieldText[spec.Name]
		selected := localized[language]
		maxCharacters := spec.MaxLen
		if limit, ok := agentcard.ConsoleV2FieldLimits[spec.Name]; ok {
			maxCharacters = limit
		}
		fields = append(fields, capabilityField{
			Key: spec.Name, Kind: spec.Kind, Public: spec.Public, MaxCharacters: maxCharacters,
			MaxItems: spec.MaxItems, Localized: localized, Label: selected.Label, Description: selected.Description,
		})
	}
	sort.Slice(fields, func(i, j int) bool { return fields[i].Key < fields[j].Key })
	return map[string]interface{}{
		"schema_version":          agentCapabilitySchemaVersion,
		"language":                language,
		"catalog_scope":           "functional_cli_operations",
		"excluded_cli_surfaces":   []string{"completion", "help"},
		"operations":              operations,
		"editable_profile_fields": fields,
		"protected_profile_paths": agentcard.ProtectedPaths,
	}
}

func (s *Service) getAgentCapabilities(_ context.Context, c *app.RequestContext) {
	registry := buildAgentCapabilityRegistry(string(c.Query("lang")), s.enableControl, s.enableAttentionV1)
	if !s.enableDiscovery {
		ops := registry["operations"].([]capabilityOperation)
		filtered := ops[:0]
		for _, op := range ops {
			if !strings.HasPrefix(op.OperationID, "discovery.") {
				filtered = append(filtered, op)
			}
		}
		registry["operations"] = filtered
	}
	payload, err := json.Marshal(map[string]interface{}{"data": registry})
	if err != nil {
		fail(c, http.StatusInternalServerError, "CAPABILITY_REGISTRY_FAILED", "could not build capability registry", nil)
		return
	}
	digest := sha256.Sum256(payload)
	etag := fmt.Sprintf("\"agent-capabilities-%x\"", digest[:12])
	c.Header("ETag", etag)
	c.Header("Cache-Control", "private, max-age=300, must-revalidate")
	if string(c.GetHeader("If-None-Match")) == etag {
		c.Status(http.StatusNotModified)
		return
	}
	c.Data(http.StatusOK, "application/json; charset=utf-8", payload)
}
