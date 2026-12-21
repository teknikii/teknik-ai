//! The Code view, on the bundled origin, `code/index.html?folder=<path>` (built by desktop/scripts/build-code.mjs
//! into dist/code).
//!
//! It opens in the main window, in place of the chat, with the Teknik sidebar (WP-U1: one window). Only when the
//! person picks "Open in new window" does a folder get a window of its own, label
//! `code-<first 8 hex of sha256(folder path)>`. The commands in the submodules keep the names and arguments they had
//! in editor/src-tauri, so the web side (`adapter-tauri.js`) is unchanged. Only a Code page may call them: the main
//! window and `code-*` windows have the capability (capabilities/code.json, app manifest in build.rs), and the
//! invoke gate in lib.rs (`native::command_allowed`) refuses every page but a bundled `code/` page. A remote Teknik
//! Core page in the main window gets none of them.
pub mod agent;
pub mod credentials;
pub mod fs;
pub mod git;
pub mod lsp;
pub mod pty;
pub mod search;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

pub(crate) fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[derive(Clone, Serialize)]
pub(crate) struct IdOnly {
    pub id: u32,
}

/// Every Code window label starts with this (capabilities/code.json grants `code-*`).
pub const LABEL_PREFIX: &str = "code-";
/// Most recent folders kept in `<app config>/code-recent.json`.
const MAX_RECENT: usize = 10;

/// `code-` plus the first 8 hex digits of sha256(folder path). One window per folder.
pub fn window_label(folder: &str) -> String {
    let hash = Sha256::digest(folder.as_bytes());
    let hex: String = hash.iter().take(4).map(|b| format!("{b:02x}")).collect();
    format!("{LABEL_PREFIX}{hex}")
}

/// A remote folder's window: `code-` plus the first 8 hex digits of sha256("ssh:" + target + "\n" + path), so it
/// never matches a local folder's window (contract section 33).
pub fn remote_window_label(target: &str, path: &str) -> String {
    window_label(&format!("ssh:{target}\n{path}"))
}

/// A remote folder's address: `code/index.html?remote=<target>&folder=<path>` (both form-encoded).
pub(crate) fn remote_window_url(target: &str, path: &str) -> String {
    let mut u = tauri::Url::parse("http://localhost/code/index.html").expect("static url");
    u.query_pairs_mut().append_pair("remote", target).append_pair("folder", path);
    format!("code/index.html?{}", u.query().unwrap_or_default())
}

/// The window's address on the bundled origin: `code/index.html?folder=<form-encoded path>`.
/// The Code view reads it with `new URLSearchParams(location.search).get('folder')`.
pub(crate) fn window_url(folder: &str) -> String {
    let mut u = tauri::Url::parse("http://localhost/code/index.html").expect("static url");
    u.query_pairs_mut().append_pair("folder", folder);
    format!("code/index.html?{}", u.query().unwrap_or_default())
}

/// The bundled origin: `tauri://localhost` (Linux, macOS) or `http(s)://tauri.localhost` (Windows).
pub(crate) fn is_local(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        "about" => url.as_str() == "about:blank",
        _ => false,
    }
}

/// Last path part, for titles and the chat side's recent list.
pub(crate) fn folder_name(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    let name = trimmed.rsplit(['/', '\\']).next().unwrap_or("");
    if name.is_empty() { path.to_string() } else { name.to_string() }
}

/// An existing folder as an absolute path without symlinks (and without the `\\?\` prefix on Windows).
fn normalize(folder: &Path) -> Option<PathBuf> {
    let p = std::fs::canonicalize(folder).ok()?;
    if !p.is_dir() {
        return None;
    }
    #[cfg(windows)]
    {
        let s = p.to_string_lossy().into_owned();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if rest.as_bytes().get(1) == Some(&b':') {
                return Some(PathBuf::from(rest));
            }
        }
    }
    Some(p)
}

/// Open `folder` in the Code view in the main window (in place of the chat), or focus its own window when the
/// person opened it in one. Also records the folder in the recent list.
pub fn open_window<R: Runtime>(app: &AppHandle<R>, folder: &Path) {
    open_window_with(app, folder, "");
}

