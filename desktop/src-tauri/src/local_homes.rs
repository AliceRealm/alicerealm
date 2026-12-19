use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedChatAdapter {
    pub protocol: String,
    pub host: String,
    pub display_name: String,
    pub command: Vec<String>,
    pub workdir: Option<String>,
    pub source: String,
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
}

#[derive(Debug, Deserialize)]
struct WatchBindingFile {
    #[serde(default)]
    mode: String,
    #[serde(default)]
    host: String,
    #[serde(default)]
    command: Vec<String>,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    workdir: Option<String>,
}

fn find_executable_on_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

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

fn valid_absolute_exe(command: &[String]) -> bool {
    let Some(first) = command.first().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return false;
    };
    let path = Path::new(first);
    path.is_absolute() && path.is_file()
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

pub(crate) fn resolve_chat_adapter_for_home(
    home: Option<&Path>,
    host_hint: &str,
) -> Option<ResolvedChatAdapter> {
    let normalized_hint = host_hint.trim().to_ascii_lowercase();

    if let Some(home_dir) = home {
        // Priority 1: Declarative chat-adapter.json (any future Skill-installed Agent).
        let adapter_path = home_dir.join("chat-adapter.json");
        if let Ok(bytes) = fs::read(adapter_path) {
            if let Ok(spec) = serde_json::from_slice::<ChatAdapterFile>(&bytes) {
                let protocol = spec.protocol.trim().to_ascii_lowercase();
                if matches!(protocol.as_str(), "acp" | "cli-turn")
                    && valid_absolute_exe(&spec.command)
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
                    return Some(ResolvedChatAdapter {
                        protocol,
                        host,
                        display_name,
                        command: spec.command,
                        workdir: valid_optional_workdir(spec.workdir.as_deref()),
                        source: "chat-adapter".into(),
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
                if binding.mode.trim().eq_ignore_ascii_case("acp")
                    && valid_absolute_exe(&binding.command)
                {
                    let mut command = binding.command;
                    command.extend(binding.args);
                    let host = non_empty(Some(&binding.host))
                        .unwrap_or_else(|| {
                            if normalized_hint.is_empty() {
                                infer_host_from_path(home_dir)
                            } else {
                                normalized_hint.clone()
                            }
                        })
                        .to_ascii_lowercase();
                    return Some(ResolvedChatAdapter {
                        protocol: "acp".into(),
                        host: host.clone(),
                        display_name: display_name_for_host(&host),
                        command,
                        workdir: valid_optional_workdir(binding.workdir.as_deref()),
                        source: "watch-binding".into(),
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
            Some(ResolvedChatAdapter {
                protocol: "acp".into(),
                host: "workbuddy".into(),
                display_name: "WorkBuddy".into(),
                command,
                workdir: user_home_dir().map(|p| p.to_string_lossy().to_string()),
                source: "builtin".into(),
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
    if text.contains(".openclaw") {
        "openclaw".into()
    } else if text.contains(".alicerealm-codex") {
        "codex".into()
    } else if text.contains(".alicerealm-workbuddy") {
        "workbuddy".into()
    } else if text.contains(".alicerealm-claude") {
        "claude-code".into()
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
}
