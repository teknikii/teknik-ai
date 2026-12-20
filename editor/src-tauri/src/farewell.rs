//! Farewell build of Teknik Code (docs/plans/one-app.md 4.8): the editor is now the Code view of Teknik.
//!
//! This last version stays fully working. On top of that it
//! - keeps the Teknik Core sign-in in `<config>/credentials.json` (mode 600), the same file and shape the Code view
//!   in Teknik uses, so the key never has to sit in the webview's localStorage or in the hand-off;
//! - writes `<config>/handoff.json` (mode 600) whenever the window starts and when the owner picks "Move to Teknik".
//!   It carries settings, recent folders, the own-AI provider list without keys, the Core address and the update
//!   settings. Keys are handed over by reference: `secrets` names the credentials file and its sections
//!   (`code` for the Core key, `own_ai_keys` for provider keys by provider id);
//! - shows a banner (desktop/code/src/farewell.js) with "Move to Teknik" and a download link built from this app's
//!   own update feed. With no feed there is no link: nothing points at a hosted default.
//!
//! Teknik reads these files once (desktop/src-tauri/src/migrate.rs). `<config>` is this app's config folder
//! (`<OS config dir>/sh.teknik.code`).
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, Runtime};

pub const HANDOFF: &str = "handoff.json";
pub const CREDENTIALS: &str = "credentials.json";
const STATE: &str = "farewell.json";
pub const FROM: &str = "sh.teknik.code";
/// Marks the window as the farewell build; the shared Code view source shows the banner only when it is set.
pub const INIT_SCRIPT: &str = "window.__teknikFarewell=Object.freeze({app:'code'});";

fn config_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path().app_config_dir().map_err(|e| format!("no config folder: {e}"))
}

/* ------------------------------ pure helpers (unit tested) ------------------------------ */

/// The page people download Teknik from, built from an update feed address:
/// - a GitHub release asset (`https://github.com/<owner>/<repo>/releases/.../download/<file>`) gives that
///   project's `releases/latest` page;
/// - any other http(s) feed gives the folder the feed sits in (a mirror serves the release files there).
/// Anything else gives None, and the banner shows no link.
pub fn release_page(feed: &str) -> Option<String> {
    let url = tauri::Url::parse(feed.trim()).ok()?;
    if !matches!(url.scheme(), "https" | "http") || url.host_str().is_none() {
        return None;
    }
    let parts: Vec<&str> = url.path().split('/').filter(|s| !s.is_empty()).collect();
    if url.host_str() == Some("github.com") && parts.len() >= 3 && parts[2] == "releases" {
        return Some(format!("https://github.com/{}/{}/releases/latest", parts[0], parts[1]));
    }
    let mut u = url.clone();
    u.set_query(None);
    u.set_fragment(None);
    let path = url.path();
    let dir = match path.rfind('/') {
        Some(i) => &path[..=i],
        None => "/",
    };
    u.set_path(dir);
    Some(u.to_string())
}

fn str_or_null(v: Option<&Value>) -> Value {
    match v.and_then(Value::as_str) {
        Some(s) if !s.trim().is_empty() => Value::String(s.trim().to_string()),
        _ => Value::Null,
    }
}

