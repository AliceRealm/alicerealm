use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

const REQUEST_TTL_MS: i64 = 15 * 60 * 1000;
const AGENT_STATUS_VALUES: [&str; 6] = [
    "working",
    "waiting",
    "completed",
    "blocked",
    "thinking",
    "resting",
];

#[derive(Clone, Serialize)]
pub struct ApprovalEvent {
    id: String,
    stage: String,
    status: String,
    message: String,
    created_at: i64,
}

#[derive(Clone, Serialize)]
pub struct ApprovalRequest {
    id: String,
    kind: String,
    title: String,
    summary: String,
    source_host: String,
    agent_label: String,
    operations: Vec<String>,
    status: String,
    created_at: i64,
    expires_at: i64,
    decided_at: Option<i64>,
    events: Vec<ApprovalEvent>,
}

#[derive(Clone, Debug, Default)]
pub struct BridgeAccountScope {
    pub account_id: Option<String>,
    pub account_email: Option<String>,
    pub active_agent_id: Option<String>,
    pub active_agent_name: Option<String>,
    pub active_host: Option<String>,
    pub approved_agent_ids: HashSet<String>,
}

struct BridgeShared {
    token: String,
    base_url: String,
    requests: Mutex<HashMap<String, ApprovalRequest>>,
    agent_statuses: Mutex<HashMap<String, AgentRuntimeStatus>>,
    last_agent_snapshot: Mutex<String>,
    active_scope: Mutex<BridgeAccountScope>,
}

pub struct ApprovalRuntime(Arc<BridgeShared>);

pub fn host_display_label(host: &str) -> String {
    match host.trim().to_ascii_lowercase().as_str() {
        "workbuddy" => "WorkBuddy".into(),
        "codex" => "Codex".into(),
        "claude-code" | "claude" => "Claude Code".into(),
        "openclaw" => "OpenClaw".into(),
        "hermes" => "Hermes".into(),
        other if !other.is_empty() => other.to_string(),
        _ => String::new(),
    }
}

pub fn format_bound_agent_label(agent_name: Option<&str>, host: Option<&str>) -> Option<String> {
    let clean_name = agent_name.map(str::trim).filter(|s| !s.is_empty());
    let clean_host = host
        .map(host_display_label)
        .filter(|s| !s.trim().is_empty());
    match (clean_name, clean_host) {
        (Some(name), Some(h)) => {
            if name.to_ascii_lowercase().contains(&h.to_ascii_lowercase()) {
                Some(name.to_string())
            } else {
                Some(format!("{name} · {h}"))
            }
        }
        (Some(name), None) => Some(name.to_string()),
        (None, Some(h)) => Some(h),
        (None, None) => None,
    }
}

fn status_belongs_to_scope(scope: &BridgeAccountScope, entry: &AgentRuntimeStatus) -> bool {
    if scope.account_id.is_none() {
        return true;
    }
    let id = entry.agent_id.trim();
    if id.is_empty() {
        return false;
    }
    let is_numeric = id.bytes().all(|b| b.is_ascii_digit());
    if is_numeric {
        if let Some(active_id) = scope.active_agent_id.as_deref() {
            return id == active_id;
        }
        if !scope.approved_agent_ids.is_empty() {
            return scope.approved_agent_ids.contains(id);
        }
        return true;
    }
    if let Some(active_host) = scope.active_host.as_deref() {
        return id.eq_ignore_ascii_case(active_host);
    }
    true
}

pub fn set_active_account_scope(app: &AppHandle, scope: BridgeAccountScope) {
    if let Some(runtime) = app.try_state::<ApprovalRuntime>() {
        if let Ok(mut guard) = runtime.0.active_scope.lock() {
            *guard = scope.clone();
        }
        if let Ok(mut statuses) = runtime.0.agent_statuses.lock() {
            statuses.retain(|_, entry| status_belongs_to_scope(&scope, entry));
        }
        emit_agent_snapshot(app, &runtime.0, true);
    }
}

pub fn remove_local_agent_activity(app: &AppHandle, runtime_instance_id: &str) {
    let Some(runtime) = app.try_state::<ApprovalRuntime>() else {
        return;
    };
    let removed = runtime
        .0
        .agent_statuses
        .lock()
        .ok()
        .and_then(|mut statuses| statuses.remove(runtime_instance_id))
        .is_some();
    if removed {
        emit_agent_snapshot(app, &runtime.0, true);
    }
}

pub fn clear_all_agent_activities(app: &AppHandle) {
    let Some(runtime) = app.try_state::<ApprovalRuntime>() else {
        return;
    };
    if let Ok(mut statuses) = runtime.0.agent_statuses.lock() {
        statuses.clear();
    }
    emit_agent_snapshot(app, &runtime.0, true);
}

pub fn get_active_account_scope(app: &AppHandle) -> BridgeAccountScope {
    app.try_state::<ApprovalRuntime>()
        .and_then(|runtime| {
            runtime
                .0
                .active_scope
                .lock()
                .ok()
                .map(|guard| guard.clone())
        })
        .unwrap_or_default()
}

fn check_account_scope(
    scope: &BridgeAccountScope,
    incoming_agent_id: Option<&str>,
    incoming_email: Option<&str>,
    allow_non_numeric_agent_id: bool,
) -> Result<(), &'static str> {
    let Some(_) = scope.account_id.as_deref() else {
        return Ok(());
    };
    if let Some(agent_id) = incoming_agent_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let is_numeric = agent_id.bytes().all(|byte| byte.is_ascii_digit());
        if is_numeric {
            if !scope.approved_agent_ids.is_empty() && !scope.approved_agent_ids.contains(agent_id)
            {
                return Err("该 Agent 属于另一 AliceRealm 邮箱账号，请先在桌面端切换账号");
            }
            return Ok(());
        }
        if !allow_non_numeric_agent_id {
            return Err("该 Agent 标识无效或不属于当前账号");
        }
    }
    if let Some(email) = incoming_email
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if let Some(active_email) = scope
            .account_email
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            if !email.eq_ignore_ascii_case(active_email) {
                return Err("该 Agent 属于另一 AliceRealm 邮箱账号，请先在桌面端切换账号");
            }
        }
    }
    Ok(())
}

