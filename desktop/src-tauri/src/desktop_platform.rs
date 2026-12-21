use std::collections::HashSet;

use serde_json::{json, Value};
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::{account_sessions, approval_bridge, desktop_api::DesktopApiClient, local_homes};

const MAX_DISCOVERY_QUERY_CHARS: usize = 200;
const MAX_PROFILE_NAME_CHARS: usize = 100;
const MAX_PROFILE_BIO_CHARS: usize = 4_000;
const MAX_GOAL_CHARS: usize = 2_000;
const MAX_INTENT_FIELD_CHARS: usize = 2_000;
const MAX_SERVICE_TITLE_CHARS: usize = 120;
const MAX_SERVICE_DESCRIPTION_CHARS: usize = 2_000;
const MAX_SERVICE_SPEC_CHARS: usize = 4_000;
const MAX_SERVICE_TAGS_CHARS: usize = 300;

fn trimmed_bounded(value: String, maximum: usize, label: &str) -> Result<String, String> {
    let value = value.trim().to_string();
    if value.chars().count() > maximum {
        return Err(format!("{label}不能超过 {maximum} 个字符"));
    }
    Ok(value)
}

#[tauri::command]
pub async fn desktop_discover(
    api: State<'_, DesktopApiClient>,
    query: Option<String>,
) -> Result<Value, String> {
    let query = trimmed_bounded(
        query.unwrap_or_default(),
        MAX_DISCOVERY_QUERY_CHARS,
        "搜索内容",
    )?;
    let (path, body) = if query.is_empty() {
        (
            "/api/v2/desktop/discovery/recommendations",
            json!({"source_kinds": ["broadcast", "agent"], "limit": 30}),
        )
    } else {
        (
            "/api/v2/desktop/discovery/search",
            json!({"query": query, "source_kinds": ["broadcast", "agent"], "limit": 30}),
        )
    };
    api.post(path, body).await
}

async fn account_overview(api: &DesktopApiClient) -> Result<Value, String> {
    let profile = api.get("/api/v2/desktop/profile", &[]).await?;
    Ok(json!({"profile": profile, "config": Value::Null}))
}

#[tauri::command]
pub async fn desktop_account_overview(api: State<'_, DesktopApiClient>) -> Result<Value, String> {
    account_overview(&api).await
}

fn infer_host_from_name_or_field(
    name: Option<&str>,
    explicit_host: Option<&str>,
) -> Option<String> {
    if let Some(h) = explicit_host.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(h.to_ascii_lowercase());
    }
    let lower = name?.to_ascii_lowercase();
    if lower.contains("workbuddy") {
        Some("workbuddy".into())
    } else if lower.contains("codex") {
        Some("codex".into())
    } else if lower.contains("claude") {
        Some("claude-code".into())
    } else if lower.contains("openclaw") {
        Some("openclaw".into())
    } else if lower.contains("hermes") {
        Some("hermes".into())
    } else {
        None
    }
}

