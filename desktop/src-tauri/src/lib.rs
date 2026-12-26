use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicI64, Ordering},
        Arc, Mutex,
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
    AppHandle, Emitter, Manager, Runtime, State, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_updater::UpdaterExt;
use tokio_tungstenite::{connect_async, tungstenite::Message};
use url::Url;
use uuid::Uuid;

mod account_sessions;
mod approval_bridge;
mod codex_runtime;
mod desktop_api;
mod desktop_messages;
mod desktop_platform;
mod local_homes;
mod message_takeover;
mod universal_chat_runtime;
mod watch_routes;

pub(crate) const API_ORIGIN: &str = "https://app.alicerealm.com";
const PET_STREAM_URL: &str = "wss://stream.alicerealm.com/api/v2/pet/events/ws";
const DESKTOP_MESSAGE_STREAM_URL: &str = "wss://stream.alicerealm.com/api/v2/desktop/messages/ws";
const CREDENTIAL_SERVICE: &str = "com.alicerealm.desktop";
const CREDENTIAL_USER: &str = "pet-device-token";

const SOLO_WINDOW_WIDTH: f64 = 284.0;
const SOLO_WINDOW_HEIGHT: f64 = 296.0;
const DUET_WINDOW_WIDTH: f64 = 468.0;
const DUET_WINDOW_HEIGHT: f64 = 356.0;

struct PetRuntime {
    client: Client,
    connection_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pairing_active: std::sync::atomic::AtomicBool,
    passthrough: AtomicBool,
    duet_mode: AtomicBool,
    solo_anchor_pos: Mutex<Option<(i32, i32)>>,
    connection_state: Mutex<String>,
    pending_action: Mutex<Option<PetAction>>,
    last_saved_pos: Mutex<Option<(i32, i32)>>,
    cursor: AtomicI64,
}

struct DesktopMessageRuntime {
    connection_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    connection_state: Mutex<String>,
    connection_message: Mutex<String>,
    cursor: AtomicI64,
}

impl DesktopMessageRuntime {
    fn new() -> Self {
        Self {
            connection_task: Mutex::new(None),
            connection_state: Mutex::new("offline".into()),
            connection_message: Mutex::new("尚未连接实时消息".into()),
            cursor: AtomicI64::new(0),
        }
    }
}

struct UpdateRuntime {
    installing: AtomicBool,
}

impl UpdateRuntime {
    fn new() -> Self {
        Self {
            installing: AtomicBool::new(false),
        }
    }
}

impl PetRuntime {
    fn new() -> Self {
        Self {
            client: Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .expect("AliceRealm HTTP client configuration failed"),
            connection_task: Mutex::new(None),
            pairing_active: std::sync::atomic::AtomicBool::new(false),
            passthrough: AtomicBool::new(false),
            duet_mode: AtomicBool::new(false),
            solo_anchor_pos: Mutex::new(None),
            connection_state: Mutex::new("offline".into()),
            pending_action: Mutex::new(None),
            last_saved_pos: Mutex::new(None),
            cursor: AtomicI64::new(0),
        }
    }
}

#[derive(Debug, Deserialize)]
struct ApiEnvelope<T> {
    data: Option<T>,
    error: Option<ApiError>,
}

#[derive(Debug, Deserialize)]
struct ApiError {
    code: String,
    message: String,
}

#[derive(Debug, Deserialize)]
struct PairingInfo {
    pairing_id: String,
}

#[derive(Debug, Deserialize)]
struct PairingGrant {
    pairing: PairingInfo,
    pairing_secret: String,
    dashboard_url: String,
}

#[derive(Debug, Deserialize)]
struct PairingExchange {
    device_token: String,
}

#[derive(Clone, Debug, Serialize)]
struct PetConnectionEvent {
    state: &'static str,
    message: String,
}

#[derive(Clone, Debug, Serialize)]
struct DesktopMessageConnectionEvent {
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

#[derive(Clone, Debug, Serialize)]
struct DesktopDeviceAuthorizationStatus {
    authorized: bool,
    authorization_active: bool,
    state: String,
}

fn clamp_pet_move_delta(value: i32) -> i32 {
    value.clamp(-80, 80)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(default)]
struct PetPreferences {
    pet_id: String,
    pet3d: Option<bool>,
    size: String,
    motion: String,
    animation_speed: f64,
    agent_link_enabled: bool,
    agent_controller: String,
    agent_idle_timeout_seconds: u64,
    agent_completion_alerts: bool,
    agent_do_not_disturb: bool,
    global_shortcuts_enabled: bool,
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

#[derive(Clone, Debug, Serialize)]
struct DesktopUpdateStatus {
    current_version: String,
    available: bool,
    latest_version: Option<String>,
    notes: Option<String>,
    published_at: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
struct DesktopUpdateProgress {
    state: &'static str,
    downloaded: u64,
    total: Option<u64>,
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

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(default)]
struct PetWindowState {
    visible: bool,
    x: Option<i32>,
    y: Option<i32>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct PetAction {
    receiver_agent_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    receiver_name: String,
    event_type: String,
    message: String,
    gift_id: String,
    emote_id: String,
    reply_to_interaction_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    duet_beats: Option<Value>,
}

fn show_window<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let app_handle = app.clone();
    let target = label.to_string();
    let _ = app.run_on_main_thread(move || {
        let window = app_handle.get_webview_window(&target).or_else(|| {
            let config = app_handle
                .config()
                .app
                .windows
                .iter()
                .find(|item| item.label == target)?;
            WebviewWindowBuilder::from_config(&app_handle, config)
                .ok()?
                .build()
                .ok()
        });
        if let Some(window) = window {
            if window.is_minimized().unwrap_or(false) {
                let _ = window.unminimize();
            }
            let _ = window.show();
            let _ = window.set_focus();
        }
    });
}

fn show_main_module(app: &AppHandle, module: &str) {
    show_window(app, "main");
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("shell-navigate", module);
    }
}

fn finish_platform_flow(app: &AppHandle, module: &str) {
    if let Some(window) = app.get_webview_window("platform") {
        let _ = window.hide();
    }
    show_main_module(app, module);
}

pub(crate) fn set_pet_passthrough<R: Runtime>(
    app: &AppHandle<R>,
    enabled: bool,
) -> Result<(), String> {
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "桌宠窗口不可用".to_string())?;
    window
        .set_ignore_cursor_events(enabled)
        .map_err(|error| error.to_string())?;
    if let Some(runtime) = app.try_state::<PetRuntime>() {
        runtime.passthrough.store(enabled, Ordering::SeqCst);
    }
    Ok(())
}

fn shared_pet_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("ALICEREALM_PET_DIR") {
        let p = PathBuf::from(dir);
        if !p.as_os_str().is_empty() {
            return Some(p);
        }
    }
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|home| PathBuf::from(home).join(".alicerealm").join("pet"))
}

fn sanitize_pet_agent_id(agent_id: Option<&str>) -> Option<String> {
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

fn active_pet_agent_id() -> Option<String> {
    let path = shared_pet_dir()?.join("device.json");
    let raw = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    sanitize_pet_agent_id(val.get("agent_id").and_then(Value::as_str))
}

fn legacy_pet_preferences_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|directory| directory.join("pet-preferences.json"))
        .map_err(|error| error.to_string())
}

fn pet_preferences_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    if let Some(dir) = shared_pet_dir() {
        if let Some(id) = active_pet_agent_id() {
            return Ok(dir.join(format!("preferences-{id}.json")));
        }
        return Ok(dir.join("preferences.json"));
    }
    legacy_pet_preferences_path(app)
}

fn known_pet(id: &str) -> bool {
    static IDS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    IDS.get_or_init(|| {
        #[derive(serde::Deserialize)]
        struct Character {
            id: String,
        }
        serde_json::from_str::<Vec<Character>>(include_str!("../../../pkg/pet/characters.json"))
            .expect("invalid bundled pet catalog")
            .into_iter()
            .map(|pet| pet.id)
            .collect()
    })
    .iter()
    .any(|known| known == id)
}

fn validate_pet_preferences(value: PetPreferences) -> Result<PetPreferences, String> {
    if !known_pet(&value.pet_id) {
        return Err("不支持的桌宠素材包".into());
    }
    if !matches!(value.size.as_str(), "small" | "medium" | "large") {
        return Err("桌宠大小设置无效".into());
    }
    if !matches!(value.motion.as_str(), "full" | "reduced") {
        return Err("桌宠动态效果设置无效".into());
    }
    if !value.animation_speed.is_finite() || !(0.5..=1.5).contains(&value.animation_speed) {
        return Err("桌宠动画速度必须在 0.5 到 1.5 之间".into());
    }
    if value.agent_controller != "auto"
        && (value.agent_controller.is_empty()
            || value.agent_controller.len() > 128
            || !value
                .agent_controller
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || "-_.:".contains(character)))
    {
        return Err("Agent 控制器标识无效".into());
    }
    if !(15..=600).contains(&value.agent_idle_timeout_seconds) {
        return Err("Agent 空闲超时必须在 15 到 600 秒之间".into());
    }
    Ok(value)
}

fn load_pet_preferences<R: Runtime>(app: &AppHandle<R>) -> Result<PetPreferences, String> {
    let path = pet_preferences_path(app)?;
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if let Some(dir) = shared_pet_dir() {
                let fallback_shared = dir.join("preferences.json");
                if fallback_shared != path {
                    if let Ok(b) = fs::read(&fallback_shared) {
                        let prefs: PetPreferences =
                            serde_json::from_slice(&b).map_err(|e| e.to_string())?;
                        return validate_pet_preferences(prefs);
                    }
                }
            }
            if let Ok(legacy) = legacy_pet_preferences_path(app) {
                if legacy != path {
                    if let Ok(b) = fs::read(&legacy) {
                        let prefs: PetPreferences =
                            serde_json::from_slice(&b).map_err(|e| e.to_string())?;
                        return validate_pet_preferences(prefs);
                    }
                }
            }
            return Ok(PetPreferences::default());
        }
        Err(error) => return Err(error.to_string()),
    };
    let preferences = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    validate_pet_preferences(preferences)
}

