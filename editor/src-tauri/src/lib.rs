//! Teknik Code native side: file system, project search, terminals (PTY) and a language-server bridge.
//! The web UI calls these as Tauri commands (see web/src/adapter-tauri.js). MIT licensed.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child as ProcChild, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use portable_pty::{native_pty_system, Child as PtyChild, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

/// Farewell build: Teknik Code is now the Code view of Teknik (hand-off file, sign-in file, banner).
mod farewell;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

const MAX_OPEN_BYTES: u64 = 20 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;

/* ------------------------------ files ------------------------------ */

#[derive(Serialize)]
struct Entry {
    name: String,
    path: String,
    dir: bool,
}

fn check_name(name: &str) -> Result<(), String> {
    let n = name.trim();
    if n.is_empty() || n == "." || n == ".." || n.contains('/') || n.contains('\\') {
        return Err(format!("\"{}\" is not a valid name", name));
    }
    Ok(())
}

fn exists_msg(e: std::io::Error, name: &str) -> String {
    if e.kind() == std::io::ErrorKind::AlreadyExists {
        format!("{} already exists", name.trim())
    } else {
        e.to_string()
    }
}

#[tauri::command]
fn list_dir(dir: String) -> Result<Vec<Entry>, String> {
    let mut out = Vec::new();
    for ent in std::fs::read_dir(&dir).map_err(err)? {
        let ent = ent.map_err(err)?;
        let path = ent.path();
        let is_dir = match ent.file_type() {
            Ok(ft) if ft.is_symlink() => path.is_dir(),
            Ok(ft) => ft.is_dir(),
            Err(_) => false,
        };
        out.push(Entry {
            name: ent.file_name().to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            dir: is_dir,
        });
    }
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[tauri::command]
fn read_file(path: String) -> Result<String, String> {
    let meta = std::fs::metadata(&path).map_err(err)?;
    if meta.len() > MAX_OPEN_BYTES {
        return Err("This file is too large to open in the editor (over 20 MB).".into());
    }
    let bytes = std::fs::read(&path).map_err(err)?;
    String::from_utf8(bytes).map_err(|_| "This file is not text (or not UTF-8), so it cannot be opened here.".to_string())
}

#[tauri::command]
fn write_file(path: String, text: String) -> Result<(), String> {
    std::fs::write(&path, text.as_bytes()).map_err(err)
}

#[tauri::command]
fn create_file(dir: String, name: String) -> Result<String, String> {
    check_name(&name)?;
    let p = Path::new(&dir).join(name.trim());
    std::fs::OpenOptions::new().write(true).create_new(true).open(&p).map_err(|e| exists_msg(e, &name))?;
    Ok(p.to_string_lossy().into_owned())
}

#[tauri::command]
fn create_dir(dir: String, name: String) -> Result<String, String> {
    check_name(&name)?;
    let p = Path::new(&dir).join(name.trim());
    std::fs::create_dir(&p).map_err(|e| exists_msg(e, &name))?;
    Ok(p.to_string_lossy().into_owned())
}

#[tauri::command]
fn rename_path(path: String, new_name: String) -> Result<String, String> {
    check_name(&new_name)?;
    let from = PathBuf::from(&path);
    let parent = from.parent().ok_or("cannot rename this path")?;
    let to = parent.join(new_name.trim());
    if to.exists() {
        return Err(format!("{} already exists", new_name.trim()));
    }
    std::fs::rename(&from, &to).map_err(err)?;
    Ok(to.to_string_lossy().into_owned())
}

#[tauri::command]
fn remove_path(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let meta = std::fs::symlink_metadata(&p).map_err(err)?;
    if meta.is_dir() {
        std::fs::remove_dir_all(&p).map_err(err)
    } else {
        std::fs::remove_file(&p).map_err(err)
    }
}

/* ------------------------------ search ------------------------------ */

#[derive(Serialize)]
struct Hit {
    path: String,
    line: usize,
    col: usize,
    text: String,
}

fn search_blocking(root: String, query: String, case_sensitive: bool, max: usize) -> Vec<Hit> {
    let mut hits = Vec::new();
    if query.is_empty() {
        return hits;
    }
    let needle = if case_sensitive { query.clone() } else { query.to_lowercase() };
    // Respects .gitignore and skips hidden folders such as .git.
    for ent in ignore::WalkBuilder::new(&root).build().flatten() {
        if hits.len() >= max {
            break;
        }
        if !ent.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = ent.path();
        match std::fs::metadata(path) {
            Ok(m) if m.len() <= MAX_SEARCH_FILE_BYTES => {}
            _ => continue,
        }
        let bytes = match std::fs::read(path) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if bytes.iter().take(8000).any(|b| *b == 0) {
            continue; // binary
        }
        let text = String::from_utf8_lossy(&bytes);
        for (i, line) in text.lines().enumerate() {
            let hay = if case_sensitive { line.to_string() } else { line.to_lowercase() };
            if let Some(byte_col) = hay.find(&needle) {
                let col = hay[..byte_col].chars().count() + 1;
                hits.push(Hit {
                    path: path.to_string_lossy().into_owned(),
                    line: i + 1,
                    col,
                    text: line.chars().take(300).collect(),
                });
                if hits.len() >= max {
                    break;
                }
            }
        }
    }
    hits
}

#[tauri::command]
async fn search(root: String, query: String, case_sensitive: bool, max: usize) -> Result<Vec<Hit>, String> {
    tauri::async_runtime::spawn_blocking(move || search_blocking(root, query, case_sensitive, max.min(10000)))
        .await
        .map_err(err)
}

/* ------------------------------ git ------------------------------ */
// Runs `git` with an argument LIST (never a shell string) in the project folder. Only a fixed set of
// subcommands is allowed, and option-looking values are rejected where a path or name is expected
// (the web side always puts "--" before paths).

const GIT_ALLOWED: &[&str] = &["status", "diff", "show", "add", "restore", "commit", "branch", "switch", "log", "rev-parse"];

#[derive(Serialize)]
struct GitOut {
    code: i32,
    stdout: String,
    stderr: String,
}

fn git_check_args(args: &[String]) -> Result<(), String> {
    let first = args.first().ok_or("no git command")?;
    if !GIT_ALLOWED.contains(&first.as_str()) {
        return Err(format!("git {} is not allowed here", first));
    }
    if args.iter().any(|a| a.contains('\0')) {
        return Err("bad argument".into());
    }
    // `switch <branch>`: the branch must not look like an option.
    if first == "switch" && args.iter().skip(1).any(|a| a.starts_with('-') && a != "--") {
        return Err("bad branch name".into());
    }
    Ok(())
}

fn git_blocking(cwd: String, args: Vec<String>) -> Result<GitOut, String> {
    git_check_args(&args)?;
    let out = Command::new("git")
        .arg("-c").arg("core.quotepath=off")
        .arg("-c").arg("color.ui=false")
        .args(&args)
        .current_dir(&cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { "git is not installed".to_string() } else { e.to_string() })?;
    Ok(GitOut {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

#[tauri::command]
async fn git_run(cwd: String, args: Vec<String>) -> Result<GitOut, String> {
    tauri::async_runtime::spawn_blocking(move || git_blocking(cwd, args)).await.map_err(err)?
}

/* ------------------------------ terminal (PTY) ------------------------------ */

struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn PtyChild + Send + Sync>,
}

#[derive(Default)]
struct Ptys {
    next: AtomicU32,
    map: Mutex<HashMap<u32, PtySession>>,
}

#[derive(Clone, Serialize)]
struct PtyData {
    id: u32,
    data: String,
}

#[derive(Clone, Serialize)]
struct IdOnly {
    id: u32,
}

#[tauri::command]
fn pty_spawn(app: AppHandle, ptys: State<'_, Ptys>, cwd: Option<String>, cols: u16, rows: u16) -> Result<u32, String> {
    let pair = native_pty_system()
        .openpty(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 })
        .map_err(err)?;
    let mut cmd = CommandBuilder::new_default_prog();
    if let Some(dir) = cwd.filter(|d| Path::new(d).is_dir()) {
        cmd.cwd(dir);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    let child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;
    let id = ptys.next.fetch_add(1, Ordering::SeqCst) + 1;
    ptys.map.lock().map_err(err)?.insert(id, PtySession { master: pair.master, writer, child });

    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut carry: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    carry.extend_from_slice(&buf[..n]);
                    // Only send complete UTF-8; keep a split multi-byte character for the next read.
                    let text = match std::str::from_utf8(&carry) {
                        Ok(s) => {
                            let s = s.to_string();
                            carry.clear();
                            s
                        }
                        Err(e) if e.error_len().is_none() => {
                            let ok = e.valid_up_to();
                            let s = String::from_utf8_lossy(&carry[..ok]).into_owned();
                            carry.drain(..ok);
                            s
                        }
                        Err(_) => {
                            let s = String::from_utf8_lossy(&carry).into_owned();
                            carry.clear();
                            s
                        }
                    };
                    if !text.is_empty() {
                        let _ = app.emit("pty-data", PtyData { id, data: text });
                    }
                }
            }
        }
        let _ = app.emit("pty-exit", IdOnly { id });
    });
    Ok(id)
}

