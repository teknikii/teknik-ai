//! The OS look for the app's own pages (RD1, docs/contracts.md section 39): accent colour, light or dark, the UI
//! font, the text size the person set, reduced motion and high contrast. Read with the system's own tools (the
//! registry on Windows, `defaults` on macOS, the desktop portal, gsettings or kdeglobals on Linux) on a background
//! thread, then pushed to the page as `window.__teknikNativeTheme({...})`. app/tokens.css reads what the shim writes
//! on <html>. Anything that cannot be read stays unset and the page keeps the Teknik look (teal accent, Onest).
//!
//! Only the app's own bundled pages get it (`native::is_local`): a remote Teknik Core page shown in the main window
//! learns nothing about the computer from here.
//!
//! The parsers are plain functions over the tools' text output, tested below on every platform.
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
pub struct OsTheme {
    /// The OS is set to dark (None: not known, the page follows prefers-color-scheme).
    pub dark: Option<bool>,
    /// `#rrggbb`, or None for the Teknik teal.
    pub accent: Option<String>,
    /// Text colour on the accent: white or Teknik ink, whichever reads better.
    #[serde(rename = "onAccent")]
    pub on_accent: Option<String>,
    /// UI font family (Linux desktops); Windows and macOS use their system font from the CSS stack.
    pub font: Option<String>,
    /// The OS text size, 1.0 to 2.25. Applied as the window zoom (`zoom_for`), not by the page.
    pub scale: f64,
    /// `mica` (Windows 11) or `sidebar` (macOS) when the window has a see-through backdrop.
    pub vibrancy: Option<&'static str>,
    #[serde(rename = "reduceMotion")]
    pub reduce_motion: bool,
    #[serde(rename = "highContrast")]
    pub high_contrast: bool,
}

/* ------------------------------------------------------------------ parsers (pure) ----------------------------- */

pub fn hex(rgb: (u8, u8, u8)) -> String {
    format!("#{:02x}{:02x}{:02x}", rgb.0, rgb.1, rgb.2)
}

fn luminance(rgb: (u8, u8, u8)) -> f64 {
    let ch = |c: u8| {
        let c = c as f64 / 255.0;
        if c <= 0.03928 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
    };
    0.2126 * ch(rgb.0) + 0.7152 * ch(rgb.1) + 0.0722 * ch(rgb.2)
}

/// White or Teknik ink (#0f2e2a) on the accent, whichever has more contrast.
pub fn on_accent(rgb: (u8, u8, u8)) -> &'static str {
    let l = luminance(rgb);
    let ink = luminance((0x0f, 0x2e, 0x2a));
    let with_white = 1.05 / (l + 0.05);
    let with_ink = (l + 0.05) / (ink + 0.05);
    if with_white >= with_ink { "#ffffff" } else { "#0f2e2a" }
}

/// A `REG_DWORD` value from `reg query` output: `    AccentColor    REG_DWORD    0xffd77800`.
pub fn reg_dword(out: &str, name: &str) -> Option<u32> {
    out.lines().find_map(|l| {
        let mut parts = l.split_whitespace();
        if parts.next()? != name || parts.next()? != "REG_DWORD" {
            return None;
        }
        u32::from_str_radix(parts.next()?.trim_start_matches("0x"), 16).ok()
    })
}

/// A `REG_SZ` value from `reg query` output.
pub fn reg_sz(out: &str, name: &str) -> Option<String> {
    out.lines().find_map(|l| {
        let t = l.trim_start();
        let rest = t.strip_prefix(name)?.trim_start().strip_prefix("REG_SZ")?;
        Some(rest.trim().to_string())
    })
}

/// Windows keeps the accent as 0xAABBGGRR.
pub fn abgr(v: u32) -> (u8, u8, u8) {
    ((v & 0xff) as u8, ((v >> 8) & 0xff) as u8, ((v >> 16) & 0xff) as u8)
}

