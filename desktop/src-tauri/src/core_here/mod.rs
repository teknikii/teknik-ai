//! Teknik Core on this computer ("Run Teknik Core on this computer", docs/plans/one-app.md 4.6 and 4.7,
//! docs/contracts.md section 29). Desktop builds only.
//!
//! - `pack` (WP-D6a): check the signed manifest, check and unpack a pack.
//! - `runtime`: download with resume, start, supervise and stop the runtime from the pack.
//! - `tray`: the tray icon, shown only while this is on.
//! - `autostart`: "Start with my computer", off until the owner ticks it.
//!
//! Nothing turns on by itself: the runtime starts only when `<app config>/core-here.json` says `"on": true`, which
//! only `core_here_enable` writes (the owner's choice on the "This computer" page). Turning it off stops the
//! runtime, removes the tray and the login entry, and asks whether to keep the data and models (default keep).
//!
//! RD2: "This computer" is a row of Computers and models in the bundled app (`index.html#/models/this`), in the
//! main window (no page or window of its own; `computer/index.html` is only a redirect for old links). Only the
//! bundled app may call the `core_here_*` commands: capabilities/computer.json grants them to the main window for
//! bundled pages only, and the invoke gate in lib.rs (`native::command_allowed`) refuses any other page (the Code
//! view, Quick ask, the redirect pages). Remote Core pages, the local Core's own page included, get none.
pub mod autostart;
pub mod pack;
pub mod runtime;
pub mod tray;

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager, WindowEvent, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};

/// Sections of This computer (contract section 28, `openComputer(section)`).
pub const SECTIONS: [&str; 10] = ["home", "models", "context", "extras", "folders", "connections", "memory", "health", "logs", "settings"];

/* ------------------------------------------------------------------ settings ----------------------------------- */

/// `<app config>/core-here.json`: `{"on": bool, "dataDir": "<folder>"}`. Missing file: off.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Settings {
    pub on: bool,
    /// Where the runtime keeps chats, settings and models. Default `<app data>/core`; a migration from the old
    /// Core app may point it at that app's folder (adopted where it is, never copied).
    pub data_dir: Option<PathBuf>,
}

pub fn parse_settings(text: &str) -> Settings {
    let v: serde_json::Value = serde_json::from_str(text).unwrap_or(serde_json::Value::Null);
    Settings {
        on: v.get("on").and_then(|x| x.as_bool()).unwrap_or(false),
        data_dir: v
            .get("dataDir")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .filter(|p| p.is_absolute()),
    }
}

fn settings_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("core-here.json"))
}

pub fn read_settings(app: &AppHandle) -> Settings {
    settings_file(app).and_then(|f| fs::read_to_string(f).ok()).map(|s| parse_settings(&s)).unwrap_or_default()
}

/// Writes `on` and `dataDir`, keeping any other keys.
fn write_settings(app: &AppHandle, s: &Settings) -> Result<(), String> {
    let f = settings_file(app).ok_or("Teknik has no settings folder.")?;
    let mut v = fs::read_to_string(&f)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));
    v["on"] = serde_json::Value::Bool(s.on);
    match &s.data_dir {
        Some(d) => v["dataDir"] = serde_json::Value::String(d.to_string_lossy().into_owned()),
        None => {
            if let Some(o) = v.as_object_mut() {
                o.remove("dataDir");
            }
        }
    }
    if let Some(dir) = f.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(&f, serde_json::to_string_pretty(&v).unwrap_or_default()).map_err(|e| e.to_string())
}

/// Turned on by the owner (for the shim's `features.coreHereOn`).
pub fn is_on(app: &AppHandle) -> bool {
    read_settings(app).on
}

/// This build can run Teknik Core here (for the shim's `features.coreHere`).
pub fn supported() -> bool {
    pack::current_target().is_some()
}