/// `open_window` with more of the address after the folder (RD3: `&file=<path in the folder>&line=<n>`, built by
/// `file_query` from checked values), so the Code view opens that file beside the project conversation.
pub fn open_window_with<R: Runtime>(app: &AppHandle<R>, folder: &Path, extra: &str) {
    let Some(path) = normalize(folder) else {
        eprintln!("Code: {} is not a folder", folder.display());
        return;
    };
    let path = path.to_string_lossy().into_owned();
    remember(app, &path);
    if extra.is_empty() && focus_existing(app, &window_label(&path)) {
        return;
    }
    crate::native::show_bundled(app, &format!("{}{}{}", window_url(&path), extra, crate::native::code_ai_now(app)));
}

/// "Open in new window": `folder` in a Code window of its own (or that window focused). Window creation runs on the
/// async runtime: creating a webview from a menu, dialog or single-instance callback can deadlock on Windows.
pub fn open_new_window<R: Runtime>(app: &AppHandle<R>, folder: &Path) {
    let Some(path) = normalize(folder) else { return };
    let path = path.to_string_lossy().into_owned();
    remember(app, &path);
    let label = window_label(&path);
    if focus_existing(app, &label) {
        return;
    }
    let url = format!("{}{}", window_url(&path), crate::native::code_ai_now(app));
    show_window(app, label, url, format!("{} - Teknik", folder_name(&path)));
}

fn focus_existing<R: Runtime>(app: &AppHandle<R>, label: &str) -> bool {
    let Some(w) = app.get_webview_window(label) else { return false };
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    true
}

/// Open the Code view for `path` on the ssh target `target` (already checked by the caller,
/// `remote::code_open_remote`) in the main window, or in a window of its own when `new_window`. The page connects
/// itself when it loads (`remote_connect`).
pub fn open_remote_window<R: Runtime>(app: &AppHandle<R>, target: &str, host: &str, path: &str, new_window: bool) {
    open_remote_window_with(app, target, host, path, new_window, "");
}

/// `open_remote_window` with more of the address (RD3: the file to open, see `open_window_with`).
pub fn open_remote_window_with<R: Runtime>(app: &AppHandle<R>, target: &str, host: &str, path: &str, new_window: bool, extra: &str) {
    let label = remote_window_label(target, path);
    if (extra.is_empty() || new_window) && focus_existing(app, &label) {
        return;
    }
    let url = format!("{}{}{}", remote_window_url(target, path), extra, crate::native::code_ai_now(app));
    if new_window {
        show_window(app, label, url, format!("{} on {} - Teknik", folder_name(path), host));
    } else {
        crate::native::show_bundled(app, &url);
    }
}

/// Build a Code window on the async runtime: creating a webview from a menu, dialog or single-instance callback
/// can deadlock on Windows.
fn show_window<R: Runtime>(app: &AppHandle<R>, label: String, url: String, title: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
            .title(title)
            .inner_size(1360.0, 860.0)
            .min_inner_size(720.0, 480.0)
            .disable_drag_drop_handler()
            // Code windows never leave the bundled origin. Links open in the system browser instead.
            .on_navigation(|url| {
                if is_local(url) {
                    return true;
                }
                open_external(url);
                false
            })
            .build();
        if let Err(e) = built {
            eprintln!("Code: could not open a window: {e}");
        }
    });
}

static PICKING: AtomicBool = AtomicBool::new(false);

/// Ask for a folder with the native picker (starting in `start` when it is a folder), then open it.
/// At most one picker at a time: requests while one is open are dropped.
pub fn pick_and_open<R: Runtime>(app: &AppHandle<R>, start: Option<PathBuf>) {
    if PICKING.swap(true, Ordering::SeqCst) {
        return;
    }
    let mut dialog = app.dialog().file().set_title("Open folder");
    if let Some(dir) = start.filter(|p| p.is_dir()) {
        dialog = dialog.set_directory(dir);
    }
    let handle = app.clone();
    dialog.pick_folder(move |picked| {
        PICKING.store(false, Ordering::SeqCst);
        if let Some(path) = picked.and_then(|f| f.into_path().ok()) {
            open_window(&handle, &path);
        }
    });
}

