//! Remote folders in the Code view, like VS Code Remote-SSH (contract section 33, remote plan R3).
//!
//! A remote Code window (label `code-<hash of "ssh:" + target + "\n" + path>`, URL
//! `code/index.html?remote=<target>&folder=<path>`) runs `ssh -T ... -- <target> "<teknik> remote --stdio"` and talks
//! JSON-RPC to that helper for files, search, git and language servers. The terminal is a local PTY running
//! `ssh -t`. ssh's own questions (password, key passphrase, an unknown host key) come to the window through the
//! `teknik-askpass` program (`askpass.rs`); nothing is saved, and a host key is trusted only when the person says so. The AI, its key and every prompt stay in the window: nothing here sends them, and the only
//! methods that reach ssh are the file, search, git and language-server ones listed in `METHODS`.
//!
//! Everything is owned by the window that started it: events go to that window, and closing it ends its ssh.
pub mod askpass;
pub mod askpass_wire;
pub mod explain;
pub mod keys;
pub mod recent;
pub mod rpc;
pub mod ssh;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::CommandBuilder;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Webview};

use crate::code::{self, pty::Ptys};
use rpc::{CallError, Client, Closed, Event};
use ssh::Target;

/// The helper methods a Code window may call. Nothing else crosses ssh.
pub const METHODS: &[&str] = &[
    "hello",
    "fs.listDir",
    "fs.readFile",
    "fs.writeFile",
    "fs.createFile",
    "fs.createDir",
    "fs.rename",
    "fs.remove",
    "search",
    "git.run",
    "lsp.start",
    "lsp.send",
    "lsp.stop",
    "shutdown",
];

/// How long `remote_connect` waits for ssh and the helper's `hello`, not counting time spent on a question
/// (password, host key) in the window.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a question waits for the person before it is cancelled.
const ASK_TIMEOUT: Duration = Duration::from_secs(10 * 60);

struct Conn {
    gen: u64,
    target: Target,
    client: Arc<Client>,
    /// The running `search` request, cancelled when the window starts another one.
    search: Arc<Mutex<Option<u64>>>,
    /// Answers ssh's questions while this connection lives.
    _askpass: Option<askpass::Session>,
}

/// A question shown in a window, waiting for `remote_askpass_answer`.
struct Ask {
    owner: String,
    tx: SyncSender<Option<String>>,
}

#[derive(Default)]
pub struct Remotes {
    gen: AtomicU64,
    map: Mutex<HashMap<String, Conn>>,
    ask_next: AtomicU64,
    asks: Mutex<HashMap<u64, Ask>>,
}

/// Questions in flight and the last time one was answered, so the connect timeout does not run while the person
/// types a password.
#[derive(Default)]
pub struct Activity {
    pending: AtomicUsize,
    last: Mutex<Option<Instant>>,
}

impl Activity {
    fn idle_since(&self, start: Instant) -> Duration {
        if self.pending.load(Ordering::SeqCst) > 0 {
            return Duration::ZERO;
        }
        let from = self.last.lock().ok().and_then(|l| *l).unwrap_or(start).max(start);
        from.elapsed()
    }
}

/// The handler for one ssh run: each question becomes a `remote-askpass {id, kind, prompt, host}` event to `owner`,
/// answered by `remote_askpass_answer` from that same window (or cancelled after 10 minutes). Then
/// `remote-askpass-done {id}` closes the question there.
fn window_handler<R: Runtime>(app: AppHandle<R>, owner: String, host: String, activity: Arc<Activity>) -> askpass::Handler {
    Arc::new(move |p: askpass::Prompt| {
        let remotes = app.try_state::<Remotes>()?;
        let id = remotes.ask_next.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = sync_channel(1);
        remotes.asks.lock().ok()?.insert(id, Ask { owner: owner.clone(), tx });
        activity.pending.fetch_add(1, Ordering::SeqCst);
        let _ = app.emit_to(owner.as_str(), "remote-askpass", json!({ "id": id, "kind": p.kind.as_str(), "prompt": p.text, "host": host }));
        let got = match rx.recv_timeout(ASK_TIMEOUT) {
            Ok(a) => a,
            Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => None,
        };
        if let Ok(mut a) = remotes.asks.lock() {
            a.remove(&id);
        }
        if let Ok(mut l) = activity.last.lock() {
            *l = Some(Instant::now());
        }
        activity.pending.fetch_sub(1, Ordering::SeqCst);
        let _ = app.emit_to(owner.as_str(), "remote-askpass-done", json!({ "id": id }));
        got
    })
}

