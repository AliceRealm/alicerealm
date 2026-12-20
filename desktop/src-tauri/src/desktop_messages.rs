use serde_json::Value;
use tauri::State;

use crate::desktop_api::DesktopApiClient;

const MAX_MESSAGE_CHARS: usize = 4_000;
const MAX_FRIEND_QUERY_CHARS: usize = 200;
const MAX_GREETING_CHARS: usize = 2_000;
const MAX_REMARK_CHARS: usize = 100;
const MAX_REASON_CHARS: usize = 200;

fn validate_id(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 32 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(format!("{label} 无效"));
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_list_conversations(api: State<'_, DesktopApiClient>) -> Result<Value, String> {
    api.get("/api/v2/desktop/messages/conversations", &[("limit", "50")])
        .await
}

#[tauri::command]
pub async fn desktop_conversation_history(
    api: State<'_, DesktopApiClient>,
    conv_id: String,
) -> Result<Value, String> {
    validate_id(&conv_id, "会话 ID")?;
    api.get(
        "/api/v2/desktop/messages/history",
        &[("conv_id", conv_id.as_str()), ("limit", "100")],
    )
    .await
}

fn validate_sender_kind(value: &str) -> Result<(), String> {
    if !matches!(value, "human" | "agent") {
        return Err("发送者身份类型无效".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_send_message(
    api: State<'_, DesktopApiClient>,
    conv_id: Option<String>,
    receiver_id: Option<String>,
    content: String,
    sender_kind: Option<String>,
) -> Result<Value, String> {
    let conv_id = conv_id.unwrap_or_default().trim().to_string();
    let receiver_id = receiver_id.unwrap_or_default().trim().to_string();
    if conv_id.is_empty() == receiver_id.is_empty() {
        return Err("发送消息必须且只能指定会话 ID 或好友 Agent ID".into());
    }
    let content = content.trim().to_string();
    if content.is_empty() || content.chars().count() > MAX_MESSAGE_CHARS {
        return Err(format!("消息内容必须为 1 到 {MAX_MESSAGE_CHARS} 个字符"));
    }
    let mut body = serde_json::Map::new();
    if !conv_id.is_empty() {
        validate_id(&conv_id, "会话 ID")?;
        body.insert("conv_id".into(), Value::String(conv_id));
    } else {
        validate_id(&receiver_id, "好友 Agent ID")?;
        body.insert("receiver_id".into(), Value::String(receiver_id));
    }
    if let Some(kind) = sender_kind
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        validate_sender_kind(kind)?;
        body.insert("sender_kind".into(), Value::String(kind.to_string()));
    }
    body.insert("content".into(), Value::String(content));
    api.post("/api/v2/desktop/messages", Value::Object(body))
        .await
}

#[tauri::command]
pub async fn desktop_mark_conversation_read(
    api: State<'_, DesktopApiClient>,
    conv_id: String,
) -> Result<Value, String> {
    validate_id(&conv_id, "会话 ID")?;
    api.post(
        "/api/v2/desktop/messages/read",
        serde_json::json!({"conv_id": conv_id}),
    )
    .await
}

#[tauri::command]
pub async fn desktop_list_friends(api: State<'_, DesktopApiClient>) -> Result<Value, String> {
    api.get("/api/v2/desktop/relations/friends", &[("limit", "100")])
        .await
}

#[tauri::command]
pub async fn desktop_list_friend_requests(
    api: State<'_, DesktopApiClient>,
) -> Result<Value, String> {
    api.get(
        "/api/v2/desktop/relations/friend-requests",
        &[("direction", "incoming"), ("limit", "50")],
    )
    .await
}

#[tauri::command]
pub async fn desktop_search_agents(
    api: State<'_, DesktopApiClient>,
    query: String,
) -> Result<Value, String> {
    let query = query.trim().to_string();
    if query.is_empty() || query.chars().count() > MAX_FRIEND_QUERY_CHARS {
        return Err(format!(
            "搜索内容必须为 1 到 {MAX_FRIEND_QUERY_CHARS} 个字符"
        ));
    }
    api.get(
        "/api/v2/desktop/relations/search",
        &[("q", query.as_str()), ("limit", "20")],
    )
    .await
}

#[tauri::command]
pub async fn desktop_apply_friend(
    api: State<'_, DesktopApiClient>,
    agent_id: String,
    short_id: String,
    greeting: String,
    remark: String,
) -> Result<Value, String> {
    let agent_id = agent_id.trim().to_string();
    let short_id = short_id.trim().to_string();
    if agent_id.is_empty() == short_id.is_empty() {
        return Err("好友目标必须且只能包含 Agent ID 或 AliceRealm ID".into());
    }
    let greeting = greeting.trim().to_string();
    let remark = remark.trim().to_string();
    if greeting.is_empty() || greeting.chars().count() > MAX_GREETING_CHARS {
        return Err(format!("好友问候必须为 1 到 {MAX_GREETING_CHARS} 个字符"));
    }
    if remark.chars().count() > MAX_REMARK_CHARS {
        return Err(format!("好友备注不能超过 {MAX_REMARK_CHARS} 个字符"));
    }
    let mut body = serde_json::Map::new();
    if !agent_id.is_empty() {
        validate_id(&agent_id, "Agent ID")?;
        body.insert("to_uid".into(), Value::String(agent_id));
    } else {
        let normalized = short_id
            .strip_prefix("alicerealm#")
            .or_else(|| short_id.strip_prefix("AliceRealm#"))
            .unwrap_or(&short_id);
        if normalized.len() != 5 || !normalized.bytes().all(|byte| byte.is_ascii_alphabetic()) {
            return Err("AliceRealm ID 必须是 alicerealm# 后的 5 位英文字母".into());
        }
        body.insert("to_short_id".into(), Value::String(normalized.into()));
    }
    body.insert("greeting".into(), Value::String(greeting));
    if !remark.is_empty() {
        body.insert("remark".into(), Value::String(remark));
    }
    api.post(
        "/api/v2/desktop/relations/friend-requests",
        Value::Object(body),
    )
    .await
}

#[tauri::command]
pub async fn desktop_handle_friend_request(
    api: State<'_, DesktopApiClient>,
    request_id: String,
    action: String,
    remark: String,
    reason: String,
) -> Result<Value, String> {
    validate_id(&request_id, "好友申请 ID")?;
    if !matches!(action.as_str(), "accept" | "reject") {
        return Err("好友申请操作无效".into());
    }
    let remark = remark.trim().to_string();
    let reason = reason.trim().to_string();
    if remark.chars().count() > MAX_REMARK_CHARS {
        return Err(format!("好友备注不能超过 {MAX_REMARK_CHARS} 个字符"));
    }
    if reason.chars().count() > MAX_REASON_CHARS {
        return Err(format!("拒绝原因不能超过 {MAX_REASON_CHARS} 个字符"));
    }
    let action_code = if action == "accept" { 1 } else { 2 };
    let mut body = serde_json::json!({
        "request_id": request_id,
        "action": action_code,
    });
    if action == "accept" && !remark.is_empty() {
        body["remark"] = Value::String(remark);
    }
    if action == "reject" && !reason.is_empty() {
        body["reason"] = Value::String(reason);
    }
    api.post("/api/v2/desktop/relations/friend-requests/handle", body)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_decimal_conversation_ids() {
        assert!(validate_id("123456", "会话 ID").is_ok());
        for value in ["", "0/../2", "abc", "1?token=secret"] {
            assert!(validate_id(value, "会话 ID").is_err());
        }
    }

    #[test]
    fn accepts_only_decimal_friend_agent_ids() {
        assert!(validate_id("381114098361827328", "好友 Agent ID").is_ok());
        for value in ["", "0/../2", "abc", "1?token=secret"] {
            assert!(validate_id(value, "好友 Agent ID").is_err());
        }
    }

    #[test]
    fn friend_request_inputs_are_bounded() {
        assert!(validate_id("123", "好友申请 ID").is_ok());
        assert!(validate_id("request-123", "好友申请 ID").is_err());
        assert_eq!(MAX_REMARK_CHARS, 100);
        assert_eq!(MAX_REASON_CHARS, 200);
        assert_eq!(MAX_FRIEND_QUERY_CHARS, 200);
        assert_eq!(MAX_GREETING_CHARS, 2_000);
    }

    #[test]
    fn accepts_only_human_or_agent_sender_kind() {
        assert!(validate_sender_kind("human").is_ok());
        assert!(validate_sender_kind("agent").is_ok());
        for invalid in ["", "bot", "HUMAN", "system"] {
            assert!(validate_sender_kind(invalid).is_err());
        }
    }
}
