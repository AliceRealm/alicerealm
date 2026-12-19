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

pub fn set_active_account_scope(app: &AppHandle, scope: BridgeAccountScope) {
    if let Some(runtime) = app.try_state::<ApprovalRuntime>() {
        if let Ok(mut guard) = runtime.0.active_scope.lock() {
            *guard = scope;
        }
    }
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
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRuntimeStatus {
    agent_id: String,
    runtime_instance_id: String,
    agent_label: String,
    status: String,
    last_activity_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLinkSnapshot {
    enabled: bool,
    controller: String,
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
    let mut statuses = shared
        .agent_statuses
        .lock()
        .map_err(|_| "Agent status unavailable".to_string())?;
    statuses.retain(|_, status| now.saturating_sub(status.last_activity_at) <= timeout_ms);
    let mut agents = statuses.values().cloned().collect::<Vec<_>>();
    agents.sort_by_key(|status| -status.last_activity_at);
    let active = if preferences.agent_controller == "auto" {
        agents.first().cloned()
    } else {
        agents
            .iter()
            .find(|status| status.runtime_instance_id == preferences.agent_controller)
            .cloned()
    };
    Ok(AgentLinkSnapshot {
        enabled: preferences.agent_link_enabled,
        controller: preferences.agent_controller.clone(),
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
    if snapshot.enabled {
        if let Some(window) = app.get_webview_window("pet") {
            let _ = window.emit("pet-agent-status", &snapshot);
        }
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
                "base_url":shared.base_url,
                "active_account_id":scope.account_id,
                "active_email":scope.account_email
            }}),
        );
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
        if let Err(message) = check_account_scope(&scope, Some(&agent_id), None, true) {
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

pub fn update_embedded_agent_status(app: &AppHandle, status: &str) {
    if !AGENT_STATUS_VALUES.contains(&status) {
        return;
    }
    let Some(runtime) = app.try_state::<ApprovalRuntime>() else {
        return;
    };
    if let Ok(mut statuses) = runtime.0.agent_statuses.lock() {
        statuses.insert(
            "codex-app-server".into(),
            AgentRuntimeStatus {
                agent_id: "codex".into(),
                runtime_instance_id: "codex-app-server".into(),
                agent_label: "Codex · AliceRealm App".into(),
                status: status.into(),
                last_activity_at: now_ms(),
            },
        );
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
        };
        assert!(check_account_scope(&scope, Some("3811"), Some("owner@qq.com"), true).is_ok());
        assert!(check_account_scope(&scope, Some("9999"), Some("owner@qq.com"), true).is_err());
        assert!(check_account_scope(&scope, None, Some("other@163.com"), true).is_err());
        // Legacy Codex pet hook sends non-numeric label "codex".
        assert!(check_account_scope(&scope, Some("codex"), None, true).is_ok());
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
            last_activity_at,
        }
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
}
