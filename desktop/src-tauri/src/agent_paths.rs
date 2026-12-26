//! Resolve paths at launch time. Never rewrite an agent's binding or its permissions.
use super::{find_alicerealm_cli_binary, user_home_dir};
use std::{
    env, fs,
    path::{Component, Path, PathBuf},
};

pub(crate) fn find(names: &[&str]) -> Option<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(paths) = env::var_os("PATH") {
        dirs.extend(env::split_paths(&paths));
    }
    if let Some(home) = user_home_dir() {
        dirs.push(home.join(".local/bin"));
        dirs.push(home.join(".volta/bin"));
        dirs.push(home.join(".bun/bin"));
        dirs.push(home.join("bin"));
    }
    if cfg!(windows) {
        if let Some(app) = env::var_os("APPDATA") {
            dirs.push(PathBuf::from(app).join("npm"));
        }
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            dirs.push(PathBuf::from(&local).join("Microsoft/WinGet/Links"));
            dirs.push(PathBuf::from(local).join("pnpm"));
        }
    } else {
        dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    }
    for dir in dirs.into_iter().filter(|p| p.is_absolute()) {
        for name in names {
            let p = dir.join(name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    #[cfg(windows)]
    for name in names.iter().filter(|n| n.ends_with(".exe")) {
        let key = format!(r"Software\Microsoft\Windows\CurrentVersion\App Paths\{name}");
        for path in registered_paths(&key, "") {
            if path
                .file_name()
                .is_some_and(|s| s.eq_ignore_ascii_case(name))
                && path.is_file()
            {
                return Some(path);
            }
        }
    }
    None
}

#[cfg(windows)]
fn registered_paths(key: &str, value: &str) -> Vec<PathBuf> {
    use winreg::{
        enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
        RegKey,
    };
    [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE]
        .into_iter()
        .filter_map(|hive| {
            let s: String = RegKey::predef(hive)
                .open_subkey(key)
                .ok()?
                .get_value(value)
                .ok()?;
            let path = PathBuf::from(s.trim().trim_end_matches(",0").trim_matches('"'));
            path.is_absolute().then_some(path)
        })
        .collect()
}

fn version(s: &str) -> Option<Vec<u64>> {
    let parts = s
        .trim_start_matches('v')
        .split(['.', '-'])
        .map(str::parse)
        .collect::<Result<Vec<u64>, _>>()
        .ok()?;
    (parts.len() >= 2).then_some(parts)
}

fn newest(dir: &Path, tail: &Path, prefix: &str) -> Option<PathBuf> {
    if tail.as_os_str().is_empty()
        || !dir.is_absolute()
        || !tail.components().all(|c| matches!(c, Component::Normal(_)))
    {
        return None;
    }
    let base = dir.canonicalize().ok()?;
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let key = version(name.to_str()?.strip_prefix(prefix)?)?;
            let path = entry.path().join(tail);
            (path.is_file() && path.canonicalize().ok()?.starts_with(&base)).then_some((key, path))
        })
        .max()
        .map(|(_, p)| p)
}

// Only replace version components in a known layout, keeping the same entry point.
fn sibling(p: &Path) -> Option<PathBuf> {
    for parent in p.ancestors().skip(1) {
        let Some(name) = parent.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let root = parent.parent()?;
        let prefix = if name.starts_with("app-") {
            "app-"
        } else if root.ends_with("versions") {
            ""
        } else {
            continue;
        };
        if version(&name[prefix.len()..]).is_some() {
            return newest(root, p.strip_prefix(parent).ok()?, prefix);
        }
    }
    None
}

pub(crate) fn executable(p: &Path) -> Option<PathBuf> {
    if !p.is_absolute() {
        return None;
    }
    if p.is_file() {
        return Some(p.into());
    }
    if let Some(updated) = sibling(p) {
        return Some(updated);
    }
    let name = p.file_name()?.to_str()?;
    if !cfg!(windows) {
        return find(&[name]);
    }
    match name.to_ascii_lowercase().as_str() {
        "alicerealm" | "alicerealm.exe" => find_alicerealm_cli_binary(),
        "claude" | "claude.exe" | "claude.cmd" => find(&["claude.exe", "claude.cmd", "claude"]),
        "codex" | "codex.exe" | "codex.cmd" => find(&["codex.exe", "codex.cmd", "codex"]),
        "openclaw" | "openclaw.exe" | "openclaw.cmd" => {
            find(&["openclaw.exe", "openclaw.cmd", "openclaw"])
        }
        _ => find(&[name]),
    }
}

