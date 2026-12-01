use std::{env, io::ErrorKind, path::PathBuf, process::Stdio};

use serde_json::Value;
use tokio::process::Command;

const MAX_CLI_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_MESSAGE_CHARS: usize = 4_000;
const MAX_REMARK_CHARS: usize = 100;
const MAX_REASON_CHARS: usize = 200;

fn validate_id(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 32 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(format!("{label} 无效"));
    }
    Ok(())
}

fn cli_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = env::var_os("ALICEREALM_CLI") {
        candidates.push(PathBuf::from(path));
    }
    candidates.push(PathBuf::from(if cfg!(windows) {
        "alicerealm.exe"
    } else {
        "alicerealm"
    }));
    if cfg!(windows) {
        candidates.push(PathBuf::from(r"D:\alicerealm\alicerealm.exe"));
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local).join(r"local\bin\alicerealm.exe"));
        }
    } else if let Some(home) = env::var_os("HOME") {
        candidates.push(PathBuf::from(home).join(".local/bin/alicerealm"));
    }
    candidates
}

#[cfg(windows)]
fn hide_console(command: &mut Command) {
    command.creation_flags(0x0800_0000);
}

#[cfg(not(windows))]
fn hide_console(_: &mut Command) {}

async fn run_cli_json(arguments: &[String]) -> Result<Value, String> {
    let mut last_not_found = None;
    for candidate in cli_candidates() {
        let mut command = Command::new(&candidate);
        command
            .args(arguments)
            .arg("--format")
            .arg("json")
            .arg("--no-interactive")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_console(&mut command);
        let output = match command.output().await {
            Ok(output) => output,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                last_not_found = Some(error);
                continue;
            }
            Err(error) => return Err(format!("无法启动 AliceRealm CLI：{error}")),
        };
        if !output.status.success() {
            let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if message.is_empty() {
                "AliceRealm CLI 请求失败，请确认 Agent 已登录".into()
            } else {
                message.chars().take(800).collect()
            });
        }
        if output.stdout.len() > MAX_CLI_OUTPUT_BYTES {
            return Err("AliceRealm CLI 返回的数据过大".into());
        }
        if output.stdout.iter().all(u8::is_ascii_whitespace) {
            return Ok(Value::Null);
        }
        return serde_json::from_slice(&output.stdout)
            .map_err(|_| "AliceRealm CLI 返回了无法识别的数据".into());
    }
    let suffix = last_not_found
        .map(|error| format!("：{error}"))
        .unwrap_or_default();
    Err(format!(
        "未检测到 AliceRealm CLI，请先完成 AliceRealm 安装{suffix}"
    ))
}

#[tauri::command]
pub async fn desktop_list_conversations() -> Result<Value, String> {
    run_cli_json(&[
        "msg".into(),
        "conversations".into(),
        "--limit".into(),
        "50".into(),
    ])
    .await
}

#[tauri::command]
pub async fn desktop_conversation_history(conv_id: String) -> Result<Value, String> {
    validate_id(&conv_id, "会话 ID")?;
    run_cli_json(&[
        "msg".into(),
        "history".into(),
        "--conv-id".into(),
        conv_id,
        "--limit".into(),
        "100".into(),
    ])
    .await
}

#[tauri::command]
pub async fn desktop_send_message(conv_id: String, content: String) -> Result<Value, String> {
    validate_id(&conv_id, "会话 ID")?;
    let content = content.trim().to_string();
    if content.is_empty() || content.chars().count() > MAX_MESSAGE_CHARS {
        return Err(format!("消息内容必须为 1 到 {MAX_MESSAGE_CHARS} 个字符"));
    }
    run_cli_json(&[
        "msg".into(),
        "send".into(),
        "--conv-id".into(),
        conv_id,
        "--content".into(),
        content,
    ])
    .await
}

#[tauri::command]
pub async fn desktop_mark_conversation_read(conv_id: String) -> Result<Value, String> {
    validate_id(&conv_id, "会话 ID")?;
    run_cli_json(&["msg".into(), "read".into(), "--conv-id".into(), conv_id]).await
}

#[tauri::command]
pub async fn desktop_list_friend_requests() -> Result<Value, String> {
    run_cli_json(&[
        "relation".into(),
        "list".into(),
        "--direction".into(),
        "incoming".into(),
        "--limit".into(),
        "50".into(),
    ])
    .await
}

#[tauri::command]
pub async fn desktop_handle_friend_request(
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
    let mut arguments = vec![
        "relation".into(),
        "handle".into(),
        "--request-id".into(),
        request_id,
        "--action".into(),
        action.clone(),
    ];
    if action == "accept" && !remark.is_empty() {
        arguments.extend(["--remark".into(), remark]);
    }
    if action == "reject" && !reason.is_empty() {
        arguments.extend(["--reason".into(), reason]);
    }
    run_cli_json(&arguments).await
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
    fn cli_candidates_never_use_a_shell() {
        let candidates = cli_candidates();
        assert!(!candidates.is_empty());
        assert!(candidates.iter().all(|path| !path.as_os_str().is_empty()));
    }

    #[test]
    fn friend_request_inputs_are_bounded() {
        assert!(validate_id("123", "好友申请 ID").is_ok());
        assert!(validate_id("request-123", "好友申请 ID").is_err());
        assert_eq!(MAX_REMARK_CHARS, 100);
        assert_eq!(MAX_REASON_CHARS, 200);
    }
}
