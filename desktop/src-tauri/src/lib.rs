//! Teknik native shell. The window opens the bundled app (`index.html`), which remembers which Teknik Core
//! to use and then loads that core's own web app in the window, or runs on your own AI, or shows the first-run sheet
//! (RD2; the old start page connect.html is only a redirect now).
//! Running the app from the core's origin keeps the session cookie, images and streaming
//! working exactly as in a browser, with no CORS issues.
//!
//! Desktop builds also hold the Code view (`code`, moved from editor/src-tauri) and Teknik Core on this computer
//! (`core_here`, shown as This computer in the bundled app's Computers and models). Both live in the main window (WP-U1:
//! one window); a folder gets a `code-*` window of its own only when the person asks for one. Their commands run only
//! for their own bundled page: the capabilities grant them to the main and `code-*` windows for bundled pages only
//! (never a remote URL), and the invoke gate below checks every call against the calling page
//! (`native::command_allowed`). A remote Teknik Core page shown in the main window can call no app command at all.
use tauri::{WebviewUrl, WebviewWindowBuilder};

#[cfg(desktop)]
mod core_here; // Teknik Core on this computer: pack, runtime, tray, autostart (src/core_here/mod.rs)

#[cfg(desktop)]
mod code;
#[cfg(desktop)]
mod frame; // the main window's own title bar, backdrop and app menu (RD1)
#[cfg(desktop)]
mod migrate; // one-time import from the old Teknik Code and Teknik Core apps (WP-D7)
mod native; // window.teknikNative v2 and the main window's __native/* navigation handler (WP-D3)
#[cfg(mobile)]
mod vault; // the phone link key in the iOS Keychain (contracts section 46.8); Android: MainActivity.kt
#[cfg(desktop)]
mod os_theme; // the OS accent, light or dark, font, text size, reduced motion for the app's pages (RD1)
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
    menu::{CheckMenuItem, CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder},
    Manager,
};

/// The app menu (RD1). Item ids are the page's command ids (app/js/commands.js), so the menu runs the same code as
/// the palette and the keyboard; `check-updates`, `auto-updates` and `recent:<n>` are Rust's own. On macOS it is
/// the menu bar; on Windows and Linux it opens from the page's menu button (frame.rs), and the page handles the
/// shortcuts itself. Change server lives in Settings and the palette, not here.
#[cfg(desktop)]
fn app_menu(app: &tauri::App, auto_updates: &CheckMenuItem<tauri::Wry>) -> tauri::Result<frame::AppMenu> {
    let mac = cfg!(target_os = "macos");
    let item = |id: &str, text: &str, keys: Option<&str>| {
        let b = MenuItemBuilder::with_id(id, text);
        let b = match keys {
            Some(k) => b.accelerator(k),
            None => b,
        };
        b.build(app)
    };
    let updates = MenuItemBuilder::with_id("check-updates", "Check for updates...").build(app)?;
    let settings = item("settings.open", "Settings...", Some("CmdOrCtrl+,"))?;
    let mut teknik = SubmenuBuilder::new(app, "Teknik").about(None).separator().item(&settings).item(&updates).item(auto_updates);
    if mac {
        teknik = teknik.separator().services().separator().hide().hide_others().show_all();
    }
    let teknik = teknik.separator().quit().build()?;

    let recent = SubmenuBuilder::new(app, "Open recent").build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&item("conversation.new", "New conversation", Some("CmdOrCtrl+N"))?)
        .item(&item("conversation.newInProject", "New conversation in this project", Some("CmdOrCtrl+Shift+N"))?)
        .separator()
        .item(&item("project.openFolder", "Open folder...", Some("CmdOrCtrl+O"))?)
        .item(&recent)
        .separator()
        .close_window()
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .separator()
        .item(&item("edit.find", "Find in conversations...", Some("CmdOrCtrl+Shift+F"))?)
        .build()?;
    let mut view = SubmenuBuilder::new(app, "View")
        .item(&item("view.sidebar", "Show or hide the sidebar", Some("CmdOrCtrl+B"))?)
        .item(&item("palette.open", "Search everything", Some("CmdOrCtrl+K"))?)
        .item(&item("waiting.open", "Waiting for you", None)?)
        .item(&item("view.computers", "Computers and models", None)?)
        .separator()
        .item(&item("view.zoomIn", "Zoom in", Some("CmdOrCtrl+="))?)
        .item(&item("view.zoomOut", "Zoom out", Some("CmdOrCtrl+-"))?)
        .item(&item("view.zoomReset", "Actual size", Some("CmdOrCtrl+0"))?)
        .separator();
    view = if mac { view.fullscreen() } else { view.item(&item("view.fullscreen", "Full screen", Some("F11"))?) };
    let view = view.build()?;
    // Allow and Deny have no menu shortcut: Enter and Esc belong to the page (it knows when an approval waits).
    let conversation = SubmenuBuilder::new(app, "Conversation")
        .item(&item("conversation.stop", "Stop", Some("CmdOrCtrl+."))?)
        .item(&item("conversation.handsOn", "Work on a computer", Some("CmdOrCtrl+Shift+H"))?)
        .item(&item("conversation.model", "Change the model", Some("CmdOrCtrl+Shift+M"))?)
        .separator()
        .item(&item("conversation.allow", "Allow", None)?)
        .item(&item("conversation.deny", "Deny", None)?)
        .separator()
        .item(&item("conversation.copyLast", "Copy the last answer", Some("CmdOrCtrl+Shift+C"))?)
        .item(&item("conversation.export", "Export as Markdown...", None)?)
        .build()?;
    let go = SubmenuBuilder::new(app, "Go")
        .item(&item("go.back", "Back", Some(if mac { "Cmd+[" } else { "Alt+Left" }))?)
        .item(&item("go.forward", "Forward", Some(if mac { "Cmd+]" } else { "Alt+Right" }))?)
        .separator()
        .item(&item("go.conversation", "Go to a conversation...", None)?)
        .build()?;
    let mut window = SubmenuBuilder::new(app, "Window").minimize().maximize();
    if mac {
        window = window.separator().bring_all_to_front();
    }
    let window = window.build()?;
    let help = SubmenuBuilder::new(app, "Help").item(&item("help.shortcuts", "Keyboard shortcuts", Some("CmdOrCtrl+/"))?).build()?;
    let menu: Menu<tauri::Wry> =
        MenuBuilder::new(app).items(&[&teknik, &file, &edit, &view, &conversation, &go, &window, &help]).build()?;
    Ok(frame::AppMenu { menu, recent })
}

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

