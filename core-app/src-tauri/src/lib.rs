//! Teknik Core desktop shell: a tray app that keeps your AI running.
//!
//! The shell starts the bundled Node runtime (packages/core-runtime/main.js) as a sidecar, reads its JSON
//! events from stdout (ready, status, open) and sends tray commands on stdin (start, stop, restart,
//! open, quit). The dashboard window is bundled; "Open Teknik" opens the local Core's web app in a
//! second window, signed in through a one-time loopback link.
use serde::Serialize;
use std::sync::Mutex;
use tauri::{
    menu::{MenuBuilder, MenuItem, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartExt};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

/// Farewell build: Teknik Core now runs inside Teknik (hand-off file, "Move to Teknik").
mod farewell;

#[derive(Default, Clone, Serialize)]
struct RuntimeInfo {
    control: String,
    token: String,
}

#[derive(Default)]
struct Shell {
    child: Mutex<Option<CommandChild>>,
    info: Mutex<Option<RuntimeInfo>>,
    /// Why the runtime could not start (shown in the window instead of waiting forever).
    fatal: Mutex<Option<String>>,
    /// Last lines the runtime wrote to stderr, for "Copy details".
    log: Mutex<std::collections::VecDeque<String>>,
    status_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    quitting: Mutex<bool>,
}

fn send(app: &AppHandle, cmd: &str) {
    if let Some(child) = app.state::<Shell>().child.lock().unwrap().as_mut() {
        let _ = child.write(format!("{{\"cmd\":\"{cmd}\"}}\n").as_bytes());
    }
}

fn show_dashboard(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn open_url_window(app: &AppHandle, url: &str) {
    let Ok(parsed) = url.parse::<tauri::Url>() else { return };
    if let Some(w) = app.get_webview_window("teknik") {
        let _ = w.navigate(parsed);
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let _ = WebviewWindowBuilder::new(app, "teknik", WebviewUrl::External(parsed))
        .title("Teknik")
        .inner_size(1200.0, 800.0)
        .min_inner_size(380.0, 600.0)
        .build();
}

/// Address and token of the runtime's control API, for the dashboard.
#[tauri::command]
fn runtime_info(state: tauri::State<Shell>, moved: tauri::State<farewell::Moved>) -> Result<RuntimeInfo, String> {
    if moved.0.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("moved".into());
    }
    if let Some(info) = state.info.lock().unwrap().clone() {
        return Ok(info);
    }
    if let Some(msg) = state.fatal.lock().unwrap().clone() {
        return Err(format!("fatal: {msg}"));
    }
    Err("starting".into())
}

/// The runtime's recent output, for the "Copy details" button.
#[tauri::command]
fn runtime_log(state: tauri::State<Shell>) -> Vec<String> {
    state.log.lock().unwrap().iter().cloned().collect()
}

fn remember_line(app: &AppHandle, line: String) {
    let shell = app.state::<Shell>();
    let mut log = shell.log.lock().unwrap();
    if log.len() >= 80 {
        log.pop_front();
    }
    log.push_back(line);
}

/// Opens the Teknik web app (the local Core, or the paired server) in its own window.
#[tauri::command]
fn open_teknik(app: AppHandle) {
    send(&app, "open");
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    let al = app.autolaunch();
    if enabled { al.enable() } else { al.disable() }.map_err(|e| e.to_string())
}

#[tauri::command]
fn get_autostart(app: AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

/// "Check for updates" in the dashboard: always checks, whatever the automatic setting says.
#[tauri::command]
fn check_updates(app: AppHandle) {
    tauri::async_runtime::spawn(async move { updates::check(&app, true).await });
}

/// The update settings live in the runtime's settings.json (app data folder), under "updates":
/// {"auto": true|false, "url": "<feed>"}. The dashboard changes them through the runtime.
mod prefs {
    use tauri::{AppHandle, Manager, Runtime};

    fn updates<R: Runtime>(app: &AppHandle<R>) -> serde_json::Value {
        app.path()
            .app_data_dir()
            .ok()
            .and_then(|d| std::fs::read_to_string(d.join("settings.json")).ok())
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .map(|v| v["updates"].clone())
            .unwrap_or(serde_json::Value::Null)
    }

    /// Automatic checks are on unless the user turned them off.
    pub fn auto_check<R: Runtime>(app: &AppHandle<R>) -> bool {
        updates(app).get("auto").and_then(|v| v.as_bool()).unwrap_or(true)
    }

    /// The update feed: TEKNIK_UPDATE_URL, else "updates.url" in settings.json, else the one in tauri.conf.json.
    /// Lets a fork or a self-builder use their own releases.
    pub fn feed_url<R: Runtime>(app: &AppHandle<R>) -> Option<tauri::Url> {
        std::env::var("TEKNIK_UPDATE_URL")
            .ok()
            .or_else(|| updates(app).get("url").and_then(|v| v.as_str()).map(|s| s.to_string()))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .and_then(|s| s.parse::<tauri::Url>().ok())
    }
}

fn start_runtime(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let res = app.path().resource_dir()?.join("teknik");
    let data = app.path().app_data_dir()?;
    std::fs::create_dir_all(&data)?;
    let main_js = res.join("packages").join("core-runtime").join("main.js");
    let (mut rx, child) = app
        .shell()
        .sidecar("node")?
        .args([
            main_js.to_string_lossy().to_string(),
            "--data".into(),
            data.to_string_lossy().to_string(),
            "--resources".into(),
            res.to_string_lossy().to_string(),
        ])
        .current_dir(&res)
        .spawn()?;
    *app.state::<Shell>().child.lock().unwrap() = Some(child);

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(ev) = rx.recv().await {
            match ev {
                CommandEvent::Stdout(line) => {
                    let Ok(v) = serde_json::from_slice::<serde_json::Value>(&line) else { continue };
                    match v["event"].as_str() {
                        Some("ready") => {
                            *handle.state::<Shell>().info.lock().unwrap() = Some(RuntimeInfo {
                                control: v["control"].as_str().unwrap_or_default().into(),
                                token: v["token"].as_str().unwrap_or_default().into(),
                            });
                            if let Some(w) = handle.get_webview_window("main") {
                                let _ = w.eval("location.reload()");
                            }
                        }
                        Some("fatal") => {
                            let msg = v["message"].as_str().unwrap_or("unknown error").to_string();
                            remember_line(&handle, format!("fatal: {msg}"));
                            *handle.state::<Shell>().fatal.lock().unwrap() = Some(msg);
                        }
                        Some("status") => {
                            let text = v["text"].as_str().unwrap_or("Teknik Core");
                            if let Some(item) = handle.state::<Shell>().status_item.lock().unwrap().as_ref() {
                                let _ = item.set_text(text);
                            }
                            if let Some(tray) = handle.tray_by_id("main") {
                                let _ = tray.set_tooltip(Some(format!("Teknik Core: {text}")));
                            }
                        }
                        Some("open") => {
                            if let Some(url) = v["url"].as_str() {
                                open_url_window(&handle, url);
                            } else {
                                show_dashboard(&handle);
                            }
                        }
                        _ => {}
                    }
                }
                CommandEvent::Stderr(line) => {
                    let text = String::from_utf8_lossy(&line).trim_end().to_string();
                    eprintln!("[runtime] {text}");
                    remember_line(&handle, text);
                }
                CommandEvent::Terminated(t) => {
                    let quitting = *handle.state::<Shell>().quitting.lock().unwrap();
                    if quitting {
                        handle.exit(0);
                    } else {
                        eprintln!("[runtime] stopped ({:?}); restarting in 3 s", t.code);
                        remember_line(&handle, format!("runtime stopped (exit code {:?}); restarting", t.code));
                        *handle.state::<Shell>().child.lock().unwrap() = None;
                        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                        let _ = start_runtime(&handle);
                    }
                    break;
                }
                _ => {}
            }
        }
    });
    Ok(())
}

fn quit(app: &AppHandle) {
    *app.state::<Shell>().quitting.lock().unwrap() = true;
    // No runtime (moved to Teknik, or it never started): nothing to wait for.
    if app.state::<Shell>().child.lock().unwrap().is_none() {
        app.exit(0);
        return;
    }
    send(app, "quit");
    // If the runtime does not exit in time, leave anyway.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        handle.exit(0);
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_dashboard(app)))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--minimized"])))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(Shell::default())
        .manage(farewell::Moved::default())
        .invoke_handler(tauri::generate_handler![
            runtime_info,
            runtime_log,
            open_teknik,
            set_autostart,
            get_autostart,
            check_updates,
            farewell::farewell_info,
            farewell::farewell_open_download,
            farewell::farewell_move,
            farewell::farewell_stay
        ])
        .setup(|app| {
            let minimized = std::env::args().any(|a| a == "--minimized");
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Teknik Core")
                .inner_size(980.0, 720.0)
                .min_inner_size(380.0, 520.0)
                .visible(!minimized)
                .build()?;
            // Closing the window keeps Teknik Core running in the tray.
            let w2 = win.clone();
            win.on_window_event(move |e| {
                if let WindowEvent::CloseRequested { api, .. } = e {
                    api.prevent_close();
                    let _ = w2.hide();
                }
            });

            let status = MenuItemBuilder::with_id("status", "Starting...").enabled(false).build(app)?;
            let open = MenuItemBuilder::with_id("open", "Open Teknik").build(app)?;
            let dash = MenuItemBuilder::with_id("dashboard", "Teknik Core dashboard").build(app)?;
            let start = MenuItemBuilder::with_id("start", "Start AI").build(app)?;
            let stop = MenuItemBuilder::with_id("stop", "Stop AI").build(app)?;
            let restart = MenuItemBuilder::with_id("restart", "Restart AI").build(app)?;
            let updates = MenuItemBuilder::with_id("updates", "Check for updates...").build(app)?;
            let quit_item = MenuItemBuilder::with_id("quit", "Quit Teknik Core").build(app)?;
            let menu = MenuBuilder::new(app)
                .items(&[&status, &open, &dash])
                .separator()
                .items(&[&start, &stop, &restart])
                .separator()
                .items(&[&updates, &quit_item])
                .build()?;
            *app.state::<Shell>().status_item.lock().unwrap() = Some(status);

            let mut tray = TrayIconBuilder::with_id("main")
                .tooltip("Teknik Core")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => send(app, "open"),
                    "dashboard" => show_dashboard(app),
                    "start" => send(app, "start"),
                    "stop" => send(app, "stop"),
                    "restart" => send(app, "restart"),
                    "updates" => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move { updates::check(&handle, true).await });
                    }
                    "quit" => quit(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_dashboard(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            // After "Move to Teknik" the runtime is not started here: Teknik uses the same folder now.
            let moved = farewell::on_start(app.handle());
            if moved {
                eprintln!("[farewell] moved to Teknik: the runtime is not started here");
            } else if let Err(e) = start_runtime(app.handle()) {
                let msg = format!("could not launch the Teknik Core runtime: {e}");
                eprintln!("[runtime] {msg}");
                *app.state::<Shell>().fatal.lock().unwrap() = Some(msg);
            }

            // Check for updates shortly after start, then once a day (always asks first), unless the user turned
            // automatic checks off (Settings > Updates). The setting is read before every check.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                loop {
                    if prefs::auto_check(&handle) {
                        updates::check(&handle, false).await;
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(24 * 60 * 60)).await;
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Teknik Core");

    app.run(|handle, event| {
        // Keep running in the tray when every window is closed; Quit in the tray menu exits.
        if let RunEvent::ExitRequested { api, code, .. } = event {
            if code.is_none() && !*handle.state::<Shell>().quitting.lock().unwrap() {
                api.prevent_exit();
            }
        }
    });
}

/// Updates from the feed in tauri.conf.json (releases/latest/download/latest-core.json), or the feed in
/// TEKNIK_UPDATE_URL / settings.json "updates.url"; signed with the updater key in tauri.conf.json.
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
        app.dialog().message(text).title(title).kind(MessageDialogKind::Info).buttons(buttons).show(move |yes| {
            let _ = tx.send(yes);
        });
        rx.await.unwrap_or(false)
    }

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
                let text = format!(
                    "Teknik Core {} is available (you have {}).\n\nInstall it now? Your AI stops for a moment while Teknik Core restarts.",
                    update.version,
                    app.package_info().version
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
                    ask(app, "No updates", format!("You have the latest Teknik Core ({}).", app.package_info().version), "OK", None).await;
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
