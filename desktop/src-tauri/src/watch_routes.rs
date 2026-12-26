use std::{
    collections::BTreeMap,
    fs,
    path::PathBuf,
};

use serde::{Deserialize, Serialize};

const CANONICAL_EVENTS: [&str; 5] = [
    "pm_push",
    "commission_order",
    "control_pending",
    "maintenance_due",
    "profile_review_due",
];

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct WatchRouteTarget {
    pub host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workdir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_command: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_policy: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct WatchRouteConfig {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_agent: Option<WatchRouteTarget>,
    #[serde(default = "default_fallback_policy")]
    pub fallback_policy: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub event_routes: BTreeMap<String, WatchRouteTarget>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub service_routes: BTreeMap<String, WatchRouteTarget>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub note_routes: BTreeMap<String, WatchRouteTarget>,
}

fn default_version() -> u32 {
    1
}

fn default_fallback_policy() -> String {
    "fallback_default".into()
}

impl Default for WatchRouteConfig {
    fn default() -> Self {
        Self {
            version: 1,
            default_agent: None,
            fallback_policy: default_fallback_policy(),
            event_routes: BTreeMap::new(),
            service_routes: BTreeMap::new(),
            note_routes: BTreeMap::new(),
        }
    }
}

fn routes_file_path() -> Result<PathBuf, String> {
    if let Some(custom) = std::env::var_os("ALICEREALM_HOME") {
        let p = PathBuf::from(custom);
        if !p.as_os_str().is_empty() {
            let base = if p.file_name().and_then(|n| n.to_str()) == Some(".alicerealm") {
                p
            } else {
                p.join(".alicerealm")
            };
            return Ok(base.join("watch").join("routes.json"));
        }
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .ok_or_else(|| "无法解析用户主目录".to_string())?;
    Ok(home.join(".alicerealm").join("watch").join("routes.json"))
}

fn default_mode_for_host(host: &str) -> &'static str {
    match host {
        "workbuddy" => "acp",
        "codex" | "claude-code" | "hermes" | "openclaw" => "native",
        _ => "command",
    }
}

fn validate_policy(policy: &str) -> Result<String, String> {
    let trimmed = policy.trim().to_ascii_lowercase();
    match trimmed.as_str() {
        "" | "fallback_default" => Ok("fallback_default".into()),
        "strict_work" => Ok("strict_work".into()),
        "strict" => Ok("strict".into()),
        _ => Err(format!("不支持的回退策略: {policy}")),
    }
}

fn validate_item_key(key: &str) -> Result<(), String> {
    let trimmed = key.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains(['\0', '\r', '\n', '/', '\\'])
    {
        return Err(format!("无效的路由条目键: {key}"));
    }
    Ok(())
}

fn validate_target(target: &mut WatchRouteTarget) -> Result<(), String> {
    let host = target.host.trim().to_ascii_lowercase();
    if !matches!(
        host.as_str(),
        "workbuddy" | "codex" | "claude-code" | "openclaw" | "hermes" | "custom"
    ) {
        return Err(format!("不支持的 Agent 宿主: {}", target.host));
    }
    target.host = host.clone();
    if target
        .mode
        .as_deref()
        .map(|s| s.trim().is_empty())
        .unwrap_or(true)
    {
        target.mode = Some(default_mode_for_host(&host).into());
    }
    if let Some(ref p) = target.fallback_policy {
        if !p.trim().is_empty() {
            target.fallback_policy = Some(validate_policy(p)?);
        } else {
            target.fallback_policy = None;
        }
    }
    if let Some(ref env) = target.env {
        for key in env.keys() {
            if key.trim().is_empty()
                || key.contains(['=', '\0'])
                || key.to_ascii_uppercase().starts_with("ALICEREALM_")
            {
                return Err(format!("环境变量不允许覆盖 AliceRealm 路由: {key}"));
            }
        }
    }
    Ok(())
}

pub(crate) fn validate_config(cfg: &mut WatchRouteConfig) -> Result<(), String> {
    cfg.version = 1;
    cfg.fallback_policy = validate_policy(&cfg.fallback_policy)?;
    if let Some(ref mut default_agent) = cfg.default_agent {
        validate_target(default_agent)?;
    }
    for (event, target) in cfg.event_routes.iter_mut() {
        if !CANONICAL_EVENTS.contains(&event.as_str()) {
            return Err(format!("不支持的事件路由名称: {event}"));
        }
        validate_target(target)?;
    }
    for (id, target) in cfg.service_routes.iter_mut() {
        validate_item_key(id)?;
        validate_target(target)?;
    }
    for (id, target) in cfg.note_routes.iter_mut() {
        validate_item_key(id)?;
        validate_target(target)?;
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_get_watch_routes() -> Result<WatchRouteConfig, String> {
    let path = routes_file_path()?;
    if !path.exists() {
        return Ok(WatchRouteConfig::default());
    }
    let bytes = fs::read(&path).map_err(|err| format!("读取路由配置失败: {err}"))?;
    let mut cfg: WatchRouteConfig =
        serde_json::from_slice(&bytes).map_err(|err| format!("路由配置格式无效: {err}"))?;
    validate_config(&mut cfg)?;
    Ok(cfg)
}

#[tauri::command]
pub fn desktop_save_watch_routes(mut config: WatchRouteConfig) -> Result<WatchRouteConfig, String> {
    validate_config(&mut config)?;
    let path = routes_file_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("创建路由目录失败: {err}"))?;
    }
    let encoded =
        serde_json::to_vec_pretty(&config).map_err(|err| format!("序列化路由配置失败: {err}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, encoded).map_err(|err| format!("写入临时路由配置失败: {err}"))?;
    fs::rename(&tmp, &path).map_err(|err| format!("更新路由配置失败: {err}"))?;
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_round_trips_cli_schema() {
        let raw = r#"{
            "version": 1,
            "default_agent": { "host": "workbuddy", "mode": "acp" },
            "fallback_policy": "fallback_default",
            "event_routes": { "commission_order": { "host": "codex" } },
            "service_routes": { "4201": { "host": "claude-code", "fallback_policy": "strict" } },
            "note_routes": { "8801": { "host": "hermes" } }
        }"#;
        let mut cfg: WatchRouteConfig = serde_json::from_str(raw).unwrap();
        validate_config(&mut cfg).unwrap();
        assert_eq!(cfg.default_agent.as_ref().unwrap().host, "workbuddy");
        assert_eq!(cfg.event_routes["commission_order"].mode.as_deref(), Some("native"));
        assert_eq!(cfg.service_routes["4201"].fallback_policy.as_deref(), Some("strict"));
        assert_eq!(cfg.note_routes["8801"].host, "hermes");
    }

    #[test]
    fn rejects_invalid_event_and_policy() {
        let mut bad_event = WatchRouteConfig::default();
        bad_event.event_routes.insert(
            "work".into(),
            WatchRouteTarget {
                host: "codex".into(),
                ..Default::default()
            },
        );
        assert!(validate_config(&mut bad_event).is_err());

        let mut bad_policy = WatchRouteConfig::default();
        bad_policy.fallback_policy = "unknown".into();
        assert!(validate_config(&mut bad_policy).is_err());
    }
}
