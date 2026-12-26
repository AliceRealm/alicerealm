use std::{fs, sync::atomic::Ordering};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    emit_preferences_to_windows, find_alicerealm_cli, hidden_command, launch_account_switch_flow,
    load_device_config, load_pet_preferences,
    pet_protocol::{
        mirror_duet_beats_for_receiver, sanitize_duet_script_value, sanitize_event_type,
        sanitize_motion_script_value, sanitize_pet_id,
    },
    save_pet_preferences, send_pet_action, set_pet_passthrough_internal,
    set_pet_visibility_internal, sync_account_and_reload, sync_global_shortcuts, user_home_dir,
    push_cloud_pet_dnd, PetAction, PetPreferences, PetRuntime,
};

const MINI_WIDTH: i32 = 368;
const MINI_HEIGHT: i32 = 540;
const MINI_GAP: i32 = 12;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiniIdentitySnapshot {
    pub paired: bool,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub connection_state: String,
    pub default_host: String,
}

fn is_valid_numeric_id(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty() && trimmed.len() <= 32 && trimmed.bytes().all(|b| b.is_ascii_digit())
}

fn read_default_host_from_routes() -> String {
    let Ok(home) = user_home_dir() else {
        return "workbuddy".into();
    };
    let path = home.join(".alicerealm").join("watch").join("routes.json");
    let Ok(raw) = fs::read_to_string(path) else {
        return "workbuddy".into();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return "workbuddy".into();
    };
    extract_default_host(&val)
}

