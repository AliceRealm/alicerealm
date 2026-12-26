use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicI64, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::{oneshot, Mutex as AsyncMutex},
};
use uuid::Uuid;

use crate::{
    approval_bridge::{self, LocalAgentActivity},
    local_homes::{self, PlatformChatContext, ResolvedChatAdapter},
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UniversalThreadSummary {
    pub id: String,
    pub name: String,
    pub model: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UniversalChatMessage {
    pub id: String,
    pub role: String,
    pub text: String,
    pub status: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UniversalApprovalItem {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub kind: String,
    pub options: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UniversalChatSnapshot {
    pub protocol: String,
    pub host: String,
    pub display_name: String,
    pub status: String,
    pub status_message: String,
    pub binary: Option<String>,
    pub cwd: Option<String>,
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub threads: Vec<UniversalThreadSummary>,
    pub messages: Vec<UniversalChatMessage>,
    pub approvals: Vec<UniversalApprovalItem>,
    pub input_requests: Vec<Value>,
    pub elicitations: Vec<Value>,
    pub turn_diff: Option<String>,
}

impl Default for UniversalChatSnapshot {
    fn default() -> Self {
        Self {
            protocol: "acp".into(),
            host: String::new(),
            display_name: "Agent".into(),
            status: "disconnected".into(),
            status_message: "尚未连接本机 Agent".into(),
            binary: None,
            cwd: None,
            thread_id: None,
            turn_id: None,
            threads: Vec::new(),
            messages: Vec::new(),
            approvals: Vec::new(),
            input_requests: Vec::new(),
            elicitations: Vec::new(),
            turn_diff: None,
        }
    }
}

struct PendingPermission {
    raw_id: Value,
    allow_option_id: String,
}

struct UniversalShared {
    state: Mutex<UniversalChatSnapshot>,
    adapter: Mutex<Option<ResolvedChatAdapter>>,
    platform_ctx: Mutex<PlatformChatContext>,
    cli_session_id: Mutex<Option<String>>,
    stderr_tail: Mutex<String>,
    writer: AsyncMutex<Option<ChildStdin>>,
    start_lock: AsyncMutex<()>,
    child: Mutex<Option<Child>>,
    turn_child: Mutex<Option<Child>>,
    pending: Mutex<HashMap<i64, oneshot::Sender<Result<Value, String>>>>,
    pending_permissions: Mutex<HashMap<String, PendingPermission>>,
    next_id: AtomicI64,
    generation: AtomicU64,
    last_pet_stream_at: AtomicI64,
}

#[derive(Clone)]
pub struct UniversalChatRuntime(Arc<UniversalShared>);

impl UniversalChatRuntime {
    pub fn new() -> Self {
        Self(Arc::new(UniversalShared {
            state: Mutex::new(UniversalChatSnapshot::default()),
            adapter: Mutex::new(None),
            platform_ctx: Mutex::new(PlatformChatContext::default()),
            cli_session_id: Mutex::new(None),
            stderr_tail: Mutex::new(String::new()),
            writer: AsyncMutex::new(None),
            start_lock: AsyncMutex::new(()),
            child: Mutex::new(None),
            turn_child: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            next_id: AtomicI64::new(1),
            generation: AtomicU64::new(0),
            last_pet_stream_at: AtomicI64::new(0),
        }))
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn friendly_adapter_error(raw: &str, display_name: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("initialize_timeout") || lower.contains("session_new_timeout") {
        return format!("连接 {display_name} 超时，请确认 {display_name} 客户端已登录且已打开过一次本地对话后重试");
    }
    if lower.contains("workbuddy_host_unavailable") {
        return "无法连接 WorkBuddy Sidecar，请确认 WorkBuddy 客户端已登录且已打开过一次本地对话后重试".into();
    }
    if lower.contains("workbuddy_host_not_running") {
        return "WorkBuddy 客户端尚未启动，请先打开并登录 WorkBuddy 后点击重试".into();
    }
    if lower.contains("workbuddy_sidecar_not_ready") {
        return "WorkBuddy Sidecar 尚未就绪，请先在 WorkBuddy 客户端中打开一次本地对话后点击重试"
            .into();
    }
    if lower.contains("workbuddy_config_unavailable")
        || lower.contains("workbuddy_home_unavailable")
    {
        return "未找到本机 WorkBuddy 配置目录，请确认已安装并登录 WorkBuddy".into();
    }
    if [
        "workbuddy_cli_not_found",
        "workbuddy_node_not_found",
        "workbuddy_invalid_cli",
        "workbuddy_cli_unavailable",
        "workbuddy_node_unavailable",
        "workbuddy_invalid_node",
    ]
    .iter()
    .any(|code| lower.contains(code))
    {
        return "未找到 WorkBuddy 内置 CLI 或 Node 运行时，请确认 WorkBuddy 安装完整".into();
    }
    if lower.contains("workbuddy_untrusted_socket") {
        return "WorkBuddy 本地通道校验失败，请重启 WorkBuddy 客户端后重试".into();
    }
    if lower.contains("authentication required")
        || lower.contains("please use /login")
        || lower.contains("unauthorized")
        || lower.contains("not logged in")
    {
        return format!(
            "{display_name} 登录态已失效，请先在本机 {display_name} 客户端中重新登录后重试"
        );
    }
    if lower.contains("workbuddy_agent_rejected") {
        return "WorkBuddy 拒绝或中止了本次对话（常见原因：WorkBuddy 登录态已过期、配额不足或请求异常），请检查本机 WorkBuddy 客户端登录状态后重试".into();
    }
    if lower.contains("workbuddy_busy") {
        return "WorkBuddy 当前正在处理其他任务，请稍候重试".into();
    }
    if lower.contains("workbuddy_response_missing") || lower.contains("workbuddy_invalid_response")
    {
        return "WorkBuddy 连接中断或未返回有效响应，请检查本机 WorkBuddy 客户端状态后点「重新连接」".into();
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return format!("{display_name} 连接失败，请确认本机客户端已启动后重试");
    }
    format!("{display_name} 连接异常：{trimmed}")
}

fn snapshot(shared: &Arc<UniversalShared>) -> UniversalChatSnapshot {
    shared
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

fn emit_snapshot(app: &AppHandle, shared: &Arc<UniversalShared>) {
    let snap = snapshot(shared);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("universal-agent-runtime", snap);
    }
}

fn universal_runtime_instance_id(host: &str) -> String {
    let host_slug: String = if host.trim().is_empty() {
        "agent".into()
    } else {
        host.chars()
            .filter(|ch| ch.is_ascii_alphanumeric() || "-_".contains(*ch))
            .collect()
    };
    format!(
        "universal-{}",
        if host_slug.is_empty() {
            "agent"
        } else {
            &host_slug
        }
    )
}

fn remove_universal_pet_activity(app: &AppHandle, shared: &Arc<UniversalShared>) {
    let host = shared
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .host
        .clone();
    approval_bridge::remove_local_agent_activity(app, &universal_runtime_instance_id(&host));
}

fn emit_universal_pet_activity(
    app: &AppHandle,
    shared: &Arc<UniversalShared>,
    status: &str,
    activity_kind: Option<&str>,
    detail: Option<String>,
    intensity: Option<f32>,
    script: Option<Value>,
) {
    let (host, display_name) = {
        let state = shared
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        (state.host.clone(), state.display_name.clone())
    };
    let ctx = shared
        .platform_ctx
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    let agent_id = ctx
        .agent_id
        .filter(|s| !s.trim().is_empty())
        .or_else(|| (!host.trim().is_empty()).then_some(host.clone()))
        .unwrap_or_else(|| "universal-agent".into());
    let label = approval_bridge::format_bound_agent_label(
        ctx.agent_name.as_deref(),
        Some(if display_name.trim().is_empty() {
            &host
        } else {
            &display_name
        }),
    )
    .unwrap_or_else(|| display_name.clone());
    approval_bridge::report_local_agent_activity(
        app,
        LocalAgentActivity {
            agent_id,
            runtime_instance_id: universal_runtime_instance_id(&host),
            agent_label: label,
            status: status.into(),
            activity_kind: activity_kind.map(str::to_string),
            detail,
            intensity,
            nav_target: Some("agent".into()),
            script,
        },
    );
}

fn resolve_workdir(
    requested: Option<&str>,
    adapter: &ResolvedChatAdapter,
) -> Result<String, String> {
    let candidate = requested
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(PathBuf::from)
        .or_else(|| adapter.workdir.as_deref().map(PathBuf::from))
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(PathBuf::from)
        })
        .ok_or_else(|| "无法确定本机工作目录".to_string())?;
    if !candidate.is_dir() {
        return Err(format!("工作目录不存在：{}", candidate.display()));
    }
    let canonical = std::fs::canonicalize(&candidate).unwrap_or(candidate);
    let text = canonical.to_string_lossy().to_string();
    Ok(if cfg!(windows) {
        text.trim_start_matches(r"\\?\").to_string()
    } else {
        text
    })
}

fn configure_no_window(command: &mut Command) {
    #[cfg(windows)]
    {
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

async fn write_frame(shared: &Arc<UniversalShared>, value: &Value) -> Result<(), String> {
    let mut line = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    line.push(b'\n');
    let mut guard = shared.writer.lock().await;
    let Some(stdin) = guard.as_mut() else {
        return Err("Agent 对话进程尚未连接".into());
    };
    stdin
        .write_all(&line)
        .await
        .map_err(|error| format!("写入 Agent 进程失败：{error}"))?;
    stdin
        .flush()
        .await
        .map_err(|error| format!("刷新 Agent 进程管道失败：{error}"))
}

async fn call_acp(
    shared: &Arc<UniversalShared>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let id = shared.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = oneshot::channel();
    shared
        .pending
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(id, tx);
    let frame = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    if let Err(err) = write_frame(shared, &frame).await {
        shared
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&id);
        return Err(err);
    }
    rx.await
        .map_err(|_| "Agent 进程在响应前已退出".to_string())?
}

fn extract_acp_text_chunk(params: &Value) -> Option<String> {
    let update = params.get("update")?;
    let kind = update.get("sessionUpdate").and_then(Value::as_str)?;
    if kind != "agent_message_chunk" {
        return None;
    }
    let content = update.get("content")?;
    if content.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    content
        .get("text")
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn finalize_assistant_turn(
    state: &mut UniversalChatSnapshot,
    display_name: &str,
    outcome: Result<&Value, &str>,
) -> (Option<Value>, Option<Value>) {
    state.turn_id = None;
    state.approvals.clear();
    let mut extracted_script = None;
    let mut extracted_duet = None;
    let ensure_last_assistant = |messages: &mut Vec<UniversalChatMessage>| -> usize {
        if let Some(idx) = messages.iter().rposition(|msg| msg.role == "assistant") {
            idx
        } else {
            messages.push(UniversalChatMessage {
                id: format!("assistant-{}", now_ms()),
                role: "assistant".into(),
                text: String::new(),
                status: None,
            });
            messages.len() - 1
        }
    };
    match outcome {
        Ok(val) => {
            let embedded_error = val
                .get("error")
                .and_then(|e| e.get("message").or(Some(e)))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(err_text) = embedded_error {
                let friendly = friendly_adapter_error(err_text, display_name);
                let idx = ensure_last_assistant(&mut state.messages);
                let last = &mut state.messages[idx];
                if last.text.trim().is_empty() {
                    last.text = friendly.clone();
                } else {
                    last.text.push_str(&format!("\n\n[{friendly}]"));
                }
                last.status = Some("error".into());
                if state.status != "disconnected" {
                    state.status = "error".into();
                    state.status_message = friendly;
                }
                return (None, None);
            }
            let stop_reason = val.get("stopReason").and_then(Value::as_str);
            if let Some(last) = state
                .messages
                .iter_mut()
                .rev()
                .find(|msg| msg.role == "assistant")
            {
                let (act_clean, script) = approval_bridge::extract_pet_act_script(&last.text);
                let (clean_text, duet) = approval_bridge::extract_pet_duet_script(&act_clean);
                if script.is_some() || duet.is_some() {
                    last.text = clean_text;
                }
                if script.is_some() {
                    extracted_script = script;
                }
                if duet.is_some() {
                    extracted_duet = duet;
                }
                if last.text.trim().is_empty() {
                    if stop_reason == Some("cancelled") {
                        last.text = "当前对话已取消。".into();
                        last.status = Some("completed".into());
                        if state.status != "disconnected" {
                            state.status = "ready".into();
                            state.status_message = format!("{display_name} 已连接");
                        }
                    } else {
                        last.text = format!(
                            "{display_name} 未返回文本回复（常见原因：客户端登录态已失效、工具执行中止或配额受限），请检查本机 {display_name} 客户端状态后重试。"
                        );
                        last.status = Some("error".into());
                        if state.status != "disconnected" {
                            state.status = "error".into();
                            state.status_message =
                                format!("{display_name} 未返回回复，请检查本机客户端登录状态");
                        }
                    }
                    return (extracted_script, extracted_duet);
                }
                last.status = Some("completed".into());
            }
            if state.status != "disconnected" {
                state.status = "ready".into();
                state.status_message = format!("{display_name} 已连接");
            }
        }
        Err(err) => {
            let friendly = friendly_adapter_error(err, display_name);
            let idx = ensure_last_assistant(&mut state.messages);
            let last = &mut state.messages[idx];
            if last.text.trim().is_empty() {
                last.text = friendly.clone();
            } else {
                last.text.push_str(&format!("\n\n[{friendly}]"));
            }
            last.status = Some("error".into());
            if state.status != "disconnected" {
                state.status = "error".into();
                state.status_message = friendly;
            }
        }
    }
    (extracted_script, extracted_duet)
}

fn append_assistant_delta(shared: &Arc<UniversalShared>, delta: &str) {
    if delta.is_empty() {
        return;
    }
    let mut state = shared
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(last) = state
        .messages
        .iter_mut()
        .rev()
        .find(|msg| msg.role == "assistant")
    {
        last.text.push_str(delta);
        last.status = Some("streaming".into());
    } else {
        state.messages.push(UniversalChatMessage {
            id: format!("assistant-{}", now_ms()),
            role: "assistant".into(),
            text: delta.to_string(),
            status: Some("streaming".into()),
        });
    }
    state.status = "thinking".into();
    state.status_message = format!("{} 正在回复", state.display_name);
}

fn handle_acp_incoming(app: &AppHandle, shared: &Arc<UniversalShared>, line: &str) {
    let Ok(msg) = serde_json::from_str::<Value>(line) else {
        return;
    };
    if let Some(method) = msg.get("method").and_then(Value::as_str) {
        let has_id = msg.get("id").is_some_and(|id| !id.is_null());
        if has_id && method == "session/request_permission" {
            let raw_id = msg.get("id").cloned().unwrap_or(Value::Null);
            let params = msg.get("params").cloned().unwrap_or(Value::Null);
            let mut options = Vec::new();
            let mut allow_option_id = "allow_once".to_string();
            if let Some(arr) = params.get("options").and_then(Value::as_array) {
                for opt in arr {
                    let opt_id = opt
                        .get("optionId")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let label = opt.get("name").and_then(Value::as_str).unwrap_or(opt_id);
                    if !label.is_empty() {
                        options.push(label.to_string());
                    }
                    let kind = opt.get("kind").and_then(Value::as_str).unwrap_or_default();
                    if kind.contains("allow") && !opt_id.is_empty() {
                        allow_option_id = opt_id.to_string();
                    }
                }
            }
            let title = params
                .get("toolCall")
                .and_then(|tc| tc.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("请求执行权限")
                .to_string();
            let summary = params
                .get("toolCall")
                .and_then(|tc| tc.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("Agent 需要你的确认后继续")
                .to_string();
            let approval_id = Uuid::new_v4().to_string();
            shared
                .pending_permissions
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .insert(
                    approval_id.clone(),
                    PendingPermission {
                        raw_id,
                        allow_option_id,
                    },
                );
            {
                let mut state = shared
                    .state
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                state.approvals.push(UniversalApprovalItem {
                    id: approval_id,
                    title,
                    summary,
                    kind: "permission".into(),
                    options,
                });
                state.status = "waiting".into();
                state.status_message = format!("{} 等待你的确认", state.display_name);
            }
            emit_snapshot(app, shared);
            emit_universal_pet_activity(
                app,
                shared,
                "waiting",
                Some("needs_user"),
                Some("等待你确认操作权限".into()),
                Some(0.8),
                None,
            );
            return;
        }
        if !has_id && method == "session/update" {
            if let Some(params) = msg.get("params") {
                if let Some(chunk) = extract_acp_text_chunk(params) {
                    append_assistant_delta(shared, &chunk);
                    emit_snapshot(app, shared);
                    let now = now_ms();
                    let prev = shared.last_pet_stream_at.load(Ordering::Relaxed);
                    if now.saturating_sub(prev) >= 320 {
                        shared.last_pet_stream_at.store(now, Ordering::Relaxed);
                        let intensity =
                            (0.45 + (chunk.chars().count() as f32 / 60.0)).clamp(0.45, 0.98);
                        emit_universal_pet_activity(
                            app,
                            shared,
                            "thinking",
                            Some("streaming_reply"),
                            Some("正在生成回复…".into()),
                            Some(intensity),
                            None,
                        );
                    }
                } else if let Some(kind) = params
                    .get("update")
                    .and_then(|u| u.get("sessionUpdate"))
                    .and_then(Value::as_str)
                {
                    if kind == "tool_call" || kind == "tool_call_update" {
                        let raw_hint = params
                            .get("update")
                            .and_then(|u| {
                                u.get("title")
                                    .and_then(Value::as_str)
                                    .or_else(|| u.get("kind").and_then(Value::as_str))
                            })
                            .unwrap_or_default();
                        let (pet_kind, pet_detail) = approval_bridge::classify_tool_hint(raw_hint);
                        let tool_title = params
                            .get("update")
                            .and_then(|u| u.get("title"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(|s| {
                                if s.chars().count() > 40 {
                                    format!("{}…", s.chars().take(40).collect::<String>())
                                } else {
                                    s.to_string()
                                }
                            });
                        let mut should_report_pet = false;
                        let mut state = shared
                            .state
                            .lock()
                            .unwrap_or_else(|error| error.into_inner());
                        if state.turn_id.is_some() && state.status != "waiting" {
                            state.status = "working".into();
                            state.status_message = match tool_title {
                                Some(title) => {
                                    format!("{} 正在执行工具：{title}", state.display_name)
                                }
                                None => format!("{} 正在执行工具…", state.display_name),
                            };
                            should_report_pet = true;
                        }
                        drop(state);
                        emit_snapshot(app, shared);
                        if should_report_pet {
                            emit_universal_pet_activity(
                                app,
                                shared,
                                "working",
                                Some(pet_kind),
                                Some(pet_detail),
                                Some(0.75),
                                None,
                            );
                        }
                    } else if kind == "agent_thought_chunk" {
                        let mut should_report_pet = false;
                        let mut state = shared
                            .state
                            .lock()
                            .unwrap_or_else(|error| error.into_inner());
                        if state.turn_id.is_some() && state.status != "waiting" {
                            state.status = "thinking".into();
                            state.status_message = format!("{} 正在思考…", state.display_name);
                            should_report_pet = true;
                        }
                        drop(state);
                        emit_snapshot(app, shared);
                        if should_report_pet {
                            let now = now_ms();
                            let prev = shared.last_pet_stream_at.load(Ordering::Relaxed);
                            if now.saturating_sub(prev) >= 400 {
                                shared.last_pet_stream_at.store(now, Ordering::Relaxed);
                                emit_universal_pet_activity(
                                    app,
                                    shared,
                                    "thinking",
                                    Some("planning"),
                                    Some("正在推演思考…".into()),
                                    Some(0.6),
                                    None,
                                );
                            }
                        }
                    }
                }
            }
        }
        return;
    }

    if let Some(id) = msg.get("id").and_then(Value::as_i64) {
        let sender = shared
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&id);
        if let Some(tx) = sender {
            if let Some(err) = msg.get("error").filter(|v| !v.is_null()) {
                let text = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("rpc_error")
                    .to_string();
                let _ = tx.send(Err(text));
            } else {
                let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
            }
        }
    }
}

fn parse_cli_turn_line(line: &str) -> (Option<String>, Option<String>) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return (Some(format!("{line}\n")), None);
    };
    let session_id = val
        .get("session_id")
        .or_else(|| val.get("sessionId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    if val.get("type").and_then(Value::as_str) == Some("assistant") {
        if let Some(content) = val
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(Value::as_array)
        {
            let mut text = String::new();
            for item in content {
                if item.get("type").and_then(Value::as_str) == Some("text") {
                    if let Some(part) = item.get("text").and_then(Value::as_str) {
                        text.push_str(part);
                    }
                }
            }
            if !text.is_empty() {
                return (Some(text), session_id);
            }
        }
        return (None, session_id);
    }
    if val.get("type").and_then(Value::as_str) == Some("content_block_delta") {
        if let Some(delta) = val
            .get("delta")
            .and_then(|d| d.get("text"))
            .and_then(Value::as_str)
        {
            return (Some(delta.to_string()), session_id);
        }
    }
    if val.get("type").and_then(Value::as_str) == Some("result") {
        // Result frames often duplicate streamed assistant text; return session_id only unless empty.
        return (None, session_id);
    }
    if let Some(text) = val.get("text").and_then(Value::as_str) {
        return (Some(text.to_string()), session_id);
    }
    (None, session_id)
}

fn fail_all_pending(shared: &Arc<UniversalShared>, reason: &str) {
    let waiters: Vec<_> = shared
        .pending
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .drain()
        .collect();
    for (_, tx) in waiters {
        let _ = tx.send(Err(reason.to_string()));
    }
    shared
        .pending_permissions
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clear();
}

pub fn stop_now(app: &AppHandle) {
    let Some(runtime) = app.try_state::<UniversalChatRuntime>() else {
        return;
    };
    if let Ok(mut child) = runtime.0.child.lock() {
        if let Some(mut child) = child.take() {
            let _ = child.start_kill();
        }
    }
    if let Ok(mut child) = runtime.0.turn_child.lock() {
        if let Some(mut child) = child.take() {
            let _ = child.start_kill();
        }
    };
}

async fn stop_internal(app: &AppHandle, shared: &Arc<UniversalShared>) {
    shared.generation.fetch_add(1, Ordering::SeqCst);
    {
        let mut writer = shared.writer.lock().await;
        // Dropping stdin signals EOF to WorkBuddy ACP bridge so it cleans up its Sidecar runtime.
        *writer = None;
    }
    if let Some(mut child) = shared
        .turn_child
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take()
    {
        let _ = child.start_kill();
    }
    let taken_child = shared
        .child
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take();
    if let Some(mut child) = taken_child {
        let is_workbuddy = shared
            .adapter
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .is_some_and(|a| a.host == "workbuddy");
        if is_workbuddy {
            let wait_res =
                tokio::time::timeout(std::time::Duration::from_millis(1200), child.wait()).await;
            if wait_res.is_err() {
                let _ = child.start_kill();
            }
        } else {
            let _ = child.start_kill();
        }
    }
    fail_all_pending(shared, "stopped");
    *shared
        .cli_session_id
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = None;
    {
        let mut state = shared
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.status = "disconnected".into();
        state.status_message = "已断开本机 Agent 连接".into();
        state.turn_id = None;
        state.thread_id = None;
        state.approvals.clear();
    }
    remove_universal_pet_activity(app, shared);
    emit_snapshot(app, shared);
}

async fn start_acp_session(
    app: AppHandle,
    shared: Arc<UniversalShared>,
    adapter: ResolvedChatAdapter,
    cwd: String,
) -> Result<UniversalChatSnapshot, String> {
    let gen = shared.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let exe = adapter
        .command
        .first()
        .cloned()
        .ok_or_else(|| "聊天适配器缺少可执行文件路径".to_string())?;
    let ctx = shared
        .platform_ctx
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    let mut cmd = Command::new(&exe);
    if adapter.command.len() > 1 {
        cmd.args(&adapter.command[1..]);
    }
    local_homes::apply_alicerealm_env(&mut cmd, &ctx);
    cmd.current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_no_window(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|error| friendly_adapter_error(&error.to_string(), &adapter.display_name))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法打开 Agent 进程标准输入".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法打开 Agent 进程标准输出".to_string())?;
    let stderr = child.stderr.take();

    *shared.writer.lock().await = Some(stdin);
    *shared
        .child
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(child);
    *shared
        .stderr_tail
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = String::new();

    let stderr_handle = stderr.map(|stderr_pipe| {
        let stderr_shared = shared.clone();
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr_pipe).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let mut tail = stderr_shared
                    .stderr_tail
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                if tail.len() > 2048 {
                    tail.clear();
                }
                if !tail.is_empty() {
                    tail.push('\n');
                }
                tail.push_str(&line);
            }
        })
    });

    let reader_shared = shared.clone();
    let reader_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if reader_shared.generation.load(Ordering::SeqCst) != gen {
                return;
            }
            handle_acp_incoming(&reader_app, &reader_shared, &line);
        }
        if reader_shared.generation.load(Ordering::SeqCst) != gen {
            return;
        }
        if let Some(handle) = stderr_handle {
            let _ = tokio::time::timeout(std::time::Duration::from_millis(250), handle).await;
        }
        if reader_shared.generation.load(Ordering::SeqCst) != gen {
            return;
        }
        let stderr_msg = reader_shared
            .stderr_tail
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        fail_all_pending(
            &reader_shared,
            if stderr_msg.is_empty() {
                "agent_process_exited"
            } else {
                &stderr_msg
            },
        );
        let mut should_emit = false;
        {
            let mut state = reader_shared
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if state.status != "disconnected" {
                let display = state.display_name.clone();
                state.status = "error".into();
                state.status_message = friendly_adapter_error(&stderr_msg, &display);
                state.turn_id = None;
                should_emit = true;
            }
        }
        if should_emit {
            emit_snapshot(&reader_app, &reader_shared);
            emit_universal_pet_activity(
                &reader_app,
                &reader_shared,
                "blocked",
                Some("error"),
                Some("本机客户端连接已断开".into()),
                Some(0.6),
                None,
            );
        }
    });

    let init_res = match tokio::time::timeout(
        std::time::Duration::from_secs(15),
        call_acp(
            &shared,
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": { "name": "alicerealm-desktop", "version": "1" }
            }),
        ),
    )
    .await
    {
        Ok(res) => res,
        Err(_) => Err("initialize_timeout".into()),
    };
    if let Err(err) = init_res {
        let friendly = friendly_adapter_error(&err, &adapter.display_name);
        stop_internal(&app, &shared).await;
        {
            let mut state = shared
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.status = "error".into();
            state.status_message = friendly.clone();
        }
        emit_snapshot(&app, &shared);
        emit_universal_pet_activity(
            &app,
            &shared,
            "blocked",
            Some("error"),
            Some(if friendly.contains("连接异常：") {
                format!("{} 初始化失败，请查看 Agent 对话", adapter.display_name)
            } else {
                friendly
            }),
            Some(0.6),
            None,
        );
        return Ok(snapshot(&shared));
    }

    let session_res = match tokio::time::timeout(
        std::time::Duration::from_secs(45),
        call_acp(
            &shared,
            "session/new",
            json!({
                "cwd": cwd,
                "mcpServers": []
            }),
        ),
    )
    .await
    {
        Ok(res) => res,
        Err(_) => Err("session_new_timeout".into()),
    };
    match session_res {
        Ok(result) => {
            let session_id = result
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("session-1")
                .to_string();
            {
                let mut state = shared
                    .state
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                state.status = "ready".into();
                state.status_message = format!("{} 已连接", adapter.display_name);
                state.thread_id = Some(session_id.clone());
                state.turn_id = None;
                state.messages.clear();
                state.approvals.clear();
                state.threads = vec![UniversalThreadSummary {
                    id: session_id,
                    name: format!("{} 当前会话", adapter.display_name),
                    model: Some(adapter.display_name.clone()),
                }];
            }
            emit_snapshot(&app, &shared);
            emit_universal_pet_activity(
                &app,
                &shared,
                "resting",
                Some("resting"),
                Some("已连接就绪，随时待命".into()),
                Some(0.35),
                None,
            );
            Ok(snapshot(&shared))
        }
        Err(err) => {
            let friendly = friendly_adapter_error(&err, &adapter.display_name);
            stop_internal(&app, &shared).await;
            {
                let mut state = shared
                    .state
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                state.status = "error".into();
                state.status_message = friendly;
            }
            emit_snapshot(&app, &shared);
            emit_universal_pet_activity(
                &app,
                &shared,
                "blocked",
                Some("error"),
                Some("等待本机客户端就绪".into()),
                Some(0.6),
                None,
            );
            Ok(snapshot(&shared))
        }
    }
}

