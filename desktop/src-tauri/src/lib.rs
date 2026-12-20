//! Teknik native shell. The window opens a small bundled start page (connect.html) that
//! remembers which Teknik Core to use and then loads that core's own web app in the window.
//! Running the app from the core's origin keeps the session cookie, images and streaming
//! working exactly as in a browser, with no CORS issues.
use tauri::{WebviewUrl, WebviewWindowBuilder};

#[cfg(desktop)] mod core_here; // Core pack (WP-D6a); runtime, tray, autostart come with WP-D6b

#[cfg(desktop)]
use tauri::{
    menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, SubmenuBuilder},
    Manager,
};

/// Origin of the bundled files (Windows and Android use http://tauri.localhost by default).
#[cfg(desktop)]
const LOCAL_BASE: &str = if cfg!(windows) {
    "http://tauri.localhost/"
} else {
    "tauri://localhost/"
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();

    // A second launch focuses the running window instead of opening another one.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }));
        // Auto-update: used from Rust only; remote pages never get updater or dialog access.
        builder = builder
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_dialog::init());
    }

    builder
        .setup(|app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("connect.html".into()))
                .title("Teknik")
                .inner_size(1200.0, 800.0)
                .min_inner_size(380.0, 600.0)
                .initialization_script(include_str!("../../shim/teknik-native.js"))
                .build()?;

            #[cfg(desktop)]
            {
                let change = MenuItemBuilder::with_id("change-server", "Change server...").build(app)?;
                let updates = MenuItemBuilder::with_id("check-updates", "Check for updates...").build(app)?;
                let auto_updates = CheckMenuItemBuilder::with_id("auto-updates", "Check for updates automatically")
                    .checked(prefs::auto_check(app.handle()))
                    .build(app)?;
                let reload = MenuItemBuilder::with_id("reload", "Reload")
                    .accelerator("CmdOrCtrl+R")
                    .build(app)?;
                let teknik = SubmenuBuilder::new(app, "Teknik")
                    .item(&change)
                    .item(&reload)
                    .item(&updates)
                    .item(&auto_updates)
                    .separator()
                    .quit()
                    .build()?;
                let edit = SubmenuBuilder::new(app, "Edit")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;
                let menu = MenuBuilder::new(app).items(&[&teknik, &edit]).build()?;
                app.set_menu(menu)?;

                // Check for updates shortly after start, then once a day, unless the user turned automatic
                // checks off (Teknik menu). The setting is read before every check.
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(20)).await;
                    loop {
                        if prefs::auto_check(&handle) {
                            updates::check(&handle, false).await;
                        }
                        tokio::time::sleep(std::time::Duration::from_secs(24 * 60 * 60)).await;
                    }
                });
                app.on_menu_event(move |app, event| {
                    if event.id().as_ref() == "auto-updates" {
                        let on = auto_updates.is_checked().unwrap_or(true);
                        let _ = prefs::set_auto_check(app, on);
                        return;
                    }
                    if event.id().as_ref() == "check-updates" {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move { updates::check(&handle, true).await });
                        return;
                    }
                    let Some(w) = app.get_webview_window("main") else { return };
                    match event.id().as_ref() {
                        "change-server" => {
                            if let Ok(url) = format!("{LOCAL_BASE}connect.html?change=1").parse::<tauri::Url>() {
                                let _ = w.navigate(url);
                            }
                        }
                        "reload" => {
                            let _ = w.eval("location.reload()");
                        }
                        _ => {}
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Teknik");
}

#[cfg(desktop)]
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

/// Desktop updates from the feed in tauri.conf.json (the project's releases/latest/download/latest.json), or the
/// feed in prefs.
/// Updates are signed with the Teknik updater key (public key in tauri.conf.json); the user is
/// always asked before anything is downloaded or installed.
#[cfg(desktop)]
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
        app.dialog()
            .message(text)
            .title(title)
            .kind(MessageDialogKind::Info)
            .buttons(buttons)
            .show(move |yes| {
                let _ = tx.send(yes);
            });
        rx.await.unwrap_or(false)
    }

    /// `manual`: the user picked "Check for updates...", so also report "up to date" and errors.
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
                let current = app.package_info().version.to_string();
                let notes = update.body.clone().unwrap_or_default();
                let text = format!(
                    "Teknik {} is available (you have {}).{}\n\nInstall it now? Teknik restarts when it is done.",
                    update.version,
                    current,
                    if notes.trim().is_empty() { String::new() } else { format!("\n\n{}", notes.trim()) }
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
                    let v = app.package_info().version.to_string();
                    ask(app, "No updates", format!("You have the latest version of Teknik ({v})."), "OK", None).await;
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
