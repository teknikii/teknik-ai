//! The one updater for the whole app (chat and Code windows). Desktop updates come from the feed in
//! tauri.conf.json (the project's releases/latest/download/latest.json), or the feed in prefs. Updates are signed
//! with the Teknik updater key (public key in tauri.conf.json); the user is always asked before anything is
//! downloaded or installed.
//!
//! The Code view's Settings > Updates uses the commands below (same names as in the old editor app). They read
//! and write the same updates.json as the menu's "Check for updates automatically" item, and keep it in step.
use tauri::menu::CheckMenuItem;
use tauri::{AppHandle, Manager, Runtime, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;

use crate::prefs;

/// The menu's "Check for updates automatically" item, so a change made in the Code view shows in the menu.
pub struct AutoUpdatesItem(pub CheckMenuItem<Wry>);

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
    let updater = match prefs::feed_url(app) {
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
            let code_open = app.webview_windows().keys().any(|l| l.starts_with(crate::code::LABEL_PREFIX));
            let text = format!(
                "Teknik {} is available (you have {}).{}\n\nInstall it now? {}Teknik restarts when it is done.",
                update.version,
                current,
                if notes.trim().is_empty() { String::new() } else { format!("\n\n{}", notes.trim()) },
                if code_open { "Save your work in open Code windows first: " } else { "" }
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

#[tauri::command]
pub async fn check_updates(app: AppHandle) -> Result<(), String> {
    check(&app, true).await;
    Ok(())
}

#[tauri::command]
pub fn get_auto_updates(app: AppHandle) -> bool {
    prefs::auto_check(&app)
}

#[tauri::command]
pub fn set_auto_updates(app: AppHandle, enabled: bool) -> Result<(), String> {
    prefs::set_auto_check(&app, enabled)?;
    if let Some(item) = app.try_state::<AutoUpdatesItem>() {
        let _ = item.0.set_checked(enabled);
    }
    Ok(())
}