#[tauri::command]
fn pty_write(ptys: State<'_, Ptys>, id: u32, data: String) -> Result<(), String> {
    let mut map = ptys.map.lock().map_err(err)?;
    let s = map.get_mut(&id).ok_or("terminal is closed")?;
    s.writer.write_all(data.as_bytes()).map_err(err)?;
    s.writer.flush().map_err(err)
}

#[tauri::command]
fn pty_resize(ptys: State<'_, Ptys>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let map = ptys.map.lock().map_err(err)?;
    let s = map.get(&id).ok_or("terminal is closed")?;
    s.master
        .resize(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 })
        .map_err(err)
}

#[tauri::command]
fn pty_kill(ptys: State<'_, Ptys>, id: u32) -> Result<(), String> {
    if let Some(mut s) = ptys.map.lock().map_err(err)?.remove(&id) {
        let _ = s.child.kill();
    }
    Ok(())
}

/* ------------------------------ language servers ------------------------------ */

struct LspProc {
    child: ProcChild,
    stdin: ChildStdin,
}

#[derive(Default)]
struct Lsps {
    next: AtomicU32,
    map: Mutex<HashMap<u32, LspProc>>,
}

#[derive(Clone, Serialize)]
struct LspMessage {
    id: u32,
    message: String,
}

