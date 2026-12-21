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
use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow, WebviewWindowBuilder};

/// Replaced in the shim by the JSON from `init_json`.
pub const PLACEHOLDER: &str = "/*TEKNIK_NATIVE_INIT*/null";
const SHIM: &str = include_str!("../../shim/teknik-native.js");
/// Sections the "This computer" pages know; anything else becomes `home`.
const SECTIONS: &[&str] = &["home", "models", "context", "extras", "connections", "memory", "health", "logs", "settings"];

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
}

/// What a `__native/*` address asks for. Anything else is `None` (and is still cancelled when it is `__native`).
#[derive(Debug, PartialEq)]
pub enum Action {
    /// Folder picker, starting in this folder when given.
    Pick(Option<String>),
    /// Open the recent folder at this index (Rust's own list).
    Recent(usize),
    /// "This computer" window at a section.
    Computer(&'static str),
    /// `core-here?...`: Teknik Core on this computer (core_here::parse_native reads it, WP-D6b).
    CoreHere(tauri::Url),
    /// `os/...`: notifications, badge, Quick ask, desktop settings (os::parse reads it, WP-U2b).
    Os(tauri::Url),
    /// A `__native` address that means nothing: cancel and do nothing.
    Nothing,
}

/// The bundled origin: `tauri://localhost` (Linux, macOS) or `http(s)://tauri.localhost` (Windows, Android).
fn is_local(url: &tauri::Url) -> bool {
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
            if let Some(i) = query("recent") {
                match i.parse::<usize>() {
                    Ok(n) if i.bytes().all(|b| b.is_ascii_digit()) => Action::Recent(n),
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
        r if r.starts_with("os/") => Action::Os(url.clone()),
        _ => Action::Nothing,
    })
}

/// A folder suggestion from a page: absolute-looking, not too long, no control characters. It is only ever the
/// picker's starting folder.
fn valid_folder(f: &str) -> bool {
    !f.is_empty() && f.len() <= 1024 && !f.chars().any(|c| c.is_control())
}

/// Last path part (folder names only ever leave Rust).
fn folder_name(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    let name = trimmed.rsplit(['/', '\\']).next().unwrap_or("");
    if name.is_empty() { path.to_string() } else { name.to_string() }
}

/// Folder names from `(path, opened_at)` pairs, newest first, at most 10.
pub fn names(recent: impl IntoIterator<Item = (String, String)>) -> Vec<RecentName> {
    recent.into_iter().take(10).map(|(p, t)| RecentName { name: folder_name(&p), opened_at: t }).collect()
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

/// The data for the shim right now.
pub fn init<R: Runtime>(app: &AppHandle<R>) -> Init {
    #[cfg(desktop)]
    let recent = names(crate::code::recent(app).into_iter().map(|r| (r.path, r.opened_at)));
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
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    let script = shim_with(&init(app));
    let handle = app.clone();
    builder
        .initialization_script(&script)
        .on_navigation(move |url| match parse(url) {
            None => true,
            Some(action) => {
                let h = handle.clone();
                // Run after this callback returns (a dialog or a new window from inside it can deadlock).
                let _ = handle.run_on_main_thread(move || run(&h, action));
                false
            }
        })
        .on_page_load(|w, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                sync(&w);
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
    w.on_window_event(move |e| {
        if let tauri::WindowEvent::Focused(true) = e {
            sync(&win);
        }
    });
}

#[allow(unused_variables)]
fn run<R: Runtime>(app: &AppHandle<R>, action: Action) {
    match action {
        #[cfg(desktop)]
        Action::Pick(folder) => crate::code::pick_and_open(app, folder.map(std::path::PathBuf::from)),
        #[cfg(desktop)]
        Action::Recent(i) => {
            if let Some(r) = crate::code::recent(app).get(i) {
                crate::code::open_window(app, std::path::Path::new(&r.path));
            }
        }
        // One opener for the computer window (core_here), same rule: on, the window; off, the first-run choice.
        #[cfg(desktop)]
        Action::Computer(section) => match crate::core_here::wry(app) {
            Some(app) => crate::core_here::open_computer_or_offer(app, Some(section)),
            None => open_computer(app, section),
        },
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
        _ => {}
    }
}

/// Bundled origin for this platform.
#[allow(dead_code)]
fn local_base() -> &'static str {
    if cfg!(any(windows, target_os = "android")) { "http://tauri.localhost/" } else { "tauri://localhost/" }
}

/// Focus or open the "This computer" window when Teknik Core runs here; otherwise show the first-run choice to
/// run it on this computer.
#[cfg(desktop)]
fn open_computer<R: Runtime>(app: &AppHandle<R>, section: &'static str) {
    if !core_here_on(app) {
        if let Some(main) = app.get_webview_window("main") {
            if let Ok(url) = format!("{}connect.html?change=1&choice=here", local_base()).parse::<tauri::Url>() {
                let _ = main.navigate(url);
            }
            let _ = main.set_focus();
        }
        return;
    }
    if let Some(w) = app.get_webview_window("computer") {
        let _ = w.eval(&format!("location.hash='{section}'"));
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let url = tauri::WebviewUrl::App(format!("computer/index.html#{section}").into());
        let built = WebviewWindowBuilder::new(&app, "computer", url)
            .title("This computer - Teknik")
            .inner_size(1000.0, 720.0)
            .min_inner_size(600.0, 480.0)
            .on_navigation(|url| is_local(url) || url.as_str() == "about:blank")
            .build();
        if let Err(e) = built {
            eprintln!("Teknik: could not open the computer window: {e}");
        }
    });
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
            assert_eq!(p(&format!("{base}__native/code?recent=3")), Some(Action::Recent(3)));
            assert_eq!(p(&format!("{base}__native/computer#models")), Some(Action::Computer("models")));
        }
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
        assert_eq!(n, vec![RecentName { name: "site".into(), opened_at: "t1".into() }, RecentName { name: "proj".into(), opened_at: "t2".into() }]);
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
        };
        let s = shim_with(&init);
        assert!(!s.contains(PLACEHOLDER));
        assert!(s.contains(r#""version":"1.2.3""#));
        assert!(s.contains(r#""features":{"code":true,"coreHere":true,"coreHereOn":false}"#));
        assert!(s.contains(r#""recentFolders":[{"name":"\u003cb>","opened_at":"t"}]"#));
        assert!(!s.contains("/a/"), "no full path in the page");
    }
}