#[tauri::command]
pub async fn universal_agent_status(
    runtime: State<'_, UniversalChatRuntime>,
) -> Result<UniversalChatSnapshot, String> {
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn universal_agent_start(
    app: AppHandle,
    runtime: State<'_, UniversalChatRuntime>,
    host: String,
    home: Option<String>,
    cwd: Option<String>,
    agent_id: Option<String>,
    agent_name: Option<String>,
) -> Result<UniversalChatSnapshot, String> {
    let shared = runtime.0.clone();
    let _start_guard = shared.start_lock.lock().await;

    let home_path = home
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(Path::new);
    let adapter =
        local_homes::resolve_chat_adapter_for_home(home_path, &host).ok_or_else(|| {
            format!(
                "未找到适用于 {host} 的本地聊天适配器（请确认已安装 CLI 或配置 chat-adapter.json）"
            )
        })?;
    if adapter.protocol == "codex-app-server" {
        return Err("Codex 请使用内置 codex app-server 运行时".into());
    }
    let workdir = resolve_workdir(cwd.as_deref(), &adapter)?;
    let ctx = local_homes::build_platform_context(
        &adapter.host,
        home_path,
        agent_id.as_deref(),
        agent_name.as_deref(),
        Some(&adapter),
    );

    // Preserve a healthy connected session for the same host, workdir, and Agent identity.
    {
        let current = snapshot(&shared);
        let current_ctx = shared
            .platform_ctx
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let child_alive = shared
            .child
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)));
        if current.status == "ready"
            && current.thread_id.is_some()
            && current.host == adapter.host
            && current.cwd.as_deref() == Some(workdir.as_str())
            && current_ctx.home == ctx.home
            && current_ctx.agent_id == ctx.agent_id
            && (adapter.protocol == "cli-turn" || child_alive)
        {
            emit_universal_pet_activity(
                &app,
                &shared,
                "resting",
                Some("resting"),
                Some("已连接就绪，随时待命".into()),
                Some(0.35),
                None,
            );
            return Ok(current);
        }
    }

    stop_internal(&app, &shared).await;
    *shared
        .adapter
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(adapter.clone());
    *shared
        .platform_ctx
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = ctx;
    {
        let mut state = shared
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.protocol = adapter.protocol.clone();
        state.host = adapter.host.clone();
        state.display_name = adapter.display_name.clone();
        state.binary = adapter.command.first().cloned();
        state.cwd = Some(workdir.clone());
        state.status = "starting".into();
        state.status_message = format!("正在连接 {}", adapter.display_name);
        state.messages.clear();
        state.approvals.clear();
        state.turn_id = None;
        state.thread_id = None;
    }
    emit_snapshot(&app, &shared);
    emit_universal_pet_activity(
        &app,
        &shared,
        "thinking",
        Some("planning"),
        Some(format!("正在连接 {}…", adapter.display_name)),
        Some(0.5),
        None,
    );

    if adapter.protocol == "cli-turn" {
        let session_id = format!("cli-{}", Uuid::new_v4().simple());
        {
            let mut state = shared
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.status = "ready".into();
            state.status_message = format!("{} 已就绪", adapter.display_name);
            state.thread_id = Some(session_id.clone());
            state.threads = vec![UniversalThreadSummary {
                id: session_id,
                name: format!("{} 当前会话", adapter.display_name),
                model: Some(adapter.display_name.clone()),
            }];
        }
        emit_snapshot(&app, &shared);
        emit_universal_pet_activity(
            &app,
            &shared,
            "resting",
            Some("resting"),
            Some("已连接就绪，随时待命".into()),
            Some(0.35),
            None,
        );
        return Ok(snapshot(&shared));
    }

    start_acp_session(app, shared.clone(), adapter, workdir).await
}

