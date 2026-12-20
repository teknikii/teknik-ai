//! Import from the old Teknik Code and Teknik Core apps, once (docs/plans/one-app.md 4.8, WP-D7).
//!
//! Their farewell builds leave a hand-off file (shapes: test/fixtures/handoff-{editor,core}.json):
//! - Teknik Code: `<OS config dir>/sh.teknik.code/handoff.json`. Keys are not in it: the Teknik Core key is in that
//!   folder's `credentials.json` (section `code`) and own-AI provider keys in the same file (section `own_ai_keys`).
//! - Teknik Core: `<OS data dir>/sh.teknik.core/handoff.json`. Facts only (data folder, mode, port, autostart,
//!   `moved`); the runtime's own secrets stay in that folder's settings.json.
//!
//! What Teknik does with them, at start (`run`, before any window exists):
//! - Recent folders are merged into `<app config>/code-recent.json` (Teknik's first, then the editor's that still
//!   exist; at most 10).
//! - The Code view's Teknik Core sign-in is copied into `<app config>/credentials.json` (mode 600) when Teknik has
//!   none.
//! - The Code view settings and the own-AI providers (with their keys) live in the webview's storage, so they are
//!   written by a script once the main window shows a bundled page (`on_page_load`, script in migrate_apply.js):
//!   Code settings only when Teknik has none, providers only when the chat app has none.
//! - The old Core's data folder is adopted where it is: `<app config>/core-here.json` gets `dataDir` (nothing is
//!   copied or moved, models included). Only after the owner picked "Move to Teknik" in the old app (it stopped its
//!   runtime and removed its login entry first), and only when Teknik has no Core here of its own. Then Core here
//!   is turned on, and "Start with my computer" is turned on only if the old app had it on. If something still
//!   answers on that Core's port (the old app is running), it is not turned on and the owner is told why.
//!
//! Each part runs once: `<app config>/imported.json` records it.
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

pub const IMPORTED: &str = "imported.json";
pub const HANDOFF: &str = "handoff.json";
pub const OLD_EDITOR_ID: &str = "sh.teknik.code";
pub const OLD_CORE_ID: &str = "sh.teknik.core";
const MAX_RECENT: usize = 10;
const APPLY_JS: &str = include_str!("migrate_apply.js");

/// Set by `run` when the browser-side part of the editor import still has to happen (cheap check per page load).
static BROWSER_PENDING: AtomicBool = AtomicBool::new(false);

/// Where everything is. Teknik's own config folder, the old editor's config folder, the old Core app's data folder.
#[derive(Debug, Clone)]
pub struct Paths {
    pub config: PathBuf,
    pub editor: PathBuf,
    pub core: PathBuf,
}

/* ------------------------------ files ------------------------------ */

fn read_obj(path: &Path) -> Map<String, Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// Atomic write (temporary file + rename); `private` makes it mode 600 where the system has modes.
fn write_json(path: &Path, value: &Value, private: bool) -> Result<(), String> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.import-tmp");
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            if private {
                opts.mode(0o600);
            }
        }
        let mut f = opts.open(&tmp).map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().ok();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if private {
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
    }
    #[cfg(not(unix))]
    let _ = private;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// A hand-off file from the app `from`, or None (missing, unreadable, another format or a newer schema).
pub fn read_handoff(dir: &Path, from: &str) -> Option<Map<String, Value>> {
    let h = read_obj(&dir.join(HANDOFF));
    let ok = h.get("format").and_then(Value::as_str) == Some("teknik-handoff")
        && h.get("schema").and_then(Value::as_u64) == Some(1)
        && h.get("from").and_then(Value::as_str) == Some(from);
    ok.then_some(h)
}

fn valid_core(core: &str) -> bool {
    let c = core.trim();
    (c.starts_with("http://") || c.starts_with("https://")) && c.len() <= 2048 && !c.chars().any(|ch| ch.is_control() || ch.is_whitespace())
}

