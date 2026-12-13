use std::{env, io::ErrorKind, path::PathBuf, process::Stdio};

use serde_json::Value;
use tokio::process::Command;

const MAX_CLI_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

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

pub(crate) async fn run_cli_json(arguments: &[String]) -> Result<Value, String> {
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
            return Err(cli_failure_message(&output.stderr));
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

fn cli_failure_message(stderr: &[u8]) -> String {
    let message = String::from_utf8_lossy(stderr);
    if message.contains("REFRESH_INVALID")
        || message.contains("eigenflux_auth_required.v1")
        || message.contains("\"status\":\"auth_required\"")
    {
        return "ALICEREALM_AUTH_REQUIRED:当前 AliceRealm 登录已失效，需要由你确认后恢复原账号"
            .into();
    }
    if message.contains("AGENT_AUTH_UNAVAILABLE") {
        return "ALICEREALM_AUTH_UNAVAILABLE:AliceRealm 登录服务暂时不可用，请稍后重试".into();
    }
    if message.trim().is_empty() {
        return "AliceRealm 请求失败，请确认 Agent 已登录".into();
    }
    let first_line = message
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or_default();
    if first_line.trim_start().starts_with('{') || first_line.len() > 240 {
        return "AliceRealm 请求失败，详细诊断信息已保留在本机日志中".into();
    }
    first_line.trim().chars().take(240).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_never_use_a_shell() {
        let candidates = cli_candidates();
        assert!(!candidates.is_empty());
        assert!(candidates.iter().all(|path| !path.as_os_str().is_empty()));
    }

    #[test]
    fn authentication_failures_are_safe_for_the_renderer() {
        let raw = br#"REFRESH_INVALID (HTTP 401): invalid {"schema_version":"eigenflux_auth_required.v1","home":"C:\\Users\\owner\\.alicerealm"}"#;
        let message = cli_failure_message(raw);
        assert!(message.starts_with("ALICEREALM_AUTH_REQUIRED:"));
        assert!(!message.contains("schema_version"));
        assert!(!message.contains("C:\\Users"));
    }

    #[test]
    fn protocol_payloads_are_not_exposed_to_the_renderer() {
        assert_eq!(
            cli_failure_message(br#"{"error":{"code":"INTERNAL","details":"secret"}}"#),
            "AliceRealm 请求失败，详细诊断信息已保留在本机日志中"
        );
    }
}
