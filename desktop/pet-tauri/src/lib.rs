use std::{
    fs,
    io::{Read, Write},
    net::{TcpStream, ToSocketAddrs},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicI64, Ordering},
        Mutex,
    },
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use url::Url;
use uuid::Uuid;

mod mini_chat;
mod pet_bridge;
mod pet_protocol;

use pet_bridge::PetBridgeRuntime;
use pet_protocol::{
    clean_single_line_text, sanitize_duet_script_value, sanitize_event_type, sanitize_pet_id,
    valid_device_token,
};

pub const DEFAULT_API_ORIGIN: &str = "https://app.alicerealm.com";
pub const DEFAULT_PET_STREAM_URL: &str = "wss://stream.alicerealm.com/api/v2/pet/events/ws";

const SOLO_WINDOW_WIDTH: f64 = 284.0;
const SOLO_WINDOW_HEIGHT: f64 = 296.0;
const DUET_WINDOW_WIDTH: f64 = 468.0;
const DUET_WINDOW_HEIGHT: f64 = 356.0;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PetDeviceConfig {
    #[serde(default)]
    pub device_id: Option<String>,
    pub device_token: String,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub agent_name: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub api_origin: Option<String>,
    #[serde(default)]
    pub ws_url: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(default)]
pub struct PetPreferences {
    pub pet_id: String,
    pub pet3d: Option<bool>,
    pub size: String,
    pub motion: String,
    pub animation_speed: f64,
    pub agent_link_enabled: bool,
    pub agent_controller: String,
    pub agent_idle_timeout_seconds: u64,
    pub agent_completion_alerts: bool,
    pub agent_do_not_disturb: bool,
    pub global_shortcuts_enabled: bool,
}

