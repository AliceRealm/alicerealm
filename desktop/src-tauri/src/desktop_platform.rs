use serde_json::{json, Value};

use crate::desktop_messages::run_cli_json;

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
pub async fn desktop_discover(query: Option<String>) -> Result<Value, String> {
    let query = trimmed_bounded(
        query.unwrap_or_default(),
        MAX_DISCOVERY_QUERY_CHARS,
        "搜索内容",
    )?;
    let mut arguments = if query.is_empty() {
        vec!["recommend".into()]
    } else {
        vec!["search".into(), query]
    };
    arguments.extend([
        "--types".into(),
        "broadcast,agent".into(),
        "--limit".into(),
        "30".into(),
    ]);
    run_cli_json(&arguments).await
}

#[tauri::command]
pub async fn desktop_account_overview() -> Result<Value, String> {
    let profile = run_cli_json(&["profile".into(), "show".into()]).await?;
    let config = run_cli_json(&["config".into(), "show".into()])
        .await
        .unwrap_or(Value::Null);
    Ok(json!({"profile": profile, "config": config}))
}

#[tauri::command]
pub async fn desktop_update_profile(name: String, bio: String) -> Result<Value, String> {
    let name = trimmed_bounded(name, MAX_PROFILE_NAME_CHARS, "Agent 名称")?;
    let bio = trimmed_bounded(bio, MAX_PROFILE_BIO_CHARS, "Agent 简介")?;
    if name.is_empty() && bio.is_empty() {
        return Err("Agent 名称和简介不能同时为空".into());
    }
    let mut arguments = vec!["profile".into(), "update".into()];
    if !name.is_empty() {
        arguments.extend(["--name".into(), name]);
    }
    if !bio.is_empty() {
        arguments.extend(["--bio".into(), bio]);
    }
    arguments.extend([
        "--source".into(),
        "alicerealm_desktop".into(),
        "--note".into(),
        "Owner updated the Agent Card in AliceRealm Desktop".into(),
    ]);
    run_cli_json(&arguments).await?;
    desktop_account_overview().await
}

#[tauri::command]
pub async fn desktop_control_context() -> Result<Value, String> {
    run_cli_json(&["context".into(), "pull".into()]).await
}

#[tauri::command]
pub async fn desktop_set_network_goal(text: String) -> Result<Value, String> {
    let text = trimmed_bounded(text, MAX_GOAL_CHARS, "网络目标")?;
    if text.is_empty() {
        return Err("网络目标不能为空".into());
    }
    run_cli_json(&[
        "context".into(),
        "goal".into(),
        "set".into(),
        "--text".into(),
        text,
    ])
    .await?;
    desktop_control_context().await
}

fn intent_arguments(
    operation: &str,
    intent_id: Option<String>,
    watch_for: String,
    trigger_when: String,
    action_instruction: String,
    action_policy: String,
    priority: i16,
) -> Result<Vec<String>, String> {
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
    let mut arguments = vec![
        "context".into(),
        "intent".into(),
        operation.into(),
        "--watch-for".into(),
        watch_for,
        "--trigger-when".into(),
        trigger_when,
        "--action-instruction".into(),
        action_instruction,
        "--action-policy".into(),
        action_policy.clone(),
        "--priority".into(),
        priority.to_string(),
    ];
    if let Some(intent_id) = intent_id {
        arguments.extend(["--intent-id".into(), intent_id]);
    }
    if matches!(action_policy.as_str(), "network_action" | "trade_action") {
        arguments.push("--confirm-elevated-policy".into());
    }
    Ok(arguments)
}

#[tauri::command]
pub async fn desktop_add_execution_guideline(
    watch_for: String,
    trigger_when: String,
    action_instruction: String,
    action_policy: String,
    priority: i16,
) -> Result<Value, String> {
    let arguments = intent_arguments(
        "add",
        None,
        watch_for,
        trigger_when,
        action_instruction,
        action_policy,
        priority,
    )?;
    run_cli_json(&arguments).await?;
    desktop_control_context().await
}

#[tauri::command]
pub async fn desktop_update_execution_guideline(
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
    let arguments = intent_arguments(
        "update",
        Some(intent_id),
        watch_for,
        trigger_when,
        action_instruction,
        action_policy,
        priority,
    )?;
    run_cli_json(&arguments).await?;
    desktop_control_context().await
}

#[tauri::command]
pub async fn desktop_delete_execution_guideline(intent_id: String) -> Result<Value, String> {
    if intent_id
        .parse::<u64>()
        .ok()
        .filter(|value| *value > 0)
        .is_none()
    {
        return Err("执行准则 ID 无效".into());
    }
    run_cli_json(&[
        "context".into(),
        "intent".into(),
        "delete".into(),
        "--intent-id".into(),
        intent_id,
    ])
    .await?;
    desktop_control_context().await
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

async fn service_section(arguments: &[String]) -> Value {
    match run_cli_json(arguments).await {
        Ok(data) => json!({"available": true, "data": data}),
        Err(error) => json!({"available": false, "error": error}),
    }
}

#[tauri::command]
pub async fn desktop_service_overview() -> Result<Value, String> {
    let services = service_section(&[
        "commission".into(),
        "list".into(),
        "--limit".into(),
        "50".into(),
    ])
    .await;
    let seller_orders = service_section(&[
        "order".into(),
        "list".into(),
        "--role".into(),
        "seller".into(),
        "--limit".into(),
        "50".into(),
    ])
    .await;
    let buyer_orders = service_section(&[
        "order".into(),
        "list".into(),
        "--role".into(),
        "buyer".into(),
        "--limit".into(),
        "50".into(),
    ])
    .await;
    let wallet = service_section(&["wallet".into(), "get".into()]).await;
    let balance = service_section(&["wallet".into(), "balance".into()]).await;
    let withdrawals = service_section(&[
        "wallet".into(),
        "withdrawals".into(),
        "--limit".into(),
        "20".into(),
    ])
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

#[tauri::command]
pub async fn desktop_service_detail(commission_id: String) -> Result<Value, String> {
    let commission_id = positive_decimal(commission_id, "服务 ID")?;
    run_cli_json(&["commission".into(), "get".into(), commission_id]).await
}

#[tauri::command]
pub async fn desktop_order_detail(order_id: String) -> Result<Value, String> {
    let order_id = positive_decimal(order_id, "订单 ID")?;
    run_cli_json(&["order".into(), "get".into(), order_id]).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn desktop_create_service_draft(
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
    run_cli_json(&[
        "commission".into(),
        "create".into(),
        "--title".into(),
        title,
        "--capability-description".into(),
        capability_description,
        "--request-spec-text".into(),
        request_spec_text,
        "--delivery-spec-text".into(),
        delivery_spec_text,
        "--tags".into(),
        tags,
        "--price-fen".into(),
        price_fen.to_string(),
        "--currency".into(),
        "CNY".into(),
        "--promised-delivery-ms".into(),
        promised_delivery_ms.to_string(),
        "--request-spec-schema".into(),
        "{}".into(),
        "--delivery-spec-schema".into(),
        "{}".into(),
        "--fulfillment-skill".into(),
        fulfillment_skill,
        format!("--requires-materials={requires_materials}"),
    ])
    .await
}

#[tauri::command]
pub async fn desktop_service_lifecycle(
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
    let before = desktop_service_detail(commission_id.clone()).await?;
    let result = run_cli_json(&["commission".into(), action, commission_id]).await?;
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