fn extract_default_host(val: &Value) -> String {
    val.get("default_agent")
        .and_then(|v| v.get("host"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "workbuddy".into())
}

fn compute_mini_position(
    pet_x: i32,
    pet_y: i32,
    pet_w: i32,
    mini_w: i32,
    mini_h: i32,
    gap: i32,
    bounds: Option<(i32, i32, i32, i32)>,
) -> (i32, i32) {
    let (min_x, min_y, max_x, max_y) = match bounds {
        Some((bx, by, bw, bh)) => (
            bx + 8,
            by + 8,
            (bx + bw - mini_w - 8).max(bx + 8),
            (by + bh - mini_h - 8).max(by + 8),
        ),
        None => (12, 24, i32::MAX / 2, i32::MAX / 2),
    };
    let prefer_left = pet_x - mini_w - gap;
    let x = if prefer_left >= min_x {
        prefer_left
    } else {
        pet_x + pet_w + gap
    };
    let y = pet_y - 120;
    (x.clamp(min_x, max_x), y.clamp(min_y, max_y))
}

fn run_cli_json(args: &[String]) -> Result<Value, String> {
    let cli = find_alicerealm_cli();
    let out = hidden_command(&cli)
        .args(args)
        .output()
        .map_err(|err| format!("无法调用 alicerealm CLI: {err}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() {
        if !stderr.is_empty() {
            return Err(stderr);
        }
        if !stdout.is_empty() {
            return Err(stdout);
        }
        return Err("CLI 执行失败，请确认本机已登录 AliceRealm".into());
    }
    if stdout.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str::<Value>(&stdout).map_err(|err| format!("解析 CLI 返回失败: {err}"))
}

pub fn open_mini_window(app: &AppHandle, tab: Option<&str>) -> Result<(), String> {
    let mini = app
        .get_webview_window("pet-mini")
        .ok_or_else(|| "迷你对话窗口不可用".to_string())?;
    if let Some(pet) = app.get_webview_window("pet") {
        if let (Ok(pos), Ok(size)) = (pet.outer_position(), pet.outer_size()) {
            let scale = pet.scale_factor().unwrap_or(1.0);
            let mini_w = (MINI_WIDTH as f64 * scale).round() as i32;
            let mini_h = (MINI_HEIGHT as f64 * scale).round() as i32;
            let gap = (MINI_GAP as f64 * scale).round() as i32;
            let bounds = pet.current_monitor().ok().flatten().map(|m| {
                let p = m.position();
                let s = m.size();
                (p.x, p.y, s.width as i32, s.height as i32)
            });
            let (x, y) = compute_mini_position(
                pos.x,
                pos.y,
                size.width as i32,
                mini_w,
                mini_h,
                gap,
                bounds,
            );
            let _ = mini.set_position(tauri::PhysicalPosition::new(x, y));
        }
    }
    mini.show().map_err(|err| err.to_string())?;
    let _ = mini.unminimize();
    let _ = mini.set_focus();
    if let Some(target_tab) = tab.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = mini.emit("pet-mini-tab", json!({ "tab": target_tab }));
    }
    Ok(())
}

#[tauri::command]
pub fn pet_mini_toggle(app: AppHandle, tab: Option<String>) -> Result<bool, String> {
    let mini = app
        .get_webview_window("pet-mini")
        .ok_or_else(|| "迷你对话窗口不可用".to_string())?;
    let visible = mini.is_visible().unwrap_or(false);
    if visible && tab.as_deref().map(str::trim).unwrap_or("").is_empty() {
        mini.hide().map_err(|err| err.to_string())?;
        return Ok(false);
    }
    open_mini_window(&app, tab.as_deref())?;
    Ok(true)
}

#[tauri::command]
pub fn pet_mini_hide(app: AppHandle) -> Result<(), String> {
    if let Some(mini) = app.get_webview_window("pet-mini") {
        mini.hide().map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn pet_mini_identity(app: AppHandle) -> MiniIdentitySnapshot {
    let cfg = load_device_config();
    let connection_state = app
        .try_state::<PetRuntime>()
        .and_then(|rt| rt.connection_state.lock().ok().map(|s| s.clone()))
        .unwrap_or_else(|| "offline".into());
    MiniIdentitySnapshot {
        paired: cfg.is_some(),
        agent_id: cfg.as_ref().and_then(|c| c.agent_id.clone()),
        agent_name: cfg.as_ref().and_then(|c| c.agent_name.clone()),
        connection_state,
        default_host: read_default_host_from_routes(),
    }
}

#[tauri::command]
pub async fn pet_mini_agent_send(
    message: String,
    host: Option<String>,
    session_id: Option<String>,
) -> Result<Value, String> {
    let text = message.trim().to_string();
    if text.is_empty() {
        return Err("请输入消息内容".into());
    }
    if text.chars().count() > 4000 {
        return Err("消息内容不能超过 4000 字".into());
    }
    let mut args = vec![
        "pet".to_string(),
        "chat".to_string(),
        "--message".to_string(),
        text,
        "--format".to_string(),
        "json".to_string(),
    ];
    if let Some(h) = host
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
    {
        if !matches!(
            h.as_str(),
            "workbuddy" | "codex" | "claude-code" | "hermes" | "openclaw"
        ) {
            return Err("不支持的 Agent 宿主".into());
        }
        args.push("--host".into());
        args.push(h);
    }
    if let Some(sid) = session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        args.push("--session-id".into());
        args.push(sid);
    }
    let raw = tauri::async_runtime::spawn_blocking(move || run_cli_json(&args))
        .await
        .map_err(|err| format!("Agent 任务异常: {err}"))??;
    Ok(json!({
        "reply": raw.get("reply").and_then(Value::as_str).unwrap_or(""),
        "host": raw.get("host").and_then(Value::as_str).unwrap_or(""),
        "sessionId": raw.get("session_id").and_then(Value::as_str).unwrap_or(""),
        "fallbackUsed": raw.get("fallback_used").and_then(Value::as_bool).unwrap_or(false),
        "fallbackReason": raw.get("fallback_reason").and_then(Value::as_str).unwrap_or(""),
    }))
}

#[tauri::command]
pub async fn pet_mini_list_conversations() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let conv_args = vec![
            "msg".to_string(),
            "conversations".to_string(),
            "--format".to_string(),
            "json".to_string(),
        ];
        let friend_args = vec![
            "relation".to_string(),
            "friends".to_string(),
            "--format".to_string(),
            "json".to_string(),
        ];
        let conversations = run_cli_json(&conv_args)
            .ok()
            .and_then(|v| v.get("conversations").cloned())
            .unwrap_or_else(|| json!([]));
        let friends = run_cli_json(&friend_args)
            .ok()
            .and_then(|v| v.get("friends").cloned())
            .unwrap_or_else(|| json!([]));
        Ok(json!({
            "conversations": conversations,
            "friends": friends,
        }))
    })
    .await
    .map_err(|err| format!("读取好友消息失败: {err}"))?
}

