//! `window.teknikNative` v2 for the main window (docs/contracts.md section 28).
//!
//! The main window may show a remote Teknik Core page, so it gets no IPC capability at all. Pages ask for native
//! actions by navigating to fixed internal addresses on the bundled origin (`<local>__native/...`). This module
//! catches those in the main window's `on_navigation`, cancels them and does the action itself. The page gets
//! nothing back, and it only ever sees folder names: full paths stay in Rust (`code-recent.json`).
//!
//! The shim (desktop/shim/teknik-native.js) carries a placeholder that is replaced with the real app version, the
//! feature flags and the recent folder names. The same data is pushed again when a page finishes loading and when
//! the main window gets focus, so the list stays current after a Code window opens.
//!
//! One window (WP-U1): the Code view (`code/index.html`) opens in the main window, in place of the chat. RD2: "This
//! computer" is no longer a page of its own: it is a row of Computers and models inside the bundled app
//! (`index.html#/models/this`), and the first run is a sheet in that same app. Bundled pages may call app commands;
//! nothing else may:
//! - `command_allowed` is checked for every app command (the invoke gate in lib.rs): the calling page must be on the
//!   bundled origin, and the command must belong to that page (`core_here_*` and the download notice: the bundled app
//!   in the main window, which hosts Computers and models and the first-run sheet; Code commands: a Code page). A
//!   remote Teknik Core page gets nothing.
//! - The main window opens a bundled Code page only when Rust put it there (`show_bundled` sets a one-time pass) or
//!   as a reload of the page it already shows. A remote page cannot send the window to
//!   `code/index.html?folder=<anything>`, so it cannot pick a folder for the person.
//! - Leaving a page ends the terminals, language servers and ssh connections it started.
//! - `__native/chat` goes back to the last chat page the window showed (a Teknik Core or the bundled own-AI app).
//! - The Code view uses the same AI as the chat: Rust adds `ai=own` or `ai=core&core=<origin of that chat page>` to
//!   its address, and `link=<device code>` when the chat page has just approved a Code sign-in for it.
//!
//! RD1 (contracts section 39): the page draws its own title bar. `__native/window?do=...` minimizes, maximizes,
//! closes, moves the window (`drag`, done at once while the button is still down), opens the app menu at a point
//! (`menu`, Windows and Linux), zooms, and gives a page without its own title bar the system one back (`frame`).
//! These are harmless window actions, so any page in the main window may ask, a remote Teknik Core page included:
//! it is the same window and the same person. The OS look (os_theme.rs) goes to bundled pages only.
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

/// Replaced in the shim by the JSON from `init_json`.
pub const PLACEHOLDER: &str = "/*TEKNIK_NATIVE_INIT*/null";
const SHIM: &str = include_str!("../../shim/teknik-native.js");
/// Sections of This computer (`openComputer(section)`, contract section 28); anything else becomes `home`.
const SECTIONS: &[&str] = &["home", "models", "context", "extras", "folders", "connections", "memory", "health", "logs", "settings"];

/// Set to true by the Core-here runtime (WP-D6b) while Teknik Core runs on this computer.
#[derive(Default)]
pub struct CoreHereOn(pub std::sync::atomic::AtomicBool);

