//! Teknik Core sign-in for the Code view (one-app plan 4.4, contracts section 25).
//!
//! The Code view signs in to a Teknik Core by device link and gets an ordinary scoped `tk_` key. The key is kept
//! here, in `<app config folder>/credentials.json` (mode 600 on Linux and macOS), never in the webview's
//! localStorage. Only Code windows (label `code-*`) may read or change it: the main window can show a remote Core's
//! own pages, and those must never see a key.
//!
//! File shape: `{"code": {"core": "<address the user chose>", "api_key": "tk_...", "key_id": "..", "name": "..",
//! "user": ".."}}`. Other keys in the file are kept as they are.
//!
//! Commands (wired by the code module, see `code/mod.rs`):
//! - `code_credentials_get() -> {core, api_key, key_id, name, user} | null`
//! - `code_credentials_set(core, apiKey, keyId?, name?, user?)`
//! - `code_credentials_clear()`
//! - `code_host_name() -> String` (for the key name the owner sees)
use std::path::PathBuf;

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

const FILE: &str = "credentials.json";
const SECTION: &str = "code";

fn file<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|d| d.join(FILE))
        .map_err(|e| format!("no config folder: {e}"))
}

/// The Code view only (a `code-*` window, or the Code page in the main window). Defence in depth next to the
/// capabilities and the invoke gate.
fn code_window_only<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), String> {
    let on_code_page = window.url().map_or(false, |u| crate::native::page_kind(&u) == crate::native::Page::Code);
    if (window.label().starts_with("code-") || window.label() == "main") && on_code_page {
        Ok(())
    } else {
        Err("only the Code view can use its sign-in".into())
    }
}

/// The Core (origin only, never the key) the Code view is signed in to, for the chat page (`teknikNative.codeCore`).
pub fn signed_in_core<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    let all = read_all(app);
    let core = all.get(SECTION)?.get("core")?.as_str()?;
    tauri::Url::parse(core).ok().map(|u| u.origin().ascii_serialization()).filter(|o| o != "null")
}

fn read_all<R: Runtime>(app: &AppHandle<R>) -> Map<String, Value> {
    let Ok(path) = file(app) else { return Map::new() };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// Writes the whole file through a temporary file and a rename, created with mode 600 where the system has modes.
fn write_all<R: Runtime>(app: &AppHandle<R>, all: &Map<String, Value>) -> Result<(), String> {
    let path = file(app)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("could not create the config folder: {e}"))?;
    }
    let text = serde_json::to_string_pretty(&Value::Object(all.clone())).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp).map_err(|e| format!("could not save the sign-in: {e}"))?;
        f.write_all(text.as_bytes()).map_err(|e| format!("could not save the sign-in: {e}"))?;
        f.sync_all().ok();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // A file left by an older version may have wider rights; the rename keeps the temporary file's 600.
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("could not save the sign-in: {e}"))
}

fn short(v: Option<String>, max: usize) -> Value {
    match v {
        Some(s) if !s.trim().is_empty() => Value::String(s.trim().chars().take(max).collect()),
        _ => Value::Null,
    }
}

fn valid_core(core: &str) -> bool {
    let c = core.trim();
    (c.starts_with("http://") || c.starts_with("https://")) && c.len() <= 2048 && !c.chars().any(|ch| ch.is_control() || ch.is_whitespace())
}

fn valid_key(key: &str) -> bool {
    key.starts_with("tk_") && key.len() <= 200 && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[tauri::command]
pub fn code_credentials_get<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>) -> Result<Value, String> {
    code_window_only(&window)?;
    let all = read_all(&app);
    match all.get(SECTION) {
        Some(Value::Object(c)) if c.get("core").and_then(Value::as_str).is_some() && c.get("api_key").and_then(Value::as_str).is_some() => {
            Ok(Value::Object(c.clone()))
        }
        _ => Ok(Value::Null),
    }
}

#[tauri::command]
pub fn code_credentials_set<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    core: String,
    api_key: String,
    key_id: Option<String>,
    name: Option<String>,
    user: Option<String>,
) -> Result<(), String> {
    code_window_only(&window)?;
    if !valid_core(&core) {
        return Err("the Core address must start with http:// or https://".into());
    }
    if !valid_key(&api_key) {
        return Err("that is not a Teknik API key".into());
    }
    let mut all = read_all(&app);
    all.insert(
        SECTION.into(),
        json!({
            "core": core.trim().trim_end_matches('/'),
            "api_key": api_key,
            "key_id": short(key_id, 100),
            "name": short(name, 100),
            "user": short(user, 100),
        }),
    );
    write_all(&app, &all)
}

#[tauri::command]
pub fn code_credentials_clear<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>) -> Result<(), String> {
    code_window_only(&window)?;
    let mut all = read_all(&app);
    if all.remove(SECTION).is_none() {
        return Ok(());
    }
    write_all(&app, &all)
}

/// This computer's name, for the key name the owner sees when approving ("Teknik Code view (laptop)").
#[tauri::command]
pub fn code_host_name<R: Runtime>(window: WebviewWindow<R>) -> Result<String, String> {
    code_window_only(&window)?;
    let from_env = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).ok();
    let name = from_env
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .or_else(|| {
            std::process::Command::new("hostname")
                .output()
                .ok()
                .and_then(|o| String::from_utf8(o.stdout).ok())
        })
        .unwrap_or_default();
    Ok(name.trim().chars().filter(|c| c.is_alphanumeric() || *c == '-' || *c == '.' || *c == '_').take(60).collect())
}