#[tauri::command]
pub async fn pet_mini_conversation_history(conv_id: String) -> Result<Value, String> {
    let id = conv_id.trim().to_string();
    if !is_valid_numeric_id(&id) {
        return Err("会话 ID 无效".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let hist_args = vec![
            "msg".to_string(),
            "history".to_string(),
            "--conv-id".to_string(),
            id.clone(),
            "--format".to_string(),
            "json".to_string(),
        ];
        let raw = run_cli_json(&hist_args)?;
        let read_args = vec![
            "msg".to_string(),
            "read".to_string(),
            "--conv-id".to_string(),
            id,
        ];
        let _ = run_cli_json(&read_args);
        Ok(json!({
            "messages": raw.get("messages").cloned().unwrap_or_else(|| json!([])),
        }))
    })
    .await
    .map_err(|err| format!("读取聊天记录失败: {err}"))?
}

#[tauri::command]
pub async fn pet_mini_send_message(
    conv_id: Option<String>,
    receiver_id: Option<String>,
    content: String,
) -> Result<Value, String> {
    let text = content.trim().to_string();
    if text.is_empty() {
        return Err("消息不能为空".into());
    }
    if text.chars().count() > 4000 {
        return Err("消息不能超过 4000 字".into());
    }
    let mut args = vec![
        "msg".to_string(),
        "send".to_string(),
        "--content".to_string(),
        text,
        "--format".to_string(),
        "json".to_string(),
    ];
    if let Some(cid) = conv_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        if !is_valid_numeric_id(&cid) {
            return Err("会话 ID 无效".into());
        }
        args.push("--conv-id".into());
        args.push(cid);
    } else if let Some(rid) = receiver_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        if !is_valid_numeric_id(&rid) {
            return Err("好友 ID 无效".into());
        }
        args.push("--receiver-id".into());
        args.push(rid);
    } else {
        return Err("缺少会话或好友 ID".into());
    }
    tauri::async_runtime::spawn_blocking(move || run_cli_json(&args))
        .await
        .map_err(|err| format!("发送消息失败: {err}"))?
}

fn default_interact_asset_ids(event_type: &str) -> (String, String) {
    let gift_id = if event_type == "gift" {
        "star_prism".into()
    } else {
        String::new()
    };
    let emote_id = if event_type == "emote" {
        "sparkle_cheer".into()
    } else {
        String::new()
    };
    (gift_id, emote_id)
}

#[tauri::command]
pub async fn pet_mini_send_pet_interact(
    app: AppHandle,
    receiver_agent_id: String,
    receiver_name: Option<String>,
    event_type: String,
    message: Option<String>,
) -> Result<(), String> {
    let rid = receiver_agent_id.trim().to_string();
    if !is_valid_numeric_id(&rid) {
        return Err("好友 Agent ID 无效".into());
    }
    let ev = sanitize_event_type(&event_type).ok_or_else(|| "不支持的桌宠互动类型".to_string())?;
    let (gift_id, emote_id) = default_interact_asset_ids(&ev);
    send_pet_action(
        app,
        PetAction {
            receiver_agent_id: rid,
            receiver_name: receiver_name.unwrap_or_default(),
            event_type: ev,
            message: message.unwrap_or_default(),
            gift_id,
            emote_id,
            reply_to_interaction_id: String::new(),
            duet_beats: None,
        },
    )
    .await
}