#[derive(Serialize, Debug, PartialEq)]
pub struct Features {
    pub code: bool,
    #[serde(rename = "coreHere")]
    pub core_here: bool,
    #[serde(rename = "coreHereOn")]
    pub core_here_on: bool,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct RecentName {
    pub name: String,
    pub opened_at: String,
    /// RD3: `ssh` for a folder over SSH; left out for a folder on this computer.
    #[serde(rename = "where", skip_serializing_if = "Option::is_none")]
    pub place: Option<&'static str>,
    /// RD3: the server's host name (no user, no port, no path) for a folder over SSH.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Init {
    pub version: String,
    pub features: Features,
    #[serde(rename = "recentFolders")]
    pub recent_folders: Vec<RecentName>,
    /// Desktop settings for Settings > Desktop (src/os, contract section 37). Absent on Android.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os: Option<serde_json::Value>,
    /// The Teknik Core (origin only) the Code view is signed in to, if any. The chat page signs the Code view in to
    /// its own Core when this is another one.
    #[serde(rename = "codeCore")]
    pub code_core: Option<String>,
    /// RD1: `custom` (the page draws the title bar), `overlay` (macOS traffic lights over the page) or `native`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame: Option<&'static str>,
    /// RD2: "Check for updates automatically" (Settings > General). Absent on Android.
    #[serde(rename = "autoUpdates", skip_serializing_if = "Option::is_none")]
    pub auto_updates: Option<bool>,
}

/// A window action from the page's own title bar (`__native/window?do=...`).
#[derive(Debug, PartialEq, Clone, Copy)]
pub enum WindowAction {
    Minimize,
    /// Maximize, or restore when maximized.
    Maximize,
    Close,
    /// Move the window with the pointer (the button is down).
    Drag,
    /// The app menu at this point in the page (Windows and Linux; macOS has the menu bar).
    Menu(f64, f64),
    Fullscreen,
    ZoomIn,
    ZoomOut,
    ZoomReset,
    /// `true`: give the window the system title bar (the page has none of its own); `false`: the app's frame.
    Frame(bool),
}

/// What a `__native/*` address asks for. Anything else is `None` (and is still cancelled when it is `__native`).
#[derive(Debug, PartialEq)]
pub enum Action {
    /// Folder picker, starting in this folder when given.
    Pick(Option<String>),
    /// Open the recent folder at this index (Rust's own list); `true`: in a window of its own (the person chose
    /// "Open in new window"), else in the main window.
    Recent(usize, bool),
    /// RD3: a project (Rust's own list, by index or by its folder) at a file in it.
    OpenProject { at: ProjectRef, file: Option<String>, line: Option<u32> },
    /// RD3: the Code view's Open a project sheet on its SSH tab, filled in (nothing connects without a click there).
    SshSheet { target: Option<String>, folder: Option<String> },
    /// "This computer" page at a section (in the main window).
    Computer(&'static str),
    /// Back to the chat the main window showed last: `Some(id)` that conversation, `new`: a new chat.
    Chat { conversation: Option<String>, new: bool },
    /// `core-here?...`: Teknik Core on this computer (core_here::parse_native reads it, WP-D6b).
    CoreHere(tauri::Url),
    /// `os/...`: notifications, badge, Quick ask, desktop settings (os::parse reads it, WP-U2b).
    Os(tauri::Url),
    /// `window?do=...`: the page's own title bar (RD1).
    Window(WindowAction),
    /// RD2 `updates?check=1`: check for an update now (it always asks before installing); `updates?auto=1|0`: the
    /// "Check for updates automatically" setting. Settings > General, the only place for updates.
    Updates { check: bool, auto: Option<bool> },
    /// A `__native` address that means nothing: cancel and do nothing.
    Nothing,
}

/// Which project an `OpenProject` means.
#[derive(Debug, PartialEq)]
pub enum ProjectRef {
    /// Index into the Projects list (`recentFolders`).
    Recent(usize),
    /// A folder the page knows (a conversation's `meta.folder`, and `meta.remote` for SSH). Opened at once only when
    /// it is in the person's own list; otherwise the picker (or the SSH sheet) asks.
    Folder { path: String, remote: Option<String> },
}

/// The bundled origin: `tauri://localhost` (Linux, macOS) or `http(s)://tauri.localhost` (Windows, Android).
pub fn is_local(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// `Some(action)` for an internal address (the navigation must be cancelled), `None` for a normal navigation.
pub fn parse(url: &tauri::Url) -> Option<Action> {
    if !is_local(url) {
        return None;
    }
    let path = url.path();
    let rest = path.strip_prefix("/__native/").or_else(|| (path == "/__native").then_some(""))?;
    let query = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
    Some(match rest {
        "code" => {
            let file = query("file").filter(|f| valid_file(f));
            let line = query("line").filter(|l| !l.is_empty() && l.len() <= 7 && l.bytes().all(|b| b.is_ascii_digit())).and_then(|l| l.parse::<u32>().ok()).filter(|n| *n > 0);
            if query("sheet").as_deref() == Some("ssh") {
                Action::SshSheet { target: query("target").filter(|t| valid_hint(t, 255)), folder: query("folder").filter(|f| valid_hint(f, 1024)) }
            } else if let Some(open) = query("open") {
                if valid_folder(&open) {
                    Action::OpenProject { at: ProjectRef::Folder { path: open, remote: query("remote").filter(|t| valid_hint(t, 255)) }, file, line }
                } else {
                    Action::Nothing
                }
            } else if let Some(i) = query("recent") {
                match i.parse::<usize>() {
                    Ok(n) if i.bytes().all(|b| b.is_ascii_digit()) => {
                        if file.is_some() {
                            Action::OpenProject { at: ProjectRef::Recent(n), file, line }
                        } else {
                            Action::Recent(n, query("window").as_deref() == Some("new"))
                        }
                    }
                    _ => Action::Nothing,
                }
            } else {
                Action::Pick(query("folder").filter(|f| valid_folder(f)))
            }
        }
        "computer" => {
            let s = url.fragment().unwrap_or("");
            Action::Computer(SECTIONS.iter().copied().find(|x| *x == s).unwrap_or("home"))
        }
        "core-here" => Action::CoreHere(url.clone()),
        "chat" => Action::Chat {
            conversation: query("c").filter(|c| valid_conversation(c)),
            new: query("new").as_deref() == Some("1"),
        },
        r if r.starts_with("os/") => Action::Os(url.clone()),
        "window" => window_action(query("do").as_deref(), query("x"), query("y"), query("native")).map_or(Action::Nothing, Action::Window),
        "updates" => {
            let check = query("check").as_deref() == Some("1");
            let auto = match query("auto").as_deref() {
                Some("1") => Some(true),
                Some("0") => Some(false),
                _ => None,
            };
            if check || auto.is_some() { Action::Updates { check, auto } } else { Action::Nothing }
        }
        _ => Action::Nothing,
    })
}

/// `window?do=<action>[&x=&y=][&native=0|1]`; anything else is nothing.
fn window_action(what: Option<&str>, x: Option<String>, y: Option<String>, native: Option<String>) -> Option<WindowAction> {
    let coord = |v: Option<String>| v.and_then(|s| s.parse::<f64>().ok()).filter(|n| n.is_finite()).map_or(0.0, |n| n.clamp(0.0, 100_000.0));
    Some(match what? {
        "minimize" => WindowAction::Minimize,
        "maximize" => WindowAction::Maximize,
        "close" => WindowAction::Close,
        "drag" => WindowAction::Drag,
        "menu" => WindowAction::Menu(coord(x), coord(y)),
        "fullscreen" => WindowAction::Fullscreen,
        "zoomIn" => WindowAction::ZoomIn,
        "zoomOut" => WindowAction::ZoomOut,
        "zoomReset" => WindowAction::ZoomReset,
        "frame" => match native.as_deref() {
            Some("1") => WindowAction::Frame(true),
            Some("0") => WindowAction::Frame(false),
            _ => return None,
        },
        _ => return None,
    })
}

/// A conversation id from a page: letters, digits, `-` and `_`, at most 80.
fn valid_conversation(c: &str) -> bool {
    !c.is_empty() && c.len() <= 80 && c.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `link=<device code>` on a `__native/code` address: the chat page approved a Code sign-in for its Core.
pub fn code_link(url: &tauri::Url) -> Option<String> {
    if !is_local(url) || url.path() != "/__native/code" {
        return None;
    }
    let l = url.query_pairs().find(|(k, _)| k == "link").map(|(_, v)| v.into_owned())?;
    (l.starts_with("tkd_") && l.len() <= 120 && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')).then_some(l)
}

/* ------------------------------------------------------------------ one window: pages and gates ---------------- */

/// What a main-window address is, for the gates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Page {
    /// Bundled `code/...`: the Code view.
    Code,
    /// The bundled app (`index.html` and the paths it moves to with history.pushState: `/c/<id>`, `/settings/...`,
    /// `/models/...`): own-AI chat, Settings, Computers and models with This computer, and the first-run sheet (RD2).
    App,
    /// Anything else: a Teknik Core page, the Quick ask page, the redirect pages (`connect.html`, `computer/`).
    Other,
}

pub fn page_kind(url: &tauri::Url) -> Page {
    if !is_local(url) {
        return Page::Other;
    }
    let path = url.path();
    if path.starts_with("/code/") {
        Page::Code
    } else if ["/quick/", "/computer/", "/shell/", "/__native"].iter().any(|p| path.starts_with(p)) || path == "/connect.html" {
        Page::Other
    } else {
        Page::App
    }
}

/// The invoke gate: may the page at `url` in the webview `label` call the app command `cmd`?
/// Plugin commands (the folder picker) are not app commands; the capabilities alone cover them.
pub fn command_allowed(cmd: &str, label: &str, url: &tauri::Url) -> bool {
    let page = page_kind(url);
    let ours = label == "main" || label.starts_with("code-");
    // RD2: This computer lives in the bundled app (Computers and models, the first-run sheet), main window only.
    if cmd.starts_with("core_here_") {
        return label == "main" && page == Page::App;
    }
    // WP-U2b: the Quick ask window's own page, and the download notice from This computer.
    if cmd.starts_with("os_quick_") {
        return label == "quick" && is_local(url) && url.path().starts_with("/quick/");
    }
    if cmd == "os_notify" {
        return label == "main" && page == Page::App;
    }
    match cmd {
        "check_updates" | "get_auto_updates" | "set_auto_updates" => ours && page != Page::Other,
        _ => ours && page == Page::Code,
    }
}

fn without_fragment(url: &tauri::Url) -> String {
    let mut u = url.clone();
    u.set_fragment(None);
    u.to_string()
}

/// May the main window go to `url`? A bundled Code page only with the one-time pass Rust set (`pending`) or as a
/// reload of the page it already shows (`current`). Anything else as before.
pub fn main_may_navigate(url: &tauri::Url, current: Option<&tauri::Url>, pending: Option<&str>) -> bool {
    if page_kind(url) != Page::Code {
        return true;
    }
    let want = without_fragment(url);
    pending == Some(want.as_str()) || current.map_or(false, |c| without_fragment(c) == want)
}

/// A page the chat can come back to: the bundled own-AI app or a Teknik Core page (any http or https address).
/// The bundled app showing This computer or the first-run sheet (`#/models...`, `#/setup...`) is not: from there,
/// back goes to the chat shown before it.
pub fn is_chat_page(url: &tauri::Url) -> bool {
    if is_local(url) {
        let tool = url.fragment().map_or(false, |f| f.starts_with("/models") || f.starts_with("/setup"));
        return matches!(url.path(), "/" | "/index.html") && !tool;
    }
    matches!(url.scheme(), "http" | "https")
}

/// The main window's navigation state: the one-time pass for a bundled page, the last chat page and a Code sign-in
/// the chat page just approved.
#[derive(Default)]
pub struct MainNav {
    pending: Mutex<Option<String>>,
    chat: Mutex<Option<tauri::Url>>,
    link: Mutex<Option<String>>,
}

/// Shows a bundled page (`code/index.html?...` or `index.html#/models/this`) in the main window, in place of the
/// chat. The chat page is remembered, so `__native/chat` goes back to it.
pub fn show_bundled<R: Runtime>(app: &AppHandle<R>, path: &str) {
    let Ok(url) = format!("{}{}", local_base(), path).parse::<tauri::Url>() else { return };
    let Some(main) = app.get_webview_window("main") else { return };
    if page_kind(&url) == Page::Code {
        if let Some(nav) = app.try_state::<MainNav>() {
            *nav.pending.lock().unwrap() = Some(without_fragment(&url));
        }
    }
    let _ = main.navigate(url);
    #[cfg(desktop)]
    {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// The AI the chat uses, for the Code view's address: `&ai=own`, `&ai=core&core=<origin>` or nothing (no chat
/// page yet), plus `&link=<device code>` once.
pub fn code_ai_query(last_chat: Option<&tauri::Url>, link: Option<&str>) -> String {
    let mut q = tauri::Url::parse("http://x/").expect("static url");
    {
        let mut p = q.query_pairs_mut();
        match last_chat {
            Some(u) if is_local(u) => {
                p.append_pair("ai", "own");
            }
            Some(u) => {
                p.append_pair("ai", "core").append_pair("core", &u.origin().ascii_serialization());
                if let Some(l) = link {
                    p.append_pair("link", l);
                }
            }
            None => {}
        }
    }
    q.query().filter(|s| !s.is_empty()).map(|s| format!("&{s}")).unwrap_or_default()
}

/// The `code_ai_query` for the main window right now (the link is used once).
pub fn code_ai_now<R: Runtime>(app: &AppHandle<R>) -> String {
    let Some(nav) = app.try_state::<MainNav>() else { return String::new() };
    let chat = nav.chat.lock().unwrap().clone();
    let link = nav.link.lock().unwrap().take();
    code_ai_query(chat.as_ref(), link.as_deref())
}

/// Where `__native/chat` goes: the conversation on the chat page shown last, that page, or the app's start (which
/// opens the Teknik Core or own AI chosen last, else the first-run sheet).
pub fn chat_target(last: Option<&tauri::Url>, conversation: Option<&str>, new: bool) -> String {
    let Some(last) = last else { return format!("{}{}", local_base(), START) };
    let local = is_local(last);
    let base = if local { format!("{}index.html", local_base()) } else { format!("{}/", last.origin().ascii_serialization()) };
    match conversation {
        Some(id) if local => format!("{base}#/c/{id}"),
        Some(id) => format!("{base}c/{id}"),
        None if new => base,
        None => last.to_string(),
    }
}

pub fn back_to_chat<R: Runtime>(app: &AppHandle<R>, conversation: Option<String>, new: bool) {
    let Some(main) = app.get_webview_window("main") else { return };
    let last = app.try_state::<MainNav>().and_then(|n| n.chat.lock().unwrap().clone());
    if let Ok(url) = chat_target(last.as_ref(), conversation.as_deref(), new).parse::<tauri::Url>() {
        let _ = main.navigate(url);
    }
    #[cfg(desktop)]
    {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// A folder suggestion from a page: absolute-looking, not too long, no control characters. It is only ever the
/// picker's starting folder.
fn valid_folder(f: &str) -> bool {
    !f.is_empty() && f.len() <= 1024 && !f.chars().any(|c| c.is_control())
}

/// RD3: a file inside a project, from a page: relative, no `..` part, no drive or `:`, no control characters.
pub fn valid_file(f: &str) -> bool {
    !f.is_empty()
        && f.len() <= 1024
        && !f.starts_with(['/', '\\'])
        && !f.contains(':')
        && !f.chars().any(|c| c.is_control())
        && !f.split(['/', '\\']).any(|p| p == "..")
}

/// RD3: a text the Code view only shows in a field (an ssh target or a remote folder): never used before a click.
fn valid_hint(t: &str, max: usize) -> bool {
    !t.is_empty() && t.len() <= max && !t.chars().any(|c| c.is_control())
}

/// `&file=<f>&line=<n>` for the Code view's address (form-encoded), or nothing.
#[cfg_attr(not(desktop), allow(dead_code))]
pub fn file_query(file: Option<&str>, line: Option<u32>) -> String {
    let Some(f) = file else { return String::new() };
    let mut u = tauri::Url::parse("http://x/").expect("static url");
    {
        let mut q = u.query_pairs_mut();
        q.append_pair("file", f);
        if let Some(l) = line {
            q.append_pair("line", &l.to_string());
        }
    }
    format!("&{}", u.query().unwrap_or_default())
}

/// `code/index.html?sheet=ssh&target=..&folder=..`: the Open a project sheet on its SSH tab.
#[cfg_attr(not(desktop), allow(dead_code))]
pub fn ssh_sheet_url(target: Option<&str>, folder: Option<&str>) -> String {
    let mut u = tauri::Url::parse("http://x/code/index.html").expect("static url");
    {
        let mut q = u.query_pairs_mut();
        q.append_pair("sheet", "ssh");
        if let Some(t) = target {
            q.append_pair("target", t);
        }
        if let Some(f) = folder {
            q.append_pair("folder", f);
        }
    }
    format!("code/index.html?{}", u.query().unwrap_or_default())
}

/// Last path part (folder names only ever leave Rust).
fn folder_name(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    let name = trimmed.rsplit(['/', '\\']).next().unwrap_or("");
    if name.is_empty() { path.to_string() } else { name.to_string() }
}

/// Folder names from `(path, opened_at)` pairs, newest first, at most 10 (RD3: the app uses `project_names`).
#[cfg_attr(not(test), allow(dead_code))]
pub fn names(recent: impl IntoIterator<Item = (String, String)>) -> Vec<RecentName> {
    recent.into_iter().take(10).map(|(p, t)| RecentName { name: folder_name(&p), opened_at: t, place: None, host: None }).collect()
}

/// RD3: the Projects list for the page: names, and the host for a folder over SSH (never a path or a user).
#[cfg(desktop)]
pub fn project_names(list: &[crate::code::Project]) -> Vec<RecentName> {
    list.iter()
        .take(10)
        .map(|p| match &p.place {
            crate::code::Place::Local { path } => RecentName { name: folder_name(path), opened_at: p.opened_at.clone(), place: None, host: None },
            crate::code::Place::Ssh { host, path, .. } => {
                RecentName { name: folder_name(path), opened_at: p.opened_at.clone(), place: Some("ssh"), host: Some(host.clone()) }
            }
        })
        .collect()
}

/// The shim with the data put in. `serde_json` output is valid JavaScript; `<` is escaped so the text is safe in
/// any context.
pub fn shim_with(init: &Init) -> String {
    SHIM.replacen(PLACEHOLDER, &to_js(init), 1)
}

fn to_js(init: &Init) -> String {
    serde_json::to_string(init)
        .unwrap_or_else(|_| "null".into())
        .replace('<', "\\u003c")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn core_here_on<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<CoreHereOn>().map(|s| s.0.load(std::sync::atomic::Ordering::SeqCst)).unwrap_or(false)
}

/// The Core origin in the Code view's credentials (never the key).
#[allow(unused_variables)]
fn code_core<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    #[cfg(desktop)]
    let core = crate::code::credentials::signed_in_core(app);
    #[cfg(not(desktop))]
    let core = None;
    core
}

/// The data for the shim right now.
pub fn init<R: Runtime>(app: &AppHandle<R>) -> Init {
    #[cfg(desktop)]
    let recent = project_names(&crate::code::projects(app));
    #[cfg(not(desktop))]
    let recent = Vec::new();
    Init {
        version: app.package_info().version.to_string(),
        features: Features { code: cfg!(desktop), core_here: cfg!(desktop), core_here_on: core_here_on(app) },
        recent_folders: recent,
        #[cfg(desktop)]
        os: Some(crate::os::init_value(app)),
        #[cfg(not(desktop))]
        os: None,
        code_core: code_core(app),
        #[cfg(desktop)]
        frame: crate::frame::current(app),
        #[cfg(not(desktop))]
        frame: None,
        #[cfg(desktop)]
        auto_updates: Some(crate::prefs::auto_check(app)),
        #[cfg(not(desktop))]
        auto_updates: None,
    }
}

/// Push the current data to the page in the main window (the shim updates itself and fires `teknik-native-change`).
pub fn sync<R: Runtime>(w: &WebviewWindow<R>) {
    let js = format!(
        "window.__teknikNativeSync&&window.__teknikNativeSync({})",
        to_js(&init(w.app_handle()))
    );
    let _ = w.eval(&js);
}

/// Give the main window builder the v2 shim and the `__native/*` navigation handler.
pub fn main_window<'a, R: Runtime, M: Manager<R>>(
    app: &AppHandle<R>,
    builder: tauri::WebviewWindowBuilder<'a, R, M>,
) -> tauri::WebviewWindowBuilder<'a, R, M> {
    let script = shim_with(&init(app));
    app.manage(MainNav::default());
    let handle = app.clone();
    builder
        .initialization_script(&script)
        .on_navigation(move |url| match parse(url) {
            None => {
                // Only a bundled Code page is gated (main_may_navigate lets every other address through).
                if page_kind(url) != Page::Code {
                    return true;
                }
                // Never ask the webview for its address here on a phone: on Android this callback runs on the UI
                // thread, and wry answers url() from that same thread, so the call waits its 10 s timeout (a black
                // screen) and the late answer then panics (wry main_pipe.rs `SendError`) and the app dies. The
                // first load (loadUrl) comes through here too. Phones have no Code view, so only the pass counts.
                #[cfg(desktop)]
                let current = handle.get_webview_window("main").and_then(|w| w.url().ok());
                #[cfg(mobile)]
                let current: Option<tauri::Url> = None;
                let Some(nav) = handle.try_state::<MainNav>() else { return false };
                let mut pending = nav.pending.lock().unwrap();
                let ok = main_may_navigate(url, current.as_ref(), pending.as_deref());
                if ok && pending.as_deref() == Some(without_fragment(url).as_str()) {
                    *pending = None; // one use
                }
                ok
            }
            // Moving the window must start now, while the mouse button is still down.
            #[cfg(desktop)]
            Some(Action::Window(WindowAction::Drag)) => {
                if let Some(w) = handle.get_webview_window("main") {
                    let _ = w.start_dragging();
                }
                false
            }
            Some(action) => {
                if let (Some(l), Some(nav)) = (code_link(url), handle.try_state::<MainNav>()) {
                    *nav.link.lock().unwrap() = Some(l);
                }
                let h = handle.clone();
                // Run after this callback returns (a dialog or a new window from inside it can deadlock).
                let _ = handle.run_on_main_thread(move || run(&h, action));
                false
            }
        })
        .on_page_load(|w, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                // The page that started terminals, language servers or ssh connections is gone.
                #[cfg(desktop)]
                crate::code::release_owned_by(w.app_handle(), "main");
            }
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                if is_chat_page(payload.url()) {
                    if let Some(nav) = w.app_handle().try_state::<MainNav>() {
                        *nav.chat.lock().unwrap() = Some(payload.url().clone());
                    }
                }
                sync(&w);
                #[cfg(desktop)]
                crate::os_theme::push(w.app_handle(), false); // the OS look, bundled pages only (RD1)
                #[cfg(desktop)]
                crate::migrate::on_page_load(&w); // old Teknik Code settings, once (WP-D7)
                #[cfg(desktop)]
                crate::os::on_page_load(&w); // a clicked notification, a file to attach, a Quick ask (WP-U2b)
            }
        })
}

/// After the main window is built: refresh the data whenever it gets focus (a Code window may have opened).
pub fn attach<R: Runtime>(w: &WebviewWindow<R>) {
    let win = w.clone();
    w.on_window_event(move |e| match e {
        tauri::WindowEvent::Focused(true) => {
            sync(&win);
            #[cfg(desktop)]
            crate::os_theme::push(win.app_handle(), false);
        }
        #[cfg(desktop)]
        tauri::WindowEvent::ThemeChanged(_) => crate::os_theme::push(win.app_handle(), true),
        _ => {}
    });
}

#[allow(unused_variables)]
fn run<R: Runtime>(app: &AppHandle<R>, action: Action) {
    match action {
        #[cfg(desktop)]
        Action::Pick(folder) => crate::code::pick_and_open(app, folder.map(std::path::PathBuf::from)),
        // RD3: one Projects list, folders here and over SSH.
        #[cfg(desktop)]
        Action::Recent(i, new_window) => {
            if let Some(p) = crate::code::projects(app).get(i) {
                crate::code::open_project(app, p, new_window, "");
            }
        }
        #[cfg(desktop)]
        Action::OpenProject { at, file, line } => {
            let extra = file_query(file.as_deref(), line);
            let list = crate::code::projects(app);
            match at {
                ProjectRef::Recent(i) => {
                    if let Some(p) = list.get(i) {
                        crate::code::open_project(app, p, false, &extra);
                    }
                }
                ProjectRef::Folder { path, remote } => {
                    let known = list.iter().find(|p| match (&p.place, &remote) {
                        (crate::code::Place::Local { path: have }, None) => crate::code::same_folder(have, &path),
                        (crate::code::Place::Ssh { target, path: have, .. }, Some(r)) => target == r && crate::code::same_folder(have, &path),
                        _ => false,
                    });
                    match (known, remote) {
                        (Some(p), _) => crate::code::open_project(app, p, false, &extra),
                        // Not one of the person's projects: they choose (the picker there, or the SSH sheet filled in).
                        (None, None) => crate::code::pick_and_open(app, Some(std::path::PathBuf::from(path))),
                        (None, Some(r)) => show_bundled(app, &format!("{}{}", ssh_sheet_url(Some(&r), Some(&path)), code_ai_now(app))),
                    }
                }
            }
        }
        #[cfg(desktop)]
        Action::SshSheet { target, folder } => show_bundled(app, &format!("{}{}", ssh_sheet_url(target.as_deref(), folder.as_deref()), code_ai_now(app))),
        // One opener for This computer (core_here), same rule: on, the page; off, the first-run choice.
        #[cfg(desktop)]
        Action::Computer(section) => {
            if let Some(app) = crate::core_here::wry(app) {
                crate::core_here::open_computer_or_offer(app, Some(section));
            }
        }
        Action::Chat { conversation, new } => back_to_chat(app, conversation, new),
        // `use=` is honoured only while the main window shows the bundled connect.html (checked in core_here).
        #[cfg(desktop)]
        Action::CoreHere(url) => {
            if let (Some(app), Some(action)) = (crate::core_here::wry(app), crate::core_here::parse_native(&url)) {
                let current = app.get_webview_window("main").and_then(|w| w.url().ok());
                crate::core_here::on_native(app, action, current.as_ref());
            }
        }
        #[cfg(desktop)]
        Action::Os(url) => {
            if let Some(app) = crate::core_here::wry(app) {
                crate::os::on_native(app, &url);
            }
        }
        #[cfg(desktop)]
        Action::Window(a) => crate::frame::window_action(app, a),
        #[cfg(desktop)]
        Action::Updates { check, auto } => {
            if let (Some(on), Some(app)) = (auto, crate::core_here::wry(app)) {
                let _ = crate::updates::set_auto_updates(app.clone(), on);
                if let Some(main) = app.get_webview_window("main") {
                    sync(&main);
                }
            }
            if check {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move { crate::updates::check(&handle, true).await });
            }
        }
        _ => {}
    }
}

/// The main window's first page: the bundled app. On its first load in a session it goes on to the Teknik Core or
/// own AI chosen last, or shows the first-run sheet (RD2; the old start page connect.html is only a redirect now).
pub const START: &str = "index.html";

/// Bundled origin for this platform.
pub fn local_base() -> &'static str {
    if cfg!(any(windows, target_os = "android")) { "http://tauri.localhost/" } else { "tauri://localhost/" }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> Option<Action> {
        parse(&tauri::Url::parse(s).unwrap())
    }

