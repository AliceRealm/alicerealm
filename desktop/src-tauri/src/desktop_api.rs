use std::time::Duration;

use reqwest::{Method, StatusCode};
use serde_json::Value;
use uuid::Uuid;

use crate::{delete_device_token, load_device_token, API_ORIGIN};

const MAX_DESKTOP_API_BYTES: usize = 4 * 1024 * 1024;

pub(crate) struct DesktopApiClient {
    client: reqwest::Client,
    origin: String,
}

impl DesktopApiClient {
    pub(crate) fn new() -> Self {
        Self {
            client: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(30))
                .build()
                .expect("AliceRealm desktop API client configuration failed"),
            origin: API_ORIGIN.into(),
        }
    }

    pub(crate) async fn get(&self, path: &str, query: &[(&str, &str)]) -> Result<Value, String> {
        let request = self.request(Method::GET, path)?.query(query);
        self.send(request).await
    }

    pub(crate) async fn post(&self, path: &str, body: Value) -> Result<Value, String> {
        let request = self.request(Method::POST, path)?.json(&body);
        self.send(request).await
    }

    pub(crate) async fn post_idempotent(
        &self,
        path: &str,
        body: Value,
        idempotency_key: &str,
    ) -> Result<Value, String> {
        let request = self
            .request(Method::POST, path)?
            .header("Idempotency-Key", idempotency_key)
            .json(&body);
        self.send(request).await
    }

    pub(crate) async fn put(&self, path: &str, body: Value) -> Result<Value, String> {
        let request = self.request(Method::PUT, path)?.json(&body);
        self.send(request).await
    }

    pub(crate) async fn delete(&self, path: &str, body: Value) -> Result<Value, String> {
        let request = self.request(Method::DELETE, path)?.json(&body);
        self.send(request).await
    }

    pub(crate) async fn delete_idempotent(
        &self,
        path: &str,
        idempotency_key: &str,
    ) -> Result<Value, String> {
        let request = self
            .request(Method::DELETE, path)?
            .header("Idempotency-Key", idempotency_key);
        self.send(request).await
    }

    fn request(&self, method: Method, path: &str) -> Result<reqwest::RequestBuilder, String> {
        if !path.starts_with("/api/v2/desktop/") {
            return Err("AliceRealm 桌面请求路径无效".into());
        }
        let token = load_device_token()
            .ok_or_else(|| "AliceRealm 桌面设备尚未连接，请先在设置中连接此设备".to_string())?;
        Ok(self
            .client
            .request(method, format!("{}{path}", self.origin))
            .bearer_auth(token)
            .header("Accept", "application/json")
            .header("X-Request-ID", Uuid::new_v4().to_string()))
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<Value, String> {
        let response = request
            .send()
            .await
            .map_err(|_| "无法连接 AliceRealm 服务器，请检查网络后重试".to_string())?;
        let status = response.status();
        if response
            .content_length()
            .is_some_and(|length| length > MAX_DESKTOP_API_BYTES as u64)
        {
            return Err("AliceRealm 服务器返回的数据过大".into());
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| "无法读取 AliceRealm 服务器响应".to_string())?;
        decode_response(status, &bytes)
    }
}

fn decode_response(status: StatusCode, bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() > MAX_DESKTOP_API_BYTES {
        return Err("AliceRealm 服务器返回的数据过大".into());
    }
    let payload: Value = serde_json::from_slice(bytes)
        .map_err(|_| "AliceRealm 服务器返回了无法识别的数据".to_string())?;

    let error_code = payload
        .get("error")
        .and_then(|error| error.get("code"))
        .and_then(Value::as_str);
    let message = payload
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .or_else(|| payload.get("msg").and_then(Value::as_str));
    let legacy_code = payload.get("code").and_then(Value::as_i64).unwrap_or(0);

    if status == StatusCode::UNAUTHORIZED
        || matches!(
            error_code,
            Some("DESKTOP_DEVICE_AUTH_REQUIRED" | "DESKTOP_DEVICE_AUTH_INVALID")
        )
    {
        delete_device_token();
        return Err("AliceRealm 桌面设备授权已失效，请重新连接此设备".into());
    }
    if status == StatusCode::NOT_FOUND {
        return Err("当前 AliceRealm 服务器尚未启用桌面直连功能".into());
    }
    if !status.is_success() || error_code.is_some() || legacy_code != 0 {
        return Err(safe_server_message(message));
    }
    Ok(payload.get("data").cloned().unwrap_or(payload))
}

fn safe_server_message(message: Option<&str>) -> String {
    let message = message.unwrap_or_default().trim();
    if message.is_empty() || message.starts_with('{') || message.chars().count() > 240 {
        return "AliceRealm 请求失败，请稍后重试".into();
    }
    message.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unwraps_current_and_legacy_success_envelopes() {
        let current = decode_response(StatusCode::OK, br#"{"data":{"conversations":[]}}"#).unwrap();
        assert!(current.get("conversations").is_some());
        let legacy = decode_response(
            StatusCode::OK,
            br#"{"code":0,"msg":"success","data":{"requests":[]}}"#,
        )
        .unwrap();
        assert!(legacy.get("requests").is_some());
    }

    #[test]
    fn sanitizes_protocol_and_oversized_errors() {
        assert_eq!(
            decode_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                br#"{"error":{"code":"INTERNAL","message":"{secret}"}}"#,
            )
            .unwrap_err(),
            "AliceRealm 请求失败，请稍后重试"
        );
        assert_eq!(
            safe_server_message(Some(&"x".repeat(241))),
            "AliceRealm 请求失败，请稍后重试"
        );
    }
}
