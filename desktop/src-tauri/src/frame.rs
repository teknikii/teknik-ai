//! The main window's frame (RD1, docs/contracts.md section 39). The page draws its own title bar:
//! - Windows and Linux: no system decorations; the page has the window controls and a drag area, and the app menu
//!   opens from its menu button (or a lone Alt) as a popup, because a menu bar would sit above the title bar.
//! - macOS: the system title bar is an overlay (traffic lights over the page, no title text); the app menu is the
//!   menu bar as usual.
//! - Windows 11 gets Mica and macOS the sidebar vibrancy behind the page (window-vibrancy); elsewhere the page
//!   paints solid colours from app/tokens.css. `os_theme` tells the page which (`vibrancy`).
//! A page without its own title bar (`[data-teknik-titlebar]`, e.g. an older Teknik Core's app) asks for the system
//! title bar back (`frame&native=1`) and gets it until a page with one asks again.
//!
//! Menu items carry the page's command ids (app/js/commands.js). A menu event runs the command in the page through
//! `window.__teknikNativeCommand(id)`, so the menu, the palette and the keyboard run the same code. Rust keeps only
//! what a page cannot do: updates, zoom, full screen, open recent, and the system's own Edit and Window items.
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{
    menu::{Menu, MenuItemBuilder, Submenu},
    AppHandle, Manager, Runtime, WebviewWindow, WebviewWindowBuilder, Wry,
};

use crate::native::WindowAction;

/// The frame the app gives the main window on this platform.
pub fn base() -> &'static str {
    if cfg!(target_os = "macos") { "overlay" } else { "custom" }
}

/// `true` while the page in the main window asked for the system title bar.
#[derive(Default)]
pub struct FrameState {
    native: AtomicBool,
}

/// The app menu: the menu bar on macOS, the popup from the page's menu button elsewhere.
pub struct AppMenu {
    pub menu: Menu<Wry>,
    pub recent: Submenu<Wry>,
}

/// What the shim reports as `teknikNative.frame`.
pub fn current<R: Runtime>(app: &AppHandle<R>) -> Option<&'static str> {
    let s = app.try_state::<FrameState>()?;
    Some(if s.native.load(Ordering::SeqCst) { "native" } else { base() })
}

/// The main window's builder, framed for this platform.
pub fn configure<'a, R: Runtime, M: Manager<R>>(builder: WebviewWindowBuilder<'a, R, M>) -> WebviewWindowBuilder<'a, R, M> {
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(18.0, 18.0))
        .transparent(true);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.decorations(false);
    #[cfg(windows)]
    let builder = builder.transparent(true);
    builder
}

/// After the main window is built: Mica (Windows 11) or vibrancy (macOS) where the system has it.
#[allow(unused_variables)]
pub fn backdrop<R: Runtime>(w: &WebviewWindow<R>) {
    #[allow(unused_mut, unused_assignments)]
    let mut got: Option<&'static str> = None;
    #[cfg(windows)]
    {
        if window_vibrancy::apply_mica(w, None).is_ok() {
            got = Some("mica");
        }
    }
    #[cfg(target_os = "macos")]
    {
        use window_vibrancy::{NSVisualEffectMaterial, NSVisualEffectState};
        if window_vibrancy::apply_vibrancy(w, NSVisualEffectMaterial::Sidebar, Some(NSVisualEffectState::FollowsWindowActiveState), None).is_ok() {
            got = Some("sidebar");
        }
    }
    crate::os_theme::set_vibrancy(w.app_handle(), got);
}

/// The system title bar on (`native`) or the app's frame.
fn set_native<R: Runtime>(app: &AppHandle<R>, w: &WebviewWindow<R>, native: bool) {
    let Some(s) = app.try_state::<FrameState>() else { return };
    if s.native.swap(native, Ordering::SeqCst) == native {
        return;
    }
    #[cfg(target_os = "macos")]
    let _ = w.set_title_bar_style(if native { tauri::TitleBarStyle::Visible } else { tauri::TitleBarStyle::Overlay });
    #[cfg(not(target_os = "macos"))]
    let _ = w.set_decorations(native);
    crate::native::sync(w);
}