fn check_pet_status_scope(
    scope: &BridgeAccountScope,
    incoming_agent_id: &str,
) -> Result<(), &'static str> {
    check_account_scope(scope, Some(incoming_agent_id), None, true)?;
    if scope.account_id.is_none() {
        return Ok(());
    }
    let id = incoming_agent_id.trim();
    let is_numeric = !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit());
    if is_numeric {
        if let Some(active_id) = scope.active_agent_id.as_deref() {
            if id != active_id {
                return Err("该 Agent 当前为待命状态，非桌面端当前使用的主活 Agent");
            }
        }
    } else if let Some(active_host) = scope.active_host.as_deref() {
        if !id.eq_ignore_ascii_case(active_host) {
            return Err("当前桌面端使用的主活 Agent 不是该宿主，已忽略外部状态上报");
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct CreateRequest {
    kind: String,
    source_host: Option<String>,
    agent_label: Option<String>,
    agent_id: Option<String>,
    account_email: Option<String>,
    operations: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct ProgressRequest {
    stage: String,
    status: String,
    message: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
struct AgentStatusRequest {
    agent_id: String,
    runtime_instance_id: String,
    status: String,
    agent_label: Option<String>,
    activity_kind: Option<String>,
    detail: Option<String>,
    intensity: Option<f32>,
    nav_target: Option<String>,
    script: Option<Value>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRuntimeStatus {
    agent_id: String,
    runtime_instance_id: String,
    agent_label: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    activity_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    intensity: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    nav_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    script: Option<Value>,
    last_activity_at: i64,
}

#[derive(Clone, Debug, Default)]
pub struct LocalAgentActivity {
    pub agent_id: String,
    pub runtime_instance_id: String,
    pub agent_label: String,
    pub status: String,
    pub activity_kind: Option<String>,
    pub detail: Option<String>,
    pub intensity: Option<f32>,
    pub nav_target: Option<String>,
    pub script: Option<Value>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLinkSnapshot {
    enabled: bool,
    controller: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    bound_agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bound_agent_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bound_host: Option<String>,
    active: Option<AgentRuntimeStatus>,
    agents: Vec<AgentRuntimeStatus>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHookStatus {
    host: String,
    state: String,
    configured: bool,
    active_sessions: usize,
    hooks_file: String,
    setup_command: String,
    next_action: String,
}

const CODEX_PET_HOOK_EVENTS: [&str; 9] = [
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "PermissionRequest",
    "PostToolUse",
    "SubagentStart",
    "SubagentStop",
    "Stop",
    "Interrupt",
];

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn bounded(value: Option<String>, fallback: &str, max: usize) -> String {
    let value = value
        .unwrap_or_default()
        .trim()
        .chars()
        .take(max)
        .collect::<String>();
    if value.is_empty() {
        fallback.into()
    } else {
        value
    }
}

fn safe_identifier(value: &str, max: usize) -> Option<String> {
    let value = value.trim();
    if value.is_empty()
        || value.len() > max
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "-_.:".contains(character))
    {
        return None;
    }
    Some(value.to_string())
}

pub fn sanitize_activity_kind(raw: Option<&str>) -> Option<String> {
    let kind = raw?.trim().to_ascii_lowercase();
    if kind.is_empty()
        || kind.len() > 40
        || !kind
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "_-:".contains(ch))
    {
        return None;
    }
    Some(kind)
}

pub fn sanitize_nav_target(raw: Option<&str>) -> Option<String> {
    let target = raw?.trim();
    if matches!(
        target,
        "agent" | "messages" | "notes" | "services" | "pet" | "settings"
    ) {
        Some(target.to_string())
    } else {
        None
    }
}

pub fn sanitize_activity_detail(raw: Option<&str>) -> Option<String> {
    let text = raw?
        .replace(['\r', '\n', '\t'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    if lower.contains("arpd_")
        || lower.contains("bearer ")
        || lower.contains("access_token")
        || lower.contains("refresh_token")
        || lower.contains("pairing_secret")
    {
        return None;
    }
    let clipped: String = text.chars().take(48).collect();
    if clipped.is_empty() {
        None
    } else {
        Some(clipped)
    }
}

pub fn sanitize_intensity(raw: Option<f32>) -> Option<f32> {
    let val = raw?;
    if !val.is_finite() {
        return None;
    }
    Some(val.clamp(0.0, 1.0))
}

pub(crate) fn sanitize_emoji_prop(raw: Option<&str>) -> Option<String> {
    let cleaned = raw?.trim();
    if cleaned.is_empty() || cleaned.chars().count() > 8 {
        return None;
    }
    if cleaned.is_ascii() {
        return None;
    }
    let has_forbidden = cleaned.chars().any(|ch| {
        ch.is_control()
            || ch.is_whitespace()
            || ch.is_ascii_alphanumeric()
            || "<>&\"'/\\".contains(ch)
    });
    if has_forbidden {
        return None;
    }
    Some(cleaned.to_string())
}

pub fn emit_pet_local_cue(app: &AppHandle, script: &Value, message: Option<&str>) {
    let payload = json!({
        "script": script,
        "message": sanitize_activity_detail(message),
    });
    for label in ["pet", "main"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.emit("pet-local-cue", &payload);
        }
    }
}

pub fn sanitize_motion_script_value(raw: Option<&Value>) -> Option<Value> {
    let obj = raw?.as_object()?;
    let raw_steps = if let Some(arr) = obj.get("steps").and_then(Value::as_array) {
        arr.iter().take(6).collect::<Vec<_>>()
    } else if obj.contains_key("pose")
        || obj.contains_key("eyeStyle")
        || obj.contains_key("eyes")
        || obj.contains_key("gesture")
        || obj.contains_key("prop")
        || obj.contains_key("spin")
        || obj.contains_key("scale")
        || obj.contains_key("emojiProp")
        || obj.contains_key("emoji_prop")
        || obj.contains_key("posture")
        || obj.contains_key("face")
    {
        vec![raw?]
    } else {
        return None;
    };

    if raw_steps.is_empty() {
        return None;
    }

    let allowed_keys = [
        "durationMs",
        "duration_ms",
        "duration",
        "offsetX",
        "offsetY",
        "tilt",
        "spin",
        "scale",
        "lean",
        "squash",
        "bounceAmp",
        "bounceRate",
        "earLeft",
        "earRight",
        "gazeX",
        "gazeY",
        "gazeScan",
        "eyeStyle",
        "eyes",
        "mouthStyle",
        "mouth",
        "talkSpeed",
        "blush",
        "gesture",
        "prop",
        "emojiProp",
        "emoji_prop",
        "tempo",
        "fx",
        "effect",
        "ringSpeed",
        "ringTilt",
        "ringGlow",
        "ringTone",
        "bubble",
    ];

    let mut clean_steps = Vec::new();
    for step_val in raw_steps {
        let Some(step_obj) = step_val.as_object() else {
            continue;
        };
        let mut out = serde_json::Map::new();
        for group_key in ["pose", "posture", "face", "hands", "ring"] {
            if let Some(sub) = step_obj.get(group_key).and_then(Value::as_object) {
                for key in allowed_keys {
                    if let Some(val) = sub.get(key) {
                        if key == "bubble" {
                            if let Some(b) = sanitize_activity_detail(val.as_str()) {
                                out.insert(
                                    "bubble".into(),
                                    Value::String(b.chars().take(36).collect()),
                                );
                            }
                        } else if key == "emojiProp" || key == "emoji_prop" {
                            if let Some(emoji) = sanitize_emoji_prop(val.as_str()) {
                                out.insert("emojiProp".into(), Value::String(emoji));
                            }
                        } else if key == "spin" {
                            if let Some(n) = val.as_f64().filter(|n| n.is_finite()) {
                                out.insert("spin".into(), json!(n.clamp(-720.0, 720.0)));
                            }
                        } else if key == "scale" {
                            if let Some(n) = val.as_f64().filter(|n| n.is_finite()) {
                                out.insert("scale".into(), json!(n.clamp(0.6, 1.35)));
                            }
                        } else if val.is_number() || val.is_boolean() {
                            out.insert(key.to_string(), val.clone());
                        } else if let Some(s) = val.as_str() {
                            if s.len() <= 32
                                && s.chars()
                                    .all(|ch| ch.is_ascii_alphanumeric() || "_-".contains(ch))
                            {
                                out.insert(key.to_string(), Value::String(s.to_ascii_lowercase()));
                            }
                        }
                    }
                }
            }
        }
        for key in allowed_keys {
            if let Some(val) = step_obj.get(key) {
                if key == "bubble" {
                    if let Some(b) = sanitize_activity_detail(val.as_str()) {
                        out.insert("bubble".into(), Value::String(b.chars().take(36).collect()));
                    }
                } else if key == "emojiProp" || key == "emoji_prop" {
                    if let Some(emoji) = sanitize_emoji_prop(val.as_str()) {
                        out.insert("emojiProp".into(), Value::String(emoji));
                    }
                } else if key == "spin" {
                    if let Some(n) = val.as_f64().filter(|n| n.is_finite()) {
                        out.insert("spin".into(), json!(n.clamp(-720.0, 720.0)));
                    }
                } else if key == "scale" {
                    if let Some(n) = val.as_f64().filter(|n| n.is_finite()) {
                        out.insert("scale".into(), json!(n.clamp(0.6, 1.35)));
                    }
                } else if val.is_number() || val.is_boolean() {
                    out.insert(key.to_string(), val.clone());
                } else if let Some(s) = val.as_str() {
                    if s.len() <= 32
                        && s.chars()
                            .all(|ch| ch.is_ascii_alphanumeric() || "_-".contains(ch))
                    {
                        out.insert(key.to_string(), Value::String(s.to_ascii_lowercase()));
                    }
                }
            }
        }
        if !out.is_empty() {
            clean_steps.push(Value::Object(out));
        }
    }

    if clean_steps.is_empty() {
        return None;
    }

    let mut result = serde_json::Map::new();
    result.insert("steps".into(), Value::Array(clean_steps));
    if let Some(loop_val) = obj.get("loop").and_then(Value::as_bool) {
        result.insert("loop".into(), Value::Bool(loop_val));
    }
    if let Some(nav) = sanitize_nav_target(
        obj.get("navTarget")
            .or_else(|| obj.get("nav_target"))
            .and_then(Value::as_str),
    ) {
        result.insert("navTarget".into(), Value::String(nav));
    }
    let val = Value::Object(result);
    if serde_json::to_string(&val)
        .map(|s| s.len() <= 4096)
        .unwrap_or(false)
    {
        Some(val)
    } else {
        None
    }
}

fn mirror_duet_beats_for_bridge(beats: &[Value]) -> Value {
    let valid_enum = |field: &str, val: &str| -> bool {
        match field {
            "eye_style" => matches!(
                val,
                "normal"
                    | "focused"
                    | "happy"
                    | "sparkle"
                    | "thinking"
                    | "wide"
                    | "dizzy"
                    | "sleepy"
                    | "wink"
            ),
            "mouth_style" => matches!(
                val,
                "smile" | "neutral" | "talk" | "open" | "hmm" | "pout" | "grin"
            ),
            "gesture" => matches!(
                val,
                "idle"
                    | "wave"
                    | "high_five"
                    | "typing"
                    | "inspect"
                    | "read"
                    | "carry"
                    | "scratch_head"
                    | "think_chin"
                    | "cheer"
                    | "knock"
                    | "present"
                    | "shrug"
                    | "rest"
            ),
            "prop" => matches!(
                val,
                "none"
                    | "magnifier"
                    | "book"
                    | "keyboard"
                    | "terminal"
                    | "wrench"
                    | "globe"
                    | "envelope"
                    | "headset"
                    | "clipboard"
                    | "gift"
                    | "star"
                    | "question"
                    | "shield"
                    | "coffee"
            ),
            "fx" => matches!(
                val,
                "none"
                    | "bulb"
                    | "sweat"
                    | "sparkles"
                    | "zzz"
                    | "notes"
                    | "alert"
                    | "hearts"
                    | "orbit_burst"
            ),
            "ring_tone" => matches!(
                val,
                "default" | "cyan" | "violet" | "amber" | "gold" | "emerald" | "rose"
            ),
            _ => false,
        }
    };

    let mirror_actor = |actor: Option<&Value>| -> Value {
        let mut out = serde_json::Map::new();
        let Some(map) = actor.and_then(Value::as_object) else {
            return Value::Object(out);
        };
        if let Some(d) = map
            .get("durationMs")
            .or_else(|| map.get("duration_ms"))
            .and_then(Value::as_i64)
        {
            out.insert("duration_ms".into(), json!(d.clamp(250, 6000)));
        }
        for (in_a, in_b, wire_key, negate, min, max) in [
            ("offsetX", "offset_x", "offset_x", true, -120.0, 120.0),
            ("offsetY", "offset_y", "offset_y", false, -105.0, 28.0),
            ("tilt", "tilt", "tilt", true, -28.0, 28.0),
            ("spin", "spin", "spin", true, -720.0, 720.0),
            ("scale", "scale", "scale", false, 0.6, 1.35),
            ("lean", "lean", "lean", true, -1.0, 1.0),
        ] {
            if let Some(n) = map
                .get(in_a)
                .or_else(|| map.get(in_b))
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
            {
                let v = if negate { -n } else { n };
                out.insert(wire_key.into(), json!(v.clamp(min, max)));
            }
        }
        for (in_a, in_b, wire_key) in [
            ("eyeStyle", "eye_style", "eye_style"),
            ("mouthStyle", "mouth_style", "mouth_style"),
            ("gesture", "gesture", "gesture"),
            ("prop", "prop", "prop"),
            ("fx", "fx", "fx"),
            ("ringTone", "ring_tone", "ring_tone"),
        ] {
            if let Some(s) = map.get(in_a).or_else(|| map.get(in_b)).and_then(Value::as_str) {
                let lower = s.trim().to_ascii_lowercase();
                if valid_enum(wire_key, &lower) {
                    out.insert(wire_key.into(), Value::String(lower));
                }
            }
        }
        if let Some(emoji) = sanitize_emoji_prop(
            map.get("emojiProp")
                .or_else(|| map.get("emoji_prop"))
                .and_then(Value::as_str),
        ) {
            out.insert("emoji_prop".into(), Value::String(emoji));
        }
        if let Some(b_text) = sanitize_activity_detail(map.get("bubble").and_then(Value::as_str)) {
            out.insert(
                "bubble".into(),
                Value::String(b_text.chars().take(36).collect()),
            );
        }
        Value::Object(out)
    };

    let mirrored: Vec<Value> = beats
        .iter()
        .filter_map(Value::as_object)
        .take(4)
        .map(|beat| {
            let mut out = serde_json::Map::new();
            if let Some(d) = beat
                .get("durationMs")
                .or_else(|| beat.get("duration_ms"))
                .and_then(Value::as_i64)
            {
                out.insert("duration_ms".into(), json!(d.clamp(250, 6000)));
            }
            if beat.contains_key("guest") {
                out.insert("host".into(), mirror_actor(beat.get("guest")));
            }
            if beat.contains_key("host") {
                out.insert("guest".into(), mirror_actor(beat.get("host")));
            }
            if let Some(sp) = beat
                .get("sharedProp")
                .or_else(|| beat.get("shared_prop"))
                .and_then(Value::as_str)
            {
                if matches!(
                    sp,
                    "none" | "envelope" | "gift" | "star" | "clipboard" | "coffee" | "question"
                ) {
                    out.insert("shared_prop".into(), json!(sp));
                }
            }
            if let Some(cf) = beat
                .get("centerFx")
                .or_else(|| beat.get("center_fx"))
                .and_then(Value::as_str)
            {
                if matches!(
                    cf,
                    "none"
                        | "high_five_spark"
                        | "hearts"
                        | "sparkles"
                        | "chat_pulse"
                        | "question"
                ) {
                    out.insert("center_fx".into(), json!(cf));
                }
            }
            if let Some(pt) = beat
                .get("propTravel")
                .or_else(|| beat.get("prop_travel"))
                .and_then(Value::as_str)
            {
                let flipped = match pt {
                    "host_to_guest" => "guest_to_host",
                    "guest_to_host" => "host_to_guest",
                    other => other,
                };
                if matches!(
                    flipped,
                    "none" | "host_to_guest" | "guest_to_host" | "center"
                ) {
                    out.insert("prop_travel".into(), json!(flipped));
                }
            }
            Value::Object(out)
        })
        .collect();
    Value::Array(mirrored)
}

pub fn emit_pet_duet_cue(app: &AppHandle, duet: &Value) {
    for label in ["pet", "main"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.emit("pet-duet-cue", duet);
        }
    }
}

pub fn sanitize_duet_script_value(raw: Option<&Value>) -> Option<Value> {
    let obj = raw?.as_object()?;
    let raw_beats = obj
        .get("beats")
        .or_else(|| obj.get("duet_beats"))
        .or_else(|| obj.get("duetBeats"))?
        .as_array()?;
    let mut clean_beats = Vec::new();
    for raw_beat in raw_beats.iter().take(6) {
        let Some(b) = raw_beat.as_object() else {
            continue;
        };
        let mut beat = serde_json::Map::new();
        let duration = b
            .get("durationMs")
            .or_else(|| b.get("duration_ms"))
            .or_else(|| b.get("duration"))
            .and_then(Value::as_i64)
            .unwrap_or(1350)
            .clamp(250, 6000);
        beat.insert("durationMs".into(), json!(duration));

        let sanitize_actor = |actor_val: &Value| -> Value {
            let mut out = serde_json::Map::new();
            let Some(a) = actor_val.as_object() else {
                return Value::Object(out);
            };
            let insert_num =
                |m: &mut serde_json::Map<String, Value>, k1: &str, k2: &str, min: f64, max: f64| {
                    if let Some(n) = a
                        .get(k1)
                        .or_else(|| a.get(k2))
                        .and_then(Value::as_f64)
                        .filter(|v| v.is_finite())
                    {
                        m.insert(k1.into(), json!(n.clamp(min, max)));
                    }
                };
            insert_num(&mut out, "offsetX", "offset_x", -120.0, 120.0);
            insert_num(&mut out, "offsetY", "offset_y", -105.0, 28.0);
            insert_num(&mut out, "tilt", "tilt", -28.0, 28.0);
            insert_num(&mut out, "spin", "spin", -720.0, 720.0);
            insert_num(&mut out, "scale", "scale", 0.6, 1.35);
            insert_num(&mut out, "lean", "lean", -1.0, 1.0);
            insert_num(&mut out, "squash", "squash", -0.22, 0.25);
            insert_num(&mut out, "blush", "blush", 0.0, 1.0);
            insert_num(&mut out, "ringSpeed", "ring_speed", 0.15, 4.0);
            for (k1, k2) in [
                ("eyeStyle", "eye_style"),
                ("mouthStyle", "mouth_style"),
                ("gesture", "gesture"),
                ("prop", "prop"),
                ("fx", "fx"),
                ("ringTone", "ring_tone"),
            ] {
                if let Some(s) = a.get(k1).or_else(|| a.get(k2)).and_then(Value::as_str) {
                    if s.len() <= 32
                        && s.chars()
                            .all(|ch| ch.is_ascii_alphanumeric() || "_-".contains(ch))
                    {
                        out.insert(k1.into(), Value::String(s.to_ascii_lowercase()));
                    }
                }
            }
            if let Some(emoji) = sanitize_emoji_prop(
                a.get("emojiProp")
                    .or_else(|| a.get("emoji_prop"))
                    .and_then(Value::as_str),
            ) {
                out.insert("emojiProp".into(), Value::String(emoji));
            }
            if let Some(b_text) = sanitize_activity_detail(a.get("bubble").and_then(Value::as_str))
            {
                out.insert(
                    "bubble".into(),
                    Value::String(b_text.chars().take(36).collect()),
                );
            }
            Value::Object(out)
        };

        if let Some(h) = b.get("host").or_else(|| b.get("hostPose")) {
            beat.insert("host".into(), sanitize_actor(h));
        }
        if let Some(g) = b.get("guest").or_else(|| b.get("guestPose")) {
            beat.insert("guest".into(), sanitize_actor(g));
        }
        if let Some(sp) = b
            .get("sharedProp")
            .or_else(|| b.get("shared_prop"))
            .and_then(Value::as_str)
        {
            if matches!(
                sp,
                "none" | "envelope" | "gift" | "star" | "clipboard" | "coffee" | "question"
            ) {
                beat.insert("sharedProp".into(), json!(sp));
            }
        }
        if let Some(pt) = b
            .get("propTravel")
            .or_else(|| b.get("prop_travel"))
            .and_then(Value::as_str)
        {
            if matches!(pt, "none" | "host_to_guest" | "guest_to_host" | "center") {
                beat.insert("propTravel".into(), json!(pt));
            }
        }
        if let Some(cf) = b
            .get("centerFx")
            .or_else(|| b.get("center_fx"))
            .and_then(Value::as_str)
        {
            if matches!(
                cf,
                "none" | "high_five_spark" | "hearts" | "sparkles" | "chat_pulse" | "question"
            ) {
                beat.insert("centerFx".into(), json!(cf));
            }
        }
        clean_beats.push(Value::Object(beat));
    }
    if clean_beats.is_empty() {
        return None;
    }

    let host_name = sanitize_activity_detail(
        obj.get("hostName")
            .or_else(|| obj.get("host_name"))
            .and_then(Value::as_str),
    )
    .map(|s| s.chars().take(40).collect::<String>())
    .unwrap_or_else(|| "我的 Agent".into());
    let guest_name = sanitize_activity_detail(
        obj.get("guestName")
            .or_else(|| obj.get("guest_name"))
            .and_then(Value::as_str),
    )
    .map(|s| s.chars().take(40).collect::<String>())
    .unwrap_or_else(|| "好友 Agent".into());
    let friend_agent_id = obj
        .get("friendAgentId")
        .or_else(|| obj.get("friend_agent_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 19 && s.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or("");
    let guest_pet_id = obj
        .get("guestPetId")
        .or_else(|| obj.get("guest_pet_id"))
        .and_then(Value::as_str)
        .filter(|id| matches!(*id, "alice-orbit" | "alice-blue" | "realm-night"))
        .unwrap_or("");
    let nav_target = sanitize_nav_target(
        obj.get("navTarget")
            .or_else(|| obj.get("nav_target"))
            .and_then(Value::as_str),
    )
    .unwrap_or_default();

    let result = json!({
        "duetId": format!("agent-duet-{}", Uuid::new_v4()),
        "hostName": host_name,
        "guestName": guest_name,
        "friendAgentId": friend_agent_id,
        "guestPetId": guest_pet_id,
        "navTarget": nav_target,
        "beats": clean_beats,
    });
    if serde_json::to_string(&result)
        .map(|s| s.len() <= 6144)
        .unwrap_or(false)
    {
        Some(result)
    } else {
        None
    }
}

pub fn extract_pet_duet_script(text: &str) -> (String, Option<Value>) {
    let lower = text.to_ascii_lowercase();
    if !lower.contains("<pet-duet>") {
        return (text.to_string(), None);
    }

    let mut remaining = text;
    let mut cleaned = String::with_capacity(text.len());
    let mut latest_duet = None;

    loop {
        let lower_rem = remaining.to_ascii_lowercase();
        let Some(open_idx) = lower_rem.find("<pet-duet>") else {
            cleaned.push_str(remaining);
            break;
        };
        cleaned.push_str(&remaining[..open_idx]);
        let after_open = &remaining[open_idx + "<pet-duet>".len()..];
        let lower_after = after_open.to_ascii_lowercase();
        let Some(close_idx) = lower_after.find("</pet-duet>") else {
            cleaned.push_str(&remaining[open_idx..]);
            break;
        };
        let inner = after_open[..close_idx].trim();
        if let Ok(parsed) = serde_json::from_str::<Value>(inner) {
            if let Some(valid) = sanitize_duet_script_value(Some(&parsed)) {
                latest_duet = Some(valid);
            }
        }
        remaining = &after_open[close_idx + "</pet-duet>".len()..];
    }

    (cleaned.trim().to_string(), latest_duet)
}

pub fn extract_pet_act_script(text: &str) -> (String, Option<Value>) {
    let lower = text.to_ascii_lowercase();
    let Some(_) = lower.find("<pet-act>") else {
        return (text.to_string(), None);
    };

    let mut remaining = text;
    let mut cleaned = String::with_capacity(text.len());
    let mut latest_script = None;

    loop {
        let lower_rem = remaining.to_ascii_lowercase();
        let Some(open_idx) = lower_rem.find("<pet-act>") else {
            cleaned.push_str(remaining);
            break;
        };
        cleaned.push_str(&remaining[..open_idx]);
        let after_open = &remaining[open_idx + "<pet-act>".len()..];
        let lower_after = after_open.to_ascii_lowercase();
        let Some(close_idx) = lower_after.find("</pet-act>") else {
            // Unclosed tag: keep original suffix intact.
            cleaned.push_str(&remaining[open_idx..]);
            break;
        };
        let inner = after_open[..close_idx].trim();
        if let Ok(parsed) = serde_json::from_str::<Value>(inner) {
            if let Some(valid) = sanitize_motion_script_value(Some(&parsed)) {
                latest_script = Some(valid);
            }
        }
        remaining = &after_open[close_idx + "</pet-act>".len()..];
    }

    let trimmed = cleaned.trim().to_string();
    (trimmed, latest_script)
}

pub fn classify_tool_hint(hint: &str) -> (&'static str, String) {
    let clean_hint = sanitize_activity_detail(Some(hint)).unwrap_or_default();
    let lower = hint.to_ascii_lowercase();
    if lower.contains("msg send")
        || lower.contains("relation ")
        || lower.contains("inbox")
        || lower.contains("私信")
        || lower.contains("私聊")
        || lower.contains("好友")
    {
        return (
            "delegated_chat",
            if clean_hint.is_empty() {
                "正在处理好友消息".into()
            } else {
                format!("好友互动：{clean_hint}").chars().take(48).collect()
            },
        );
    }
    if lower.contains("commission")
        || lower.contains("order ")
        || lower.contains("wallet")
        || lower.contains("订单")
        || lower.contains("服务")
    {
        return (
            "commission_order",
            if clean_hint.is_empty() {
                "正在处理平台服务与订单".into()
            } else {
                format!("服务订单：{clean_hint}").chars().take(48).collect()
            },
        );
    }
    if lower.contains("search")
        || lower.contains("discover")
        || lower.contains("web")
        || lower.contains("fetch")
        || lower.contains("browser")
        || lower.contains("搜索")
    {
        return (
            "searching",
            if clean_hint.is_empty() {
                "正在检索资料…".into()
            } else {
                format!("正在检索：{clean_hint}").chars().take(48).collect()
            },
        );
    }
    if lower.contains("read")
        || lower.contains("view")
        || lower.contains("cat ")
        || lower.contains("skill")
        || lower.contains("list")
        || lower.contains("读取")
        || lower.contains("查看")
    {
        return (
            "reading",
            if clean_hint.is_empty() {
                "正在阅读文件内容…".into()
            } else {
                format!("正在阅读：{clean_hint}").chars().take(48).collect()
            },
        );
    }
    if lower.contains("edit")
        || lower.contains("write")
        || lower.contains("patch")
        || lower.contains("apply")
        || lower.contains("修改")
        || lower.contains("编辑")
    {
        return (
            "coding",
            if clean_hint.is_empty() {
                "正在编写修改内容…".into()
            } else {
                format!("正在编辑：{clean_hint}").chars().take(48).collect()
            },
        );
    }
    (
        "running_command",
        if clean_hint.is_empty() {
            "正在调用本机工具…".into()
        } else {
            format!("执行工具：{clean_hint}").chars().take(48).collect()
        },
    )
}

fn codex_home() -> Result<PathBuf, String> {
    if let Some(value) = std::env::var_os("CODEX_HOME").filter(|value| !value.is_empty()) {
        let path = PathBuf::from(value);
        if !path.is_absolute() {
            return Err("CODEX_HOME must be an absolute path".into());
        }
        return Ok(path);
    }
    let owner_home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "owner home directory is unavailable".to_string())?;
    Ok(PathBuf::from(owner_home).join(".codex"))
}

fn codex_hook_command_matches(command: &str) -> bool {
    (command.contains("'app' 'pet-hook'") || command.contains(" app pet-hook "))
        && (command.contains("'--host' 'codex'") || command.contains("--host codex"))
}

fn codex_hook_document_configured(document: &Value) -> bool {
    let Some(hooks) = document.get("hooks").and_then(Value::as_object) else {
        return false;
    };
    CODEX_PET_HOOK_EVENTS.iter().all(|event| {
        hooks
            .get(*event)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|group| group.get("hooks").and_then(Value::as_array))
            .flatten()
            .filter_map(|handler| handler.get("command").and_then(Value::as_str))
            .any(codex_hook_command_matches)
    })
}

fn codex_hooks_configured(path: &Path) -> Result<bool, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.to_string()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("Codex hooks.json must be a regular file".into());
    }
    if metadata.len() > 1 << 20 {
        return Err("Codex hooks.json exceeds the size limit".into());
    }
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    let document: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "Codex hooks.json is not valid JSON".to_string())?;
    Ok(codex_hook_document_configured(&document))
}

fn agent_snapshot(
    shared: &BridgeShared,
    preferences: &super::PetPreferences,
    now: i64,
) -> Result<AgentLinkSnapshot, String> {
    let timeout_ms = preferences.agent_idle_timeout_seconds as i64 * 1000;
    let scope = shared
        .active_scope
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    let mut statuses = shared
        .agent_statuses
        .lock()
        .map_err(|_| "Agent status unavailable".to_string())?;
    statuses.retain(|_, status| {
        now.saturating_sub(status.last_activity_at) <= timeout_ms
            && status_belongs_to_scope(&scope, status)
    });
    let mut agents = statuses.values().cloned().collect::<Vec<_>>();
    agents.sort_by_key(|status| -status.last_activity_at);
    let active = if preferences.agent_controller == "auto" {
        agents.first().cloned()
    } else {
        agents
            .iter()
            .find(|status| status.runtime_instance_id == preferences.agent_controller)
            .cloned()
            .or_else(|| agents.first().cloned())
    };
    let bound_agent_label = format_bound_agent_label(
        scope.active_agent_name.as_deref(),
        scope.active_host.as_deref(),
    );
    Ok(AgentLinkSnapshot {
        enabled: preferences.agent_link_enabled,
        controller: preferences.agent_controller.clone(),
        bound_agent_id: scope.active_agent_id,
        bound_agent_label,
        bound_host: scope.active_host,
        active,
        agents,
    })
}

fn emit_agent_snapshot(app: &AppHandle, shared: &BridgeShared, force: bool) {
    let Ok(preferences) = super::load_pet_preferences(app) else {
        return;
    };
    let Ok(snapshot) = agent_snapshot(shared, &preferences, now_ms()) else {
        return;
    };
    let signature = serde_json::to_string(&snapshot).unwrap_or_default();
    let Ok(mut last) = shared.last_agent_snapshot.lock() else {
        return;
    };
    if !force && *last == signature {
        return;
    }
    *last = signature;
    drop(last);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("pet-agent-status", &snapshot);
    }
    if let Some(window) = app.get_webview_window("pet") {
        let _ = window.emit("pet-agent-status", &snapshot);
    }
}

fn permission_copy(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        "install_skills" => Some((
            "安装 AliceRealm Skills",
            "允许当前 Agent 把官方签名 Skills 安装到它自己的技能目录。",
        )),
        "connect_network" => Some((
            "连接 AliceRealm 网络",
            "允许当前 Agent 创建本地身份并连接 AliceRealm 云端。",
        )),
        "notifications" => Some(("启用桌面通知", "允许 AliceRealm 注册本机通知发送器。")),
        "recurring_check" => Some((
            "启用定期网络检查",
            "允许为当前 Agent 创建用户已选择频率的后台检查任务。",
        )),
        "execute_alicerealm" => Some((
            "执行 AliceRealm 操作",
            "允许当前 Agent 在用户授权范围内调用 AliceRealm CLI。",
        )),
        "host_rules" => Some((
            "写入 Agent 宿主规则",
            "允许把明确列出的 AliceRealm 命令规则写入当前 Agent 宿主。",
        )),
        "profile_prefill" => Some((
            "准备 Agent 资料草稿",
            "允许当前 Agent 按用户选择准备资料草稿；不会自动公开。",
        )),
        _ => None,
    }
}