pub(crate) fn save_pet_preferences<R: Runtime>(
    app: &AppHandle<R>,
    preferences: &PetPreferences,
) -> Result<(), String> {
    let path = pet_preferences_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(preferences).map_err(|error| error.to_string())?;
    fs::write(path, bytes).map_err(|error| error.to_string())
}

fn legacy_pet_window_state_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|directory| directory.join("pet-window-state.json"))
        .map_err(|error| error.to_string())
}

fn pet_window_state_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    if let Some(dir) = shared_pet_dir() {
        return Ok(dir.join("window-state.json"));
    }
    legacy_pet_window_state_path(app)
}

fn load_pet_window_state<R: Runtime>(app: &AppHandle<R>) -> PetWindowState {
    if let Ok(path) = pet_window_state_path(app) {
        if let Ok(bytes) = fs::read(&path) {
            return serde_json::from_slice(&bytes).unwrap_or_default();
        }
    }
    if let Ok(legacy) = legacy_pet_window_state_path(app) {
        if let Ok(bytes) = fs::read(&legacy) {
            return serde_json::from_slice(&bytes).unwrap_or_default();
        }
    }
    PetWindowState::default()
}

fn save_pet_window_state<R: Runtime>(app: &AppHandle<R>, state: &PetWindowState) {
    let Ok(path) = pet_window_state_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(state) {
        let _ = fs::write(path, bytes);
    }
}

pub(crate) fn persist_pet_visibility<R: Runtime>(app: &AppHandle<R>, visible: bool) {
    let mut state = load_pet_window_state(app);
    let duet_active = app
        .try_state::<PetRuntime>()
        .is_some_and(|runtime| runtime.duet_mode.load(Ordering::SeqCst));
    if !duet_active {
        if let Some(window) = app.get_webview_window("pet") {
            if let Ok(pos) = window.outer_position() {
                state.x = Some(pos.x);
                state.y = Some(pos.y);
            }
        }
    } else if let Some(runtime) = app.try_state::<PetRuntime>() {
        if let Ok(guard) = runtime.solo_anchor_pos.lock() {
            if let Some((ax, ay)) = *guard {
                state.x = Some(ax);
                state.y = Some(ay);
            }
        }
    }
    state.visible = visible;
    save_pet_window_state(app, &state);
}

fn persist_pet_position<R: Runtime>(app: &AppHandle<R>, x: i32, y: i32) {
    let (save_x, save_y) = if let Some(runtime) = app.try_state::<PetRuntime>() {
        if runtime.duet_mode.load(Ordering::SeqCst) {
            let scale = app
                .get_webview_window("pet")
                .and_then(|window| window.scale_factor().ok())
                .unwrap_or(1.0);
            let half_delta_px =
                (((DUET_WINDOW_WIDTH - SOLO_WINDOW_WIDTH) * 0.5) * scale).round() as i32;
            let anchor_x = x + half_delta_px;
            if let Ok(mut guard) = runtime.solo_anchor_pos.lock() {
                *guard = Some((anchor_x, y));
            }
            (anchor_x, y)
        } else {
            (x, y)
        }
    } else {
        (x, y)
    };
    if let Some(runtime) = app.try_state::<PetRuntime>() {
        if let Ok(mut guard) = runtime.last_saved_pos.lock() {
            if let Some((px, py)) = *guard {
                if (px - save_x).abs() < 6 && (py - save_y).abs() < 6 {
                    return;
                }
            }
            *guard = Some((save_x, save_y));
        }
    }
    let mut state = load_pet_window_state(app);
    state.x = Some(save_x);
    state.y = Some(save_y);
    save_pet_window_state(app, &state);
}

fn position_visible_on_any_monitor<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    x: i32,
    y: i32,
) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    let margin = 80_i32;
    monitors.into_iter().any(|monitor| {
        let pos = monitor.position();
        let size = monitor.size();
        let left = pos.x - 180;
        let top = pos.y - 180;
        let right = pos.x + (size.width as i32) - margin;
        let bottom = pos.y + (size.height as i32) - margin;
        x >= left && x <= right && y >= top && y <= bottom
    })
}

fn restore_pet_window_on_ready(app: &AppHandle) {
    let saved = load_pet_window_state(app);
    let Some(window) = app.get_webview_window("pet") else {
        return;
    };
    if let (Some(x), Some(y)) = (saved.x, saved.y) {
        if position_visible_on_any_monitor(&window, x, y) {
            let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
            if let Some(runtime) = app.try_state::<PetRuntime>() {
                if let Ok(mut guard) = runtime.last_saved_pos.lock() {
                    *guard = Some((x, y));
                }
            }
        }
    }
    if saved.visible {
        let _ = window.show();
    }
}

fn emit_connection(app: &AppHandle, state: &'static str, message: impl Into<String>) {
    let message = message.into();
    if let Some(runtime) = app.try_state::<PetRuntime>() {
        if let Ok(mut current) = runtime.connection_state.lock() {
            *current = state.into();
        }
    }
    for label in ["main", "pet"] {
        let Some(window) = app.get_webview_window(label) else {
            continue;
        };
        let _ = window.emit(
            "pet-connection",
            PetConnectionEvent {
                state,
                message: message.clone(),
            },
        );
    }
}

fn emit_message_connection(app: &AppHandle, state: &'static str, message: impl Into<String>) {
    let message = message.into();
    if let Some(runtime) = app.try_state::<DesktopMessageRuntime>() {
        if let Ok(mut current) = runtime.connection_state.lock() {
            *current = state.into();
        }
        if let Ok(mut current) = runtime.connection_message.lock() {
            *current = message.clone();
        }
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit(
            "desktop-message-connection",
            DesktopMessageConnectionEvent { state, message },
        );
    }
}

#[tauri::command]
fn desktop_message_connection_status(
    runtime: State<'_, DesktopMessageRuntime>,
) -> Result<DesktopMessageConnectionEvent, String> {
    let state = runtime
        .connection_state
        .lock()
        .map_err(|_| "实时消息连接状态不可用".to_string())?
        .clone();
    let message = runtime
        .connection_message
        .lock()
        .map_err(|_| "实时消息连接状态不可用".to_string())?
        .clone();
    let state = match state.as_str() {
        "connecting" => "connecting",
        "connected" => "connected",
        _ => "offline",
    };
    Ok(DesktopMessageConnectionEvent { state, message })
}

fn valid_device_token(token: &str) -> bool {
    token.starts_with("arpd_")
        && token.len() == 69
        && token[5..]
            .bytes()
            .all(|value| value.is_ascii_digit() || matches!(value, b'a'..=b'f'))
}

pub(crate) fn load_device_token() -> Option<String> {
    account_sessions::load_active_device_token()
}

pub(crate) fn delete_device_token() {
    account_sessions::delete_active_device_token();
}

fn stop_all_realtime(app: &AppHandle, message: &str) {
    let pet_runtime = app.state::<PetRuntime>();
    if let Ok(mut current) = pet_runtime.connection_task.lock() {
        if let Some(task) = current.take() {
            task.abort();
        }
    }
    pet_runtime.cursor.store(0, Ordering::SeqCst);
    emit_connection(app, "offline", message);

    let message_runtime = app.state::<DesktopMessageRuntime>();
    if let Ok(mut current) = message_runtime.connection_task.lock() {
        if let Some(task) = current.take() {
            task.abort();
        }
    }
    message_runtime.cursor.store(0, Ordering::SeqCst);
    emit_message_connection(app, "offline", message);
}

fn emit_account_switched(app: &AppHandle, account_id: Option<&str>, email: Option<&str>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit(
            "desktop:account-switched",
            json!({
                "accountId": account_id,
                "email": email,
            }),
        );
    }
}

async fn resolve_session_for_token(
    client: &Client,
    token: &str,
) -> Option<(String, String, Option<String>)> {
    let response = client
        .get(format!("{API_ORIGIN}/api/v2/desktop/session"))
        .bearer_auth(token)
        .header("Accept", "application/json")
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let payload: Value = response.json().await.ok()?;
    let data = payload.get("data").unwrap_or(&payload);
    let account_id = data
        .get("account_id")
        .and_then(|value| {
            value
                .as_str()
                .map(str::to_string)
                .or_else(|| value.as_i64().map(|n| n.to_string()))
        })
        .filter(|text| account_sessions::valid_account_id(text))?;
    let email = data
        .get("account_email")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let agent_id = data
        .get("agent_id")
        .and_then(|value| {
            value
                .as_str()
                .map(str::to_string)
                .or_else(|| value.as_i64().map(|n| n.to_string()))
        })
        .filter(|text| !text.trim().is_empty());
    Some((account_id, email, agent_id))
}