    #[test]
    fn internal_addresses() {
        for base in ["tauri://localhost/", "http://tauri.localhost/", "https://tauri.localhost/"] {
            assert_eq!(p(&format!("{base}__native/code")), Some(Action::Pick(None)));
            assert_eq!(p(&format!("{base}__native/code?folder=%2Fhome%2Fme%2Fmy%20site")), Some(Action::Pick(Some("/home/me/my site".into()))));
            assert_eq!(p(&format!("{base}__native/code?recent=3")), Some(Action::Recent(3, false)));
            assert_eq!(p(&format!("{base}__native/code?recent=3&window=new")), Some(Action::Recent(3, true)));
            assert_eq!(p(&format!("{base}__native/chat")), Some(Action::Chat { conversation: None, new: false }));
            assert_eq!(p(&format!("{base}__native/chat?c=ab-12_C")), Some(Action::Chat { conversation: Some("ab-12_C".into()), new: false }));
            assert_eq!(p(&format!("{base}__native/chat?c=..%2Fx&new=1")), Some(Action::Chat { conversation: None, new: true }));
            assert_eq!(p(&format!("{base}__native/computer#models")), Some(Action::Computer("models")));
        }
    }

    #[test]
    fn projects_at_a_file_and_the_ssh_sheet() {
        let base = "tauri://localhost/";
        assert_eq!(
            p(&format!("{base}__native/code?file=src%2Fa.ts&line=14&recent=2")),
            Some(Action::OpenProject { at: ProjectRef::Recent(2), file: Some("src/a.ts".into()), line: Some(14) })
        );
        assert_eq!(p(&format!("{base}__native/code?recent=2&line=3")), Some(Action::Recent(2, false)), "a line without a file is the plain project");
        assert_eq!(
            p(&format!("{base}__native/code?open=%2Fhome%2Fme%2Fgarden&file=README.md")),
            Some(Action::OpenProject { at: ProjectRef::Folder { path: "/home/me/garden".into(), remote: None }, file: Some("README.md".into()), line: None })
        );
        assert_eq!(
            p(&format!("{base}__native/code?open=%2Fsrv%2Fshop&remote=me%40vps")),
            Some(Action::OpenProject { at: ProjectRef::Folder { path: "/srv/shop".into(), remote: Some("me@vps".into()) }, file: None, line: None })
        );
        // Files that leave the folder, absolute paths, drives and odd lines are dropped (the project still opens).
        for bad in ["..%2Fsecret", "a%2F..%2F..%2Fb", "%2Fetc%2Fpasswd", "C%3A%5Cx", "%5C%5Cserver%5Cx", "a%00b"] {
            assert_eq!(
                p(&format!("{base}__native/code?open=%2Fa&file={bad}&line=0")),
                Some(Action::OpenProject { at: ProjectRef::Folder { path: "/a".into(), remote: None }, file: None, line: None }),
                "{bad}"
            );
        }
        assert_eq!(p(&format!("{base}__native/code?open=")), Some(Action::Nothing));
        assert_eq!(
            p(&format!("{base}__native/code?sheet=ssh&target=me%40vps%3A2222&folder=~%2Fsite")),
            Some(Action::SshSheet { target: Some("me@vps:2222".into()), folder: Some("~/site".into()) })
        );
        assert_eq!(p(&format!("{base}__native/code?sheet=ssh")), Some(Action::SshSheet { target: None, folder: None }));
        assert_eq!(file_query(Some("src/a b.ts"), Some(3)), "&file=src%2Fa+b.ts&line=3");
        assert_eq!(file_query(None, Some(3)), "");
        assert_eq!(ssh_sheet_url(Some("me@vps"), None), "code/index.html?sheet=ssh&target=me%40vps");
    }

