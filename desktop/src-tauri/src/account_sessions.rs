use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use keyring::Entry;
use serde::{Deserialize, Serialize};

use crate::{valid_device_token, CREDENTIAL_SERVICE, CREDENTIAL_USER};

const SESSION_INDEX_FILE: &str = "account_sessions.json";
const SESSION_STORE_VERSION: u32 = 1;
const MAX_ACCOUNT_ID_LEN: usize = 32;
const MAX_EMAIL_LEN: usize = 255;

static INDEX_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountSessionSummary {
    pub account_id: String,
    pub email: String,
    pub active_agent_id: Option<String>,
    pub active_agent_name: Option<String>,
    pub last_used_at: i64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountSessionStore {
    pub version: u32,
    pub active_account_id: Option<String>,
    pub accounts: Vec<AccountSessionSummary>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedAccountsSnapshot {
    pub active_account_id: Option<String>,
    pub accounts: Vec<AccountSessionSummary>,
}

pub(crate) trait SecretBackend {
    fn get(&self, key: &str) -> Option<String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, key: &str);
}

struct SystemKeyring;

impl SecretBackend for SystemKeyring {
    fn get(&self, key: &str) -> Option<String> {
        let entry = Entry::new(CREDENTIAL_SERVICE, key).ok()?;
        entry.get_password().ok()
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        let entry = Entry::new(CREDENTIAL_SERVICE, key).map_err(|error| error.to_string())?;
        entry.set_password(value).map_err(|error| error.to_string())
    }

    fn delete(&self, key: &str) {
        if let Ok(entry) = Entry::new(CREDENTIAL_SERVICE, key) {
            let _ = entry.delete_credential();
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn valid_account_id(account_id: &str) -> bool {
    let trimmed = account_id.trim();
    !trimmed.is_empty()
        && trimmed.len() <= MAX_ACCOUNT_ID_LEN
        && trimmed.bytes().all(|byte| byte.is_ascii_digit())
}

fn account_token_key(account_id: &str) -> Result<String, String> {
    let trimmed = account_id.trim();
    if !valid_account_id(trimmed) {
        return Err("无效的 AliceRealm 账号 ID".into());
    }
    Ok(format!("device-token:{trimmed}"))
}

fn bounded_email(email: &str) -> String {
    email.trim().chars().take(MAX_EMAIL_LEN).collect()
}

pub(crate) fn default_store_path() -> Result<PathBuf, String> {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return Ok(PathBuf::from(appdata)
            .join("com.alicerealm.desktop")
            .join(SESSION_INDEX_FILE));
    }
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
        return Ok(PathBuf::from(xdg)
            .join("com.alicerealm.desktop")
            .join(SESSION_INDEX_FILE));
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or_else(|| "无法定位桌面端配置目录".to_string())?;
    Ok(home
        .join(".config")
        .join("com.alicerealm.desktop")
        .join(SESSION_INDEX_FILE))
}

fn load_store_from(path: &Path) -> AccountSessionStore {
    let Ok(bytes) = fs::read(path) else {
        return AccountSessionStore {
            version: SESSION_STORE_VERSION,
            active_account_id: None,
            accounts: Vec::new(),
        };
    };
    let Ok(mut store) = serde_json::from_slice::<AccountSessionStore>(&bytes) else {
        return AccountSessionStore {
            version: SESSION_STORE_VERSION,
            active_account_id: None,
            accounts: Vec::new(),
        };
    };
    store.version = SESSION_STORE_VERSION;
    store
        .accounts
        .retain(|item| valid_account_id(&item.account_id));
    if let Some(active) = store.active_account_id.as_deref() {
        if !valid_account_id(active) || !store.accounts.iter().any(|item| item.account_id == active)
        {
            store.active_account_id = None;
        }
    }
    store
}

fn save_store_to(path: &Path, store: &AccountSessionStore) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut normalized = store.clone();
    normalized.version = SESSION_STORE_VERSION;
    let payload = serde_json::to_vec_pretty(&normalized).map_err(|error| error.to_string())?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, payload).map_err(|error| error.to_string())?;
    fs::rename(&tmp_path, path).map_err(|error| error.to_string())
}

fn load_valid_token(backend: &dyn SecretBackend, key: &str) -> Option<String> {
    let token = backend.get(key)?;
    if valid_device_token(&token) {
        Some(token)
    } else {
        backend.delete(key);
        None
    }
}

fn load_active_token_impl(path: &Path, backend: &dyn SecretBackend) -> Option<String> {
    let store = load_store_from(path);
    if let Some(active_id) = store.active_account_id.as_deref() {
        let key = account_token_key(active_id).ok()?;
        return load_valid_token(backend, &key);
    }
    // Only fall back to the legacy slot when no per-account index is active.
    if store.accounts.is_empty() {
        return load_valid_token(backend, CREDENTIAL_USER);
    }
    None
}

fn upsert_account_summary(
    store: &mut AccountSessionStore,
    account_id: String,
    email: String,
    active_agent_id: Option<String>,
    active_agent_name: Option<String>,
    make_active: bool,
    timestamp: i64,
) {
    let clean_email = bounded_email(&email);
    if let Some(existing) = store
        .accounts
        .iter_mut()
        .find(|item| item.account_id == account_id)
    {
        if !clean_email.is_empty() {
            existing.email = clean_email;
        }
        if active_agent_id.is_some() {
            existing.active_agent_id = active_agent_id;
        }
        if active_agent_name.is_some() {
            existing.active_agent_name = active_agent_name;
        }
        if make_active {
            existing.last_used_at = timestamp;
        }
    } else {
        store.accounts.push(AccountSessionSummary {
            account_id: account_id.clone(),
            email: clean_email,
            active_agent_id,
            active_agent_name,
            last_used_at: timestamp,
        });
    }
    if make_active {
        store.active_account_id = Some(account_id);
    }
}

fn save_account_token_impl(
    path: &Path,
    backend: &dyn SecretBackend,
    account_id: &str,
    email: &str,
    active_agent_id: Option<String>,
    active_agent_name: Option<String>,
    token: &str,
) -> Result<(), String> {
    if !valid_device_token(token) {
        return Err("AliceRealm returned an invalid pet device token".into());
    }
    let clean_id = account_id.trim().to_string();
    let key = account_token_key(&clean_id)?;
    backend.set(&key, token)?;
    let mut store = load_store_from(path);
    upsert_account_summary(
        &mut store,
        clean_id,
        email.to_string(),
        active_agent_id,
        active_agent_name,
        true,
        now_ms(),
    );
    save_store_to(path, &store)?;
    backend.delete(CREDENTIAL_USER);
    Ok(())
}

fn sync_active_metadata_impl(
    path: &Path,
    backend: &dyn SecretBackend,
    account_id: &str,
    email: &str,
    active_agent_id: Option<String>,
    active_agent_name: Option<String>,
) -> Result<(), String> {
    let clean_id = account_id.trim();
    if !valid_account_id(clean_id) {
        return Ok(());
    }
    let mut store = load_store_from(path);
    // Migrate legacy single-slot token into its dedicated account slot on first successful fetch.
    if store.active_account_id.is_none() {
        if let Some(legacy_token) = load_valid_token(backend, CREDENTIAL_USER) {
            let key = account_token_key(clean_id)?;
            backend.set(&key, &legacy_token)?;
            upsert_account_summary(
                &mut store,
                clean_id.to_string(),
                email.to_string(),
                active_agent_id,
                active_agent_name,
                true,
                now_ms(),
            );
            save_store_to(path, &store)?;
            backend.delete(CREDENTIAL_USER);
            return Ok(());
        }
    }
    if store.active_account_id.as_deref() == Some(clean_id) {
        upsert_account_summary(
            &mut store,
            clean_id.to_string(),
            email.to_string(),
            active_agent_id,
            active_agent_name,
            false,
            now_ms(),
        );
        save_store_to(path, &store)?;
    }
    Ok(())
}

fn switch_active_impl(
    path: &Path,
    backend: &dyn SecretBackend,
    account_id: &str,
) -> Result<(AccountSessionSummary, String), String> {
    let clean_id = account_id.trim();
    let key = account_token_key(clean_id)?;
    let mut store = load_store_from(path);
    if !store
        .accounts
        .iter()
        .any(|item| item.account_id == clean_id)
    {
        return Err("未找到该已保存账号，请重新授权登录".into());
    }
    let token = load_valid_token(backend, &key)
        .ok_or_else(|| "该账号的本机设备授权已失效，请重新授权".to_string())?;
    let timestamp = now_ms();
    let mut selected = AccountSessionSummary::default();
    for item in &mut store.accounts {
        if item.account_id == clean_id {
            item.last_used_at = timestamp;
            selected = item.clone();
            break;
        }
    }
    store.active_account_id = Some(clean_id.to_string());
    save_store_to(path, &store)?;
    Ok((selected, token))
}

fn remove_account_impl(
    path: &Path,
    backend: &dyn SecretBackend,
    account_id: &str,
) -> Result<(SavedAccountsSnapshot, Option<String>), String> {
    let clean_id = account_id.trim();
    let mut store = load_store_from(path);
    if !clean_id.is_empty() {
        if let Ok(key) = account_token_key(clean_id) {
            backend.delete(&key);
        }
        store.accounts.retain(|item| item.account_id != clean_id);
    } else if store.active_account_id.is_none() {
        backend.delete(CREDENTIAL_USER);
    }
    let removed_active = store.active_account_id.as_deref() == Some(clean_id);
    if removed_active || store.accounts.is_empty() {
        if store.accounts.is_empty() {
            backend.delete(CREDENTIAL_USER);
        }
        // Pick the most recently used remaining account that still holds a valid keyring token.
        let mut candidates: Vec<&AccountSessionSummary> = store.accounts.iter().collect();
        candidates.sort_by_key(|a| std::cmp::Reverse(a.last_used_at));
        let mut next_active = None;
        let mut next_token = None;
        for candidate in candidates {
            if let Ok(key) = account_token_key(&candidate.account_id) {
                if let Some(token) = load_valid_token(backend, &key) {
                    next_active = Some(candidate.account_id.clone());
                    next_token = Some(token);
                    break;
                }
            }
        }
        store.active_account_id = next_active;
        save_store_to(path, &store)?;
        return Ok((snapshot_from_store(&store), next_token));
    }
    save_store_to(path, &store)?;
    let active_token = store
        .active_account_id
        .as_deref()
        .and_then(|id| account_token_key(id).ok())
        .and_then(|key| load_valid_token(backend, &key));
    Ok((snapshot_from_store(&store), active_token))
}

fn delete_active_token_impl(path: &Path, backend: &dyn SecretBackend) {
    let store = load_store_from(path);
    if let Some(active_id) = store.active_account_id.as_deref() {
        if let Ok(key) = account_token_key(active_id) {
            backend.delete(&key);
        }
    } else {
        backend.delete(CREDENTIAL_USER);
    }
}

fn snapshot_from_store(store: &AccountSessionStore) -> SavedAccountsSnapshot {
    let mut accounts = store.accounts.clone();
    accounts.sort_by_key(|a| std::cmp::Reverse(a.last_used_at));
    SavedAccountsSnapshot {
        active_account_id: store.active_account_id.clone(),
        accounts,
    }
}

pub(crate) fn load_active_device_token() -> Option<String> {
    let _guard = INDEX_LOCK.lock().ok()?;
    let path = default_store_path().ok()?;
    load_active_token_impl(&path, &SystemKeyring)
}

pub(crate) fn save_legacy_device_token(token: &str) -> Result<(), String> {
    if !valid_device_token(token) {
        return Err("AliceRealm returned an invalid pet device token".into());
    }
    SystemKeyring.set(CREDENTIAL_USER, token)
}

pub(crate) fn save_account_device_token(
    account_id: &str,
    email: &str,
    active_agent_id: Option<String>,
    active_agent_name: Option<String>,
    token: &str,
) -> Result<(), String> {
    let _guard = INDEX_LOCK
        .lock()
        .map_err(|_| "账号存储锁不可用".to_string())?;
    let path = default_store_path()?;
    save_account_token_impl(
        &path,
        &SystemKeyring,
        account_id,
        email,
        active_agent_id,
        active_agent_name,
        token,
    )
}

pub(crate) fn sync_active_account_metadata(
    account_id: &str,
    email: &str,
    active_agent_id: Option<String>,
    active_agent_name: Option<String>,
) -> Result<(), String> {
    let _guard = INDEX_LOCK
        .lock()
        .map_err(|_| "账号存储锁不可用".to_string())?;
    let path = default_store_path()?;
    sync_active_metadata_impl(
        &path,
        &SystemKeyring,
        account_id,
        email,
        active_agent_id,
        active_agent_name,
    )
}

pub(crate) fn delete_active_device_token() {
    if let Ok(_guard) = INDEX_LOCK.lock() {
        if let Ok(path) = default_store_path() {
            delete_active_token_impl(&path, &SystemKeyring);
            return;
        }
    }
    SystemKeyring.delete(CREDENTIAL_USER);
}

pub(crate) fn list_saved_accounts() -> SavedAccountsSnapshot {
    let Ok(_guard) = INDEX_LOCK.lock() else {
        return SavedAccountsSnapshot {
            active_account_id: None,
            accounts: Vec::new(),
        };
    };
    let Ok(path) = default_store_path() else {
        return SavedAccountsSnapshot {
            active_account_id: None,
            accounts: Vec::new(),
        };
    };
    let store = load_store_from(&path);
    snapshot_from_store(&store)
}

pub(crate) fn switch_active_account(
    account_id: &str,
) -> Result<(AccountSessionSummary, String), String> {
    let _guard = INDEX_LOCK
        .lock()
        .map_err(|_| "账号存储锁不可用".to_string())?;
    let path = default_store_path()?;
    switch_active_impl(&path, &SystemKeyring, account_id)
}

pub(crate) fn remove_account_session(
    account_id: &str,
) -> Result<(SavedAccountsSnapshot, Option<String>), String> {
    let _guard = INDEX_LOCK
        .lock()
        .map_err(|_| "账号存储锁不可用".to_string())?;
    let path = default_store_path()?;
    remove_account_impl(&path, &SystemKeyring, account_id)
}

pub(crate) fn active_account_summary() -> Option<AccountSessionSummary> {
    let snapshot = list_saved_accounts();
    let active_id = snapshot.active_account_id?;
    snapshot
        .accounts
        .into_iter()
        .find(|item| item.account_id == active_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use uuid::Uuid;

    struct MemoryKeyring {
        values: Mutex<HashMap<String, String>>,
    }

    impl MemoryKeyring {
        fn new() -> Self {
            Self {
                values: Mutex::new(HashMap::new()),
            }
        }
    }

    impl SecretBackend for MemoryKeyring {
        fn get(&self, key: &str) -> Option<String> {
            self.values.lock().unwrap().get(key).cloned()
        }

        fn set(&self, key: &str, value: &str) -> Result<(), String> {
            self.values
                .lock()
                .unwrap()
                .insert(key.to_string(), value.to_string());
            Ok(())
        }

        fn delete(&self, key: &str) {
            self.values.lock().unwrap().remove(key);
        }
    }

    fn temp_store_path() -> PathBuf {
        std::env::temp_dir()
            .join(format!("alicerealm-acct-test-{}", Uuid::new_v4()))
            .join(SESSION_INDEX_FILE)
    }

    fn token(hex_byte: &str) -> String {
        format!("arpd_{}", hex_byte.repeat(32))
    }

    #[test]
    fn migrates_legacy_token_and_never_writes_secret_to_index_json() {
        let path = temp_store_path();
        let backend = MemoryKeyring::new();
        let legacy = token("1a");
        backend.set(CREDENTIAL_USER, &legacy).unwrap();

        assert_eq!(
            load_active_token_impl(&path, &backend),
            Some(legacy.clone())
        );
        sync_active_metadata_impl(
            &path,
            &backend,
            "1001",
            "alice@qq.com",
            Some("3811".into()),
            Some("WorkBuddy".into()),
        )
        .unwrap();

        assert_eq!(backend.get(CREDENTIAL_USER), None);
        assert_eq!(backend.get("device-token:1001"), Some(legacy.clone()));
        let raw_json = fs::read_to_string(&path).unwrap();
        assert!(!raw_json.contains(&legacy), "token leaked into JSON index");
        assert!(raw_json.contains("alice@qq.com"));

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn switches_and_removes_single_account_slot_without_touching_others() {
        let path = temp_store_path();
        let backend = MemoryKeyring::new();
        let t1 = token("aa");
        let t2 = token("bb");

        save_account_token_impl(
            &path,
            &backend,
            "101",
            "one@qq.com",
            Some("1".into()),
            Some("WB".into()),
            &t1,
        )
        .unwrap();
        save_account_token_impl(
            &path,
            &backend,
            "202",
            "two@163.com",
            Some("2".into()),
            Some("Codex".into()),
            &t2,
        )
        .unwrap();
        assert_eq!(load_active_token_impl(&path, &backend), Some(t2.clone()));

        let (selected, switched_token) = switch_active_impl(&path, &backend, "101").unwrap();
        assert_eq!(selected.email, "one@qq.com");
        assert_eq!(switched_token, t1);
        assert_eq!(load_active_token_impl(&path, &backend), Some(t1.clone()));

        // Deleting active account slot on 401 keeps the other account intact.
        delete_active_token_impl(&path, &backend);
        assert_eq!(backend.get("device-token:101"), None);
        assert_eq!(backend.get("device-token:202"), Some(t2.clone()));

        // Removing account 101 falls back cleanly to account 202.
        let (snapshot, fallback_token) = remove_account_impl(&path, &backend, "101").unwrap();
        assert_eq!(snapshot.active_account_id.as_deref(), Some("202"));
        assert_eq!(fallback_token, Some(t2));
        assert_eq!(snapshot.accounts.len(), 1);

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