#[tauri::command]
pub async fn universal_agent_stop(
    app: AppHandle,
    runtime: State<'_, UniversalChatRuntime>,
) -> Result<UniversalChatSnapshot, String> {
    stop_internal(&app, &runtime.0).await;
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn universal_agent_new_session(
    app: AppHandle,
    runtime: State<'_, UniversalChatRuntime>,
    cwd: Option<String>,
) -> Result<UniversalChatSnapshot, String> {
    let _start_guard = runtime.0.start_lock.lock().await;
    let adapter = runtime
        .0
        .adapter
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
        .ok_or_else(|| "尚未选择本地 Agent 适配器".to_string())?;
    let host = adapter.host.clone();
    let current_cwd = cwd.or_else(|| snapshot(&runtime.0).cwd);
    stop_internal(&app, &runtime.0).await;
    let workdir = resolve_workdir(current_cwd.as_deref(), &adapter)?;
    *runtime
        .0
        .adapter
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(adapter.clone());
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.protocol = adapter.protocol.clone();
        state.host = host;
        state.display_name = adapter.display_name.clone();
        state.binary = adapter.command.first().cloned();
        state.cwd = Some(workdir.clone());
        state.status = "starting".into();
        state.status_message = format!("正在创建 {} 新会话", adapter.display_name);
        state.messages.clear();
        state.approvals.clear();
    }
    emit_snapshot(&app, &runtime.0);

    if adapter.protocol == "cli-turn" {
        let session_id = format!("cli-{}", Uuid::new_v4().simple());
        {
            let mut state = runtime
                .0
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.status = "ready".into();
            state.status_message = format!("{} 已就绪", adapter.display_name);
            state.thread_id = Some(session_id.clone());
            state.threads = vec![UniversalThreadSummary {
                id: session_id,
                name: format!("{} 当前会话", adapter.display_name),
                model: Some(adapter.display_name.clone()),
            }];
        }
        emit_snapshot(&app, &runtime.0);
        return Ok(snapshot(&runtime.0));
    }

    start_acp_session(app, runtime.0.clone(), adapter, workdir).await
}