/// `__native/window?do=...` from the page in the main window.
pub fn window_action<R: Runtime>(app: &AppHandle<R>, a: WindowAction) {
    let Some(w) = app.get_webview_window("main") else { return };
    match a {
        WindowAction::Minimize => {
            let _ = w.minimize();
        }
        WindowAction::Maximize => {
            if w.is_maximized().unwrap_or(false) {
                let _ = w.unmaximize();
            } else {
                let _ = w.maximize();
            }
        }
        WindowAction::Close => {
            let _ = w.close(); // the same as the system close button (CloseRequested runs)
        }
        WindowAction::Drag => {
            let _ = w.start_dragging();
        }
        WindowAction::Menu(x, y) => {
            if let Some(app) = crate::core_here::wry(app) {
                popup(app, x, y);
            }
        }
        WindowAction::Fullscreen => {
            let on = w.is_fullscreen().unwrap_or(false);
            let _ = w.set_fullscreen(!on);
        }
        WindowAction::ZoomIn => crate::os_theme::zoom(&w, 1),
        WindowAction::ZoomOut => crate::os_theme::zoom(&w, -1),
        WindowAction::ZoomReset => crate::os_theme::zoom(&w, 0),
        WindowAction::Frame(native) => set_native(app, &w, native),
    }
}

/// The app menu as a popup at a point of the page (Windows and Linux).
fn popup(app: &AppHandle, x: f64, y: f64) {
    refresh_recent(app);
    let Some(m) = app.try_state::<AppMenu>() else { return };
    let Some(w) = app.get_webview_window("main") else { return };
    let z = crate::os_theme::current_zoom(app);
    let _ = w.popup_menu_at(&m.menu, tauri::LogicalPosition::new(x * z, y * z));
}

/// File > Open recent: the recent Code folders, by name.
pub fn refresh_recent(app: &AppHandle) {
    let Some(m) = app.try_state::<AppMenu>() else { return };
    if let Ok(items) = m.recent.items() {
        for item in items {
            let _ = m.recent.remove(&item);
        }
    }
    let names = crate::native::project_names(&crate::code::projects(app));
    if names.is_empty() {
        if let Ok(none) = MenuItemBuilder::with_id("recent-none", "No recent projects").enabled(false).build(app) {
            let _ = m.recent.append(&none);
        }
    }
    for (i, n) in names.iter().enumerate() {
        let label = match &n.host { Some(h) => format!("{} on {}", n.name, h), None => n.name.clone() };
        if let Ok(item) = MenuItemBuilder::with_id(format!("recent:{i}"), &label).build(app) {
            let _ = m.recent.append(&item);
        }
    }
}

/// A command id the page's registry knows the shape of: `conversation.new`, `view.sidebar`.
pub fn command_id(id: &str) -> bool {
    let mut b = id.bytes();
    matches!(b.next(), Some(c) if c.is_ascii_alphabetic())
        && id.len() <= 64
        && b.all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'_' || c == b'-')
}

/// The script that runs a command in the page (the shim checks the id again).
pub fn command_script(id: &str) -> Option<String> {
    command_id(id).then(|| format!("window.__teknikNativeCommand&&window.__teknikNativeCommand(\"{id}\")"))
}

/// A menu item the page handles: run it in the window the person is using (a Code window, else the main window).
pub fn menu_command(app: &AppHandle, id: &str) {
    let focused = app
        .webview_windows()
        .into_iter()
        .map(|(_, w)| w)
        .find(|w| w.is_focused().unwrap_or(false) && (w.label() == "main" || w.label().starts_with("code-")));
    let Some(w) = focused.or_else(|| app.get_webview_window("main")) else { return };
    match id {
        "view.zoomIn" => crate::os_theme::zoom(&w, 1),
        "view.zoomOut" => crate::os_theme::zoom(&w, -1),
        "view.zoomReset" => crate::os_theme::zoom(&w, 0),
        "view.fullscreen" => {
            let on = w.is_fullscreen().unwrap_or(false);
            let _ = w.set_fullscreen(!on);
        }
        _ => {
            if let Some(js) = command_script(id) {
                let _ = w.eval(js);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_commands_reach_the_page_only_as_ids() {
        assert!(command_id("conversation.new") && command_id("view.zoomIn") && command_id("go.back"));
        assert!(!command_id("") && !command_id("1x") && !command_id("a\"b") && !command_id("a);alert(1"));
        assert!(!command_id(&"a".repeat(65)));
        assert_eq!(command_script("settings.open").as_deref(), Some(r#"window.__teknikNativeCommand&&window.__teknikNativeCommand("settings.open")"#));
        assert_eq!(command_script("x\");evil(\""), None);
        assert_eq!(base(), if cfg!(target_os = "macos") { "overlay" } else { "custom" });
    }
}