/// macOS `defaults read -g AppleAccentColor`: missing (multicolour) lets the app choose, so Teknik teal.
pub fn mac_accent(v: Option<i64>) -> Option<(u8, u8, u8)> {
    Some(match v? {
        -1 => (0x8c, 0x8c, 0x8c), // graphite
        0 => (0xe0, 0x38, 0x3e),  // red
        1 => (0xf7, 0x82, 0x1b),  // orange
        2 => (0xc8, 0x92, 0x00),  // yellow (darkened so it can carry text)
        3 => (0x4a, 0xa5, 0x2e),  // green
        4 => (0x00, 0x7a, 0xff),  // blue
        5 => (0x95, 0x3d, 0x96),  // purple
        6 => (0xd3, 0x3f, 0x87),  // pink
        _ => return None,
    })
}

/// The desktop portal's `accent-color`: `(<(0.2, 0.5, 0.8)>,)`. Values outside 0..1 mean "not set".
pub fn portal_rgb(out: &str) -> Option<(u8, u8, u8)> {
    let start = out.rfind('(')?;
    let end = start + out[start..].find(')')?;
    let nums: Vec<f64> = out[start + 1..end].split(',').filter_map(|s| s.trim().parse::<f64>().ok()).collect();
    if nums.len() != 3 || nums.iter().any(|n| !(0.0..=1.0).contains(n)) {
        return None;
    }
    let c = |n: f64| (n * 255.0).round() as u8;
    Some((c(nums[0]), c(nums[1]), c(nums[2])))
}

/// The portal's `color-scheme`: `(<<uint32 1>>,)`; 1 prefers dark, 2 prefers light, 0 no preference.
pub fn portal_scheme(out: &str) -> Option<bool> {
    let n = out.split(|c: char| !c.is_ascii_digit()).filter(|s| !s.is_empty()).last()?;
    match n {
        "1" => Some(true),
        "2" => Some(false),
        _ => None,
    }
}

/// gsettings prints strings quoted: `'prefer-dark'`.
pub fn gs_str(out: &str) -> String {
    out.trim().trim_matches('\'').to_string()
}

/// GNOME 47 accent names.
pub fn gnome_accent(name: &str) -> Option<(u8, u8, u8)> {
    Some(match name {
        "blue" => (0x35, 0x84, 0xe4),
        "teal" => (0x21, 0x90, 0xa4),
        "green" => (0x3a, 0x94, 0x4a),
        "yellow" => (0xc8, 0x88, 0x00),
        "orange" => (0xed, 0x5b, 0x00),
        "red" => (0xe6, 0x2d, 0x42),
        "pink" => (0xd5, 0x61, 0x99),
        "purple" => (0x91, 0x41, 0xac),
        "slate" => (0x6f, 0x83, 0x96),
        _ => return None,
    })
}

/// A font family a page may use: letters, digits, spaces, `.`, `-`, `_`, at most 64 (the shim checks the same).
fn safe_font(f: &str) -> Option<String> {
    let f = f.trim();
    (!f.is_empty() && f.len() <= 64 && f.chars().all(|c| c.is_alphanumeric() || " .-_".contains(c))).then(|| f.to_string())
}

/// GNOME `font-name` (`'Cantarell 11'`, `'Ubuntu Sans Medium 11'`): the family without the size.
pub fn gnome_font(out: &str) -> Option<String> {
    let s = gs_str(out);
    let family = match s.rsplit_once(' ') {
        Some((f, size)) if size.parse::<f64>().is_ok() => f,
        _ => s.as_str(),
    };
    safe_font(family)
}

/// A `key=value` in a `[section]` of an ini file (kdeglobals).
pub fn ini_value(text: &str, section: &str, key: &str) -> Option<String> {
    let mut inside = false;
    for line in text.lines() {
        let l = line.trim();
        if l.starts_with('[') {
            inside = l == format!("[{section}]");
            continue;
        }
        if inside {
            if let Some((k, v)) = l.split_once('=') {
                if k.trim() == key {
                    return Some(v.trim().to_string());
                }
            }
        }
    }
    None
}

/// KDE colours are `r,g,b`.
pub fn kde_rgb(v: &str) -> Option<(u8, u8, u8)> {
    let p: Vec<u8> = v.split(',').filter_map(|s| s.trim().parse::<u8>().ok()).collect();
    (p.len() >= 3).then(|| (p[0], p[1], p[2]))
}

/// KDE `font=Noto Sans,10,-1,5,50,...`: the family.
pub fn kde_font(v: &str) -> Option<String> {
    safe_font(v.split(',').next()?)
}

