//! Native OS features for the desktop app (WP-U2b, docs/contracts.md section 37). Desktop builds only.
//!
//! - `notify`: system notifications (approval waiting, long reply finished, a session needs an answer, a model
//!   download finished). Clicking one focuses the main window on that item.
//! - `hotkey` + `quick`: an optional global shortcut that opens the Quick ask window (the one extra window).
//! - `shell`: "Open in Teknik" in the file manager (per user, only while the setting is on), the Windows jump list,
//!   and the command line arguments `--attach`, `--new-chat`, `--quick-ask`, `--open-code`, `--computer`.
//! - `badge`: the number of waiting approvals on the dock or taskbar icon.
//!
//! The main window may show a remote Teknik Core page, so it never gets IPC. Its page asks for these through the
//! same navigation pattern as `window.teknikNative` v2 (`<local>__native/os/...`, contract section 28): Rust cancels
//! the navigation and acts. Anything that changes the system (the global shortcut, the file manager entries) is
//! only turned on after a native confirmation that a page cannot answer for the user.
//!
//! Rust hands things to the page (a notification that was clicked, a file to attach, a Quick ask question) through
//! a small queue: `window.__teknikNativeDeliver([...])`. The page acknowledges each item by its number
//! (`__native/os/ack?seq=`), so an item survives a page change (start page, sign-in) until the chat page takes it.
//!
//! Settings: `<app config>/os.json` `{"notifications": false, "badge": true, "quickAsk": "", "openWith": false}`.
pub mod badge;
pub mod hotkey;
pub mod notify;
pub mod quick;
pub mod shell;
#[cfg(windows)]
mod win;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime, WebviewWindow, Wry};

/* ------------------------------------------------------------------ settings ----------------------------------- */

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settings {
    /// System notifications. Off until the owner turns them on.
    pub notifications: bool,
    /// Waiting approvals on the app icon. On by default: it changes nothing outside the app.
    pub badge: bool,
    /// The Quick ask shortcut in canonical form (`hotkey::parse_combo`), empty when off (the default).
    pub quick_ask: String,
    /// "Open in Teknik" entries in the file manager. Off until the owner turns them on.
    pub open_with: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { notifications: false, badge: true, quick_ask: String::new(), open_with: false }
    }
}

pub fn parse_settings(text: &str) -> Settings {
    let v: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    let d = Settings::default();
    Settings {
        notifications: v.get("notifications").and_then(Value::as_bool).unwrap_or(d.notifications),
        badge: v.get("badge").and_then(Value::as_bool).unwrap_or(d.badge),
        quick_ask: v
            .get("quickAsk")
            .and_then(Value::as_str)
            .and_then(|s| hotkey::parse_combo(s).ok())
            .unwrap_or_default(),
        open_with: v.get("openWith").and_then(Value::as_bool).unwrap_or(d.open_with),
    }
}

fn settings_file<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("os.json"))
}

pub fn read<R: Runtime>(app: &AppHandle<R>) -> Settings {
    settings_file(app).and_then(|f| std::fs::read_to_string(f).ok()).map(|s| parse_settings(&s)).unwrap_or_default()
}

/// Writes the four keys, keeping any others.
pub fn write(app: &AppHandle, s: &Settings) -> Result<(), String> {
    let f = settings_file(app).ok_or("Teknik has no settings folder.")?;
    let mut v = std::fs::read_to_string(&f)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    v["notifications"] = Value::Bool(s.notifications);
    v["badge"] = Value::Bool(s.badge);
    v["quickAsk"] = Value::String(s.quick_ask.clone());
    v["openWith"] = Value::Bool(s.open_with);
    if let Some(dir) = f.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&f, serde_json::to_string_pretty(&v).unwrap_or_default()).map_err(|e| e.to_string())
}

/// What this platform can do, for the Settings page.
pub fn capabilities() -> Value {
    json!({
        "notifications": true,
        "badge": true,
        "quickAsk": true,
        "openWith": cfg!(any(windows, all(unix, not(target_os = "macos")))),
        "jumpList": cfg!(windows),
    })
}

/// The `os` part of the shim data (native.rs `Init`).
pub fn init_value<R: Runtime>(app: &AppHandle<R>) -> Value {
    let s = read(app);
    let quick_error = match app.try_state::<State>() {
        Some(st) => {
            let e = st.quick_error.lock().map(|g| g.clone()).unwrap_or(None);
            e
        }
        None => None,
    };
    json!({
        "notifications": s.notifications,
        "badge": s.badge,
        "quickAsk": s.quick_ask,
        "quickAskError": quick_error,
        "openWith": s.open_with,
        "can": capabilities(),
    })
}