fn valid_key(key: &str) -> bool {
    key.starts_with("tk_") && key.len() <= 200 && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/* ------------------------------ editor ------------------------------ */

/// Teknik's recent list (`[{path, opened_at}]`, newest first) with the editor's folders added after it: only
/// absolute folders that exist, no duplicates, at most 10.
pub fn merge_recent(existing: Vec<Value>, incoming: &[String], at: &str) -> Vec<Value> {
    let mut out: Vec<Value> = existing
        .into_iter()
        .filter(|r| r.get("path").and_then(Value::as_str).is_some())
        .collect();
    for p in incoming {
        if out.len() >= MAX_RECENT {
            break;
        }
        let path = Path::new(p);
        if !path.is_absolute() || !path.is_dir() {
            continue;
        }
        if out.iter().any(|r| r.get("path").and_then(Value::as_str) == Some(p.as_str())) {
            continue;
        }
        out.push(json!({ "path": p, "opened_at": at }));
    }
    out.truncate(MAX_RECENT);
    out
}

/// The file part of the editor import: recent folders and the Teknik Core sign-in. None when there is no hand-off.
pub fn import_editor_files(paths: &Paths, now: &str) -> Option<Value> {
    let h = read_handoff(&paths.editor, OLD_EDITOR_ID)?;
    let at = h.get("written_at").and_then(Value::as_str).unwrap_or(now).to_string();

    // Recent folders.
    let incoming: Vec<String> = h
        .get("recent_folders")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let recent_file = paths.config.join("code-recent.json");
    let existing: Vec<Value> = std::fs::read_to_string(&recent_file)
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok())
        .unwrap_or_default();
    let before = existing.len();
    let merged = merge_recent(existing, &incoming, &at);
    let added = merged.len().saturating_sub(before);
    if added > 0 {
        let _ = write_json(&recent_file, &Value::Array(merged), false);
    }

    // Teknik Core sign-in: by reference to the old app's credentials file, copied only when Teknik has none.
    let old = read_obj(&paths.editor.join("credentials.json"));
    let mut core = false;
    if let Some(Value::Object(c)) = old.get("code") {
        let usable = c.get("core").and_then(Value::as_str).map_or(false, valid_core)
            && c.get("api_key").and_then(Value::as_str).map_or(false, valid_key);
        let cred_file = paths.config.join("credentials.json");
        let mut mine = read_obj(&cred_file);
        if usable && !mine.contains_key("code") {
            mine.insert("code".into(), Value::Object(c.clone()));
            core = write_json(&cred_file, &Value::Object(mine), true).is_ok();
        }
    }
    Some(json!({ "at": now, "from": paths.editor.to_string_lossy(), "recent_added": added, "core_sign_in": core, "browser": false }))
}

/// What the main window's bundled page writes into the webview's storage: the Code view settings (with the
/// editor's recent list) and the own-AI providers with their keys put back from the old credentials file.
pub fn browser_payload(editor_dir: &Path) -> Option<Value> {
    let h = read_handoff(editor_dir, OLD_EDITOR_ID)?;
    let mut settings = h.get("settings").filter(|v| v.is_object()).cloned();
    if let (Some(s), Some(r)) = (settings.as_mut().and_then(Value::as_object_mut), h.get("recent_folders")) {
        s.insert("recent".into(), r.clone());
    }
    let keys = read_obj(&editor_dir.join("credentials.json")).get("own_ai_keys").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut own = h.get("own_ai").filter(|v| v.get("providers").and_then(Value::as_array).map_or(false, |a| !a.is_empty())).cloned();
    if let Some(list) = own.as_mut().and_then(|o| o.get_mut("providers")).and_then(Value::as_array_mut) {
        for p in list.iter_mut() {
            let id = p.get("id").and_then(Value::as_str).map(str::to_string);
            if let (Some(id), Some(obj)) = (id, p.as_object_mut()) {
                let key = keys.get(&id).and_then(Value::as_str).unwrap_or("");
                obj.insert("apiKey".into(), Value::String(key.to_string()));
            }
        }
    }
    if settings.is_none() && own.is_none() {
        return None;
    }
    Some(json!({ "code_settings": settings, "own_ai": own }))
}

/// The script for the main window: migrate_apply.js called with the payload. JSON is valid JavaScript; `<` and the
/// two line separators are escaped so the text is safe anywhere.
pub fn apply_script(payload: &Value) -> String {
    let data = serde_json::to_string(payload)
        .unwrap_or_else(|_| "null".into())
        .replace('<', "\\u003c")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    format!("({APPLY_JS})({data});")
}

/* ------------------------------ Core ------------------------------ */

#[derive(Debug, Clone, PartialEq)]
pub enum CoreOutcome {
    /// No hand-off from the old Core app.
    None,
    /// The owner has not picked "Move to Teknik" yet: the old app still owns the folder. Not recorded, so it is
    /// looked at again next start.
    NotMoved,
    /// Teknik already runs a Core here of its own (or the hand-off's folder is gone): nothing changed.
    Kept,
    /// The folder is adopted, but something answers on its port (the old app still runs): not turned on.
    Busy { data_dir: PathBuf, port: u64 },
    /// The folder is adopted and Core here is on; `autostart` is what the old app had.
    Adopted { data_dir: PathBuf, autostart: bool },
}

