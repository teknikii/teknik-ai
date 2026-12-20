//! Farewell build of the Teknik Core tray app (docs/plans/one-app.md 4.8): Teknik Core now runs inside Teknik.
//!
//! - At every start it writes `<data>/handoff.json` (mode 600): where the data folder is, the mode and port the
//!   runtime uses, whether "Start with my computer" is on, and the update settings. No key or token is copied:
//!   they stay in `<data>/settings.json`, which Teknik adopts in place together with the rest of the folder.
//! - The dashboard shows "Teknik Core is now part of Teknik" with "Move to Teknik" and a download link built from
//!   this app's own update feed (no feed: no link, nothing points at a hosted default).
//! - "Move to Teknik" (after the owner confirms) writes the hand-off with `moved: true` and the autostart state as
//!   it was, removes this app's login entry, stops the runtime, opens the download page and quits. From then on
//!   this app does not start the runtime (Teknik uses the folder), unless the owner picks "Keep using it here"
//!   while nothing else serves that port.
//!
//! Teknik imports it once (desktop/src-tauri/src/migrate.rs). `<data>` is this app's data folder
//! (`<OS data dir>/sh.teknik.core`).
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

pub const HANDOFF: &str = "handoff.json";
pub const FROM: &str = "sh.teknik.core";
/// The runtime's own default port for the Core (packages/core-runtime/settings.js).
const DEFAULT_PORT: u64 = 47320;

/// True once the owner moved to Teknik: the runtime is not started here.
#[derive(Default)]
pub struct Moved(pub AtomicBool);

/* ------------------------------ pure helpers (unit tested) ------------------------------ */

/// Download page from an update feed: a GitHub release asset gives that project's `releases/latest` page, any other
/// http(s) feed gives the folder it sits in. Anything else: None (no link).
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

/// The Core port from the runtime's settings.json (`core.port`), else the runtime's default.
pub fn core_port(settings: &Value) -> u64 {
    settings.get("core").and_then(|c| c.get("port")).and_then(Value::as_u64).filter(|p| *p > 0 && *p < 65536).unwrap_or(DEFAULT_PORT)
}

pub struct Facts<'a> {
    pub data_dir: &'a Path,
    pub settings: &'a Value,
    pub autostart: bool,
    pub updates: Value,
    pub app_version: &'a str,
    pub now: &'a str,
    pub moved: bool,
    pub moved_at: Option<&'a str>,
}

/// The hand-off file. Only facts and a folder path: the node token and endpoint key stay in settings.json.
pub fn build_handoff(f: &Facts) -> Value {
    let mode = match f.settings.get("mode").and_then(Value::as_str) {
        Some(m @ ("local" | "attach")) => Value::String(m.to_string()),
        _ => Value::Null,
    };
    json!({
        "format": "teknik-handoff",
        "schema": 1,
        "from": FROM,
        "app_version": f.app_version,
        "written_at": f.now,
        "data_dir": f.data_dir.to_string_lossy(),
        "mode": mode,
        "port": core_port(f.settings),
        "autostart": f.autostart,
        "updates": f.updates,
        "moved": f.moved,
        "moved_at": f.moved_at,
    })
}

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

fn read_json(path: &Path) -> Value {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(Map::new()))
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

fn data_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// The hand-off as it is on disk now (empty object when there is none).
pub fn current<R: Runtime>(app: &AppHandle<R>) -> Value {
    data_dir(app).map(|d| read_json(&d.join(HANDOFF))).unwrap_or_else(|_| json!({}))
}

/// The owner moved to Teknik (and has not picked "Keep using it here" since).
pub fn moved_on_disk<R: Runtime>(app: &AppHandle<R>) -> bool {
    current(app).get("moved").and_then(Value::as_bool).unwrap_or(false)
}

fn feed(app: &AppHandle) -> Option<String> {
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

fn download_url(app: &AppHandle) -> Option<String> {
    feed(app).and_then(|f| release_page(&f))
}

/// Writes the hand-off. `autostart` is the login-entry state to hand over (read before "Move" removes it).
pub fn write(app: &AppHandle, moved: bool, autostart: bool) -> Result<(), String> {
    let dir = data_dir(app)?;
    let settings = read_json(&dir.join("settings.json"));
    let updates = json!({
        "auto": crate::prefs::auto_check(app),
        "url": crate::prefs::feed_url(app).map(|u| u.to_string()),
    });
    let stamp = now();
    let version = app.package_info().version.to_string();
    let facts = Facts {
        data_dir: &dir,
        settings: &settings,
        autostart,
        updates,
        app_version: &version,
        now: &stamp,
        moved,
        moved_at: if moved { Some(&stamp) } else { None },
    };
    write_private(&dir.join(HANDOFF), &build_handoff(&facts))
}

/// At start: a normal start refreshes the hand-off; after a move it is left as it is (it carries the autostart
/// state from before the move).
pub fn on_start(app: &AppHandle) -> bool {
    let moved = moved_on_disk(app);
    app.state::<Moved>().0.store(moved, Ordering::SeqCst);
    if !moved {
        let autostart = app.autolaunch().is_enabled().unwrap_or(false);
        if let Err(e) = write(app, false, autostart) {
            eprintln!("[farewell] could not write the hand-off for Teknik: {e}");
        }
    }
    moved
}

fn port_in_use(port: u64) -> bool {
    let Ok(port) = u16::try_from(port) else { return false };
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(300)).is_ok()
}

