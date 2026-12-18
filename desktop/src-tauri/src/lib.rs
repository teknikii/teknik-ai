//! Teknik native shell. The window opens a small bundled start page (connect.html) that
//! remembers which Teknik Core to use and then loads that core's own web app in the window.
//! Running the app from the core's origin keeps the session cookie, images and streaming
//! working exactly as in a browser, with no CORS issues.
use tauri::{WebviewUrl, WebviewWindowBuilder};

#[cfg(desktop)]
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder},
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
                let reload = MenuItemBuilder::with_id("reload", "Reload")
                    .accelerator("CmdOrCtrl+R")
                    .build(app)?;
                let teknik = SubmenuBuilder::new(app, "Teknik")
                    .item(&change)
                    .item(&reload)
                    .item(&updates)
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

                // Check for updates shortly after start, then once a day.
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(20)).await;
                    loop {
                        updates::check(&handle, false).await;
                        tokio::time::sleep(std::time::Duration::from_secs(24 * 60 * 60)).await;
                    }
                });
                app.on_menu_event(|app, event| {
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

/// Desktop auto-update from https://github.com/teknikii/teknik-ai/releases/latest/download/latest.json.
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
        let update = match app.updater() {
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
