//! Integrated terminal for the Code view. Moved from editor/src-tauri with the same command names and arguments.
//! New: each terminal belongs to the Code window that started it. Events are addressed to that window (a listener
//! with the default "any" target still sees them, and the web side filters by terminal id), and the terminal is
//! killed when that window closes (the app keeps running for chat, so nothing else would end it).
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use portable_pty::{native_pty_system, Child as PtyChild, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State, Webview};

use super::{err, IdOnly};

struct PtySession {
    owner: String,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn PtyChild + Send + Sync>,
}

#[derive(Default)]
pub struct Ptys {
    next: AtomicU32,
    map: Mutex<HashMap<u32, PtySession>>,
}

impl Ptys {
    /// Kill every terminal the window `label` started.
    pub fn kill_owned_by(&self, label: &str) {
        if let Ok(mut map) = self.map.lock() {
            let ids: Vec<u32> = map.iter().filter(|(_, s)| s.owner == label).map(|(id, _)| *id).collect();
            for id in ids {
                if let Some(mut s) = map.remove(&id) {
                    let _ = s.child.kill();
                }
            }
        }
    }
}

#[derive(Clone, Serialize)]
struct PtyData {
    id: u32,
    data: String,
}

#[tauri::command]
pub fn pty_spawn(app: AppHandle, webview: Webview, ptys: State<'_, Ptys>, cwd: Option<String>, cols: u16, rows: u16) -> Result<u32, String> {
    let mut cmd = CommandBuilder::new_default_prog();
    if let Some(dir) = cwd.filter(|d| Path::new(d).is_dir()) {
        cmd.cwd(dir);
    }
    spawn_with(app, webview.label().to_string(), &ptys, cmd, cols, rows)
}

/// Run `cmd` in a new PTY owned by the window `owner`: the local shell (`pty_spawn`) or `ssh -t` for a remote
/// folder (`remote_pty_spawn`). Output goes to that window as `pty-data`, the end as `pty-exit`.
pub(crate) fn spawn_with(app: AppHandle, owner: String, ptys: &Ptys, mut cmd: CommandBuilder, cols: u16, rows: u16) -> Result<u32, String> {
    let pair = native_pty_system()
        .openpty(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 })
        .map_err(err)?;
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    let child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;
    let id = ptys.next.fetch_add(1, Ordering::SeqCst) + 1;
    ptys.map.lock().map_err(err)?.insert(id, PtySession { owner: owner.clone(), master: pair.master, writer, child });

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
                        let _ = app.emit_to(owner.as_str(), "pty-data", PtyData { id, data: text });
                    }
                }
            }
        }
        let _ = app.emit_to(owner.as_str(), "pty-exit", IdOnly { id });
    });
    Ok(id)
}

#[tauri::command]
pub fn pty_write(ptys: State<'_, Ptys>, id: u32, data: String) -> Result<(), String> {
    let mut map = ptys.map.lock().map_err(err)?;
    let s = map.get_mut(&id).ok_or("terminal is closed")?;
    s.writer.write_all(data.as_bytes()).map_err(err)?;
    s.writer.flush().map_err(err)
}

#[tauri::command]
pub fn pty_resize(ptys: State<'_, Ptys>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let map = ptys.map.lock().map_err(err)?;
    let s = map.get(&id).ok_or("terminal is closed")?;
    s.master
        .resize(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 })
        .map_err(err)
}

#[tauri::command]
pub fn pty_kill(ptys: State<'_, Ptys>, id: u32) -> Result<(), String> {
    if let Some(mut s) = ptys.map.lock().map_err(err)?.remove(&id) {
        let _ = s.child.kill();
    }
    Ok(())
}