/// An askpass session for a run started by `owner`, or None when the askpass program is missing (then ssh runs in
/// BatchMode and fails with a message instead of asking).
fn ask_session<R: Runtime>(app: &AppHandle<R>, owner: &str, host: &str, activity: Arc<Activity>) -> Option<askpass::Session> {
    let helper = askpass::helper_path()?;
    askpass::Session::start(helper, window_handler(app.clone(), owner.to_string(), host.to_string(), activity)).ok()
}

/// The window's answer to a question (`answer` null: cancel). Only the window that was asked can answer.
#[tauri::command]
pub fn remote_askpass_answer(webview: Webview, remotes: State<'_, Remotes>, id: u64, answer: Option<String>) -> Result<(), String> {
    let mut asks = remotes.asks.lock().map_err(code::err)?;
    match asks.get(&id) {
        Some(a) if a.owner == webview.label() => {}
        _ => return Err("this question is no longer open".into()),
    }
    let a = asks.remove(&id).ok_or("this question is no longer open")?;
    let _ = a.tx.try_send(answer);
    Ok(())
}

impl Remotes {
    fn take(&self, owner: &str) -> Option<Conn> {
        self.map.lock().ok().and_then(|mut m| m.remove(owner))
    }
    fn get(&self, owner: &str) -> Option<(Target, Arc<Client>, Arc<Mutex<Option<u64>>>)> {
        self.map.lock().ok()?.get(owner).map(|c| (c.target.clone(), c.client.clone(), c.search.clone()))
    }
}

/// A Code window closed: end its ssh (the helper sees stdin close and stops its language servers).
pub fn close_owned_by<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if let Some(r) = app.try_state::<Remotes>() {
        if let Some(c) = r.take(label) {
            c.client.close();
        }
    }
}

/// Why `remote_connect` failed, for the window to explain (and to offer the install when `kind` is
/// `missing_helper`).
#[derive(Debug, Serialize)]
pub struct ConnectError {
    /// `bad_target`, `ssh`, `missing_helper`, `protocol`, `timeout`, `closed`
    pub kind: &'static str,
    pub message: String,
    pub host: String,
    pub log: Vec<String>,
    /// A local `teknik` exists, so the window can offer "Install teknik on <host>".
    pub can_install: bool,
    /// What to run by hand otherwise.
    pub install_command: String,
    /// The target as typed (for "Set up an SSH key" and the install).
    pub target: String,
    /// With kind `ssh`: `host_key_changed`, `host_key`, `auth_key`, `auth`, `unreachable`, `askpass` (`explain.rs`).
    pub reason: Option<&'static str>,
    /// An SSH key would help: the window offers "Set up an SSH key".
    pub key_help: bool,
}

fn conn_err(kind: &'static str, message: String, t: Option<&Target>, log: Vec<String>) -> ConnectError {
    let display = t.map(|t| t.display.clone()).unwrap_or_default();
    let reason = if kind == "ssh" { t.and_then(|t| explain::explain(&log, &t.host, &t.display)).map(|r| r.0) } else { None };
    ConnectError {
        kind,
        message,
        host: t.map(|t| t.host.clone()).unwrap_or_default(),
        log,
        can_install: local_teknik().is_some(),
        install_command: format!("teknik remote install {display}"),
        target: display,
        reason,
        key_help: reason.is_some_and(explain::key_helps),
    }
}

/// What a closed connection means, from ssh's exit code and whether the helper ever answered.
pub fn classify(c: &Closed, host: &str) -> (&'static str, String) {
    if let Some(p) = &c.protocol {
        return ("protocol", p.clone());
    }
    if c.exit_code == Some(255) {
        if let Some((_, msg)) = explain::explain(&c.log, host, host) {
            return ("ssh", msg);
        }
        let last = c.log.iter().rev().find(|l| !l.trim().is_empty()).cloned().unwrap_or_default();
        let msg = if last.is_empty() { format!("ssh could not connect to {host}.") } else { format!("ssh could not connect to {host}: {last}") };
        return ("ssh", format!("{msg} Check that `ssh {host}` works in a terminal."));
    }
    if !c.started {
        return ("missing_helper", format!("Teknik is not installed on {host}, or it is too old for remote folders."));
    }
    ("closed", format!("The connection to {host} closed."))
}

