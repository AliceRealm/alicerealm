use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::{
    pet_protocol::{
        mirror_duet_beats_for_receiver, safe_identifier, sanitize_activity_detail,
        sanitize_activity_kind, sanitize_duet_script_value, sanitize_event_type,
        sanitize_intensity, sanitize_motion_script_value, sanitize_nav_target, sanitize_pet_id,
        AGENT_STATUS_VALUES,
    },
    PetAction, PetRuntime,
};

#[derive(Clone, Debug)]
struct AgentActivityEntry {
    agent_id: String,
    runtime_instance_id: String,
    agent_label: String,
    status: String,
    activity_kind: Option<String>,
    detail: Option<String>,
    intensity: Option<f32>,
    nav_target: Option<String>,
    script: Option<Value>,
    last_activity_at: i64,
}

pub struct BridgeShared {
    token: String,
    base_url: String,
    bridge_path: PathBuf,
    agent_statuses: Mutex<HashMap<String, AgentActivityEntry>>,
}

#[derive(Clone)]
pub struct PetBridgeRuntime(Arc<BridgeShared>);

#[derive(Deserialize)]
struct AgentStatusRequest {
    agent_id: String,
    runtime_instance_id: String,
    status: String,
    #[serde(default)]
    agent_label: String,
    #[serde(default)]
    activity_kind: Option<String>,
    #[serde(default)]
    detail: Option<String>,
    #[serde(default)]
    intensity: Option<f32>,
    #[serde(default)]
    nav_target: Option<String>,
    #[serde(default)]
    script: Option<Value>,
}

#[derive(Deserialize)]
struct PetActRequest {
    script: Value,
    #[serde(default)]
    message: Option<String>,
}

#[derive(Deserialize)]
struct PetDuetRequest {
    duet: Value,
    #[serde(default)]
    receiver_agent_id: Option<String>,
    #[serde(default)]
    receiver_name: Option<String>,
    #[serde(default)]
    send: Option<bool>,
    #[serde(default)]
    message: Option<String>,
}

#[derive(Deserialize)]
struct PetInteractRequest {
    receiver_agent_id: String,
    event_type: String,
    #[serde(default)]
    receiver_name: Option<String>,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    gift_id: Option<String>,
    #[serde(default)]
    emote_id: Option<String>,
}

#[derive(Deserialize)]
struct PetControlRequest {
    action: String,
    #[serde(default)]
    pet_id: Option<String>,
}

pub fn pet_bridge_path() -> Result<PathBuf, String> {
    if let Some(override_path) = std::env::var_os("ALICEREALM_PET_BRIDGE_FILE") {
        let p = PathBuf::from(override_path);
        if !p.as_os_str().is_empty() {
            return Ok(p);
        }
    }
    Ok(crate::pet_data_dir()?.join("bridge.json"))
}

pub fn start(app: AppHandle) -> Result<PetBridgeRuntime, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|err| format!("Failed to bind standalone pet bridge: {err}"))?;
    let addr = listener
        .local_addr()
        .map_err(|err| format!("Failed to read pet bridge address: {err}"))?;
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let bridge_path = pet_bridge_path()?;
    write_bridge_file(&bridge_path, &base_url, &token)?;

    let shared = Arc::new(BridgeShared {
        token,
        base_url,
        bridge_path,
        agent_statuses: Mutex::new(HashMap::new()),
    });
    let thread_shared = Arc::clone(&shared);
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app_handle = app.clone();
            let req_shared = Arc::clone(&thread_shared);
            thread::spawn(move || handle_client(&app_handle, &req_shared, stream));
        }
    });
    Ok(PetBridgeRuntime(shared))
}

pub fn cleanup_bridge_file(runtime: &PetBridgeRuntime) {
    let _ = fs::remove_file(&runtime.0.bridge_path);
}