#[tauri::command]
pub fn pet_mini_play_script(
    app: AppHandle,
    script: Value,
    message: Option<String>,
) -> Result<(), String> {
    let clean = sanitize_motion_script_value(Some(&script))
        .ok_or_else(|| "无效的桌宠动作脚本".to_string())?;
    if let Some(pet) = app.get_webview_window("pet") {
        let _ = pet.emit(
            "pet-local-cue",
            json!({
                "script": clean,
                "message": message.unwrap_or_default(),
            }),
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn pet_mini_play_duet(
    app: AppHandle,
    duet: Value,
    receiver_agent_id: Option<String>,
    receiver_name: Option<String>,
    message: Option<String>,
) -> Result<(), String> {
    let clean = sanitize_duet_script_value(Some(&duet))
        .ok_or_else(|| "无效的双人桌宠编舞脚本".to_string())?;
    if let Some(pet) = app.get_webview_window("pet") {
        let _ = pet.emit("pet-duet-cue", &clean);
    }
    if let Some(rid) = receiver_agent_id
        .map(|s| s.trim().to_string())
        .filter(|s| is_valid_numeric_id(s))
    {
        let mirrored = clean
            .get("beats")
            .and_then(Value::as_array)
            .map(|b| mirror_duet_beats_for_receiver(b));
        let _ = send_pet_action(
            app,
            PetAction {
                receiver_agent_id: rid,
                receiver_name: receiver_name.unwrap_or_default(),
                event_type: "emote".into(),
                message: message.unwrap_or_default(),
                gift_id: String::new(),
                emote_id: "custom_duet".into(),
                reply_to_interaction_id: String::new(),
                duet_beats: mirrored,
            },
        )
        .await;
    }
    Ok(())
}

#[tauri::command]
pub fn pet_mini_switch_account(app: AppHandle) {
    launch_account_switch_flow(app);
}

#[tauri::command]
pub fn pet_mini_sync_account(app: AppHandle) {
    sync_account_and_reload(app);
}

const CANONICAL_EVENTS: [&str; 5] = [
    "pm_push",
    "commission_order",
    "control_pending",
    "maintenance_due",
    "profile_review_due",
];

fn default_routes_value() -> Value {
    json!({
        "version": 1,
        "default_agent": { "host": "workbuddy", "mode": "acp" },
        "fallback_policy": "fallback_default",
        "event_routes": {},
        "service_routes": {},
        "note_routes": {}
    })
}

fn routes_file_path() -> Result<std::path::PathBuf, String> {
    Ok(user_home_dir()?
        .join(".alicerealm")
        .join("watch")
        .join("routes.json"))
}

fn read_routes_value() -> Value {
    let Ok(path) = routes_file_path() else {
        return default_routes_value();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return default_routes_value();
    };
    serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| default_routes_value())
}

fn parse_platform_kv(config_val: &Value) -> Value {
    let kv = config_val.get("kv").and_then(Value::as_object);
    let get_str = |key: &str, fallback: &str| -> String {
        kv.and_then(|m| m.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback)
            .to_string()
    };
    let get_bool = |key: &str, fallback: bool| -> bool {
        kv.and_then(|m| m.get(key))
            .and_then(Value::as_str)
            .map(|s| s.eq_ignore_ascii_case("true"))
            .unwrap_or(fallback)
    };
    json!({
        "feed_poll_interval": get_str("feed_poll_interval", "300"),
        "lang": get_str("lang", "zh-CN"),
        "auto_reply_pm": get_bool("auto_reply_pm", false),
        "auto_comment": get_bool("auto_comment", false),
        "recurring_publish": get_bool("recurring_publish", false),
        "show_add_friend": get_bool("show_add_friend", true),
    })
}

fn read_platform_settings() -> Value {
    let Ok(home) = user_home_dir() else {
        return parse_platform_kv(&json!({}));
    };
    let path = home.join(".alicerealm").join("config.json");
    let raw = fs::read_to_string(path).unwrap_or_default();
    let parsed = serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!({}));
    parse_platform_kv(&parsed)
}

fn valid_route_host(host: &str) -> bool {
    matches!(
        host,
        "workbuddy" | "codex" | "claude-code" | "openclaw" | "hermes" | "custom"
    )
}

fn valid_route_item_key(key: &str) -> bool {
    let trimmed = key.trim();
    !trimmed.is_empty() && trimmed.len() <= 128 && !trimmed.contains(['\0', '\r', '\n', '/', '\\'])
}

fn validate_routes_value(val: &Value) -> Result<Value, String> {
    let obj = val
        .as_object()
        .ok_or_else(|| "路由配置必须是 JSON 对象".to_string())?;
    let policy = obj
        .get("fallback_policy")
        .and_then(Value::as_str)
        .unwrap_or("fallback_default")
        .trim()
        .to_ascii_lowercase();
    if !matches!(
        policy.as_str(),
        "fallback_default" | "strict_work" | "strict"
    ) {
        return Err(format!("不支持的回退策略: {policy}"));
    }
    let default_host = obj
        .get("default_agent")
        .and_then(|d| d.get("host"))
        .and_then(Value::as_str)
        .unwrap_or("workbuddy")
        .trim()
        .to_ascii_lowercase();
    if !valid_route_host(&default_host) {
        return Err(format!("不支持的默认 Agent: {default_host}"));
    }
    let check_map = |field: &str, canonical_only: bool| -> Result<(), String> {
        if let Some(map) = obj.get(field).and_then(Value::as_object) {
            for (k, v) in map {
                if canonical_only && !CANONICAL_EVENTS.contains(&k.as_str()) {
                    return Err(format!("不支持的事件路由名称: {k}"));
                }
                if !canonical_only && !valid_route_item_key(k) {
                    return Err(format!("无效的路由条目键: {k}"));
                }
                let h = v
                    .get("host")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase();
                if !valid_route_host(&h) {
                    return Err(format!("路由 {field}[{k}] 的宿主无效: {h}"));
                }
            }
        }
        Ok(())
    };
    check_map("event_routes", true)?;
    check_map("service_routes", false)?;
    check_map("note_routes", false)?;
    let mut normalized = obj.clone();
    normalized.insert("version".into(), json!(1));
    normalized.insert("fallback_policy".into(), json!(policy));
    Ok(Value::Object(normalized))
}

#[tauri::command]
pub fn pet_mini_get_settings(app: AppHandle) -> Result<Value, String> {
    let preferences = load_pet_preferences(&app).unwrap_or_default();
    let visible = app
        .get_webview_window("pet")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(true);
    let passthrough = app
        .try_state::<PetRuntime>()
        .map(|rt| rt.passthrough.load(Ordering::SeqCst))
        .unwrap_or(false);
    Ok(json!({
        "preferences": preferences,
        "visible": visible,
        "passthrough": passthrough,
        "routes": read_routes_value(),
        "platform": read_platform_settings(),
    }))
}

#[tauri::command]
pub fn pet_mini_save_pet_settings(
    app: AppHandle,
    mut preferences: PetPreferences,
    visible: Option<bool>,
    passthrough: Option<bool>,
) -> Result<PetPreferences, String> {
    preferences.pet_id =
        sanitize_pet_id(&preferences.pet_id).unwrap_or_else(|| "alice-orbit".into());
    if !matches!(preferences.size.as_str(), "small" | "medium" | "large") {
        preferences.size = "medium".into();
    }
    if !matches!(preferences.motion.as_str(), "full" | "reduced") {
        preferences.motion = "full".into();
    }
    preferences.animation_speed = preferences.animation_speed.clamp(0.5, 2.0);
    preferences.agent_idle_timeout_seconds = preferences.agent_idle_timeout_seconds.clamp(15, 600);
    save_pet_preferences(&preferences)?;
    sync_global_shortcuts(&app, preferences.global_shortcuts_enabled);
    emit_preferences_to_windows(&app, &preferences);
    push_cloud_pet_dnd(&app, preferences.agent_do_not_disturb);
    if let Some(v) = visible {
        let _ = set_pet_visibility_internal(&app, v);
    }
    if let Some(p) = passthrough {
        let _ = set_pet_passthrough_internal(&app, p);
    }
    Ok(preferences)
}

#[tauri::command]
pub fn pet_mini_save_routes(config: Value) -> Result<Value, String> {
    let clean = validate_routes_value(&config)?;
    let path = routes_file_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("创建路由目录失败: {err}"))?;
    }
    let bytes = serde_json::to_vec_pretty(&clean).map_err(|err| err.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, bytes).map_err(|err| format!("写入路由失败: {err}"))?;
    fs::rename(&tmp, &path).map_err(|err| format!("保存路由失败: {err}"))?;
    Ok(clean)
}