/// The old Core's data folder from the hand-off: absolute, a folder, and made by the runtime (it holds
/// settings.json). Falls back to the folder the hand-off is in.
fn core_data_dir(h: &Map<String, Value>, core_dir: &Path) -> Option<PathBuf> {
    let from_file = h.get("data_dir").and_then(Value::as_str).map(PathBuf::from);
    [from_file, Some(core_dir.to_path_buf())]
        .into_iter()
        .flatten()
        .find(|d| d.is_absolute() && d.is_dir() && d.join("settings.json").is_file())
}

/// Writes `dataDir` (and `on` when given) into `<app config>/core-here.json`, keeping every other key.
fn adopt(config: &Path, data_dir: &Path, on: Option<bool>) -> Result<(), String> {
    let file = config.join("core-here.json");
    let mut v = read_obj(&file);
    v.insert("dataDir".into(), Value::String(data_dir.to_string_lossy().into_owned()));
    if let Some(on) = on {
        v.insert("on".into(), Value::Bool(on));
    }
    write_json(&file, &Value::Object(v), false)
}

/// The Core part of the import. `busy(port)` says whether something answers on 127.0.0.1:port.
pub fn import_core(paths: &Paths, busy: &dyn Fn(u64) -> bool) -> CoreOutcome {
    let Some(h) = read_handoff(&paths.core, OLD_CORE_ID) else { return CoreOutcome::None };
    if h.get("moved").and_then(Value::as_bool) != Some(true) {
        return CoreOutcome::NotMoved;
    }
    let mine = read_obj(&paths.config.join("core-here.json"));
    let has_own = mine.get("on").and_then(Value::as_bool) == Some(true) || mine.get("dataDir").and_then(Value::as_str).map_or(false, |s| !s.trim().is_empty());
    let Some(data_dir) = core_data_dir(&h, &paths.core) else { return CoreOutcome::Kept };
    if has_own {
        return CoreOutcome::Kept;
    }
    let port = h.get("port").and_then(Value::as_u64).filter(|p| *p > 0 && *p < 65536).unwrap_or(47320);
    if busy(port) {
        return match adopt(&paths.config, &data_dir, None) {
            Ok(()) => CoreOutcome::Busy { data_dir, port },
            Err(_) => CoreOutcome::Kept,
        };
    }
    match adopt(&paths.config, &data_dir, Some(true)) {
        Ok(()) => CoreOutcome::Adopted { data_dir, autostart: h.get("autostart").and_then(Value::as_bool).unwrap_or(false) },
        Err(_) => CoreOutcome::Kept,
    }
}

/* ------------------------------ once ------------------------------ */

/// What `run_files` did this time.
#[derive(Debug, Default, PartialEq)]
pub struct Report {
    pub editor: bool,
    pub core: Option<CoreOutcome>,
    /// The browser-side editor import is still to do.
    pub browser_pending: bool,
    /// "Start with my computer" still has to be turned on (the old Core app had it on).
    pub autostart_pending: bool,
}

/// Every file step, each at most once (recorded in `<app config>/imported.json`).
pub fn run_files(paths: &Paths, now: &str, busy: &dyn Fn(u64) -> bool) -> Report {
    let state_file = paths.config.join(IMPORTED);
    let mut state = read_obj(&state_file);
    let mut changed = false;
    let mut report = Report::default();

    if !state.contains_key("editor") {
        if let Some(rec) = import_editor_files(paths, now) {
            state.insert("editor".into(), rec);
            report.editor = true;
            changed = true;
        }
    }
    if !state.contains_key("core") {
        let outcome = import_core(paths, busy);
        let rec = match &outcome {
            CoreOutcome::None | CoreOutcome::NotMoved => None,
            CoreOutcome::Kept => Some(json!({ "at": now, "from": paths.core.to_string_lossy(), "kept": true })),
            CoreOutcome::Busy { data_dir, port } => Some(json!({ "at": now, "from": paths.core.to_string_lossy(), "data_dir": data_dir.to_string_lossy(), "on": false, "busy_port": port, "autostart": false, "autostart_done": true })),
            CoreOutcome::Adopted { data_dir, autostart } => Some(json!({ "at": now, "from": paths.core.to_string_lossy(), "data_dir": data_dir.to_string_lossy(), "on": true, "autostart": autostart, "autostart_done": !autostart })),
        };
        if let Some(rec) = rec {
            state.insert("core".into(), rec);
            changed = true;
        }
        if outcome != CoreOutcome::None {
            report.core = Some(outcome);
        }
    }
    if changed {
        state.insert("version".into(), json!(1));
        let _ = write_json(&state_file, &Value::Object(state.clone()), false);
    }
    report.browser_pending = state.get("editor").and_then(|e| e.get("browser")).and_then(Value::as_bool) == Some(false);
    report.autostart_pending = state.get("core").and_then(|c| c.get("autostart_done")).and_then(Value::as_bool) == Some(false);
    report
}