    #[test]
    fn odd_input_does_nothing_but_is_still_cancelled() {
        assert_eq!(p("tauri://localhost/__native/code?recent=-1"), Some(Action::Nothing));
        assert_eq!(p("tauri://localhost/__native/code?recent=1x"), Some(Action::Nothing));
        assert_eq!(p("tauri://localhost/__native/code?recent="), Some(Action::Nothing));
        assert_eq!(p("tauri://localhost/__native/code?recent=%2B1"), Some(Action::Nothing));
        assert_eq!(p("tauri://localhost/__native/code?folder="), Some(Action::Pick(None)));
        assert_eq!(p("tauri://localhost/__native/code?folder=a%00b"), Some(Action::Pick(None)));
        assert_eq!(p("tauri://localhost/__native/computer"), Some(Action::Computer("home")));
        assert_eq!(p("tauri://localhost/__native/computer#nope"), Some(Action::Computer("home")));
        assert_eq!(p("tauri://localhost/__native/shell?cmd=rm"), Some(Action::Nothing));
        assert_eq!(p("tauri://localhost/__native"), Some(Action::Nothing));
        let ch = "tauri://localhost/__native/core-here?use=local";
        assert_eq!(p(ch), Some(Action::CoreHere(tauri::Url::parse(ch).unwrap())));
        assert_eq!(p("https://core.example.com/__native/core-here?use=local"), None);
        let os = "tauri://localhost/__native/os/badge?count=2";
        assert_eq!(p(os), Some(Action::Os(tauri::Url::parse(os).unwrap())));
        assert_eq!(p("https://core.example.com/__native/os/badge?count=2"), None, "only the bundled origin");
        assert_eq!(p("tauri://localhost/__native/osx"), Some(Action::Nothing));
    }