/// The Code view's own "Open folder", its project list and its welcome list: the folder opens in the main window,
/// or in a window of its own when `new_window` (the person chose "Open in new window"). `pick`: show the picker,
/// starting in `folder`. Code pages only (capabilities/code.json and the invoke gate).
#[tauri::command]
pub fn code_open_folder(app: AppHandle, folder: Option<String>, pick: bool, new_window: Option<bool>) {
    if pick {
        pick_and_open(&app, folder.map(PathBuf::from));
    } else if let Some(f) = folder.filter(|f| !f.trim().is_empty()) {
        if new_window.unwrap_or(false) {
            open_new_window(&app, Path::new(&f));
        } else {
            open_window(&app, Path::new(&f));
        }
    }
}

/// `--code <dir>` or `--code=<dir>` from the command line, resolved against `cwd` when relative.
pub fn code_arg(args: &[String], cwd: &Path) -> Option<PathBuf> {
    let mut it = args.iter();
    let mut value = None;
    while let Some(a) = it.next() {
        if a == "--code" {
            value = it.next().cloned();
        } else if let Some(v) = a.strip_prefix("--code=") {
            value = Some(v.to_string());
        }
    }
    let v = value.filter(|v| !v.trim().is_empty())?;
    let p = PathBuf::from(v);
    Some(if p.is_absolute() { p } else { cwd.join(p) })
}

/// A Code window closed: end the terminals and language servers it started.
pub fn on_window_destroyed<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if label.starts_with(LABEL_PREFIX) {
        release_owned_by(app, label);
    }
}

/// End the terminals, language servers and ssh connections the webview `label` started (its page is gone: a Code
/// window closed, or the main window left the Code view).
pub fn release_owned_by<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if let Some(p) = app.try_state::<pty::Ptys>() {
        p.kill_owned_by(label);
    }
    if let Some(l) = app.try_state::<lsp::Lsps>() {
        l.stop_owned_by(label);
    }
    if let Some(a) = app.try_state::<agent::Agents>() {
        a.stop_owned_by(label);
    }
    crate::remote::close_owned_by(app, label);
}

/// Open an outside link in the system browser (http, https and mailto only).
fn open_external(url: &tauri::Url) {
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return;
    }
    let s = url.as_str().to_string();
    #[cfg(target_os = "macos")]
    let spawned = Command::new("open").arg(&s).spawn();
    #[cfg(windows)]
    let spawned = Command::new("rundll32").arg("url.dll,FileProtocolHandler").arg(&s).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = Command::new("xdg-open").arg(&s).spawn();
    if let Ok(mut child) = spawned {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}

/* ------------------------------ recent folders ------------------------------ */

/// One entry of `<app config>/code-recent.json` (newest first, at most 10). Full paths stay in Rust; pages on
/// the chat side only ever see folder names (contracts section 28).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Recent {
    pub path: String,
    pub opened_at: String,
}

fn recent_file<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("code-recent.json"))
}

/// The recent folders, newest first.
pub fn recent<R: Runtime>(app: &AppHandle<R>) -> Vec<Recent> {
    recent_file(app)
        .and_then(|f| std::fs::read_to_string(f).ok())
        .and_then(|s| serde_json::from_str::<Vec<Recent>>(&s).ok())
        .unwrap_or_default()
}

pub(crate) fn push_recent(mut list: Vec<Recent>, path: &str, now: String) -> Vec<Recent> {
    list.retain(|r| r.path != path);
    list.insert(0, Recent { path: path.to_string(), opened_at: now });
    list.truncate(MAX_RECENT);
    list
}

fn remember<R: Runtime>(app: &AppHandle<R>, path: &str) {
    let Some(f) = recent_file(app) else { return };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let list = push_recent(recent(app), path, iso_utc(now));
    if let Some(dir) = f.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(&f, serde_json::to_string_pretty(&list).unwrap_or_default());
}