/// Records one finished step (`editor.browser` or `core.autostart_done`) in imported.json.
fn mark(config: &Path, part: &str, key: &str, value: Value) {
    let file = config.join(IMPORTED);
    let mut state = read_obj(&file);
    if let Some(Value::Object(p)) = state.get_mut(part) {
        p.insert(key.into(), value);
        let _ = write_json(&file, &Value::Object(state), false);
    }
}

/* ------------------------------ app glue ------------------------------ */

pub fn paths<R: Runtime>(app: &AppHandle<R>) -> Option<Paths> {
    let p = app.path();
    Some(Paths {
        config: p.app_config_dir().ok()?,
        editor: p.config_dir().ok()?.join(OLD_EDITOR_ID),
        core: p.data_dir().ok()?.join(OLD_CORE_ID),
    })
}

fn port_in_use(port: u64) -> bool {
    let Ok(port) = u16::try_from(port) else { return false };
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(300)).is_ok()
}

fn now() -> String {
    crate::code::iso_utc(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0))
}

/// "Start with my computer" through the autostart plugin, when it is registered (Core here, WP-D6b). Until then
/// the wish stays recorded and is tried again next start.
fn enable_autostart<R: Runtime>(app: &AppHandle<R>) -> bool {
    match app.try_state::<tauri_plugin_autostart::AutoLaunchManager>() {
        Some(al) => al.enable().is_ok(),
        None => false,
    }
}

/// At the start of the app's setup, before any window: the file steps, autostart, and a note when the old Core
/// app is still running.
pub fn run<R: Runtime>(app: &AppHandle<R>) {
    let Some(paths) = paths(app) else { return };
    let report = run_files(&paths, &now(), &port_in_use);
    BROWSER_PENDING.store(report.browser_pending, Ordering::SeqCst);
    if report.autostart_pending && enable_autostart(app) {
        mark(&paths.config, "core", "autostart_done", Value::Bool(true));
    }
    if let Some(CoreOutcome::Busy { .. }) = report.core {
        use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
        app.dialog()
            .message("The old Teknik Core app is still running. Quit it from its icon next to the clock, then turn on Teknik Core in Teknik (Teknik menu, This computer). Your chats and models are already set up for it.")
            .title("Quit the old Teknik Core app")
            .kind(MessageDialogKind::Info)
            .show(|_| {});
    }
}