const WB_ENTRY: &str = "resources/app.asar.unpacked/cli/bin/codebuddy";
fn workbuddy_entry(root: &Path) -> Option<PathBuf> {
    if !root.is_absolute() {
        return None;
    }
    let versions = root.join("versions");
    if let Ok(record) = fs::read_to_string(root.join("activation.record")) {
        let mut lines = record.lines();
        if lines.next() == Some("WB-ACTIVATION-1") && lines.nth(1) == Some("healthy") {
            if let Some(active) = lines.next().filter(|s| version(s).is_some()) {
                let p = versions.join(active).join(WB_ENTRY);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    let flat = root.join(WB_ENTRY);
    if flat.is_file() {
        return Some(flat);
    }
    newest(&versions, Path::new(WB_ENTRY), "")
}
fn wb_root(p: &Path) -> Option<&Path> {
    if !p.ends_with(WB_ENTRY) {
        return None;
    }
    let parent = p
        .ancestors()
        .nth(Path::new(WB_ENTRY).components().count())?;
    if parent.parent().is_some_and(|d| d.ends_with("versions")) {
        parent.parent()?.parent()
    } else {
        Some(parent)
    }
}
fn installed_workbuddy() -> Option<PathBuf> {
    let mut roots = Vec::new();
    if let Some(p) = env::var_os("WORKBUDDY_INSTALL_DIR") {
        roots.push(PathBuf::from(p))
    }
    if let Some(p) = find(&["WorkBuddy.exe", "WorkBuddy-app.exe"]) {
        roots.push(p.parent()?.to_owned());
    }
    // The Windows launcher may live on a custom drive, outside PATH.
    #[cfg(windows)]
    for path in registered_paths(
        r"Software\Microsoft\Windows\CurrentVersion\Uninstall\BFD312E9-1019-4F57-9F44-F86246833B50",
        "DisplayIcon",
    ) {
        if path
            .file_name()
            .is_some_and(|s| s.eq_ignore_ascii_case("WorkBuddy.exe"))
            && path.is_file()
        {
            roots.push(path.parent()?.to_owned());
        }
    }
    for var in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(p) = env::var_os(var) {
            roots.push(PathBuf::from(&p).join("Programs/WorkBuddy"));
            roots.push(PathBuf::from(p).join("WorkBuddy"));
        }
    }
    roots.iter().find_map(|p| workbuddy_entry(p))
}

pub(crate) fn refresh(command: &mut Vec<String>) -> bool {
    let Some(first) = command.first() else {
        return false;
    };
    let Some(exe) = executable(Path::new(first)) else {
        return false;
    };
    command[0] = exe.to_string_lossy().into_owned();
    let wb = exe
        .file_stem()
        .is_some_and(|n| n.eq_ignore_ascii_case("alicerealm"))
        && command
            .windows(2)
            .any(|w| w[0] == "watch" && w[1] == "workbuddy-acp");
    let mut cli_set = false;
    for i in 1..command.len() {
        let (flag, value, inline) = match command[i].split_once('=') {
            Some((flag, value)) if flag.starts_with("--") => (flag, value, true),
            _ => (command[i - 1].as_str(), command[i].as_str(), false),
        };
        let cli = flag == "--cli-path";
        cli_set |= cli;
        let script = i == 1
            && matches!(
                exe.file_stem().and_then(|s| s.to_str()),
                Some("node" | "python" | "python3" | "bun")
            );
        if !script
            && !matches!(
                flag,
                "--cli-path" | "--node" | "--executable" | "--runtime-path" | "--binary"
            )
        {
            continue;
        }
        let p = Path::new(value);
        if !p.is_absolute() {
            continue;
        }
        let updated = if p.is_file() {
            None
        } else if wb && cli && wb_root(p).is_some() {
            wb_root(p)
                .and_then(workbuddy_entry)
                .or_else(|| installed_workbuddy())
        } else {
            sibling(p)
        };
        if let Some(path) = updated {
            command[i] = if inline {
                format!("{}={}", flag, path.display())
            } else {
                path.to_string_lossy().into_owned()
            }
        }
    }
    if cfg!(windows) && wb && !cli_set {
        if let Some(entry) = installed_workbuddy() {
            command.extend(["--cli-path".into(), entry.to_string_lossy().into_owned()]);
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn fixture(root: &Path, name: &str) -> String {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"test").unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn repairs_workbuddy_split_binding_without_mutating_it() {
        let root = env::temp_dir().join(Uuid::new_v4().to_string());
        let exe = fixture(&root, "alicerealm.exe");
        let entry = fixture(&root, &format!("WorkBuddy/versions/5.13.2/{WB_ENTRY}"));
        fixture(&root, &format!("WorkBuddy/versions/5.14.0/{WB_ENTRY}"));
        let record = fixture(&root, "WorkBuddy/activation.record");
        fs::write(record, "WB-ACTIVATION-1\n1\nhealthy\n5.13.2\n").unwrap();
        let node = fixture(&root, "node/versions/22.23.4-6/node.exe");
        fixture(&root, "node/versions/22.9.0-8/node.exe");
        fixture(&root, "node/versions/99.1.0.installing.1/node.exe");
        let binding = fixture(&root, "watch/test.binding.json");
        let config=serde_json::json!({
            "mode":"acp","host":"workbuddy","command":[exe,"watch","workbuddy-acp"],
            "args":["--cli-path",root.join("WorkBuddy").join(WB_ENTRY),"--node",root.join("node/versions/22.22.2-6/node.exe"),"--allow-tool","Read"]
        }).to_string();
        fs::write(&binding, &config).unwrap();
        let a = super::super::resolve_chat_adapter_for_home(Some(&root), "workbuddy").unwrap();
        assert_eq!(Path::new(&a.command[4]), Path::new(&entry));
        assert_eq!(Path::new(&a.command[6]), Path::new(&node));
        assert_eq!(&a.command[7..], ["--allow-tool", "Read"]);
        assert_eq!(fs::read_to_string(binding).unwrap(), config);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rediscover_custom_adapter_each_launch_without_switching_identity() {
        let root = env::temp_dir().join(Uuid::new_v4().to_string());
        let old = fixture(&root, "app-1.0.0/bin/custom-agent");
        let new = fixture(&root, "app-1.10.0/bin/custom-agent");
        fixture(&root, "app-1.9.0/bin/custom-agent");
        let spec = serde_json::json!({"protocol":"cli-turn","host":"custom","command":[old,"--profile","original","{prompt}"]});
        fs::write(root.join("chat-adapter.json"), spec.to_string()).unwrap();
        let resolve =
            || super::super::resolve_chat_adapter_for_home(Some(&root), "custom").unwrap();
        assert_eq!(resolve().command[0], old);
        fs::remove_file(old).unwrap();
        let a = resolve();
        assert_eq!(Path::new(&a.command[0]), Path::new(&new));
        assert_eq!(&a.command[1..], ["--profile", "original", "{prompt}"]);
        assert_eq!(a.host, "custom");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn keeps_non_runtime_arguments_and_rejects_relative_commands() {
        let root = env::temp_dir().join(Uuid::new_v4().to_string());
        let valid = fixture(&root, "versions/3.10/bin/agent");
        let stale = root.join("versions/3.9/bin/agent");
        let mut cmd = vec![
            valid.clone(),
            format!("--binary={}", stale.display()),
            "--input".into(),
            stale.display().to_string(),
        ];
        assert!(refresh(&mut cmd));
        assert_eq!(
            Path::new(cmd[1].strip_prefix("--binary=").unwrap()),
            Path::new(&valid)
        );
        assert_eq!(cmd[3], stale.display().to_string());
        assert!(!refresh(&mut vec!["node".into()]));
        fs::remove_dir_all(root).unwrap();
    }
}
