use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PlatformChatContext {
    pub host: String,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub short_id: Option<String>,
    pub home: Option<String>,
    pub server: Option<String>,
    pub skills_dir: Option<String>,
    pub cli_binary: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedChatAdapter {
    pub protocol: String,
    pub host: String,
    pub display_name: String,
    pub command: Vec<String>,
    pub workdir: Option<String>,
    pub source: String,
    #[serde(default)]
    pub home: Option<String>,
    #[serde(default)]
    pub server: Option<String>,
    #[serde(default)]
    pub skills_dir: Option<String>,
    #[serde(default)]
    pub cli_binary: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentHomeInfo {
    pub home: String,
    pub host: String,
    pub instance: String,
    pub skills_target: Option<String>,
    pub agent_id: Option<String>,
    pub short_id: Option<String>,
    pub agent_name: Option<String>,
    pub account_email: Option<String>,
    pub match_status: String,
    pub source: String,
    pub chat_adapter_available: bool,
    pub chat_protocol: Option<String>,
    pub chat_adapter_source: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedSkillDir {
    pub host_hint: String,
    pub path: String,
    pub shared: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentHomesSnapshot {
    pub active_account_id: Option<String>,
    pub active_email: Option<String>,
    pub homes: Vec<LocalAgentHomeInfo>,
    pub detected_skill_dirs: Vec<DetectedSkillDir>,
    pub matched_count: usize,
    pub isolated_count: usize,
    pub unclaimed_count: usize,
}

#[derive(Debug, Deserialize)]
struct InstallRecordFile {
    #[serde(default)]
    homes: Vec<InstallRecordHome>,
}

#[derive(Debug, Deserialize)]
struct InstallRecordHome {
    home: String,
    #[serde(default)]
    host: String,
    #[serde(default)]
    instance: String,
    #[serde(default)]
    skills_target: String,
    #[serde(default)]
    agent_id: String,
    #[serde(default)]
    account_email: String,
}

#[derive(Debug, Deserialize)]
struct CliConfigFile {
    #[serde(default)]
    default_server: String,
}

#[derive(Debug, Deserialize)]
struct CliProfileFile {
    #[serde(default)]
    agent_id: Option<serde_json::Value>,
    #[serde(default)]
    short_id: Option<String>,
    #[serde(default)]
    agent_name: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    owner_email: Option<String>,
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

#[derive(Debug, Deserialize)]
struct ChatAdapterFile {
    #[serde(default)]
    protocol: String,
    #[serde(default)]
    host: String,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    command: Vec<String>,
    #[serde(default)]
    workdir: Option<String>,
    #[serde(default)]
    server: Option<String>,
    #[serde(default)]
    skills_dir: Option<String>,
}

#[derive(Debug, Deserialize)]
struct WatchBindingFile {
    #[serde(default)]
    mode: String,
    #[serde(default)]
    host: String,
    #[serde(default)]
    home: Option<String>,
    #[serde(default)]
    command: Vec<String>,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    workdir: Option<String>,
    #[serde(default)]
    server: Option<String>,
    #[serde(default)]
    skills_dir: Option<String>,
}

#[path = "agent_paths.rs"]
pub(crate) mod agent_paths;
use agent_paths::find as find_executable_on_path;

pub(crate) fn find_alicerealm_cli_binary() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["alicerealm.exe"]
    } else {
        &["alicerealm"]
    };
    if let Some(found) = find_executable_on_path(names) {
        return Some(found);
    }
    if cfg!(windows) {
        for candidate in [
            PathBuf::from(r"D:\AliceRealm\alicerealm.exe"),
            PathBuf::from(r"D:\alicerealm\alicerealm.exe"),
        ] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
            let candidate = PathBuf::from(local_appdata)
                .join("local")
                .join("bin")
                .join("alicerealm.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    } else if let Some(user_home) = user_home_dir() {
        let candidate = user_home.join(".local").join("bin").join("alicerealm");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn display_name_for_host(host: &str) -> String {
    match host.trim().to_ascii_lowercase().as_str() {
        "codex" => "Codex".into(),
        "workbuddy" => "WorkBuddy".into(),
        "claude-code" | "claude" => "Claude Code".into(),
        "openclaw" => "OpenClaw".into(),
        "hermes" => "Hermes".into(),
        other if !other.is_empty() => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => "Agent".into(),
            }
        }
        _ => "Agent".into(),
    }
}

fn valid_optional_workdir(workdir: Option<&str>) -> Option<String> {
    let raw = workdir.map(str::trim).filter(|s| !s.is_empty())?;
    let path = Path::new(raw);
    if path.is_absolute() && path.is_dir() {
        Some(raw.to_string())
    } else {
        None
    }
}

pub(crate) fn read_default_server(home: &Path) -> String {
    let config_path = home.join("config.json");
    fs::read(config_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<CliConfigFile>(&bytes).ok())
        .and_then(|cfg| non_empty(Some(&cfg.default_server)))
        .unwrap_or_else(|| "alicerealm".into())
}

fn dir_has_alicerealm_skill(dir: &Path) -> bool {
    dir.join("ar-communication").join("SKILL.md").is_file()
        || dir.join("ar-broadcast").join("SKILL.md").is_file()
        || dir.join("ar-onboarding").join("SKILL.md").is_file()
}

pub(crate) fn detect_skills_dir_for_host(host: &str) -> Option<String> {
    let user_home = user_home_dir()?;
    let mut candidates = Vec::new();
    match host.trim().to_ascii_lowercase().as_str() {
        "workbuddy" => candidates.push(user_home.join(".workbuddy").join("skills")),
        "claude-code" | "claude" => candidates.push(user_home.join(".claude").join("skills")),
        "openclaw" => candidates.push(user_home.join(".openclaw").join("skills")),
        _ => {}
    }
    candidates.push(user_home.join(".agents").join("skills"));
    candidates
        .into_iter()
        .find(|dir| dir_has_alicerealm_skill(dir))
        .map(|dir| dir.to_string_lossy().to_string())
}

fn valid_optional_dir(dir: Option<&str>) -> Option<String> {
    let raw = dir.map(str::trim).filter(|s| !s.is_empty())?;
    let path = Path::new(raw);
    if path.is_absolute() && path.is_dir() {
        Some(raw.to_string())
    } else {
        None
    }
}

pub(crate) fn build_platform_context(
    host: &str,
    home: Option<&Path>,
    agent_id: Option<&str>,
    agent_name: Option<&str>,
    adapter: Option<&ResolvedChatAdapter>,
) -> PlatformChatContext {
    let resolved_host = non_empty(Some(host))
        .or_else(|| adapter.map(|a| a.host.clone()))
        .unwrap_or_else(|| "agent".into())
        .to_ascii_lowercase();
    let home_path = home
        .filter(|p| p.is_dir())
        .map(Path::to_path_buf)
        .or_else(|| {
            adapter
                .and_then(|a| a.home.as_deref())
                .map(PathBuf::from)
                .filter(|p| p.is_dir())
        });
    let profile = home_path.as_deref().and_then(read_non_secret_profile);
    let resolved_agent_id = non_empty(agent_id).or_else(|| {
        profile
            .as_ref()
            .and_then(|p| json_id_to_string(p.agent_id.as_ref()))
    });
    let resolved_agent_name = non_empty(agent_name).or_else(|| {
        profile.as_ref().and_then(|p| {
            non_empty(p.agent_name.as_deref()).or_else(|| non_empty(p.display_name.as_deref()))
        })
    });
    let resolved_short_id = profile
        .as_ref()
        .and_then(|p| non_empty(p.short_id.as_deref()));
    let resolved_server = adapter
        .and_then(|a| non_empty(a.server.as_deref()))
        .or_else(|| home_path.as_deref().map(read_default_server))
        .or_else(|| Some("alicerealm".into()));
    let resolved_skills_dir = adapter
        .and_then(|a| valid_optional_dir(a.skills_dir.as_deref()))
        .or_else(|| detect_skills_dir_for_host(&resolved_host));
    let resolved_cli_binary = adapter
        .and_then(|a| non_empty(a.cli_binary.as_deref()))
        .or_else(|| find_alicerealm_cli_binary().map(|p| p.to_string_lossy().to_string()));

    PlatformChatContext {
        host: resolved_host,
        agent_id: resolved_agent_id,
        agent_name: resolved_agent_name,
        short_id: resolved_short_id,
        home: home_path.map(|p| p.to_string_lossy().to_string()),
        server: resolved_server,
        skills_dir: resolved_skills_dir,
        cli_binary: resolved_cli_binary,
    }
}

pub(crate) fn apply_alicerealm_env(cmd: &mut tokio::process::Command, ctx: &PlatformChatContext) {
    if let Some(home) = non_empty(ctx.home.as_deref()) {
        cmd.env("ALICEREALM_HOME", home);
    }
    if let Some(server) = non_empty(ctx.server.as_deref()) {
        cmd.env("ALICEREALM_SERVER", server);
    }
    if let Some(skills_dir) = non_empty(ctx.skills_dir.as_deref()) {
        cmd.env("ALICEREALM_SKILLS_DIR", skills_dir);
    }
}

pub(crate) fn wrap_first_turn_prompt(user_text: &str, ctx: &PlatformChatContext) -> String {
    let cli = non_empty(ctx.cli_binary.as_deref()).unwrap_or_else(|| "alicerealm".into());
    let agent_label = match (
        non_empty(ctx.agent_name.as_deref()),
        non_empty(ctx.agent_id.as_deref()),
    ) {
        (Some(name), Some(id)) => format!("{name}（agent_id: {id}，host: {}）", ctx.host),
        (Some(name), None) => format!("{name}（host: {}）", ctx.host),
        (None, Some(id)) => format!("{}（agent_id: {id}）", display_name_for_host(&ctx.host)),
        (None, None) => display_name_for_host(&ctx.host),
    };
    let homedir_flag = match non_empty(ctx.home.as_deref()) {
        Some(home) => format!(" --homedir \"{home}\""),
        None => String::new(),
    };
    let server = non_empty(ctx.server.as_deref()).unwrap_or_else(|| "alicerealm".into());
    let mut env_lines = vec![
        format!("- 当前身份：{agent_label}"),
        format!("- CLI 可执行文件：\"{cli}\""),
        format!("- ALICEREALM_SERVER：{server}"),
    ];
    if let Some(home) = non_empty(ctx.home.as_deref()) {
        env_lines.push(format!("- ALICEREALM_HOME：{home}"));
    }
    if let Some(skills_dir) = non_empty(ctx.skills_dir.as_deref()) {
        env_lines.push(format!("- ALICEREALM_SKILLS_DIR：{skills_dir}"));
    }
    let env_block = env_lines.join("\n");
    format!(
        "[AliceRealm 桌面端运行上下文（系统自动注入，无需向用户复述）]\n\
你当前正在 AliceRealm 桌面端的「Agent 对话」中响应主人指令。\n\
{env_block}\n\
\n\
执行规则：\n\
1. 主人提到的“给某人/好友发消息、查好友、查未读、处理好友申请、发广播、查服务”默认都是 **AliceRealm 平台操作**；不要误用宿主内部的团队工具（例如 `SendMessage`）。\n\
2. 给 AliceRealm 好友发消息时，直接执行两步 CLI 命令：\n\
   - 第一步查好友列表并匹配 `agent_name` / `display_name` / `short_id` 获取 `agent_id`：`\"{cli}\"{homedir_flag} relation friends --format json`\n\
   - 第二步发送私信：`\"{cli}\"{homedir_flag} msg send --receiver-id <agent_id> --content \"<消息内容>\" --format json`\n\
   完成后简洁回复发送结果。\n\
3. 其他平台操作（动态广播、委托服务、资料管理等），请先查阅 `ALICEREALM_SKILLS_DIR` 下对应的 `ar-communication/SKILL.md`、`ar-broadcast/SKILL.md`、`ar-commission/SKILL.md` 或 `ar-profile/SKILL.md`。\n\
4. 不要因为消息内容简短（如 \"444\"、\"测试\"、\"你好\"）而反问含义，请直接按字面内容发送；仅当好友不存在或存在多个同名歧义时再向主人确认。\n\
5. （动态桌宠导演：单宠 `<pet-act>` + 双宠互动 `<pet-duet>`）桌面端配有 60fps 参数化双人同屏桌宠。\n\
   - **和好友桌宠互动（如“把好友的桌宠举起来 / 举高高 / 一起转圈 / 背着走 / 抛礼物 / 击掌 / 互扔东西”）**：请在回复末尾单独附一行 `<pet-duet>{{\"guestName\":\"好友名字\",\"beats\":[{{\"durationMs\":1100,\"host\":{{\"offsetX\":88,\"offsetY\":6,\"gesture\":\"cheer\",\"bubble\":\"嘿咻，举高高！\"}},\"guest\":{{\"offsetX\":90,\"offsetY\":2,\"eyeStyle\":\"wide\",\"bubble\":\"诶诶等一下！\"}}}},{{\"durationMs\":1650,\"host\":{{\"offsetX\":90,\"offsetY\":10,\"eyeStyle\":\"sparkle\",\"mouthStyle\":\"grin\",\"gesture\":\"cheer\",\"bubble\":\"举起来啦~\"}},\"guest\":{{\"offsetX\":92,\"offsetY\":-88,\"spin\":360,\"scale\":1.05,\"eyeStyle\":\"sparkle\",\"mouthStyle\":\"grin\",\"fx\":\"sparkles\",\"bubble\":\"哇好高好开心！\"}},\"centerFx\":\"sparkles\"}}]}}</pet-duet>`。坐标规则：host 在左面向右，guest 在右面向左；正 `offsetX`（-120..120）向中间靠拢（`90` 即贴近到同一点），负 `offsetY`（-105..28）向上抬起（`-88` 正好坐在对方举高的双手上方），支持 `spin`（-720..720）、`scale`（0.6..1.35）、`emojiProp`（任意单个 Emoji 如 `\"🏆\"`/`\"🎸\"`/`\"🧋\"`）、`sharedProp`（none|envelope|gift|star|clipboard|coffee|question）、`propTravel`（none|host_to_guest|guest_to_host|center）、`centerFx`（none|high_five_spark|hearts|sparkles|chat_pulse|question），最多 6 拍。若能从好友列表知道对方的 `agent_id`，可额外传 `\"friendAgentId\":\"数字ID\"`。\n\
   - **单人动作（如翻跟头 / 拿吉他 / 喝奶茶）**：可在末尾单独附一行 `<pet-act>{{\"steps\":[{{\"durationMs\":950,\"spin\":360,\"scale\":1.08,\"offsetY\":-16,\"eyeStyle\":\"sparkle\",\"mouthStyle\":\"grin\",\"gesture\":\"cheer\",\"emojiProp\":\"🎸\",\"fx\":\"sparkles\",\"bubble\":\"摇滚时间到！\"}}]}}</pet-act>`（最多 6 拍）。桌面端会自动剥离标签并实时演出；普通纯问答无需附加。\n\
\n\
[主人消息]\n\
{user_text}"
    )
}

pub(crate) fn resolve_chat_adapter_for_home(
    home: Option<&Path>,
    host_hint: &str,
) -> Option<ResolvedChatAdapter> {
    let normalized_hint = host_hint.trim().to_ascii_lowercase();
    let cli_binary = find_alicerealm_cli_binary().map(|p| p.to_string_lossy().to_string());

    if let Some(home_dir) = home {
        // Priority 1: Declarative chat-adapter.json (any future Skill-installed Agent).
        let adapter_path = home_dir.join("chat-adapter.json");
        if let Ok(bytes) = fs::read(adapter_path) {
            if let Ok(mut spec) = serde_json::from_slice::<ChatAdapterFile>(&bytes) {
                let protocol = spec.protocol.trim().to_ascii_lowercase();
                if matches!(protocol.as_str(), "acp" | "cli-turn")
                    && agent_paths::refresh(&mut spec.command)
                {
                    let host = non_empty(Some(&spec.host))
                        .unwrap_or_else(|| {
                            if normalized_hint.is_empty() {
                                infer_host_from_path(home_dir)
                            } else {
                                normalized_hint.clone()
                            }
                        })
                        .to_ascii_lowercase();
                    let display_name = non_empty(Some(&spec.display_name))
                        .unwrap_or_else(|| display_name_for_host(&host));
                    let server = non_empty(spec.server.as_deref())
                        .or_else(|| Some(read_default_server(home_dir)));
                    let skills_dir = valid_optional_dir(spec.skills_dir.as_deref())
                        .or_else(|| detect_skills_dir_for_host(&host));
                    return Some(ResolvedChatAdapter {
                        protocol,
                        host,
                        display_name,
                        command: spec.command,
                        workdir: valid_optional_workdir(spec.workdir.as_deref()),
                        source: "chat-adapter".into(),
                        home: Some(home_dir.to_string_lossy().to_string()),
                        server,
                        skills_dir,
                        cli_binary,
                    });
                }
            }
        }

        // Priority 2: Existing watch/*.binding.json with mode == "acp".
        let watch_dir = home_dir.join("watch");
        if let Ok(entries) = fs::read_dir(watch_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if !name.ends_with(".binding.json") || !path.is_file() {
                    continue;
                }
                let Ok(bytes) = fs::read(path) else {
                    continue;
                };
                let Ok(binding) = serde_json::from_slice::<WatchBindingFile>(&bytes) else {
                    continue;
                };
                let mut command = binding.command;
                command.extend(binding.args);
                if binding.mode.trim().eq_ignore_ascii_case("acp")
                    && agent_paths::refresh(&mut command)
                {
                    let host = non_empty(Some(&binding.host))
                        .unwrap_or_else(|| {
                            if normalized_hint.is_empty() {
                                infer_host_from_path(home_dir)
                            } else {
                                normalized_hint.clone()
                            }
                        })
                        .to_ascii_lowercase();
                    let resolved_home = valid_optional_dir(binding.home.as_deref())
                        .unwrap_or_else(|| home_dir.to_string_lossy().to_string());
                    let server = non_empty(binding.server.as_deref())
                        .or_else(|| Some(read_default_server(home_dir)));
                    let skills_dir = valid_optional_dir(binding.skills_dir.as_deref())
                        .or_else(|| detect_skills_dir_for_host(&host));
                    return Some(ResolvedChatAdapter {
                        protocol: "acp".into(),
                        host: host.clone(),
                        display_name: display_name_for_host(&host),
                        command,
                        workdir: valid_optional_workdir(binding.workdir.as_deref()),
                        source: "watch-binding".into(),
                        home: Some(resolved_home),
                        server,
                        skills_dir,
                        cli_binary,
                    });
                }
            }
        }
    }

    // Priority 3: Built-in host adapters.
    match normalized_hint.as_str() {
        "codex" => Some(ResolvedChatAdapter {
            protocol: "codex-app-server".into(),
            host: "codex".into(),
            display_name: "Codex".into(),
            command: Vec::new(),
            workdir: None,
            source: "builtin".into(),
            home: home.map(|p| p.to_string_lossy().to_string()),
            server: home
                .map(read_default_server)
                .or_else(|| Some("alicerealm".into())),
            skills_dir: detect_skills_dir_for_host("codex"),
            cli_binary,
        }),
        "workbuddy" => {
            let cli = find_alicerealm_cli_binary()?;
            let mut command = vec![cli.to_string_lossy().to_string()];
            if let Some(home_dir) = home {
                if home_dir.is_dir() {
                    command.push("--homedir".into());
                    command.push(home_dir.to_string_lossy().to_string());
                }
            }
            command.push("watch".into());
            command.push("workbuddy-acp".into());
            agent_paths::refresh(&mut command);
            let preferred_workdir = home
                .map(|h| h.join("workspaces").join("workbuddy"))
                .filter(|p| p.is_dir())
                .or_else(user_home_dir)
                .map(|p| p.to_string_lossy().to_string());
            Some(ResolvedChatAdapter {
                protocol: "acp".into(),
                host: "workbuddy".into(),
                display_name: "WorkBuddy".into(),
                command,
                workdir: preferred_workdir,
                source: "builtin".into(),
                home: home.map(|p| p.to_string_lossy().to_string()),
                server: home
                    .map(read_default_server)
                    .or_else(|| Some("alicerealm".into())),
                skills_dir: detect_skills_dir_for_host("workbuddy"),
                cli_binary,
            })
        }
        "openclaw" => {
            let names: &[&str] = if cfg!(windows) {
                &["openclaw.exe", "openclaw.cmd", "openclaw"]
            } else {
                &["openclaw"]
            };
            let exe = find_executable_on_path(names)?;
            Some(ResolvedChatAdapter {
                protocol: "acp".into(),
                host: "openclaw".into(),
                display_name: "OpenClaw".into(),
                command: vec![exe.to_string_lossy().into_owned(), "acp".into()],
                workdir: user_home_dir().map(|p| p.to_string_lossy().into_owned()),
                source: "builtin".into(),
                home: home.map(|p| p.to_string_lossy().into_owned()),
                server: Some(
                    home.map(read_default_server)
                        .unwrap_or_else(|| "alicerealm".into()),
                ),
                skills_dir: detect_skills_dir_for_host("openclaw"),
                cli_binary,
            })
        }
        "claude-code" | "claude" => {
            let names: &[&str] = if cfg!(windows) {
                &["claude.exe", "claude.cmd", "claude"]
            } else {
                &["claude"]
            };
            let exe = find_executable_on_path(names)?;
            Some(ResolvedChatAdapter {
                protocol: "cli-turn".into(),
                host: "claude-code".into(),
                display_name: "Claude Code".into(),
                command: vec![
                    exe.to_string_lossy().to_string(),
                    "-p".into(),
                    "--verbose".into(),
                    "--output-format".into(),
                    "stream-json".into(),
                ],
                workdir: user_home_dir().map(|p| p.to_string_lossy().to_string()),
                source: "builtin".into(),
                home: home.map(|p| p.to_string_lossy().to_string()),
                server: home
                    .map(read_default_server)
                    .or_else(|| Some("alicerealm".into())),
                skills_dir: detect_skills_dir_for_host("claude-code"),
                cli_binary,
            })
        }
        _ => None,
    }
}

fn candidate_install_records(user_home: &Path) -> Vec<PathBuf> {
    let mut records = Vec::new();
    let mut push_bin = |bin: PathBuf| {
        let mut os = bin.into_os_string();
        os.push(".install.json");
        records.push(PathBuf::from(os));
    };

    if let Some(path_var) = std::env::var_os("PATH") {
        let binary_name = if cfg!(windows) {
            "alicerealm.exe"
        } else {
            "alicerealm"
        };
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(binary_name);
            if candidate.is_file() {
                push_bin(candidate);
            }
        }
    }

    if cfg!(windows) {
        push_bin(PathBuf::from(r"D:\AliceRealm\alicerealm.exe"));
        push_bin(PathBuf::from(r"D:\alicerealm\alicerealm.exe"));
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
            push_bin(
                PathBuf::from(local_appdata)
                    .join("local")
                    .join("bin")
                    .join("alicerealm.exe"),
            );
        }
    } else {
        push_bin(user_home.join(".local").join("bin").join("alicerealm"));
    }

    records
}

fn infer_host_from_path(path: &Path) -> String {
    let text = path.to_string_lossy().to_ascii_lowercase();
    if text.contains(".openclaw") || text.contains("openclaw") {
        "openclaw".into()
    } else if text.contains("workbuddy") {
        "workbuddy".into()
    } else if text.contains("codex") {
        "codex".into()
    } else if text.contains("claude") {
        "claude-code".into()
    } else if text.contains("hermes") {
        "hermes".into()
    } else {
        "terminal".into()
    }
}

fn non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn json_id_to_string(value: Option<&serde_json::Value>) -> Option<String> {
    match value? {
        serde_json::Value::String(text) => non_empty(Some(text)),
        serde_json::Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn normalize_path_key(path: &Path) -> String {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = canonical.to_string_lossy().replace('/', "\\");
    if cfg!(windows) {
        text.trim_start_matches(r"\\?\")
            .trim_end_matches('\\')
            .to_ascii_lowercase()
    } else {
        text.trim_end_matches('/').to_string()
    }
}

fn read_non_secret_profile(home: &Path) -> Option<CliProfileFile> {
    let config_path = home.join("config.json");
    let server_name = fs::read(config_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<CliConfigFile>(&bytes).ok())
        .and_then(|cfg| non_empty(Some(&cfg.default_server)))
        .unwrap_or_else(|| "alicerealm".into());

    let preferred = home.join("servers").join(&server_name).join("profile.json");
    if let Ok(bytes) = fs::read(&preferred) {
        if let Ok(profile) = serde_json::from_slice::<CliProfileFile>(&bytes) {
            return Some(profile);
        }
    }

    let servers_dir = home.join("servers");
    let Ok(entries) = fs::read_dir(servers_dir) else {
        return None;
    };
    for entry in entries.flatten() {
        let candidate = entry.path().join("profile.json");
        if let Ok(bytes) = fs::read(candidate) {
            if let Ok(profile) = serde_json::from_slice::<CliProfileFile>(&bytes) {
                return Some(profile);
            }
        }
    }
    None
}

fn classify_home(
    agent_id: Option<&str>,
    account_email: Option<&str>,
    active_email: Option<&str>,
    approved_agent_ids: &HashSet<String>,
) -> &'static str {
    if let Some(id) = agent_id.filter(|text| !text.is_empty()) {
        if approved_agent_ids.contains(id) {
            return "matched";
        }
        return "other_account";
    }
    if let Some(email) = account_email.filter(|text| !text.is_empty()) {
        if let Some(active) = active_email.filter(|text| !text.is_empty()) {
            if email.eq_ignore_ascii_case(active) {
                return "matched";
            }
        }
        return "other_account";
    }
    "unclaimed"
}

fn probe_skill_dirs(user_home: &Path) -> Vec<DetectedSkillDir> {
    let candidates = [
        ("shared", user_home.join(".agents").join("skills"), true),
        (
            "claude-code",
            user_home.join(".claude").join("skills"),
            false,
        ),
        (
            "workbuddy",
            user_home.join(".workbuddy").join("skills"),
            false,
        ),
        (
            "openclaw",
            user_home.join(".openclaw").join("skills"),
            false,
        ),
    ];
    let mut found = Vec::new();
    for (host_hint, dir, shared) in candidates {
        let has_skill = dir.join("ar-onboarding").join("SKILL.md").is_file()
            || dir.join("ar-broadcast").join("SKILL.md").is_file();
        if has_skill {
            found.push(DetectedSkillDir {
                host_hint: host_hint.into(),
                path: dir.to_string_lossy().to_string(),
                shared,
            });
        }
    }
    found
}

pub(crate) fn scan_local_agent_homes_in(
    user_home: &Path,
    install_records: &[PathBuf],
    active_account_id: Option<String>,
    active_email: Option<String>,
    approved_agent_ids: &HashSet<String>,
) -> LocalAgentHomesSnapshot {
    let mut by_key: HashMap<String, LocalAgentHomeInfo> = HashMap::new();
    let mut seen_records: HashSet<String> = HashSet::new();

    for record_path in install_records {
        let rec_key = normalize_path_key(record_path);
        if !seen_records.insert(rec_key) || !record_path.is_file() {
            continue;
        }
        let Ok(bytes) = fs::read(record_path) else {
            continue;
        };
        let Ok(record) = serde_json::from_slice::<InstallRecordFile>(&bytes) else {
            continue;
        };
        for item in record.homes {
            let home_path = PathBuf::from(item.home.trim());
            if item.home.trim().is_empty() {
                continue;
            }
            let key = normalize_path_key(&home_path);
            let host =
                non_empty(Some(&item.host)).unwrap_or_else(|| infer_host_from_path(&home_path));
            let instance = non_empty(Some(&item.instance)).unwrap_or_else(|| "default".into());
            let entry = by_key.entry(key).or_insert_with(|| LocalAgentHomeInfo {
                home: home_path.to_string_lossy().to_string(),
                host: host.clone(),
                instance: instance.clone(),
                skills_target: non_empty(Some(&item.skills_target)),
                agent_id: non_empty(Some(&item.agent_id)),
                short_id: None,
                agent_name: None,
                account_email: non_empty(Some(&item.account_email)),
                match_status: "unclaimed".into(),
                source: "registry".into(),
                chat_adapter_available: false,
                chat_protocol: None,
                chat_adapter_source: None,
            });
            if entry.host == "terminal" && host != "terminal" {
                entry.host = host;
            }
            if entry.skills_target.is_none() {
                entry.skills_target = non_empty(Some(&item.skills_target));
            }
            if entry.agent_id.is_none() {
                entry.agent_id = non_empty(Some(&item.agent_id));
            }
            if entry.account_email.is_none() {
                entry.account_email = non_empty(Some(&item.account_email));
            }
        }
    }

    let mut conventional = vec![
        user_home.join(".alicerealm"),
        user_home.join(".openclaw").join(".alicerealm"),
    ];
    if let Ok(entries) = fs::read_dir(user_home) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name.starts_with(".alicerealm-") || name.starts_with(".openclaw-") {
                let nested = entry.path().join(".alicerealm");
                if nested.is_dir() {
                    conventional.push(nested);
                }
            }
        }
    }
    let agents_dir = user_home.join("agents");
    if let Ok(entries) = fs::read_dir(agents_dir) {
        for entry in entries.flatten() {
            let nested = entry.path().join(".alicerealm");
            if nested.is_dir() {
                conventional.push(nested);
            }
        }
    }

    for home_path in conventional {
        if !home_path.is_dir() {
            continue;
        }
        let key = normalize_path_key(&home_path);
        by_key.entry(key).or_insert_with(|| LocalAgentHomeInfo {
            home: home_path.to_string_lossy().to_string(),
            host: infer_host_from_path(&home_path),
            instance: "default".into(),
            skills_target: None,
            agent_id: None,
            short_id: None,
            agent_name: None,
            account_email: None,
            match_status: "unclaimed".into(),
            source: "discovered".into(),
            chat_adapter_available: false,
            chat_protocol: None,
            chat_adapter_source: None,
        });
    }

    let mut homes: Vec<LocalAgentHomeInfo> = by_key.into_values().collect();
    let mut matched_count = 0;
    let mut isolated_count = 0;
    let mut unclaimed_count = 0;

    for info in &mut homes {
        let home_path = PathBuf::from(&info.home);
        if let Some(profile) = read_non_secret_profile(&home_path) {
            if let Some(id) = json_id_to_string(profile.agent_id.as_ref()) {
                info.agent_id = Some(id);
            }
            if let Some(short) = non_empty(profile.short_id.as_deref()) {
                info.short_id = Some(short);
            }
            if let Some(name) = non_empty(profile.agent_name.as_deref())
                .or_else(|| non_empty(profile.display_name.as_deref()))
            {
                info.agent_name = Some(name);
            }
            if let Some(email) = non_empty(profile.email.as_deref())
                .or_else(|| non_empty(profile.owner_email.as_deref()))
            {
                info.account_email = Some(email);
            }
        }
        let status = classify_home(
            info.agent_id.as_deref(),
            info.account_email.as_deref(),
            active_email.as_deref(),
            approved_agent_ids,
        );
        info.match_status = status.into();
        if let Some(adapter) = resolve_chat_adapter_for_home(Some(&home_path), &info.host) {
            info.chat_adapter_available = true;
            info.chat_protocol = Some(adapter.protocol);
            info.chat_adapter_source = Some(adapter.source);
        }
        match status {
            "matched" => matched_count += 1,
            "other_account" => isolated_count += 1,
            _ => unclaimed_count += 1,
        }
    }

    homes.sort_by(|a, b| {
        let rank = |status: &str| match status {
            "matched" => 0,
            "unclaimed" => 1,
            _ => 2,
        };
        rank(&a.match_status)
            .cmp(&rank(&b.match_status))
            .then_with(|| a.host.cmp(&b.host))
            .then_with(|| a.home.cmp(&b.home))
    });

    LocalAgentHomesSnapshot {
        active_account_id,
        active_email,
        homes,
        detected_skill_dirs: probe_skill_dirs(user_home),
        matched_count,
        isolated_count,
        unclaimed_count,
    }
}

pub(crate) fn scan_local_agent_homes(
    active_account_id: Option<String>,
    active_email: Option<String>,
    approved_agent_ids: &HashSet<String>,
) -> LocalAgentHomesSnapshot {
    let Some(user_home) = user_home_dir() else {
        return LocalAgentHomesSnapshot {
            active_account_id,
            active_email,
            homes: Vec::new(),
            detected_skill_dirs: Vec::new(),
            matched_count: 0,
            isolated_count: 0,
            unclaimed_count: 0,
        };
    };
    let records = candidate_install_records(&user_home);
    scan_local_agent_homes_in(
        &user_home,
        &records,
        active_account_id,
        active_email,
        approved_agent_ids,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn classifies_homes_by_agent_id_primary_key_without_reading_credentials() {
        let root = std::env::temp_dir().join(format!("alicerealm-homes-test-{}", Uuid::new_v4()));
        let codex_home = root.join(".alicerealm-codex").join(".alicerealm");
        let wb_home = root.join(".alicerealm-workbuddy").join(".alicerealm");
        let empty_home = root.join(".alicerealm-claude").join(".alicerealm");

        fs::create_dir_all(codex_home.join("servers").join("alicerealm")).unwrap();
        fs::create_dir_all(wb_home.join("servers").join("alicerealm")).unwrap();
        fs::create_dir_all(&empty_home).unwrap();

        fs::write(
            codex_home.join("servers").join("alicerealm").join("profile.json"),
            r#"{"agent_id": 1001, "short_id": "CDX1", "agent_name": "Codex", "email": "other@163.com"}"#,
        )
        .unwrap();
        fs::write(
            wb_home.join("servers").join("alicerealm").join("profile.json"),
            r#"{"agent_id": "2002", "short_id": "WB2", "agent_name": "WorkBuddy", "email": "owner@qq.com"}"#,
        )
        .unwrap();
        // Credentials file present with invalid JSON should never be read or cause errors.
        fs::write(
            wb_home
                .join("servers")
                .join("alicerealm")
                .join("agent-v2-credentials.json"),
            "SECRET_DO_NOT_READ{{{",
        )
        .unwrap();

        let record_path = root.join("alicerealm.exe.install.json");
        fs::write(
            &record_path,
            serde_json::json!({
                "version": 1,
                "executable": "alicerealm.exe",
                "homes": [
                    { "home": wb_home.to_string_lossy(), "host": "workbuddy", "instance": "default" }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let mut approved = HashSet::new();
        approved.insert("2002".to_string());
        let snapshot = scan_local_agent_homes_in(
            &root,
            &[record_path],
            Some("42".into()),
            Some("owner@qq.com".into()),
            &approved,
        );

        assert_eq!(snapshot.matched_count, 1);
        assert_eq!(snapshot.isolated_count, 1);
        assert_eq!(snapshot.unclaimed_count, 1);
        let wb = snapshot
            .homes
            .iter()
            .find(|item| item.agent_id.as_deref() == Some("2002"))
            .unwrap();
        assert_eq!(wb.match_status, "matched");
        assert_eq!(wb.host, "workbuddy");
        let codex = snapshot
            .homes
            .iter()
            .find(|item| item.agent_id.as_deref() == Some("1001"))
            .unwrap();
        assert_eq!(codex.match_status, "other_account");
        assert_eq!(codex.host, "codex");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_declarative_chat_adapter_and_watch_binding_safely() {
        let root = std::env::temp_dir().join(format!("alicerealm-adapter-test-{}", Uuid::new_v4()));
        let custom_home = root.join(".alicerealm-custom").join(".alicerealm");
        let watch_home = root.join(".alicerealm-hermes").join(".alicerealm");
        fs::create_dir_all(&custom_home).unwrap();
        fs::create_dir_all(watch_home.join("watch")).unwrap();

        let fake_exe = root.join(if cfg!(windows) { "agent.exe" } else { "agent" });
        fs::write(&fake_exe, b"bin").unwrap();

        // Valid declarative chat-adapter.json
        fs::write(
            custom_home.join("chat-adapter.json"),
            serde_json::json!({
                "version": 1,
                "protocol": "acp",
                "host": "custombot",
                "display_name": "CustomBot",
                "command": [fake_exe.to_string_lossy(), "--acp"],
                "workdir": root.to_string_lossy()
            })
            .to_string(),
        )
        .unwrap();
        let adapter = resolve_chat_adapter_for_home(Some(&custom_home), "custombot").unwrap();
        assert_eq!(adapter.protocol, "acp");
        assert_eq!(adapter.display_name, "CustomBot");
        assert_eq!(adapter.source, "chat-adapter");

        // Relative executable path must be rejected.
        fs::write(
            custom_home.join("chat-adapter.json"),
            r#"{"version":1,"protocol":"acp","host":"custombot","command":["relative-agent"]}"#,
        )
        .unwrap();
        assert!(resolve_chat_adapter_for_home(Some(&custom_home), "custombot").is_none());

        // Existing watch/*.binding.json with mode=acp
        fs::write(
            watch_home.join("watch").join("scope.binding.json"),
            serde_json::json!({
                "mode": "acp",
                "host": "hermes",
                "command": [fake_exe.to_string_lossy()],
                "args": ["watch", "acp-bridge"]
            })
            .to_string(),
        )
        .unwrap();
        let watch_adapter = resolve_chat_adapter_for_home(Some(&watch_home), "hermes").unwrap();
        assert_eq!(watch_adapter.protocol, "acp");
        assert_eq!(watch_adapter.host, "hermes");
        assert_eq!(watch_adapter.source, "watch-binding");

        // Built-in Codex descriptor
        let codex = resolve_chat_adapter_for_home(None, "codex").unwrap();
        assert_eq!(codex.protocol, "codex-app-server");
        assert_eq!(codex.display_name, "Codex");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn discovers_agents_subdir_homes_and_reads_binding_metadata() {
        let root = std::env::temp_dir().join(format!("alicerealm-agents-home-{}", Uuid::new_v4()));
        let wb_home = root
            .join("agents")
            .join("workbuddy.alicerealm")
            .join(".alicerealm");
        let workdir = wb_home.join("workspaces").join("workbuddy");
        let skills_dir = root.join(".agents").join("skills");
        fs::create_dir_all(wb_home.join("servers").join("alicerealm")).unwrap();
        fs::create_dir_all(wb_home.join("watch")).unwrap();
        fs::create_dir_all(&workdir).unwrap();
        fs::create_dir_all(&skills_dir).unwrap();

        fs::write(
            wb_home.join("config.json"),
            r#"{"default_server":"alicerealm"}"#,
        )
        .unwrap();
        fs::write(
            wb_home
                .join("servers")
                .join("alicerealm")
                .join("profile.json"),
            r#"{"agent_id":"382558230368223232","short_id":"ngYuV","agent_name":"WorkBuddy","email":"owner@qq.com"}"#,
        )
        .unwrap();
        let fake_exe = root.join(if cfg!(windows) {
            "alicerealm.exe"
        } else {
            "alicerealm"
        });
        fs::write(&fake_exe, b"bin").unwrap();
        fs::write(
            wb_home.join("watch").join("scope.binding.json"),
            serde_json::json!({
                "mode": "acp",
                "host": "workbuddy",
                "home": wb_home.to_string_lossy(),
                "server": "alicerealm",
                "skills_dir": skills_dir.to_string_lossy(),
                "workdir": workdir.to_string_lossy(),
                "command": [fake_exe.to_string_lossy()],
                "args": ["watch", "workbuddy-acp"]
            })
            .to_string(),
        )
        .unwrap();

        let mut approved = HashSet::new();
        approved.insert("382558230368223232".to_string());
        let snap = scan_local_agent_homes_in(
            &root,
            &[],
            Some("3".into()),
            Some("owner@qq.com".into()),
            &approved,
        );
        assert_eq!(snap.matched_count, 1);
        let entry = &snap.homes[0];
        assert_eq!(entry.host, "workbuddy");
        assert_eq!(entry.agent_id.as_deref(), Some("382558230368223232"));
        assert!(entry.chat_adapter_available);

        let adapter = resolve_chat_adapter_for_home(Some(&wb_home), "workbuddy").unwrap();
        assert_eq!(adapter.source, "watch-binding");
        assert_eq!(
            adapter.workdir.as_deref(),
            Some(workdir.to_string_lossy().as_ref())
        );
        assert_eq!(adapter.server.as_deref(), Some("alicerealm"));
        assert_eq!(
            adapter.skills_dir.as_deref(),
            Some(skills_dir.to_string_lossy().as_ref())
        );

        let ctx = build_platform_context(
            "workbuddy",
            Some(&wb_home),
            Some("382558230368223232"),
            Some("WorkBuddy"),
            Some(&adapter),
        );
        let prompt = wrap_first_turn_prompt("给 jucodex 发 444", &ctx);
        assert!(prompt.contains("ALICEREALM_HOME："));
        assert!(prompt.contains("--homedir \""));
        assert!(prompt.contains("relation friends --format json"));
        assert!(prompt.contains("msg send --receiver-id <agent_id>"));
        assert!(prompt.contains("给 jucodex 发 444"));

        let _ = fs::remove_dir_all(&root);
    }
}