/* ------------------------------------------------------------------ state and the page queue ------------------- */

/// An item waiting for the main window's page: `kind` is `open`, `attach` or `quick`.
#[derive(Debug, Clone)]
struct Pending {
    seq: u64,
    kind: &'static str,
    payload: Value,
    at: Instant,
}

#[derive(Default)]
pub struct State {
    pending: Mutex<Vec<Pending>>,
    seq: AtomicU64,
    /// Why the Quick ask shortcut could not be registered (another app holds it, Wayland), for the Settings page.
    pub quick_error: Mutex<Option<String>>,
}

/// How long an item may wait for a page that takes it.
fn max_age(kind: &str) -> Duration {
    match kind {
        "quick" => Duration::from_secs(120),
        _ => Duration::from_secs(600),
    }
}

/// Queues an item for the main window's page and tries to deliver it now.
pub fn queue(app: &AppHandle, kind: &'static str, payload: Value) {
    let Some(st) = app.try_state::<State>() else { return };
    let seq = st.seq.fetch_add(1, Ordering::SeqCst) + 1;
    if let Ok(mut p) = st.pending.lock() {
        // One open request at a time: a newer click replaces an older one.
        if kind == "open" {
            p.retain(|x| x.kind != "open");
        }
        p.push(Pending { seq, kind, payload, at: Instant::now() });
        if p.len() > 20 {
            let extra = p.len() - 20;
            p.drain(0..extra);
        }
    }
    if let Some(main) = app.get_webview_window("main") {
        deliver(&main);
    }
}

/// Drops queued items of a kind (a cancelled Quick ask).
pub fn drop_kind(app: &AppHandle, kind: &str) {
    if let Some(st) = app.try_state::<State>() {
        if let Ok(mut p) = st.pending.lock() {
            p.retain(|x| x.kind != kind);
        }
    }
}

/// The JavaScript that hands the queued items to the page (the shim keeps them until the chat page takes them).
pub fn deliver_js(items: &[(u64, &str, &Value)]) -> String {
    let list: Vec<Value> = items.iter().map(|(seq, kind, payload)| json!({"seq": seq, "kind": kind, "payload": payload})).collect();
    format!("window.__teknikNativeDeliver&&window.__teknikNativeDeliver({})", to_js(&Value::Array(list)))
}