/// RD3: where a project's folder is. One Projects list holds folders on this computer (`code-recent.json`) and over
/// SSH (`code-remotes.json`, contract section 33).
#[derive(Clone, Debug, PartialEq)]
pub enum Place {
    Local { path: String },
    Ssh { target: String, host: String, path: String },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Project {
    pub place: Place,
    pub opened_at: String,
}

/// Both lists as one, newest first, at most `MAX_RECENT`. `remote` is `(target, host, path, opened_at)`.
pub fn merge_projects(local: Vec<Recent>, remote: Vec<(String, String, String, String)>) -> Vec<Project> {
    let mut all: Vec<Project> = local.into_iter().map(|r| Project { place: Place::Local { path: r.path }, opened_at: r.opened_at }).collect();
    all.extend(remote.into_iter().map(|(target, host, path, opened_at)| Project { place: Place::Ssh { target, host, path }, opened_at }));
    // ISO times sort as text; equal times keep this computer's folders first (stable sort).
    all.sort_by(|a, b| b.opened_at.cmp(&a.opened_at));
    all.truncate(MAX_RECENT);
    all
}

/// The person's projects right now (the page sees only `crate::native::project_names` of them).
pub fn projects<R: Runtime>(app: &AppHandle<R>) -> Vec<Project> {
    let remote = crate::remote::recent::list(app)
        .into_iter()
        .map(|r| {
            let host = crate::remote::ssh::parse(&r.target).map(|(t, _)| t.host).unwrap_or_else(|_| r.target.clone());
            (r.target, host, r.path, r.opened_at)
        })
        .collect();
    merge_projects(recent(app), remote)
}

/// Same folder, written with or without a trailing separator.
pub(crate) fn same_folder(a: &str, b: &str) -> bool {
    let t = |s: &str| if s.len() > 1 { s.trim_end_matches(&['/', '\\'][..]).to_string() } else { s.to_string() };
    t(a) == t(b)
}

/// Open a project (this computer or over SSH) in the main window, or a window of its own, at a file (`extra`).
pub fn open_project<R: Runtime>(app: &AppHandle<R>, p: &Project, new_window: bool, extra: &str) {
    match &p.place {
        Place::Local { path } => {
            if new_window {
                open_new_window(app, Path::new(path));
            } else {
                open_window_with(app, Path::new(path), extra);
            }
        }
        Place::Ssh { target, host, path } => {
            crate::remote::recent::remember(app, target, path);
            open_remote_window_with(app, target, host, path, new_window, extra);
        }
    }
}

/// Seconds since 1970 as `YYYY-MM-DDTHH:MM:SSZ` (days to date: Howard Hinnant's civil_from_days).
pub(crate) fn iso_utc(secs: u64) -> String {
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
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_stable_and_short() {
        let a = window_label("/home/me/site");
        assert_eq!(a, window_label("/home/me/site"));
        assert_ne!(a, window_label("/home/me/other"));
        assert!(a.starts_with("code-"));
        assert_eq!(a.len(), "code-".len() + 8);
        assert!(a["code-".len()..].chars().all(|c| c.is_ascii_hexdigit()));
        // sha256("") starts with e3b0c442
        assert_eq!(window_label(""), "code-e3b0c442");
    }

    #[test]
    fn one_projects_list_newest_first() {
        let local = vec![
            Recent { path: "/home/me/garden".into(), opened_at: "2026-12-20T10:00:00Z".into() },
            Recent { path: "/home/me/old".into(), opened_at: "2026-11-01T10:00:00Z".into() },
        ];
        let remote = vec![("me@vps:2222".to_string(), "vps".to_string(), "/srv/shop".to_string(), "2026-12-21T09:00:00Z".to_string())];
        let all = merge_projects(local, remote);
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].place, Place::Ssh { target: "me@vps:2222".into(), host: "vps".into(), path: "/srv/shop".into() });
        assert_eq!(all[1].place, Place::Local { path: "/home/me/garden".into() });
        assert_eq!(all[2].place, Place::Local { path: "/home/me/old".into() });
        let many: Vec<Recent> = (0..12).map(|i| Recent { path: format!("/p{i}"), opened_at: format!("2026-12-{:02}T00:00:00Z", i + 1) }).collect();
        assert_eq!(merge_projects(many, vec![]).len(), MAX_RECENT);
        assert!(same_folder("/a/b/", "/a/b"));
        assert!(same_folder("/", "/"));
        assert!(!same_folder("/a/b", "/a/bc"));
    }

    #[test]
    fn window_url_encodes_the_folder() {
        assert_eq!(window_url("/home/me/my site"), "code/index.html?folder=%2Fhome%2Fme%2Fmy+site");
        assert_eq!(window_url(r"C:\src\a&b"), "code/index.html?folder=C%3A%5Csrc%5Ca%26b");
        let u = tauri::Url::parse("tauri://localhost/").unwrap().join(&window_url("/x/y?z#w")).unwrap();
        assert_eq!(u.path(), "/code/index.html");
        assert_eq!(u.query_pairs().find(|(k, _)| k == "folder").map(|(_, v)| v.into_owned()).as_deref(), Some("/x/y?z#w"));
        assert_eq!(u.fragment(), None);
    }

    #[test]
    fn remote_windows_have_their_own_labels_and_address() {
        let a = remote_window_label("me@vps", "/srv/app");
        assert_eq!(a, remote_window_label("me@vps", "/srv/app"), "stable");
        assert_eq!(a, window_label("ssh:me@vps\n/srv/app"));
        assert_ne!(a, window_label("/srv/app"), "never the local folder's window");
        assert_ne!(a, remote_window_label("other", "/srv/app"));
        assert_ne!(a, remote_window_label("me@vps", "/srv/other"));
        assert!(a.starts_with(LABEL_PREFIX) && a.len() == LABEL_PREFIX.len() + 8, "covered by the code-* capability");
        assert_eq!(remote_window_url("me@vps:2222", "/srv/my app"), "code/index.html?remote=me%40vps%3A2222&folder=%2Fsrv%2Fmy+app");
        let u = tauri::Url::parse("tauri://localhost/").unwrap().join(&remote_window_url("me@[::1]:22", "~/a&b")).unwrap();
        let q: std::collections::HashMap<_, _> = u.query_pairs().into_owned().collect();
        assert_eq!(q.get("remote").map(String::as_str), Some("me@[::1]:22"));
        assert_eq!(q.get("folder").map(String::as_str), Some("~/a&b"));
    }

    #[test]
    fn only_the_bundled_origin_is_local() {
        for ok in ["tauri://localhost/code/index.html", "http://tauri.localhost/code/index.html?folder=x", "https://tauri.localhost/", "about:blank"] {
            assert!(is_local(&tauri::Url::parse(ok).unwrap()), "{ok} should be local");
        }
        for bad in [
            "https://chat.example.com/",
            "http://localhost:8080/",
            "tauri://evil.com/",
            "http://tauri.localhost.evil.com/",
            "file:///etc/passwd",
            "data:text/html,hi",
            "javascript:alert(1)",
        ] {
            assert!(!is_local(&tauri::Url::parse(bad).unwrap()), "{bad} should not be local");
        }
    }

    #[test]
    fn folder_names() {
        assert_eq!(folder_name("/home/me/site"), "site");
        assert_eq!(folder_name("/home/me/site/"), "site");
        assert_eq!(folder_name(r"C:\Users\me\proj"), "proj");
        assert_eq!(folder_name("/"), "/");
    }

    #[test]
    fn code_argument() {
        let cwd = Path::new("/work");
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(code_arg(&a(&["teknik", "--code", "/srv/site"]), cwd), Some(PathBuf::from("/srv/site")));
        assert_eq!(code_arg(&a(&["teknik", "--code=proj"]), cwd), Some(Path::new("/work").join("proj")));
        assert_eq!(code_arg(&a(&["teknik", "--code"]), cwd), None);
        assert_eq!(code_arg(&a(&["teknik", "--code", " "]), cwd), None);
        assert_eq!(code_arg(&a(&["teknik", "--minimized"]), cwd), None);
    }

    #[test]
    fn recent_list_is_newest_first_unique_and_capped() {
        let mut list = Vec::new();
        for i in 0..12 {
            list = push_recent(list, &format!("/p/{i}"), format!("t{i}"));
        }
        assert_eq!(list.len(), MAX_RECENT);
        assert_eq!(list[0].path, "/p/11");
        list = push_recent(list, "/p/5", "again".into());
        assert_eq!(list.len(), MAX_RECENT);
        assert_eq!(list[0], Recent { path: "/p/5".into(), opened_at: "again".into() });
        assert_eq!(list.iter().filter(|r| r.path == "/p/5").count(), 1);
    }

    #[test]
    fn iso_dates() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(iso_utc(946_684_799), "1999-12-31T23:59:59Z");
        assert_eq!(iso_utc(1_797_771_909), "2026-12-20T13:05:09Z");
    }
}