impl Default for PetPreferences {
    fn default() -> Self {
        Self {
            pet_id: "alice-orbit".into(),
            pet3d: None,
            size: "medium".into(),
            motion: "full".into(),
            animation_speed: 1.0,
            agent_link_enabled: true,
            agent_controller: "auto".into(),
            agent_idle_timeout_seconds: 90,
            agent_completion_alerts: true,
            agent_do_not_disturb: false,
            global_shortcuts_enabled: false,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(default)]
struct PetWindowState {
    x: Option<i32>,
    y: Option<i32>,
    visible: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
struct PetConnectionEvent {
    state: &'static str,
    message: String,
}

#[derive(Clone, Debug, Serialize)]
struct DesktopPetStatus {
    paired: bool,
    visible: bool,
    passthrough: bool,
    pairing_active: bool,
    connection_state: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PetAction {
    pub receiver_agent_id: String,
    pub receiver_name: String,
    pub event_type: String,
    pub message: String,
    pub gift_id: String,
    pub emote_id: String,
    pub reply_to_interaction_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duet_beats: Option<Value>,
}

#[derive(Debug, Serialize)]
struct InteractionPayload {
    #[serde(skip_serializing_if = "String::is_empty")]
    message: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    gift_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    emote_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    reply_to_interaction_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    sender_name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    sender_pet_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    duet_beats: Option<Value>,
}

#[derive(Debug, Serialize)]
struct InteractionRequest {
    request_id: String,
    receiver_agent_id: String,
    event_type: String,
    payload: InteractionPayload,
}

#[derive(Debug, Deserialize)]
struct ApiEnvelope {
    error: Option<ApiError>,
}

#[derive(Debug, Deserialize)]
struct ApiError {
    message: String,
}

pub struct PetRuntime {
    pub client: Client,
    pub connection_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pub passthrough: AtomicBool,
    pub duet_mode: AtomicBool,
    pub solo_anchor_pos: Mutex<Option<(i32, i32)>>,
    pub connection_state: Mutex<String>,
    pub active_agent_id: Mutex<Option<String>>,
    pub account_menu_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    pub pending_action: Mutex<Option<PetAction>>,
    pub last_saved_pos: Mutex<Option<(i32, i32)>>,
    pub last_window_save_ms: AtomicI64,
    pub cursor: AtomicI64,
}

impl PetRuntime {
    fn new() -> Self {
        Self {
            client: Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .expect("AliceRealm Pet HTTP client configuration failed"),
            connection_task: Mutex::new(None),
            passthrough: AtomicBool::new(false),
            duet_mode: AtomicBool::new(false),
            solo_anchor_pos: Mutex::new(None),
            connection_state: Mutex::new("offline".into()),
            active_agent_id: Mutex::new(None),
            account_menu_item: Mutex::new(None),
            pending_action: Mutex::new(None),
            last_saved_pos: Mutex::new(None),
            last_window_save_ms: AtomicI64::new(0),
            cursor: AtomicI64::new(0),
        }
    }
}

pub fn user_home_dir() -> Result<PathBuf, String> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .ok_or_else(|| "无法解析用户主目录".into())
}

pub fn pet_data_dir() -> Result<PathBuf, String> {
    if let Some(dir) = std::env::var_os("ALICEREALM_PET_DIR") {
        let p = PathBuf::from(dir);
        if !p.as_os_str().is_empty() {
            return Ok(p);
        }
    }
    Ok(user_home_dir()?.join(".alicerealm").join("pet"))
}

fn device_config_path() -> Result<PathBuf, String> {
    Ok(pet_data_dir()?.join("device.json"))
}

fn preferences_path() -> Result<PathBuf, String> {
    Ok(pet_data_dir()?.join("preferences.json"))
}

fn sanitize_agent_file_id(agent_id: Option<&str>) -> Option<String> {
    let raw = agent_id?.trim();
    if raw.is_empty() || raw.len() > 64 {
        return None;
    }
    if raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Some(raw.to_string())
    } else {
        None
    }
}

fn preferences_path_for_agent(agent_id: Option<&str>) -> Result<PathBuf, String> {
    if let Some(id) = sanitize_agent_file_id(agent_id) {
        return Ok(pet_data_dir()?.join(format!("preferences-{id}.json")));
    }
    preferences_path()
}

fn active_agent_id_from_device() -> Option<String> {
    load_device_config()
        .and_then(|c| c.agent_id)
        .and_then(|s| sanitize_agent_file_id(Some(&s)))
}

fn window_state_path() -> Result<PathBuf, String> {
    Ok(pet_data_dir()?.join("window-state.json"))
}

pub fn load_device_config() -> Option<PetDeviceConfig> {
    let path = device_config_path().ok()?;
    let data = fs::read_to_string(path).ok()?;
    let cfg: PetDeviceConfig = serde_json::from_str(&data).ok()?;
    if valid_device_token(cfg.device_token.trim()) {
        Some(cfg)
    } else {
        None
    }
}

pub fn current_bound_agent_label(_app: &AppHandle) -> Option<String> {
    let cfg = load_device_config()?;
    let name = cfg
        .agent_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let host = cfg.host.as_deref().map(str::trim).filter(|s| !s.is_empty());
    match (name, host) {
        (Some(n), Some(h)) if !n.to_ascii_lowercase().contains(&h.to_ascii_lowercase()) => {
            Some(format!("{n} · {h}"))
        }
        (Some(n), _) => Some(n.to_string()),
        (None, Some(h)) => Some(h.to_string()),
        (None, None) => None,
    }
}

pub fn load_pet_preferences(_app: &AppHandle) -> Result<PetPreferences, String> {
    let agent_id = active_agent_id_from_device();
    let scoped = preferences_path_for_agent(agent_id.as_deref())?;
    let path = if scoped.exists() {
        scoped
    } else {
        let legacy = preferences_path()?;
        if !legacy.exists() {
            return Ok(PetPreferences::default());
        }
        legacy
    };
    let data = fs::read_to_string(path).map_err(|err| err.to_string())?;
    let mut prefs: PetPreferences = serde_json::from_str(&data).unwrap_or_default();
    if sanitize_pet_id(&prefs.pet_id).is_none() {
        prefs.pet_id = "alice-orbit".into();
    }
    Ok(prefs)
}

pub(crate) fn save_pet_preferences(prefs: &PetPreferences) -> Result<(), String> {
    let agent_id = active_agent_id_from_device();
    let path = preferences_path_for_agent(agent_id.as_deref())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let data = serde_json::to_vec_pretty(prefs).map_err(|err| err.to_string())?;
    fs::write(path, data).map_err(|err| err.to_string())
}

fn load_window_state() -> PetWindowState {
    let Ok(path) = window_state_path() else {
        return PetWindowState::default();
    };
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_window_state(state: &PetWindowState) {
    let Ok(path) = window_state_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(data) = serde_json::to_vec_pretty(state) {
        let _ = fs::write(path, data);
    }
}

fn persist_window_position(x: i32, y: i32) {
    let mut state = load_window_state();
    state.x = Some(x);
    state.y = Some(y);
    save_window_state(&state);
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn emit_preferences_to_windows(app: &AppHandle, prefs: &PetPreferences) {
    if let Some(window) = app.get_webview_window("pet") {
        let _ = window.emit("pet-preferences", prefs);
    }
    if let Some(mini) = app.get_webview_window("pet-mini") {
        let _ = mini.emit("pet-preferences", prefs);
    }
}

fn desktop_app_bridge_alive() -> bool {
    let Ok(home) = user_home_dir() else {
        return false;
    };
    let path = home.join(".alicerealm").join("app").join("bridge.json");
    let Ok(text) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    let (Some(base_url), Some(token)) = (
        val.get("base_url").and_then(Value::as_str),
        val.get("bridge_token").and_then(Value::as_str),
    ) else {
        return false;
    };
    let Ok(url) = Url::parse(base_url) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let Some(port) = url.port() else {
        return false;
    };
    let addr = match (host, port)
        .to_socket_addrs()
        .ok()
        .and_then(|mut it| it.next())
    {
        Some(a) => a,
        None => return false,
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET /bridge/v1/status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp = String::new();
    let _ = stream.read_to_string(&mut resp);
    resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200")
}

fn emit_connection(app: &AppHandle, state: &'static str, message: impl Into<String>) {
    let message = message.into();
    if let Some(rt) = app.try_state::<PetRuntime>() {
        if let Ok(mut cur) = rt.connection_state.lock() {
            *cur = state.into();
        }
    }
    if let Some(window) = app.get_webview_window("pet") {
        let _ = window.emit(
            "pet-connection",
            PetConnectionEvent {
                state,
                message: message.clone(),
            },
        );
    }
    if let Some(mini) = app.get_webview_window("pet-mini") {
        let _ = mini.emit("pet-connection", PetConnectionEvent { state, message });
    }
}

pub fn set_pet_visibility_internal(app: &AppHandle, visible: bool) -> Result<(), String> {
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "桌宠窗口不可用".to_string())?;
    if visible {
        window.show().map_err(|err| err.to_string())?;
        window.unminimize().map_err(|err| err.to_string())?;
    } else {
        window.hide().map_err(|err| err.to_string())?;
    }
    let mut state = load_window_state();
    state.visible = Some(visible);
    save_window_state(&state);
    Ok(())
}

pub fn set_pet_passthrough_internal(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "桌宠窗口不可用".to_string())?;
    window
        .set_ignore_cursor_events(enabled)
        .map_err(|err| err.to_string())?;
    if let Some(rt) = app.try_state::<PetRuntime>() {
        rt.passthrough.store(enabled, Ordering::SeqCst);
    }
    Ok(())
}

pub fn set_pet_appearance_internal(
    app: &AppHandle,
    pet_id: &str,
) -> Result<PetPreferences, String> {
    let clean = sanitize_pet_id(pet_id).ok_or_else(|| "不支持的桌宠外观".to_string())?;
    let mut prefs = load_pet_preferences(app).unwrap_or_default();
    prefs.pet_id = clean;
    save_pet_preferences(&prefs)?;
    emit_preferences_to_windows(app, &prefs);
    Ok(prefs)
}

fn format_tray_identity_label(cfg: Option<&PetDeviceConfig>) -> String {
    let Some(cfg) = cfg else {
        return "未配对".into();
    };
    let name = cfg
        .agent_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let id = cfg
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (name, id) {
        (Some(n), _) => n.to_string(),
        (None, Some(i)) => format!("Agent {i}"),
        (None, None) => "已配对".into(),
    }
}

fn update_tray_identity_display(app: &AppHandle, cfg: Option<&PetDeviceConfig>) {
    let label = format_tray_identity_label(cfg);
    if let Some(rt) = app.try_state::<PetRuntime>() {
        if let Ok(guard) = rt.account_menu_item.lock() {
            if let Some(item) = guard.as_ref() {
                let _ = item.set_text(format!("当前身份：{label}"));
            }
        }
    }
    if let Some(tray) = app.tray_by_id("pet-tray") {
        let _ = tray.set_tooltip(Some(format!("AliceRealm Pet · {label}")));
    }
}

fn extract_console_switch_url(raw_json: &str) -> Option<String> {
    let val: Value = serde_json::from_str(raw_json.trim()).ok()?;
    let candidate = val
        .get("data")
        .and_then(|d| d.get("console_url"))
        .and_then(Value::as_str)
        .or_else(|| val.get("console_url").and_then(Value::as_str))?;
    let trimmed = candidate.trim();
    if trimmed.starts_with("https://") && !trimmed.chars().any(char::is_whitespace) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

pub(crate) fn find_alicerealm_cli() -> PathBuf {
    if let Some(override_bin) = std::env::var_os("ALICEREALM_CLI_BIN") {
        let p = PathBuf::from(override_bin);
        if !p.as_os_str().is_empty() && p.exists() {
            return p;
        }
    }
    let bin_name = if cfg!(windows) {
        "alicerealm.exe"
    } else {
        "alicerealm"
    };
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(bin_name);
            if sibling.exists() {
                return sibling;
            }
        }
    }
    #[cfg(windows)]
    {
        let installed = PathBuf::from(r"D:\alicerealm\alicerealm.exe");
        if installed.exists() {
            return installed;
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(home) = user_home_dir() {
            let p = home.join(".alicerealm").join("bin").join(bin_name);
            if p.exists() {
                return p;
            }
        }
        let usr_local = PathBuf::from("/usr/local/bin").join(bin_name);
        if usr_local.exists() {
            return usr_local;
        }
    }
    PathBuf::from(bin_name)
}

pub(crate) fn hidden_command(program: &PathBuf) -> std::process::Command {
    #[allow(unused_mut)]
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn open_url_in_browser(url: &str) -> Result<(), String> {
    if !url.starts_with("https://") || url.chars().any(char::is_whitespace) {
        return Err("无效的安全链接".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|err| err.to_string())?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url)
            .spawn()
            .map_err(|err| err.to_string())?;
        Ok(())
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|err| err.to_string())?;
        Ok(())
    }
}

pub(crate) fn launch_account_switch_flow(app: AppHandle) {
    std::thread::spawn(move || {
        let cli = find_alicerealm_cli();
        let output = hidden_command(&cli)
            .args(["agent", "switch-account", "--format", "json"])
            .output();
        let Ok(out) = output else {
            emit_connection(&app, "offline", "未找到 alicerealm CLI，无法发起账号切换");
            return;
        };
        if !out.status.success() {
            emit_connection(&app, "offline", "发起账号切换失败，请先确认公共目录已登录");
            return;
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        let Some(url) = extract_console_switch_url(&stdout) else {
            emit_connection(&app, "offline", "平台未返回有效的切换验证链接");
            return;
        };
        if open_url_in_browser(&url).is_ok() {
            emit_connection(
                &app,
                "connecting",
                "已在浏览器打开切换验证页，完成后点击托盘「同步账号并重连」",
            );
        } else {
            emit_connection(
                &app,
                "offline",
                "无法自动打开浏览器，请运行 alicerealm agent switch-account",
            );
        }
    });
}

pub(crate) fn sync_account_and_reload(app: AppHandle) {
    std::thread::spawn(move || {
        let cli = find_alicerealm_cli();
        let _ = hidden_command(&cli)
            .args(["pet", "pair", "--format", "json"])
            .output();
        let _ = reload_device_connection(&app);
    });
}

fn sync_cloud_pet_preferences(app: AppHandle, cfg: PetDeviceConfig) {
    let api_origin = cfg
        .api_origin
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_API_ORIGIN)
        .to_string();
    let token = cfg.device_token.trim().to_string();
    let target_agent_id = cfg
        .agent_id
        .as_deref()
        .and_then(|s| sanitize_agent_file_id(Some(s)));
    let client = app
        .try_state::<PetRuntime>()
        .map(|rt| rt.client.clone())
        .unwrap_or_else(Client::new);
    tauri::async_runtime::spawn(async move {
        let Ok(resp) = client
            .get(format!("{api_origin}/api/v2/pet/preferences"))
            .bearer_auth(token)
            .send()
            .await
        else {
            return;
        };
        if !resp.status().is_success() {
            return;
        }
        let Ok(val) = resp.json::<Value>().await else {
            return;
        };
        let dnd = val
            .get("data")
            .and_then(|d| d.get("do_not_disturb"))
            .and_then(Value::as_bool)
            .or_else(|| val.get("do_not_disturb").and_then(Value::as_bool));
        let Some(dnd) = dnd else {
            return;
        };
        // Ignore late response if account switched while fetching.
        let current_agent_id = active_agent_id_from_device();
        if current_agent_id != target_agent_id {
            return;
        }
        let mut prefs = load_pet_preferences(&app).unwrap_or_default();
        if prefs.agent_do_not_disturb != dnd {
            prefs.agent_do_not_disturb = dnd;
            let _ = save_pet_preferences(&prefs);
            emit_preferences_to_windows(&app, &prefs);
        }
    });
}

pub(crate) fn push_cloud_pet_dnd(app: &AppHandle, dnd: bool) {
    let Some(cfg) = load_device_config() else {
        return;
    };
    let api_origin = cfg
        .api_origin
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_API_ORIGIN)
        .to_string();
    let token = cfg.device_token.trim().to_string();
    let client = app
        .try_state::<PetRuntime>()
        .map(|rt| rt.client.clone())
        .unwrap_or_else(Client::new);
    tauri::async_runtime::spawn(async move {
        let _ = client
            .put(format!("{api_origin}/api/v2/pet/preferences"))
            .bearer_auth(token)
            .json(&json!({ "do_not_disturb": dnd }))
            .send()
            .await;
    });
}

pub fn reload_device_connection(app: &AppHandle) -> bool {
    let cfg = load_device_config();
    update_tray_identity_display(app, cfg.as_ref());

    let new_agent_id = cfg
        .as_ref()
        .and_then(|c| c.agent_id.clone())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let new_agent_name = cfg
        .as_ref()
        .and_then(|c| c.agent_name.clone())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut account_changed = false;
    if let Some(rt) = app.try_state::<PetRuntime>() {
        if let Ok(mut active) = rt.active_agent_id.lock() {
            if *active != new_agent_id {
                *active = new_agent_id.clone();
                account_changed = true;
            }
        }
        if account_changed {
            rt.cursor.store(0, Ordering::SeqCst);
            if let Ok(mut pending) = rt.pending_action.lock() {
                *pending = None;
            }
        }
    }

    if account_changed {
        pet_bridge::clear_agent_activities(app);
        let prefs = load_pet_preferences(app).unwrap_or_default();
        sync_global_shortcuts(app, prefs.global_shortcuts_enabled);
        if let Some(window) = app.get_webview_window("pet") {
            let _ = window.emit(
                "pet-account-reset",
                json!({
                    "agentId": new_agent_id,
                    "agentName": new_agent_name,
                }),
            );
        }
        if let Some(mini) = app.get_webview_window("pet-mini") {
            let _ = mini.emit(
                "pet-account-reset",
                json!({
                    "agentId": new_agent_id,
                    "agentName": new_agent_name,
                }),
            );
        }
        emit_preferences_to_windows(app, &prefs);
    }

    if let Some(cfg) = cfg {
        start_pet_realtime(app.clone(), cfg.clone());
        sync_cloud_pet_preferences(app.clone(), cfg);
        true
    } else {
        if let Some(rt) = app.try_state::<PetRuntime>() {
            if let Ok(mut guard) = rt.connection_task.lock() {
                if let Some(task) = guard.take() {
                    task.abort();
                }
            }
        }
        emit_connection(
            app,
            "offline",
            "尚未配对桌宠设备（可点击托盘「同步账号并重连」或运行 alicerealm pet pair）",
        );
        false
    }
}

fn start_pet_realtime(app: AppHandle, cfg: PetDeviceConfig) {
    let Some(rt) = app.try_state::<PetRuntime>() else {
        return;
    };
    if let Ok(mut guard) = rt.connection_task.lock() {
        if let Some(old) = guard.take() {
            old.abort();
        }
        let token = cfg.device_token.trim().to_string();
        let ws_base = cfg
            .ws_url
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_PET_STREAM_URL.into());
        let client_app = app.clone();
        *guard = Some(tauri::async_runtime::spawn(async move {
            let mut backoff = 1_u64;
            loop {
                let cursor = client_app
                    .try_state::<PetRuntime>()
                    .map(|r| r.cursor.load(Ordering::SeqCst))
                    .unwrap_or(0);
                let Ok(mut url) = Url::parse(&ws_base) else {
                    emit_connection(&client_app, "offline", "桌宠流地址配置无效");
                    return;
                };
                url.query_pairs_mut()
                    .append_pair("token", &token)
                    .append_pair("cursor", &cursor.to_string());
                emit_connection(&client_app, "connecting", "正在连接桌宠实时通道");
                match connect_async(url.as_str()).await {
                    Ok((mut stream, _)) => {
                        backoff = 1;
                        emit_connection(&client_app, "connected", "桌宠实时通道已连接");
                        while let Some(msg) = stream.next().await {
                            match msg {
                                Ok(Message::Text(text)) => {
                                    let Ok(value) = serde_json::from_str::<Value>(text.as_ref())
                                    else {
                                        continue;
                                    };
                                    if value.get("type").and_then(Value::as_str)
                                        == Some("pet.interaction")
                                    {
                                        if let Some(window) = client_app.get_webview_window("pet") {
                                            let _ = window.emit("pet-interaction", value);
                                        }
                                    }
                                }
                                Ok(Message::Ping(payload)) => {
                                    if stream.send(Message::Pong(payload)).await.is_err() {
                                        break;
                                    }
                                }
                                Ok(Message::Close(_)) | Err(_) => break,
                                _ => {}
                            }
                        }
                    }
                    Err(tokio_tungstenite::tungstenite::Error::Http(resp))
                        if resp.status() == StatusCode::UNAUTHORIZED =>
                    {
                        emit_connection(
                            &client_app,
                            "offline",
                            "桌宠设备授权已失效，请重新运行 alicerealm pet pair",
                        );
                        return;
                    }
                    Err(_) => {}
                }
                emit_connection(
                    &client_app,
                    "offline",
                    format!("桌宠连接中断，{backoff} 秒后重试"),
                );
                tokio::time::sleep(Duration::from_secs(backoff)).await;
                backoff = (backoff * 2).min(30);
            }
        }));
    };
}