/// JSON as safe JavaScript text (same escapes as native.rs).
pub fn to_js(v: &Value) -> String {
    serde_json::to_string(v)
        .unwrap_or_else(|_| "null".into())
        .replace('<', "\\u003c")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn deliver(main: &WebviewWindow) {
    let Some(st) = main.app_handle().try_state::<State>() else { return };
    let items: Vec<Pending> = match st.pending.lock() {
        Ok(mut p) => {
            p.retain(|x| x.at.elapsed() < max_age(x.kind));
            p.clone()
        }
        Err(_) => return,
    };
    // Only a chat page takes them (WP-U1: the main window may show Code or This computer instead).
    if items.is_empty() || !main_on_chat(main) {
        return;
    }
    let refs: Vec<(u64, &str, &Value)> = items.iter().map(|x| (x.seq, x.kind, &x.payload)).collect();
    let _ = main.eval(&deliver_js(&refs));
}

fn ack(app: &AppHandle, seq: u64) {
    if let Some(st) = app.try_state::<State>() {
        if let Ok(mut p) = st.pending.lock() {
            p.retain(|x| x.seq != seq);
        }
    }
}

/* ------------------------------------------------------------------ __native/os/... ------------------------------ */

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SetKey {
    Notifications(bool),
    Badge(bool),
    /// A combo as typed; empty turns the shortcut off.
    QuickAsk(String),
    OpenWith(bool),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OsAction {
    Set(SetKey),
    Notify { kind: notify::Kind, body: String, target: Option<String> },
    Badge(u32),
    Quick { id: String, state: quick::Report, conv: Option<String>, text: String },
    Ack(u64),
    Nothing,
}

fn on_off(v: &str) -> Option<bool> {
    match v {
        "1" | "true" | "on" => Some(true),
        "0" | "false" | "off" => Some(false),
        _ => None,
    }
}

/// Parses `<local>__native/os/<what>?...` (native.rs has already checked the bundled origin and the `__native`
/// prefix). None when the address is not an `os` one.
pub fn parse(url: &tauri::Url) -> Option<OsAction> {
    let what = url.path().strip_prefix("/__native/os/")?;
    let q = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
    Some(match what {
        "set" => {
            let mut action = OsAction::Nothing;
            for (k, v) in url.query_pairs() {
                let key = match (k.as_ref(), v.as_ref()) {
                    ("notifications", v) => on_off(v).map(SetKey::Notifications),
                    ("badge", v) => on_off(v).map(SetKey::Badge),
                    ("openWith", v) => on_off(v).map(SetKey::OpenWith),
                    ("quickAsk", v) if v.chars().count() <= 64 => Some(SetKey::QuickAsk(v.to_string())),
                    _ => None,
                };
                if let Some(key) = key {
                    action = OsAction::Set(key);
                    break;
                }
            }
            action
        }
        "notify" => match q("kind").as_deref().and_then(notify::Kind::parse) {
            Some(kind) => OsAction::Notify {
                kind,
                body: notify::clean(&q("body").unwrap_or_default(), notify::MAX_BODY),
                target: q("target").filter(|t| valid_target(t)),
            },
            None => OsAction::Nothing,
        },
        "badge" => match q("count").filter(|c| !c.is_empty() && c.len() <= 6 && c.bytes().all(|b| b.is_ascii_digit())) {
            Some(c) => OsAction::Badge(c.parse().unwrap_or(0)),
            None => OsAction::Nothing,
        },
        "quick" => {
            let id = q("id").filter(|i| quick::valid_id(i));
            let state = q("state").as_deref().and_then(quick::Report::parse);
            match (id, state) {
                (Some(id), Some(state)) => OsAction::Quick {
                    id,
                    state,
                    conv: q("conv").filter(|c| valid_id_part(c)),
                    text: notify::clean_text(&q("text").unwrap_or_default(), quick::MAX_ANSWER),
                },
                _ => OsAction::Nothing,
            }
        }
        "ack" => match q("seq").filter(|s| !s.is_empty() && s.len() <= 18 && s.bytes().all(|b| b.is_ascii_digit())) {
            Some(s) => OsAction::Ack(s.parse().unwrap_or(0)),
            None => OsAction::Nothing,
        },
        _ => OsAction::Nothing,
    })
}

/// An id inside an app address: letters, digits, `-` and `_`, 1 to 80 characters.
pub fn valid_id_part(s: &str) -> bool {
    !s.is_empty() && s.len() <= 80 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Where a clicked notification takes the page: `new`, `crew`, `c/<id>`, `live/<id>`, or `computer/<section>`
/// (the This computer pages, handled in Rust).
pub fn valid_target(t: &str) -> bool {
    match t.split_once('/') {
        None => matches!(t, "new" | "crew"),
        Some(("c" | "live", id)) => valid_id_part(id),
        Some(("computer", s)) => crate::core_here::SECTIONS.contains(&s),
        _ => false,
    }
}

/// Runs an `os` action from the main window's page.
pub fn on_native(app: &AppHandle, url: &tauri::Url) {
    let Some(action) = parse(url) else { return };
    match action {
        OsAction::Set(key) => set(app, key),
        OsAction::Notify { kind, body, target } => notify::show(app, kind, &body, target),
        OsAction::Badge(n) => badge::set(app, n),
        OsAction::Quick { id, state, conv, text } => quick::on_report(app, &id, state, conv, &text),
        OsAction::Ack(seq) => ack(app, seq),
        OsAction::Nothing => {}
    }
}

/// Pushes the new settings to the page (Settings > Desktop shows them).
pub fn sync(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        crate::native::sync(&main);
    }
}

fn set(app: &AppHandle, key: SetKey) {
    let mut s = read(app);
    match key {
        SetKey::Notifications(on) => {
            s.notifications = on;
            let _ = write(app, &s);
            if on {
                notify::turned_on(app);
            }
        }
        SetKey::Badge(on) => {
            s.badge = on;
            let _ = write(app, &s);
            if !on {
                badge::clear(app);
            }
        }
        SetKey::QuickAsk(combo) => {
            if combo.trim().is_empty() {
                s.quick_ask.clear();
                let _ = write(app, &s);
                hotkey::apply(app);
            } else {
                match hotkey::parse_combo(&combo) {
                    Ok(c) if c == s.quick_ask => {}
                    Ok(c) => {
                        // A page cannot capture keys everywhere on the owner's behalf: ask natively first.
                        let label = hotkey::label(&c);
                        let handle = app.clone();
                        confirm(
                            app,
                            "Quick ask shortcut",
                            &format!("Use {label} anywhere on this computer to open Quick ask? Other apps will not get this key combination while it is on."),
                            "Use it",
                            move |ok| {
                                if ok {
                                    let mut s = read(&handle);
                                    s.quick_ask = c;
                                    let _ = write(&handle, &s);
                                    hotkey::apply(&handle);
                                }
                                sync(&handle);
                            },
                        );
                        return;
                    }
                    Err(e) => {
                        if let Some(st) = app.try_state::<State>() {
                            *st.quick_error.lock().unwrap() = Some(e);
                        }
                    }
                }
            }
        }
        SetKey::OpenWith(on) => {
            if !on {
                s.open_with = false;
                let _ = write(app, &s);
                shell::remove(app);
            } else if !s.open_with {
                let handle = app.clone();
                confirm(
                    app,
                    "Open in Teknik",
                    shell::CONFIRM_TEXT,
                    "Add",
                    move |ok| {
                        if ok {
                            let mut s = read(&handle);
                            match shell::install(&handle) {
                                Ok(()) => s.open_with = true,
                                Err(e) => eprintln!("Teknik: could not add Open in Teknik: {e}"),
                            }
                            let _ = write(&handle, &s);
                        }
                        sync(&handle);
                    },
                );
                return;
            }
        }
    }
    sync(app);
}

/// A native yes/no question (the page that asked cannot answer it).
fn confirm<F: FnOnce(bool) + Send + 'static>(app: &AppHandle, title: &str, text: &str, yes: &str, then: F) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    app.dialog()
        .message(text)
        .title(title)
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(yes.to_string(), "Cancel".to_string()))
        .show(then);
}

