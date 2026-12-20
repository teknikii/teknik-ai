//! Start with my computer (docs/plans/one-app.md K2). The autostart plugin is registered at start so it can be
//! switched, but the login entry is only ever made by `core_here_set_autostart` (the owner ticked the box). Turning
//! Teknik Core on this computer off removes it again.
//!
//! The login entry starts Teknik with `--minimized`: no window, only the tray (when Core here is on).
use tauri::{plugin::TauriPlugin, AppHandle, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

/// The argument the login entry passes.
pub const ARG: &str = "--minimized";

pub fn plugin() -> TauriPlugin<Wry> {
    tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![ARG]))
}

/// True when these command line arguments (program name first) came from the login entry.
pub fn is_autostart_args<I: IntoIterator<Item = String>>(args: I) -> bool {
    args.into_iter().skip(1).any(|a| a == ARG)
}

/// This launch came from the login entry.
pub fn started_by_autostart() -> bool {
    is_autostart_args(std::env::args())
}

pub fn is_enabled(app: &AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// Makes or removes the login entry. Only called on the owner's say-so (or when turning Core here off).
pub fn set(app: &AppHandle, on: bool) -> Result<(), String> {
    let al = app.autolaunch();
    if on { al.enable() } else { al.disable() }.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_login_entry_argument_counts() {
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(is_autostart_args(v(&["teknik", "--minimized"])));
        assert!(!is_autostart_args(v(&["teknik"])));
        assert!(!is_autostart_args(v(&["--minimized"])), "the program name is not an argument");
        assert!(!is_autostart_args(v(&["teknik", "--code", "/x", "--minimized-not"])));
    }
}