/// The `remote` part of the window's own address, checked. A window opened for a local folder has none, so it
/// cannot reach any host; a remote window can reach only the host it was opened for.
fn window_target<R: Runtime>(webview: &Webview<R>) -> Result<Target, String> {
    let label = webview.label();
    let url = webview.url().map_err(code::err)?;
    if !(label.starts_with(code::LABEL_PREFIX) || label == "main") || crate::native::page_kind(&url) != crate::native::Page::Code {
        return Err("only the Code view can open remote folders".into());
    }
    let remote = url.query_pairs().find(|(k, _)| k == "remote").map(|(_, v)| v.into_owned()).ok_or("this window is not a remote folder")?;
    ssh::target(&remote)
}

/// Key setup runs from the Code view only (a local or remote folder, or its welcome page), like `window_target`.
fn code_view<R: Runtime>(webview: &Webview<R>) -> Result<(), String> {
    let label = webview.label();
    let url = webview.url().map_err(code::err)?;
    if !(label.starts_with(code::LABEL_PREFIX) || label == "main") || crate::native::page_kind(&url) != crate::native::Page::Code {
        return Err("only the Code view can set up SSH keys".into());
    }
    Ok(())
}

/// Open the helper for this window. Returns `{hello, target, host}`.
#[tauri::command]
pub async fn remote_connect(app: AppHandle, webview: Webview, remotes: State<'_, Remotes>, target: String) -> Result<Value, ConnectError> {
    let owner = webview.label().to_string();
    let t = ssh::target(&target).map_err(|e| conn_err("bad_target", e, None, vec![]))?;
    let own = window_target(&webview).map_err(|e| conn_err("bad_target", e, Some(&t), vec![]))?;
    if own != t {
        return Err(conn_err("bad_target", format!("this window is for {}, not {}", own.display, t.display), Some(&t), vec![]));
    }
    if let Some(old) = remotes.take(&owner) {
        old.client.kill();
    }
    let gen = remotes.gen.fetch_add(1, Ordering::SeqCst) + 1;
    let ready = Arc::new(AtomicBool::new(false));
    let closed_info: Arc<Mutex<Option<Closed>>> = Arc::new(Mutex::new(None));
    let activity = Arc::new(Activity::default());

    // ssh's questions come to this window; without the askpass program, BatchMode (fail with a message).
    let session = ask_session(&app, &owner, &t.display, activity.clone());
    let mut cmd = std::process::Command::new(ssh::ssh_bin());
    cmd.args(ssh::rpc_args(&t, ssh::ensure_control_dir().as_deref(), session.is_none()));
    if let Some(s) = &session {
        s.apply(&mut cmd);
    }
    let on_event = {
        let app = app.clone();
        let owner = owner.clone();
        let ready = ready.clone();
        let closed_info = closed_info.clone();
        let host = t.host.clone();
        move |e: Event| match e {
            Event::Notification { method, params } => {
                let name = match method.as_str() {
                    "lsp.message" => "remote-lsp-message",
                    "lsp.exit" => "remote-lsp-exit",
                    _ => return,
                };
                let _ = app.emit_to(owner.as_str(), name, params);
            }
            Event::Closed(c) => {
                if let Some(r) = app.try_state::<Remotes>() {
                    if let Ok(mut m) = r.map.lock() {
                        if m.get(&owner).is_some_and(|x| x.gen == gen) {
                            m.remove(&owner);
                        }
                    }
                }
                if ready.load(Ordering::SeqCst) {
                    let (_, reason) = classify(&c, &host);
                    let _ = app.emit_to(owner.as_str(), "remote-closed", json!({ "reason": reason, "log": c.log }));
                }
                if let Ok(mut slot) = closed_info.lock() {
                    *slot = Some(c);
                }
            }
        }
    };
    let client = Client::spawn(cmd, on_event).map_err(|e| conn_err("ssh", e, Some(&t), vec![]))?;
    if let Ok(mut m) = remotes.map.lock() {
        m.insert(owner.clone(), Conn { gen, target: t.clone(), client: client.clone(), search: Arc::new(Mutex::new(None)), _askpass: session });
    }

    let params = json!({ "client": "teknik-desktop", "version": app.package_info().version.to_string(), "protocol": 1 });
    let c2 = client.clone();
    let hello = tauri::async_runtime::spawn_blocking(move || wait_hello(&c2, &params, &activity))
        .await
        .map_err(|e| conn_err("closed", e.to_string(), Some(&t), vec![]))?;
    let fail = |kind: &'static str, msg: String, log: Vec<String>| {
        if let Some(c) = remotes.take(&owner) {
            if c.gen == gen {
                c.client.kill();
            } else if let Ok(mut m) = remotes.map.lock() {
                m.insert(owner.clone(), c); // a newer connection: put it back
            }
        }
        conn_err(kind, msg, Some(&t), log)
    };
    match hello {
        Ok(v) if v.get("protocol").and_then(Value::as_u64).unwrap_or(0) >= 1 => {
            ready.store(true, Ordering::SeqCst);
            Ok(json!({ "hello": v, "target": t.display, "host": t.host }))
        }
        Ok(_) => Err(fail("protocol", format!("Teknik on {} speaks another remote protocol. Update it there.", t.host), client.log())),
        Err(CallError::Rpc(e)) if e.code == -32601 => Err(fail("missing_helper", format!("Teknik on {} is too old for remote folders.", t.host), client.log())),
        Err(CallError::Rpc(e)) => Err(fail("protocol", e.message, client.log())),
        Err(CallError::Timeout) => Err(fail("timeout", format!("{} did not answer within {} seconds.", t.host, CONNECT_TIMEOUT.as_secs()), client.log())),
        Err(CallError::Io(e)) => Err(fail("closed", e, client.log())),
        Err(CallError::Closed) => {
            // ssh ended: wait for its exit code and last messages.
            let slot = closed_info.clone();
            let info = tauri::async_runtime::spawn_blocking(move || {
                for _ in 0..400 {
                    if let Some(c) = slot.lock().ok().and_then(|s| s.clone()) {
                        return Some(c);
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                None
            })
            .await
            .ok()
            .flatten();
            match info {
                Some(c) => {
                    let (kind, msg) = classify(&c, &t.host);
                    Err(fail(kind, msg, c.log))
                }
                None => Err(fail("closed", format!("The connection to {} closed.", t.host), client.log())),
            }
        }
    }
}

/// `hello`, timing out after `CONNECT_TIMEOUT` without an answer and without a question open in the window.
fn wait_hello(client: &Client, params: &Value, activity: &Activity) -> Result<Value, CallError> {
    let start = Instant::now();
    let (_, rx) = client.send("hello", params)?;
    loop {
        match rx.recv_timeout(Duration::from_millis(250)) {
            Ok(r) => return r,
            Err(RecvTimeoutError::Disconnected) => return Err(CallError::Closed),
            Err(RecvTimeoutError::Timeout) => {
                if activity.idle_since(start) > CONNECT_TIMEOUT {
                    return Err(CallError::Timeout);
                }
            }
        }
    }
}

/// One helper call for this window's connection. Errors are the helper's own messages (the same strings the local
/// Code commands return).
#[tauri::command]
pub async fn remote_call(webview: Webview, remotes: State<'_, Remotes>, method: String, params: Option<Value>) -> Result<Value, String> {
    if !METHODS.contains(&method.as_str()) {
        return Err(format!("{method} is not available on a remote folder"));
    }
    let params = params.unwrap_or_else(|| json!({}));
    if method == "git.run" {
        // The helper checks again; refusing here keeps a bad call off the wire.
        let args: Vec<String> = params.get("args").cloned().and_then(|a| serde_json::from_value(a).ok()).ok_or("no git command")?;
        code::git::git_check_args(&args)?;
    }
    let (target, client, search) = remotes.get(webview.label()).ok_or("not connected to the remote; reopen the folder")?;
    if method == "search" {
        let prev = search.lock().ok().and_then(|mut s| s.take());
        if let Some(id) = prev {
            let _ = client.notify("$/cancel", &json!({ "id": id }));
        }
    }
    let (id, rx) = client.send(&method, &params).map_err(|e| call_err(e, &target))?;
    if method == "search" {
        if let Ok(mut s) = search.lock() {
            *s = Some(id);
        }
    }
    let got = tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or(Err(CallError::Closed))).await.map_err(code::err)?;
    if method == "search" {
        if let Ok(mut s) = search.lock() {
            if *s == Some(id) {
                *s = None;
            }
        }
    }
    got.map_err(|e| call_err(e, &target))
}