/// `<app data>/core-pack`: the downloaded packs, one folder per version.
pub fn pack_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|d| d.join("core-pack")).map_err(|e| e.to_string())
}

pub fn default_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|d| d.join("core")).map_err(|e| e.to_string())
}

pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    match read_settings(app).data_dir {
        Some(d) => Ok(d),
        None => default_data_dir(app),
    }
}

/// Deleting the data folder is allowed only for our own default folder or a folder the runtime made (it holds
/// settings.json), and never for the home folder or a top-level folder.
pub fn safe_to_delete(dir: &Path, default: &Path, home: Option<&Path>) -> bool {
    dir.is_absolute()
        && dir.components().count() >= 3
        && home != Some(dir)
        && (dir == default || dir.join("settings.json").is_file())
}

/* ------------------------------------------------------------------ status ------------------------------------- */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub supported: bool,
    pub on: bool,
    pub phase: runtime::Phase,
    pub message: Option<String>,
    pub progress: Option<runtime::Progress>,
    pub status_text: String,
    pub pack_version: Option<String>,
    pub app_version: String,
    pub update_ready: bool,
    pub autostart: bool,
    pub data_dir: Option<String>,
}

pub fn status(app: &AppHandle) -> Status {
    let snap = runtime::snapshot(app);
    Status {
        supported: supported(),
        on: is_on(app),
        phase: snap.phase,
        message: snap.message,
        progress: snap.progress,
        status_text: snap.status_text,
        pack_version: snap.pack_version,
        app_version: app.package_info().version.to_string(),
        update_ready: snap.update_ready,
        autostart: autostart::is_enabled(app),
        data_dir: data_dir(app).ok().map(|d| d.to_string_lossy().into_owned()),
    }
}

/* ------------------------------------------------------------------ the page --------------------------------- */

/// This computer in Computers and models, at a section (unknown or missing: home). The section is one of SECTIONS.
pub fn computer_url(section: Option<&str>) -> String {
    format!("index.html#/models/this/{}", section_or_home(section))
}

fn section_or_home(section: Option<&str>) -> &'static str {
    section.and_then(|s| SECTIONS.iter().find(|x| **x == s).copied()).unwrap_or("home")
}

/// Shows This computer at `section` in Computers and models, in the main window (only a change of the address's
/// fragment when the bundled app is there already). When Core here is off the row offers to turn it on.
pub fn open_computer(app: &AppHandle, section: Option<&str>) {
    let section = section_or_home(section);
    if let Some(w) = app.get_webview_window("main") {
        let here = w.url().ok().map_or(false, |u| crate::native::page_kind(&u) == crate::native::Page::App);
        if here {
            let _ = w.eval(&format!("location.hash = '/models/this/{section}'")); // a fixed section name, never page input
            show_main(app);
            return;
        }
    }
    crate::native::show_bundled(app, &computer_url(Some(section)));
}

/// The app handle as the concrete runtime, for generic callers (native.rs). The app only ever runs on Wry.
pub fn wry<R: tauri::Runtime>(app: &AppHandle<R>) -> Option<&AppHandle> {
    (app as &dyn std::any::Any).downcast_ref::<AppHandle>()
}

/// The bundled origin for this platform.
#[cfg(test)]
fn local_base() -> &'static str {
    crate::native::local_base()
}

/* ------------------------------------------------------------------ __native/core-here ------------------------- */

/// `<local>__native/core-here?...` from the main window (contract section 28 style: the page navigates, Rust
/// cancels the navigation and acts; the page gets nothing back).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeAction {
    /// `?use=local|attach`: "Run Teknik Core on this computer" (or lend its GPU to another Teknik Core). The main
    /// window shows the first-run sheet with that choice made (`index.html#/setup/here` or `#/setup/lend`); the
    /// person still presses Continue there. Honoured only while the main window shows the bundled app.
    Use(&'static str),
    /// `?open=1`: on, open Teknik signed in (as `core_here_open_teknik`); off, the first-run choice.
    Open,
    /// Any other `core-here` address: cancelled, nothing happens.
    Nothing,
}

