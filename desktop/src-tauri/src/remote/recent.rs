//! Recent remote folders: `<app config dir>/code-remotes.json` `{"version":1,"data":[{target, path, opened_at}]}`,
//! newest first, at most 10 (contract section 33). Full targets stay in Rust and in Code windows; the chat side's
//! `teknikNative` does not see them.
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime};

pub const MAX_RECENT: usize = 10;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecentRemote {
    pub target: String,
    pub path: String,
    pub opened_at: String,
}

fn file<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("code-remotes.json"))
}

/// The list from the file's text. Anything unreadable (or another version) is an empty list.
pub fn parse(text: &str) -> Vec<RecentRemote> {
    let Ok(v) = serde_json::from_str::<Value>(text) else { return Vec::new() };
    if v.get("version").and_then(Value::as_u64) != Some(1) {
        return Vec::new();
    }
    let mut list: Vec<RecentRemote> = v.get("data").cloned().and_then(|d| serde_json::from_value(d).ok()).unwrap_or_default();
    list.truncate(MAX_RECENT);
    list
}

pub fn to_text(list: &[RecentRemote]) -> String {
    serde_json::to_string_pretty(&json!({ "version": 1, "data": list })).unwrap_or_default()
}

pub fn push(mut list: Vec<RecentRemote>, target: &str, path: &str, now: String) -> Vec<RecentRemote> {
    list.retain(|r| !(r.target == target && r.path == path));
    list.insert(0, RecentRemote { target: target.into(), path: path.into(), opened_at: now });
    list.truncate(MAX_RECENT);
    list
}

pub fn list<R: Runtime>(app: &AppHandle<R>) -> Vec<RecentRemote> {
    file(app).and_then(|f| std::fs::read_to_string(f).ok()).map(|t| parse(&t)).unwrap_or_default()
}

pub fn remember<R: Runtime>(app: &AppHandle<R>, target: &str, path: &str) {
    let Some(f) = file(app) else { return };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let next = push(list(app), target, path, crate::code::iso_utc(now));
    if let Some(dir) = f.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(&f, to_text(&next));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newest_first_unique_and_capped() {
        let mut l = Vec::new();
        for i in 0..13 {
            l = push(l, "me@vps", &format!("/srv/{i}"), format!("t{i}"));
        }
        assert_eq!(l.len(), MAX_RECENT);
        assert_eq!(l[0].path, "/srv/12");
        l = push(l, "me@vps", "/srv/7", "again".into());
        assert_eq!(l.len(), MAX_RECENT);
        assert_eq!(l[0], RecentRemote { target: "me@vps".into(), path: "/srv/7".into(), opened_at: "again".into() });
        assert_eq!(l.iter().filter(|r| r.path == "/srv/7").count(), 1);
        // The same path on another host is another entry.
        l = push(l, "other", "/srv/7", "x".into());
        assert_eq!(l.iter().filter(|r| r.path == "/srv/7").count(), 2);
    }

    #[test]
    fn file_format_round_trip() {
        let l = push(Vec::new(), "me@vps:2222", "~/site", "2026-12-20T13:05:09Z".into());
        let text = to_text(&l);
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v, json!({"version": 1, "data": [{"target": "me@vps:2222", "path": "~/site", "opened_at": "2026-12-20T13:05:09Z"}]}));
        assert_eq!(parse(&text), l);
        assert!(parse("").is_empty());
        assert!(parse("[]").is_empty());
        assert!(parse(r#"{"version":2,"data":[]}"#).is_empty());
        let many = (0..20).map(|i| RecentRemote { target: "h".into(), path: format!("/{i}"), opened_at: "t".into() }).collect::<Vec<_>>();
        assert_eq!(parse(&to_text(&many)).len(), MAX_RECENT);
    }
}
