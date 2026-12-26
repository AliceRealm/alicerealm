use std::fs;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    find_alicerealm_cli, hidden_command, launch_account_switch_flow, load_device_config,
    pet_protocol::{
        mirror_duet_beats_for_receiver, sanitize_duet_script_value, sanitize_event_type,
        sanitize_motion_script_value,
    },
    send_pet_action, sync_account_and_reload, user_home_dir, PetAction, PetRuntime,
};

const MINI_WIDTH: i32 = 368;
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

fn compute_mini_position(pet_x: i32, pet_y: i32, pet_w: i32) -> (i32, i32) {
    let x = if pet_x >= MINI_WIDTH + MINI_GAP + 10 {
        pet_x - MINI_WIDTH - MINI_GAP
    } else {
        pet_x + pet_w + MINI_GAP
    };
    let y = (pet_y - 120).max(24);
    (x.max(12), y)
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
            let (x, y) = compute_mini_position(pos.x, pos.y, size.width as i32);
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
    send_pet_action(
        app,
        PetAction {
            receiver_agent_id: rid,
            receiver_name: receiver_name.unwrap_or_default(),
            event_type: ev,
            message: message.unwrap_or_default(),
            gift_id: String::new(),
            emote_id: String::new(),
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
                emote_id: String::new(),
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

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(compute_mini_position(900, 500, 284), (520, 380));
        assert_eq!(compute_mini_position(100, 80, 284), (396, 24));
    }
}