async fn ask(app: &AppHandle, title: &str, text: &str, ok: &str, cancel: &str) -> bool {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(text)
        .title(title)
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(ok.to_string(), cancel.to_string()))
        .show(move |yes| {
            let _ = tx.send(yes);
        });
    rx.await.unwrap_or(false)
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

/* ------------------------------ commands ------------------------------ */

/// For the dashboard banner: the download page (None: no link) and whether the owner already moved.
#[tauri::command]
pub fn farewell_info(app: AppHandle) -> Value {
    json!({ "download_url": download_url(&app), "moved": app.state::<Moved>().0.load(Ordering::SeqCst) })
}

#[tauri::command]
pub fn farewell_open_download(app: AppHandle) -> Result<(), String> {
    let url = download_url(&app).ok_or("This copy of Teknik Core has no update feed, so there is no download page to open.")?;
    open_external(&url)
}

/// "Move to Teknik": asks first, then hands over, removes the login entry, stops the runtime, opens the download
/// page and quits. Returns false when the owner cancelled.
#[tauri::command]
pub async fn farewell_move(app: AppHandle) -> Result<bool, String> {
    let text = "Teknik Core now runs inside Teknik.\n\nMoving stops Teknik Core here, stops this app starting with your computer and opens the download page for Teknik. Your chats, settings and models stay where they are: Teknik picks them up the first time you open it, and starts with your computer if this app did.";
    if !ask(&app, "Move to Teknik", text, "Move to Teknik", "Cancel").await {
        return Ok(false);
    }
    let autostart = app.autolaunch().is_enabled().unwrap_or(false);
    write(&app, true, autostart)?;
    app.state::<Moved>().0.store(true, Ordering::SeqCst);
    if autostart {
        let _ = app.autolaunch().disable();
    }
    if let Some(url) = download_url(&app) {
        let _ = open_external(&url);
    }
    crate::quit(&app);
    Ok(true)
}

/// "Keep using it here" after a move: only while nothing else (Teknik) serves this Core's port.
#[tauri::command]
pub fn farewell_stay(app: AppHandle) -> Result<(), String> {
    let dir = data_dir(&app)?;
    let port = core_port(&read_json(&dir.join("settings.json")));
    if port_in_use(port) {
        return Err("Teknik is using these chats and models now. Quit Teknik first, or keep using Teknik.".into());
    }
    let autostart = current(&app).get("autostart").and_then(Value::as_bool).unwrap_or(false);
    write(&app, false, autostart)?;
    app.state::<Moved>().0.store(false, Ordering::SeqCst);
    if autostart {
        let _ = app.autolaunch().enable();
    }
    crate::start_runtime(&app).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_page_comes_from_the_feed() {
        assert_eq!(
            release_page("https://github.com/someone/fork/releases/latest/download/latest-core.json").as_deref(),
            Some("https://github.com/someone/fork/releases/latest")
        );
        assert_eq!(release_page("https://mirror.example.net/t/latest-core.json").as_deref(), Some("https://mirror.example.net/t/"));
        assert_eq!(release_page("ftp://x/y.json"), None);
    }

    #[test]
    fn handoff_has_facts_not_secrets() {
        let settings = json!({ "mode": "local", "core": { "port": 47999 }, "localNodeToken": "tkn_secret", "endpoint": { "key": "tke_secret" } });
        let dir = PathBuf::from("/home/me/.local/share/sh.teknik.core");
        let h = build_handoff(&Facts {
            data_dir: &dir,
            settings: &settings,
            autostart: true,
            updates: json!({ "auto": true, "url": null }),
            app_version: "0.8.0",
            now: "2026-12-20T00:00:00Z",
            moved: true,
            moved_at: Some("2026-12-20T00:00:00Z"),
        });
        let text = h.to_string();
        assert!(!text.contains("tkn_secret") && !text.contains("tke_secret"), "{text}");
        assert_eq!(h["from"], "sh.teknik.core");
        assert_eq!(h["data_dir"], "/home/me/.local/share/sh.teknik.core");
        assert_eq!(h["mode"], "local");
        assert_eq!(h["port"], 47999);
        assert_eq!(h["autostart"], true);
        assert_eq!(h["moved"], true);
        let fixture: Value = serde_json::from_str(include_str!("../../../test/fixtures/handoff-core.json")).unwrap();
        let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<std::collections::BTreeSet<_>>();
        assert_eq!(keys(&h), keys(&fixture), "same top-level shape as the shared fixture Teknik's import is tested with");
    }

    #[test]
    fn port_and_mode_defaults() {
        assert_eq!(core_port(&json!({})), 47320);
        assert_eq!(core_port(&json!({ "core": { "port": 0 } })), 47320);
        let dir = PathBuf::from("/d");
        let h = build_handoff(&Facts {
            data_dir: &dir,
            settings: &json!({ "mode": "weird" }),
            autostart: false,
            updates: Value::Null,
            app_version: "0.8.0",
            now: "t",
            moved: false,
            moved_at: None,
        });
        assert_eq!(h["mode"], Value::Null);
        assert_eq!(h["moved_at"], Value::Null);
    }

    #[test]
    fn handoff_file_is_private() {
        let dir = std::env::temp_dir().join(format!("teknik-core-farewell-{}", std::process::id()));
        let f = dir.join(HANDOFF);
        write_private(&f, &json!({ "moved": true })).unwrap();
        assert_eq!(read_json(&f)["moved"], true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