/// Parses a `__native/core-here` address on the bundled origin; None for anything else.
pub fn parse_native(url: &tauri::Url) -> Option<NativeAction> {
    if !crate::code::is_local(url) || url.path() != "/__native/core-here" {
        return None;
    }
    let mut action = NativeAction::Nothing;
    for (k, v) in url.query_pairs() {
        match (k.as_ref(), v.as_ref()) {
            ("use", "local") => action = NativeAction::Use("local"),
            ("use", "attach") => action = NativeAction::Use("attach"),
            ("open", "1") => action = NativeAction::Open,
            _ => {}
        }
    }
    Some(action)
}

/// True when the page that asked is the bundled app (RD2: the first-run sheet lives there), never a remote Core page.
pub fn is_app_page(current: Option<&tauri::Url>) -> bool {
    current.map_or(false, |u| crate::native::page_kind(u) == crate::native::Page::App)
}

/// The first-run sheet with a choice made (`local`: Teknik Core here; `attach`: lend this GPU to another one).
pub fn computer_use_url(kind: &str) -> String {
    format!("index.html#/setup/{}", if kind == "attach" { "lend" } else { "here" })
}

/// Runs a `__native/core-here` action. `current` is the main window's address when the page asked.
pub fn on_native(app: &AppHandle, action: NativeAction, current: Option<&tauri::Url>) {
    match action {
        NativeAction::Use(kind) => {
            if !is_app_page(current) {
                return; // a remote Core page can never start a download
            }
            crate::native::show_bundled(app, &computer_use_url(kind));
        }
        NativeAction::Open => {
            if is_on(app) {
                if runtime::send(app, "open").is_err() {
                    open_computer(app, Some("home"));
                }
            } else {
                offer_choice(app);
            }
        }
        NativeAction::Nothing => {}
    }
}

/// Teknik Core is off here: This computer in Computers and models, which offers to turn it on (RD2: one place).
fn offer_choice(app: &AppHandle) {
    open_computer(app, Some("home"));
}

/// Shows the main (chat) window.
pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/* ------------------------------------------------------------------ hooks for lib.rs --------------------------- */

/// Plugin and state registration (lib.rs, desktop builds).
pub fn register(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
        .plugin(autostart::plugin())
        .manage(runtime::Shell::default())
        .manage(tray::TrayState::default())
        // The chat page's teknikNative.features.coreHereOn (native.rs, WP-D3). Set in `setup` before any page
        // reads it, and kept in step by `set_on`.
        .manage(crate::native::CoreHereOn::default())
}

/// Mirrors the on/off setting into the shim flag and pushes it to the main window's page.
fn sync_flag(app: &AppHandle, on: bool) {
    app.state::<crate::native::CoreHereOn>().0.store(on, std::sync::atomic::Ordering::SeqCst);
    if let Some(main) = app.get_webview_window("main") {
        crate::native::sync(&main);
    }
}

/// Stores the owner's choice and updates the shim flag.
fn set_on(app: &AppHandle, s: &mut Settings, on: bool) -> Result<(), String> {
    s.on = on;
    write_settings(app, s)?;
    sync_flag(app, on);
    Ok(())
}

/// Runs at the end of the app's setup, after the main window and the app menu exist.
pub fn setup(app: &AppHandle) {
    sync_flag(app, is_on(app));
    if let Some(main) = app.get_webview_window("main") {
        // Started by the login entry: tray only, no window.
        if autostart::started_by_autostart() && is_on(app) {
            let _ = main.hide();
        }
        // With Core here on, closing the window keeps Teknik in the tray (Quit is in the tray menu).
        let handle = app.clone();
        let w = main.clone();
        main.on_window_event(move |e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                if is_on(&handle) {
                    api.prevent_close();
                    let _ = w.hide();
                }
            }
        });
    }
    if is_on(app) {
        runtime::turn_on(app);
    }
}