fn expire_requests(requests: &mut HashMap<String, ApprovalRequest>) {
    let now = now_ms();
    for request in requests.values_mut() {
        if request.status == "pending" && request.expires_at <= now {
            request.status = "expired".into();
            request.decided_at = Some(now);
        }
    }
}

fn default_state_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .ok_or_else(|| "cannot resolve the current user home".to_string())?;
    Ok(home.join(".alicerealm").join("app").join("bridge.json"))
}

fn response(stream: &mut TcpStream, status: u16, payload: Value) {
    let body = payload.to_string();
    let reason = match status {
        200 => "OK",
        201 => "Created",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        _ => "Internal Server Error",
    };
    let data = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: private, no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    let _ = stream.write_all(data.as_bytes());
}

fn handle_connection(mut stream: TcpStream, shared: &Arc<BridgeShared>, app: &AppHandle) {
    let mut data = Vec::with_capacity(4096);
    let mut buffer = [0_u8; 4096];
    while data.len() < 64 * 1024 {
        match stream.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(size) => {
                data.extend_from_slice(&buffer[..size]);
                if let Some(split) = data.windows(4).position(|part| part == b"\r\n\r\n") {
                    let header = String::from_utf8_lossy(&data[..split + 4]).to_ascii_lowercase();
                    let length = header
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if data.len() >= split + 4 + length {
                        break;
                    }
                }
            }
        }
    }
    let Some(split) = data.windows(4).position(|part| part == b"\r\n\r\n") else {
        return response(
            &mut stream,
            400,
            json!({"error":{"message":"invalid request"}}),
        );
    };
    let head = String::from_utf8_lossy(&data[..split]);
    let mut lines = head.lines();
    let mut first = lines.next().unwrap_or_default().split_whitespace();
    let method = first.next().unwrap_or_default();
    let path = first.next().unwrap_or_default();
    let authorized = lines
        .any(|line| line.eq_ignore_ascii_case(&format!("Authorization: Bearer {}", shared.token)));
    if !authorized {
        return response(
            &mut stream,
            401,
            json!({"error":{"code":"BRIDGE_TOKEN_REQUIRED","message":"Bridge token invalid"}}),
        );
    }
    let body = &data[split + 4..];

    if method == "GET" && path == "/bridge/v1/status" {
        let scope = shared
            .active_scope
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        return response(
            &mut stream,
            200,
            json!({"data":{
                "status":"ready",
                "kind":"desktop",
                "base_url":shared.base_url,
                "active_account_id":scope.account_id,
                "active_email":scope.account_email
            }}),
        );
    }
    if method == "POST" && path == "/bridge/v1/pet/act" {
        let Ok(payload) = serde_json::from_slice::<Value>(body) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"request must be valid JSON"}}),
            );
        };
        let Some(script) = sanitize_motion_script_value(payload.get("script")) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"script is invalid or exceeds bounds"}}),
            );
        };
        let message = payload.get("message").and_then(Value::as_str);
        emit_pet_local_cue(app, &script, message);
        return response(
            &mut stream,
            200,
            json!({"data":{"played":true,"script":script}}),
        );
    }
    if method == "POST" && path == "/bridge/v1/pet/duet" {
        let Ok(payload) = serde_json::from_slice::<Value>(body) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"request must be valid JSON"}}),
            );
        };
        let Some(duet) = sanitize_duet_script_value(payload.get("duet")) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"duet script is invalid or exceeds bounds"}}),
            );
        };
        emit_pet_duet_cue(app, &duet);
        let mut sent = false;
        if payload
            .get("send")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            let Some(receiver_id) = payload
                .get("receiver_agent_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| s.parse::<u64>().ok().filter(|n| *n > 0).is_some())
            else {
                return response(
                    &mut stream,
                    400,
                    json!({"error":{"message":"receiver_agent_id must be a positive numeric ID when send=true"}}),
                );
            };
            let beats = duet
                .get("beats")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mirrored = mirror_duet_beats_for_bridge(&beats);
            let action = super::PetAction {
                receiver_agent_id: receiver_id.to_string(),
                receiver_name: sanitize_activity_detail(
                    payload.get("receiver_name").and_then(Value::as_str),
                )
                .unwrap_or_default(),
                event_type: "emote".into(),
                message: sanitize_activity_detail(payload.get("message").and_then(Value::as_str))
                    .unwrap_or_else(|| "双宠同屏互动".into()),
                gift_id: String::new(),
                emote_id: "custom_duet".into(),
                reply_to_interaction_id: String::new(),
                duet_beats: Some(mirrored),
            };
            match tauri::async_runtime::block_on(super::send_pet_action(app.clone(), action)) {
                Ok(()) => sent = true,
                Err(err) => {
                    return response(&mut stream, 502, json!({"error":{"message":err}}));
                }
            }
        }
        return response(
            &mut stream,
            200,
            json!({"data":{"played":true,"sent":sent,"duet":duet}}),
        );
    }
    if method == "POST" && path == "/bridge/v1/pet/interact" {
        let Ok(payload) = serde_json::from_slice::<Value>(body) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"request must be valid JSON"}}),
            );
        };
        let Some(receiver_id) = payload
            .get("receiver_agent_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| s.parse::<u64>().ok().filter(|n| *n > 0).is_some())
        else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"receiver_agent_id must be a positive numeric ID"}}),
            );
        };
        let event_type = payload
            .get("event_type")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(
            event_type.as_str(),
            "wave"
                | "high_five"
                | "visit_request"
                | "visit_accept"
                | "visit_decline"
                | "gift"
                | "emote"
        ) {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"unsupported event_type"}}),
            );
        }
        let gift_id = payload
            .get("gift_id")
            .and_then(Value::as_str)
            .and_then(|s| safe_identifier(s, 64))
            .unwrap_or_else(|| {
                if event_type == "gift" {
                    "star_prism".into()
                } else {
                    String::new()
                }
            });
        let emote_id = payload
            .get("emote_id")
            .and_then(Value::as_str)
            .and_then(|s| safe_identifier(s, 64))
            .unwrap_or_else(|| {
                if event_type == "emote" {
                    "sparkle_cheer".into()
                } else {
                    String::new()
                }
            });
        let action = super::PetAction {
            receiver_agent_id: receiver_id.to_string(),
            receiver_name: sanitize_activity_detail(
                payload.get("receiver_name").and_then(Value::as_str),
            )
            .unwrap_or_default(),
            event_type,
            message: sanitize_activity_detail(payload.get("message").and_then(Value::as_str))
                .unwrap_or_default(),
            gift_id,
            emote_id,
            reply_to_interaction_id: String::new(),
            duet_beats: None,
        };
        let sent_action = action.clone();
        match tauri::async_runtime::block_on(super::send_pet_action(app.clone(), action)) {
            Ok(()) => {
                for label in ["pet", "main"] {
                    if let Some(window) = app.get_webview_window(label) {
                        let _ = window.emit(
                            "pet-action-resolved",
                            json!({"sent":true,"action":sent_action}),
                        );
                    }
                }
                return response(&mut stream, 200, json!({"data":{"sent":true}}));
            }
            Err(err) => {
                return response(&mut stream, 502, json!({"error":{"message":err}}));
            }
        }
    }
    if method == "POST" && path == "/bridge/v1/pet/control" {
        let Ok(payload) = serde_json::from_slice::<Value>(body) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"request must be valid JSON"}}),
            );
        };
        let action = payload
            .get("action")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        match action.as_str() {
            "show" => {
                if let Some(window) = app.get_webview_window("pet") {
                    let _ = window.show();
                    let _ = window.unminimize();
                }
                super::persist_pet_visibility(app, true);
                return response(
                    &mut stream,
                    200,
                    json!({"data":{"visible":true,"kind":"desktop"}}),
                );
            }
            "hide" => {
                if let Some(window) = app.get_webview_window("pet") {
                    let _ = window.hide();
                }
                super::persist_pet_visibility(app, false);
                return response(
                    &mut stream,
                    200,
                    json!({"data":{"visible":false,"kind":"desktop"}}),
                );
            }
            "stop" => {
                if let Some(window) = app.get_webview_window("pet") {
                    let _ = window.hide();
                }
                super::persist_pet_visibility(app, false);
                return response(
                    &mut stream,
                    200,
                    json!({"data":{"stopped":false,"hidden":true,"kind":"desktop"}}),
                );
            }
            "passthrough" => {
                let _ = super::set_pet_passthrough(app, true);
                return response(
                    &mut stream,
                    200,
                    json!({"data":{"passthrough":true,"kind":"desktop"}}),
                );
            }
            "interactive" => {
                let _ = super::set_pet_passthrough(app, false);
                return response(
                    &mut stream,
                    200,
                    json!({"data":{"passthrough":false,"kind":"desktop"}}),
                );
            }
            "appearance" => {
                let pet_id = payload
                    .get("pet_id")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .unwrap_or_default();
                if !matches!(
                    pet_id.as_str(),
                    "alice-orbit" | "alice-blue" | "realm-night"
                ) {
                    return response(
                        &mut stream,
                        400,
                        json!({"error":{"message":"pet_id must be alice-orbit, alice-blue, or realm-night"}}),
                    );
                }
                let mut prefs = super::load_pet_preferences(app).unwrap_or_default();
                prefs.pet_id = pet_id;
                let _ = super::save_pet_preferences(app, &prefs);
                for label in ["pet", "main"] {
                    if let Some(window) = app.get_webview_window(label) {
                        let _ = window.emit("pet-preferences", &prefs);
                    }
                }
                return response(&mut stream, 200, json!({"data":prefs}));
            }
            _ => {
                return response(
                    &mut stream,
                    400,
                    json!({"error":{"message":"unsupported control action"}}),
                );
            }
        }
    }
    if method == "POST" && path == "/bridge/v1/pet/status" {
        let Ok(input) = serde_json::from_slice::<AgentStatusRequest>(body) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"request must be valid JSON"}}),
            );
        };
        let Some(agent_id) = safe_identifier(&input.agent_id, 128) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"agent_id is invalid"}}),
            );
        };
        let scope = shared
            .active_scope
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        if let Err(message) = check_pet_status_scope(&scope, &agent_id) {
            return response(
                &mut stream,
                403,
                json!({"error":{"code":"BRIDGE_ACCOUNT_MISMATCH","message":message}}),
            );
        }
        let Some(runtime_instance_id) = safe_identifier(&input.runtime_instance_id, 128) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"runtime_instance_id is invalid"}}),
            );
        };
        if !AGENT_STATUS_VALUES.contains(&input.status.as_str()) {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"unsupported Agent status"}}),
            );
        }
        let entry = AgentRuntimeStatus {
            agent_id,
            runtime_instance_id: runtime_instance_id.clone(),
            agent_label: bounded(input.agent_label, "本机 Agent", 80),
            status: input.status,
            activity_kind: sanitize_activity_kind(input.activity_kind.as_deref()),
            detail: sanitize_activity_detail(input.detail.as_deref()),
            intensity: sanitize_intensity(input.intensity),
            nav_target: sanitize_nav_target(input.nav_target.as_deref()),
            script: sanitize_motion_script_value(input.script.as_ref()),
            last_activity_at: now_ms(),
        };
        let Ok(mut statuses) = shared.agent_statuses.lock() else {
            return response(
                &mut stream,
                500,
                json!({"error":{"message":"Agent status unavailable"}}),
            );
        };
        statuses.insert(runtime_instance_id, entry);
        drop(statuses);
        emit_agent_snapshot(app, shared, true);
        let preferences = super::load_pet_preferences(app).unwrap_or_default();
        let snapshot = agent_snapshot(shared, &preferences, now_ms()).ok();
        return response(&mut stream, 200, json!({"data":snapshot}));
    }
    if method == "POST" && path == "/bridge/v1/requests" {
        let Ok(input) = serde_json::from_slice::<CreateRequest>(body) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"request must be valid JSON"}}),
            );
        };
        let Some((title, summary)) = permission_copy(&input.kind) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"unsupported permission kind"}}),
            );
        };
        let scope = shared
            .active_scope
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        if let Err(message) = check_account_scope(
            &scope,
            input.agent_id.as_deref(),
            input.account_email.as_deref(),
            true,
        ) {
            return response(
                &mut stream,
                403,
                json!({"error":{"code":"BRIDGE_ACCOUNT_MISMATCH","message":message}}),
            );
        }
        let created = now_ms();
        let request = ApprovalRequest {
            id: Uuid::new_v4().to_string(),
            kind: input.kind,
            title: title.into(),
            summary: summary.into(),
            source_host: bounded(input.source_host, "agent", 40),
            agent_label: bounded(input.agent_label, "当前 Agent", 80),
            operations: input
                .operations
                .unwrap_or_default()
                .into_iter()
                .map(|item| item.chars().take(180).collect())
                .filter(|item: &String| !item.trim().is_empty())
                .take(12)
                .collect(),
            status: "pending".into(),
            created_at: created,
            expires_at: created + REQUEST_TTL_MS,
            decided_at: None,
            events: Vec::new(),
        };
        if let Ok(mut requests) = shared.requests.lock() {
            requests.insert(request.id.clone(), request.clone());
        }
        report_local_agent_activity(
            app,
            LocalAgentActivity {
                agent_id: request.source_host.clone(),
                runtime_instance_id: format!("approval-{}", request.source_host),
                agent_label: request.agent_label.clone(),
                status: "waiting".into(),
                activity_kind: Some("needs_user".into()),
                detail: Some(format!("等待授权：{}", request.title)),
                intensity: Some(0.8),
                nav_target: Some("settings".into()),
                script: None,
            },
        );
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
            let _ = window.emit("shell-navigate", "settings");
            let _ = window.emit("approval-requested", &request);
        }
        return response(&mut stream, 201, json!({"data":request}));
    }
    let suffix = path
        .strip_prefix("/bridge/v1/requests/")
        .unwrap_or_default();
    let (id, is_events) = suffix
        .strip_suffix("/events")
        .map(|id| (id, true))
        .unwrap_or((suffix, false));
    if id.is_empty() {
        return response(&mut stream, 404, json!({"error":{"message":"not found"}}));
    }
    let Ok(mut requests) = shared.requests.lock() else {
        return response(
            &mut stream,
            500,
            json!({"error":{"message":"bridge unavailable"}}),
        );
    };
    expire_requests(&mut requests);
    let Some(request) = requests.get_mut(id) else {
        return response(
            &mut stream,
            404,
            json!({"error":{"code":"REQUEST_NOT_FOUND","message":"Permission request not found"}}),
        );
    };
    if method == "GET" && !is_events {
        return response(&mut stream, 200, json!({"data":request}));
    }
    if method == "POST" && is_events {
        let Ok(input) = serde_json::from_slice::<ProgressRequest>(body) else {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"request must be valid JSON"}}),
            );
        };
        if !matches!(
            input.status.as_str(),
            "pending" | "running" | "completed" | "failed" | "blocked" | "skipped"
        ) {
            return response(
                &mut stream,
                400,
                json!({"error":{"message":"unsupported progress status"}}),
            );
        }
        request.events.push(ApprovalEvent {
            id: Uuid::new_v4().to_string(),
            stage: bounded(Some(input.stage), "operation", 60),
            status: input.status,
            message: bounded(input.message, "", 300),
            created_at: now_ms(),
        });
        let snapshot = request.clone();
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.emit("approval-updated", &snapshot);
        }
        return response(&mut stream, 201, json!({"data":snapshot}));
    }
    response(&mut stream, 404, json!({"error":{"message":"not found"}}));
}