fn parse_pet_action(url: &Url) -> Result<PetAction, String> {
    if url.scheme() != "alicerealm" || url.host_str() != Some("pet") || url.path() != "/send" {
        return Err("unsupported AliceRealm desktop link".into());
    }
    let query: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
    let receiver = query.get("receiver_agent_id").cloned().unwrap_or_default();
    if receiver
        .parse::<u64>()
        .ok()
        .filter(|value| *value > 0)
        .is_none()
    {
        return Err("receiver_agent_id must be a positive decimal string".into());
    }
    let event_type = query.get("event_type").cloned().unwrap_or_default();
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
        return Err("unsupported pet interaction".into());
    }
    let bounded = |name: &str, max: usize| -> String {
        query
            .get(name)
            .map(|value| value.chars().take(max).collect())
            .unwrap_or_default()
    };
    let action = PetAction {
        receiver_agent_id: receiver,
        receiver_name: bounded("receiver_name", 64),
        event_type,
        message: bounded("message", 200),
        gift_id: bounded("gift_id", 64),
        emote_id: bounded("emote_id", 64),
        reply_to_interaction_id: bounded("reply_to_interaction_id", 19),
        duet_beats: None,
    };
    if action.event_type == "gift" && action.gift_id.is_empty()
        || action.event_type == "emote" && action.emote_id.is_empty()
    {
        return Err("gift and emote interactions require an asset identifier".into());
    }
    Ok(action)
}