fn lsp_command(program: &str, args: &[String], cwd: &Option<String>) -> Command {
    let mut c = Command::new(program);
    c.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    if let Some(dir) = cwd {
        c.current_dir(dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c
}

#[tauri::command]
fn lsp_start(app: AppHandle, lsps: State<'_, Lsps>, command: String, args: Vec<String>, cwd: Option<String>) -> Result<u32, String> {
    let spawned = lsp_command(&command, &args, &cwd).spawn();
    // npm installs language servers as .cmd shims on Windows
    #[cfg(windows)]
    let spawned = spawned.or_else(|_| lsp_command(&format!("{}.cmd", command), &args, &cwd).spawn());
    let mut child = spawned.map_err(|e| format!("could not start {}: {}", command, e))?;
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let id = lsps.next.fetch_add(1, Ordering::SeqCst) + 1;
    lsps.map.lock().map_err(err)?.insert(id, LspProc { child, stdin });

    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            // headers
            let mut len: Option<usize> = None;
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        let _ = app.emit("lsp-exit", IdOnly { id });
                        return;
                    }
                    Ok(_) => {}
                }
                let l = line.trim_end();
                if l.is_empty() {
                    break;
                }
                if let Some(v) = l.strip_prefix("Content-Length:") {
                    len = v.trim().parse().ok();
                }
            }
            let Some(n) = len else { continue };
            let mut body = vec![0u8; n];
            if reader.read_exact(&mut body).is_err() {
                let _ = app.emit("lsp-exit", IdOnly { id });
                return;
            }
            let message = String::from_utf8_lossy(&body).into_owned();
            let _ = app.emit("lsp-message", LspMessage { id, message });
        }
    });
    Ok(id)
}

#[tauri::command]
fn lsp_send(lsps: State<'_, Lsps>, id: u32, message: String) -> Result<(), String> {
    let mut map = lsps.map.lock().map_err(err)?;
    let p = map.get_mut(&id).ok_or("language server is not running")?;
    let frame = format!("Content-Length: {}\r\n\r\n{}", message.as_bytes().len(), message);
    p.stdin.write_all(frame.as_bytes()).map_err(err)?;
    p.stdin.flush().map_err(err)
}

#[tauri::command]
fn lsp_stop(lsps: State<'_, Lsps>, id: u32) -> Result<(), String> {
    if let Some(mut p) = lsps.map.lock().map_err(err)?.remove(&id) {
        let _ = p.child.kill();
        let _ = p.child.wait();
    }
    Ok(())
}

/* ------------------------------ updates ------------------------------ */

/// Update settings in <app config folder>/updates.json: {"auto": true|false, "url": "<feed>"}.
/// "auto" off stops the automatic checks (the manual check always works); "url" (or the TEKNIK_UPDATE_URL
/// environment variable) replaces the feed in tauri.conf.json, so a fork or a self-builder can use their own.
mod prefs {
    use std::path::PathBuf;
    use tauri::{AppHandle, Manager, Runtime};