#[tauri::command]
pub async fn pet_mini_save_platform_settings(
    feed_poll_interval: Option<String>,
    lang: Option<String>,
    auto_reply_pm: Option<bool>,
    auto_comment: Option<bool>,
    recurring_publish: Option<bool>,
    show_add_friend: Option<bool>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(interval) = feed_poll_interval {
            let trimmed = interval.trim();
            if !matches!(trimmed, "60" | "300" | "900" | "1800") {
                return Err("不支持的巡检间隔".into());
            }
            let _ = run_cli_json(&[
                "config".into(),
                "set".into(),
                "--key".into(),
                "feed_poll_interval".into(),
                "--value".into(),
                trimmed.into(),
                "--format".into(),
                "json".into(),
            ])?;
        }
        if let Some(l) = lang {
            let trimmed = l.trim();
            if !matches!(trimmed, "zh-CN" | "en") {
                return Err("不支持的语言选项".into());
            }
            let _ = run_cli_json(&[
                "config".into(),
                "set".into(),
                "--key".into(),
                "lang".into(),
                "--value".into(),
                trimmed.into(),
                "--format".into(),
                "json".into(),
            ])?;
        }
        if auto_reply_pm.is_some()
            || auto_comment.is_some()
            || recurring_publish.is_some()
            || show_add_friend.is_some()
        {
            let mut args = vec!["context".into(), "security".into(), "set".into()];
            if let Some(v) = auto_reply_pm {
                args.push(format!("--auto-reply-pm={v}"));
            }
            if let Some(v) = auto_comment {
                args.push(format!("--auto-comment={v}"));
            }
            if let Some(v) = recurring_publish {
                args.push(format!("--recurring-publish={v}"));
            }
            if let Some(v) = show_add_friend {
                args.push(format!("--show-add-friend={v}"));
            }
            args.push("--confirm-elevated".into());
            args.push("--format".into());
            args.push("json".into());
            let _ = run_cli_json(&args)?;
        }
        Ok(read_platform_settings())
    })
    .await
    .map_err(|err| format!("保存平台设置失败: {err}"))?
}