/* ------------------------------------------------------------------ hooks for lib.rs and native.rs ------------- */

/// Plugins and state (lib.rs, desktop builds).
pub fn register(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(hotkey::plugin())
        .manage(State::default())
        .manage(quick::QuickState::default())
}

/// End of the app's setup: the shortcut, the jump list, the file manager entries kept in step with the setting,
/// and this launch's own arguments (`--attach` and friends; `--code` is handled by lib.rs).
pub fn setup(app: &AppHandle) {
    notify::setup(app);
    hotkey::apply(app);
    shell::setup(app);
    if let Ok(cwd) = std::env::current_dir() {
        let args: Vec<String> = std::env::args().collect();
        on_args(app, &args, &cwd);
    }
}

/// A second launch's arguments (single instance) or this launch's. True when they asked for something here.
pub fn on_args(app: &AppHandle, args: &[String], cwd: &std::path::Path) -> bool {
    match shell::parse_args(args, cwd) {
        Some(a) => {
            shell::run_arg(app, a);
            true
        }
        None => false,
    }
}

/// The main window's page finished loading: hand it whatever is waiting (native.rs on_page_load).
pub fn on_page_load<R: Runtime>(w: &WebviewWindow<R>) {
    if let Some(w) = (w as &dyn std::any::Any).downcast_ref::<WebviewWindow>() {
        if w.label() == "main" {
            deliver(w);
        }
    }
}

/// Shows and focuses the main window.
pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Is the main window showing a chat page (a Teknik Core or the bundled own-AI app), not Code or This computer?
pub fn main_on_chat(main: &WebviewWindow) -> bool {
    main.url().map_or(false, |u| crate::native::is_chat_page(&u))
}

/// Shows the main window, back on the chat when it shows Code or This computer, so a queued item reaches the chat.
pub fn to_chat(app: &AppHandle) {
    match app.get_webview_window("main") {
        Some(m) if !main_on_chat(&m) => crate::native::back_to_chat(app, None, false),
        _ => show_main(app),
    }
}