fn call_err(e: CallError, t: &Target) -> String {
    match e {
        CallError::Rpc(e) => e.message,
        CallError::Closed => format!("the connection to {} closed", t.host),
        CallError::Timeout => format!("{} did not answer", t.host),
        CallError::Io(e) => e,
    }
}

/// End this window's connection.
#[tauri::command]
pub fn remote_disconnect(webview: Webview, remotes: State<'_, Remotes>) {
    if let Some(c) = remotes.take(webview.label()) {
        c.client.close();
    }
}

/// A terminal in the remote folder: a local PTY running `ssh -t ... "cd '<cwd>' && exec \"${SHELL:-sh}\" -l"`.
/// Uses the usual `pty-data` / `pty-exit` events and `pty_write`, `pty_resize`, `pty_kill`.
#[tauri::command]
pub fn remote_pty_spawn(app: AppHandle, webview: Webview, ptys: State<'_, Ptys>, cwd: Option<String>, cols: u16, rows: u16) -> Result<u32, String> {
    let t = window_target(&webview)?;
    let cwd = match cwd.filter(|c| !c.trim().is_empty()) {
        Some(c) => ssh::check_path(&c)?,
        None => "~".into(),
    };
    let mut cmd = CommandBuilder::new(ssh::ssh_bin());
    cmd.args(ssh::pty_args(&t, ssh::ensure_control_dir().as_deref(), &cwd));
    code::pty::spawn_with(app, webview.label().to_string(), &ptys, cmd, cols, rows)
}