pub async fn send_pet_action(app: AppHandle, action: PetAction) -> Result<(), String> {
    let cfg = load_device_config()
        .ok_or_else(|| "尚未配对桌宠设备，请先运行 alicerealm pet pair".to_string())?;
    let api_origin = cfg
        .api_origin
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_API_ORIGIN);
    let sender_name = current_bound_agent_label(&app).unwrap_or_default();
    let sender_pet_id = load_pet_preferences(&app)
        .map(|p| {
            if p.pet3d == Some(true) {
                "ginger-cat".to_string()
            } else {
                p.pet_id
            }
        })
        .unwrap_or_else(|_| "alice-orbit".into());
    let client = app
        .try_state::<PetRuntime>()
        .map(|rt| rt.client.clone())
        .unwrap_or_else(Client::new);
    let gift_id = if action.event_type == "gift" && action.gift_id.trim().is_empty() {
        "star_prism".to_string()
    } else {
        action.gift_id
    };
    let emote_id = if action.event_type == "emote" && action.emote_id.trim().is_empty() {
        "sparkle_cheer".to_string()
    } else {
        action.emote_id
    };
    let post_once = |pet_id_val: String| {
        let client = client.clone();
        let url = format!("{api_origin}/api/v2/pet/interactions");
        let token = cfg.device_token.trim().to_string();
        let req = InteractionRequest {
            request_id: format!("pet-{}", Uuid::new_v4()),
            receiver_agent_id: action.receiver_agent_id.clone(),
            event_type: action.event_type.clone(),
            payload: InteractionPayload {
                message: action.message.clone(),
                gift_id: gift_id.clone(),
                emote_id: emote_id.clone(),
                reply_to_interaction_id: action.reply_to_interaction_id.clone(),
                sender_name: sender_name.clone(),
                sender_pet_id: pet_id_val,
                duet_beats: action.duet_beats.clone(),
            },
        };
        async move { client.post(url).bearer_auth(token).json(&req).send().await }
    };
    let mut resp = post_once(sender_pet_id.clone())
        .await
        .map_err(|err| err.to_string())?;
    if resp.status() == StatusCode::BAD_REQUEST
        && !matches!(
            sender_pet_id.as_str(),
            "" | "alice-orbit" | "alice-blue" | "realm-night"
        )
    {
        resp = post_once(String::new())
            .await
            .map_err(|err| err.to_string())?;
    }
    if resp.status() == StatusCode::UNAUTHORIZED {
        emit_connection(&app, "offline", "桌宠设备授权已失效，请重新配对");
        return Err("桌宠设备授权已失效".into());
    }
    if !resp.status().is_success() {
        let env = resp.json::<ApiEnvelope>().await.ok();
        return Err(env
            .and_then(|v| v.error)
            .map(|e| e.message)
            .unwrap_or_else(|| "桌宠互动发送失败".into()));
    }
    emit_connection(&app, "connected", "桌宠互动已发送");
    Ok(())
}