/// The hand-off file from what the window sent (`web`: settings, recent_folders, own_ai) and what Rust knows.
/// Only known keys are copied, and every key-like field is dropped on the way, so a key can never end up here.
pub fn build_handoff(web: &Value, app_version: &str, now: &str, core_url: Option<&str>, updates: Value) -> Value {
    let mut settings = web.get("settings").filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({}));
    if let Some(s) = settings.as_object_mut() {
        s.remove("recent");
        if let Some(ai) = s.get_mut("ai").and_then(Value::as_object_mut) {
            for k in ["apiKey", "coreKey", "api_key", "key"] {
                ai.remove(k);
            }
        }
    }
    let recent: Vec<Value> = web
        .get("recent_folders")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .filter(|p| !p.trim().is_empty() && p.len() <= 4096 && !p.chars().any(char::is_control))
                .take(50)
                .map(|p| Value::String(p.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let own_ai = match web.get("own_ai").filter(|v| v.is_object()) {
        Some(o) => {
            let mut o = o.clone();
            if let Some(list) = o.get_mut("providers").and_then(Value::as_array_mut) {
                for p in list.iter_mut() {
                    if let Some(p) = p.as_object_mut() {
                        p.remove("apiKey");
                        p.remove("api_key");
                    }
                }
            }
            o
        }
        None => Value::Null,
    };
    json!({
        "format": "teknik-handoff",
        "schema": 1,
        "from": FROM,
        "app_version": app_version,
        "written_at": now,
        "settings": settings,
        "recent_folders": recent,
        "own_ai": own_ai,
        "core": match core_url { Some(u) => json!({ "url": u }), None => Value::Null },
        "secrets": { "file": CREDENTIALS, "sections": ["code", "own_ai_keys"] },
        "updates": updates,
    })
}

/// Provider keys from the window, by provider id. Empty keys and odd ids are dropped.
pub fn clean_keys(keys: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    if let Some(m) = keys.as_object() {
        for (id, v) in m {
            let ok_id = !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
            if let Some(k) = v.as_str().map(str::trim).filter(|k| !k.is_empty() && k.len() <= 4096) {
                if ok_id {
                    out.insert(id.clone(), Value::String(k.to_string()));
                }
            }
        }
    }
    out
}

/// Seconds since 1970 as `YYYY-MM-DDTHH:MM:SSZ` (Howard Hinnant's civil_from_days).
pub fn iso_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn now() -> String {
    iso_utc(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0))
}

/* ------------------------------ files ------------------------------ */

fn read_json(path: &Path) -> Map<String, Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// Atomic write (temporary file + rename), mode 600 where the system has modes.
pub fn write_private(path: &Path, value: &Value) -> Result<(), String> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp).map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().ok();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// The update feed this app uses: TEKNIK_UPDATE_URL or `url` in updates.json, else the one in tauri.conf.json.
fn feed<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    if let Some(u) = crate::prefs::feed_url(app) {
        return Some(u.to_string());
    }
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("endpoints"))
        .and_then(|e| e.get(0))
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn download_url<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    feed(app).and_then(|f| release_page(&f))
}

fn updates_value<R: Runtime>(app: &AppHandle<R>) -> Value {
    json!({
        "auto": crate::prefs::auto_check(app),
        "url": crate::prefs::feed_url(app).map(|u| u.to_string()),
    })
}

/* ------------------------------ Teknik Core sign-in (same file and shape as Teknik's Code view) ------------------------------ */

fn valid_core(core: &str) -> bool {
    let c = core.trim();
    (c.starts_with("http://") || c.starts_with("https://")) && c.len() <= 2048 && !c.chars().any(|ch| ch.is_control() || ch.is_whitespace())
}