/// The recent remote folders, newest first.
#[tauri::command]
pub fn remote_recent(app: AppHandle) -> Vec<recent::RecentRemote> {
    recent::list(&app)
}

/// Open a folder on a remote in the Code view (in the main window, or a window of its own when `new_window`). `target` may carry the path (`me@vps:/srv/app`) when
/// `folder` is empty.
#[tauri::command]
pub fn code_open_remote(app: AppHandle, target: String, folder: Option<String>, new_window: Option<bool>) -> Result<(), String> {
    let (t, in_target) = ssh::parse(target.trim())?;
    let folder = match folder.map(|f| f.trim().to_string()).filter(|f| !f.is_empty()).or(in_target) {
        Some(f) => ssh::check_path(&f)?,
        None => "~".into(),
    };
    recent::remember(&app, &t.display, &folder);
    code::open_remote_window(&app, &t.display, &t.host, &folder, new_window.unwrap_or(false));
    Ok(())
}

/// A `teknik` on this computer, which can install itself on the remote (`teknik remote install`, contract
/// section 32). None: the window shows the command instead.
pub fn local_teknik() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["teknik.cmd", "teknik.exe"] } else { &["teknik"] };
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
        dirs.push(PathBuf::from(home).join(".local").join("bin"));
    }
    dirs.into_iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| p.is_file())
}