#[tauri::command]
async fn ack_pet_interaction(
    app: AppHandle,
    runtime: State<'_, PetRuntime>,
    interaction_id: String,
) -> Result<(), String> {
    let id = interaction_id
        .parse::<i64>()
        .ok()
        .filter(|v| *v > 0)
        .ok_or_else(|| "interaction_id 无效".to_string())?;
    let cfg = load_device_config().ok_or_else(|| "桌宠设备尚未配对".to_string())?;
    let api_origin = cfg
        .api_origin
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_API_ORIGIN);
    let resp = runtime
        .client
        .post(format!("{api_origin}/api/v2/pet/interactions/{id}/ack"))
        .bearer_auth(cfg.device_token.trim())
        .json(&json!({}))
        .send()
        .await
        .map_err(|err| err.to_string())?;
    if resp.status() == StatusCode::UNAUTHORIZED {
        emit_connection(&app, "offline", "桌宠设备授权已失效");
        return Err("桌宠设备授权已失效".into());
    }
    if !resp.status().is_success() {
        return Err("桌宠互动确认失败".into());
    }
    runtime.cursor.fetch_max(id, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
async fn confirm_pet_action(app: AppHandle, runtime: State<'_, PetRuntime>) -> Result<(), String> {
    let action = runtime
        .pending_action
        .lock()
        .map_err(|_| "确认状态不可用".to_string())?
        .take()
        .ok_or_else(|| "没有等待确认的桌宠互动".to_string())?;
    let sent_action = action.clone();
    send_pet_action(app.clone(), action).await?;
    if let Some(window) = app.get_webview_window("pet") {
        let _ = window.emit(
            "pet-action-resolved",
            json!({ "sent": true, "action": sent_action }),
        );
    }
    Ok(())
}

#[tauri::command]
fn cancel_pet_action(app: AppHandle, runtime: State<'_, PetRuntime>) -> Result<(), String> {
    runtime
        .pending_action
        .lock()
        .map_err(|_| "确认状态不可用".to_string())?
        .take();
    if let Some(window) = app.get_webview_window("pet") {
        let _ = window.emit("pet-action-resolved", json!({ "sent": false }));
    }
    Ok(())
}

#[tauri::command]
fn get_desktop_pet_preferences(app: AppHandle) -> Result<PetPreferences, String> {
    load_pet_preferences(&app)
}

#[tauri::command]
fn set_desktop_pet_appearance(
    app: AppHandle,
    pet_id: Option<String>,
    enabled: bool,
) -> Result<PetPreferences, String> {
    let mut prefs = load_pet_preferences(&app).unwrap_or_default();
    if let Some(id) = pet_id {
        prefs.pet_id = sanitize_pet_id(&id).ok_or_else(|| "不支持的桌宠外观".to_string())?;
    }
    prefs.pet3d = Some(enabled);
    save_pet_preferences(&prefs)?;
    emit_preferences_to_windows(&app, &prefs);
    Ok(prefs)
}

#[tauri::command]
async fn pet_gallery(
    runtime: State<'_, PetRuntime>,
    action: String,
    design: Option<Value>,
) -> Result<Value, String> {
    let cfg = load_device_config().ok_or("请先连接桌宠设备")?;
    let api_origin = cfg
        .api_origin
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_API_ORIGIN);
    let url = format!("{api_origin}/api/v2/pet/gallery");
    let request = match action.as_str() {
        "list" => runtime.client.get(url),
        "publish" => {
            let value = design.ok_or("请选择作品")?;
            if !value.is_object() || value.to_string().len() > 1024 {
                return Err("作品格式无效".into());
            }
            runtime.client.post(url).json(&value)
        }
        "withdraw" => runtime.client.delete(url),
        _ => return Err("未知集市操作".into()),
    };
    let response = request
        .bearer_auth(cfg.device_token.trim())
        .send()
        .await
        .map_err(|_| "集市连接失败")?;
    if !response.status().is_success() {
        return Err(format!("集市请求失败 ({})", response.status()));
    }
    let mut result: Value = response.json().await.map_err(|_| "集市数据无效")?;
    if !result["data"].is_array() {
        return Err("集市数据无效".into());
    }
    Ok(result["data"].take())
}

