//! System notifications (tauri-plugin-notification). Off until the owner turns them on in Settings > Desktop.
//!
//! A page names only the kind, a short body and where a click should go; the title comes from the kind, so a page
//! cannot make a notification look like it came from anything but Teknik. Nothing shows while the main window has
//! focus (the owner is already looking), and a burst is cut down to a few per minute.
//!
//! On macOS the system asks for permission the first time a notification is sent: turning the setting on sends
//! one ("Notifications are on") so the question comes right away, while the owner is in Settings.
use std::collections::VecDeque;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

pub const MAX_BODY: usize = 180;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A Hands-on (or Crew) approval is waiting.
    Approval,
    /// A long reply finished while the window was in the background.
    Reply,
    /// A live or coding session needs an answer.
    Session,
    /// A model download finished.
    Download,
}

impl Kind {
    pub fn parse(s: &str) -> Option<Kind> {
        match s {
            "approval" => Some(Kind::Approval),
            "reply" => Some(Kind::Reply),
            "session" | "live" => Some(Kind::Session),
            "download" => Some(Kind::Download),
            _ => None,
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Kind::Approval => "Teknik needs your approval",
            Kind::Reply => "Teknik finished answering",
            Kind::Session => "A session needs your answer",
            Kind::Download => "Download finished",
        }
    }
}

/// One line of plain text: control characters become spaces, runs of spaces collapse, cut to `max` characters.
pub fn clean(s: &str, max: usize) -> String {
    let mut out = String::new();
    let mut space = false;
    for c in s.chars() {
        let c = if c.is_control() { ' ' } else { c };
        if c == ' ' {
            if !space && !out.is_empty() {
                out.push(' ');
            }
            space = true;
            continue;
        }
        space = false;
        out.push(c);
    }
    let out = out.trim_end().to_string();
    cut(&out, max)
}

/// Text that keeps its line breaks (a Quick ask answer): other control characters are dropped.
pub fn clean_text(s: &str, max: usize) -> String {
    let t: String = s.chars().filter(|c| *c == '\n' || *c == '\t' || !c.is_control()).collect();
    cut(&t, max)
}

fn cut(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut t: String = s.chars().take(max.saturating_sub(3)).collect();
    t.push_str("...");
    t
}

/// At most `per_minute` notifications in any minute.
pub fn allowed(sent: &mut VecDeque<Instant>, now: Instant, per_minute: usize) -> bool {
    while sent.front().map_or(false, |t| now.duration_since(*t) > Duration::from_secs(60)) {
        sent.pop_front();
    }
    if sent.len() >= per_minute {
        return false;
    }
    sent.push_back(now);
    true
}

#[derive(Default)]
struct Sent {
    times: VecDeque<Instant>,
    /// Notification id -> where a click goes (the most recent 50).
    targets: VecDeque<(i32, Option<String>)>,
}

static SENT: Mutex<Option<Sent>> = Mutex::new(None);
static NEXT_ID: AtomicI32 = AtomicI32::new(1);

/// Registers the click handler (once, at setup).
pub fn setup(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.notification().on_action(move |a| {
        if a.action_id() != "tap" {
            return;
        }
        let id = a.notification().map(|n| n.id());
        let target = {
            let guard = SENT.lock().unwrap();
            guard.as_ref().and_then(|s| match id {
                Some(id) => s.targets.iter().find(|(i, _)| *i == id).map(|(_, t)| t.clone()),
                None => s.targets.back().map(|(_, t)| t.clone()),
            })
        };
        let h = handle.clone();
        let _ = handle.run_on_main_thread(move || match target.flatten() {
            Some(t) => super::open_target(&h, &t),
            None => super::show_main(&h),
        });
    });
}

fn main_focused(app: &AppHandle) -> bool {
    app.get_webview_window("main").and_then(|w| w.is_focused().ok()).unwrap_or(false)
}

/// Shows a notification when the setting is on and the main window is not in front.
pub fn show(app: &AppHandle, kind: Kind, body: &str, target: Option<String>) {
    if !super::read(app).notifications || main_focused(app) {
        return;
    }
    send(app, kind.title(), body, target);
}

fn send(app: &AppHandle, title: &str, body: &str, target: Option<String>) {
    let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
    {
        let mut guard = SENT.lock().unwrap();
        let s = guard.get_or_insert_with(Sent::default);
        if !allowed(&mut s.times, Instant::now(), 6) {
            return;
        }
        s.targets.push_back((id, target));
        while s.targets.len() > 50 {
            s.targets.pop_front();
        }
    }
    let mut b = app.notification().builder().id(id).title(title);
    if !body.is_empty() {
        b = b.body(body);
    }
    if let Err(e) = b.show() {
        eprintln!("Teknik: could not show a notification: {e}");
    }
}

/// The setting was just turned on: one notification now, so a system that asks for permission asks right away.
pub fn turned_on(app: &AppHandle) {
    let _ = app.notification().request_permission();
    send(app, "Notifications are on", "Teknik will tell you here when something needs you.", None);
}

/// From the This computer pages (bundled origin, `os_notify`): a model download finished.
#[tauri::command]
pub fn os_notify(app: AppHandle, kind: String, body: String) {
    if Kind::parse(&kind) == Some(Kind::Download) {
        show(&app, Kind::Download, &clean(&body, MAX_BODY), Some("computer/models".into()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_have_fixed_titles() {
        assert_eq!(Kind::parse("approval").map(Kind::title), Some("Teknik needs your approval"));
        assert_eq!(Kind::parse("live"), Some(Kind::Session));
        assert_eq!(Kind::parse("Approval"), None);
        assert_eq!(Kind::parse(""), None);
    }

    #[test]
    fn text_is_cleaned_and_cut() {
        assert_eq!(clean("  a\n\nb\tc\u{1b}[31m ", 50), "a b c [31m");
        assert_eq!(clean(&"x".repeat(300), 10), "xxxxxxx...");
        assert_eq!(clean_text("line 1\nline 2\u{7}", 100), "line 1\nline 2");
        assert_eq!(cut("abc", 3), "abc");
    }

    #[test]
    fn bursts_are_limited() {
        let mut q = VecDeque::new();
        let t0 = Instant::now();
        for _ in 0..6 {
            assert!(allowed(&mut q, t0, 6));
        }
        assert!(!allowed(&mut q, t0 + Duration::from_secs(30), 6));
        assert!(allowed(&mut q, t0 + Duration::from_secs(61), 6), "a minute later there is room again");
    }
}