/// "Install teknik on <host>": runs the local `teknik remote install <target> --yes --json`. Only after the user
/// pressed the install button in the window (never on its own). Returns its JSON result.
#[tauri::command]
pub async fn remote_install(app: AppHandle, webview: Webview, target: String) -> Result<Value, String> {
    let own = window_target(&webview)?;
    let t = ssh::target(&target)?;
    if own != t {
        return Err(format!("this window is for {}, not {}", own.display, t.display));
    }
    let bin = local_teknik().ok_or_else(|| format!("There is no teknik command on this computer. Run teknik remote install {} in a terminal.", t.display))?;
    // The CLI's ssh asks through this window too (it drops BatchMode when SSH_ASKPASS_REQUIRE=force is set).
    let session = ask_session(&app, webview.label(), &t.display, Arc::new(Activity::default()));
    let mut c = std::process::Command::new(bin);
    c.args(["remote", "install", t.display.as_str(), "--yes", "--json"]);
    if let Some(s) = &session {
        s.apply(&mut c);
    }
    let out = tauri::async_runtime::spawn_blocking(move || run_capture(c)).await.map_err(code::err)?.map_err(|e| format!("could not run teknik: {e}"))?;
    drop(session);
    let stdout = out.stdout;
    if !out.ok {
        let last = out.stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("teknik remote install failed");
        return Err(last.trim().to_string());
    }
    let v = stdout.lines().rev().find_map(|l| serde_json::from_str::<Value>(l.trim()).ok()).unwrap_or(json!({ "installed": true }));
    Ok(v)
}

/// A finished command's output.
pub struct Captured {
    pub ok: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Run `cmd` with stdin closed and stdout/stderr captured, without a console window. Done when it exits and its
/// stdout closes: ssh's ControlPersist master keeps the stderr pipe open in the background, so waiting for stderr's
/// end would hang until that master exits.
pub fn run_capture(mut cmd: std::process::Command) -> std::io::Result<Captured> {
    use std::io::Read;
    use std::process::Stdio;
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn()?;
    let mut out = child.stdout.take().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::Other, "no stdout"))?;
    let mut err = child.stderr.take().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::Other, "no stderr"))?;
    let err_buf: Arc<Mutex<Vec<u8>>> = Arc::default();
    let eb = err_buf.clone();
    std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        while let Ok(n) = err.read(&mut chunk) {
            if n == 0 {
                break;
            }
            if let Ok(mut b) = eb.lock() {
                if b.len() < 256 * 1024 {
                    b.extend_from_slice(&chunk[..n]);
                }
            }
        }
    });
    let mut stdout = Vec::new();
    let _ = out.read_to_end(&mut stdout);
    let status = child.wait()?;
    std::thread::sleep(Duration::from_millis(100)); // the last stderr bytes
    let stderr = err_buf.lock().map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    Ok(Captured { ok: status.success(), code: status.code(), stdout: String::from_utf8_lossy(&stdout).into_owned(), stderr })
}

/// "user@computer" for a new key's comment (letters, digits, `.-_` only).
fn key_comment() -> String {
    let clean = |s: String| s.trim().chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')).take(60).collect::<String>();
    let user = clean(std::env::var("USER").or_else(|_| std::env::var("USERNAME")).unwrap_or_default());
    let host = clean(
        std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .ok()
            .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
            .unwrap_or_default(),
    );
    match (user.is_empty(), host.is_empty()) {
        (false, false) => format!("{user}@{host}"),
        (false, true) => user,
        (true, false) => format!("teknik@{host}"),
        (true, true) => "teknik".into(),
    }
}

fn ssh_dir() -> Result<PathBuf, String> {
    keys::ssh_dir().ok_or_else(|| "Teknik could not find your home folder".to_string())
}

/// The public keys on this computer (`~/.ssh/*.pub` only) and where a new one would go.
#[tauri::command]
pub fn remote_key_status(webview: Webview) -> Result<Value, String> {
    code_view(&webview)?;
    let dir = ssh_dir()?;
    let default = dir.join(keys::DEFAULT_KEY);
    Ok(json!({
        "keys": keys::find_keys(&dir),
        "default_path": default.display().to_string(),
        // ssh-keygen never overwrites; neither does Teknik.
        "can_create": !default.exists() && !dir.join(format!("{}.pub", keys::DEFAULT_KEY)).exists(),
        "askpass": askpass::helper_path().is_some(),
    }))
}