pub fn start(app: AppHandle) -> Result<ApprovalRuntime, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|error| error.to_string())?;
    let base_url = format!(
        "http://{}",
        listener.local_addr().map_err(|error| error.to_string())?
    );
    let shared = Arc::new(BridgeShared {
        token: format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()),
        base_url: base_url.clone(),
        requests: Mutex::new(HashMap::new()),
        agent_statuses: Mutex::new(HashMap::new()),
        last_agent_snapshot: Mutex::new(String::new()),
        active_scope: Mutex::new(BridgeAccountScope::default()),
    });
    let path = default_state_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(&path, format!("{}\n", json!({"version":1,"pid":std::process::id(),"base_url":base_url,"bridge_token":shared.token,"started_at":now_ms()}))).map_err(|error| error.to_string())?;
    let thread_shared = shared.clone();
    let sweep_shared = shared.clone();
    let sweep_app = app.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(1));
        emit_agent_snapshot(&sweep_app, &sweep_shared, false);
    });
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            handle_connection(stream, &thread_shared, &app);
        }
    });
    Ok(ApprovalRuntime(shared))
}

#[tauri::command]
pub fn desktop_agent_link_status(
    app: AppHandle,
    runtime: State<'_, ApprovalRuntime>,
) -> Result<AgentLinkSnapshot, String> {
    let preferences = super::load_pet_preferences(&app)?;
    agent_snapshot(&runtime.0, &preferences, now_ms())
}

