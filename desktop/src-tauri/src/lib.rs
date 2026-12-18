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
                let reload = MenuItemBuilder::with_id("reload", "Reload")
                    .accelerator("CmdOrCtrl+R")
                    .build(app)?;
                let teknik = SubmenuBuilder::new(app, "Teknik")
                    .item(&change)
                    .item(&reload)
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
                app.on_menu_event(|app, event| {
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