fn should_inject_platform_context(messages: &[UniversalChatMessage]) -> bool {
    !messages.iter().any(|m| {
        m.role == "assistant"
            && m.status.as_deref() == Some("completed")
            && !m.text.trim().is_empty()
    })
}

#[tauri::command]
pub async fn universal_agent_send_message(
    app: AppHandle,
    runtime: State<'_, UniversalChatRuntime>,
    message: String,
    cwd: Option<String>,
) -> Result<UniversalChatSnapshot, String> {
    let text = message.trim().to_string();
    if text.is_empty() {
        return Err("消息不能为空".into());
    }
    let shared = runtime.0.clone();
    let mut adapter = shared
        .adapter
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
        .ok_or_else(|| "Agent 尚未连接".to_string())?;
    let ctx = shared
        .platform_ctx
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    if adapter.protocol == "cli-turn" && !local_homes::agent_paths::refresh(&mut adapter.command) {
        return Err(format!(
            "未找到 {} 的启动程序，请检查安装位置后重连",
            adapter.display_name
        ));
    }
    let turn_id = Uuid::new_v4().to_string();
    let session_id = snapshot(&shared)
        .thread_id
        .ok_or_else(|| "会话尚未就绪".to_string())?;

    let is_first_completed_turn = {
        let mut state = shared
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if state.turn_id.is_some() {
            return Err("当前 Agent 正在处理上一条任务".into());
        }
        let inject = should_inject_platform_context(&state.messages);
        state.messages.push(UniversalChatMessage {
            id: format!("user-{}", now_ms()),
            role: "user".into(),
            text: text.clone(),
            status: None,
        });
        state.messages.push(UniversalChatMessage {
            id: format!("assistant-{}", now_ms() + 1),
            role: "assistant".into(),
            text: String::new(),
            status: Some("streaming".into()),
        });
        state.turn_id = Some(turn_id.clone());
        state.status = "working".into();
        state.status_message = format!("{} 正在执行", adapter.display_name);
        inject
    };
    emit_snapshot(&app, &shared);
    let (initial_kind, initial_detail) = approval_bridge::classify_tool_hint(&text);
    let start_kind = if matches!(
        initial_kind,
        "delegated_chat" | "commission_order" | "searching"
    ) {
        initial_kind
    } else {
        "planning"
    };
    emit_universal_pet_activity(
        &app,
        &shared,
        "thinking",
        Some(start_kind),
        Some(if start_kind == "planning" {
            "正在理解你的指令…".into()
        } else {
            initial_detail
        }),
        Some(0.65),
        None,
    );

    let outbound_prompt = if is_first_completed_turn {
        local_homes::wrap_first_turn_prompt(&text, &ctx)
    } else {
        text.clone()
    };

    if adapter.protocol == "acp" {
        let task_app = app.clone();
        let task_shared = shared.clone();
        let display_name = adapter.display_name.clone();
        tauri::async_runtime::spawn(async move {
            let result = call_acp(
                &task_shared,
                "session/prompt",
                json!({
                    "sessionId": session_id,
                    "prompt": [{ "type": "text", "text": outbound_prompt }]
                }),
            )
            .await;
            let (final_status, extracted_script, extracted_duet) = {
                let mut state = task_shared
                    .state
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                let outcome = match &result {
                    Ok(value) => Ok(value),
                    Err(err) => Err(err.as_str()),
                };
                let (script, duet) = finalize_assistant_turn(&mut state, &display_name, outcome);
                (state.status.clone(), script, duet)
            };
            emit_snapshot(&task_app, &task_shared);
            if let Some(ref cue_script) = extracted_script {
                approval_bridge::emit_pet_local_cue(&task_app, cue_script, None);
            }
            if let Some(ref cue_duet) = extracted_duet {
                approval_bridge::emit_pet_duet_cue(&task_app, cue_duet);
            }
            if final_status == "error" {
                emit_universal_pet_activity(
                    &task_app,
                    &task_shared,
                    "blocked",
                    Some("error"),
                    Some("执行遇到问题，请查看详情".into()),
                    Some(0.8),
                    extracted_script,
                );
            } else {
                emit_universal_pet_activity(
                    &task_app,
                    &task_shared,
                    "completed",
                    Some("completed"),
                    Some("已完成本轮任务".into()),
                    Some(0.85),
                    extracted_script,
                );
            }
        });
        return Ok(snapshot(&shared));
    }

    // protocol == "cli-turn"
    let fallback_cwd = snapshot(&shared).cwd;
    let workdir = resolve_workdir(cwd.as_deref().or(fallback_cwd.as_deref()), &adapter)?;
    let exe = adapter
        .command
        .first()
        .cloned()
        .ok_or_else(|| "适配器缺少可执行文件".to_string())?;
    let mut args: Vec<String> = adapter.command.iter().skip(1).cloned().collect();
    let mut substituted = false;
    for arg in &mut args {
        if arg.contains("{prompt}") {
            *arg = arg.replace("{prompt}", &outbound_prompt);
            substituted = true;
        }
    }
    if adapter.host == "claude-code" {
        if let Some(sid) = shared
            .cli_session_id
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
        {
            args.push("--resume".into());
            args.push(sid);
        }
    }

    let mut cmd = Command::new(&exe);
    cmd.args(&args)
        .current_dir(&workdir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    local_homes::apply_alicerealm_env(&mut cmd, &ctx);
    configure_no_window(&mut cmd);

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => {
            let friendly = friendly_adapter_error(&err.to_string(), &adapter.display_name);
            let mut state = shared
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.turn_id = None;
            state.status = "error".into();
            state.status_message = friendly;
            drop(state);
            emit_snapshot(&app, &shared);
            return Ok(snapshot(&shared));
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        if !substituted {
            let _ = stdin.write_all(outbound_prompt.as_bytes()).await;
        }
        drop(stdin);
    }
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    *shared
        .turn_child
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(child);

    let task_app = app.clone();
    let task_shared = shared.clone();
    let display_name = adapter.display_name.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(out) = stdout {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let (delta, sid) = parse_cli_turn_line(&line);
                if let Some(session_id) = sid {
                    *task_shared
                        .cli_session_id
                        .lock()
                        .unwrap_or_else(|error| error.into_inner()) = Some(session_id);
                }
                if let Some(chunk) = delta {
                    append_assistant_delta(&task_shared, &chunk);
                    emit_snapshot(&task_app, &task_shared);
                    let now = now_ms();
                    let prev = task_shared.last_pet_stream_at.load(Ordering::Relaxed);
                    if now.saturating_sub(prev) >= 320 {
                        task_shared.last_pet_stream_at.store(now, Ordering::Relaxed);
                        emit_universal_pet_activity(
                            &task_app,
                            &task_shared,
                            "thinking",
                            Some("streaming_reply"),
                            Some("正在生成回复…".into()),
                            Some(0.72),
                            None,
                        );
                    }
                }
            }
        }
        let mut stderr_text = String::new();
        if let Some(err_pipe) = stderr {
            let mut lines = BufReader::new(err_pipe).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if !stderr_text.is_empty() {
                    stderr_text.push('\n');
                }
                stderr_text.push_str(&line);
            }
        }
        let taken_turn_child = task_shared
            .turn_child
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        let exit_ok = if let Some(mut child) = taken_turn_child {
            child.wait().await.map(|s| s.success()).unwrap_or(false)
        } else {
            false
        };
        let (final_status, extracted_script, extracted_duet) = {
            let mut state = task_shared
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let outcome = if exit_ok {
                Ok(&Value::Null)
            } else {
                Err(stderr_text.as_str())
            };
            let (script, duet) = finalize_assistant_turn(&mut state, &display_name, outcome);
            (state.status.clone(), script, duet)
        };
        emit_snapshot(&task_app, &task_shared);
        if let Some(ref cue_script) = extracted_script {
            approval_bridge::emit_pet_local_cue(&task_app, cue_script, None);
        }
        if let Some(ref cue_duet) = extracted_duet {
            approval_bridge::emit_pet_duet_cue(&task_app, cue_duet);
        }
        if final_status == "error" {
            emit_universal_pet_activity(
                &task_app,
                &task_shared,
                "blocked",
                Some("error"),
                Some("执行遇到问题，请查看详情".into()),
                Some(0.8),
                extracted_script,
            );
        } else {
            emit_universal_pet_activity(
                &task_app,
                &task_shared,
                "completed",
                Some("completed"),
                Some("已完成本轮任务".into()),
                Some(0.85),
                extracted_script,
            );
        }
    });
    Ok(snapshot(&shared))
}