/// From the main window's page-load handler (native.rs): writes the editor's browser-side settings once a bundled
/// page has loaded.
pub fn on_page_load<R: Runtime>(w: &WebviewWindow<R>) {
    if !BROWSER_PENDING.load(Ordering::SeqCst) {
        return;
    }
    let Ok(url) = w.url() else { return };
    if !crate::code::is_local(&url) || url.scheme() == "about" || !(url.path() == "/connect.html" || url.path() == "/index.html") {
        return;
    }
    let Some(paths) = paths(w.app_handle()) else { return };
    BROWSER_PENDING.store(false, Ordering::SeqCst);
    if let Some(payload) = browser_payload(&paths.editor) {
        if w.eval(&apply_script(&payload)).is_err() {
            BROWSER_PENDING.store(true, Ordering::SeqCst);
            return;
        }
    }
    mark(&paths.config, "editor", "browser", Value::String(now()));
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Tmp {
        fn new(name: &str) -> Tmp {
            let d = std::env::temp_dir().join(format!("teknik-migrate-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(&d).unwrap();
            Tmp(d)
        }
        fn paths(&self) -> Paths {
            Paths { config: self.0.join("teknik"), editor: self.0.join("sh.teknik.code"), core: self.0.join("sh.teknik.core") }
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write(p: &Path, v: &Value) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, serde_json::to_string(v).unwrap()).unwrap();
    }

    fn fixture(name: &str) -> Value {
        let text = match name {
            "editor" => include_str!("../../../test/fixtures/handoff-editor.json"),
            _ => include_str!("../../../test/fixtures/handoff-core.json"),
        };
        serde_json::from_str(text).unwrap()
    }

    /// The old editor's folder: the fixture hand-off with real folders, and its credentials file.
    fn old_editor(t: &Tmp) -> (PathBuf, PathBuf) {
        let p = t.paths();
        let a = t.0.join("proj-a");
        let b = t.0.join("proj-b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let mut h = fixture("editor");
        h["recent_folders"] = json!([a.to_string_lossy(), b.to_string_lossy(), "/no/such/folder", "relative/x"]);
        write(&p.editor.join(HANDOFF), &h);
        write(
            &p.editor.join("credentials.json"),
            &json!({ "code": { "core": "https://core.example.net", "api_key": "tk_abc123", "key_id": "7", "name": null, "user": "me" }, "own_ai_keys": { "p1": "sk-provider" } }),
        );
        (a, b)
    }

    /// The old Core app's folder with settings.json, a model file and the fixture hand-off pointing at it.
    fn old_core(t: &Tmp, moved: bool, autostart: bool) -> PathBuf {
        let p = t.paths();
        let models = p.core.join("models");
        std::fs::create_dir_all(&models).unwrap();
        write(&p.core.join("settings.json"), &json!({ "mode": "local", "core": { "port": 47320 }, "localNodeToken": "tkn_x" }));
        std::fs::write(models.join("model.gguf"), vec![7u8; 4096]).unwrap();
        let mut h = fixture("core");
        h["data_dir"] = json!(p.core.to_string_lossy());
        h["moved"] = json!(moved);
        h["autostart"] = json!(autostart);
        write(&p.core.join(HANDOFF), &h);
        p.core.clone()
    }

    fn free(_: u64) -> bool {
        false
    }

    fn files_under(d: &Path) -> usize {
        let mut n = 0;
        if let Ok(rd) = std::fs::read_dir(d) {
            for e in rd.flatten() {
                let p = e.path();
                n += if p.is_dir() { files_under(&p) } else { 1 };
            }
        }
        n
    }

    #[test]
    fn editor_import_merges_recent_and_sign_in() {
        let t = Tmp::new("editor");
        let p = t.paths();
        let (a, b) = old_editor(&t);
        let mine = t.0.join("mine");
        std::fs::create_dir_all(&mine).unwrap();
        write(&p.config.join("code-recent.json"), &json!([{ "path": mine.to_string_lossy(), "opened_at": "t0" }, { "path": a.to_string_lossy(), "opened_at": "t1" }]));
        let r = run_files(&p, "now", &free);
        assert!(r.editor && r.browser_pending);
        let recent: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(p.config.join("code-recent.json")).unwrap()).unwrap();
        let list: Vec<&str> = recent.iter().map(|x| x["path"].as_str().unwrap()).collect();
        assert_eq!(list, vec![mine.to_str().unwrap(), a.to_str().unwrap(), b.to_str().unwrap()], "Teknik's first, no duplicates, missing and relative folders skipped");
        let creds = read_obj(&p.config.join("credentials.json"));
        assert_eq!(creds["code"]["api_key"], "tk_abc123");
        assert!(!creds.contains_key("own_ai_keys"), "provider keys go to the webview, not into Teknik's credentials file");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(p.config.join("credentials.json")).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn import_happens_once() {
        let t = Tmp::new("once");
        let p = t.paths();
        old_editor(&t);
        old_core(&t, true, false);
        let first = run_files(&p, "now", &free);
        assert!(first.editor);
        assert!(matches!(first.core, Some(CoreOutcome::Adopted { .. })));
        // The owner changes things in Teknik afterwards; a second start must not import again.
        write(&p.config.join("code-recent.json"), &json!([]));
        write(&p.config.join("core-here.json"), &json!({ "on": false }));
        std::fs::remove_file(p.config.join("credentials.json")).unwrap();
        let second = run_files(&p, "later", &free);
        assert!(!second.editor && second.core.is_none());
        assert_eq!(std::fs::read_to_string(p.config.join("code-recent.json")).unwrap().trim(), "[]");
        assert_eq!(read_obj(&p.config.join("core-here.json"))["on"], false);
        assert!(!p.config.join("credentials.json").exists());
        let state = read_obj(&p.config.join(IMPORTED));
        assert_eq!(state["version"], 1);
        assert_eq!(state["editor"]["at"], "now");
        assert_eq!(state["core"]["at"], "now");
    }

    #[test]
    fn core_folder_is_adopted_in_place_without_copying() {
        let t = Tmp::new("adopt");
        let p = t.paths();
        let core = old_core(&t, true, true);
        let before = files_under(&core);
        let r = run_files(&p, "now", &free);
        assert_eq!(r.core, Some(CoreOutcome::Adopted { data_dir: core.clone(), autostart: true }));
        assert!(r.autostart_pending, "autostart was on in the old app");
        let ch = read_obj(&p.config.join("core-here.json"));
        assert_eq!(ch["dataDir"], core.to_string_lossy().as_ref());
        assert_eq!(ch["on"], true);
        assert_eq!(files_under(&core), before, "nothing added to or taken from the old folder");
        assert!(core.join("models/model.gguf").is_file(), "models stay where they are");
        // Teknik's own folder holds only small settings files: no database, no models.
        let mut names: Vec<String> = std::fs::read_dir(&p.config).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, vec!["core-here.json", "imported.json"]);
        mark(&p.config, "core", "autostart_done", Value::Bool(true));
        assert!(!run_files(&p, "later", &free).autostart_pending);
    }

    #[test]
    fn autostart_off_stays_off() {
        let t = Tmp::new("auto-off");
        let p = t.paths();
        old_core(&t, true, false);
        let r = run_files(&p, "now", &free);
        assert_eq!(r.core, Some(CoreOutcome::Adopted { data_dir: p.core.clone(), autostart: false }));
        assert!(!r.autostart_pending);
    }

    #[test]
    fn core_waits_for_move_and_keeps_teknik_own() {
        let t = Tmp::new("wait");
        let p = t.paths();
        old_core(&t, false, true);
        assert_eq!(run_files(&p, "now", &free).core, Some(CoreOutcome::NotMoved));
        assert!(!p.config.join("core-here.json").exists());
        assert!(!read_obj(&p.config.join(IMPORTED)).contains_key("core"), "looked at again next start");
        // Moved, but Teknik already runs its own Core here: keep it.
        old_core(&t, true, true);
        write(&p.config.join("core-here.json"), &json!({ "on": true }));
        assert_eq!(run_files(&p, "now", &free).core, Some(CoreOutcome::Kept));
        assert_eq!(read_obj(&p.config.join("core-here.json")).get("dataDir"), None);
    }

    #[test]
    fn old_app_still_running_is_not_turned_on() {
        let t = Tmp::new("busy");
        let p = t.paths();
        old_core(&t, true, true);
        let r = run_files(&p, "now", &|port| port == 47320);
        assert_eq!(r.core, Some(CoreOutcome::Busy { data_dir: p.core.clone(), port: 47320 }));
        let ch = read_obj(&p.config.join("core-here.json"));
        assert_eq!(ch["dataDir"], p.core.to_string_lossy().as_ref());
        assert!(ch.get("on").is_none());
        assert!(!r.autostart_pending);
    }

    #[test]
    fn missing_or_odd_handoffs_do_nothing() {
        let t = Tmp::new("none");
        let p = t.paths();
        assert_eq!(run_files(&p, "now", &free), Report::default());
        write(&p.editor.join(HANDOFF), &json!({ "format": "teknik-handoff", "schema": 2, "from": "sh.teknik.code" }));
        write(&p.core.join(HANDOFF), &json!({ "format": "other", "schema": 1, "from": "sh.teknik.core", "moved": true }));
        assert_eq!(run_files(&p, "now", &free), Report::default());
        assert!(!p.config.join(IMPORTED).exists());
    }

    #[test]
    fn browser_payload_puts_keys_back_only_for_the_page() {
        let t = Tmp::new("payload");
        let p = t.paths();
        old_editor(&t);
        let d = browser_payload(&p.editor).unwrap();
        assert_eq!(d["own_ai"]["providers"][0]["apiKey"], "sk-provider");
        assert_eq!(d["code_settings"]["editor"]["fontSize"], 15);
        assert!(d["code_settings"]["recent"].is_array());
        let js = apply_script(&json!({ "own_ai": { "providers": [{ "name": "</script>\u{2028}" }] } }));
        assert!(js.starts_with('(') && js.ends_with(");"));
        assert!(!js.contains("</script>") && !js.contains('\u{2028}'));
        assert!(APPLY_JS.trim_end().ends_with(')'), "migrate_apply.js is one expression with no trailing semicolon");
    }
}