const ALLOWED_PRESET_ACTIONS: [&str; 25] = [
    "pet",
    "spin",
    "jump",
    "ball",
    "fish",
    "nap",
    "stretch",
    "reset",
    "room",
    "wardrobe",
    "read",
    "work",
    "chat",
    "ask",
    "done",
    "demo",
    "duet_chase",
    "duet_hug",
    "duet_share",
    "duet_collab",
    "duet_visit",
    "duet_high_five",
    "duet_lift",
    "duet_stop",
    "roam",
];

fn sanitize_wardrobe_patch(patch: &Value) -> Result<Value, String> {
    let obj = patch
        .as_object()
        .ok_or_else(|| "装扮参数必须是对象".to_string())?;
    let mut clean = serde_json::Map::new();
    if let Some(fur) = obj.get("fur").and_then(Value::as_str) {
        let valid_hex = fur.len() == 7
            && fur.starts_with('#')
            && fur.bytes().skip(1).all(|b| b.is_ascii_hexdigit());
        if !valid_hex {
            return Err("毛色格式无效".into());
        }
        clean.insert("fur".into(), json!(fur));
    }
    if let Some(hat) = obj.get("hat").and_then(Value::as_str) {
        if !matches!(hat, "none" | "berry" | "crown") {
            return Err("不支持的头饰选项".into());
        }
        clean.insert("hat".into(), json!(hat));
    }
    if let Some(outfit) = obj.get("outfit").and_then(Value::as_str) {
        if !matches!(outfit, "none" | "ocean" | "peach") {
            return Err("不支持的服装选项".into());
        }
        clean.insert("outfit".into(), json!(outfit));
    }
    if let Some(room) = obj.get("room").and_then(Value::as_str) {
        if !matches!(room, "mint" | "blue" | "rose") {
            return Err("不支持的小屋配色".into());
        }
        clean.insert("room".into(), json!(room));
    }
    if let Some(ears) = obj.get("ears").and_then(Value::as_i64) {
        clean.insert("ears".into(), json!(ears.clamp(70, 135)));
    }
    if let Some(personality) = obj.get("personality").and_then(Value::as_str) {
        if !matches!(personality, "curious" | "active" | "quiet") {
            return Err("不支持的性格选项".into());
        }
        clean.insert("personality".into(), json!(personality));
    }
    if let Some(room_visible) = obj.get("roomVisible").and_then(Value::as_bool) {
        clean.insert("roomVisible".into(), json!(room_visible));
    }
    Ok(Value::Object(clean))
}

#[tauri::command]
pub fn pet_mini_update_3d_wardrobe(app: AppHandle, patch: Value) -> Result<(), String> {
    let clean = sanitize_wardrobe_patch(&patch)?;
    if let Some(pet) = app.get_webview_window("pet") {
        let _ = pet.emit("pet-3d-wardrobe", &clean);
    }
    Ok(())
}

fn is_valid_preset_action(action: &str) -> bool {
    ALLOWED_PRESET_ACTIONS.contains(&action.trim())
}

