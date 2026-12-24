use std::{
    collections::HashMap,
    env, fs,
    path::PathBuf,
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStderr, ChildStdin, ChildStdout, Command},
    sync::Mutex as AsyncMutex,
};
use uuid::Uuid;

use crate::local_homes::{self, PlatformChatContext};

const INITIALIZE_REQUEST_ID: u64 = 1;
const MAX_MESSAGES: usize = 300;
const MAX_THREADS: usize = 50;
const MAX_MESSAGE_CHARS: usize = 48_000;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexMessage {
    id: String,
    role: String,
    text: String,
    phase: Option<String>,
    status: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexApproval {
    id: String,
    method: String,
    title: String,
    reason: String,
    command: String,
    cwd: String,
    thread_id: String,
    turn_id: String,
    network_host: String,
    network_protocol: String,
    grant_root: String,
    command_actions: Vec<String>,
    permission_details: Vec<String>,
    file_changes: Vec<CodexFileChange>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexFileChange {
    path: String,
    kind: String,
    diff: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexElicitation {
    id: String,
    server_name: String,
    mode: String,
    message: String,
    url: String,
    schema: Value,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexThreadSummary {
    id: String,
    name: String,
    preview: String,
    cwd: String,
    model: String,
    model_provider: String,
    status: String,
    updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexQuestionOption {
    label: String,
    description: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexQuestion {
    id: String,
    header: String,
    question: String,
    is_other: bool,
    is_secret: bool,
    options: Vec<CodexQuestionOption>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexInputRequest {
    id: String,
    thread_id: String,
    turn_id: String,
    questions: Vec<CodexQuestion>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexSnapshot {
    available: bool,
    binary: String,
    status: String,
    status_message: String,
    cwd: String,
    thread_id: Option<String>,
    turn_id: Option<String>,
    messages: Vec<CodexMessage>,
    approvals: Vec<CodexApproval>,
    threads: Vec<CodexThreadSummary>,
    input_requests: Vec<CodexInputRequest>,
    elicitations: Vec<CodexElicitation>,
    turn_diff: String,
    model: String,
}

struct PendingApproval {
    public: CodexApproval,
    rpc_id: Value,
    params: Value,
}

struct PendingInputRequest {
    public: CodexInputRequest,
    rpc_id: Value,
}

struct PendingElicitation {
    public: CodexElicitation,
    rpc_id: Value,
}

#[derive(Clone, Copy)]
enum ClientRequest {
    StartThread,
    ResumeThread,
    ListThreads,
    ListTurns,
}

struct RuntimeState {
    binary: String,
    status: String,
    status_message: String,
    cwd: String,
    thread_id: Option<String>,
    turn_id: Option<String>,
    messages: Vec<CodexMessage>,
    approvals: HashMap<String, PendingApproval>,
    input_requests: HashMap<String, PendingInputRequest>,
    elicitations: HashMap<String, PendingElicitation>,
    items: HashMap<String, Value>,
    turn_diff: String,
    threads: Vec<CodexThreadSummary>,
    model: String,
    pending_requests: HashMap<u64, ClientRequest>,
    pet_activity_kind: Option<String>,
    pet_detail: Option<String>,
    pet_intensity: Option<f32>,
    pet_script: Option<Value>,
    pet_duet: Option<Value>,
}

impl Default for RuntimeState {
    fn default() -> Self {
        Self {
            binary: String::new(),
            status: "disconnected".into(),
            status_message: "正在连接 Codex".into(),
            cwd: String::new(),
            thread_id: None,
            turn_id: None,
            messages: Vec::new(),
            approvals: HashMap::new(),
            input_requests: HashMap::new(),
            elicitations: HashMap::new(),
            items: HashMap::new(),
            turn_diff: String::new(),
            threads: Vec::new(),
            model: String::new(),
            pending_requests: HashMap::new(),
            pet_activity_kind: None,
            pet_detail: None,
            pet_intensity: None,
            pet_script: None,
            pet_duet: None,
        }
    }
}

fn mark_runtime_error(state: &mut RuntimeState, message: String) {
    state.status = "error".into();
    state.status_message = message;
    state.turn_id = None;
    state.approvals.clear();
    state.input_requests.clear();
    state.elicitations.clear();
    state.items.clear();
    state.turn_diff.clear();
    state.pending_requests.clear();
}

fn mark_runtime_stopped(state: &mut RuntimeState, stderr: &str) {
    let message = if stderr.trim().is_empty() {
        "Codex app-server 已停止".into()
    } else {
        format!("Codex app-server 已停止：{}", stderr.trim())
    };
    mark_runtime_error(state, message);
}

struct CodexShared {
    state: Mutex<RuntimeState>,
    platform_ctx: Mutex<PlatformChatContext>,
    stderr_tail: Mutex<String>,
    writer: AsyncMutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
    next_id: AtomicU64,
}

pub struct CodexRuntime(Arc<CodexShared>);

impl CodexRuntime {
    pub fn new() -> Self {
        Self(Arc::new(CodexShared {
            state: Mutex::new(RuntimeState::default()),
            platform_ctx: Mutex::new(PlatformChatContext::default()),
            stderr_tail: Mutex::new(String::new()),
            writer: AsyncMutex::new(None),
            child: Mutex::new(None),
            next_id: AtomicU64::new(10),
        }))
    }
}

pub(crate) fn resolve_codex_binary() -> Option<PathBuf> {
    if let Some(path) = env::var_os("CODEX_APP_RUNTIME_CLI_PATH") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Some(path);
        }
    }
    if cfg!(windows) {
        if let Some(app_data) = env::var_os("APPDATA") {
            let package_root = PathBuf::from(app_data)
                .join("npm")
                .join("node_modules")
                .join("@openai")
                .join("codex")
                .join("node_modules");
            for (package, target) in [
                ("@openai/codex-win32-x64", "x86_64-pc-windows-msvc"),
                ("@openai/codex-win32-arm64", "aarch64-pc-windows-msvc"),
            ] {
                let candidate = package_root
                    .join(package)
                    .join("vendor")
                    .join(target)
                    .join("bin")
                    .join("codex.exe");
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    if let Some(path) = env::var_os("PATH") {
        let directories = env::split_paths(&path).collect::<Vec<_>>();
        let names = if cfg!(windows) {
            ["codex.exe", "codex.cmd", "codex"]
        } else {
            ["codex", "codex", "codex"]
        };
        for name in names {
            for directory in &directories {
                let candidate = directory.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    if cfg!(windows) {
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            let candidate = PathBuf::from(local)
                .join("Programs")
                .join("codex")
                .join("app")
                .join("bin")
                .join("codex.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn agent_workspace(app: &AppHandle) -> Result<PathBuf, String> {
    let path = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位 Alice 工作区：{error}"))?
        .join("agent-workspace");
    fs::create_dir_all(&path).map_err(|error| format!("无法创建 Alice 工作区：{error}"))?;
    path.canonicalize()
        .map_err(|error| format!("无法打开 Alice 工作区：{error}"))
}

fn validate_cwd(value: &str) -> Result<PathBuf, String> {
    if value.trim().is_empty() {
        return Err("项目文件夹不能为空".into());
    }
    let path = PathBuf::from(value.trim());
    let path = path
        .canonicalize()
        .map_err(|error| format!("无法打开工作目录：{error}"))?;
    if !path.is_dir() {
        return Err("工作目录必须是一个现有文件夹".into());
    }
    Ok(path)
}

fn resolve_cwd(app: &AppHandle, value: &str) -> Result<PathBuf, String> {
    if value.trim().is_empty() {
        agent_workspace(app)
    } else {
        validate_cwd(value)
    }
}

fn snapshot(shared: &CodexShared) -> CodexSnapshot {
    let state = shared
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let mut approvals = state
        .approvals
        .values()
        .map(|approval| approval.public.clone())
        .collect::<Vec<_>>();
    approvals.sort_by(|left, right| left.id.cmp(&right.id));
    let mut input_requests = state
        .input_requests
        .values()
        .map(|request| request.public.clone())
        .collect::<Vec<_>>();
    input_requests.sort_by(|left, right| left.id.cmp(&right.id));
    let mut elicitations = state
        .elicitations
        .values()
        .map(|request| request.public.clone())
        .collect::<Vec<_>>();
    elicitations.sort_by(|left, right| left.id.cmp(&right.id));
    CodexSnapshot {
        available: resolve_codex_binary().is_some(),
        binary: state.binary.clone(),
        status: state.status.clone(),
        status_message: state.status_message.clone(),
        cwd: state.cwd.clone(),
        thread_id: state.thread_id.clone(),
        turn_id: state.turn_id.clone(),
        messages: state.messages.clone(),
        approvals,
        threads: state.threads.clone(),
        input_requests,
        elicitations,
        turn_diff: state.turn_diff.clone(),
        model: state.model.clone(),
    }
}

fn pet_status(status: &str) -> &'static str {
    match status {
        "starting" | "thinking" => "thinking",
        "working" => "working",
        "waiting" => "waiting",
        "completed" => "completed",
        "error" => "blocked",
        _ => "resting",
    }
}

fn emit_snapshot(app: &AppHandle, shared: &CodexShared) {
    let current = snapshot(shared);
    let (activity_kind, detail, intensity, script, duet) = {
        let mut state = shared
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        (
            state.pet_activity_kind.clone(),
            state.pet_detail.clone(),
            state.pet_intensity,
            state.pet_script.take(),
            state.pet_duet.take(),
        )
    };
    let ctx = shared
        .platform_ctx
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    let _ = app.emit_to("agent", "codex-runtime", current.clone());
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("codex-runtime", current.clone());
    }
    if current.status == "disconnected" {
        super::approval_bridge::remove_local_agent_activity(app, "codex-app-server");
        return;
    }
    let agent_id = ctx
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("codex")
        .to_string();
    let label =
        super::approval_bridge::format_bound_agent_label(ctx.agent_name.as_deref(), Some("codex"))
            .unwrap_or_else(|| "Codex".into());
    if let Some(ref cue_script) = script {
        super::approval_bridge::emit_pet_local_cue(app, cue_script, None);
    }
    if let Some(ref cue_duet) = duet {
        super::approval_bridge::emit_pet_duet_cue(app, cue_duet);
    }
    super::approval_bridge::report_local_agent_activity(
        app,
        super::approval_bridge::LocalAgentActivity {
            agent_id,
            runtime_instance_id: "codex-app-server".into(),
            agent_label: label,
            status: pet_status(&current.status).into(),
            activity_kind,
            detail: detail.or_else(|| Some(current.status_message.clone())),
            intensity,
            nav_target: Some("agent".into()),
            script,
        },
    );
}

fn push_message(state: &mut RuntimeState, message: CodexMessage) {
    state.messages.push(message);
    if state.messages.len() > MAX_MESSAGES {
        state.messages.drain(..state.messages.len() - MAX_MESSAGES);
    }
}

fn pending_count(state: &RuntimeState) -> usize {
    state.approvals.len() + state.input_requests.len() + state.elicitations.len()
}

fn continue_after_response(state: &mut RuntimeState, message: &str) {
    if pending_count(state) == 0 {
        state.status = "working".into();
        state.status_message = message.into();
    } else {
        state.status = "waiting".into();
        state.status_message = "仍有请求等待你处理".into();
    }
}

fn trim_message(text: &mut String) {
    if text.chars().count() <= MAX_MESSAGE_CHARS {
        return;
    }
    let keep_from = text
        .char_indices()
        .nth(text.chars().count() - MAX_MESSAGE_CHARS)
        .map(|(index, _)| index)
        .unwrap_or_default();
    *text = format!("…\n{}", &text[keep_from..]);
}

fn upsert_message(state: &mut RuntimeState, message: CodexMessage) {
    if let Some(existing) = state
        .messages
        .iter_mut()
        .find(|entry| entry.id == message.id)
    {
        *existing = message;
    } else {
        push_message(state, message);
    }
}

fn append_message_delta(state: &mut RuntimeState, item_id: &str, role: &str, delta: &str) {
    if delta.is_empty() {
        return;
    }
    if let Some(existing) = state.messages.iter_mut().find(|entry| entry.id == item_id) {
        existing.text.push_str(delta);
        trim_message(&mut existing.text);
        existing.status = "streaming".into();
    } else {
        let mut text = delta.to_string();
        trim_message(&mut text);
        push_message(
            state,
            CodexMessage {
                id: item_id.into(),
                role: role.into(),
                text,
                phase: None,
                status: "streaming".into(),
            },
        );
    }
}

async fn send_value(shared: &CodexShared, value: Value) -> Result<(), String> {
    let mut writer = shared.writer.lock().await;
    let writer = writer
        .as_mut()
        .ok_or_else(|| "Codex app-server 尚未连接".to_string())?;
    let mut bytes = serde_json::to_vec(&value).map_err(|error| error.to_string())?;
    bytes.push(b'\n');
    writer
        .write_all(&bytes)
        .await
        .map_err(|error| error.to_string())?;
    writer.flush().await.map_err(|error| error.to_string())
}

async fn send_request(
    shared: &CodexShared,
    method: &str,
    params: Value,
    request: ClientRequest,
) -> Result<u64, String> {
    let id = shared.next_id.fetch_add(1, Ordering::SeqCst);
    {
        let mut state = shared
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.pending_requests.insert(id, request);
    }
    if let Err(error) = send_value(shared, json!({"method":method,"id":id,"params":params})).await {
        let mut state = shared.state.lock().unwrap_or_else(|lock| lock.into_inner());
        state.pending_requests.remove(&id);
        return Err(error);
    }
    Ok(id)
}

fn value_text(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn value_raw_text(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn thread_summary(value: &Value) -> CodexThreadSummary {
    let preview = value_text(value.get("preview"));
    CodexThreadSummary {
        id: value_text(value.get("id")),
        name: value_text(value.get("name")),
        preview,
        cwd: value_text(value.get("cwd")),
        model: value_text(value.get("model")),
        model_provider: value_text(value.get("modelProvider")),
        status: value
            .get("status")
            .and_then(|status| {
                status.as_str().map(str::to_string).or_else(|| {
                    status
                        .get("type")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
            })
            .unwrap_or_default(),
        updated_at: value
            .get("updatedAt")
            .and_then(Value::as_i64)
            .unwrap_or_default(),
    }
}

fn user_message_text(item: &Value) -> String {
    item.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|content| content.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|content| content.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n")
}

fn joined_strings(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join("\n")
}

fn tool_name(item: &Value) -> String {
    let namespace = value_text(item.get("namespace"));
    let tool = value_text(item.get("tool"));
    if namespace.is_empty() {
        tool
    } else {
        format!("{namespace}/{tool}")
    }
}

fn activity_message(item: &Value, fallback_status: &str) -> Option<CodexMessage> {
    let item_id = value_text(item.get("id"));
    let status = {
        let value = value_text(item.get("status"));
        if value.is_empty() {
            fallback_status.into()
        } else {
            value
        }
    };
    let (role, text) = match item.get("type").and_then(Value::as_str)? {
        "plan" => ("plan", value_raw_text(item.get("text"))),
        "reasoning" => {
            let summary = joined_strings(item.get("summary"));
            (
                "reasoning",
                if summary.is_empty() {
                    "Codex 正在思考".into()
                } else {
                    summary
                },
            )
        }
        "commandExecution" => {
            let command = value_text(item.get("command"));
            let output = value_raw_text(item.get("aggregatedOutput"));
            (
                "activity",
                if output.is_empty() {
                    command
                } else {
                    format!("{command}\n\n{output}")
                },
            )
        }
        "fileChange" => (
            "activity",
            format!(
                "文件变更：{} 个文件",
                item.get("changes")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len)
            ),
        ),
        "mcpToolCall" => (
            "activity",
            format!(
                "MCP 工具：{} / {}",
                value_text(item.get("server")),
                value_text(item.get("tool"))
            ),
        ),
        "dynamicToolCall" => ("activity", format!("工具：{}", tool_name(item))),
        "collabAgentToolCall" => (
            "activity",
            format!("协作 Agent：{}", value_text(item.get("tool"))),
        ),
        "subAgentActivity" => (
            "activity",
            format!(
                "子 Agent：{} · {}",
                value_text(item.get("agentPath")),
                value_text(item.get("kind"))
            ),
        ),
        "webSearch" => (
            "activity",
            format!("网络搜索：{}", value_text(item.get("query"))),
        ),
        "imageView" => (
            "activity",
            format!("查看图片：{}", value_text(item.get("path"))),
        ),
        "imageGeneration" => ("activity", "正在生成图片".into()),
        "sleep" => ("activity", "Codex 正在等待".into()),
        "enteredReviewMode" => ("activity", "进入代码审查模式".into()),
        "exitedReviewMode" => ("activity", "退出代码审查模式".into()),
        "contextCompaction" => ("notice", "对话上下文已压缩".into()),
        "functionCallOutput" => (
            "activity",
            format!("函数调用：{}", value_text(item.get("name"))),
        ),
        _ => return None,
    };
    Some(CodexMessage {
        id: item_id,
        role: role.into(),
        text,
        phase: None,
        status,
    })
}

fn history_messages(turns: &[Value]) -> Vec<CodexMessage> {
    let mut messages = Vec::new();
    for turn in turns {
        let Some(items) = turn.get("items").and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            let item_id = value_text(item.get("id"));
            match item.get("type").and_then(Value::as_str) {
                Some("userMessage") => {
                    let text = user_message_text(item);
                    if !text.is_empty() {
                        messages.push(CodexMessage {
                            id: item_id,
                            role: "user".into(),
                            text,
                            phase: None,
                            status: "completed".into(),
                        });
                    }
                }
                Some("agentMessage") => {
                    let text = value_raw_text(item.get("text"));
                    if !text.is_empty() {
                        messages.push(CodexMessage {
                            id: item_id,
                            role: "assistant".into(),
                            text,
                            phase: item
                                .get("phase")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            status: "completed".into(),
                        });
                    }
                }
                _ => {
                    if let Some(message) = activity_message(item, "completed") {
                        messages.push(message);
                    }
                }
            }
        }
    }
    if messages.len() > MAX_MESSAGES {
        messages.drain(..messages.len() - MAX_MESSAGES);
    }
    messages
}

fn parse_questions(params: &Value) -> Vec<CodexQuestion> {
    params
        .get("questions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|question| CodexQuestion {
            id: value_text(question.get("id")),
            header: value_text(question.get("header")),
            question: value_text(question.get("question")),
            is_other: question
                .get("isOther")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            is_secret: question
                .get("isSecret")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            options: question
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|option| CodexQuestionOption {
                    label: value_text(option.get("label")),
                    description: value_text(option.get("description")),
                })
                .collect(),
        })
        .filter(|question| !question.id.is_empty() && !question.question.is_empty())
        .collect()
}

async fn request_thread_list(shared: &CodexShared) -> Result<(), String> {
    send_request(
        shared,
        "thread/list",
        json!({"limit":MAX_THREADS,"sortKey":"updated_at","sortDirection":"desc"}),
        ClientRequest::ListThreads,
    )
    .await?;
    Ok(())
}

async fn request_thread_start(shared: &CodexShared, cwd: &str) -> Result<(), String> {
    send_request(
        shared,
        "thread/start",
        json!({
            "cwd":cwd,
            "approvalPolicy":"on-request",
            "approvalsReviewer":"user",
            "serviceName":"alicerealm-desktop"
        }),
        ClientRequest::StartThread,
    )
    .await?;
    Ok(())
}

async fn request_turn_history(shared: &CodexShared, thread_id: &str) -> Result<(), String> {
    send_request(
        shared,
        "thread/turns/list",
        json!({
            "threadId":thread_id,
            "limit":100,
            "sortDirection":"asc",
            "itemsView":"full"
        }),
        ClientRequest::ListTurns,
    )
    .await?;
    Ok(())
}

fn approval_title(method: &str, params: &Value) -> String {
    if method == "item/fileChange/requestApproval" {
        "Codex 请求修改文件".into()
    } else if method == "item/permissions/requestApproval" {
        "Codex 请求扩大权限".into()
    } else if params
        .get("networkApprovalContext")
        .is_some_and(|value| !value.is_null())
    {
        "Codex 请求访问网络".into()
    } else {
        "Codex 请求执行命令".into()
    }
}

fn command_action_text(action: &Value) -> String {
    let kind = value_text(action.get("type"));
    let command = value_text(action.get("command"));
    let detail = match kind.as_str() {
        "read" => format!("读取 {}", value_text(action.get("path"))),
        "listFiles" => format!("列出 {}", value_text(action.get("path"))),
        "search" => format!(
            "搜索 {}（位置：{}）",
            value_text(action.get("query")),
            value_text(action.get("path"))
        ),
        _ => "执行未分类命令".into(),
    };
    if command.is_empty() {
        detail
    } else {
        format!("{detail}：{command}")
    }
}

fn permission_details(params: &Value) -> Vec<String> {
    let permissions = params.get("permissions").unwrap_or(&Value::Null);
    let mut details = Vec::new();
    if permissions
        .pointer("/network/enabled")
        .and_then(Value::as_bool)
        == Some(true)
    {
        details.push("允许访问网络".into());
    }
    for (label, pointer) in [("读取", "/fileSystem/read"), ("写入", "/fileSystem/write")] {
        if let Some(paths) = permissions.pointer(pointer).and_then(Value::as_array) {
            for path in paths {
                let value = value_text(Some(path));
                if !value.is_empty() {
                    details.push(format!("{label}：{value}"));
                }
            }
        }
    }
    if let Some(entries) = permissions
        .pointer("/fileSystem/entries")
        .and_then(Value::as_array)
    {
        for entry in entries {
            let path = value_text(entry.get("path"));
            let access = value_text(entry.get("access"));
            details.push(format!("文件系统：{path}（{access}）"));
        }
    }
    details
}

fn file_changes(item: Option<&Value>) -> Vec<CodexFileChange> {
    item.and_then(|value| value.get("changes"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|change| CodexFileChange {
            path: value_text(change.get("path")),
            kind: value_text(change.get("kind")),
            diff: value_text(change.get("diff")),
        })
        .collect()
}

fn add_approval(state: &mut RuntimeState, rpc_id: Value, method: &str, params: Value) {
    let id = Uuid::new_v4().to_string();
    let item_id = value_text(params.get("itemId"));
    let network = params.get("networkApprovalContext");
    let public = CodexApproval {
        id: id.clone(),
        method: method.into(),
        title: approval_title(method, &params),
        reason: value_text(params.get("reason")),
        command: value_text(params.get("command")),
        cwd: value_text(params.get("cwd")),
        thread_id: value_text(params.get("threadId")),
        turn_id: value_text(params.get("turnId")),
        network_host: value_text(network.and_then(|value| value.get("host"))),
        network_protocol: value_text(network.and_then(|value| value.get("protocol"))),
        grant_root: value_text(params.get("grantRoot")),
        command_actions: params
            .get("commandActions")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(command_action_text)
            .collect(),
        permission_details: permission_details(&params),
        file_changes: file_changes(state.items.get(&item_id)),
    };
    let title_for_pet = approval_title(method, &params);
    state.approvals.insert(
        id,
        PendingApproval {
            public,
            rpc_id,
            params,
        },
    );
    state.status = "waiting".into();
    state.status_message = "等待你确认 Alice 的操作权限".into();
    state.pet_activity_kind = Some("needs_user".into());
    state.pet_detail = Some(title_for_pet);
    state.pet_intensity = Some(0.8);
}

async fn handle_message(app: &AppHandle, shared: &Arc<CodexShared>, message: Value) {
    if message.get("id") == Some(&json!(INITIALIZE_REQUEST_ID)) && message.get("result").is_some() {
        let cwd = {
            let mut state = shared
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.status_message = "正在准备 Codex 对话".into();
            state.cwd.clone()
        };
        let _ = send_value(shared, json!({"method":"initialized","params":{}})).await;
        let _ = request_thread_list(shared).await;
        let _ = request_thread_start(shared, &cwd).await;
        emit_snapshot(app, shared);
        return;
    }

    if let Some(id) = message.get("id").and_then(Value::as_u64) {
        let request = {
            let mut state = shared
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.pending_requests.remove(&id)
        };
        if let Some(request) = request {
            let error = message
                .pointer("/error/message")
                .and_then(Value::as_str)
                .map(str::to_string);
            let mut followup_history = None;
            let refresh_threads;
            {
                let mut state = shared.state.lock().unwrap_or_else(|lock| lock.into_inner());
                if let Some(error) = error {
                    if matches!(
                        request,
                        ClientRequest::ListThreads | ClientRequest::ListTurns
                    ) {
                        if matches!(request, ClientRequest::ListTurns) {
                            state.status = "ready".into();
                        }
                        state.status_message = format!("无法加载 Alice 历史记录：{error}");
                    } else {
                        state.status = "error".into();
                        state.status_message = error;
                    }
                    refresh_threads = false;
                } else {
                    match request {
                        ClientRequest::StartThread | ClientRequest::ResumeThread => {
                            let thread = message
                                .pointer("/result/thread")
                                .cloned()
                                .unwrap_or(Value::Null);
                            let thread_id = value_text(thread.get("id"));
                            if thread_id.is_empty() {
                                state.status = "error".into();
                                state.status_message = "Codex 没有返回有效的对话 ID".into();
                                refresh_threads = false;
                            } else {
                                let resuming = matches!(request, ClientRequest::ResumeThread);
                                state.thread_id = Some(thread_id);
                                state.cwd = value_text(message.pointer("/result/cwd"));
                                if state.cwd.is_empty() {
                                    state.cwd = value_text(thread.get("cwd"));
                                }
                                state.model = value_text(message.pointer("/result/model"));
                                if state.model.is_empty() {
                                    state.model = value_text(thread.get("model"));
                                }
                                state.status = if resuming { "starting" } else { "ready" }.into();
                                state.status_message = if resuming {
                                    "正在加载历史对话"
                                } else {
                                    "Alice 已连接，可以开始对话"
                                }
                                .into();
                                state.approvals.clear();
                                state.input_requests.clear();
                                state.elicitations.clear();
                                state.turn_diff.clear();
                                if resuming {
                                    followup_history = state.thread_id.clone();
                                }
                                refresh_threads = true;
                            }
                        }
                        ClientRequest::ListThreads => {
                            state.threads = message
                                .pointer("/result/data")
                                .and_then(Value::as_array)
                                .into_iter()
                                .flatten()
                                .map(thread_summary)
                                .filter(|thread| !thread.id.is_empty())
                                .take(MAX_THREADS)
                                .collect();
                            refresh_threads = false;
                        }
                        ClientRequest::ListTurns => {
                            let turns = message
                                .pointer("/result/data")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default();
                            state.messages = history_messages(&turns);
                            state.status = "ready".into();
                            state.status_message = "历史对话已加载".into();
                            refresh_threads = false;
                        }
                    }
                }
            }
            if let Some(thread_id) = followup_history {
                let _ = request_turn_history(shared, &thread_id).await;
            }
            if refresh_threads {
                let _ = request_thread_list(shared).await;
            }
            emit_snapshot(app, shared);
            return;
        }
    }

    let Some(method) = message.get("method").and_then(Value::as_str) else {
        if let Some(error) = message.pointer("/error/message").and_then(Value::as_str) {
            let mut state = shared.state.lock().unwrap_or_else(|lock| lock.into_inner());
            state.status = "error".into();
            state.status_message = error.into();
            drop(state);
            emit_snapshot(app, shared);
        }
        return;
    };
    let params = message.get("params").cloned().unwrap_or_else(|| json!({}));

    if message.get("id").is_some()
        && matches!(
            method,
            "item/commandExecution/requestApproval"
                | "item/fileChange/requestApproval"
                | "item/permissions/requestApproval"
        )
    {
        let mut state = shared
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        add_approval(
            &mut state,
            message.get("id").cloned().unwrap_or(Value::Null),
            method,
            params,
        );
        drop(state);
        emit_snapshot(app, shared);
        return;
    }

    if message.get("id").is_some() && method == "item/tool/requestUserInput" {
        let questions = parse_questions(&params);
        if questions.is_empty() {
            let _ = send_value(
                shared,
                json!({
                    "id":message.get("id").cloned().unwrap_or(Value::Null),
                    "error":{"code":-32602,"message":"requestUserInput did not include any valid questions"}
                }),
            )
            .await;
        } else {
            let id = Uuid::new_v4().to_string();
            let public = CodexInputRequest {
                id: id.clone(),
                thread_id: value_text(params.get("threadId")),
                turn_id: value_text(params.get("turnId")),
                questions,
            };
            let mut state = shared
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.input_requests.insert(
                id,
                PendingInputRequest {
                    public,
                    rpc_id: message.get("id").cloned().unwrap_or(Value::Null),
                },
            );
            state.status = "waiting".into();
            state.status_message = "Alice 正在等待你的回答".into();
            state.pet_activity_kind = Some("needs_user".into());
            state.pet_detail = Some("需要你回答确认问题".into());
            drop(state);
            emit_snapshot(app, shared);
        }
        return;
    }

    if message.get("id").is_some() && method == "mcpServer/elicitation/request" {
        let id = Uuid::new_v4().to_string();
        let public = CodexElicitation {
            id: id.clone(),
            server_name: value_text(params.get("serverName")),
            mode: value_text(params.get("mode")),
            message: value_text(params.get("message")),
            url: value_text(params.get("url")),
            schema: params
                .get("requestedSchema")
                .cloned()
                .unwrap_or_else(|| json!({})),
        };
        let mut state = shared
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.elicitations.insert(
            id,
            PendingElicitation {
                public,
                rpc_id: message.get("id").cloned().unwrap_or(Value::Null),
            },
        );
        state.status = "waiting".into();
        state.status_message = "一个 MCP 工具正在等待你的输入".into();
        state.pet_activity_kind = Some("needs_user".into());
        state.pet_detail = Some("MCP 工具等待你的输入".into());
        drop(state);
        emit_snapshot(app, shared);
        return;
    }

    let mut state = shared
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    match method {
        "turn/started" => {
            state.turn_id = params
                .pointer("/turn/id")
                .and_then(Value::as_str)
                .map(str::to_string);
            state.status = "working".into();
            state.status_message = "Alice 正在处理任务".into();
            state.pet_activity_kind = Some("planning".into());
            state.pet_detail = Some("开始分析本轮任务…".into());
            state.pet_intensity = Some(0.6);
        }
        "item/agentMessage/delta" => {
            let item_id = value_text(params.get("itemId"));
            let delta = value_raw_text(params.get("delta"));
            if !delta.is_empty() {
                append_message_delta(&mut state, &item_id, "assistant", &delta);
                state.status = "thinking".into();
                state.status_message = "Alice 正在回复".into();
                state.pet_activity_kind = Some("streaming_reply".into());
                state.pet_detail = Some("正在流式输出回复…".into());
                state.pet_intensity =
                    Some((0.45 + (delta.chars().count() as f32 / 60.0)).clamp(0.45, 0.98));
            }
        }
        "item/plan/delta" => {
            let item_id = value_text(params.get("itemId"));
            append_message_delta(
                &mut state,
                &item_id,
                "plan",
                &value_raw_text(params.get("delta")),
            );
            state.status = "thinking".into();
            state.status_message = "Alice 正在制定计划".into();
            state.pet_activity_kind = Some("planning".into());
            state.pet_detail = Some("正在制定执行计划…".into());
        }
        "item/reasoning/summaryTextDelta" => {
            let item_id = value_text(params.get("itemId"));
            append_message_delta(
                &mut state,
                &item_id,
                "reasoning",
                &value_raw_text(params.get("delta")),
            );
            state.status = "thinking".into();
            state.status_message = "Alice 正在思考".into();
            state.pet_activity_kind = Some("planning".into());
            state.pet_detail = Some("正在深度思考推演…".into());
        }
        "item/commandExecution/outputDelta" => {
            let item_id = value_text(params.get("itemId"));
            let delta = value_raw_text(params.get("delta"));
            append_message_delta(&mut state, &item_id, "activity", &format!("\n{delta}"));
        }
        "item/mcpToolCall/progress" => {
            let item_id = value_text(params.get("itemId"));
            let progress = value_text(params.get("message"));
            append_message_delta(&mut state, &item_id, "activity", &format!("\n{progress}"));
        }
        "item/fileChange/patchUpdated" => {
            let item_id = value_text(params.get("itemId"));
            if let Some(item) = state.items.get_mut(&item_id) {
                item["changes"] = params.get("changes").cloned().unwrap_or_else(|| json!([]));
            }
            let count = params
                .get("changes")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            upsert_message(
                &mut state,
                CodexMessage {
                    id: item_id,
                    role: "activity".into(),
                    text: format!("文件变更：{count} 个文件"),
                    phase: None,
                    status: "running".into(),
                },
            );
        }
        "item/started" => {
            let item = params.get("item").cloned().unwrap_or(Value::Null);
            let item_id = value_text(item.get("id"));
            if !item_id.is_empty() {
                state.items.insert(item_id.clone(), item.clone());
            }
            if let Some(message) = activity_message(&item, "running") {
                let msg_text = message.text.clone();
                upsert_message(&mut state, message);
                state.status = "working".into();
                let (pet_kind, pet_detail, ui_copy) = match item.get("type").and_then(Value::as_str)
                {
                    Some("plan" | "reasoning") => (
                        "planning",
                        "正在思考与拆解步骤…".to_string(),
                        "Codex 正在思考",
                    ),
                    Some("mcpToolCall") => {
                        let (k, d) = super::approval_bridge::classify_tool_hint(&msg_text);
                        (k, d, "Codex 正在使用 MCP 工具")
                    }
                    Some("collabAgentToolCall" | "subAgentActivity") => (
                        "subagent",
                        "正在协同子 Agent 并行处理…".to_string(),
                        "Codex 正在与子 Agent 协作",
                    ),
                    Some("webSearch") => (
                        "searching",
                        format!("正在搜索：{}", value_text(item.get("query")))
                            .chars()
                            .take(48)
                            .collect(),
                        "Codex 正在搜索网络",
                    ),
                    Some("imageView") => (
                        "reading",
                        "正在查看图片与视觉素材…".to_string(),
                        "Codex 正在使用本机工具",
                    ),
                    Some("fileChange") => (
                        "coding",
                        msg_text.chars().take(48).collect(),
                        "Codex 正在使用本机工具",
                    ),
                    Some("commandExecution") => {
                        let (k, d) = super::approval_bridge::classify_tool_hint(&value_text(
                            item.get("command"),
                        ));
                        (k, d, "Codex 正在使用本机工具")
                    }
                    _ => {
                        let (k, d) = super::approval_bridge::classify_tool_hint(&msg_text);
                        (k, d, "Codex 正在使用本机工具")
                    }
                };
                state.status_message = ui_copy.into();
                state.pet_activity_kind = Some(pet_kind.into());
                state.pet_detail = Some(pet_detail);
                state.pet_intensity = Some(0.78);
            }
        }
        "item/completed" => {
            let item = params.get("item").cloned().unwrap_or(Value::Null);
            let item_id = value_text(item.get("id"));
            if !item_id.is_empty() {
                state.items.insert(item_id.clone(), item.clone());
            }
            match item.get("type").and_then(Value::as_str) {
                Some("agentMessage") => {
                    let raw_text = value_raw_text(item.get("text"));
                    let (act_clean, script) =
                        super::approval_bridge::extract_pet_act_script(&raw_text);
                    let (text, duet) = super::approval_bridge::extract_pet_duet_script(&act_clean);
                    if script.is_some() {
                        state.pet_script = script;
                    }
                    if duet.is_some() {
                        state.pet_duet = duet;
                    }
                    let phase = item
                        .get("phase")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    if let Some(existing) =
                        state.messages.iter_mut().find(|entry| entry.id == item_id)
                    {
                        existing.text = text;
                        existing.phase = phase;
                        existing.status = "completed".into();
                    } else if !text.is_empty() {
                        push_message(
                            &mut state,
                            CodexMessage {
                                id: item_id,
                                role: "assistant".into(),
                                text,
                                phase,
                                status: "completed".into(),
                            },
                        );
                    }
                }
                _ => {
                    if let Some(message) = activity_message(&item, "completed") {
                        upsert_message(&mut state, message);
                    }
                }
            }
        }
        "turn/diff/updated" => {
            state.turn_diff = value_raw_text(params.get("diff"));
        }
        "turn/plan/updated" => {
            let turn_id = value_text(params.get("turnId"));
            let mut lines = Vec::new();
            let explanation = value_text(params.get("explanation"));
            if !explanation.is_empty() {
                lines.push(explanation);
            }
            if let Some(plan) = params.get("plan").and_then(Value::as_array) {
                lines.extend(plan.iter().map(|step| {
                    let marker = match step.get("status").and_then(Value::as_str) {
                        Some("completed") => "✓",
                        Some("inProgress" | "in_progress") => "→",
                        _ => "○",
                    };
                    format!("{marker} {}", value_text(step.get("step")))
                }));
            }
            upsert_message(
                &mut state,
                CodexMessage {
                    id: format!("turn-plan:{turn_id}"),
                    role: "plan".into(),
                    text: lines.join("\n"),
                    phase: None,
                    status: "streaming".into(),
                },
            );
        }
        "serverRequest/resolved" => {
            let request_id = params.get("requestId").cloned().unwrap_or(Value::Null);
            let before =
                state.approvals.len() + state.input_requests.len() + state.elicitations.len();
            state
                .approvals
                .retain(|_, pending| pending.rpc_id != request_id);
            state
                .input_requests
                .retain(|_, pending| pending.rpc_id != request_id);
            state
                .elicitations
                .retain(|_, pending| pending.rpc_id != request_id);
            let after =
                state.approvals.len() + state.input_requests.len() + state.elicitations.len();
            if after < before {
                state.status = if after == 0 { "working" } else { "waiting" }.into();
                state.status_message = if after == 0 {
                    "等待项已由 Codex 处理，任务继续执行"
                } else {
                    "仍有请求等待你处理"
                }
                .into();
            }
        }
        "model/rerouted" => {
            let from = value_text(params.get("fromModel"));
            let to = value_text(params.get("toModel"));
            if !to.is_empty() {
                state.model = to.clone();
            }
            push_message(
                &mut state,
                CodexMessage {
                    id: Uuid::new_v4().to_string(),
                    role: "notice".into(),
                    text: format!("Codex 已自动从 {from} 切换到 {to}"),
                    phase: None,
                    status: "completed".into(),
                },
            );
        }
        "thread/compacted" => {
            push_message(
                &mut state,
                CodexMessage {
                    id: Uuid::new_v4().to_string(),
                    role: "notice".into(),
                    text: "对话上下文已压缩，可以继续工作".into(),
                    phase: None,
                    status: "completed".into(),
                },
            );
        }
        "warning" | "guardianWarning" => {
            let warning = value_text(params.get("message"));
            if !warning.is_empty() {
                push_message(
                    &mut state,
                    CodexMessage {
                        id: Uuid::new_v4().to_string(),
                        role: "warning".into(),
                        text: warning,
                        phase: None,
                        status: "completed".into(),
                    },
                );
            }
        }
        "configWarning" | "deprecationNotice" => {
            let summary = value_text(params.get("summary"));
            let details = value_text(params.get("details"));
            let text = [summary, details]
                .into_iter()
                .filter(|value| !value.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            if !text.is_empty() {
                push_message(
                    &mut state,
                    CodexMessage {
                        id: Uuid::new_v4().to_string(),
                        role: "warning".into(),
                        text,
                        phase: None,
                        status: "completed".into(),
                    },
                );
            }
        }
        "turn/completed" => {
            let turn_status = value_text(params.pointer("/turn/status"));
            if turn_status == "completed" {
                state.status = "completed".into();
                state.status_message = "Alice 已完成任务".into();
                state.pet_activity_kind = Some("completed".into());
                state.pet_detail = Some("已完成本轮任务".into());
                state.pet_intensity = Some(0.85);
            } else if turn_status == "interrupted" {
                state.status = "ready".into();
                state.status_message = "任务已中断，可以继续对话".into();
                state.pet_activity_kind = Some("resting".into());
                state.pet_detail = Some("已中断当前任务".into());
            } else {
                state.status = "error".into();
                state.status_message = params
                    .pointer("/turn/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("Codex 任务执行失败")
                    .into();
                state.pet_activity_kind = Some("error".into());
                state.pet_detail = Some("任务执行遇到错误".into());
            }
            state.turn_id = None;
            state.approvals.clear();
            state.input_requests.clear();
            state.elicitations.clear();
        }
        "error" => {
            state.status = "error".into();
            state.status_message = params
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("Codex 发生错误")
                .into();
        }
        _ => return,
    }
    drop(state);
    emit_snapshot(app, shared);
}

async fn read_loop(
    app: AppHandle,
    shared: Arc<CodexShared>,
    mut lines: Lines<BufReader<ChildStdout>>,
) {
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => match serde_json::from_str::<Value>(&line) {
                Ok(message) => handle_message(&app, &shared, message).await,
                Err(_) => continue,
            },
            Ok(None) => {
                let stderr = shared
                    .stderr_tail
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .trim()
                    .to_string();
                {
                    let mut state = shared
                        .state
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    if state.status != "disconnected" {
                        mark_runtime_stopped(&mut state, &stderr);
                    }
                }
                *shared.writer.lock().await = None;
                emit_snapshot(&app, &shared);
                break;
            }
            Err(error) => {
                let mut state = shared.state.lock().unwrap_or_else(|lock| lock.into_inner());
                mark_runtime_error(&mut state, format!("读取 Codex 事件失败：{error}"));
                drop(state);
                emit_snapshot(&app, &shared);
                break;
            }
        }
    }
}

async fn read_stderr(shared: Arc<CodexShared>, mut lines: Lines<BufReader<ChildStderr>>) {
    while let Ok(Some(line)) = lines.next_line().await {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let mut tail = shared
            .stderr_tail
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if !tail.is_empty() {
            tail.push_str(" | ");
        }
        tail.push_str(line);
        if tail.len() > 4_096 {
            let minimum = tail.len().saturating_sub(4_096);
            let keep_from = tail
                .char_indices()
                .find_map(|(index, _)| (index >= minimum).then_some(index))
                .unwrap_or(0);
            *tail = tail[keep_from..].to_string();
        }
    }
}

#[tauri::command]
pub fn codex_runtime_status(runtime: State<'_, CodexRuntime>) -> CodexSnapshot {
    snapshot(&runtime.0)
}

#[tauri::command]
pub async fn codex_list_threads(
    app: AppHandle,
    runtime: State<'_, CodexRuntime>,
) -> Result<CodexSnapshot, String> {
    request_thread_list(&runtime.0).await?;
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.status_message = "正在刷新历史对话".into();
    }
    emit_snapshot(&app, &runtime.0);
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn codex_new_thread(
    app: AppHandle,
    runtime: State<'_, CodexRuntime>,
    cwd: String,
) -> Result<CodexSnapshot, String> {
    let cwd = resolve_cwd(&app, &cwd)?;
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if state.turn_id.is_some() {
            return Err("请先完成或中断当前任务".into());
        }
        state.thread_id = None;
        state.messages.clear();
        state.approvals.clear();
        state.input_requests.clear();
        state.elicitations.clear();
        state.turn_diff.clear();
        state.cwd = cwd.to_string_lossy().into_owned();
        state.model.clear();
        state.status = "starting".into();
        state.status_message = "正在创建新对话".into();
    }
    request_thread_start(&runtime.0, &cwd.to_string_lossy()).await?;
    emit_snapshot(&app, &runtime.0);
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn codex_resume_thread(
    app: AppHandle,
    runtime: State<'_, CodexRuntime>,
    thread_id: String,
) -> Result<CodexSnapshot, String> {
    let thread_id = thread_id.trim();
    if thread_id.is_empty() {
        return Err("请选择要打开的历史对话".into());
    }
    let model_provider = {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if state.turn_id.is_some() {
            return Err("请先完成或中断当前任务".into());
        }
        state.messages.clear();
        state.approvals.clear();
        state.input_requests.clear();
        state.elicitations.clear();
        state.turn_diff.clear();
        state.status = "starting".into();
        state.status_message = "正在恢复历史对话".into();
        state
            .threads
            .iter()
            .find(|thread| thread.id == thread_id)
            .map(|thread| thread.model_provider.clone())
            .unwrap_or_default()
    };
    let mut params = json!({
        "threadId":thread_id,
        "excludeTurns":true,
        "approvalPolicy":"on-request",
        "approvalsReviewer":"user"
    });
    if !model_provider.is_empty() {
        params["modelProvider"] = Value::String(model_provider);
    }
    send_request(
        &runtime.0,
        "thread/resume",
        params,
        ClientRequest::ResumeThread,
    )
    .await?;
    emit_snapshot(&app, &runtime.0);
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn codex_start_runtime(
    app: AppHandle,
    runtime: State<'_, CodexRuntime>,
    cwd: String,
    home: Option<String>,
    agent_id: Option<String>,
    agent_name: Option<String>,
) -> Result<CodexSnapshot, String> {
    let home_path = home
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(std::path::Path::new);
    let ctx = local_homes::build_platform_context(
        "codex",
        home_path,
        agent_id.as_deref(),
        agent_name.as_deref(),
        None,
    );
    let (already_running, same_identity) = {
        let state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let prev_ctx = runtime
            .0
            .platform_ctx
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        (
            !matches!(state.status.as_str(), "disconnected" | "error"),
            prev_ctx.home == ctx.home && prev_ctx.agent_id == ctx.agent_id,
        )
    };
    if already_running && same_identity {
        return Ok(snapshot(&runtime.0));
    }
    if already_running && !same_identity {
        stop_now(&app);
        {
            let mut writer = runtime.0.writer.lock().await;
            *writer = None;
        }
        {
            let mut state = runtime
                .0
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.status = "disconnected".into();
            state.turn_id = None;
            state.thread_id = None;
            state.messages.clear();
            state.approvals.clear();
            state.input_requests.clear();
            state.elicitations.clear();
        }
    }
    *runtime
        .0
        .platform_ctx
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = ctx.clone();
    let binary = resolve_codex_binary().ok_or_else(|| {
        "未找到 Codex CLI。请先安装或更新 Codex，并确认 codex 命令可用。".to_string()
    })?;
    let cwd = resolve_cwd(&app, &cwd)?;
    let mut command = Command::new(&binary);
    command
        .arg("app-server")
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    local_homes::apply_alicerealm_env(&mut command, &ctx);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.as_std_mut().creation_flags(0x08000000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动 Codex app-server：{error}"))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Codex stdin 不可用".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Codex stdout 不可用".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Codex stderr 不可用".to_string())?;
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        *state = RuntimeState {
            binary: binary.to_string_lossy().into_owned(),
            status: "starting".into(),
            status_message: "正在连接 Codex".into(),
            cwd: cwd.to_string_lossy().into_owned(),
            ..RuntimeState::default()
        };
    }
    if let Ok(mut tail) = runtime.0.stderr_tail.lock() {
        tail.clear();
    }
    *runtime.0.writer.lock().await = Some(stdin);
    if let Ok(mut current) = runtime.0.child.lock() {
        if let Some(mut previous) = current.take() {
            let _ = previous.start_kill();
        }
        *current = Some(child);
    }
    let shared = runtime.0.clone();
    let reader_app = app.clone();
    tauri::async_runtime::spawn(read_loop(
        reader_app,
        shared,
        BufReader::new(stdout).lines(),
    ));
    tauri::async_runtime::spawn(read_stderr(
        runtime.0.clone(),
        BufReader::new(stderr).lines(),
    ));
    if let Err(error) = send_value(
        &runtime.0,
        json!({
            "method":"initialize",
            "id":INITIALIZE_REQUEST_ID,
            "params":{
                "clientInfo":{"name":"alicerealm_desktop","title":"AliceRealm","version":env!("CARGO_PKG_VERSION")},
                "capabilities":{"experimentalApi":true,"mcpServerOpenaiFormElicitation":true}
            }
        }),
    )
    .await
    {
        stop_now(&app);
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|lock| lock.into_inner());
        state.status = "error".into();
        state.status_message = format!("无法初始化 Codex app-server：{error}");
        drop(state);
        emit_snapshot(&app, &runtime.0);
        return Err(error);
    }
    let timeout_app = app.clone();
    let timeout_shared = runtime.0.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(15)).await;
        let timed_out = {
            let mut state = timeout_shared
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if state.status == "starting"
                && matches!(
                    state.status_message.as_str(),
                    "正在连接 Codex" | "正在准备 Codex 对话"
                )
            {
                mark_runtime_error(
                    &mut state,
                    "Codex app-server 启动超时，请检查 Codex 登录状态或更新 CLI".into(),
                );
                true
            } else {
                false
            }
        };
        if timed_out {
            if let Ok(mut child) = timeout_shared.child.lock() {
                if let Some(mut child) = child.take() {
                    let _ = child.start_kill();
                }
            }
            emit_snapshot(&timeout_app, &timeout_shared);
        }
    });
    emit_snapshot(&app, &runtime.0);
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn codex_start_turn(
    app: AppHandle,
    runtime: State<'_, CodexRuntime>,
    message: String,
    cwd: Option<String>,
) -> Result<CodexSnapshot, String> {
    let message = message.trim();
    if message.is_empty() {
        return Err("请输入要发送给 Codex 的内容".into());
    }
    if message.chars().count() > 32_000 {
        return Err("单条消息不能超过 32000 个字符".into());
    }
    let turn_cwd = resolve_cwd(&app, cwd.as_deref().unwrap_or_default())?;
    let turn_cwd = turn_cwd.to_string_lossy().into_owned();
    let ctx = runtime
        .0
        .platform_ctx
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    let (thread_id, should_inject_context) = {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if state.turn_id.is_some() {
            return Err("Codex 正在处理上一条消息".into());
        }
        let thread_id = state
            .thread_id
            .clone()
            .ok_or_else(|| "Alice 尚未连接，请稍后再试".to_string())?;
        let inject = !state
            .messages
            .iter()
            .any(|m| m.role == "assistant" && m.status == "completed" && !m.text.trim().is_empty());
        push_message(
            &mut state,
            CodexMessage {
                id: Uuid::new_v4().to_string(),
                role: "user".into(),
                text: message.into(),
                phase: None,
                status: "completed".into(),
            },
        );
        state.cwd = turn_cwd.clone();
        state.status = "working".into();
        state.status_message = "消息已发送，等待 Alice".into();
        (thread_id, inject)
    };
    let outbound_prompt = if should_inject_context && (ctx.home.is_some() || ctx.agent_id.is_some())
    {
        local_homes::wrap_first_turn_prompt(message, &ctx)
    } else {
        message.to_string()
    };
    let id = runtime.0.next_id.fetch_add(1, Ordering::SeqCst);
    send_value(
        &runtime.0,
        json!({
            "method":"turn/start",
            "id":id,
            "params":{
                "threadId":thread_id,
                "input":[{"type":"text","text":outbound_prompt}],
                "cwd":turn_cwd,
                "runtimeWorkspaceRoots":[turn_cwd]
            }
        }),
    )
    .await?;
    emit_snapshot(&app, &runtime.0);
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn codex_respond_approval(
    app: AppHandle,
    runtime: State<'_, CodexRuntime>,
    id: String,
    decision: String,
) -> Result<CodexSnapshot, String> {
    if !matches!(
        decision.as_str(),
        "accept" | "acceptForSession" | "decline" | "cancel"
    ) {
        return Err("不支持的 Codex 审批结果".into());
    }
    let (rpc_id, method, params) = {
        let state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let pending = state
            .approvals
            .get(&id)
            .ok_or_else(|| "Codex 权限请求已不存在".to_string())?;
        (
            pending.rpc_id.clone(),
            pending.public.method.clone(),
            pending.params.clone(),
        )
    };
    let result = if method == "item/permissions/requestApproval" {
        json!({
            "permissions": if matches!(decision.as_str(), "accept" | "acceptForSession") {
                params.get("permissions").cloned().unwrap_or_else(|| json!({}))
            } else {
                json!({})
            },
            "scope": if decision == "acceptForSession" { "session" } else { "turn" }
        })
    } else {
        json!({"decision":decision})
    };
    send_value(&runtime.0, json!({"id":rpc_id,"result":result})).await?;
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.approvals.remove(&id);
        let message = if matches!(decision.as_str(), "accept" | "acceptForSession") {
            "已同意，Codex 继续执行"
        } else {
            "已拒绝，Codex 正在处理结果"
        };
        continue_after_response(&mut state, message);
    }
    emit_snapshot(&app, &runtime.0);
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn codex_respond_user_input(
    app: AppHandle,
    runtime: State<'_, CodexRuntime>,
    id: String,
    answers: HashMap<String, Vec<String>>,
) -> Result<CodexSnapshot, String> {
    let pending = {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let pending = state
            .input_requests
            .remove(&id)
            .ok_or_else(|| "这个问题已经处理或失效".to_string())?;
        let missing_question = pending.public.questions.iter().find_map(|question| {
            let answered = answers
                .get(&question.id)
                .is_some_and(|values| values.iter().any(|value| !value.trim().is_empty()));
            (!answered).then(|| question.question.clone())
        });
        if let Some(question) = missing_question {
            state.input_requests.insert(id.clone(), pending);
            return Err(format!("请回答：{question}"));
        }
        pending
    };
    let result = answers
        .into_iter()
        .map(|(question_id, values)| {
            (
                question_id,
                json!({"answers": values.into_iter().map(|value| value.trim().to_string()).filter(|value| !value.is_empty()).collect::<Vec<_>>() }),
            )
        })
        .collect::<serde_json::Map<_, _>>();
    if let Err(error) = send_value(
        &runtime.0,
        json!({"id":pending.rpc_id,"result":{"answers":result}}),
    )
    .await
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|lock| lock.into_inner());
        state.input_requests.insert(id, pending);
        return Err(error);
    }
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        continue_after_response(&mut state, "回答已发送，Codex 继续处理任务");
    }
    emit_snapshot(&app, &runtime.0);
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn codex_respond_elicitation(
    app: AppHandle,
    runtime: State<'_, CodexRuntime>,
    id: String,
    action: String,
    content: Value,
) -> Result<CodexSnapshot, String> {
    if !matches!(action.as_str(), "accept" | "decline" | "cancel") {
        return Err("不支持的 MCP 输入结果".into());
    }
    if action == "accept" && !content.is_object() {
        return Err("MCP 表单结果必须是一个对象".into());
    }
    let pending = {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state
            .elicitations
            .remove(&id)
            .ok_or_else(|| "这个 MCP 输入请求已经处理或失效".to_string())?
    };
    let result_content = if action == "accept" {
        content
    } else {
        Value::Null
    };
    if let Err(error) = send_value(
        &runtime.0,
        json!({"id":pending.rpc_id,"result":{"action":action,"content":result_content,"_meta":null}}),
    )
    .await
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|lock| lock.into_inner());
        state.elicitations.insert(id, pending);
        return Err(error);
    }
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        continue_after_response(&mut state, "MCP 输入已返回，Codex 继续处理任务");
    }
    emit_snapshot(&app, &runtime.0);
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn codex_interrupt_turn(
    app: AppHandle,
    runtime: State<'_, CodexRuntime>,
) -> Result<CodexSnapshot, String> {
    let (thread_id, turn_id) = {
        let state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        (
            state
                .thread_id
                .clone()
                .ok_or_else(|| "没有活动的 Codex 对话".to_string())?,
            state
                .turn_id
                .clone()
                .ok_or_else(|| "Codex 当前没有正在执行的任务".to_string())?,
        )
    };
    let id = runtime.0.next_id.fetch_add(1, Ordering::SeqCst);
    send_value(
        &runtime.0,
        json!({"method":"turn/interrupt","id":id,"params":{"threadId":thread_id,"turnId":turn_id}}),
    )
    .await?;
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.status_message = "正在中断 Codex 任务".into();
    }
    emit_snapshot(&app, &runtime.0);
    Ok(snapshot(&runtime.0))
}

#[tauri::command]
pub async fn codex_stop_runtime(
    app: AppHandle,
    runtime: State<'_, CodexRuntime>,
) -> Result<CodexSnapshot, String> {
    stop_now(&app);
    {
        let mut writer = runtime.0.writer.lock().await;
        *writer = None;
    }
    {
        let mut state = runtime
            .0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.status = "disconnected".into();
        state.status_message = "未启用内嵌 Codex 对话".into();
        state.turn_id = None;
        state.approvals.clear();
        state.input_requests.clear();
        state.elicitations.clear();
    }
    emit_snapshot(&app, &runtime.0);
    Ok(snapshot(&runtime.0))
}

pub fn stop_now(app: &AppHandle) {
    let Some(runtime) = app.try_state::<CodexRuntime>() else {
        return;
    };
    if let Ok(mut child) = runtime.0.child.lock() {
        if let Some(mut child) = child.take() {
            let _ = child.start_kill();
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pet_state_mapping_is_bounded() {
        assert_eq!(pet_status("working"), "working");
        assert_eq!(pet_status("waiting"), "waiting");
        assert_eq!(pet_status("error"), "blocked");
        assert_eq!(pet_status("unknown"), "resting");
    }

    #[test]
    fn cwd_validation_rejects_missing_directories() {
        assert!(validate_cwd("this-directory-must-not-exist-alicerealm").is_err());
    }

    #[test]
    fn approval_titles_distinguish_file_network_and_command() {
        assert_eq!(
            approval_title("item/fileChange/requestApproval", &json!({})),
            "Codex 请求修改文件"
        );
        assert_eq!(
            approval_title(
                "item/commandExecution/requestApproval",
                &json!({"networkApprovalContext":{}})
            ),
            "Codex 请求访问网络"
        );
        assert_eq!(
            approval_title("item/commandExecution/requestApproval", &json!({})),
            "Codex 请求执行命令"
        );
    }

    #[test]
    fn approval_details_preserve_permissions_actions_and_diffs() {
        let details = permission_details(&json!({
            "permissions": {
                "network": {"enabled": true},
                "fileSystem": {"read": ["C:\\read"], "write": ["C:\\write"]}
            }
        }));
        assert!(details.contains(&"允许访问网络".to_string()));
        assert!(details.contains(&"读取：C:\\read".to_string()));
        assert!(details.contains(&"写入：C:\\write".to_string()));
        assert_eq!(
            command_action_text(
                &json!({"type":"search","command":"rg foo","query":"foo","path":"src"})
            ),
            "搜索 foo（位置：src）：rg foo"
        );
        let changes = file_changes(Some(&json!({
            "changes":[{"path":"src/main.rs","kind":"update","diff":"+hello"}]
        })));
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].path, "src/main.rs");
        assert_eq!(changes[0].diff, "+hello");
    }

    #[test]
    fn history_parser_keeps_user_agent_and_activity_items() {
        let messages = history_messages(&[json!({
            "items":[
                {"type":"userMessage","id":"u1","content":[{"type":"text","text":"hello"}]},
                {"type":"agentMessage","id":"a1","text":"hi","phase":"final_answer"},
                {"type":"commandExecution","id":"c1","command":"cargo test","status":"completed"}
            ]
        })]);
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0].role, "user");
        assert_eq!(messages[0].text, "hello");
        assert_eq!(messages[1].role, "assistant");
        assert_eq!(messages[2].role, "activity");
    }

    #[test]
    fn activity_projection_covers_agent_protocol_without_private_reasoning() {
        let reasoning = activity_message(
            &json!({
                "type":"reasoning",
                "id":"r1",
                "summary":["Checked the request"],
                "content":["private reasoning must not be rendered"]
            }),
            "completed",
        )
        .expect("reasoning should be projected");
        assert_eq!(reasoning.role, "reasoning");
        assert_eq!(reasoning.text, "Checked the request");
        assert!(!reasoning.text.contains("private reasoning"));

        let mcp = activity_message(
            &json!({"type":"mcpToolCall","id":"m1","server":"files","tool":"read","status":"inProgress"}),
            "running",
        )
        .expect("MCP activity should be projected");
        assert_eq!(mcp.text, "MCP 工具：files / read");

        let search = activity_message(
            &json!({"type":"webSearch","id":"w1","query":"AliceRealm"}),
            "completed",
        )
        .expect("search should be projected");
        assert_eq!(search.text, "网络搜索：AliceRealm");
    }

    #[test]
    fn user_input_parser_preserves_options_and_secret_boundary() {
        let questions = parse_questions(&json!({
            "questions":[{
                "id":"account",
                "header":"Account",
                "question":"Choose one",
                "isOther":true,
                "isSecret":true,
                "options":[{"label":"Personal","description":"Use your account"}]
            }]
        }));
        assert_eq!(questions.len(), 1);
        assert_eq!(questions[0].id, "account");
        assert!(questions[0].is_other);
        assert!(questions[0].is_secret);
        assert_eq!(questions[0].options[0].label, "Personal");
    }

    #[test]
    fn thread_summary_uses_name_preview_and_runtime_metadata() {
        let thread = thread_summary(&json!({
            "id":"thr_1",
            "name":"Release",
            "preview":"Prepare release",
            "cwd":"C:\\work",
            "model":"gpt-test",
            "modelProvider":"openai",
            "status":{"type":"idle"},
            "updatedAt":42
        }));
        assert_eq!(thread.id, "thr_1");
        assert_eq!(thread.name, "Release");
        assert_eq!(thread.status, "idle");
        assert_eq!(thread.model_provider, "openai");
        assert_eq!(thread.updated_at, 42);
    }

    #[test]
    fn crashed_runtime_clears_stale_interactions_and_can_restart() {
        let mut state = RuntimeState {
            status: "working".into(),
            status_message: "Codex 正在执行".into(),
            thread_id: Some("thread-1".into()),
            turn_id: Some("turn-1".into()),
            turn_diff: "+stale".into(),
            ..RuntimeState::default()
        };
        state.approvals.insert(
            "approval-1".into(),
            PendingApproval {
                public: CodexApproval {
                    id: "approval-1".into(),
                    method: "item/commandExecution/requestApproval".into(),
                    title: "Codex 请求执行命令".into(),
                    reason: String::new(),
                    command: "cargo test".into(),
                    cwd: String::new(),
                    thread_id: "thread-1".into(),
                    turn_id: "turn-1".into(),
                    network_host: String::new(),
                    network_protocol: String::new(),
                    grant_root: String::new(),
                    command_actions: Vec::new(),
                    permission_details: Vec::new(),
                    file_changes: Vec::new(),
                },
                rpc_id: json!(1),
                params: json!({}),
            },
        );
        state.pending_requests.insert(2, ClientRequest::ListThreads);

        mark_runtime_stopped(&mut state, "process crashed");

        assert_eq!(state.status, "error");
        assert!(state.status_message.contains("process crashed"));
        assert_eq!(state.thread_id.as_deref(), Some("thread-1"));
        assert!(state.turn_id.is_none());
        assert!(state.approvals.is_empty());
        assert!(state.pending_requests.is_empty());
        assert!(state.items.is_empty());
        assert!(state.turn_diff.is_empty());
    }
}