/// Make `~/.ssh/id_ed25519` with the system ssh-keygen. A passphrase, when given, reaches ssh-keygen through the
/// askpass program (never on a command line) and is not kept. Never replaces an existing file.
#[tauri::command]
pub async fn remote_key_create(webview: Webview, passphrase: Option<String>) -> Result<keys::KeyInfo, String> {
    code_view(&webview)?;
    let dir = ssh_dir()?;
    let path = dir.join(keys::DEFAULT_KEY);
    let pubp = dir.join(format!("{}.pub", keys::DEFAULT_KEY));
    if path.exists() || pubp.exists() {
        return Err(format!("{} already exists. Teknik never replaces a key; use the one you have.", path.display()));
    }
    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        }
    }
    let pass = passphrase.unwrap_or_default();
    let empty = pass.is_empty();
    let mut cmd = std::process::Command::new(keys::keygen_bin());
    cmd.args(keys::keygen_args(&path, &key_comment(), empty));
    let session = if empty {
        None
    } else {
        let helper = askpass::helper_path().ok_or("Teknik's password helper (teknik-askpass) is missing, so a passphrase cannot be set here. Run ssh-keygen in a terminal instead.")?;
        // Only ssh-keygen's own passphrase questions get the passphrase; nothing else is answered.
        let handler: askpass::Handler = Arc::new(move |p: askpass::Prompt| (p.kind == askpass::Kind::Passphrase).then(|| pass.clone()));
        let s = askpass::Session::start(helper, handler).map_err(code::err)?;
        s.apply(&mut cmd);
        Some(s)
    };
    let out = tauri::async_runtime::spawn_blocking(move || run_capture(cmd))
        .await
        .map_err(code::err)?
        .map_err(|e| format!("could not run ssh-keygen: {e}. Install the OpenSSH client."))?;
    drop(session);
    if !out.ok {
        let last = out.stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("ssh-keygen failed").trim().to_string();
        return Err(format!("ssh-keygen could not make the key: {last}"));
    }
    keys::find_keys(&dir).into_iter().find(|k| k.path == path.display().to_string()).ok_or_else(|| "ssh-keygen finished but the new key is not there".into())
}