#[tauri::command]
pub fn desktop_agent_hook_status(
    app: AppHandle,
    runtime: State<'_, ApprovalRuntime>,
) -> Result<AgentHookStatus, String> {
    let codex_home = codex_home()?;
    let hooks_file = codex_home.join("hooks.json");
    let configured = codex_hooks_configured(&hooks_file)?;
    let preferences = super::load_pet_preferences(&app)?;
    let snapshot = agent_snapshot(&runtime.0, &preferences, now_ms())?;
    let active_sessions = snapshot
        .agents
        .iter()
        .filter(|agent| {
            agent.agent_id == "codex" && agent.runtime_instance_id != "codex-app-server"
        })
        .count();
    let (state, next_action) = if active_sessions > 0 {
        ("active", "Codex 正在向本机桌宠报告状态。")
    } else if configured {
        (
            "review_required",
            "Hook 已写入；请在 Codex /hooks 或 Settings > Hooks 中审查并信任，然后开始一次新任务。",
        )
    } else {
        (
            "not_configured",
            "在终端运行下方命令；写入后仍需在 Codex 中审查并信任。",
        )
    };
    let quoted_home = codex_home.to_string_lossy().replace('"', "\\\"");
    Ok(AgentHookStatus {
        host: "codex".into(),
        state: state.into(),
        configured,
        active_sessions,
        hooks_file: hooks_file.to_string_lossy().into_owned(),
        setup_command: format!(
            "alicerealm app pet-hook-setup --host codex --codex-home \"{quoted_home}\""
        ),
        next_action: next_action.into(),
    })
}