fn valid_key(key: &str) -> bool {
    key.starts_with("tk_") && key.len() <= 200 && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn short(v: Option<String>, max: usize) -> Value {
    match v {
        Some(s) if !s.trim().is_empty() => Value::String(s.trim().chars().take(max).collect()),
        _ => Value::Null,
    }
}

#[tauri::command]
pub fn code_credentials_get(app: AppHandle) -> Result<Value, String> {
    let all = read_json(&config_dir(&app)?.join(CREDENTIALS));
    match all.get("code") {
        Some(Value::Object(c)) if c.get("core").and_then(Value::as_str).is_some() && c.get("api_key").and_then(Value::as_str).is_some() => {
            Ok(Value::Object(c.clone()))
        }
        _ => Ok(Value::Null),
    }
}

#[tauri::command]
pub fn code_credentials_set(
    app: AppHandle,
    core: String,
    api_key: String,
    key_id: Option<String>,
    name: Option<String>,
    user: Option<String>,
) -> Result<(), String> {
    if !valid_core(&core) {
        return Err("the Core address must start with http:// or https://".into());
    }
    if !valid_key(&api_key) {
        return Err("that is not a Teknik API key".into());
    }
    let path = config_dir(&app)?.join(CREDENTIALS);
    let mut all = read_json(&path);
    all.insert(
        "code".into(),
        json!({
            "core": core.trim().trim_end_matches('/'),
            "api_key": api_key,
            "key_id": short(key_id, 100),
            "name": short(name, 100),
            "user": short(user, 100),
        }),
    );
    write_private(&path, &Value::Object(all))
}

#[tauri::command]
pub fn code_credentials_clear(app: AppHandle) -> Result<(), String> {
    let path = config_dir(&app)?.join(CREDENTIALS);
    let mut all = read_json(&path);
    if all.remove("code").is_none() {
        return Ok(());
    }
    write_private(&path, &Value::Object(all))
}

#[tauri::command]
pub fn code_host_name() -> String {
    let name = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .unwrap_or_default();
    name.trim().chars().filter(|c| c.is_alphanumeric() || *c == '-' || *c == '.' || *c == '_').take(60).collect()
}

/* ------------------------------ farewell commands ------------------------------ */

/// What the banner needs: the download page (None: no link) and whether the owner already dismissed it.
#[tauri::command]
pub fn farewell_info(app: AppHandle) -> Value {
    let dismissed = config_dir(&app)
        .map(|d| read_json(&d.join(STATE)).get("dismissed").and_then(Value::as_bool).unwrap_or(false))
        .unwrap_or(false);
    json!({ "download_url": download_url(&app), "dismissed": dismissed })
}

/// Writes the hand-off. `handoff`: {settings, recent_folders, own_ai} as the window has them (provider keys
/// stripped by the window and again here); `provider_keys`: {providerId: key}, kept in the credentials file.
#[tauri::command]
pub fn farewell_handoff(app: AppHandle, handoff: Value, provider_keys: Value) -> Result<(), String> {
    let dir = config_dir(&app)?;
    let cred_path = dir.join(CREDENTIALS);
    let mut creds = read_json(&cred_path);
    let keys = clean_keys(&provider_keys);
    let had = creds.contains_key("own_ai_keys");
    if keys.is_empty() {
        creds.remove("own_ai_keys");
    } else {
        creds.insert("own_ai_keys".into(), Value::Object(keys));
    }
    if had || creds.contains_key("own_ai_keys") {
        write_private(&cred_path, &Value::Object(creds.clone()))?;
    }
    let core_url = creds.get("code").and_then(|c| c.get("core")).and_then(Value::as_str).map(str::to_string);
    let core_url = core_url.or_else(|| {
        handoff.get("settings").and_then(|s| s.get("ai")).and_then(|a| a.get("coreUrl")).and_then(Value::as_str).filter(|u| valid_core(u)).map(|u| u.trim().trim_end_matches('/').to_string())
    });
    let out = build_handoff(&handoff, &app.package_info().version.to_string(), &now(), core_url.as_deref(), updates_value(&app));
    write_private(&dir.join(HANDOFF), &out)
}

/// "Not now": the banner does not come back.
#[tauri::command]
pub fn farewell_dismiss(app: AppHandle) -> Result<(), String> {
    let path = config_dir(&app)?.join(STATE);
    let mut v = read_json(&path);
    v.insert("dismissed".into(), Value::Bool(true));
    v.insert("dismissed_at".into(), Value::String(now()));
    write_private(&path, &Value::Object(v))
}

/// Opens the download page in the system browser.
#[tauri::command]
pub fn farewell_open_download(app: AppHandle) -> Result<(), String> {
    let url = download_url(&app).ok_or("This copy of Teknik Code has no update feed, so there is no download page to open.")?;
    open_external(&url)
}

pub fn open_external(url: &str) -> Result<(), String> {
    let u = tauri::Url::parse(url).map_err(|e| e.to_string())?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err("only web addresses can be opened".into());
    }
    let s = u.to_string();
    #[cfg(target_os = "macos")]
    let spawned = std::process::Command::new("open").arg(&s).spawn();
    #[cfg(windows)]
    let spawned = std::process::Command::new("rundll32").arg("url.dll,FileProtocolHandler").arg(&s).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = std::process::Command::new("xdg-open").arg(&s).spawn();
    let mut child = spawned.map_err(|e| format!("could not open the browser: {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_page_comes_from_the_feed() {
        assert_eq!(
            release_page("https://github.com/someone/fork/releases/latest/download/latest-code.json").as_deref(),
            Some("https://github.com/someone/fork/releases/latest")
        );
        assert_eq!(
            release_page("https://github.com/o/r/releases/download/v0.8.0/latest-code.json").as_deref(),
            Some("https://github.com/o/r/releases/latest")
        );
        assert_eq!(release_page("https://mirror.example.net/teknik/latest-code.json?x=1").as_deref(), Some("https://mirror.example.net/teknik/"));
        assert_eq!(release_page("file:///tmp/latest-code.json"), None);
        assert_eq!(release_page("not a url"), None);
        assert_eq!(release_page(""), None);
    }

    #[test]
    fn handoff_never_carries_keys() {
        let web = json!({
            "settings": { "ai": { "mode": "core", "coreUrl": "https://core.example.net", "coreKey": "tk_secret", "apiKey": "sk-x" }, "editor": { "fontSize": 15 }, "recent": ["/a"] },
            "recent_folders": ["/home/me/site", "", "bad\u{0}path", 7],
            "own_ai": { "providers": [{ "id": "p1", "name": "Mine", "baseUrl": "https://api.example.com/v1", "apiKey": "sk-secret" }], "activeProvider": "p1" },
            "api_key": "tk_top_level"
        });
        let h = build_handoff(&web, "0.8.0", "2026-12-20T00:00:00Z", Some("https://core.example.net"), json!({ "auto": true, "url": null }));
        let text = h.to_string();
        assert!(!text.contains("tk_secret") && !text.contains("sk-x") && !text.contains("sk-secret") && !text.contains("tk_top_level"), "{text}");
        assert_eq!(h["format"], "teknik-handoff");
        assert_eq!(h["schema"], 1);
        assert_eq!(h["from"], "sh.teknik.code");
        assert_eq!(h["recent_folders"], json!(["/home/me/site"]));
        assert_eq!(h["own_ai"]["providers"][0]["name"], "Mine");
        assert_eq!(h["core"]["url"], "https://core.example.net");
        assert_eq!(h["secrets"]["file"], "credentials.json");
        assert!(h["settings"].get("recent").is_none());
        assert_eq!(h["settings"]["editor"]["fontSize"], 15);
        let fixture: Value = serde_json::from_str(include_str!("../../../test/fixtures/handoff-editor.json")).unwrap();
        let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<std::collections::BTreeSet<_>>();
        assert_eq!(keys(&h), keys(&fixture), "same top-level shape as the shared fixture Teknik's import is tested with");
    }

    #[test]
    fn provider_keys_are_cleaned() {
        let k = clean_keys(&json!({ "p1": "sk-1", "p2": "", "bad id": "sk-3", "p4": 5 }));
        assert_eq!(Value::Object(k), json!({ "p1": "sk-1" }));
    }

    #[test]
    fn private_files_are_mode_600() {
        let dir = std::env::temp_dir().join(format!("teknik-farewell-{}", std::process::id()));
        let f = dir.join("handoff.json");
        write_private(&f, &json!({ "a": 1 })).unwrap();
        assert_eq!(read_json(&f).get("a"), Some(&json!(1)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn dates() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(1_798_761_600), "2027-01-01T00:00:00Z");
    }
}