    fn file<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
        app.path().app_config_dir().ok().map(|d| d.join("updates.json"))
    }

    fn read<R: Runtime>(app: &AppHandle<R>) -> serde_json::Value {
        file(app)
            .and_then(|f| std::fs::read_to_string(f).ok())
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .filter(|v| v.is_object())
            .unwrap_or_else(|| serde_json::json!({}))
    }

    /// Automatic checks are on unless the user turned them off.
    pub fn auto_check<R: Runtime>(app: &AppHandle<R>) -> bool {
        read(app).get("auto").and_then(|v| v.as_bool()).unwrap_or(true)
    }

    pub fn set_auto_check<R: Runtime>(app: &AppHandle<R>, on: bool) -> Result<(), String> {
        let mut v = read(app);
        v["auto"] = serde_json::Value::Bool(on);
        let f = file(app).ok_or_else(|| "no settings folder".to_string())?;
        if let Some(dir) = f.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&f, serde_json::to_string_pretty(&v).unwrap_or_default()).map_err(|e| e.to_string())
    }

    /// The update feed: TEKNIK_UPDATE_URL, else "url" in updates.json, else None (the feed in tauri.conf.json).
    pub fn feed_url<R: Runtime>(app: &AppHandle<R>) -> Option<tauri::Url> {
        std::env::var("TEKNIK_UPDATE_URL")
            .ok()
            .or_else(|| read(app).get("url").and_then(|v| v.as_str()).map(|s| s.to_string()))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .and_then(|s| s.parse::<tauri::Url>().ok())
    }
}

/// Updates from releases/latest/download/latest-code.json (or the feed in prefs), signed with the updater key in
/// tauri.conf.json (same scheme as the Teknik app and Teknik Core). Checks 30 s after start, then once a day,
/// unless automatic checks are off. Always asks before installing.
mod updates {
    use tauri::{AppHandle, Runtime};
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    use tauri_plugin_updater::UpdaterExt;

    async fn ask<R: Runtime>(app: &AppHandle<R>, title: &str, text: String, ok: &str, cancel: Option<&str>) -> bool {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let buttons = match cancel {
            Some(c) => MessageDialogButtons::OkCancelCustom(ok.to_string(), c.to_string()),
            None => MessageDialogButtons::OkCustom(ok.to_string()),
        };
        app.dialog().message(text).title(title).kind(MessageDialogKind::Info).buttons(buttons).show(move |yes| {
            let _ = tx.send(yes);
        });
        rx.await.unwrap_or(false)
    }

    pub async fn check<R: Runtime>(app: &AppHandle<R>, manual: bool) {
        let updater = match super::prefs::feed_url(app) {
            Some(url) => app.updater_builder().endpoints(vec![url]).and_then(|b| b.build()),
            None => app.updater(),
        };
        let update = match updater {
            Ok(u) => u.check().await,
            Err(e) => Err(e),
        };
        match update {
            Ok(Some(update)) => {
                let text = format!(
                    "Teknik Code {} is available (you have {}).\n\nInstall it now? Save your work first: Teknik Code restarts.",
                    update.version,
                    app.package_info().version
                );
                if !ask(app, "Update available", text, "Install and restart", Some("Later")).await {
                    return;
                }
                match update.download_and_install(|_, _| {}, || {}).await {
                    Ok(()) => app.restart(),
                    Err(e) => {
                        ask(app, "Update failed", format!("The update could not be installed: {e}"), "OK", None).await;
                    }
                }
            }
            Ok(None) => {
                if manual {
                    ask(app, "No updates", format!("You have the latest Teknik Code ({}).", app.package_info().version), "OK", None).await;
                }
            }
            Err(e) => {
                if manual {
                    ask(app, "Update check failed", format!("Could not check for updates: {e}"), "OK", None).await;
                }
            }
        }
    }
}

#[tauri::command]
async fn check_updates(app: AppHandle) -> Result<(), String> {
    updates::check(&app, true).await;
    Ok(())
}

#[tauri::command]
fn get_auto_updates(app: AppHandle) -> bool {
    prefs::auto_check(&app)
}

#[tauri::command]
fn set_auto_updates(app: AppHandle, enabled: bool) -> Result<(), String> {
    prefs::set_auto_check(&app, enabled)
}

/* ------------------------------ app ------------------------------ */

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Ptys::default())
        .manage(Lsps::default())
        .invoke_handler(tauri::generate_handler![
            list_dir, read_file, write_file, create_file, create_dir, rename_path, remove_path, search,
            pty_spawn, pty_write, pty_resize, pty_kill, lsp_start, lsp_send, lsp_stop, git_run, check_updates,
            get_auto_updates, set_auto_updates, farewell::code_credentials_get, farewell::code_credentials_set,
            farewell::code_credentials_clear, farewell::code_host_name, farewell::farewell_info, farewell::farewell_handoff,
            farewell::farewell_dismiss, farewell::farewell_open_download
        ])
        .setup(|app| {
            // Built here (not in tauri.conf.json) so the page knows it is the farewell build and shows the banner.
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
                .title("Teknik Code")
                .inner_size(1360.0, 860.0)
                .min_inner_size(720.0, 480.0)
                .disable_drag_drop_handler()
                .initialization_script(farewell::INIT_SCRIPT)
                .build()?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                loop {
                    if prefs::auto_check(&handle) {
                        updates::check(&handle, false).await;
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(24 * 60 * 60)).await;
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Teknik Code");
}