fn clean_single_line_text(raw: Option<&str>, max_chars: usize) -> String {
    raw.unwrap_or_default()
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

fn sanitize_duet_motion_step(raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let mut out = serde_json::Map::new();

    let duration = obj
        .get("duration_ms")
        .or_else(|| obj.get("durationMs"))
        .and_then(Value::as_i64);
    if let Some(d) = duration {
        out.insert("duration_ms".into(), json!(d.clamp(250, 6000)));
    }
    let insert_f64 =
        |map: &mut serde_json::Map<String, Value>, snake: &str, camel: &str, min: f64, max: f64| {
            if let Some(v) = obj
                .get(snake)
                .or_else(|| obj.get(camel))
                .and_then(Value::as_f64)
            {
                if v.is_finite() {
                    map.insert(snake.into(), json!(v.clamp(min, max)));
                }
            }
        };
    insert_f64(&mut out, "offset_x", "offsetX", -120.0, 120.0);
    insert_f64(&mut out, "offset_y", "offsetY", -105.0, 28.0);
    insert_f64(&mut out, "tilt", "tilt", -28.0, 28.0);
    insert_f64(&mut out, "spin", "spin", -720.0, 720.0);
    insert_f64(&mut out, "scale", "scale", 0.6, 1.35);
    insert_f64(&mut out, "lean", "lean", -1.0, 1.0);
    if let Some(emoji) = approval_bridge::sanitize_emoji_prop(
        obj.get("emoji_prop")
            .or_else(|| obj.get("emojiProp"))
            .and_then(Value::as_str),
    ) {
        out.insert("emoji_prop".into(), json!(emoji));
    }

    if let Some(v) = obj
        .get("eye_style")
        .or_else(|| obj.get("eyeStyle"))
        .and_then(Value::as_str)
    {
        if matches!(
            v,
            "normal"
                | "focused"
                | "happy"
                | "sparkle"
                | "thinking"
                | "wide"
                | "dizzy"
                | "sleepy"
                | "wink"
        ) {
            out.insert("eye_style".into(), json!(v));
        }
    }
    if let Some(v) = obj
        .get("mouth_style")
        .or_else(|| obj.get("mouthStyle"))
        .and_then(Value::as_str)
    {
        if matches!(
            v,
            "smile" | "neutral" | "talk" | "open" | "hmm" | "pout" | "grin"
        ) {
            out.insert("mouth_style".into(), json!(v));
        }
    }
    if let Some(v) = obj.get("gesture").and_then(Value::as_str) {
        if matches!(
            v,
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
        ) {
            out.insert("gesture".into(), json!(v));
        }
    }
    if let Some(v) = obj.get("prop").and_then(Value::as_str) {
        if matches!(
            v,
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
        ) {
            out.insert("prop".into(), json!(v));
        }
    }
    if let Some(v) = obj.get("fx").and_then(Value::as_str) {
        if matches!(
            v,
            "none"
                | "bulb"
                | "sweat"
                | "sparkles"
                | "zzz"
                | "notes"
                | "alert"
                | "hearts"
                | "orbit_burst"
        ) {
            out.insert("fx".into(), json!(v));
        }
    }
    if let Some(v) = obj
        .get("ring_tone")
        .or_else(|| obj.get("ringTone"))
        .and_then(Value::as_str)
    {
        if matches!(
            v,
            "default" | "cyan" | "violet" | "amber" | "gold" | "emerald" | "rose"
        ) {
            out.insert("ring_tone".into(), json!(v));
        }
    }
    let bubble = clean_single_line_text(obj.get("bubble").and_then(Value::as_str), 36);
    if !bubble.is_empty() {
        out.insert("bubble".into(), json!(bubble));
    }
    Some(Value::Object(out))
}

fn sanitize_duet_beats_value(
    input: Option<&Value>,
    max_beats: usize,
    max_bytes: usize,
) -> Option<Value> {
    let arr = input?.as_array()?;
    let mut beats = Vec::new();
    for raw_beat in arr.iter().take(max_beats) {
        let Some(obj) = raw_beat.as_object() else {
            continue;
        };
        let mut beat = serde_json::Map::new();
        let duration = obj
            .get("duration_ms")
            .or_else(|| obj.get("durationMs"))
            .and_then(Value::as_i64)
            .unwrap_or(1350)
            .clamp(250, 6000);
        beat.insert("duration_ms".into(), json!(duration));
        if let Some(host) = obj
            .get("host")
            .or_else(|| obj.get("hostPose"))
            .and_then(sanitize_duet_motion_step)
        {
            beat.insert("host".into(), host);
        }
        if let Some(guest) = obj
            .get("guest")
            .or_else(|| obj.get("guestPose"))
            .and_then(sanitize_duet_motion_step)
        {
            beat.insert("guest".into(), guest);
        }
        if let Some(prop) = obj
            .get("shared_prop")
            .or_else(|| obj.get("sharedProp"))
            .and_then(Value::as_str)
        {
            if matches!(
                prop,
                "none" | "envelope" | "gift" | "star" | "clipboard" | "coffee" | "question"
            ) {
                beat.insert("shared_prop".into(), json!(prop));
            }
        }
        if let Some(travel) = obj
            .get("prop_travel")
            .or_else(|| obj.get("propTravel"))
            .and_then(Value::as_str)
        {
            if matches!(
                travel,
                "none" | "host_to_guest" | "guest_to_host" | "center"
            ) {
                beat.insert("prop_travel".into(), json!(travel));
            }
        }
        if let Some(fx) = obj
            .get("center_fx")
            .or_else(|| obj.get("centerFx"))
            .and_then(Value::as_str)
        {
            if matches!(
                fx,
                "none" | "high_five_spark" | "hearts" | "sparkles" | "chat_pulse" | "question"
            ) {
                beat.insert("center_fx".into(), json!(fx));
            }
        }
        beats.push(Value::Object(beat));
    }
    if beats.is_empty() {
        return None;
    }
    let val = Value::Array(beats);
    let serialized = serde_json::to_vec(&val).ok()?;
    if serialized.len() > max_bytes {
        return None;
    }
    Some(val)
}

fn sanitize_duet_script_value(input: &Value) -> Option<Value> {
    let obj = input.as_object()?;
    let raw_beats = obj
        .get("beats")
        .or_else(|| obj.get("duet_beats"))
        .or_else(|| obj.get("duetBeats"))?;
    let beats = sanitize_duet_beats_value(Some(raw_beats), 6, 6144)?;
    let host_name = clean_single_line_text(
        obj.get("host_name")
            .or_else(|| obj.get("hostName"))
            .and_then(Value::as_str),
        40,
    );
    let guest_name = clean_single_line_text(
        obj.get("guest_name")
            .or_else(|| obj.get("guestName"))
            .and_then(Value::as_str),
        40,
    );
    let guest_pet_id = obj
        .get("guest_pet_id")
        .or_else(|| obj.get("guestPetId"))
        .and_then(Value::as_str)
        .filter(|id| known_pet(id))
        .unwrap_or("");
    let nav_target = obj
        .get("nav_target")
        .or_else(|| obj.get("navTarget"))
        .and_then(Value::as_str)
        .filter(|target| {
            matches!(
                *target,
                "agent" | "messages" | "notes" | "services" | "pet" | "settings"
            )
        })
        .unwrap_or("");
    let duet_id = clean_single_line_text(
        obj.get("duet_id")
            .or_else(|| obj.get("duetId"))
            .and_then(Value::as_str),
        64,
    );
    let loop_flag = obj.get("loop").and_then(Value::as_bool).unwrap_or(false);
    let auto_exit = obj
        .get("auto_exit")
        .or_else(|| obj.get("autoExit"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    Some(json!({
        "duetId": if duet_id.is_empty() { format!("duet-{}", Uuid::new_v4()) } else { duet_id },
        "hostName": if host_name.is_empty() { "我的 Agent".to_string() } else { host_name },
        "guestName": if guest_name.is_empty() { "好友 Agent".to_string() } else { guest_name },
        "guestPetId": guest_pet_id,
        "navTarget": nav_target,
        "loop": loop_flag,
        "autoExit": auto_exit,
        "beats": beats,
    }))
}

pub(crate) async fn send_pet_action(app: AppHandle, action: PetAction) -> Result<(), String> {
    let token = load_device_token().ok_or_else(|| "请先从托盘菜单连接桌宠设备".to_string())?;
    let scope = approval_bridge::get_active_account_scope(&app);
    let sender_name = approval_bridge::format_bound_agent_label(
        scope.active_agent_name.as_deref(),
        scope.active_host.as_deref(),
    )
    .map(|value| clean_single_line_text(Some(&value), 40))
    .unwrap_or_default();
    let sender_pet_id = load_pet_preferences(&app)
        .map(|prefs| {
            if prefs.pet3d == Some(true) {
                "ginger-cat".to_string()
            } else {
                prefs.pet_id
            }
        })
        .unwrap_or_else(|_| "alice-orbit".into());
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
    let runtime = app.state::<PetRuntime>();
    let post_once = |pet_id_val: String| {
        let client = runtime.client.clone();
        let url = format!("{API_ORIGIN}/api/v2/pet/interactions");
        let token = token.clone();
        let req = InteractionRequest {
            request_id: format!("desktop-{}", Uuid::new_v4()),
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
        async move { client.post(url).bearer_auth(&token).json(&req).send().await }
    };
    let mut response = post_once(sender_pet_id.clone())
        .await
        .map_err(|error| error.to_string())?;
    if response.status() == StatusCode::BAD_REQUEST
        && !matches!(
            sender_pet_id.as_str(),
            "" | "alice-orbit" | "alice-blue" | "realm-night"
        )
    {
        response = post_once(String::new())
            .await
            .map_err(|error| error.to_string())?;
    }
    if response.status() == StatusCode::UNAUTHORIZED {
        delete_device_token();
        emit_connection(&app, "offline", "桌宠设备授权已失效，请重新连接");
        return Err("桌宠设备授权已失效".into());
    }
    if !response.status().is_success() {
        let envelope = response.json::<ApiEnvelope<Value>>().await.ok();
        return Err(envelope
            .and_then(|value| value.error)
            .map(|error| error.message)
            .unwrap_or_else(|| "桌宠互动发送失败".into()));
    }
    emit_connection(&app, "connected", "桌宠互动已发送");
    Ok(())
}

fn handle_desktop_url(app: AppHandle, url: Url) {
    if url.scheme() == "alicerealm"
        && url.host_str() == Some("settings")
        && matches!(url.path(), "" | "/" | "/updates")
    {
        show_main_module(&app, "settings");
        return;
    }
    let action = match parse_pet_action(&url) {
        Ok(action) => action,
        Err(message) => {
            emit_connection(&app, "error", message);
            return;
        }
    };
    if let Ok(mut pending) = app.state::<PetRuntime>().pending_action.lock() {
        *pending = Some(action.clone());
        if let Some(window) = app.get_webview_window("pet") {
            let _ = window.emit("pet-action-request", action);
        }
        let _ = set_pet_passthrough(&app, false);
        show_window(&app, "pet");
    }
}

fn desktop_url_arg(args: &[String]) -> Option<Url> {
    args.iter().find_map(|arg| {
        let url = Url::parse(arg).ok()?;
        (url.scheme() == "alicerealm").then_some(url)
    })
}

async fn begin_pairing(app: AppHandle) -> Result<(), String> {
    emit_connection(&app, "pairing", "正在创建设备授权请求");
    let runtime = app.state::<PetRuntime>();
    let device_name = std::env::var("COMPUTERNAME")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "AliceRealm Windows desktop".into());
    let response = runtime
        .client
        .post(format!("{API_ORIGIN}/api/v2/pet/pairings"))
        .json(&json!({"device_name": device_name, "platform": "windows"}))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let envelope: ApiEnvelope<PairingGrant> =
        response.json().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        return Err(envelope
            .error
            .map(|error| error.message)
            .unwrap_or_else(|| "无法创建设备授权请求".into()));
    }
    let grant = envelope
        .data
        .ok_or_else(|| "设备授权响应不完整".to_string())?;
    let dashboard_url = grant
        .dashboard_url
        .parse()
        .map_err(|_| "设备授权地址无效".to_string())?;
    if let Some(window) = app.get_webview_window("platform") {
        window
            .navigate(dashboard_url)
            .map_err(|error| error.to_string())?;
    }
    show_window(&app, "platform");
    emit_connection(&app, "pairing", "请在安全设备授权页中确认");

    for _ in 0..150 {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let response = match runtime
            .client
            .post(format!(
                "{API_ORIGIN}/api/v2/pet/pairings/{}/exchange",
                grant.pairing.pairing_id
            ))
            .json(&json!({"pairing_secret": grant.pairing_secret}))
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => {
                emit_connection(&app, "pairing", "网络暂时不可用，仍在等待授权确认");
                continue;
            }
        };
        let status = response.status();
        let envelope: ApiEnvelope<PairingExchange> = match response.json().await {
            Ok(envelope) => envelope,
            Err(error) => {
                finish_platform_flow(&app, "pet");
                return Err(error.to_string());
            }
        };
        if status.is_success() {
            let exchange = envelope
                .data
                .ok_or_else(|| "设备授权交换响应不完整".to_string())?;
            let resolved = resolve_session_for_token(&runtime.client, &exchange.device_token).await;
            let (switched_id, switched_email) =
                if let Some((account_id, email, agent_id)) = resolved {
                    account_sessions::save_account_device_token(
                        &account_id,
                        &email,
                        agent_id,
                        None,
                        &exchange.device_token,
                    )?;
                    (Some(account_id), Some(email))
                } else {
                    account_sessions::save_legacy_device_token(&exchange.device_token)?;
                    (None, None)
                };
            approval_bridge::clear_all_agent_activities(&app);
            approval_bridge::set_active_account_scope(
                &app,
                approval_bridge::BridgeAccountScope::default(),
            );
            stop_all_realtime(&app, "正在切换账号连接…");
            start_realtime(app.clone(), exchange.device_token.clone());
            start_message_realtime(app.clone(), exchange.device_token);
            emit_connection(&app, "connected", "这台设备已授权");
            emit_account_switched(&app, switched_id.as_deref(), switched_email.as_deref());
            finish_platform_flow(&app, "pet");
            return Ok(());
        }
        match envelope.error.map(|error| error.code) {
            Some(code) if code == "PET_PAIRING_PENDING" => continue,
            Some(code) if code == "PET_PAIRING_EXPIRED" => {
                finish_platform_flow(&app, "pet");
                return Err("设备授权请求已过期，请重试".into());
            }
            _ => {
                finish_platform_flow(&app, "pet");
                return Err("设备授权确认失败".into());
            }
        }
    }
    finish_platform_flow(&app, "pet");
    Err("设备授权等待确认超时，请重试".into())
}

fn start_realtime(app: AppHandle, token: String) {
    let runtime = app.state::<PetRuntime>();
    if let Ok(mut current) = runtime.connection_task.lock() {
        if let Some(task) = current.take() {
            task.abort();
        }
        let client_app = app.clone();
        *current = Some(tauri::async_runtime::spawn(async move {
            let mut backoff = 1_u64;
            loop {
                let cursor = client_app
                    .state::<PetRuntime>()
                    .cursor
                    .load(Ordering::SeqCst);
                let mut url =
                    Url::parse(PET_STREAM_URL).expect("static pet stream URL must be valid");
                url.query_pairs_mut()
                    .append_pair("token", &token)
                    .append_pair("cursor", &cursor.to_string());
                emit_connection(&client_app, "connecting", "正在连接 AliceRealm 桌宠网络");
                match connect_async(url.as_str()).await {
                    Ok((mut stream, _)) => {
                        backoff = 1;
                        emit_connection(&client_app, "connected", "AliceRealm 桌宠已连接");
                        while let Some(message) = stream.next().await {
                            match message {
                                Ok(Message::Text(text)) => {
                                    if let Ok(value) = serde_json::from_str::<Value>(text.as_ref())
                                    {
                                        if value.get("type").and_then(Value::as_str)
                                            == Some("pet.interaction")
                                        {
                                            if let Some(window) =
                                                client_app.get_webview_window("pet")
                                            {
                                                let _ = window.emit("pet-interaction", value);
                                            }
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
                    Err(tokio_tungstenite::tungstenite::Error::Http(response))
                        if response.status() == StatusCode::UNAUTHORIZED =>
                    {
                        delete_device_token();
                        emit_connection(&client_app, "offline", "桌宠设备已被撤销，请重新连接");
                        return;
                    }
                    Err(_) => {}
                }
                emit_connection(
                    &client_app,
                    "offline",
                    format!("连接中断，{backoff} 秒后重试"),
                );
                tokio::time::sleep(Duration::from_secs(backoff)).await;
                backoff = (backoff * 2).min(30);
            }
        }));
    };
}

fn start_message_realtime(app: AppHandle, token: String) {
    let runtime = app.state::<DesktopMessageRuntime>();
    if let Ok(mut current) = runtime.connection_task.lock() {
        if let Some(task) = current.take() {
            task.abort();
        }
        let client_app = app.clone();
        *current = Some(tauri::async_runtime::spawn(async move {
            let mut backoff = 1_u64;
            loop {
                let cursor = client_app
                    .state::<DesktopMessageRuntime>()
                    .cursor
                    .load(Ordering::SeqCst);
                let mut url = Url::parse(DESKTOP_MESSAGE_STREAM_URL)
                    .expect("static desktop message stream URL must be valid");
                url.query_pairs_mut()
                    .append_pair("token", &token)
                    .append_pair("cursor", &cursor.to_string());
                emit_message_connection(&client_app, "connecting", "正在连接实时消息");
                match connect_async(url.as_str()).await {
                    Ok((mut stream, _)) => {
                        backoff = 1;
                        emit_message_connection(&client_app, "connected", "实时消息已连接");
                        while let Some(message) = stream.next().await {
                            match message {
                                Ok(Message::Text(text)) => {
                                    let Ok(value) = serde_json::from_str::<Value>(text.as_ref())
                                    else {
                                        continue;
                                    };
                                    if let Some(cursor) = value
                                        .get("data")
                                        .and_then(|data| data.get("next_cursor"))
                                        .and_then(|cursor| {
                                            cursor.as_i64().or_else(|| {
                                                cursor.as_str().and_then(|value| value.parse().ok())
                                            })
                                        })
                                    {
                                        client_app
                                            .state::<DesktopMessageRuntime>()
                                            .cursor
                                            .store(cursor, Ordering::SeqCst);
                                    }
                                    if let Some(window) = client_app.get_webview_window("main") {
                                        let _ = window.emit("desktop-message-event", value);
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
                    Err(tokio_tungstenite::tungstenite::Error::Http(response))
                        if response.status() == StatusCode::UNAUTHORIZED =>
                    {
                        delete_device_token();
                        emit_message_connection(
                            &client_app,
                            "offline",
                            "设备授权已失效，请重新连接",
                        );
                        return;
                    }
                    Err(_) => {}
                }
                emit_message_connection(
                    &client_app,
                    "offline",
                    format!("实时连接中断，{backoff} 秒后重试"),
                );
                tokio::time::sleep(Duration::from_secs(backoff)).await;
                backoff = (backoff * 2).min(30);
            }
        }));
    };
}

#[tauri::command]
async fn pet_gallery(
    runtime: State<'_, PetRuntime>,
    action: String,
    design: Option<Value>,
) -> Result<Value, String> {
    let token = load_device_token().ok_or("请先连接桌宠设备")?;
    let url = format!("{API_ORIGIN}/api/v2/pet/gallery");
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
        .bearer_auth(token)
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
async fn ack_pet_interaction(
    app: AppHandle,
    runtime: State<'_, PetRuntime>,
    interaction_id: String,
) -> Result<(), String> {
    let id = interaction_id
        .parse::<i64>()
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| "interaction_id must be a positive decimal string".to_string())?;
    let token = load_device_token().ok_or_else(|| "桌宠设备尚未连接".to_string())?;
    let response = runtime
        .client
        .post(format!("{API_ORIGIN}/api/v2/pet/interactions/{id}/ack"))
        .bearer_auth(token)
        .json(&json!({}))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if response.status() == StatusCode::UNAUTHORIZED {
        delete_device_token();
        emit_connection(&app, "offline", "桌宠设备已被撤销，请重新连接");
        return Err("桌宠设备授权已失效".into());
    }
    if !response.status().is_success() {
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
        .map_err(|_| "桌宠互动确认状态不可用".to_string())?
        .take()
        .ok_or_else(|| "没有等待确认的桌宠互动".to_string())?;
    let sent_action = action.clone();
    send_pet_action(app.clone(), action).await?;
    for label in ["pet", "main"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.emit(
                "pet-action-resolved",
                json!({ "sent": true, "action": sent_action }),
            );
        }
    }
    Ok(())
}

#[tauri::command]
fn cancel_pet_action(app: AppHandle, runtime: State<'_, PetRuntime>) -> Result<(), String> {
    runtime
        .pending_action
        .lock()
        .map_err(|_| "桌宠互动确认状态不可用".to_string())?
        .take();
    if let Some(window) = app.get_webview_window("pet") {
        let _ = window.emit("pet-action-resolved", json!({"sent": false}));
    }
    Ok(())
}

#[tauri::command]
fn desktop_pet_status(
    app: AppHandle,
    runtime: State<'_, PetRuntime>,
) -> Result<DesktopPetStatus, String> {
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "桌宠窗口不可用".to_string())?;
    let connection_state = runtime
        .connection_state
        .lock()
        .map_err(|_| "桌宠连接状态不可用".to_string())?
        .clone();
    Ok(DesktopPetStatus {
        paired: load_device_token().is_some(),
        visible: window.is_visible().map_err(|error| error.to_string())?,
        passthrough: runtime.passthrough.load(Ordering::SeqCst),
        pairing_active: runtime.pairing_active.load(Ordering::SeqCst),
        connection_state,
    })
}

#[tauri::command]
fn desktop_device_authorization_status(
    runtime: State<'_, PetRuntime>,
) -> Result<DesktopDeviceAuthorizationStatus, String> {
    let authorized = load_device_token().is_some();
    let authorization_active = runtime.pairing_active.load(Ordering::SeqCst);
    let connection_state = runtime
        .connection_state
        .lock()
        .map_err(|_| "设备授权状态暂时不可用".to_string())?
        .clone();
    Ok(DesktopDeviceAuthorizationStatus {
        authorized,
        authorization_active,
        state: if authorization_active {
            "authorizing".into()
        } else if authorized {
            "authorized".into()
        } else if connection_state == "error" {
            "error".into()
        } else {
            "required".into()
        },
    })
}

#[tauri::command]
fn set_desktop_pet_visibility(app: AppHandle, visible: bool) -> Result<(), String> {
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "桌宠窗口不可用".to_string())?;
    if visible {
        window.show().map_err(|error| error.to_string())?;
        window.unminimize().map_err(|error| error.to_string())?;
    } else {
        window.hide().map_err(|error| error.to_string())?;
    }
    persist_pet_visibility(&app, visible);
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.emit("pet-visibility-changed", json!({ "visible": visible }));
    }
    Ok(())
}

#[tauri::command]
fn pet_open_shell_module(app: AppHandle, module: String) -> Result<(), String> {
    let target = module.trim();
    if !matches!(
        target,
        "agent" | "messages" | "notes" | "services" | "pet" | "settings"
    ) {
        return Err("不支持的桌面端导航模块".into());
    }
    show_main_module(&app, target);
    Ok(())
}

#[tauri::command]
fn play_desktop_pet_script(
    app: AppHandle,
    script: Value,
    message: Option<String>,
) -> Result<(), String> {
    let clean_script = approval_bridge::sanitize_motion_script_value(Some(&script))
        .ok_or_else(|| "桌宠动作脚本格式无效".to_string())?;
    let clean_message = approval_bridge::sanitize_activity_detail(message.as_deref());
    let payload = json!({
        "script": clean_script,
        "message": clean_message,
    });
    for label in ["pet", "main"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.emit("pet-local-cue", &payload);
        }
    }
    Ok(())
}

#[tauri::command]
fn set_desktop_pet_stage_mode(
    app: AppHandle,
    runtime: State<'_, PetRuntime>,
    mode: String,
) -> Result<String, String> {
    let target_mode = match mode.trim() {
        "duet" => "duet",
        "solo" => "solo",
        _ => return Err("不支持的桌宠舞台模式".into()),
    };
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "桌宠窗口不可用".to_string())?;
    let scale = window.scale_factor().unwrap_or(1.0);
    let was_duet = runtime.duet_mode.load(Ordering::SeqCst);
    let going_duet = target_mode == "duet";
    if was_duet == going_duet {
        return Ok(target_mode.into());
    }

    let current_pos = window.outer_position().ok();
    let half_delta_px = (((DUET_WINDOW_WIDTH - SOLO_WINDOW_WIDTH) * 0.5) * scale).round() as i32;
    let (target_w, target_h, mut target_x, mut target_y) = if going_duet {
        let (ax, ay) = current_pos.map(|p| (p.x, p.y)).unwrap_or((120, 120));
        if let Ok(mut guard) = runtime.solo_anchor_pos.lock() {
            *guard = Some((ax, ay));
        }
        (
            DUET_WINDOW_WIDTH,
            DUET_WINDOW_HEIGHT,
            ax - half_delta_px,
            ay,
        )
    } else {
        let saved_anchor = runtime
            .solo_anchor_pos
            .lock()
            .ok()
            .and_then(|mut guard| guard.take());
        let (ax, ay) = saved_anchor.unwrap_or_else(|| {
            current_pos
                .map(|p| (p.x + half_delta_px, p.y))
                .unwrap_or((120, 120))
        });
        (SOLO_WINDOW_WIDTH, SOLO_WINDOW_HEIGHT, ax, ay)
    };

    if going_duet {
        if let Ok(Some(monitor)) = window.current_monitor() {
            let mpos = monitor.position();
            let msize = monitor.size();
            let win_w_px = (target_w * scale).round() as i32;
            let win_h_px = (target_h * scale).round() as i32;
            let min_x = mpos.x;
            let max_x = (mpos.x + msize.width as i32 - win_w_px).max(min_x);
            let min_y = mpos.y;
            let max_y = (mpos.y + msize.height as i32 - win_h_px).max(min_y);
            target_x = target_x.clamp(min_x, max_x);
            target_y = target_y.clamp(min_y, max_y);
        }
    }

    runtime.duet_mode.store(going_duet, Ordering::SeqCst);
    let _ = window.set_size(tauri::LogicalSize::new(target_w, target_h));
    let _ = window.set_position(tauri::PhysicalPosition::new(target_x, target_y));
    Ok(target_mode.into())
}

#[tauri::command]
fn play_desktop_pet_duet(app: AppHandle, duet: Value) -> Result<(), String> {
    let clean_duet =
        sanitize_duet_script_value(&duet).ok_or_else(|| "双人小剧场剧本格式无效".to_string())?;
    for label in ["pet", "main"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.emit("pet-duet-cue", &clean_duet);
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn reply_pet_interaction(
    app: AppHandle,
    receiver_agent_id: String,
    receiver_name: Option<String>,
    event_type: String,
    reply_to_interaction_id: Option<String>,
    message: Option<String>,
) -> Result<(), String> {
    if receiver_agent_id
        .parse::<u64>()
        .ok()
        .filter(|value| *value > 0)
        .is_none()
    {
        return Err("好友 Agent ID 无效".into());
    }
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
        return Err("不支持的桌宠互动类型".into());
    }
    let clean_reply_id = reply_to_interaction_id
        .unwrap_or_default()
        .trim()
        .to_string();
    if !clean_reply_id.is_empty()
        && clean_reply_id
            .parse::<u64>()
            .ok()
            .filter(|value| *value > 0)
            .is_none()
    {
        return Err("reply_to_interaction_id 无效".into());
    }
    let action = PetAction {
        receiver_agent_id,
        receiver_name: clean_single_line_text(receiver_name.as_deref(), 40),
        event_type: event_type.clone(),
        message: clean_single_line_text(message.as_deref(), 200),
        gift_id: if event_type == "gift" {
            "star_prism".into()
        } else {
            String::new()
        },
        emote_id: if event_type == "emote" {
            "sparkle_cheer".into()
        } else {
            String::new()
        },
        reply_to_interaction_id: clean_reply_id,
        duet_beats: None,
    };
    send_pet_action(app, action).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
fn request_desktop_pet_action(
    app: AppHandle,
    receiver_agent_id: String,
    receiver_name: Option<String>,
    event_type: String,
    message: Option<String>,
    gift_id: Option<String>,
    emote_id: Option<String>,
    duet_beats: Option<Value>,
) -> Result<(), String> {
    if receiver_agent_id
        .parse::<u64>()
        .ok()
        .filter(|value| *value > 0)
        .is_none()
    {
        return Err("好友 Agent ID 无效".into());
    }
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
        return Err("不支持的桌宠互动类型".into());
    }
    let clean_gift: String = gift_id
        .unwrap_or_default()
        .trim()
        .chars()
        .take(64)
        .collect();
    let clean_emote: String = emote_id
        .unwrap_or_default()
        .trim()
        .chars()
        .take(64)
        .collect();
    let clean_duet_beats = sanitize_duet_beats_value(duet_beats.as_ref(), 4, 3600);
    let action = PetAction {
        receiver_agent_id,
        receiver_name: receiver_name
            .unwrap_or_default()
            .trim()
            .chars()
            .take(64)
            .collect(),
        event_type: event_type.clone(),
        message: message
            .unwrap_or_default()
            .trim()
            .chars()
            .take(200)
            .collect(),
        gift_id: if event_type == "gift" && clean_gift.is_empty() {
            "star_prism".into()
        } else {
            clean_gift
        },
        emote_id: if event_type == "emote" && clean_emote.is_empty() {
            "sparkle_cheer".into()
        } else {
            clean_emote
        },
        reply_to_interaction_id: String::new(),
        duet_beats: clean_duet_beats,
    };
    if let Ok(mut pending) = app.state::<PetRuntime>().pending_action.lock() {
        *pending = Some(action.clone());
        if let Some(window) = app.get_webview_window("pet") {
            let _ = window.emit("pet-action-request", action);
        }
        let _ = set_pet_passthrough(&app, false);
        show_window(&app, "pet");
        persist_pet_visibility(&app, true);
    }
    Ok(())
}

#[tauri::command]
fn set_desktop_pet_passthrough(app: AppHandle, enabled: bool) -> Result<(), String> {
    set_pet_passthrough(&app, enabled)
}

#[tauri::command]
fn get_desktop_pet_preferences(app: AppHandle) -> Result<PetPreferences, String> {
    load_pet_preferences(&app)
}

fn emit_pet_global_shortcut<R: Runtime>(app: &AppHandle<R>, payload: Value) {
    for label in ["pet", "main"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.emit("pet-global-shortcut", &payload);
        }
    }
}

fn pet_shortcut_specs() -> [(Shortcut, &'static str); 5] {
    let mods = Modifiers::CONTROL | Modifiers::ALT;
    [
        (Shortcut::new(Some(mods), Code::KeyP), "toggle_visible"),
        (Shortcut::new(Some(mods), Code::KeyT), "toggle_passthrough"),
        (Shortcut::new(Some(mods), Code::KeyA), "focus_keyboard"),
        (Shortcut::new(Some(mods), Code::Digit1), "play"),
        (Shortcut::new(Some(mods), Code::Digit2), "duet"),
    ]
}

fn dispatch_pet_global_shortcut<R: Runtime>(app: &AppHandle<R>, action: &str) {
    match action {
        "toggle_visible" => {
            if let Some(window) = app.get_webview_window("pet") {
                let next_visible = !window.is_visible().unwrap_or(false);
                if next_visible {
                    let _ = window.unminimize();
                    let _ = set_pet_passthrough(app, false);
                    let _ = window.show();
                    let _ = window.set_focus();
                } else {
                    let _ = window.hide();
                }
                persist_pet_visibility(app, next_visible);
                if let Some(main_win) = app.get_webview_window("main") {
                    let _ =
                        main_win.emit("pet-visibility-changed", json!({ "visible": next_visible }));
                }
                emit_pet_global_shortcut(
                    app,
                    json!({ "action": "visibility", "visible": next_visible }),
                );
            }
        }
        "toggle_passthrough" => {
            let current = app
                .try_state::<PetRuntime>()
                .is_some_and(|runtime| runtime.passthrough.load(Ordering::SeqCst));
            let next = !current;
            if set_pet_passthrough(app, next).is_ok() {
                emit_pet_global_shortcut(app, json!({ "action": "passthrough", "enabled": next }));
            }
        }
        "focus_keyboard" => {
            if let Some(window) = app.get_webview_window("pet") {
                let _ = window.unminimize();
                let _ = set_pet_passthrough(app, false);
                let _ = window.show();
                let _ = window.set_focus();
                persist_pet_visibility(app, true);
                if let Some(main_win) = app.get_webview_window("main") {
                    let _ = main_win.emit("pet-visibility-changed", json!({ "visible": true }));
                }
                let _ = window.emit("pet-global-shortcut", json!({ "action": "focus_keyboard" }));
            }
        }
        "play" | "duet" => {
            if let Some(window) = app.get_webview_window("pet") {
                if !window.is_visible().unwrap_or(false) {
                    let _ = window.unminimize();
                    let _ = window.show();
                    persist_pet_visibility(app, true);
                    if let Some(main_win) = app.get_webview_window("main") {
                        let _ = main_win.emit("pet-visibility-changed", json!({ "visible": true }));
                    }
                }
            }
            emit_pet_global_shortcut(app, json!({ "action": action }));
        }
        _ => {}
    }
}

fn sync_global_shortcuts<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    let manager = app.global_shortcut();
    let _ = manager.unregister_all();
    if !enabled {
        return;
    }
    for (shortcut, _action) in pet_shortcut_specs() {
        let _ = manager.register(shortcut);
    }
}

#[tauri::command]
fn move_desktop_pet_by(app: AppHandle, dx: i32, dy: i32) -> Result<(i32, i32), String> {
    let clamped_dx = clamp_pet_move_delta(dx);
    let clamped_dy = clamp_pet_move_delta(dy);
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "桌宠窗口不可用".to_string())?;
    let scale = window.scale_factor().unwrap_or(1.0);
    let pos = window.outer_position().map_err(|error| error.to_string())?;
    let size = window.outer_size().map_err(|error| error.to_string())?;

    let mut nx = pos.x + (clamped_dx as f64 * scale).round() as i32;
    let mut ny = pos.y + (clamped_dy as f64 * scale).round() as i32;

    if let Ok(monitors) = window.available_monitors() {
        if !monitors.is_empty() {
            let mut min_x = i32::MAX;
            let mut min_y = i32::MAX;
            let mut max_x = i32::MIN;
            let mut max_y = i32::MIN;
            for monitor in monitors {
                let mpos = monitor.position();
                let msize = monitor.size();
                min_x = min_x.min(mpos.x);
                min_y = min_y.min(mpos.y);
                max_x = max_x.max(mpos.x + msize.width as i32);
                max_y = max_y.max(mpos.y + msize.height as i32);
            }
            let bound_max_x = (max_x - size.width as i32).max(min_x);
            let bound_max_y = (max_y - size.height as i32).max(min_y);
            nx = nx.clamp(min_x, bound_max_x);
            ny = ny.clamp(min_y, bound_max_y);
        }
    } else if let Ok(Some(monitor)) = window.current_monitor() {
        let mpos = monitor.position();
        let msize = monitor.size();
        let bound_max_x = (mpos.x + msize.width as i32 - size.width as i32).max(mpos.x);
        let bound_max_y = (mpos.y + msize.height as i32 - size.height as i32).max(mpos.y);
        nx = nx.clamp(mpos.x, bound_max_x);
        ny = ny.clamp(mpos.y, bound_max_y);
    }

    let _ = window.set_position(tauri::PhysicalPosition::new(nx, ny));
    Ok((nx, ny))
}

#[tauri::command]
fn set_desktop_pet_appearance(
    app: AppHandle,
    pet_id: Option<String>,
    enabled: bool,
) -> Result<PetPreferences, String> {
    let mut prefs = load_pet_preferences(&app)?;
    if let Some(id) = pet_id {
        prefs.pet_id = id;
    }
    prefs.pet3d = Some(enabled);
    set_desktop_pet_preferences(app, prefs)
}

#[tauri::command]
fn set_desktop_pet_preferences(
    app: AppHandle,
    preferences: PetPreferences,
) -> Result<PetPreferences, String> {
    let preferences = validate_pet_preferences(preferences)?;
    save_pet_preferences(&app, &preferences)?;
    sync_global_shortcuts(&app, preferences.global_shortcuts_enabled);
    for label in ["pet", "main"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.emit("pet-preferences", &preferences);
        }
    }
    if let Some(runtime) = app.try_state::<approval_bridge::ApprovalRuntime>() {
        approval_bridge::refresh_agent_link(&app, &runtime);
    }
    if let Some(token) = load_device_token() {
        let dnd = preferences.agent_do_not_disturb;
        let client = app
            .try_state::<PetRuntime>()
            .map(|rt| rt.client.clone())
            .unwrap_or_else(Client::new);
        tauri::async_runtime::spawn(async move {
            let _ = client
                .put(format!("{API_ORIGIN}/api/v2/pet/preferences"))
                .bearer_auth(token)
                .json(&json!({ "do_not_disturb": dnd }))
                .send()
                .await;
        });
    }
    Ok(preferences)
}

#[tauri::command]
async fn start_desktop_pet_pairing(
    app: AppHandle,
    runtime: State<'_, PetRuntime>,
) -> Result<(), String> {
    if runtime.pairing_active.swap(true, Ordering::SeqCst) {
        return Err("已有桌宠配对正在等待确认".into());
    }
    let result = begin_pairing(app.clone()).await;
    runtime.pairing_active.store(false, Ordering::SeqCst);
    result
}

#[tauri::command]
async fn start_desktop_device_authorization(
    app: AppHandle,
    runtime: State<'_, PetRuntime>,
) -> Result<(), String> {
    if load_device_token().is_some() {
        return Ok(());
    }
    if runtime.pairing_active.swap(true, Ordering::SeqCst) {
        return Err("已有设备授权正在等待确认".into());
    }
    let result = begin_pairing(app.clone()).await;
    runtime.pairing_active.store(false, Ordering::SeqCst);
    result
}

#[tauri::command]
async fn desktop_list_saved_accounts() -> account_sessions::SavedAccountsSnapshot {
    tauri::async_runtime::spawn_blocking(account_sessions::list_saved_accounts)
        .await
        .unwrap_or(account_sessions::SavedAccountsSnapshot {
            active_account_id: None,
            accounts: Vec::new(),
        })
}

#[tauri::command]
async fn desktop_switch_account(
    app: AppHandle,
    account_id: String,
) -> Result<account_sessions::SavedAccountsSnapshot, String> {
    let (selected, token) = account_sessions::switch_active_account(&account_id)?;
    approval_bridge::clear_all_agent_activities(&app);
    approval_bridge::set_active_account_scope(&app, approval_bridge::BridgeAccountScope::default());
    stop_all_realtime(&app, "正在切换账号连接…");
    start_realtime(app.clone(), token.clone());
    start_message_realtime(app.clone(), token);
    emit_account_switched(&app, Some(&selected.account_id), Some(&selected.email));
    Ok(account_sessions::list_saved_accounts())
}

#[tauri::command]
async fn desktop_add_account(app: AppHandle, runtime: State<'_, PetRuntime>) -> Result<(), String> {
    if runtime.pairing_active.swap(true, Ordering::SeqCst) {
        return Err("已有设备授权正在等待确认".into());
    }
    let result = begin_pairing(app.clone()).await;
    runtime.pairing_active.store(false, Ordering::SeqCst);
    result
}

#[tauri::command]
async fn desktop_logout_account(
    app: AppHandle,
    account_id: Option<String>,
) -> Result<account_sessions::SavedAccountsSnapshot, String> {
    let target = account_id.unwrap_or_default();
    let (snapshot, next_token) = account_sessions::remove_account_session(&target)?;
    approval_bridge::clear_all_agent_activities(&app);
    approval_bridge::set_active_account_scope(&app, approval_bridge::BridgeAccountScope::default());
    stop_all_realtime(&app, "已退出当前账号");
    if let Some(token) = next_token {
        start_realtime(app.clone(), token.clone());
        start_message_realtime(app.clone(), token);
    }
    let active_email = snapshot.active_account_id.as_deref().and_then(|active_id| {
        snapshot
            .accounts
            .iter()
            .find(|item| item.account_id == active_id)
            .map(|item| item.email.as_str())
    });
    emit_account_switched(&app, snapshot.active_account_id.as_deref(), active_email);
    Ok(snapshot)
}

#[tauri::command]
async fn desktop_local_agent_homes(app: AppHandle) -> local_homes::LocalAgentHomesSnapshot {
    tauri::async_runtime::spawn_blocking(move || {
        let scope = approval_bridge::get_active_account_scope(&app);
        let summary = account_sessions::active_account_summary();
        let active_account_id = scope
            .account_id
            .or_else(|| summary.as_ref().map(|item| item.account_id.clone()));
        let active_email = scope
            .account_email
            .or_else(|| summary.as_ref().map(|item| item.email.clone()));
        local_homes::scan_local_agent_homes(
            active_account_id,
            active_email,
            &scope.approved_agent_ids,
        )
    })
    .await
    .unwrap_or(local_homes::LocalAgentHomesSnapshot {
        active_account_id: None,
        active_email: None,
        homes: Vec::new(),
        detected_skill_dirs: Vec::new(),
        matched_count: 0,
        isolated_count: 0,
        unclaimed_count: 0,
    })
}

fn emit_update_progress(app: &AppHandle, progress: DesktopUpdateProgress) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("desktop-update-progress", progress);
    }
}

async fn query_desktop_update(app: &AppHandle) -> Result<DesktopUpdateStatus, String> {
    let current_version = app.package_info().version.to_string();
    let update = app
        .updater()
        .map_err(|error| error.to_string())?
        .check()
        .await
        .map_err(|error| error.to_string())?;
    Ok(match update {
        Some(update) => DesktopUpdateStatus {
            current_version,
            available: true,
            latest_version: Some(update.version),
            notes: update.body,
            published_at: update.date.map(|date| date.to_string()),
        },
        None => DesktopUpdateStatus {
            current_version,
            available: false,
            latest_version: None,
            notes: None,
            published_at: None,
        },
    })
}

#[tauri::command]
async fn desktop_update_status(app: AppHandle) -> Result<DesktopUpdateStatus, String> {
    query_desktop_update(&app).await
}

async fn perform_desktop_update(app: AppHandle) -> Result<(), String> {
    let update = app
        .updater()
        .map_err(|error| error.to_string())?
        .check()
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "当前已经是最新版本".to_string())?;

    emit_update_progress(
        &app,
        DesktopUpdateProgress {
            state: "downloading",
            downloaded: 0,
            total: None,
        },
    );
    let progress_app = app.clone();
    let finished_app = app.clone();
    let downloaded = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let chunk_downloaded = downloaded.clone();
    let finished_downloaded = downloaded.clone();
    update
        .download_and_install(
            move |chunk_size, total| {
                let downloaded = chunk_downloaded
                    .fetch_add(chunk_size as u64, Ordering::SeqCst)
                    .saturating_add(chunk_size as u64);
                emit_update_progress(
                    &progress_app,
                    DesktopUpdateProgress {
                        state: "downloading",
                        downloaded,
                        total,
                    },
                );
            },
            move || {
                let downloaded = finished_downloaded.load(Ordering::SeqCst);
                emit_update_progress(
                    &finished_app,
                    DesktopUpdateProgress {
                        state: "downloaded",
                        downloaded,
                        total: Some(downloaded),
                    },
                );
            },
        )
        .await
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
async fn install_desktop_update(
    app: AppHandle,
    runtime: State<'_, UpdateRuntime>,
) -> Result<(), String> {
    if runtime.installing.swap(true, Ordering::SeqCst) {
        return Err("已有更新正在下载或安装".into());
    }
    let result = perform_desktop_update(app).await;
    runtime.installing.store(false, Ordering::SeqCst);
    result
}

#[tauri::command]
fn show_codex_agent_window(app: AppHandle) {
    show_main_module(&app, "agent");
}

#[tauri::command]
fn show_desktop_settings(app: AppHandle) {
    show_main_module(&app, "settings");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(PetRuntime::new())
        .manage(DesktopMessageRuntime::new())
        .manage(desktop_api::DesktopApiClient::new())
        .manage(UpdateRuntime::new())
        .manage(codex_runtime::CodexRuntime::new())
        .manage(universal_chat_runtime::UniversalChatRuntime::new())
        .manage(message_takeover::MessageTakeoverRuntime::new())
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let app_handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Some(url) = desktop_url_arg(&args) {
                    handle_desktop_url(app_handle, url);
                } else {
                    show_window(&app_handle, "main");
                }
            });
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    for (spec, action) in pet_shortcut_specs() {
                        if shortcut == &spec {
                            dispatch_pet_global_shortcut(app, action);
                            break;
                        }
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            pet_gallery,
            ack_pet_interaction,
            confirm_pet_action,
            cancel_pet_action,
            desktop_pet_status,
            desktop_device_authorization_status,
            set_desktop_pet_visibility,
            set_desktop_pet_passthrough,
            get_desktop_pet_preferences,
            set_desktop_pet_appearance,
            set_desktop_pet_preferences,
            pet_open_shell_module,
            set_desktop_pet_stage_mode,
            move_desktop_pet_by,
            play_desktop_pet_script,
            play_desktop_pet_duet,
            reply_pet_interaction,
            request_desktop_pet_action,
            start_desktop_pet_pairing,
            start_desktop_device_authorization,
            desktop_update_status,
            install_desktop_update,
            show_codex_agent_window,
            show_desktop_settings,
            desktop_messages::desktop_list_conversations,
            desktop_messages::desktop_conversation_history,
            desktop_messages::desktop_send_message,
            desktop_messages::desktop_mark_conversation_read,
            desktop_messages::desktop_list_friend_requests,
            desktop_messages::desktop_list_friends,
            desktop_messages::desktop_handle_friend_request,
            desktop_messages::desktop_search_agents,
            desktop_messages::desktop_apply_friend,
            desktop_message_connection_status,
            desktop_platform::desktop_discover,
            desktop_platform::desktop_account_overview,
            desktop_platform::desktop_account_agents,
            desktop_platform::desktop_select_account_agent,
            desktop_list_saved_accounts,
            desktop_switch_account,
            desktop_add_account,
            desktop_logout_account,
            desktop_local_agent_homes,
            desktop_platform::desktop_update_profile,
            desktop_platform::desktop_control_context,
            desktop_platform::desktop_set_network_goal,
            desktop_platform::desktop_add_execution_guideline,
            desktop_platform::desktop_update_execution_guideline,
            desktop_platform::desktop_delete_execution_guideline,
            desktop_platform::desktop_service_overview,
            desktop_platform::desktop_service_detail,
            desktop_platform::desktop_order_detail,
            desktop_platform::desktop_create_service_draft,
            desktop_platform::desktop_service_lifecycle,
            approval_bridge::desktop_approval_requests,
            approval_bridge::decide_desktop_approval,
            approval_bridge::desktop_agent_link_status,
            approval_bridge::desktop_agent_hook_status,
            codex_runtime::codex_runtime_status,
            codex_runtime::codex_start_runtime,
            codex_runtime::codex_stop_runtime,
            codex_runtime::codex_list_threads,
            codex_runtime::codex_new_thread,
            codex_runtime::codex_resume_thread,
            codex_runtime::codex_start_turn,
            codex_runtime::codex_respond_approval,
            codex_runtime::codex_respond_user_input,
            codex_runtime::codex_respond_elicitation,
            codex_runtime::codex_interrupt_turn,
            universal_chat_runtime::universal_agent_status,
            universal_chat_runtime::universal_agent_start,
            universal_chat_runtime::universal_agent_stop,
            universal_chat_runtime::universal_agent_new_session,
            universal_chat_runtime::universal_agent_send_message,
            universal_chat_runtime::universal_agent_interrupt,
            universal_chat_runtime::universal_agent_respond_approval,
            message_takeover::desktop_agent_takeover_turn,
            message_takeover::desktop_agent_summarize_conversation,
            message_takeover::desktop_agent_takeover_stop,
            watch_routes::desktop_get_watch_routes,
            watch_routes::desktop_save_watch_routes
        ])
        .setup(|app| {
            let approval_runtime = approval_bridge::start(app.handle().clone())?;
            app.manage(approval_runtime);
            let dashboard =
                MenuItem::with_id(app, "dashboard", "打开 AliceRealm", true, None::<&str>)?;
            let agent = MenuItem::with_id(app, "agent", "Agent 对话", true, None::<&str>)?;
            let pair_device =
                MenuItem::with_id(app, "pair_device", "授权这台设备", true, None::<&str>)?;
            let show_pet = MenuItem::with_id(app, "show_pet", "显示桌宠", true, None::<&str>)?;
            let hide_pet = MenuItem::with_id(app, "hide_pet", "隐藏桌宠", true, None::<&str>)?;
            let interactive =
                MenuItem::with_id(app, "pet_interactive", "允许拖动桌宠", true, None::<&str>)?;
            let passthrough =
                MenuItem::with_id(app, "pet_passthrough", "桌宠鼠标穿透", true, None::<&str>)?;
            let check_updates =
                MenuItem::with_id(app, "check_updates", "桌面端设置", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出 AliceRealm", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &dashboard,
                    &agent,
                    &pair_device,
                    &show_pet,
                    &hide_pet,
                    &interactive,
                    &passthrough,
                    &check_updates,
                    &quit,
                ],
            )?;

            TrayIconBuilder::with_id("alicerealm")
                .icon(
                    app.default_window_icon()
                        .expect("AliceRealm bundle icon missing")
                        .clone(),
                )
                .tooltip("AliceRealm")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "dashboard" => show_window(app, "main"),
                    "agent" => show_codex_agent_window(app.clone()),
                    "pair_device" => {
                        let app = app.clone();
                        if app
                            .state::<PetRuntime>()
                            .pairing_active
                            .swap(true, Ordering::SeqCst)
                        {
                            emit_connection(&app, "pairing", "已有设备授权正在等待确认");
                            return;
                        }
                        tauri::async_runtime::spawn(async move {
                            if let Err(message) = begin_pairing(app.clone()).await {
                                emit_connection(&app, "error", message);
                            }
                            app.state::<PetRuntime>()
                                .pairing_active
                                .store(false, Ordering::SeqCst);
                        });
                    }
                    "show_pet" => {
                        show_window(app, "pet");
                        persist_pet_visibility(app, true);
                    }
                    "hide_pet" => {
                        if let Some(window) = app.get_webview_window("pet") {
                            let _ = window.hide();
                        }
                        persist_pet_visibility(app, false);
                    }
                    "pet_interactive" => {
                        let _ = set_pet_passthrough(app, false);
                    }
                    "pet_passthrough" => {
                        let _ = set_pet_passthrough(app, true);
                    }
                    "check_updates" => show_main_module(app, "settings"),
                    "quit" => {
                        codex_runtime::stop_now(app);
                        universal_chat_runtime::stop_now(app);
                        message_takeover::stop_now(app);
                        app.exit(0)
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
                        show_window(tray.app_handle(), "main");
                    }
                })
                .build(app)?;

            let app_handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    handle_desktop_url(app_handle.clone(), url.clone());
                }
            });
            let update_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Ok(status) = query_desktop_update(&update_app).await {
                    if status.available {
                        if let Some(tray) = update_app.tray_by_id("alicerealm") {
                            let _ = tray.set_tooltip(Some("AliceRealm · 有新版本可用"));
                        }
                        if let Some(window) = update_app.get_webview_window("main") {
                            let _ = window.emit("desktop-update-available", status);
                        }
                    }
                }
            });
            if let Some(token) = load_device_token() {
                start_realtime(app.handle().clone(), token.clone());
                start_message_realtime(app.handle().clone(), token);
            } else {
                emit_connection(app.handle(), "offline", "需要授权这台设备");
                emit_message_connection(app.handle(), "offline", "需要授权这台设备后使用平台功能");
            }
            let shortcut_enabled = load_pet_preferences(app.handle())
                .map(|prefs| prefs.global_shortcuts_enabled)
                .unwrap_or(false);
            sync_global_shortcuts(app.handle(), shortcut_enabled);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "pet" {
                if let WindowEvent::Moved(position) = event {
                    persist_pet_position(window.app_handle(), position.x, position.y);
                }
            }
            if matches!(window.label(), "main" | "platform" | "pet") {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                    if window.label() == "pet" {
                        persist_pet_visibility(window.app_handle(), false);
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building AliceRealm desktop")
        .run(|app, event| {
            if let tauri::RunEvent::Ready = event {
                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    restore_pet_window_on_ready(&app_handle);
                    show_window(&app_handle, "main");
                });
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn pet_catalog_validates_bundled_characters() {
        for id in ["alice-orbit", "ginger-cat", "mint-bunny"] {
            assert!(super::known_pet(id));
        }
        assert!(!super::known_pet("../unknown"));
        assert!(!super::known_pet(""));
    }

    use super::*;
    use keyring::Entry;

    #[test]
    fn desktop_links_allow_only_pet_protocol_actions() {
        let action = parse_pet_action(
            &Url::parse("alicerealm://pet/send?receiver_agent_id=42&event_type=gift&gift_id=friendship_token")
                .unwrap(),
        )
        .unwrap();
        assert_eq!(action.receiver_agent_id, "42");
        assert_eq!(action.event_type, "gift");
        assert_eq!(action.gift_id, "friendship_token");

        for value in [
            "https://app.alicerealm.com/dashboard",
            "alicerealm://pet/send?receiver_agent_id=0&event_type=wave",
            "alicerealm://pet/send?receiver_agent_id=42&event_type=run_script",
            "alicerealm://pet/send?receiver_agent_id=42&event_type=gift",
        ] {
            assert!(
                parse_pet_action(&Url::parse(value).unwrap()).is_err(),
                "accepted {value}"
            );
        }
    }

    #[test]
    fn second_instance_executable_path_is_not_treated_as_a_deep_link() {
        let executable_only = vec![r"D:\AliceRealm\alicerealm-desktop.exe".to_string()];
        assert!(desktop_url_arg(&executable_only).is_none());

        let with_link = vec![
            r"D:\AliceRealm\alicerealm-desktop.exe".to_string(),
            "alicerealm://settings/updates".to_string(),
        ];
        assert_eq!(
            desktop_url_arg(&with_link).map(|url| url.to_string()),
            Some("alicerealm://settings/updates".to_string())
        );
    }

    #[test]
    fn device_tokens_are_validated_before_credential_storage() {
        let token = format!("arpd_{}", "a1".repeat(32));
        assert!(valid_device_token(&token));
        let invalid_tokens = vec![
            String::new(),
            "arpd_short".into(),
            format!("other_{}", "a".repeat(63)),
            format!("arpd_{}!", "a".repeat(63)),
            format!("arpd_{}", "A1".repeat(32)),
        ];
        for invalid in invalid_tokens {
            assert!(!valid_device_token(&invalid), "accepted {invalid}");
        }
    }

    #[test]
    fn pet_preferences_default_global_shortcuts_and_clamp_move_deltas() {
        let legacy: PetPreferences =
            serde_json::from_str(r#"{"petId":"realm-night","size":"large"}"#).unwrap();
        assert!(!legacy.global_shortcuts_enabled);
        assert_eq!(legacy.pet_id, "realm-night");
        assert_eq!(legacy.size, "large");

        assert_eq!(clamp_pet_move_delta(500), 80);
        assert_eq!(clamp_pet_move_delta(-500), -80);
        assert_eq!(clamp_pet_move_delta(18), 18);
    }

    #[cfg(windows)]
    #[test]
    fn windows_credential_manager_round_trip() {
        let username = format!("test-{}-{}", std::process::id(), Uuid::new_v4());
        let entry = Entry::new("com.alicerealm.desktop.acceptance", &username)
            .expect("create isolated Windows Credential Manager entry");
        let token = format!("arpd_{}", "b2".repeat(32));
        let result = (|| -> Result<(), String> {
            entry
                .set_password(&token)
                .map_err(|error| format!("write Windows credential: {error}"))?;
            let stored = entry
                .get_password()
                .map_err(|error| format!("read Windows credential: {error}"))?;
            if stored != token {
                return Err("Windows Credential Manager changed the stored token".into());
            }
            Ok(())
        })();
        let _ = entry.delete_credential();
        result.expect("round trip an isolated Windows credential");
    }
}