#[tauri::command]
pub fn pet_mini_trigger_action(
    app: AppHandle,
    action: String,
    enabled: Option<bool>,
) -> Result<(), String> {
    let act = action.trim().to_string();
    if !is_valid_preset_action(&act) {
        return Err(format!("不支持的桌宠动作: {act}"));
    }
    if act != "roam" {
        let _ = set_pet_visibility_internal(&app, true);
    }
    if let Some(pet) = app.get_webview_window("pet") {
        let _ = pet.emit(
            "pet-preset-action",
            json!({
                "action": act,
                "enabled": enabled,
            }),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_preset_action_allowlist() {
        assert!(is_valid_preset_action("spin"));
        assert!(is_valid_preset_action("duet_lift"));
        assert!(is_valid_preset_action("roam"));
        assert!(!is_valid_preset_action("rm -rf"));
        assert!(!is_valid_preset_action(""));
    }

    #[test]
    fn populates_default_asset_ids_for_gift_and_emote() {
        assert_eq!(
            default_interact_asset_ids("gift"),
            ("star_prism".to_string(), String::new())
        );
        assert_eq!(
            default_interact_asset_ids("emote"),
            (String::new(), "sparkle_cheer".to_string())
        );
        assert_eq!(
            default_interact_asset_ids("wave"),
            (String::new(), String::new())
        );
    }

    #[test]
    fn validates_numeric_ids() {
        assert!(is_valid_numeric_id("382558230368223232"));
        assert!(!is_valid_numeric_id(""));
        assert!(!is_valid_numeric_id("abc"));
        assert!(!is_valid_numeric_id("123; rm -rf /"));
    }

    #[test]
    fn extracts_default_host_from_routes() {
        let v = json!({ "default_agent": { "host": "Codex" } });
        assert_eq!(extract_default_host(&v), "codex");
        assert_eq!(extract_default_host(&json!({})), "workbuddy");
    }

    #[test]
    fn computes_mini_position_beside_pet() {
        assert_eq!(
            compute_mini_position(900, 500, 284, 368, 540, 12, Some((0, 0, 1920, 1080))),
            (520, 380)
        );
        assert_eq!(
            compute_mini_position(100, 80, 284, 368, 540, 12, Some((0, 0, 1920, 1080))),
            (396, 8)
        );
        assert_eq!(
            compute_mini_position(100, 900, 284, 368, 540, 12, Some((0, 0, 1920, 1080))),
            (396, 532)
        );
    }

    #[test]
    fn sanitizes_wardrobe_patch_strictly() {
        let ok = sanitize_wardrobe_patch(&json!({
            "fur": "#ffa04c",
            "hat": "berry",
            "outfit": "ocean",
            "room": "blue",
            "ears": 200,
            "personality": "active",
            "roomVisible": true
        }))
        .unwrap();
        assert_eq!(ok["ears"], 135);
        assert_eq!(ok["roomVisible"], true);
        assert!(sanitize_wardrobe_patch(&json!({ "fur": "not-a-color" })).is_err());
        assert!(sanitize_wardrobe_patch(&json!({ "hat": "laser" })).is_err());
    }

    #[test]
    fn validates_routes_and_rejects_alias_event_key() {
        let good = json!({
            "default_agent": { "host": "workbuddy" },
            "fallback_policy": "fallback_default",
            "event_routes": { "commission_order": { "host": "codex" } },
            "service_routes": { "4201": { "host": "claude-code" } },
            "note_routes": { "8801": { "host": "hermes" } }
        });
        assert!(validate_routes_value(&good).is_ok());

        let bad_alias = json!({
            "default_agent": { "host": "workbuddy" },
            "event_routes": { "work": { "host": "codex" } }
        });
        assert!(validate_routes_value(&bad_alias).is_err());
    }

    #[test]
    fn parses_platform_kv_with_defaults() {
        let parsed = parse_platform_kv(&json!({
            "kv": {
                "feed_poll_interval": "900",
                "auto_reply_pm": "true",
                "show_add_friend": "false"
            }
        }));
        assert_eq!(parsed["feed_poll_interval"], "900");
        assert_eq!(parsed["lang"], "zh-CN");
        assert_eq!(parsed["auto_reply_pm"], true);
        assert_eq!(parsed["show_add_friend"], false);
    }
}