/// Same rule as the chat page's `openComputer` (native.rs): This computer in Computers and models, on or off (off,
/// it offers to turn it on). In the main window. (The app menu's View > Computers and models replaces the old
/// "This computer..." item.)
pub fn open_computer_or_offer(app: &AppHandle, section: Option<&str>) {
    if is_on(app) {
        open_computer(app, section);
        return;
    }
    offer_choice(app);
}

/* ------------------------------------------------------------------ commands (the bundled app only) ------------ */

#[tauri::command]
pub fn core_here_status(app: AppHandle) -> Status {
    status(&app)
}

/// Turns Teknik Core on this computer on: downloads the pack if needed, starts it and shows the tray.
/// Autostart stays as it is (off until the owner ticks it).
#[tauri::command]
pub fn core_here_enable(app: AppHandle) -> Result<Status, String> {
    if !supported() {
        return Err("Teknik Core cannot run on this computer: there is no Teknik Core pack for it.".into());
    }
    let mut s = read_settings(&app);
    set_on(&app, &mut s, true)?;
    runtime::turn_on(&app);
    Ok(status(&app))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataChoice {
    Keep,
    Delete,
    Cancel,
}

const KEEP: &str = "Keep them";
const DELETE: &str = "Delete them";
const CANCEL: &str = "Cancel";

/// The turn-off question's answer. Some systems report custom buttons as Yes/No/Cancel, others by their text.
pub fn data_choice(r: &MessageDialogResult) -> DataChoice {
    match r {
        MessageDialogResult::Yes => DataChoice::Keep,
        MessageDialogResult::No => DataChoice::Delete,
        MessageDialogResult::Custom(s) if s == KEEP => DataChoice::Keep,
        MessageDialogResult::Custom(s) if s == DELETE => DataChoice::Delete,
        _ => DataChoice::Cancel,
    }
}

async fn ask_data(app: &AppHandle) -> DataChoice {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(
            "Teknik Core stops on this computer and no longer starts with it.\n\nKeep your chats, settings and models \
             here, so you can turn it back on later?",
        )
        .title("Turn off Teknik Core on this computer")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::YesNoCancelCustom(KEEP.into(), DELETE.into(), CANCEL.into()))
        .show_with_result(move |r| {
            let _ = tx.send(data_choice(&r));
        });
    let choice = rx.await.unwrap_or(DataChoice::Cancel);
    if choice != DataChoice::Delete {
        return choice;
    }
    // Deleting cannot be undone: ask once more, with keeping as the way out.
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .message("Delete the chats, settings and models of Teknik Core on this computer? This cannot be undone.")
        .title("Delete Teknik Core data")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Delete".into(), KEEP.into()))
        .show(move |yes| {
            let _ = tx.send(yes);
        });
    if rx.await.unwrap_or(false) {
        DataChoice::Delete
    } else {
        DataChoice::Keep
    }
}

/// Turns it off after asking what to do with the data (keep, the default, or delete). Cancel changes nothing.
#[tauri::command]
pub async fn core_here_disable(app: AppHandle) -> Result<Status, String> {
    let choice = ask_data(&app).await;
    if choice == DataChoice::Cancel {
        return Ok(status(&app));
    }
    let mut s = read_settings(&app);
    set_on(&app, &mut s, false)?;
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || runtime::stop_blocking(&handle, std::time::Duration::from_secs(15)))
        .await
        .map_err(|e| e.to_string())?;
    let _ = autostart::set(&app, false);
    tray::hide(&app);
    show_main(&app);
    if choice == DataChoice::Delete {
        let dir = data_dir(&app)?;
        let default = default_data_dir(&app)?;
        let home = app.path().home_dir().ok();
        if dir.exists() {
            if !safe_to_delete(&dir, &default, home.as_deref()) {
                return Err(format!("Teknik Core is off. Its data folder was left alone because it does not look like one: {}", dir.display()));
            }
            fs::remove_dir_all(&dir).map_err(|e| format!("Teknik Core is off, but its data could not be deleted: {e}"))?;
        }
        if let Ok(root) = pack_root(&app) {
            let _ = fs::remove_dir_all(root);
        }
        if s.data_dir.is_some() {
            s.data_dir = None;
            write_settings(&app, &s)?;
        }
    }
    Ok(status(&app))
}

