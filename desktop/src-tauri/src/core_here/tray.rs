//! The tray icon, shown only while Teknik Core on this computer is on (docs/plans/one-app.md K1). Ported from the
//! Core app's tray: status line, Open Teknik, This computer, Start/Stop/Restart AI, updates, Quit.
use std::sync::Mutex;

use tauri::{
    menu::{MenuBuilder, MenuItem, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Wry,
};

use super::runtime;

pub const ID: &str = "core-here";

/// The tray menu's status line, kept so the runtime's status events can change its text.
#[derive(Default)]
pub struct TrayState(Mutex<Option<MenuItem<Wry>>>);

/// Tray menu item ids. Distinct from every app menu id, so the app menu's handler never acts on them.
pub const ITEMS: [(&str, &str); 8] = [
    ("core-here-open", "Open Teknik"),
    ("core-here-tray-computer", "Computers and models..."),
    ("core-here-start", "Start AI"),
    ("core-here-stop", "Stop AI"),
    ("core-here-restart", "Restart AI"),
    ("core-here-restart-core", "Restart Teknik Core"),
    ("core-here-updates", "Check for updates..."),
    ("core-here-quit", "Quit Teknik"),
];

/// Shows the tray (once). Safe to call from any thread.
pub fn show(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Err(e) = build(&handle) {
            eprintln!("Teknik Core: could not show the tray icon: {e}");
        }
    });
}

/// Removes the tray. Safe to call from any thread.
pub fn hide(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        *handle.state::<TrayState>().0.lock().unwrap() = None;
        let _ = handle.remove_tray_by_id(ID);
    });
}

/// The status line and tooltip.
pub fn set_status(app: &AppHandle, text: &str) {
    if let Some(item) = app.state::<TrayState>().0.lock().unwrap().as_ref() {
        let _ = item.set_text(text);
    }
    if let Some(tray) = app.tray_by_id(ID) {
        let _ = tray.set_tooltip(Some(format!("Teknik Core: {text}")));
    }
}

fn item(app: &AppHandle, id: &str) -> tauri::Result<MenuItem<Wry>> {
    let text = ITEMS.iter().find(|(i, _)| *i == id).map(|(_, t)| *t).unwrap_or(id);
    MenuItemBuilder::with_id(id, text).build(app)
}

fn build(app: &AppHandle) -> tauri::Result<()> {
    if app.tray_by_id(ID).is_some() {
        return Ok(());
    }
    let status = MenuItemBuilder::with_id("core-here-status", "Teknik Core is starting...").enabled(false).build(app)?;
    let [open, computer, start, stop, restart, restart_core, updates, quit] = [
        item(app, ITEMS[0].0)?,
        item(app, ITEMS[1].0)?,
        item(app, ITEMS[2].0)?,
        item(app, ITEMS[3].0)?,
        item(app, ITEMS[4].0)?,
        item(app, ITEMS[5].0)?,
        item(app, ITEMS[6].0)?,
        item(app, ITEMS[7].0)?,
    ];
    let menu = MenuBuilder::new(app)
        .items(&[&status, &open, &computer])
        .separator()
        .items(&[&start, &stop, &restart, &restart_core])
        .separator()
        .items(&[&updates, &quit])
        .build()?;
    *app.state::<TrayState>().0.lock().unwrap() = Some(status);

    let mut tray = TrayIconBuilder::with_id(ID)
        .tooltip("Teknik Core")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| on_item(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                super::show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    let text = runtime::snapshot(app).status_text;
    if !text.is_empty() {
        set_status(app, &text);
    }
    Ok(())
}

/// The tray's menu handler (Tauri may hand it other menus' events too: only our ids do anything).
fn on_item(app: &AppHandle, id: &str) {
    match id {
        "core-here-open" => super::show_main(app),
        "core-here-tray-computer" => super::open_computer(app, None),
        "core-here-start" => {
            if runtime::send(app, "start").is_err() {
                runtime::turn_on(app);
            }
        }
        "core-here-stop" => {
            let _ = runtime::send(app, "stop");
        }
        "core-here-restart" => {
            let _ = runtime::send(app, "restart");
        }
        "core-here-restart-core" => runtime::restart_core(app),
        "core-here-updates" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move { crate::updates::check(&handle, true).await });
        }
        "core-here-quit" => runtime::quit_app(app),
        _ => {}
    }
}