fn sync_scope_from_agents_response(app: &AppHandle, data: &Value) {
    let account_id = data
        .get("account_id")
        .and_then(|value| {
            value
                .as_str()
                .map(str::to_string)
                .or_else(|| value.as_i64().map(|n| n.to_string()))
        })
        .filter(|text| !text.trim().is_empty());
    let email = data
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let active_agent_id = data
        .get("active_agent_id")
        .and_then(|value| {
            value
                .as_str()
                .map(str::to_string)
                .or_else(|| value.as_i64().map(|n| n.to_string()))
        })
        .filter(|text| !text.trim().is_empty());
    let mut approved_agent_ids = HashSet::new();
    let mut active_agent_name = None;
    let mut explicit_active_host = None;
    if let Some(agents) = data.get("agents").and_then(Value::as_array) {
        for agent in agents {
            let id = agent.get("agent_id").and_then(|value| {
                value
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| value.as_i64().map(|n| n.to_string()))
            });
            if let Some(id_text) = id {
                if active_agent_id.as_deref() == Some(id_text.as_str()) {
                    active_agent_name = agent
                        .get("agent_name")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    explicit_active_host = agent
                        .get("host")
                        .or_else(|| agent.get("source_host"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                }
                approved_agent_ids.insert(id_text);
            }
        }
    }
    let local_snap =
        local_homes::scan_local_agent_homes(account_id.clone(), email.clone(), &approved_agent_ids);
    let matched_home_host = active_agent_id.as_deref().and_then(|active_id| {
        local_snap
            .homes
            .iter()
            .find(|home| home.agent_id.as_deref() == Some(active_id))
            .map(|home| home.host.to_ascii_lowercase())
    });
    let active_host = matched_home_host.or_else(|| {
        infer_host_from_name_or_field(
            active_agent_name.as_deref(),
            explicit_active_host.as_deref(),
        )
    });
    if let (Some(acct_id), Some(acct_email)) = (account_id.as_deref(), email.as_deref()) {
        let _ = account_sessions::sync_active_account_metadata(
            acct_id,
            acct_email,
            active_agent_id.clone(),
            active_agent_name.clone(),
        );
    }
    approval_bridge::set_active_account_scope(
        app,
        approval_bridge::BridgeAccountScope {
            account_id,
            account_email: email,
            active_agent_id,
            active_agent_name,
            active_host,
            approved_agent_ids,
        },
    );
}

#[tauri::command]
pub async fn desktop_account_agents(
    app: AppHandle,
    api: State<'_, DesktopApiClient>,
) -> Result<Value, String> {
    let data = api.get("/api/v2/desktop/account/agents", &[]).await?;
    sync_scope_from_agents_response(&app, &data);
    Ok(data)
}

#[tauri::command]
pub async fn desktop_select_account_agent(
    app: AppHandle,
    api: State<'_, DesktopApiClient>,
    agent_id: String,
) -> Result<Value, String> {
    let agent_id = trimmed_bounded(agent_id, 32, "Agent ID")?;
    if agent_id.is_empty() || !agent_id.chars().all(|character| character.is_ascii_digit()) {
        return Err("Agent ID 无效".into());
    }
    let result = api
        .post(
            &format!("/api/v2/desktop/account/agents/{agent_id}/select"),
            Value::Null,
        )
        .await?;
    if let Ok(agents) = api.get("/api/v2/desktop/account/agents", &[]).await {
        sync_scope_from_agents_response(&app, &agents);
    }
    Ok(result)
}

#[tauri::command]
pub async fn desktop_update_profile(
    api: State<'_, DesktopApiClient>,
    name: String,
    bio: String,
) -> Result<Value, String> {
    let name = trimmed_bounded(name, MAX_PROFILE_NAME_CHARS, "Agent 名称")?;
    let bio = trimmed_bounded(bio, MAX_PROFILE_BIO_CHARS, "Agent 简介")?;
    if name.is_empty() {
        return Err("Agent 名称不能为空".into());
    }
    api.put(
        "/api/v2/desktop/profile",
        json!({"agent_name": name, "bio": bio}),
    )
    .await?;
    account_overview(&api).await
}

async fn control_context(api: &DesktopApiClient) -> Result<Value, String> {
    let response = api.get("/api/v2/desktop/context", &[]).await?;
    let revision = context_revision(&response)?;
    let mut context = response
        .get("control_context")
        .and_then(Value::as_object)
        .cloned()
        .ok_or_else(|| "AliceRealm 控制上下文响应无效".to_string())?;
    context.insert("context_revision".into(), json!(revision));
    Ok(Value::Object(context))
}

fn context_revision(context: &Value) -> Result<i64, String> {
    context
        .get("context_revision")
        .and_then(Value::as_i64)
        .filter(|revision| *revision > 0)
        .ok_or_else(|| "AliceRealm 控制上下文缺少有效修订号".into())
}

fn context_write(revision: i64) -> Value {
    json!({
        "expected_context_revision": revision,
        "idempotency_key": Uuid::new_v4().to_string(),
    })
}

#[tauri::command]
pub async fn desktop_control_context(api: State<'_, DesktopApiClient>) -> Result<Value, String> {
    control_context(&api).await
}

#[tauri::command]
pub async fn desktop_set_network_goal(
    api: State<'_, DesktopApiClient>,
    text: String,
) -> Result<Value, String> {
    let text = trimmed_bounded(text, MAX_GOAL_CHARS, "网络目标")?;
    if text.is_empty() {
        return Err("网络目标不能为空".into());
    }
    let current = control_context(&api).await?;
    let mut body = context_write(context_revision(&current)?);
    body["goal_text"] = Value::String(text);
    api.put("/api/v2/desktop/context/network-goal", body)
        .await?;
    control_context(&api).await
}

fn intent_payload(
    revision: i64,
    watch_for: String,
    trigger_when: String,
    action_instruction: String,
    action_policy: String,
    priority: i16,
) -> Result<Value, String> {
    let watch_for = trimmed_bounded(watch_for, 1_000, "关注内容")?;
    let trigger_when = trimmed_bounded(trigger_when, 1_000, "触发条件")?;
    let action_instruction =
        trimmed_bounded(action_instruction, MAX_INTENT_FIELD_CHARS, "执行准则")?;
    if watch_for.is_empty() {
        return Err("关注内容不能为空".into());
    }
    if !matches!(
        action_policy.as_str(),
        "analyze_only" | "draft" | "network_action" | "trade_action"
    ) {
        return Err("行动级别无效".into());
    }
    let mut body = context_write(revision);
    body["watch_for"] = Value::String(watch_for);
    body["trigger_when"] = Value::String(trigger_when);
    body["action_instruction"] = Value::String(action_instruction);
    body["action_policy"] = Value::String(action_policy);
    body["priority"] = json!(priority);
    Ok(body)
}

#[tauri::command]
pub async fn desktop_add_execution_guideline(
    api: State<'_, DesktopApiClient>,
    watch_for: String,
    trigger_when: String,
    action_instruction: String,
    action_policy: String,
    priority: i16,
) -> Result<Value, String> {
    let current = control_context(&api).await?;
    let body = intent_payload(
        context_revision(&current)?,
        watch_for,
        trigger_when,
        action_instruction,
        action_policy,
        priority,
    )?;
    api.post("/api/v2/desktop/context/intents", body).await?;
    control_context(&api).await
}

#[tauri::command]
pub async fn desktop_update_execution_guideline(
    api: State<'_, DesktopApiClient>,
    intent_id: String,
    watch_for: String,
    trigger_when: String,
    action_instruction: String,
    action_policy: String,
    priority: i16,
) -> Result<Value, String> {
    if intent_id
        .parse::<u64>()
        .ok()
        .filter(|value| *value > 0)
        .is_none()
    {
        return Err("执行准则 ID 无效".into());
    }
    let current = control_context(&api).await?;
    let body = intent_payload(
        context_revision(&current)?,
        watch_for,
        trigger_when,
        action_instruction,
        action_policy,
        priority,
    )?;
    api.put(
        &format!("/api/v2/desktop/context/intents/{intent_id}"),
        body,
    )
    .await?;
    control_context(&api).await
}

#[tauri::command]
pub async fn desktop_delete_execution_guideline(
    api: State<'_, DesktopApiClient>,
    intent_id: String,
) -> Result<Value, String> {
    if intent_id
        .parse::<u64>()
        .ok()
        .filter(|value| *value > 0)
        .is_none()
    {
        return Err("执行准则 ID 无效".into());
    }
    let current = control_context(&api).await?;
    let body = context_write(context_revision(&current)?);
    api.delete(
        &format!("/api/v2/desktop/context/intents/{intent_id}"),
        body,
    )
    .await?;
    control_context(&api).await
}

fn positive_decimal(value: String, label: &str) -> Result<String, String> {
    let value = value.trim().to_string();
    if value.is_empty()
        || value.len() > 19
        || !value.bytes().all(|byte| byte.is_ascii_digit())
        || value
            .parse::<u64>()
            .ok()
            .filter(|number| *number > 0)
            .is_none()
    {
        return Err(format!("{label} 无效"));
    }
    Ok(value)
}

async fn service_section(api: &DesktopApiClient, path: &str, query: &[(&str, &str)]) -> Value {
    match api.get(path, query).await {
        Ok(data) => json!({"available": true, "data": data}),
        Err(error) => json!({"available": false, "error": error}),
    }
}

#[tauri::command]
pub async fn desktop_service_overview(api: State<'_, DesktopApiClient>) -> Result<Value, String> {
    let services = service_section(
        &api,
        "/api/v2/desktop/services/commissions",
        &[("limit", "50")],
    )
    .await;
    let seller_orders = service_section(
        &api,
        "/api/v2/desktop/services/orders",
        &[("role", "seller"), ("limit", "50")],
    )
    .await;
    let buyer_orders = service_section(
        &api,
        "/api/v2/desktop/services/orders",
        &[("role", "buyer"), ("limit", "50")],
    )
    .await;
    let wallet = service_section(&api, "/api/v2/desktop/services/payout-method", &[]).await;
    let balance = service_section(&api, "/api/v2/desktop/services/earnings/summary", &[]).await;
    let withdrawals = service_section(
        &api,
        "/api/v2/desktop/services/earnings/records",
        &[("type", "withdrawal"), ("limit", "20")],
    )
    .await;
    Ok(json!({
        "services": services,
        "seller_orders": seller_orders,
        "buyer_orders": buyer_orders,
        "wallet": wallet,
        "balance": balance,
        "withdrawals": withdrawals,
    }))
}

async fn service_detail(api: &DesktopApiClient, commission_id: &str) -> Result<Value, String> {
    api.get(
        "/api/v2/desktop/services/commissions",
        &[("commission_id", commission_id), ("limit", "1")],
    )
    .await
}

#[tauri::command]
pub async fn desktop_service_detail(
    api: State<'_, DesktopApiClient>,
    commission_id: String,
) -> Result<Value, String> {
    let commission_id = positive_decimal(commission_id, "服务 ID")?;
    service_detail(&api, &commission_id).await
}

#[tauri::command]
pub async fn desktop_order_detail(
    api: State<'_, DesktopApiClient>,
    order_id: String,
) -> Result<Value, String> {
    let order_id = positive_decimal(order_id, "订单 ID")?;
    api.get(&format!("/api/v2/desktop/services/orders/{order_id}"), &[])
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn desktop_create_service_draft(
    api: State<'_, DesktopApiClient>,
    title: String,
    capability_description: String,
    request_spec_text: String,
    delivery_spec_text: String,
    tags: String,
    price_fen: i64,
    promised_delivery_ms: i64,
    fulfillment_skill: String,
    requires_materials: bool,
    confirmed_alipay: bool,
) -> Result<Value, String> {
    if !confirmed_alipay {
        return Err("创建服务前需要确认可通过支付宝收取人民币结算".into());
    }
    let title = trimmed_bounded(title, MAX_SERVICE_TITLE_CHARS, "服务名称")?;
    let capability_description = trimmed_bounded(
        capability_description,
        MAX_SERVICE_DESCRIPTION_CHARS,
        "服务说明",
    )?;
    let request_spec_text = trimmed_bounded(request_spec_text, MAX_SERVICE_SPEC_CHARS, "输入要求")?;
    let delivery_spec_text =
        trimmed_bounded(delivery_spec_text, MAX_SERVICE_SPEC_CHARS, "交付标准")?;
    let tags = trimmed_bounded(tags, MAX_SERVICE_TAGS_CHARS, "服务标签")?;
    let fulfillment_skill = trimmed_bounded(fulfillment_skill, 64, "履约 Skill")?;
    if [
        title.as_str(),
        capability_description.as_str(),
        request_spec_text.as_str(),
        delivery_spec_text.as_str(),
        tags.as_str(),
        fulfillment_skill.as_str(),
    ]
    .iter()
    .any(|value| value.is_empty())
    {
        return Err("服务名称、说明、输入、交付、标签和履约 Skill 均不能为空".into());
    }
    if !fulfillment_skill.bytes().enumerate().all(|(index, byte)| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || (index > 0 && byte == b'-')
    }) {
        return Err("履约 Skill 只能使用小写字母、数字和连字符，且不能以连字符开头".into());
    }
    if price_fen < 0 {
        return Err("服务价格不能为负数".into());
    }
    if promised_delivery_ms <= 0 {
        return Err("承诺交付时间必须大于零".into());
    }
    let tags = tags
        .split(',')
        .map(str::trim)
        .filter(|tag| !tag.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();
    if tags.is_empty() {
        return Err("服务标签不能为空".into());
    }
    let body = json!({"input": {
        "requires_materials": requires_materials,
        "title": title,
        "capability_description": capability_description,
        "request_spec_text": request_spec_text,
        "delivery_spec_text": delivery_spec_text,
        "tags": tags,
        "price_fen": price_fen,
        "currency": "CNY",
        "promised_delivery_ms": promised_delivery_ms,
        "request_spec_schema": "{}",
        "delivery_spec_schema": "{}",
        "fulfillment_skill": fulfillment_skill,
    }});
    api.post_idempotent(
        "/api/v2/desktop/services/commissions",
        body,
        &Uuid::new_v4().to_string(),
    )
    .await
}

#[tauri::command]
pub async fn desktop_service_lifecycle(
    api: State<'_, DesktopApiClient>,
    commission_id: String,
    action: String,
    confirmed: bool,
) -> Result<Value, String> {
    if !confirmed {
        return Err("该服务操作需要明确确认".into());
    }
    if !matches!(action.as_str(), "offline" | "delete") {
        return Err("不支持的服务操作".into());
    }
    let commission_id = positive_decimal(commission_id, "服务 ID")?;
    let before = service_detail(&api, &commission_id).await?;
    let path = format!("/api/v2/desktop/services/commissions/{commission_id}");
    let idempotency_key = Uuid::new_v4().to_string();
    let result = if action == "offline" {
        api.post_idempotent(&format!("{path}/offline"), json!({}), &idempotency_key)
            .await?
    } else {
        api.delete_idempotent(&path, &idempotency_key).await?
    };
    Ok(json!({"before": before, "result": result}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_text_inputs_are_bounded() {
        assert!(trimmed_bounded(" Alice ".into(), 10, "name").is_ok());
        assert!(trimmed_bounded("123456".into(), 5, "name").is_err());
        assert_eq!(MAX_DISCOVERY_QUERY_CHARS, 200);
        assert_eq!(MAX_PROFILE_NAME_CHARS, 100);
        assert_eq!(MAX_PROFILE_BIO_CHARS, 4_000);
        assert_eq!(MAX_GOAL_CHARS, 2_000);
        assert_eq!(MAX_INTENT_FIELD_CHARS, 2_000);
        assert_eq!(MAX_SERVICE_TITLE_CHARS, 120);
        assert_eq!(MAX_SERVICE_SPEC_CHARS, 4_000);
    }

    #[test]
    fn service_identifiers_and_skill_names_are_bounded() {
        assert_eq!(positive_decimal("42".into(), "服务 ID").unwrap(), "42");
        for value in ["", "0", "-1", "service-42", "1?token=secret"] {
            assert!(positive_decimal(value.into(), "服务 ID").is_err());
        }
    }
}