/// Put a public key from `~/.ssh` on `target`: `ssh-copy-id` when it is here, else one `sh -c` over the system ssh.
/// ssh asks for the password (and an unknown host key) in this window. Returns `{added, already, method, key}`.
#[tauri::command]
pub async fn remote_key_install(app: AppHandle, webview: Webview, target: String, pub_path: String) -> Result<Value, String> {
    code_view(&webview)?;
    let t = ssh::target(&target)?;
    let dir = ssh_dir()?;
    let key = keys::find_keys(&dir).into_iter().find(|k| k.pub_path == pub_path).ok_or("Pick one of the public keys in ~/.ssh.")?;
    let session = ask_session(&app, webview.label(), &t.display, Arc::new(Activity::default())).ok_or_else(|| {
        format!("Teknik's password helper (teknik-askpass) is missing, so it cannot ask for the password of {}. Run `teknik remote key-setup {}` in a terminal instead.", t.host, t.display)
    })?;
    let control = ssh::ensure_control_dir();
    let (mut cmd, method) = match keys::copy_id_bin(&t) {
        Some(bin) => {
            let mut c = std::process::Command::new(bin);
            c.args(keys::copy_id_args(&t, control.as_deref(), Path::new(&key.pub_path)));
            (c, "ssh-copy-id")
        }
        None => {
            let mut c = std::process::Command::new(ssh::ssh_bin());
            c.args(keys::install_ssh_args(&t, control.as_deref(), &key.public_key));
            (c, "ssh")
        }
    };
    session.apply(&mut cmd);
    let out = tauri::async_runtime::spawn_blocking(move || run_capture(cmd)).await.map_err(code::err)?.map_err(|e| format!("could not run {method}: {e}"))?;
    drop(session);
    if !out.ok {
        let log: Vec<String> = out.stderr.lines().map(str::to_string).filter(|l| !l.trim().is_empty()).collect();
        if let Some((_, msg)) = explain::explain(&log, &t.host, &t.display) {
            return Err(msg);
        }
        let last = log.last().cloned().unwrap_or_else(|| format!("{method} exited with {:?}", out.code));
        return Err(format!("Could not add the key on {}: {last}", t.host));
    }
    let already = out.stdout.contains(keys::PRESENT) || out.stderr.contains("already exist");
    Ok(json!({ "added": !already, "already": already, "method": method, "key": key.pub_path }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn closed(started: bool, code: Option<i32>, log: &[&str]) -> Closed {
        Closed { started, exit_code: code, protocol: None, log: log.iter().map(|s| s.to_string()).collect() }
    }

    #[test]
    fn closed_connections_are_explained() {
        let (k, m) = classify(&closed(false, Some(255), &["me@vps: Permission denied (publickey)."]), "vps");
        assert_eq!(k, "ssh");
        assert!(m.contains("SSH key"), "suggests setting up a key: {m}");
        let (k, m) = classify(&closed(false, Some(255), &["kex_exchange_identification: read: Connection reset by peer", "weird: something new"]), "vps");
        assert_eq!(k, "ssh");
        assert!(m.contains("Could not reach vps"), "{m}");
        let (_, m) = classify(&closed(false, Some(255), &["something nobody has seen"]), "vps");
        assert!(m.contains("something nobody has seen"), "unknown messages are shown as they are: {m}");
        assert_eq!(classify(&closed(false, Some(255), &["Host key verification failed."]), "vps").0, "ssh");
        assert_eq!(classify(&closed(false, Some(127), &["sh: teknik: not found"]), "vps").0, "missing_helper");
        assert_eq!(classify(&closed(false, Some(0), &[]), "vps").0, "missing_helper", "no sentinel: no helper");
        assert_eq!(classify(&closed(true, Some(0), &[]), "vps").0, "closed");
        let mut p = closed(true, None, &[]);
        p.protocol = Some("bad".into());
        assert_eq!(classify(&p, "vps"), ("protocol", "bad".to_string()));
    }

    #[test]
    fn only_file_search_git_and_lsp_methods_cross_ssh() {
        for m in METHODS {
            assert!(
                *m == "hello" || *m == "search" || *m == "shutdown" || m.starts_with("fs.") || m.starts_with("git.") || m.starts_with("lsp."),
                "{m}"
            );
        }
        assert!(!METHODS.contains(&"pty.spawn"), "terminals are not over RPC in protocol 1");
    }

    #[test]
    fn connect_errors_carry_the_reason_and_the_key_offer() {
        let t = ssh::target("me@vps").unwrap();
        let e = conn_err("ssh", "m".into(), Some(&t), vec!["me@vps: Permission denied (publickey).".into()]);
        assert_eq!((e.reason, e.key_help, e.target.as_str()), (Some("auth_key"), true, "me@vps"));
        let e = conn_err("ssh", "m".into(), Some(&t), vec!["@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @".into(), "Host key verification failed.".into()]);
        assert_eq!((e.reason, e.key_help), (Some("host_key_changed"), false));
        let e = conn_err("missing_helper", "m".into(), Some(&t), vec!["me@vps: Permission denied (publickey).".into()]);
        assert_eq!(e.reason, None, "reasons are for ssh failures only");
    }

    #[test]
    fn the_connect_timeout_waits_while_a_question_is_open() {
        let a = Activity::default();
        let start = Instant::now();
        std::thread::sleep(Duration::from_millis(30));
        assert!(a.idle_since(start) >= Duration::from_millis(30), "idle since the start");
        a.pending.fetch_add(1, Ordering::SeqCst);
        assert_eq!(a.idle_since(start), Duration::ZERO);
        a.pending.fetch_sub(1, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(30));
        *a.last.lock().unwrap() = Some(Instant::now());
        assert!(a.idle_since(start) < Duration::from_millis(30), "answering restarts the clock");
    }

    #[test]
    fn capture_finishes_when_stdout_closes_even_if_stderr_stays_open() {
        // Like ssh's ControlPersist master: a background process keeps stderr open after the command exits.
        if cfg!(windows) || !Path::new("/bin/sh").exists() {
            return;
        }
        let mut c = std::process::Command::new("/bin/sh");
        c.arg("-c").arg("echo out; echo err >&2; (sleep 5 >/dev/null </dev/null &) ; exit 3");
        let t = Instant::now();
        let r = run_capture(c).unwrap();
        assert!(t.elapsed() < Duration::from_secs(4), "did not wait for the background stderr holder");
        assert_eq!((r.ok, r.code, r.stdout.trim(), r.stderr.trim()), (false, Some(3), "out", "err"));
    }
}
