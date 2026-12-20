//! Language-server bridge for the Code view. Moved from editor/src-tauri with the same command names and
//! arguments. New: each server belongs to the Code window that started it, its events are addressed to that
//! window, and the server is stopped when that window closes.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child as ProcChild, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State, Webview};

use super::{err, IdOnly};

struct LspProc {
    owner: String,
    child: ProcChild,
    stdin: ChildStdin,
}

#[derive(Default)]
pub struct Lsps {
    next: AtomicU32,
    map: Mutex<HashMap<u32, LspProc>>,
}

impl Lsps {
    /// Stop every language server the window `label` started.
    pub fn stop_owned_by(&self, label: &str) {
        if let Ok(mut map) = self.map.lock() {
            let ids: Vec<u32> = map.iter().filter(|(_, p)| p.owner == label).map(|(id, _)| *id).collect();
            for id in ids {
                if let Some(mut p) = map.remove(&id) {
                    let _ = p.child.kill();
                    let _ = p.child.wait();
                }
            }
        }
    }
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
pub fn lsp_start(app: AppHandle, webview: Webview, lsps: State<'_, Lsps>, command: String, args: Vec<String>, cwd: Option<String>) -> Result<u32, String> {
    let owner = webview.label().to_string();
    let spawned = lsp_command(&command, &args, &cwd).spawn();
    // npm installs language servers as .cmd shims on Windows
    #[cfg(windows)]
    let spawned = spawned.or_else(|_| lsp_command(&format!("{}.cmd", command), &args, &cwd).spawn());
    let mut child = spawned.map_err(|e| format!("could not start {}: {}", command, e))?;
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let id = lsps.next.fetch_add(1, Ordering::SeqCst) + 1;
    lsps.map.lock().map_err(err)?.insert(id, LspProc { owner: owner.clone(), child, stdin });

    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            // headers
            let mut len: Option<usize> = None;
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        let _ = app.emit_to(owner.as_str(), "lsp-exit", IdOnly { id });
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
                let _ = app.emit_to(owner.as_str(), "lsp-exit", IdOnly { id });
                return;
            }
            let message = String::from_utf8_lossy(&body).into_owned();
            let _ = app.emit_to(owner.as_str(), "lsp-message", LspMessage { id, message });
        }
    });
    Ok(id)
}

#[tauri::command]
pub fn lsp_send(lsps: State<'_, Lsps>, id: u32, message: String) -> Result<(), String> {
    let mut map = lsps.map.lock().map_err(err)?;
    let p = map.get_mut(&id).ok_or("language server is not running")?;
    let frame = format!("Content-Length: {}\r\n\r\n{}", message.as_bytes().len(), message);
    p.stdin.write_all(frame.as_bytes()).map_err(err)?;
    p.stdin.flush().map_err(err)
}

#[tauri::command]
pub fn lsp_stop(lsps: State<'_, Lsps>, id: u32) -> Result<(), String> {
    if let Some(mut p) = lsps.map.lock().map_err(err)?.remove(&id) {
        let _ = p.child.kill();
        let _ = p.child.wait();
    }
    Ok(())
}