#[tauri::command]
fn desktop_agent_link_status(app: AppHandle) -> Result<Value, String> {
    Ok(pet_bridge::current_agent_snapshot(&app))
}

#[tauri::command]
fn desktop_pet_status(
    app: AppHandle,
    runtime: State<'_, PetRuntime>,
) -> Result<DesktopPetStatus, String> {
    let visible = app
        .get_webview_window("pet")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    let connection_state = runtime
        .connection_state
        .lock()
        .map(|s| s.clone())
        .unwrap_or_else(|_| "offline".into());
    Ok(DesktopPetStatus {
        paired: load_device_config().is_some(),
        visible,
        passthrough: runtime.passthrough.load(Ordering::SeqCst),
        pairing_active: false,
        connection_state,
    })
}

#[tauri::command]
fn set_desktop_pet_visibility(app: AppHandle, visible: bool) -> Result<(), String> {
    set_pet_visibility_internal(&app, visible)
}

#[tauri::command]
fn set_desktop_pet_passthrough(app: AppHandle, enabled: bool) -> Result<(), String> {
    set_pet_passthrough_internal(&app, enabled)
}

#[tauri::command]
fn pet_open_shell_module(app: AppHandle, module: String) -> Result<(), String> {
    match module.trim() {
        "messages" => mini_chat::open_mini_window(&app, Some("messages")),
        "pet" | "settings" => mini_chat::open_mini_window(&app, Some("settings")),
        "agent" => mini_chat::open_mini_window(&app, Some("agent")),
        _ => mini_chat::open_mini_window(&app, Some("agent")),
    }
}