fn write_bridge_file(path: &Path, base_url: &str, token: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("create pet dir: {err}"))?;
    }
    let payload = json!({
        "version": 1,
        "kind": "pet",
        "pid": std::process::id(),
        "base_url": base_url,
        "bridge_token": token,
        "started_at": now_ms(),
    });
    let data = serde_json::to_vec_pretty(&payload).map_err(|err| err.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, data).map_err(|err| err.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    let _ = fs::remove_file(path);
    fs::rename(&tmp, path).map_err(|err| err.to_string())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn build_agent_snapshot(app: &AppHandle, shared: &BridgeShared) -> Value {
    let now = now_ms();
    let prefs = crate::load_pet_preferences(app).unwrap_or_default();
    let timeout_ms = (prefs.agent_idle_timeout_seconds.max(15) * 1000) as i64;
    let bound_label = crate::current_bound_agent_label(app);
    let mut activities = Vec::new();
    let mut state = "idle";
    let mut primary_label = bound_label.clone().unwrap_or_else(|| "本机 Agent".into());
    let mut latest_ts = 0_i64;
    let mut primary_script: Option<Value> = None;
    let mut primary_kind: Option<String> = None;
    let mut primary_detail: Option<String> = None;
    let mut primary_intensity: Option<f32> = None;
    let mut primary_nav: Option<String> = None;

    if let Ok(map) = shared.agent_statuses.lock() {
        for entry in map.values() {
            if now - entry.last_activity_at > timeout_ms {
                continue;
            }
            activities.push(json!({
                "agentId": entry.agent_id,
                "runtimeInstanceId": entry.runtime_instance_id,
                "agentLabel": entry.agent_label,
                "status": entry.status,
                "activityKind": entry.activity_kind,
                "detail": entry.detail,
                "intensity": entry.intensity,
                "navTarget": entry.nav_target,
                "script": entry.script,
                "lastActivityAt": entry.last_activity_at,
            }));
            if entry.last_activity_at >= latest_ts {
                latest_ts = entry.last_activity_at;
                primary_label = entry.agent_label.clone();
                primary_kind = entry.activity_kind.clone();
                primary_detail = entry.detail.clone();
                primary_intensity = entry.intensity;
                primary_nav = entry.nav_target.clone();
                primary_script = entry.script.clone();
                state = match entry.status.as_str() {
                    "working" => "working",
                    "thinking" => "thinking",
                    "waiting" => "waiting",
                    "blocked" => "blocked",
                    "completed" => "completed",
                    _ => "resting",
                };
            }
        }
    }

    json!({
        "state": state,
        "agentLabel": primary_label,
        "boundAgentLabel": bound_label,
        "activityKind": primary_kind,
        "detail": primary_detail,
        "intensity": primary_intensity,
        "navTarget": primary_nav,
        "script": primary_script,
        "activities": activities,
        "updatedAt": now,
    })
}

pub fn current_agent_snapshot(app: &AppHandle) -> Value {
    if let Some(rt) = app.try_state::<PetBridgeRuntime>() {
        build_agent_snapshot(app, &rt.0)
    } else {
        json!({ "state": "idle", "activities": [] })
    }
}

pub fn clear_agent_activities(app: &AppHandle) {
    if let Some(rt) = app.try_state::<PetBridgeRuntime>() {
        if let Ok(mut map) = rt.0.agent_statuses.lock() {
            map.clear();
        }
    }
    if let Some(window) = app.get_webview_window("pet") {
        let _ = window.emit(
            "pet-agent-status",
            json!({ "enabled": false, "state": "idle", "activities": [] }),
        );
    }
}

fn handle_client(app: &AppHandle, shared: &BridgeShared, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut data = Vec::new();
    let mut buf = [0_u8; 4096];
    let mut header_end = None;
    let mut content_len = 0_usize;

    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                data.extend_from_slice(&buf[..n]);
                if data.len() > 64 * 1024 {
                    return respond(
                        &mut stream,
                        413,
                        json!({"error":{"message":"body too large"}}),
                    );
                }
                if header_end.is_none() {
                    if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos);
                        let headers = String::from_utf8_lossy(&data[..pos]);
                        for line in headers.lines().skip(1) {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                }
                if let Some(pos) = header_end {
                    if data.len() >= pos + 4 + content_len {
                        break;
                    }
                }
            }
            Err(_) => return,
        }
    }

    let Some(split) = header_end else {
        return;
    };
    let head = String::from_utf8_lossy(&data[..split]);
    let mut lines = head.lines();
    let mut first = lines.next().unwrap_or_default().split_whitespace();
    let method = first.next().unwrap_or_default();
    let path = first.next().unwrap_or_default();
    let authorized = lines
        .any(|line| line.eq_ignore_ascii_case(&format!("Authorization: Bearer {}", shared.token)));
    if !authorized {
        return respond(
            &mut stream,
            401,
            json!({"error":{"code":"BRIDGE_TOKEN_REQUIRED","message":"Bridge token invalid"}}),
        );
    }
    let body_end = (split + 4 + content_len).min(data.len());
    let body = &data[split + 4..body_end];

    if method == "GET" && path == "/bridge/v1/status" {
        let device = crate::load_device_config();
        let prefs = crate::load_pet_preferences(app).unwrap_or_default();
        let visible = app
            .get_webview_window("pet")
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        let connection_state = app
            .try_state::<PetRuntime>()
            .and_then(|rt| rt.connection_state.lock().ok().map(|s| s.clone()))
            .unwrap_or_else(|| "offline".into());
        return respond(
            &mut stream,
            200,
            json!({
                "data": {
                    "status": "ready",
                    "kind": "pet",
                    "pid": std::process::id(),
                    "base_url": shared.base_url,
                    "pet_paired": device.is_some(),
                    "pet_visible": visible,
                    "pet_id": prefs.pet_id,
                    "connection_state": connection_state,
                    "active_account_id": device.as_ref().and_then(|d| d.agent_id.clone()),
                    "active_agent_name": device.as_ref().and_then(|d| d.agent_name.clone()),
                }
            }),
        );
    }

    if method == "POST" && path == "/bridge/v1/pet/status" {
        let Ok(input) = serde_json::from_slice::<AgentStatusRequest>(body) else {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"invalid JSON"}}),
            );
        };
        let Some(agent_id) = safe_identifier(&input.agent_id, 128) else {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"agent_id is invalid"}}),
            );
        };
        let Some(runtime_instance_id) = safe_identifier(&input.runtime_instance_id, 128) else {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"runtime_instance_id is invalid"}}),
            );
        };
        if !AGENT_STATUS_VALUES.contains(&input.status.as_str()) {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"unsupported Agent status"}}),
            );
        }
        let label = sanitize_activity_detail(Some(&input.agent_label))
            .unwrap_or_else(|| "本机 Agent".into());
        let entry = AgentActivityEntry {
            agent_id,
            runtime_instance_id: runtime_instance_id.clone(),
            agent_label: label,
            status: input.status,
            activity_kind: sanitize_activity_kind(input.activity_kind.as_deref()),
            detail: sanitize_activity_detail(input.detail.as_deref()),
            intensity: sanitize_intensity(input.intensity),
            nav_target: sanitize_nav_target(input.nav_target.as_deref()),
            script: sanitize_motion_script_value(input.script.as_ref()),
            last_activity_at: now_ms(),
        };
        if let Ok(mut statuses) = shared.agent_statuses.lock() {
            statuses.insert(runtime_instance_id, entry);
        }
        let snapshot = build_agent_snapshot(app, shared);
        if let Some(window) = app.get_webview_window("pet") {
            let _ = window.emit("pet-agent-status", &snapshot);
        }
        return respond(&mut stream, 200, json!({"data": snapshot}));
    }

    if method == "POST" && path == "/bridge/v1/pet/act" {
        let Ok(input) = serde_json::from_slice::<PetActRequest>(body) else {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"invalid JSON"}}),
            );
        };
        let Some(script) = sanitize_motion_script_value(Some(&input.script)) else {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"script is invalid or exceeds bounds"}}),
            );
        };
        let message = sanitize_activity_detail(input.message.as_deref());
        let payload = json!({ "script": script, "message": message });
        if let Some(window) = app.get_webview_window("pet") {
            let _ = window.emit("pet-local-cue", &payload);
        }
        return respond(
            &mut stream,
            200,
            json!({"data": { "played": true, "script": script }}),
        );
    }

    if method == "POST" && path == "/bridge/v1/pet/duet" {
        let Ok(input) = serde_json::from_slice::<PetDuetRequest>(body) else {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"invalid JSON"}}),
            );
        };
        let Some(duet) = sanitize_duet_script_value(Some(&input.duet)) else {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"duet script is invalid or exceeds bounds"}}),
            );
        };
        if let Some(window) = app.get_webview_window("pet") {
            let _ = window.emit("pet-duet-cue", &duet);
        }
        let mut sent = false;
        let send_flag = input.send.unwrap_or(false);
        if send_flag {
            let Some(receiver_id) = input
                .receiver_agent_id
                .as_deref()
                .map(str::trim)
                .filter(|s| s.parse::<u64>().ok().filter(|n| *n > 0).is_some())
            else {
                return respond(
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
            let mirrored = mirror_duet_beats_for_receiver(&beats);
            let action = PetAction {
                receiver_agent_id: receiver_id.to_string(),
                receiver_name: sanitize_activity_detail(input.receiver_name.as_deref())
                    .unwrap_or_default(),
                event_type: "emote".into(),
                message: sanitize_activity_detail(input.message.as_deref())
                    .unwrap_or_else(|| "双宠同屏互动".into()),
                gift_id: String::new(),
                emote_id: "custom_duet".into(),
                reply_to_interaction_id: String::new(),
                duet_beats: Some(mirrored),
            };
            match tauri::async_runtime::block_on(crate::send_pet_action(app.clone(), action)) {
                Ok(()) => sent = true,
                Err(err) => {
                    return respond(&mut stream, 502, json!({"error":{"message": err}}));
                }
            }
        }
        return respond(
            &mut stream,
            200,
            json!({"data": { "played": true, "sent": sent, "duet": duet }}),
        );
    }

    if method == "POST" && path == "/bridge/v1/pet/interact" {
        let Ok(input) = serde_json::from_slice::<PetInteractRequest>(body) else {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"invalid JSON"}}),
            );
        };
        if input
            .receiver_agent_id
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|n| *n > 0)
            .is_none()
        {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"receiver_agent_id must be a positive numeric ID"}}),
            );
        }
        let Some(event_type) = sanitize_event_type(&input.event_type) else {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"unsupported event_type"}}),
            );
        };
        let clean_gift = input
            .gift_id
            .as_deref()
            .and_then(|s| safe_identifier(s, 64))
            .unwrap_or_else(|| {
                if event_type == "gift" {
                    "star_prism".into()
                } else {
                    String::new()
                }
            });
        let clean_emote = input
            .emote_id
            .as_deref()
            .and_then(|s| safe_identifier(s, 64))
            .unwrap_or_else(|| {
                if event_type == "emote" {
                    "sparkle_cheer".into()
                } else {
                    String::new()
                }
            });
        let action = PetAction {
            receiver_agent_id: input.receiver_agent_id.trim().to_string(),
            receiver_name: sanitize_activity_detail(input.receiver_name.as_deref())
                .unwrap_or_default(),
            event_type,
            message: sanitize_activity_detail(input.message.as_deref()).unwrap_or_default(),
            gift_id: clean_gift,
            emote_id: clean_emote,
            reply_to_interaction_id: String::new(),
            duet_beats: None,
        };
        let sent_action = action.clone();
        match tauri::async_runtime::block_on(crate::send_pet_action(app.clone(), action)) {
            Ok(()) => {
                if let Some(window) = app.get_webview_window("pet") {
                    let _ = window.emit(
                        "pet-action-resolved",
                        json!({ "sent": true, "action": sent_action }),
                    );
                }
                return respond(&mut stream, 200, json!({"data": { "sent": true }}));
            }
            Err(err) => {
                return respond(&mut stream, 502, json!({"error":{"message": err}}));
            }
        }
    }

    if method == "POST" && path == "/bridge/v1/pet/control" {
        let Ok(input) = serde_json::from_slice::<PetControlRequest>(body) else {
            return respond(
                &mut stream,
                400,
                json!({"error":{"message":"invalid JSON"}}),
            );
        };
        match input.action.trim().to_ascii_lowercase().as_str() {
            "show" => {
                let _ = crate::set_pet_visibility_internal(app, true);
                return respond(
                    &mut stream,
                    200,
                    json!({"data": { "visible": true, "kind": "pet" }}),
                );
            }
            "hide" => {
                let _ = crate::set_pet_visibility_internal(app, false);
                return respond(
                    &mut stream,
                    200,
                    json!({"data": { "visible": false, "kind": "pet" }}),
                );
            }
            "passthrough" => {
                let _ = crate::set_pet_passthrough_internal(app, true);
                return respond(
                    &mut stream,
                    200,
                    json!({"data": { "passthrough": true, "kind": "pet" }}),
                );
            }
            "interactive" => {
                let _ = crate::set_pet_passthrough_internal(app, false);
                return respond(
                    &mut stream,
                    200,
                    json!({"data": { "passthrough": false, "kind": "pet" }}),
                );
            }
            "appearance" => {
                let Some(pet_id) = input.pet_id.as_deref().and_then(sanitize_pet_id) else {
                    return respond(
                        &mut stream,
                        400,
                        json!({"error":{"message":"pet_id must be alice-orbit, alice-blue, or realm-night"}}),
                    );
                };
                match crate::set_pet_appearance_internal(app, &pet_id) {
                    Ok(prefs) => {
                        return respond(&mut stream, 200, json!({"data": prefs}));
                    }
                    Err(err) => {
                        return respond(&mut stream, 500, json!({"error":{"message": err}}));
                    }
                }
            }
            "reload_device" => {
                let paired = crate::reload_device_connection(app);
                return respond(
                    &mut stream,
                    200,
                    json!({"data": { "reloaded": true, "paired": paired }}),
                );
            }
            "stop" => {
                respond(
                    &mut stream,
                    200,
                    json!({"data": { "stopped": true, "kind": "pet" }}),
                );
                let app_clone = app.clone();
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(80));
                    if let Some(rt) = app_clone.try_state::<PetBridgeRuntime>() {
                        cleanup_bridge_file(&rt);
                    }
                    app_clone.exit(0);
                });
                return;
            }
            _ => {
                return respond(
                    &mut stream,
                    400,
                    json!({"error":{"message":"unsupported control action"}}),
                );
            }
        }
    }

    respond(&mut stream, 404, json!({"error":{"message":"not found"}}));
}

fn respond(stream: &mut TcpStream, status: u16, payload: Value) {
    let body = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        413 => "Payload Too Large",
        502 => "Bad Gateway",
        _ => "Internal Server Error",
    };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&body);
    let _ = stream.flush();
}