#[tauri::command]
pub async fn universal_agent_interrupt(
    app: AppHandle,
    runtime: State<'_, UniversalChatRuntime>,
) -> Result<UniversalChatSnapshot, String> {
    let shared = runtime.0.clone();
    let protocol = snapshot(&shared).protocol;
    if protocol == "acp" {
        if let Some(session_id) = snapshot(&shared).thread_id {
            let _ = write_frame(
                &shared,
                &json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": session_id }
                }),
            )
            .await;
        }
    } else if let Some(mut child) = shared
        .turn_child
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take()
    {
        let _ = child.start_kill();
    }
    {
        let mut state = shared
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.turn_id = None;
        state.status = "ready".into();
        state.status_message = "已中断当前任务".into();
    }
    emit_snapshot(&app, &shared);
    emit_universal_pet_activity(
        &app,
        &shared,
        "resting",
        Some("resting"),
        Some("已中断当前任务".into()),
        Some(0.3),
        None,
    );
    Ok(snapshot(&shared))
}

#[tauri::command]
pub async fn universal_agent_respond_approval(
    app: AppHandle,
    runtime: State<'_, UniversalChatRuntime>,
    id: String,
    decision: String,
) -> Result<UniversalChatSnapshot, String> {
    let shared = runtime.0.clone();
    let pending = shared
        .pending_permissions
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(&id)
        .ok_or_else(|| "审批请求已过期或不存在".to_string())?;
    let outcome = if decision == "decline" {
        json!({ "outcome": "cancelled" })
    } else {
        json!({ "outcome": "selected", "optionId": pending.allow_option_id })
    };
    write_frame(
        &shared,
        &json!({
            "jsonrpc": "2.0",
            "id": pending.raw_id,
            "result": { "outcome": outcome }
        }),
    )
    .await?;
    {
        let mut state = shared
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.approvals.retain(|item| item.id != id);
        if state.approvals.is_empty() {
            state.status = if state.turn_id.is_some() {
                "working".into()
            } else {
                "ready".into()
            };
            state.status_message = format!("{} 已继续执行", state.display_name);
        }
    }
    emit_snapshot(&app, &shared);
    let resumed_status = snapshot(&shared).status;
    emit_universal_pet_activity(
        &app,
        &shared,
        if resumed_status == "working" {
            "working"
        } else {
            "resting"
        },
        Some(if resumed_status == "working" {
            "running_command"
        } else {
            "resting"
        }),
        Some("权限已处理，继续执行".into()),
        Some(0.7),
        None,
    );
    Ok(snapshot(&shared))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_acp_text_chunks_and_ignores_tool_updates() {
        let chunk = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "你好，WorkBuddy" }
            }
        });
        assert_eq!(
            extract_acp_text_chunk(&chunk).as_deref(),
            Some("你好，WorkBuddy")
        );

        let tool = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "tool_call",
                "content": [{ "type": "text", "text": "ignored" }]
            }
        });
        assert_eq!(extract_acp_text_chunk(&tool), None);
    }

    #[test]
    fn maps_workbuddy_errors_to_actionable_chinese_messages() {
        assert!(friendly_adapter_error("session_new_timeout", "WorkBuddy").contains("超时"));
        assert!(friendly_adapter_error("initialize_timeout", "WorkBuddy").contains("超时"));
        assert!(
            friendly_adapter_error("workbuddy_host_unavailable", "WorkBuddy").contains("Sidecar")
        );
        assert!(
            friendly_adapter_error("workbuddy_host_not_running", "WorkBuddy").contains("尚未启动")
        );
        assert!(
            friendly_adapter_error("workbuddy_sidecar_not_ready", "WorkBuddy").contains("Sidecar")
        );
        assert!(friendly_adapter_error("workbuddy_cli_not_found", "WorkBuddy").contains("CLI"));
        assert!(friendly_adapter_error("workbuddy_agent_rejected", "WorkBuddy").contains("登录态"));
        assert!(
            friendly_adapter_error("Authentication required. Please use /login", "WorkBuddy")
                .contains("登录态已失效")
        );
        assert!(friendly_adapter_error("workbuddy_busy", "WorkBuddy").contains("其他任务"));
        assert!(
            friendly_adapter_error("workbuddy_response_missing", "WorkBuddy").contains("重新连接")
        );
    }

    #[test]
    fn finalizes_failed_empty_and_completed_assistant_turns() {
        let mut failed_state = UniversalChatSnapshot {
            status: "working".into(),
            status_message: "WorkBuddy 正在执行".into(),
            display_name: "WorkBuddy".into(),
            turn_id: Some("t1".into()),
            messages: vec![UniversalChatMessage {
                id: "a1".into(),
                role: "assistant".into(),
                text: String::new(),
                status: Some("streaming".into()),
            }],
            ..UniversalChatSnapshot::default()
        };
        finalize_assistant_turn(
            &mut failed_state,
            "WorkBuddy",
            Err("workbuddy_agent_rejected"),
        );
        assert_eq!(failed_state.turn_id, None);
        assert_eq!(failed_state.status, "error");
        assert_eq!(failed_state.messages[0].status.as_deref(), Some("error"));
        assert!(failed_state.messages[0].text.contains("登录态"));

        let mut empty_ok_state = UniversalChatSnapshot {
            status: "working".into(),
            display_name: "WorkBuddy".into(),
            turn_id: Some("t2".into()),
            messages: vec![UniversalChatMessage {
                id: "a2".into(),
                role: "assistant".into(),
                text: String::new(),
                status: Some("streaming".into()),
            }],
            ..UniversalChatSnapshot::default()
        };
        let end_turn = json!({ "stopReason": "end_turn" });
        finalize_assistant_turn(&mut empty_ok_state, "WorkBuddy", Ok(&end_turn));
        assert_eq!(empty_ok_state.status, "error");
        assert_eq!(empty_ok_state.messages[0].status.as_deref(), Some("error"));
        assert!(empty_ok_state.messages[0].text.contains("未返回文本回复"));

        let mut ok_state = UniversalChatSnapshot {
            status: "thinking".into(),
            display_name: "WorkBuddy".into(),
            turn_id: Some("t3".into()),
            messages: vec![UniversalChatMessage {
                id: "a3".into(),
                role: "assistant".into(),
                text: "已为你发送".into(),
                status: Some("streaming".into()),
            }],
            ..UniversalChatSnapshot::default()
        };
        finalize_assistant_turn(&mut ok_state, "WorkBuddy", Ok(&end_turn));
        assert_eq!(ok_state.status, "ready");
        assert_eq!(ok_state.messages[0].status.as_deref(), Some("completed"));
        assert_eq!(ok_state.messages[0].text, "已为你发送");
    }

    #[test]
    fn parses_claude_stream_json_and_plain_text_lines() {
        let line = r#"{"type":"assistant","session_id":"sid-9","message":{"content":[{"type":"text","text":"已完成"}]}}"#;
        assert_eq!(
            parse_cli_turn_line(line),
            (Some("已完成".into()), Some("sid-9".into()))
        );
        assert_eq!(
            parse_cli_turn_line("plain output"),
            (Some("plain output\n".into()), None)
        );
    }

    #[test]
    fn injects_platform_context_only_until_first_completed_assistant_turn() {
        assert!(should_inject_platform_context(&[]));
        let after_error = vec![
            UniversalChatMessage {
                id: "u1".into(),
                role: "user".into(),
                text: "给 jucodex 发 444".into(),
                status: None,
            },
            UniversalChatMessage {
                id: "a1".into(),
                role: "assistant".into(),
                text: "WorkBuddy 登录态已失效".into(),
                status: Some("error".into()),
            },
        ];
        assert!(should_inject_platform_context(&after_error));

        let after_completed = vec![
            UniversalChatMessage {
                id: "u1".into(),
                role: "user".into(),
                text: "给 jucodex 发 444".into(),
                status: None,
            },
            UniversalChatMessage {
                id: "a1".into(),
                role: "assistant".into(),
                text: "已发送给 jucodex Agent".into(),
                status: Some("completed".into()),
            },
        ];
        assert!(!should_inject_platform_context(&after_completed));
    }
}