/// OS text size, kept to what the layout can carry.
pub fn clamp_scale(s: f64) -> f64 {
    if s.is_finite() { s.clamp(1.0, 2.25) } else { 1.0 }
}

/// The window zoom: what the person picked in View (1.0 = actual size) times the OS text size.
pub fn zoom_for(user: f64, os_scale: f64) -> f64 {
    (user * clamp_scale(os_scale)).clamp(0.5, 3.0)
}

/* ------------------------------------------------------------------ reading the OS ----------------------------- */

#[allow(dead_code)]
fn run(cmd: &str, args: &[&str]) -> Option<String> {
    let mut c = std::process::Command::new(cmd);
    c.args(args).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flash
    }
    let out = c.output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(windows)]
fn read_os() -> OsTheme {
    let q = |key: &str| run("reg", &["query", key]).unwrap_or_default();
    let dwm = q(r"HKCU\Software\Microsoft\Windows\DWM");
    let personalize = q(r"HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
    let access = q(r"HKCU\Software\Microsoft\Accessibility");
    let metrics = q(r"HKCU\Control Panel\Desktop\WindowMetrics");
    let contrast = q(r"HKCU\Control Panel\Accessibility\HighContrast");
    let accent = reg_dword(&dwm, "AccentColor").map(abgr);
    OsTheme {
        dark: reg_dword(&personalize, "AppsUseLightTheme").map(|v| v == 0),
        accent: accent.map(hex),
        on_accent: accent.map(|a| on_accent(a).to_string()),
        font: None,
        scale: clamp_scale(reg_dword(&access, "TextScaleFactor").map_or(100.0, |v| v as f64) / 100.0),
        vibrancy: None,
        reduce_motion: reg_sz(&metrics, "MinAnimate").as_deref() == Some("0"),
        high_contrast: reg_sz(&contrast, "Flags").and_then(|f| f.parse::<u32>().ok()).map_or(false, |f| f & 1 == 1),
    }
}

#[cfg(target_os = "macos")]
fn read_os() -> OsTheme {
    let d = |domain: &str, key: &str| run("defaults", &["read", domain, key]).map(|s| s.trim().to_string());
    let accent = mac_accent(d("-g", "AppleAccentColor").and_then(|s| s.parse::<i64>().ok()));
    OsTheme {
        dark: Some(d("-g", "AppleInterfaceStyle").as_deref() == Some("Dark")),
        accent: accent.map(hex),
        on_accent: accent.map(|a| on_accent(a).to_string()),
        font: None,
        scale: 1.0,
        vibrancy: None,
        reduce_motion: d("com.apple.universalaccess", "reduceMotion").as_deref() == Some("1"),
        high_contrast: d("com.apple.universalaccess", "increaseContrast").as_deref() == Some("1"),
    }
}

#[cfg(target_os = "linux")]
fn read_os() -> OsTheme {
    let portal = |key: &str| {
        run(
            "gdbus",
            &[
                "call", "--session", "--timeout", "2", "--dest", "org.freedesktop.portal.Desktop",
                "--object-path", "/org/freedesktop/portal/desktop",
                "--method", "org.freedesktop.portal.Settings.ReadOne", "org.freedesktop.appearance", key,
            ],
        )
    };
    let gs = |schema: &str, key: &str| run("gsettings", &["get", schema, key]);
    let kde = std::env::var_os("HOME")
        .map(|h| std::path::PathBuf::from(h).join(".config/kdeglobals"))
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    let iface = "org.gnome.desktop.interface";
    let accent = portal("accent-color")
        .as_deref()
        .and_then(portal_rgb)
        .or_else(|| ini_value(&kde, "General", "AccentColor").as_deref().and_then(kde_rgb))
        .or_else(|| gs(iface, "accent-color").map(|s| gs_str(&s)).as_deref().and_then(gnome_accent));
    let dark = portal("color-scheme")
        .as_deref()
        .and_then(portal_scheme)
        .or_else(|| gs(iface, "color-scheme").map(|s| gs_str(&s) == "prefer-dark"));
    let font = gs(iface, "font-name")
        .as_deref()
        .and_then(gnome_font)
        .or_else(|| ini_value(&kde, "General", "font").as_deref().and_then(kde_font));
    OsTheme {
        dark,
        accent: accent.map(hex),
        on_accent: accent.map(|a| on_accent(a).to_string()),
        font,
        scale: clamp_scale(gs(iface, "text-scaling-factor").and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(1.0)),
        vibrancy: None,
        reduce_motion: gs(iface, "enable-animations").map_or(false, |s| s.trim() == "false")
            || ini_value(&kde, "KDE", "AnimationDurationFactor").as_deref() == Some("0"),
        high_contrast: gs("org.gnome.desktop.a11y.interface", "high-contrast").map_or(false, |s| s.trim() == "true"),
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn read_os() -> OsTheme {
    OsTheme { scale: 1.0, ..Default::default() }
}

/* ------------------------------------------------------------------ state and push ----------------------------- */

/// The last reading (re-read at most every few seconds), the backdrop the window got, and the View zoom.
pub struct ThemeState {
    last: Mutex<Option<(Instant, OsTheme)>>,
    vibrancy: Mutex<Option<&'static str>>,
    user_zoom: Mutex<f64>,
}

impl Default for ThemeState {
    fn default() -> Self {
        Self { last: Mutex::new(None), vibrancy: Mutex::new(None), user_zoom: Mutex::new(1.0) }
    }
}

pub fn set_vibrancy<R: Runtime>(app: &AppHandle<R>, v: Option<&'static str>) {
    if let Some(s) = app.try_state::<ThemeState>() {
        *s.vibrancy.lock().unwrap() = v;
    }
}

fn current<R: Runtime>(app: &AppHandle<R>, fresh: bool) -> OsTheme {
    let Some(s) = app.try_state::<ThemeState>() else { return OsTheme { scale: 1.0, ..Default::default() } };
    {
        let last = s.last.lock().unwrap();
        if let Some((at, t)) = last.as_ref() {
            if !fresh && at.elapsed() < Duration::from_secs(3) {
                let vibrancy = *s.vibrancy.lock().unwrap();
                return OsTheme { vibrancy, ..t.clone() };
            }
        }
    }
    let t = read_os();
    *s.last.lock().unwrap() = Some((Instant::now(), t.clone()));
    let vibrancy = *s.vibrancy.lock().unwrap();
    OsTheme { vibrancy, ..t }
}

/// The JavaScript that hands the theme to the page.
pub fn script(t: &OsTheme) -> String {
    let json = serde_json::to_string(t).unwrap_or_else(|_| "null".into()).replace('<', "\\u003c");
    format!("window.__teknikNativeTheme&&window.__teknikNativeTheme({json})")
}

/// Read the OS (off the main thread) and give the result to every window that shows one of the app's own pages;
/// set the zoom of the main window to the View zoom times the OS text size.
pub fn push<R: Runtime>(app: &AppHandle<R>, fresh: bool) {
    let app = app.clone();
    std::thread::spawn(move || {
        let t = current(&app, fresh);
        let js = script(&t);
        for (_, w) in app.webview_windows() {
            if w.url().map_or(false, |u| crate::native::is_local(&u)) {
                let _ = w.eval(&js);
            }
        }
        if let Some(main) = app.get_webview_window("main") {
            apply_zoom(&main, t.scale);
        }
    });
}

fn apply_zoom<R: Runtime>(w: &WebviewWindow<R>, os_scale: f64) {
    let user = w.app_handle().try_state::<ThemeState>().map_or(1.0, |s| *s.user_zoom.lock().unwrap());
    let _ = w.set_zoom(zoom_for(user, os_scale));
}

/// The main window's zoom now (for page pixels to window pixels).
pub fn current_zoom<R: Runtime>(app: &AppHandle<R>) -> f64 {
    let Some(s) = app.try_state::<ThemeState>() else { return 1.0 };
    let user = *s.user_zoom.lock().unwrap();
    let scale = s.last.lock().unwrap().as_ref().map_or(1.0, |(_, t)| t.scale);
    zoom_for(user, scale)
}

/// View > Zoom in, Zoom out, Actual size: `step` +1, -1 or 0.
pub fn zoom<R: Runtime>(w: &WebviewWindow<R>, step: i32) {
    let app = w.app_handle();
    let Some(s) = app.try_state::<ThemeState>() else { return };
    {
        let mut z = s.user_zoom.lock().unwrap();
        *z = match step {
            0 => 1.0,
            n => (*z + 0.1 * n as f64).clamp(0.5, 2.0),
        };
    }
    let scale = s.last.lock().unwrap().as_ref().map_or(1.0, |(_, t)| t.scale);
    apply_zoom(w, scale);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_registry() {
        let dwm = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\DWM\r\n    ColorPrevalence    REG_DWORD    0x0\r\n    AccentColor    REG_DWORD    0xffd77800\r\n";
        assert_eq!(reg_dword(dwm, "AccentColor"), Some(0xffd77800));
        assert_eq!(reg_dword(dwm, "ColorPrevalence"), Some(0));
        assert_eq!(reg_dword(dwm, "Accent"), None, "whole names only");
        assert_eq!(hex(abgr(0xffd77800)), "#0078d7", "ABGR to RGB");
        let m = "    MinAnimate    REG_SZ    0\r\n    Shell Icon Size    REG_SZ    32\r\n";
        assert_eq!(reg_sz(m, "MinAnimate").as_deref(), Some("0"));
        assert_eq!(reg_sz(m, "Shell Icon Size").as_deref(), Some("32"));
        assert_eq!(reg_sz(m, "Nope"), None);
    }

    #[test]
    fn mac_and_linux() {
        assert_eq!(mac_accent(None), None, "multicolour keeps Teknik teal");
        assert_eq!(mac_accent(Some(4)).map(hex).as_deref(), Some("#007aff"));
        assert!(mac_accent(Some(-1)).is_some() && mac_accent(Some(9)).is_none());
        assert_eq!(portal_rgb("(<(0.2078, 0.5176, 0.8941)>,)\n"), Some((53, 132, 228)));
        assert_eq!(portal_rgb("(<(-1.0, -1.0, -1.0)>,)"), None, "unset");
        assert_eq!(portal_rgb("Error: GDBus.Error"), None);
        assert_eq!(portal_scheme("(<<uint32 1>>,)"), Some(true));
        assert_eq!(portal_scheme("(<<uint32 2>>,)"), Some(false));
        assert_eq!(portal_scheme("(<<uint32 0>>,)"), None);
        assert_eq!(gnome_accent(&gs_str("'teal'\n")), Some((0x21, 0x90, 0xa4)));
        assert_eq!(gnome_font("'Cantarell 11'\n").as_deref(), Some("Cantarell"));
        assert_eq!(gnome_font("'Ubuntu Sans Medium 10.5'").as_deref(), Some("Ubuntu Sans Medium"));
        assert_eq!(gnome_font("'Evil\"; } * { x 11'"), None, "only safe family names reach the page");
        let kde = "[General]\nAccentColor=61,174,233\nfont=Noto Sans,10,-1,5,50,0,0,0,0,0\n[KDE]\nAnimationDurationFactor=0\n";
        assert_eq!(ini_value(kde, "General", "AccentColor").as_deref().and_then(kde_rgb), Some((61, 174, 233)));
        assert_eq!(ini_value(kde, "General", "font").as_deref().and_then(kde_font).as_deref(), Some("Noto Sans"));
        assert_eq!(ini_value(kde, "KDE", "AnimationDurationFactor").as_deref(), Some("0"));
        assert_eq!(ini_value(kde, "KDE", "AccentColor"), None, "per section");
    }

    #[test]
    fn colours_scale_and_the_push() {
        assert_eq!(on_accent((0x13, 0x80, 0x6d)), "#ffffff", "white on Teknik teal");
        assert_eq!(on_accent((0xff, 0xd6, 0x00)), "#0f2e2a", "ink on yellow");
        assert_eq!(clamp_scale(0.5), 1.0);
        assert_eq!(clamp_scale(5.0), 2.25);
        assert_eq!(clamp_scale(f64::NAN), 1.0);
        assert!((zoom_for(1.1, 1.25) - 1.375).abs() < 1e-9);
        let t = OsTheme { dark: Some(true), accent: Some("#0078d7".into()), on_accent: Some("#ffffff".into()), scale: 1.0, ..Default::default() };
        let js = script(&t);
        assert!(js.starts_with("window.__teknikNativeTheme&&window.__teknikNativeTheme({"));
        assert!(js.contains(r##""accent":"#0078d7""##) && js.contains(r#""reduceMotion":false"#) && js.contains(r#""dark":true"#));
    }
}