/// The invoke gate on iPhone and iPad: the vault commands (the phone link key) only for the bundled app and its Code
/// view, never a remote Teknik Core page. iOS only: on Android `webview.url()` can block the UI thread (wry's main
/// pipe; the v0.10.1 black screen), and Android keeps the key through MainActivity.kt instead.
#[cfg(target_os = "ios")]
fn gate_mobile<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke: tauri::ipc::Invoke<R>| {
        let webview = invoke.message.webview();
        let allowed = invoke.message.command().starts_with("vault_")
            && webview.url().map_or(false, |u| native::page_kind(&u) != native::Page::Other);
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

    // iPhone and iPad: the phone link key in the Keychain. Android answers through MainActivity.kt (no invoke here).
    #[cfg(target_os = "ios")]
    {
        builder = builder.invoke_handler(gate_mobile(tauri::generate_handler![vault::vault_put, vault::vault_get, vault::vault_delete]));
    }

    builder
        .setup(|app| {
            #[cfg(desktop)]
            migrate::run(app.handle()); // before any window: recent folders, sign-in, Core folder (once)
            // The shim (with the real version, features and recent folder names) and the __native/* handler:
            // pages ask for native actions by navigating, never by IPC (contracts section 28).
            // RD1: before main_window, which puts the frame in the shim's data.
            #[cfg(desktop)]
            {
                app.manage(os_theme::ThemeState::default());
                app.manage(frame::FrameState::default());
            }
            let builder = native::main_window(app.handle(), WebviewWindowBuilder::new(app, "main", WebviewUrl::App(native::START.into())))
                .title("Teknik")
                .inner_size(1200.0, 800.0)
                .min_inner_size(380.0, 600.0);
            // RD1: the page draws the title bar (frame.rs).
            #[cfg(desktop)]
            let builder = frame::configure(builder);
            let main = builder.build()?;
            #[cfg(desktop)]
            frame::backdrop(&main);
            native::attach(&main);

            #[cfg(desktop)]
            {
                let auto_updates = CheckMenuItemBuilder::with_id("auto-updates", "Check for updates automatically")
                    .checked(prefs::auto_check(app.handle()))
                    .build(app)?;
                let menu = app_menu(app, &auto_updates)?;
                // The menu bar on macOS only: on Windows and Linux the page's menu button opens it (frame.rs).
                #[cfg(target_os = "macos")]
                app.set_menu(menu.menu.clone())?;
                app.manage(menu);
                frame::refresh_recent(app.handle());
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
                        if let Some(main) = app.get_webview_window("main") {
                            native::sync(&main); // Settings > General shows the same setting (RD2)
                        }
                        return;
                    }
                    if event.id().as_ref() == "check-updates" {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move { updates::check(&handle, true).await });
                        return;
                    }
                    // File > Open recent: Rust's own list, by index (the page never sees the paths).
                    if let Some(i) = event.id().as_ref().strip_prefix("recent:") {
                        // RD3: the one Projects list (this computer and over SSH).
                        if let Some(p) = i.parse::<usize>().ok().and_then(|i| code::projects(app).into_iter().nth(i)) {
                            code::open_project(app, &p, false, "");
                        }
                        return;
                    }
                    // Everything else is a page command (conversation.new, view.sidebar, ...).
                    frame::menu_command(app, event.id().as_ref());
                });
                core_here::setup(app.handle());
                os::setup(app.handle());
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Teknik");
}