    #[test]
    fn normal_navigation_passes() {
        for s in [
            "tauri://localhost/connect.html",
            "tauri://localhost/index.html#/c/1",
            "https://chat.example.com/__native/code",
            "http://tauri.localhost.evil.com/__native/code",
            "tauri://evil/__native/code",
            "tauri://localhost/x/__native/code",
        ] {
            assert_eq!(p(s), None, "{s}");
        }
    }

    #[test]
    fn only_names_leave_rust() {
        let n = names(vec![("/home/me/site".to_string(), "t1".to_string()), (r"C:\src\proj\".to_string(), "t2".to_string())]);
        assert_eq!(n, vec![RecentName { name: "site".into(), opened_at: "t1".into(), place: None, host: None }, RecentName { name: "proj".into(), opened_at: "t2".into(), place: None, host: None }]);
        let many: Vec<_> = (0..15).map(|i| (format!("/p/{i}"), String::new())).collect();
        assert_eq!(names(many).len(), 10);
    }

    #[test]
    fn shim_gets_the_data() {
        assert_eq!(SHIM.matches(PLACEHOLDER).count(), 1, "the shim has one placeholder");
        let init = Init {
            version: "1.2.3".into(),
            features: Features { code: true, core_here: true, core_here_on: false },
            recent_folders: names(vec![("/a/<b>".to_string(), "t".to_string())]),
            os: None,
            code_core: Some("https://core.example.com".into()),
            frame: Some("custom"),
            auto_updates: Some(true),
        };
        let s = shim_with(&init);
        assert!(!s.contains(PLACEHOLDER));
        assert!(s.contains(r#""version":"1.2.3""#));
        assert!(s.contains(r#""features":{"code":true,"coreHere":true,"coreHereOn":false}"#));
        assert!(s.contains(r#""recentFolders":[{"name":"\u003cb>","opened_at":"t"}]"#));
        assert!(!s.contains("/a/"), "no full path in the page");
        assert!(s.contains(r#""codeCore":"https://core.example.com""#));
        assert!(s.contains(r#""frame":"custom""#));
        assert!(s.contains(r#""autoUpdates":true"#));
    }

    #[test]
    fn updates_from_settings() {
        for base in ["tauri://localhost/", "http://tauri.localhost/"] {
            let w = |q: &str| p(&format!("{base}__native/updates?{q}"));
            assert_eq!(w("check=1"), Some(Action::Updates { check: true, auto: None }));
            assert_eq!(w("auto=0"), Some(Action::Updates { check: false, auto: Some(false) }));
            assert_eq!(w("auto=1"), Some(Action::Updates { check: false, auto: Some(true) }));
            assert_eq!(w("auto=yes"), Some(Action::Nothing));
            assert_eq!(w(""), Some(Action::Nothing));
        }
        assert_eq!(p("https://core.example.com/__native/updates?check=1"), None, "only the bundled origin");
    }

    #[test]
    fn window_actions_from_the_title_bar() {
        for base in ["tauri://localhost/", "http://tauri.localhost/"] {
            let w = |q: &str| p(&format!("{base}__native/window?{q}"));
            assert_eq!(w("do=minimize"), Some(Action::Window(WindowAction::Minimize)));
            assert_eq!(w("do=maximize"), Some(Action::Window(WindowAction::Maximize)));
            assert_eq!(w("do=close"), Some(Action::Window(WindowAction::Close)));
            assert_eq!(w("do=drag"), Some(Action::Window(WindowAction::Drag)));
            assert_eq!(w("do=menu&x=12&y=40.5"), Some(Action::Window(WindowAction::Menu(12.0, 40.5))));
            assert_eq!(w("do=menu&x=-5&y=1e9"), Some(Action::Window(WindowAction::Menu(0.0, 100_000.0))), "kept on the window");
            assert_eq!(w("do=menu&x=NaN&y=x"), Some(Action::Window(WindowAction::Menu(0.0, 0.0))));
            assert_eq!(w("do=zoomIn"), Some(Action::Window(WindowAction::ZoomIn)));
            assert_eq!(w("do=frame&native=1"), Some(Action::Window(WindowAction::Frame(true))));
            assert_eq!(w("do=frame&native=0"), Some(Action::Window(WindowAction::Frame(false))));
            assert_eq!(w("do=frame"), Some(Action::Nothing));
            assert_eq!(w("do=eval"), Some(Action::Nothing));
            assert_eq!(w(""), Some(Action::Nothing));
        }
        assert_eq!(p("https://core.example.com/__native/window?do=close"), None, "only the bundled origin");
    }

    fn u(s: &str) -> tauri::Url {
        tauri::Url::parse(s).unwrap()
    }

    #[test]
    fn pages_and_the_invoke_gate() {
        assert_eq!(page_kind(&u("tauri://localhost/code/index.html?folder=%2Fa")), Page::Code);
        assert_eq!(page_kind(&u("tauri://localhost/index.html")), Page::App);
        assert_eq!(page_kind(&u("http://tauri.localhost/index.html#/models/this")), Page::App);
        assert_eq!(page_kind(&u("tauri://localhost/settings/general")), Page::App, "the app moved there with pushState");
        assert_eq!(page_kind(&u("http://tauri.localhost/computer/index.html#models")), Page::Other, "only a redirect now");
        assert_eq!(page_kind(&u("tauri://localhost/connect.html")), Page::Other, "only a redirect now");
        assert_eq!(page_kind(&u("tauri://localhost/quick/index.html")), Page::Other);
        assert_eq!(page_kind(&u("https://core.example.com/code/index.html")), Page::Other, "a remote page is never ours");
        assert_eq!(page_kind(&u("https://core.example.com/index.html")), Page::Other, "a remote page is never ours");
        assert_eq!(page_kind(&u("http://127.0.0.1:47320/models/this")), Page::Other, "the local Teknik Core's own page neither");
        let code = u("tauri://localhost/code/index.html?folder=%2Fa");
        let comp = u("tauri://localhost/index.html#/models/this");
        let chat = u("tauri://localhost/index.html");
        let redirect = u("tauri://localhost/computer/index.html#home");
        let remote = u("https://core.example.com/index.html#/models/this");
        assert!(command_allowed("read_file", "main", &code));
        assert!(command_allowed("pty_spawn", "code-1a2b3c4d", &code));
        assert!(!command_allowed("read_file", "main", &comp), "the app cannot read files");
        assert!(!command_allowed("read_file", "main", &chat), "the bundled chat gets no Code command");
        assert!(!command_allowed("read_file", "main", &remote));
        assert!(command_allowed("core_here_info", "main", &comp));
        assert!(command_allowed("core_here_enable", "main", &u("tauri://localhost/index.html#/setup")), "the first-run sheet");
        assert!(!command_allowed("core_here_info", "main", &code), "the Code view cannot run Core here");
        assert!(!command_allowed("core_here_info", "main", &redirect), "the old page path is only a redirect");
        assert!(!command_allowed("core_here_enable", "main", &remote), "a remote page never");
        assert!(!command_allowed("core_here_enable", "main", &u("http://127.0.0.1:47320/index.html")), "nor the local Core's page");
        assert!(!command_allowed("core_here_enable", "code-1a2b3c4d", &comp), "only the main window");
        assert!(!command_allowed("core_here_enable", "quick", &comp), "only the main window");
        assert!(!command_allowed("read_file", "other", &code), "unknown webviews get nothing");
        assert!(command_allowed("check_updates", "main", &comp) && command_allowed("check_updates", "main", &code));
        assert!(!command_allowed("check_updates", "main", &remote) && !command_allowed("check_updates", "main", &redirect));
        // WP-U2b: Quick ask only from its own window and page; the download notice only from This computer.
        let quick = u("tauri://localhost/quick/index.html");
        assert!(command_allowed("os_quick_send", "quick", &quick) && command_allowed("os_quick_hide", "quick", &quick));
        assert!(!command_allowed("os_quick_send", "main", &quick), "only the quick window");
        assert!(!command_allowed("os_quick_send", "quick", &chat), "only its own page");
        assert!(!command_allowed("os_quick_send", "quick", &u("https://core.example.com/quick/index.html")));
        assert!(!command_allowed("read_file", "quick", &quick), "Quick ask gets no Code command");
        assert!(command_allowed("os_notify", "main", &comp));
        assert!(!command_allowed("os_notify", "main", &code) && !command_allowed("os_notify", "main", &remote));
        assert!(!command_allowed("os_notify", "code-1a2b3c4d", &comp));
    }

    #[test]
    fn the_main_window_opens_our_pages_only_when_rust_sends_it() {
        let code = u("tauri://localhost/code/index.html?folder=%2Fhome%2Fme%2F.ssh");
        assert!(!main_may_navigate(&code, Some(&u("https://core.example.com/c/1")), None), "a remote page cannot pick a folder");
        assert!(!main_may_navigate(&code, None, Some("tauri://localhost/code/index.html?folder=%2Fother")));
        assert!(main_may_navigate(&code, None, Some(code.as_str())), "the pass Rust set");
        assert!(main_may_navigate(&code, Some(&code), None), "a reload");
        assert!(main_may_navigate(&u("tauri://localhost/index.html#/models/this"), None, None), "the app, any time");
        assert!(main_may_navigate(&u("https://core.example.com/"), None, None), "everything else as before");
        assert!(main_may_navigate(&u("tauri://localhost/connect.html?change=1"), None, None));
    }

    #[test]
    fn back_to_chat_and_the_code_view_uses_the_same_ai() {
        let core = u("https://core.example.com/c/9?x=1");
        let own = u("tauri://localhost/index.html#/c/2");
        assert!(is_chat_page(&core) && is_chat_page(&own) && is_chat_page(&u("http://127.0.0.1:47320/")));
        assert!(!is_chat_page(&u("tauri://localhost/connect.html")) && !is_chat_page(&u("tauri://localhost/code/index.html")));
        assert!(!is_chat_page(&u("tauri://localhost/index.html#/models/this")), "This computer: back goes to the chat before");
        assert!(!is_chat_page(&u("tauri://localhost/index.html#/setup")), "the first-run sheet");
        assert_eq!(chat_target(Some(&core), Some("7"), false), "https://core.example.com/c/7");
        assert_eq!(chat_target(Some(&core), None, true), "https://core.example.com/");
        assert_eq!(chat_target(Some(&core), None, false), core.as_str());
        assert!(chat_target(Some(&own), Some("7"), false).ends_with("index.html#/c/7"));
        assert!(chat_target(None, None, false).ends_with("/index.html"));
        assert_eq!(code_ai_query(Some(&core), Some("tkd_abc")), "&ai=core&core=https%3A%2F%2Fcore.example.com&link=tkd_abc");
        assert_eq!(code_ai_query(Some(&own), Some("tkd_abc")), "&ai=own", "no link for own AI");
        assert_eq!(code_ai_query(None, None), "");
        assert_eq!(code_link(&u("tauri://localhost/__native/code?recent=0&link=tkd_Ab-9")), Some("tkd_Ab-9".into()));
        assert_eq!(code_link(&u("tauri://localhost/__native/code?link=evil%26x")), None);
        assert_eq!(code_link(&u("https://core.example.com/__native/code?link=tkd_a")), None);
    }
}