/// Address and token of the runtime's control API (127.0.0.1, per-run token).
#[tauri::command]
pub fn core_here_info(app: AppHandle) -> Result<runtime::RuntimeInfo, String> {
    runtime::info(&app)
}

/// The runtime's recent output, for "Copy details".
#[tauri::command]
pub fn core_here_log(app: AppHandle) -> Vec<String> {
    runtime::log(&app)
}

/// `start`, `stop`, `restart` (the AI engine) or `restart-core` (the whole runtime, picks up a pack update).
#[tauri::command]
pub fn core_here_engine(app: AppHandle, action: String) -> Result<(), String> {
    if !is_on(&app) {
        return Err("Teknik Core on this computer is off.".into());
    }
    match action.as_str() {
        "restart-core" => {
            runtime::restart_core(&app);
            Ok(())
        }
        "start" if runtime::send(&app, "start").is_err() => {
            runtime::turn_on(&app);
            Ok(())
        }
        "start" => Ok(()),
        "stop" | "restart" => runtime::send(&app, &action),
        _ => Err(format!("unknown action {action}")),
    }
}

/// Opens Teknik (the local Core's chat) in the main window, signed in through a one-time loopback link.
#[tauri::command]
pub fn core_here_open_teknik(app: AppHandle) -> Result<(), String> {
    runtime::send(&app, "open")
}

#[tauri::command]
pub fn core_here_get_autostart(app: AppHandle) -> bool {
    autostart::is_enabled(&app)
}