#[tauri::command]
fn set_desktop_pet_stage_mode(
    app: AppHandle,
    runtime: State<'_, PetRuntime>,
    mode: String,
) -> Result<(), String> {
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "桌宠窗口不可用".to_string())?;
    let duet = mode.trim().eq_ignore_ascii_case("duet");
    let was_duet = runtime.duet_mode.swap(duet, Ordering::SeqCst);
    let scale = window.scale_factor().unwrap_or(1.0);
    if duet && !was_duet {
        if let Ok(pos) = window.outer_position() {
            if let Ok(mut anchor) = runtime.solo_anchor_pos.lock() {
                *anchor = Some((pos.x, pos.y));
            }
            let dx = (((DUET_WINDOW_WIDTH - SOLO_WINDOW_WIDTH) / 2.0) * scale).round() as i32;
            let dy = ((DUET_WINDOW_HEIGHT - SOLO_WINDOW_HEIGHT) * scale).round() as i32;
            let _ = window.set_position(tauri::PhysicalPosition::new(
                pos.x - dx,
                (pos.y - dy).max(0),
            ));
        }
        let _ = window.set_size(tauri::LogicalSize::new(
            DUET_WINDOW_WIDTH,
            DUET_WINDOW_HEIGHT,
        ));
    } else if !duet && was_duet {
        let _ = window.set_size(tauri::LogicalSize::new(
            SOLO_WINDOW_WIDTH,
            SOLO_WINDOW_HEIGHT,
        ));
        if let Ok(mut anchor) = runtime.solo_anchor_pos.lock() {
            if let Some((x, y)) = anchor.take() {
                let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
            }
        }
    }
    Ok(())
}

#[tauri::command]
async fn reply_pet_interaction(
    app: AppHandle,
    receiver_agent_id: String,
    event_type: String,
    message: Option<String>,
    reply_to_interaction_id: Option<String>,
) -> Result<(), String> {
    if receiver_agent_id
        .parse::<u64>()
        .ok()
        .filter(|v| *v > 0)
        .is_none()
    {
        return Err("好友 Agent ID 无效".into());
    }
    let clean_event =
        sanitize_event_type(&event_type).ok_or_else(|| "不支持的互动类型".to_string())?;
    let action = PetAction {
        receiver_agent_id,
        receiver_name: String::new(),
        event_type: clean_event.clone(),
        message: clean_single_line_text(message.as_deref(), 200),
        gift_id: if clean_event == "gift" {
            "star_prism".into()
        } else {
            String::new()
        },
        emote_id: if clean_event == "emote" {
            "sparkle_cheer".into()
        } else {
            String::new()
        },
        reply_to_interaction_id: reply_to_interaction_id.unwrap_or_default(),
        duet_beats: None,
    };
    send_pet_action(app, action).await
}

#[tauri::command]
fn move_desktop_pet_by(
    app: AppHandle,
    runtime: State<'_, PetRuntime>,
    dx: i32,
    dy: i32,
) -> Result<(i32, i32), String> {
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "桌宠窗口不可用".to_string())?;
    let step_x = dx.clamp(-80, 80);
    let step_y = dy.clamp(-80, 80);
    let pos = window.outer_position().map_err(|err| err.to_string())?;
    let size = window.outer_size().map_err(|err| err.to_string())?;
    let mut next_x = pos.x + step_x;
    let mut next_y = pos.y + step_y;
    if let Ok(Some(monitor)) = window.current_monitor() {
        let m_pos = monitor.position();
        let m_size = monitor.size();
        let min_x = m_pos.x;
        let min_y = m_pos.y;
        let max_x = (m_pos.x + m_size.width as i32 - size.width as i32).max(min_x);
        let max_y = (m_pos.y + m_size.height as i32 - size.height as i32).max(min_y);
        next_x = next_x.clamp(min_x, max_x);
        next_y = next_y.clamp(min_y, max_y);
    }
    window
        .set_position(tauri::PhysicalPosition::new(next_x, next_y))
        .map_err(|err| err.to_string())?;
    if !runtime.duet_mode.load(Ordering::SeqCst) {
        if let Ok(mut saved) = runtime.last_saved_pos.lock() {
            *saved = Some((next_x, next_y));
        }
    }
    Ok((next_x, next_y))
}

