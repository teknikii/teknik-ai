//! Quick ask: a small always-on-top window (bundled `quick/index.html`, label `quick`, capabilities/quick.json),
//! opened by the global shortcut, the jump list, the launcher action or `teknik --quick-ask`. Esc hides it.
//!
//! It answers with whatever the main window uses (a Teknik Core or the owner's own AI) by handing the question to
//! the main window's page: the page starts a new chat, sends it, and reports progress back through
//! `__native/os/quick?id=&state=&conv=&text=`. Only reports for the question asked last are passed on, so a page
//! cannot write into the window at other times. "Continue in Teknik" shows that chat in the main window.
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

pub const LABEL: &str = "quick";
pub const MAX_QUESTION: usize = 8000;
pub const MAX_ANSWER: usize = 12000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Report {
    /// The page took the question and made a chat.
    Started,
    /// Part of the answer so far.
    Answering,
    Done,
    Error,
}

impl Report {
    pub fn parse(s: &str) -> Option<Report> {
        match s {
            "started" => Some(Report::Started),
            "answering" => Some(Report::Answering),
            "done" => Some(Report::Done),
            "error" => Some(Report::Error),
            _ => None,
        }
    }
    fn word(self) -> &'static str {
        match self {
            Report::Started => "started",
            Report::Answering => "answering",
            Report::Done => "done",
            Report::Error => "error",
        }
    }
}

/// Ids look like `q<number>`.
pub fn valid_id(s: &str) -> bool {
    s.len() >= 2 && s.len() <= 21 && s.starts_with('q') && s[1..].bytes().all(|b| b.is_ascii_digit())
}

struct Ask {
    id: String,
    conv: Option<String>,
    #[allow(dead_code)]
    at: Instant,
}

#[derive(Default)]
pub struct QuickState {
    current: Mutex<Option<Ask>>,
    seq: AtomicU64,
}

/// Opens Quick ask, or hides it when it is already in front.
pub fn toggle(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
            let _ = w.hide();
            return;
        }
    }
    show(app);
}

/// Opens (or focuses) Quick ask.
pub fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        let _ = w.emit("teknik-quick-shown", ());
        return;
    }
    // Built off the callback that asked (a shortcut or single-instance callback can deadlock on Windows).
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let built = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("quick/index.html".into()))
            .title("Quick ask - Teknik")
            .inner_size(640.0, 300.0)
            .min_inner_size(420.0, 180.0)
            .always_on_top(true)
            .skip_taskbar(true)
            .center()
            .focused(true)
            .on_navigation(|url| crate::code::is_local(url))
            .build();
        match built {
            Ok(w) => {
                let _ = w.set_focus();
            }
            Err(e) => eprintln!("Teknik: could not open Quick ask: {e}"),
        }
    });
}

fn emit(app: &AppHandle, payload: serde_json::Value) {
    let _ = app.emit_to(LABEL, "teknik-quick", payload);
}

/// A report from the main window's page.
pub fn on_report(app: &AppHandle, id: &str, state: Report, conv: Option<String>, text: &str) {
    let Some(qs) = app.try_state::<QuickState>() else { return };
    let mut cur = qs.current.lock().unwrap();
    let Some(ask) = cur.as_mut().filter(|a| a.id == id) else { return };
    if conv.is_some() {
        ask.conv = conv.clone();
    }
    if state != Report::Answering {
        super::drop_kind(app, "quick"); // taken (or failed): never hand it to another page
    }
    drop(cur);
    emit(app, json!({ "id": id, "state": state.word(), "conv": conv, "text": text }));
}

/// Quick ask window: send a question. Returns its id; progress arrives as `teknik-quick` events.
#[tauri::command]
pub fn os_quick_send(app: AppHandle, text: String) -> Result<String, String> {
    let text = super::notify::clean_text(text.trim(), MAX_QUESTION);
    if text.is_empty() {
        return Err("Type a question first.".into());
    }
    let Some(main) = app.get_webview_window("main") else {
        return Err("Teknik's main window is closed. Open Teknik and try again.".into());
    };
    // Going back to the chat by itself would end the Code view's terminals, so the person does it.
    if !super::main_on_chat(&main) {
        return Err("Quick ask works while Teknik shows a chat. Go back to the chat in Teknik and try again.".into());
    }
    let qs = app.state::<QuickState>();
    let id = format!("q{}", qs.seq.fetch_add(1, Ordering::SeqCst) + 1);
    *qs.current.lock().unwrap() = Some(Ask { id: id.clone(), conv: None, at: Instant::now() });
    super::drop_kind(&app, "quick");
    super::queue(&app, "quick", json!({ "id": id, "text": text }));
    Ok(id)
}

/// "Continue in Teknik": the main window shows the chat (or just comes to the front), Quick ask hides.
#[tauri::command]
pub fn os_quick_continue(app: AppHandle) {
    let conv = app.state::<QuickState>().current.lock().unwrap().as_ref().and_then(|a| a.conv.clone());
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.hide();
    }
    match conv.filter(|c| super::valid_id_part(c)) {
        Some(c) => super::open_target(&app, &format!("c/{c}")),
        None => super::show_main(&app),
    }
}

/// Esc or Close: hide the window and forget a question no page has taken yet.
#[tauri::command]
pub fn os_quick_hide(app: AppHandle) {
    super::drop_kind(&app, "quick");
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.hide();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_reports() {
        assert!(valid_id("q1") && valid_id("q12345"));
        for bad in ["", "q", "1", "qa", "q1 ", "Q1", "q-1"] {
            assert!(!valid_id(bad), "{bad}");
        }
        assert_eq!(Report::parse("done"), Some(Report::Done));
        assert_eq!(Report::parse("Done"), None);
        for r in [Report::Started, Report::Answering, Report::Done, Report::Error] {
            assert_eq!(Report::parse(r.word()), Some(r));
        }
    }
}