/// "Start with my computer". Only while Core here is on; turning it off removes the entry.
#[tauri::command]
pub fn core_here_set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    if enabled && !is_on(&app) {
        return Err("Turn on Teknik Core on this computer first.".into());
    }
    autostart::set(&app, enabled)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_default_to_off() {
        assert_eq!(parse_settings(""), Settings::default());
        assert_eq!(parse_settings("not json"), Settings::default());
        assert!(!parse_settings("{}").on);
        assert!(!parse_settings(r#"{"on":"yes"}"#).on, "only a real true turns it on");
        let s = parse_settings(r#"{"on":true,"dataDir":"/home/me/.teknik-core"}"#);
        assert!(s.on);
        if cfg!(unix) {
            assert_eq!(s.data_dir, Some(PathBuf::from("/home/me/.teknik-core")));
        }
        assert_eq!(parse_settings(r#"{"on":true,"dataDir":"relative/dir"}"#).data_dir, None, "relative folders are ignored");
        assert_eq!(parse_settings(r#"{"on":true,"dataDir":"  "}"#).data_dir, None);
    }

    #[test]
    fn sections() {
        assert_eq!(computer_url(None), "index.html#/models/this/home");
        assert_eq!(computer_url(Some("models")), "index.html#/models/this/models");
        assert_eq!(computer_url(Some("x'; alert(1); '")), "index.html#/models/this/home", "unknown sections are home");
        let u = tauri::Url::parse("tauri://localhost/").unwrap().join(&computer_url(Some("logs"))).unwrap();
        assert_eq!((u.path(), u.fragment()), ("/index.html", Some("/models/this/logs")));
        assert_eq!(crate::native::page_kind(&u), crate::native::Page::App, "the page the invoke gate lets run Core here");
    }

    #[test]
    fn native_core_here_addresses() {
        let p = |s: &str| parse_native(&tauri::Url::parse(s).unwrap());
        for base in ["tauri://localhost/", "http://tauri.localhost/"] {
            assert_eq!(p(&format!("{base}__native/core-here?use=local")), Some(NativeAction::Use("local")));
            assert_eq!(p(&format!("{base}__native/core-here?use=attach")), Some(NativeAction::Use("attach")));
            assert_eq!(p(&format!("{base}__native/core-here?open=1")), Some(NativeAction::Open));
            assert_eq!(p(&format!("{base}__native/core-here?use=../../x")), Some(NativeAction::Nothing));
            assert_eq!(p(&format!("{base}__native/core-here")), Some(NativeAction::Nothing));
            assert_eq!(p(&format!("{base}__native/computer#home")), None, "not ours");
        }
        assert_eq!(p("https://core.example.com/__native/core-here?use=local"), None, "remote origins are not internal addresses");
        assert_eq!(p("tauri://evil.com/__native/core-here?use=local"), None);
        assert_eq!(computer_use_url("attach"), "index.html#/setup/lend");
        assert_eq!(computer_use_url("anything"), "index.html#/setup/here");
        let u = tauri::Url::parse(local_base()).unwrap().join(&computer_use_url("local")).unwrap();
        assert_eq!((u.path(), u.query(), u.fragment()), ("/index.html", None, Some("/setup/here")));
    }

    #[test]
    fn use_is_honoured_only_from_the_bundled_app() {
        let ok = |s: &str| is_app_page(Some(&tauri::Url::parse(s).unwrap()));
        assert!(ok("tauri://localhost/index.html#/setup"));
        assert!(ok("http://tauri.localhost/index.html"));
        assert!(!ok("https://core.example.com/index.html"), "a remote Core page");
        assert!(!ok("http://127.0.0.1:8080/index.html"), "the local Core's own page");
        assert!(!ok("tauri://localhost/connect.html"), "the old start page is only a redirect");
        assert!(!ok("tauri://localhost/code/index.html"), "the Code view");
        assert!(!is_app_page(None));
    }

    #[test]
    fn turn_off_answers() {
        assert_eq!(data_choice(&MessageDialogResult::Yes), DataChoice::Keep);
        assert_eq!(data_choice(&MessageDialogResult::Custom(KEEP.into())), DataChoice::Keep);
        assert_eq!(data_choice(&MessageDialogResult::No), DataChoice::Delete);
        assert_eq!(data_choice(&MessageDialogResult::Custom(DELETE.into())), DataChoice::Delete);
        assert_eq!(data_choice(&MessageDialogResult::Cancel), DataChoice::Cancel);
        assert_eq!(data_choice(&MessageDialogResult::Custom(CANCEL.into())), DataChoice::Cancel);
        assert_eq!(data_choice(&MessageDialogResult::Ok), DataChoice::Cancel, "anything unclear changes nothing");
    }

    #[cfg(unix)]
    #[test]
    fn delete_only_what_is_ours() {
        let root = std::env::temp_dir().join(format!("teknik-core-here-del-{}", std::process::id()));
        let ours = root.join("app").join("core");
        let adopted = root.join("old-core-app");
        let other = root.join("documents");
        for d in [&ours, &adopted, &other] {
            fs::create_dir_all(d).unwrap();
        }
        fs::write(adopted.join("settings.json"), "{}").unwrap();
        assert!(safe_to_delete(&ours, &ours, None));
        assert!(safe_to_delete(&adopted, &ours, None), "a folder the runtime made");
        assert!(!safe_to_delete(&other, &ours, None), "some other folder");
        assert!(!safe_to_delete(&adopted, &ours, Some(&adopted)), "never the home folder");
        assert!(!safe_to_delete(Path::new("/"), Path::new("/"), None));
        assert!(!safe_to_delete(Path::new("relative"), Path::new("relative"), None));
        let _ = fs::remove_dir_all(root);
    }
}
