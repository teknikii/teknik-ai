//! Teknik native shell. The window opens a small bundled start page (connect.html) that
//! remembers which Teknik Core to use and then loads that core's own web app in the window.
//! Running the app from the core's origin keeps the session cookie, images and streaming
//! working exactly as in a browser, with no CORS issues.
//!
//! Desktop builds also hold the Code view (`code`, moved from editor/src-tauri) and "This computer" (`core_here`).
//! Both open in the main window, in place of the chat (WP-U1: one window); a folder gets a `code-*` window of its own
//! only when the person asks for one. Their commands run only for their own bundled page: the capabilities grant
//! them to the main and `code-*` windows for bundled pages only (never a remote URL), and the invoke gate below
//! checks every call against the calling page (`native::command_allowed`). A remote Teknik Core page shown in the
//! main window, and the bundled chat, can call no app command at all.
use tauri::{WebviewUrl, WebviewWindowBuilder};

#[cfg(desktop)]
mod core_here; // Teknik Core on this computer: pack, runtime, tray, autostart (src/core_here/mod.rs)

#[cfg(desktop)]
mod code;
#[cfg(desktop)]
mod migrate; // one-time import from the old Teknik Code and Teknik Core apps (WP-D7)
mod native; // window.teknikNative v2 and the main window's __native/* navigation handler (WP-D3)
#[cfg(desktop)]
mod os; // native OS features: notifications, Quick ask shortcut, Open in Teknik, badge, jump list (WP-U2b)
#[cfg(desktop)]
mod prefs;
#[cfg(desktop)]
mod remote; // remote folders over the system ssh in the Code view (contract section 33, WP-R3b)
#[cfg(desktop)]
mod updates;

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

/// The invoke gate: every app command is checked against the page that calls it (native::command_allowed) before
/// it runs. A refused call gets an error and runs nothing.
#[cfg(desktop)]
fn gate<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke: tauri::ipc::Invoke<R>| {
        let webview = invoke.message.webview();
        let allowed = webview
            .url()
            .map_or(false, |u| native::command_allowed(invoke.message.command(), webview.label(), &u));
        if !allowed {
            invoke.resolver.reject("This page cannot use that.");
            return true;
        }
        handler(invoke)
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();

    // A second launch focuses the running window instead of opening another one.
    #[cfg(desktop)]
    {
        // `--code <dir>` (from `teknik code --desktop`) opens a Code window for that folder instead.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if os::on_args(app, &args, std::path::Path::new(&cwd)) {
                return; // --attach, --new-chat, --quick-ask, --open-code, --computer (src/os/shell.rs)
            }
            if let Some(dir) = code::code_arg(&args, std::path::Path::new(&cwd)) {
                code::open_window(app, &dir);
                return;
            }
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }));
        // Auto-update: used from Rust only; remote pages never get updater or dialog access.
        builder = builder
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_dialog::init());
        builder = core_here::register(builder);
        builder = os::register(builder);
        // Code view commands. Keep this list in sync with COMMANDS in build.rs and capabilities/code.json.
        builder = builder
            .manage(code::pty::Ptys::default())
            .manage(code::lsp::Lsps::default())
            .manage(code::agent::Agents::default())
            .manage(remote::Remotes::default())
            .invoke_handler(gate(tauri::generate_handler![
                code::fs::list_dir,
                code::fs::read_file,
                code::fs::write_file,
                code::fs::create_file,
                code::fs::create_dir,
                code::fs::rename_path,
                code::fs::remove_path,
                code::search::search,
                code::pty::pty_spawn,
                code::pty::pty_write,
                code::pty::pty_resize,
                code::pty::pty_kill,
                code::lsp::lsp_start,
                code::lsp::lsp_send,
                code::lsp::lsp_stop,
                code::git::git_run,
                code::agent::agent_opencode_find,
                code::agent::agent_opencode_plan,
                code::agent::agent_opencode_install,
                code::agent::agent_start,
                code::agent::agent_stop,
                code::agent::agent_log,
                code::credentials::code_credentials_get,
                code::credentials::code_credentials_set,
                code::credentials::code_credentials_clear,
                code::credentials::code_host_name,
                code::code_open_folder,
                remote::remote_connect,
                remote::remote_call,
                remote::remote_disconnect,
                remote::remote_pty_spawn,
                remote::remote_recent,
                remote::remote_install,
                remote::code_open_remote,
                remote::remote_askpass_answer,
                remote::remote_key_status,
                remote::remote_key_create,
                remote::remote_key_install,
                updates::check_updates,
                updates::get_auto_updates,
                updates::set_auto_updates,
                core_here::core_here_status,
                core_here::core_here_enable,
                core_here::core_here_disable,
                core_here::core_here_info,
                core_here::core_here_log,
                core_here::core_here_engine,
                core_here::core_here_open_teknik,
                core_here::core_here_get_autostart,
                core_here::core_here_set_autostart,
                os::quick::os_quick_send,
                os::quick::os_quick_continue,
                os::quick::os_quick_hide,
                os::notify::os_notify,
            ]))
            .on_window_event(|window, event| {
                if let tauri::WindowEvent::Destroyed = event {
                    code::on_window_destroyed(window.app_handle(), window.label());
                }
            });
    }

    builder
        .setup(|app| {
            #[cfg(desktop)]
            migrate::run(app.handle()); // before any window: recent folders, sign-in, Core folder (once)
            // The shim (with the real version, features and recent folder names) and the __native/* handler:
            // pages ask for native actions by navigating, never by IPC (contracts section 28).
            let main = native::main_window(app.handle(), WebviewWindowBuilder::new(app, "main", WebviewUrl::App("connect.html".into())))
                .title("Teknik")
                .inner_size(1200.0, 800.0)
                .min_inner_size(380.0, 600.0)
                .build()?;
            native::attach(&main);

            #[cfg(desktop)]
            {
                let change = MenuItemBuilder::with_id("change-server", "Change server...").build(app)?;
                let updates = MenuItemBuilder::with_id("check-updates", "Check for updates...").build(app)?;
                let auto_updates = CheckMenuItemBuilder::with_id("auto-updates", "Check for updates automatically")
                    .checked(prefs::auto_check(app.handle()))
                    .build(app)?;
                let open_folder = MenuItemBuilder::with_id("open-folder", "Open folder...")
                    .accelerator("CmdOrCtrl+Shift+O")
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
                let file = SubmenuBuilder::new(app, "File").item(&open_folder).build()?;
                let edit = SubmenuBuilder::new(app, "Edit")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;
                let menu = MenuBuilder::new(app).items(&[&teknik, &file, &edit]).build()?;
                app.set_menu(menu)?;
                app.manage(updates::AutoUpdatesItem(auto_updates.clone()));

                // First launch with `--code <dir>`: open that folder too (the user typed it, so no picker).
                if let Ok(cwd) = std::env::current_dir() {
                    let args: Vec<String> = std::env::args().collect();
                    if let Some(dir) = code::code_arg(&args, &cwd) {
                        code::open_window(app.handle(), &dir);
                    }
                }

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
                    if event.id().as_ref() == "open-folder" {
                        code::pick_and_open(app, None);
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
                core_here::setup(app.handle());
                os::setup(app.handle());
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Teknik");
}
