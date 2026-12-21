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
    let list: Vec<RecentRemote> = v.get("data").cloned().and_then(|d| serde_json::from_value(d).ok()).unwrap_or_default();
    // Files written before 0.10.4 can hold one folder twice (`~` and `~/`, `host` and `ssh://host:22`): keep the newest.
    let mut out: Vec<RecentRemote> = Vec::new();
    for r in list {
        if !out.iter().any(|o| same(&o.target, &o.path, &r.target, &r.path)) {
            out.push(r);
        }
    }
    out.truncate(MAX_RECENT);
    out
}

/// The same folder on the same computer: the target written with or without `ssh://` or the default port 22, the
/// host in any case, the path with or without a trailing separator. Another user or port is another entry.
pub fn same(a_target: &str, a_path: &str, b_target: &str, b_path: &str) -> bool {
    target_key(a_target) == target_key(b_target) && crate::code::same_folder(a_path, b_path)
}

fn target_key(t: &str) -> String {
    let t = t.strip_prefix("ssh://").unwrap_or(t);
    let t = t.strip_suffix(":22").unwrap_or(t);
    // Host names are not case sensitive; user names are.
    match t.rsplit_once('@') {
        Some((user, host)) => format!("{}@{}", user, host.to_ascii_lowercase()),
        None => t.to_ascii_lowercase(),
    }
}

pub fn to_text(list: &[RecentRemote]) -> String {
    serde_json::to_string_pretty(&json!({ "version": 1, "data": list })).unwrap_or_default()
}

pub fn push(mut list: Vec<RecentRemote>, target: &str, path: &str, now: String) -> Vec<RecentRemote> {
    list.retain(|r| !same(&r.target, &r.path, target, path));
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
    fn one_folder_once() {
        // The Projects list showed "~ 138.2.231.201, ssh" twice: the same folder written two ways.
        let mut l = push(Vec::new(), "me@203.0.113.7", "~", "t1".into());
        l = push(l, "me@203.0.113.7", "~/", "t2".into());
        l = push(l, "ssh://me@203.0.113.7:22", "~", "t3".into());
        l = push(l, "me@203.0.113.7", "~", "t4".into());
        assert_eq!(l.len(), 1);
        // Host names in any case are one host; user names are case sensitive.
        assert!(same("me@VPS.example.net", "~", "me@vps.example.net", "~/"));
        assert!(!same("Me@vps.example.net", "~", "me@vps.example.net", "~"));
        assert_eq!(l[0].opened_at, "t4");
        // Another user or another port is another place.
        l = push(l, "other@203.0.113.7", "~", "t5".into());
        l = push(l, "me@203.0.113.7:2222", "~", "t6".into());
        assert_eq!(l.len(), 3);
        // A file that already holds both forms is read as one entry, the newest.
        let text = r#"{"version":1,"data":[{"target":"me@vps","path":"~/","opened_at":"b"},{"target":"me@vps","path":"~","opened_at":"a"}]}"#;
        let got = parse(text);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].opened_at, "b");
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