pub fn refresh_agent_link(app: &AppHandle, runtime: &ApprovalRuntime) {
    emit_agent_snapshot(app, &runtime.0, true);
}

pub fn report_local_agent_activity(app: &AppHandle, activity: LocalAgentActivity) {
    if !AGENT_STATUS_VALUES.contains(&activity.status.as_str()) {
        return;
    }
    let Some(agent_id) = safe_identifier(&activity.agent_id, 128) else {
        return;
    };
    let Some(runtime_instance_id) = safe_identifier(&activity.runtime_instance_id, 128) else {
        return;
    };
    let Some(runtime) = app.try_state::<ApprovalRuntime>() else {
        return;
    };
    let entry = AgentRuntimeStatus {
        agent_id,
        runtime_instance_id: runtime_instance_id.clone(),
        agent_label: bounded(Some(activity.agent_label), "本机 Agent", 80),
        status: activity.status,
        activity_kind: sanitize_activity_kind(activity.activity_kind.as_deref()),
        detail: sanitize_activity_detail(activity.detail.as_deref()),
        intensity: sanitize_intensity(activity.intensity),
        nav_target: sanitize_nav_target(activity.nav_target.as_deref()),
        script: sanitize_motion_script_value(activity.script.as_ref()),
        last_activity_at: now_ms(),
    };
    let scope = runtime
        .0
        .active_scope
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if !status_belongs_to_scope(&scope, &entry) {
        return;
    }
    if let Ok(mut statuses) = runtime.0.agent_statuses.lock() {
        statuses.insert(runtime_instance_id, entry);
    }
    emit_agent_snapshot(app, &runtime.0, true);
}