/// Opens a notification's target: the This computer pages in Rust, anything else in the chat page.
pub fn open_target(app: &AppHandle, target: &str) {
    if let Some(section) = target.strip_prefix("computer/") {
        crate::core_here::open_computer_or_offer(app, Some(section));
        return;
    }
    to_chat(app);
    queue(app, "open", json!({ "target": target }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> Option<OsAction> {
        parse(&tauri::Url::parse(s).unwrap())
    }

    #[test]
    fn settings_default_off_except_badge() {
        assert_eq!(parse_settings(""), Settings::default());
        assert!(!Settings::default().notifications && !Settings::default().open_with && Settings::default().quick_ask.is_empty());
        assert!(Settings::default().badge);
        let s = parse_settings(r#"{"notifications":true,"badge":false,"quickAsk":"ctrl+shift+space","openWith":true,"other":1}"#);
        assert_eq!(s, Settings { notifications: true, badge: false, quick_ask: "Ctrl+Shift+Space".into(), open_with: true });
        assert_eq!(parse_settings(r#"{"quickAsk":"Space"}"#).quick_ask, "", "an invalid stored combo reads as off");
    }

    #[test]
    fn os_addresses() {
        let b = "tauri://localhost/__native/os/";
        assert_eq!(p(&format!("{b}set?notifications=1")), Some(OsAction::Set(SetKey::Notifications(true))));
        assert_eq!(p(&format!("{b}set?badge=0")), Some(OsAction::Set(SetKey::Badge(false))));
        assert_eq!(p(&format!("{b}set?openWith=1")), Some(OsAction::Set(SetKey::OpenWith(true))));
        assert_eq!(p(&format!("{b}set?quickAsk=Ctrl%2BShift%2BSpace")), Some(OsAction::Set(SetKey::QuickAsk("Ctrl+Shift+Space".into()))));
        assert_eq!(p(&format!("{b}set?quickAsk=")), Some(OsAction::Set(SetKey::QuickAsk(String::new()))));
        assert_eq!(p(&format!("{b}set?notifications=maybe")), Some(OsAction::Nothing));
        assert_eq!(p(&format!("{b}set?shell=1")), Some(OsAction::Nothing));
        assert_eq!(p(&format!("{b}badge?count=3")), Some(OsAction::Badge(3)));
        assert_eq!(p(&format!("{b}badge?count=-1")), Some(OsAction::Nothing));
        assert_eq!(p(&format!("{b}badge?count=9999999")), Some(OsAction::Nothing));
        assert_eq!(p(&format!("{b}ack?seq=12")), Some(OsAction::Ack(12)));
        assert_eq!(p(&format!("{b}ack?seq=x")), Some(OsAction::Nothing));
        assert_eq!(p(&format!("{b}rm?rf=1")), Some(OsAction::Nothing));
        assert_eq!(p("tauri://localhost/__native/code"), None);
    }

    #[test]
    fn notify_addresses_are_cleaned() {
        let b = "tauri://localhost/__native/os/notify";
        match p(&format!("{b}?kind=approval&body=Allow%20pc_shell%3F%0A%1B&target=c%2Fabc-123")) {
            Some(OsAction::Notify { kind, body, target }) => {
                assert_eq!(kind, notify::Kind::Approval);
                assert_eq!(body, "Allow pc_shell?");
                assert_eq!(target.as_deref(), Some("c/abc-123"));
            }
            other => panic!("{other:?}"),
        }
        match p(&format!("{b}?kind=reply&target=https%3A%2F%2Fevil.example")) {
            Some(OsAction::Notify { target, .. }) => assert_eq!(target, None, "only app addresses"),
            other => panic!("{other:?}"),
        }
        assert_eq!(p(&format!("{b}?kind=phish&body=x")), Some(OsAction::Nothing));
    }

    #[test]
    fn targets() {
        for ok in ["new", "crew", "c/0f1e2d3c-aaaa-bbbb-cccc-000000000000", "live/AbC_12-x", "computer/models"] {
            assert!(valid_target(ok), "{ok}");
        }
        for bad in ["", "c/", "c/a/b", "c/../x", "live/a b", "computer/nope", "x/1", "https://x", "/c/1", "c/<b>"] {
            assert!(!valid_target(bad), "{bad}");
        }
    }

    #[test]
    fn quick_reports() {
        let b = "tauri://localhost/__native/os/quick";
        match p(&format!("{b}?id=q7&state=done&conv=abc&text=Hello")) {
            Some(OsAction::Quick { id, state, conv, text }) => {
                assert_eq!((id.as_str(), state, conv.as_deref(), text.as_str()), ("q7", quick::Report::Done, Some("abc"), "Hello"));
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(p(&format!("{b}?id=bad%20id&state=done")), Some(OsAction::Nothing));
        assert_eq!(p(&format!("{b}?id=q1&state=exploded")), Some(OsAction::Nothing));
    }

    #[test]
    fn delivery_script_is_escaped() {
        let v = json!({"target": "</script>"});
        let js = deliver_js(&[(3, "open", &v)]);
        assert!(js.starts_with("window.__teknikNativeDeliver&&window.__teknikNativeDeliver(["));
        assert!(js.contains(r#""seq":3"#) && js.contains(r#""kind":"open""#));
        assert!(!js.contains("</script>"));
    }
}
