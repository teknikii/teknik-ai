//! Update settings in <app config folder>/updates.json: {"auto": true|false, "url": "<feed>"}.
//! "auto" off stops the automatic checks (the manual check always works); "url" (or the TEKNIK_UPDATE_URL
//! environment variable) replaces the feed in tauri.conf.json, so a fork or a self-builder can use their own.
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
