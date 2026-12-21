//! Remote folders in the Code view, like VS Code Remote-SSH (contract section 33, remote plan R3).
//!
//! A remote Code window (label `code-<hash of "ssh:" + target + "\n" + path>`, URL
//! `code/index.html?remote=<target>&folder=<path>`) runs `ssh -T -o BatchMode=yes ... -- <target> "<teknik> remote
//! --stdio"` and talks JSON-RPC to that helper for files, search, git and language servers. The terminal is a local
//! PTY running `ssh -t`. The AI, its key and every prompt stay in the window: nothing here sends them, and the only
//! methods that reach ssh are the file, search, git and language-server ones listed in `METHODS`.
//!
//! Everything is owned by the window that started it: events go to that window, and closing it ends its ssh.
pub mod recent;
pub mod rpc;
pub mod ssh;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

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

/// How long `remote_connect` waits for ssh and the helper's `hello`.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(60);

struct Conn {
    gen: u64,
    target: Target,
    client: Arc<Client>,
    /// The running `search` request, cancelled when the window starts another one.
    search: Arc<Mutex<Option<u64>>>,
}

#[derive(Default)]
pub struct Remotes {
    gen: AtomicU64,
    map: Mutex<HashMap<String, Conn>>,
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
}

fn conn_err(kind: &'static str, message: String, t: Option<&Target>, log: Vec<String>) -> ConnectError {
    let display = t.map(|t| t.display.clone()).unwrap_or_default();
    ConnectError {
        kind,
        message,
        host: t.map(|t| t.host.clone()).unwrap_or_default(),
        log,
        can_install: local_teknik().is_some(),
        install_command: format!("teknik remote install {display}"),
    }
}

/// What a closed connection means, from ssh's exit code and whether the helper ever answered.
pub fn classify(c: &Closed, host: &str) -> (&'static str, String) {
    if let Some(p) = &c.protocol {
        return ("protocol", p.clone());
    }
    if c.exit_code == Some(255) {
        let last = c.log.iter().rev().find(|l| !l.trim().is_empty()).cloned().unwrap_or_default();
        let hint = format!(
            "Check that `ssh {host}` works in a terminal without a password prompt (a key or ssh-agent), and accept the host key there once."
        );
        let msg = if last.is_empty() { format!("ssh could not connect to {host}. {hint}") } else { format!("ssh could not connect to {host}: {last}. {hint}") };
        return ("ssh", msg);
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

    let mut cmd = std::process::Command::new(ssh::ssh_bin());
    cmd.args(ssh::rpc_args(&t, ssh::ensure_control_dir().as_deref()));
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
        m.insert(owner.clone(), Conn { gen, target: t.clone(), client: client.clone(), search: Arc::new(Mutex::new(None)) });
    }

    let params = json!({ "client": "teknik-desktop", "version": app.package_info().version.to_string(), "protocol": 1 });
    let c2 = client.clone();
    let hello = tauri::async_runtime::spawn_blocking(move || c2.call("hello", &params, Some(CONNECT_TIMEOUT)))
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
pub async fn remote_install(webview: Webview, target: String) -> Result<Value, String> {
    let own = window_target(&webview)?;
    let t = ssh::target(&target)?;
    if own != t {
        return Err(format!("this window is for {}, not {}", own.display, t.display));
    }
    let bin = local_teknik().ok_or_else(|| format!("There is no teknik command on this computer. Run teknik remote install {} in a terminal.", t.display))?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        let mut c = std::process::Command::new(bin);
        c.args(["remote", "install", t.display.as_str(), "--yes", "--json"]).stdin(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000);
        }
        c.output()
    })
    .await
    .map_err(code::err)?
    .map_err(|e| format!("could not run teknik: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let last = stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("teknik remote install failed");
        return Err(last.trim().to_string());
    }
    let v = stdout.lines().rev().find_map(|l| serde_json::from_str::<Value>(l.trim()).ok()).unwrap_or(json!({ "installed": true }));
    Ok(v)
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
        assert!(m.contains("Permission denied (publickey)"), "{m}");
        assert!(m.contains("ssh-agent"), "suggests a key or agent: {m}");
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
}