fn pet_shortcut_specs() -> [(Shortcut, &'static str); 5] {
    [
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyP),
            "toggle_visibility",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyT),
            "toggle_passthrough",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyA),
            "focus_keyboard",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Digit1),
            "play_scene",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Digit2),
            "toggle_duet",
        ),
    ]
}

pub(crate) fn sync_global_shortcuts(app: &AppHandle, enabled: bool) {
    let manager = app.global_shortcut();
    for (spec, _) in pet_shortcut_specs() {
        let _ = manager.unregister(spec);
    }
    if enabled {
        for (spec, _) in pet_shortcut_specs() {
            let _ = manager.register(spec);
        }
    }
}

fn dispatch_global_shortcut(app: &AppHandle, action: &str) {
    match action {
        "toggle_visibility" => {
            let cur = app
                .get_webview_window("pet")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            let _ = set_pet_visibility_internal(app, !cur);
        }
        "toggle_passthrough" => {
            let cur = app
                .try_state::<PetRuntime>()
                .map(|r| r.passthrough.load(Ordering::SeqCst))
                .unwrap_or(false);
            let next = !cur;
            let _ = set_pet_passthrough_internal(app, next);
            if let Some(window) = app.get_webview_window("pet") {
                let _ = window.emit(
                    "pet-global-shortcut",
                    json!({ "action": "passthrough", "enabled": next }),
                );
            }
        }
        _ => {
            let _ = set_pet_visibility_internal(app, true);
            if let Some(window) = app.get_webview_window("pet") {
                let _ = window.emit("pet-global-shortcut", json!({ "action": action }));
            }
        }
    }
}

// Re-export so unused warnings don't fire for protocol helpers reserved for callers.
#[allow(dead_code)]
fn _keep_sanitizers_linked() {
    let _ = sanitize_duet_script_value(None);
}

pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    let standalone = args.iter().any(|a| a == "--standalone");
    if !standalone && desktop_app_bridge_alive() {
        eprintln!("AliceRealm desktop app is already running; skipping duplicate standalone pet. Pass --standalone to force.");
        return;
    }

    tauri::Builder::default()
        .manage(PetRuntime::new())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = set_pet_visibility_internal(app, true);
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    for (spec, action) in pet_shortcut_specs() {
                        if shortcut == &spec {
                            dispatch_global_shortcut(app, action);
                            break;
                        }
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            ack_pet_interaction,
            confirm_pet_action,
            cancel_pet_action,
            get_desktop_pet_preferences,
            set_desktop_pet_appearance,
            pet_gallery,
            desktop_agent_link_status,
            desktop_pet_status,
            set_desktop_pet_visibility,
            set_desktop_pet_passthrough,
            pet_open_shell_module,
            set_desktop_pet_stage_mode,
            reply_pet_interaction,
            move_desktop_pet_by,
            mini_chat::pet_mini_toggle,
            mini_chat::pet_mini_hide,
            mini_chat::pet_mini_identity,
            mini_chat::pet_mini_agent_send,
            mini_chat::pet_mini_list_conversations,
            mini_chat::pet_mini_conversation_history,
            mini_chat::pet_mini_send_message,
            mini_chat::pet_mini_send_pet_interact,
            mini_chat::pet_mini_play_script,
            mini_chat::pet_mini_play_duet,
            mini_chat::pet_mini_switch_account,
            mini_chat::pet_mini_sync_account,
            mini_chat::pet_mini_get_settings,
            mini_chat::pet_mini_save_pet_settings,
            mini_chat::pet_mini_save_routes,
            mini_chat::pet_mini_save_platform_settings,
            mini_chat::pet_mini_trigger_action,
            mini_chat::pet_mini_update_3d_wardrobe
        ])
        .setup(|app| {
            let bridge = pet_bridge::start(app.handle().clone())?;
            app.manage(bridge);

            if let Some(window) = app.get_webview_window("pet") {
                let state = load_window_state();
                if let (Some(x), Some(y)) = (state.x, state.y) {
                    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
                }
                if state.visible == Some(false) {
                    let _ = window.hide();
                }
            }

            let account_status = MenuItem::with_id(
                app,
                "account_status",
                "当前身份：加载中…",
                false,
                None::<&str>,
            )?;
            let open_mini =
                MenuItem::with_id(app, "open_mini", "打开对话与消息", true, None::<&str>)?;
            let open_settings =
                MenuItem::with_id(app, "open_settings", "打开设置…", true, None::<&str>)?;
            let switch_account =
                MenuItem::with_id(app, "switch_account", "切换平台账号…", true, None::<&str>)?;
            let show_pet = MenuItem::with_id(app, "show_pet", "显示桌宠", true, None::<&str>)?;
            let hide_pet = MenuItem::with_id(app, "hide_pet", "隐藏桌宠", true, None::<&str>)?;
            let interactive =
                MenuItem::with_id(app, "pet_interactive", "允许拖动桌宠", true, None::<&str>)?;
            let passthrough =
                MenuItem::with_id(app, "pet_passthrough", "鼠标穿透", true, None::<&str>)?;
            let skin_orbit =
                MenuItem::with_id(app, "skin_orbit", "外观：Alice Orbit", true, None::<&str>)?;
            let skin_blue =
                MenuItem::with_id(app, "skin_blue", "外观：Alice Blue", true, None::<&str>)?;
            let skin_night =
                MenuItem::with_id(app, "skin_night", "外观：Realm Night", true, None::<&str>)?;
            let skin_cat = MenuItem::with_id(app, "skin_cat", "外观：橘子猫", true, None::<&str>)?;
            let skin_bunny =
                MenuItem::with_id(app, "skin_bunny", "外观：薄荷兔", true, None::<&str>)?;
            let toggle_3d =
                MenuItem::with_id(app, "toggle_3d", "切换 2D / 3D 橘子猫", true, None::<&str>)?;
            let reload =
                MenuItem::with_id(app, "reload_device", "同步账号并重连", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出桌宠", true, None::<&str>)?;
            if let Some(rt) = app.try_state::<PetRuntime>() {
                if let Ok(mut guard) = rt.account_menu_item.lock() {
                    *guard = Some(account_status.clone());
                }
            }
            let menu = Menu::with_items(
                app,
                &[
                    &account_status,
                    &open_mini,
                    &open_settings,
                    &switch_account,
                    &show_pet,
                    &hide_pet,
                    &interactive,
                    &passthrough,
                    &skin_orbit,
                    &skin_blue,
                    &skin_night,
                    &skin_cat,
                    &skin_bunny,
                    &toggle_3d,
                    &reload,
                    &quit,
                ],
            )?;

            if let Some(icon) = app.default_window_icon().cloned() {
                TrayIconBuilder::with_id("pet-tray")
                    .icon(icon)
                    .menu(&menu)
                    .tooltip("AliceRealm Pet")
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "open_mini" => {
                            let _ = mini_chat::open_mini_window(app, Some("agent"));
                        }
                        "open_settings" => {
                            let _ = mini_chat::open_mini_window(app, Some("settings"));
                        }
                        "switch_account" => {
                            launch_account_switch_flow(app.clone());
                        }
                        "show_pet" => {
                            let _ = set_pet_visibility_internal(app, true);
                        }
                        "hide_pet" => {
                            let _ = set_pet_visibility_internal(app, false);
                        }
                        "pet_interactive" => {
                            let _ = set_pet_passthrough_internal(app, false);
                        }
                        "pet_passthrough" => {
                            let _ = set_pet_passthrough_internal(app, true);
                        }
                        "skin_orbit" => {
                            let _ = set_pet_appearance_internal(app, "alice-orbit");
                        }
                        "skin_blue" => {
                            let _ = set_pet_appearance_internal(app, "alice-blue");
                        }
                        "skin_night" => {
                            let _ = set_pet_appearance_internal(app, "realm-night");
                        }
                        "skin_cat" => {
                            let _ = set_pet_appearance_internal(app, "ginger-cat");
                        }
                        "skin_bunny" => {
                            let _ = set_pet_appearance_internal(app, "mint-bunny");
                        }
                        "toggle_3d" => {
                            let next = load_pet_preferences(app)
                                .map(|p| p.pet3d != Some(true))
                                .unwrap_or(true);
                            let _ = set_desktop_pet_appearance(app.clone(), None, next);
                        }
                        "reload_device" => {
                            sync_account_and_reload(app.clone());
                        }
                        "quit" => {
                            if let Some(rt) = app.try_state::<PetBridgeRuntime>() {
                                pet_bridge::cleanup_bridge_file(&rt);
                            }
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let _ = set_pet_visibility_internal(tray.app_handle(), true);
                        }
                    })
                    .build(app)?;
            }

            let prefs = load_pet_preferences(app.handle()).unwrap_or_default();
            sync_global_shortcuts(app.handle(), prefs.global_shortcuts_enabled);
            let _ = reload_device_connection(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "pet-mini" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
                return;
            }
            if window.label() == "pet" {
                if let WindowEvent::Moved(pos) = event {
                    let app = window.app_handle();
                    if let Some(rt) = app.try_state::<PetRuntime>() {
                        if !rt.duet_mode.load(Ordering::SeqCst) {
                            if let Ok(mut saved) = rt.last_saved_pos.lock() {
                                *saved = Some((pos.x, pos.y));
                            }
                            let now = now_millis();
                            let prev = rt.last_window_save_ms.load(Ordering::Relaxed);
                            if now - prev >= 1500 {
                                rt.last_window_save_ms.store(now, Ordering::Relaxed);
                                persist_window_position(pos.x, pos.y);
                            }
                        }
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building AliceRealm Pet")
        .run(|app, event| {
            if matches!(
                event,
                tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
            ) {
                if let Some(rt) = app.try_state::<PetRuntime>() {
                    if let Ok(saved) = rt.last_saved_pos.lock() {
                        if let Some((x, y)) = *saved {
                            persist_window_position(x, y);
                        }
                    }
                }
                if let Some(rt) = app.try_state::<PetBridgeRuntime>() {
                    pet_bridge::cleanup_bridge_file(&rt);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preferences_path_scopes_by_valid_agent_id() {
        assert_eq!(
            sanitize_agent_file_id(Some("382558230368223232")),
            Some("382558230368223232".into())
        );
        assert_eq!(sanitize_agent_file_id(Some("../evil")), None);
        assert_eq!(sanitize_agent_file_id(Some("  ")), None);
        let scoped = preferences_path_for_agent(Some("382558230368223232")).unwrap();
        assert!(scoped.ends_with("preferences-382558230368223232.json"));
        let fallback = preferences_path_for_agent(Some("../evil")).unwrap();
        assert!(fallback.ends_with("preferences.json"));
    }

    #[test]
    fn extract_console_switch_url_accepts_only_https() {
        let nested =
            r#"{"data":{"console_url":"https://alicerealm.com/console?ticket=abc#nonce=xyz"}}"#;
        assert_eq!(
            extract_console_switch_url(nested).as_deref(),
            Some("https://alicerealm.com/console?ticket=abc#nonce=xyz")
        );
        let top = r#"{"console_url":"https://alicerealm.com/switch"}"#;
        assert_eq!(
            extract_console_switch_url(top).as_deref(),
            Some("https://alicerealm.com/switch")
        );
        assert_eq!(
            extract_console_switch_url(r#"{"data":{"console_url":"http://evil.test"}}"#),
            None
        );
        assert_eq!(
            extract_console_switch_url(r#"{"data":{"console_url":"https://a.test bad"}}"#),
            None
        );
    }

    #[test]
    fn tray_identity_label_handles_paired_and_unpaired() {
        assert_eq!(format_tray_identity_label(None), "未配对");
        let cfg = PetDeviceConfig {
            device_id: None,
            device_token: "arpd_1234567890".into(),
            agent_id: Some("382558230368223232".into()),
            agent_name: Some("WorkBuddy".into()),
            host: None,
            api_origin: None,
            ws_url: None,
        };
        assert_eq!(format_tray_identity_label(Some(&cfg)), "WorkBuddy");
    }
}