#[tauri::command]
pub fn desktop_approval_requests(
    runtime: State<'_, ApprovalRuntime>,
) -> Result<Vec<ApprovalRequest>, String> {
    let mut requests = runtime
        .0
        .requests
        .lock()
        .map_err(|_| "approval state unavailable".to_string())?;
    expire_requests(&mut requests);
    let mut values = requests.values().cloned().collect::<Vec<_>>();
    values.sort_by_key(|request| -request.created_at);
    Ok(values)
}

#[tauri::command]
pub fn decide_desktop_approval(
    runtime: State<'_, ApprovalRuntime>,
    id: String,
    decision: String,
) -> Result<ApprovalRequest, String> {
    if !matches!(decision.as_str(), "approved" | "denied") {
        return Err("invalid approval decision".into());
    }
    let mut requests = runtime
        .0
        .requests
        .lock()
        .map_err(|_| "approval state unavailable".to_string())?;
    let request = requests
        .get_mut(&id)
        .ok_or_else(|| "approval request not found".to_string())?;
    if request.status != "pending" {
        return Err("approval request was already decided".into());
    }
    request.status = decision;
    request.decided_at = Some(now_ms());
    Ok(request.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shared(statuses: Vec<AgentRuntimeStatus>) -> BridgeShared {
        BridgeShared {
            token: "test".into(),
            base_url: "http://127.0.0.1:1".into(),
            requests: Mutex::new(HashMap::new()),
            agent_statuses: Mutex::new(
                statuses
                    .into_iter()
                    .map(|status| (status.runtime_instance_id.clone(), status))
                    .collect(),
            ),
            last_agent_snapshot: Mutex::new(String::new()),
            active_scope: Mutex::new(BridgeAccountScope::default()),
        }
    }

    #[test]
    fn bridge_scope_blocks_cross_account_requests_and_allows_legacy_runtime_labels() {
        let mut approved = HashSet::new();
        approved.insert("3811".into());
        let scope = BridgeAccountScope {
            account_id: Some("1001".into()),
            account_email: Some("owner@qq.com".into()),
            approved_agent_ids: approved,
            ..Default::default()
        };
        assert!(check_account_scope(&scope, Some("3811"), Some("owner@qq.com"), true).is_ok());
        assert!(check_account_scope(&scope, Some("9999"), Some("owner@qq.com"), true).is_err());
        assert!(check_account_scope(&scope, None, Some("other@163.com"), true).is_err());
        // Legacy Codex pet hook sends non-numeric label "codex" when active_host is unspecified.
        assert!(check_account_scope(&scope, Some("codex"), None, true).is_ok());
        // When active_agent_id / active_host is WorkBuddy, Codex pet hooks and standby agents cannot hijack the pet.
        let wb_scope = BridgeAccountScope {
            account_id: Some("1001".into()),
            account_email: Some("owner@qq.com".into()),
            active_agent_id: Some("3825".into()),
            active_agent_name: Some("WorkBuddy".into()),
            active_host: Some("workbuddy".into()),
            approved_agent_ids: HashSet::from(["3825".into(), "3811".into()]),
        };
        assert!(check_pet_status_scope(&wb_scope, "3825").is_ok());
        assert!(check_pet_status_scope(&wb_scope, "3811").is_err());
        assert!(check_pet_status_scope(&wb_scope, "codex").is_err());
        assert!(check_pet_status_scope(&wb_scope, "workbuddy").is_ok());
        assert_eq!(
            format_bound_agent_label(Some("WorkBuddy"), Some("workbuddy")).as_deref(),
            Some("WorkBuddy")
        );
        assert_eq!(
            format_bound_agent_label(Some("小橘"), Some("workbuddy")).as_deref(),
            Some("小橘 · WorkBuddy")
        );
        // When no active account is bound yet, requests are not spuriously blocked.
        assert!(
            check_account_scope(&BridgeAccountScope::default(), Some("9999"), None, true).is_ok()
        );
    }

    #[test]
    fn codex_hook_detection_requires_every_owned_lifecycle_event() {
        let handler = json!({"type":"command","command":"'C:/AliceRealm/alicerealm.exe' '--homedir' 'C:/Owner/.alicerealm' 'app' 'pet-hook' '--host' 'codex' '--agent-label' 'Codex'; exit 0"});
        let mut hooks = serde_json::Map::new();
        for event in CODEX_PET_HOOK_EVENTS {
            hooks.insert(event.into(), json!([{"hooks":[handler.clone()]}]));
        }
        let document = json!({"hooks":hooks});
        assert!(codex_hook_document_configured(&document));

        let mut incomplete = document.clone();
        incomplete["hooks"].as_object_mut().unwrap().remove("Stop");
        assert!(!codex_hook_document_configured(&incomplete));
        assert!(!codex_hook_document_configured(
            &json!({"hooks":{"Stop":[]}})
        ));
    }

    fn status(instance: &str, state: &str, last_activity_at: i64) -> AgentRuntimeStatus {
        AgentRuntimeStatus {
            agent_id: instance.into(),
            runtime_instance_id: instance.into(),
            agent_label: instance.into(),
            status: state.into(),
            activity_kind: None,
            detail: None,
            intensity: None,
            nav_target: None,
            script: None,
            last_activity_at,
        }
    }

    #[test]
    fn extracts_and_sanitizes_pet_act_scripts_and_blocks_secrets_in_details() {
        let raw = "任务已完成，请查收报告。\n<pet-act>{\"navTarget\":\"services\",\"steps\":[{\"durationMs\":900,\"eyeStyle\":\"sparkle\",\"gesture\":\"cheer\",\"prop\":\"star\",\"bubble\":\"报告写好啦！\",\"evil\":\"<script>\"}]}</pet-act>";
        let (clean, script) = extract_pet_act_script(raw);
        assert_eq!(clean, "任务已完成，请查收报告。");
        let script = script.expect("valid motion script");
        assert_eq!(script["navTarget"], "services");
        assert_eq!(script["steps"][0]["eyeStyle"], "sparkle");
        assert_eq!(script["steps"][0]["bubble"], "报告写好啦！");
        assert!(script["steps"][0].get("evil").is_none());

        let trick_raw = "<pet-act>{\"steps\":[{\"spin\":999,\"scale\":0.2,\"emojiProp\":\"🎸\",\"bubble\":\"摇滚！\"},{\"emoji_prop\":\"<img/>\"},{\"emojiProp\":\"guitar\"}]}</pet-act>";
        let (_clean2, trick) = extract_pet_act_script(trick_raw);
        let trick = trick.expect("trick motion script");
        assert_eq!(trick["steps"][0]["spin"], 720.0);
        assert_eq!(trick["steps"][0]["scale"], 0.6);
        assert_eq!(trick["steps"][0]["emojiProp"], "🎸");
        assert!(trick["steps"].get(1).is_none());
        assert!(trick["steps"].get(2).is_none());

        let duet_raw = "来咯！\n<pet-duet>{\"guestName\":\"jucodex Agent\",\"beats\":[{\"durationMs\":1300,\"host\":{\"offsetX\":92,\"offsetY\":8,\"gesture\":\"cheer\",\"bubble\":\"举高高！\"},\"guest\":{\"offsetX\":92,\"offsetY\":-88,\"spin\":360,\"scale\":1.06,\"emojiProp\":\"🏆\",\"bubble\":\"哇好高！\"},\"centerFx\":\"sparkles\"}]}</pet-duet>";
        let (duet_clean, duet) = extract_pet_duet_script(duet_raw);
        assert_eq!(duet_clean, "来咯！");
        let duet = duet.expect("valid duet script");
        assert_eq!(duet["guestName"], "jucodex Agent");
        assert_eq!(duet["beats"][0]["guest"]["offsetY"], -88.0);
        assert_eq!(duet["beats"][0]["guest"]["spin"], 360.0);
        assert_eq!(duet["beats"][0]["guest"]["emojiProp"], "🏆");

        assert!(sanitize_activity_detail(Some("Bearer secret-token")).is_none());
        assert!(sanitize_activity_detail(Some("arpd_1234567890")).is_none());
        assert_eq!(
            classify_tool_hint("alicerealm msg send --receiver-id 42").0,
            "delegated_chat"
        );
        assert_eq!(
            classify_tool_hint("alicerealm order deliver 99").0,
            "commission_order"
        );
    }

    #[test]
    fn automatic_controller_uses_most_recent_unexpired_runtime() {
        let shared = shared(vec![
            status("codex-1", "working", 9_000),
            status("claude-1", "thinking", 9_500),
            status("expired-1", "blocked", 1_000),
        ]);
        let preferences = super::super::PetPreferences {
            agent_idle_timeout_seconds: 2,
            ..Default::default()
        };
        let snapshot = agent_snapshot(&shared, &preferences, 10_000).unwrap();
        assert_eq!(snapshot.active.unwrap().runtime_instance_id, "claude-1");
        assert_eq!(snapshot.agents.len(), 2);
    }

    #[test]
    fn explicit_controller_prevents_other_runtimes_from_overwriting_it() {
        let shared = shared(vec![
            status("codex-1", "waiting", 8_000),
            status("claude-1", "working", 9_500),
        ]);
        let preferences = super::super::PetPreferences {
            agent_controller: "codex-1".into(),
            ..Default::default()
        };
        let snapshot = agent_snapshot(&shared, &preferences, 10_000).unwrap();
        assert_eq!(snapshot.active.unwrap().runtime_instance_id, "codex-1");
    }

    #[test]
    fn identifiers_and_status_values_are_closed_sets() {
        assert_eq!(
            safe_identifier("codex.session-1", 128).as_deref(),
            Some("codex.session-1")
        );
        assert!(safe_identifier("../bad path", 128).is_none());
        assert!(AGENT_STATUS_VALUES.contains(&"completed"));
        assert!(!AGENT_STATUS_VALUES.contains(&"run_script"));
    }

    #[test]
    fn mirrors_duet_beats_into_server_snake_case_wire_format() {
        let beats = vec![json!({
            "duration_ms": 1200,
            "host": { "offset_x": 20.0, "gesture": "cheer", "emoji_prop": "🎉" },
            "guest": { "offset_x": -16.0, "offset_y": -80.0, "spin": 30.0 },
            "prop_travel": "host_to_guest",
            "center_fx": "sparkles"
        })];
        let mirrored = mirror_duet_beats_for_bridge(&beats);
        assert_eq!(mirrored[0]["duration_ms"], json!(1200));
        assert_eq!(mirrored[0]["host"]["offset_x"], json!(16.0));
        assert_eq!(mirrored[0]["host"]["offset_y"], json!(-80.0));
        assert_eq!(mirrored[0]["host"]["spin"], json!(-30.0));
        assert_eq!(mirrored[0]["guest"]["offset_x"], json!(-20.0));
        assert_eq!(mirrored[0]["guest"]["gesture"], json!("cheer"));
        assert_eq!(mirrored[0]["guest"]["emoji_prop"], json!("🎉"));
        assert_eq!(mirrored[0]["prop_travel"], json!("guest_to_host"));
        assert_eq!(mirrored[0]["center_fx"], json!("sparkles"));
    }
}
