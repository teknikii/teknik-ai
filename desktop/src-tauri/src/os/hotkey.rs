//! The Quick ask shortcut (tauri-plugin-global-shortcut). Off until the owner sets a combination in
//! Settings > Desktop (suggested: Ctrl+Shift+Space, Cmd+Shift+Space on a Mac). Registered from Rust only: no page
//! gets the plugin's commands.
//!
//! Combinations are kept in one canonical form, `Mod+Mod+Key` with modifiers in the order CmdOrCtrl, Ctrl, Alt,
//! Super, Shift. At least one of CmdOrCtrl, Ctrl, Alt or Super is required, so a plain letter or Shift+letter can
//! never be taken from every other app.
use tauri::{plugin::TauriPlugin, AppHandle, Manager, Wry};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub const SUGGESTED: &str = "CmdOrCtrl+Shift+Space";

const MODS: [(&str, &[&str]); 5] = [
    ("CmdOrCtrl", &["cmdorctrl", "cmdorcontrol", "commandorcontrol", "commandorctrl", "mod"]),
    ("Ctrl", &["ctrl", "control"]),
    ("Alt", &["alt", "option", "opt"]),
    ("Super", &["super", "cmd", "command", "meta", "win", "windows"]),
    ("Shift", &["shift"]),
];

const NAMED_KEYS: [(&str, &[&str]); 18] = [
    ("Space", &["space"]),
    ("Enter", &["enter", "return"]),
    ("Tab", &["tab"]),
    ("Backquote", &["backquote", "`"]),
    ("Comma", &["comma", ","]),
    ("Period", &["period", "."]),
    ("Slash", &["slash", "/"]),
    ("Backslash", &["backslash", "\\"]),
    ("Semicolon", &["semicolon", ";"]),
    ("Quote", &["quote", "'"]),
    ("Minus", &["minus", "-"]),
    ("Equal", &["equal", "="]),
    ("BracketLeft", &["bracketleft", "["]),
    ("BracketRight", &["bracketright", "]"]),
    ("Up", &["up", "arrowup"]),
    ("Down", &["down", "arrowdown"]),
    ("Left", &["left", "arrowleft"]),
    ("Right", &["right", "arrowright"]),
];

/// The key part: a letter, a digit, F1 to F12 or a named key.
fn parse_key(k: &str) -> Option<String> {
    let lower = k.to_ascii_lowercase();
    let lower = lower.strip_prefix("key").filter(|r| r.len() == 1).unwrap_or(&lower);
    let lower = lower.strip_prefix("digit").filter(|r| r.len() == 1).unwrap_or(lower);
    if lower.len() == 1 {
        let c = lower.chars().next()?;
        if c.is_ascii_alphanumeric() {
            return Some(c.to_ascii_uppercase().to_string());
        }
    }
    if let Some(n) = lower.strip_prefix('f').and_then(|n| n.parse::<u8>().ok()) {
        if (1..=12).contains(&n) && lower == format!("f{n}") {
            return Some(format!("F{n}"));
        }
    }
    NAMED_KEYS.iter().find(|(_, names)| names.contains(&lower)).map(|(name, _)| name.to_string())
}

/// `ctrl + shift + space` -> `Ctrl+Shift+Space`. Errors are sentences for the Settings page.
pub fn parse_combo(s: &str) -> Result<String, String> {
    let s = s.trim();
    if s.is_empty() || s.len() > 64 {
        return Err("Type a key combination, for example Ctrl+Shift+Space.".into());
    }
    // `+` itself is not a key here; split on it and allow spaces around the parts.
    let parts: Vec<&str> = s.split('+').map(str::trim).collect();
    if parts.iter().any(|p| p.is_empty()) {
        return Err("That combination has an empty part.".into());
    }
    let (key, mods) = parts.split_last().ok_or("Type a key combination.")?;
    let mut have = [false; 5];
    for m in mods {
        let lower = m.to_ascii_lowercase();
        let i = MODS
            .iter()
            .position(|(_, names)| names.contains(&lower.as_str()))
            .ok_or_else(|| format!("{m} is not a modifier key. Use Ctrl, Alt, Shift or Cmd."))?;
        if have[i] {
            return Err(format!("{} is in the combination twice.", MODS[i].0));
        }
        have[i] = true;
    }
    if !(have[0] || have[1] || have[2] || have[3]) {
        return Err("Add Ctrl, Alt or Cmd, so the shortcut does not take a key other apps need.".into());
    }
    if have[0] && (have[1] || have[3]) {
        return Err("CmdOrCtrl already means Ctrl (Cmd on a Mac); leave the other one out.".into());
    }
    let key = parse_key(key).ok_or_else(|| format!("{key} is not a key Teknik can use. Use a letter, a digit, F1 to F12 or Space."))?;
    let mut out: Vec<String> = MODS.iter().zip(have).filter(|(_, on)| *on).map(|((name, _), _)| name.to_string()).collect();
    out.push(key);
    Ok(out.join("+"))
}

/// How a canonical combination reads on this platform (CmdOrCtrl as Cmd on a Mac, Ctrl elsewhere).
pub fn label(combo: &str) -> String {
    let mac = cfg!(target_os = "macos");
    combo
        .split('+')
        .map(|p| match p {
            "CmdOrCtrl" => if mac { "Cmd" } else { "Ctrl" },
            "Super" => if mac { "Cmd" } else if cfg!(windows) { "Win" } else { "Super" },
            "Alt" if mac => "Option",
            other => other,
        })
        .collect::<Vec<_>>()
        .join("+")
}

/// The plugin, with one handler: any registered shortcut (there is only ever one) opens or hides Quick ask.
pub fn plugin() -> TauriPlugin<Wry> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                super::quick::toggle(app);
            }
        })
        .build()
}

/// Registers the shortcut from the settings (or none). A failure is kept for the Settings page.
pub fn apply(app: &AppHandle) {
    let combo = super::read(app).quick_ask;
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let error = if combo.is_empty() {
        None
    } else {
        match gs.register(combo.as_str()) {
            Ok(()) => None,
            Err(e) => {
                eprintln!("Teknik: could not register the Quick ask shortcut {combo}: {e}");
                Some(if cfg!(all(unix, not(target_os = "macos"))) && std::env::var_os("WAYLAND_DISPLAY").is_some() {
                    format!("{} could not be set. On Wayland, add it in your desktop's keyboard settings with the command: teknik --quick-ask", label(&combo))
                } else {
                    format!("{} could not be set. Another app may already use it; try another combination.", label(&combo))
                })
            }
        }
    };
    if let Some(st) = app.try_state::<super::State>() {
        *st.quick_error.lock().unwrap() = error;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combos_are_canonical() {
        assert_eq!(parse_combo("ctrl+shift+space").unwrap(), "Ctrl+Shift+Space");
        assert_eq!(parse_combo(" Shift + Control + K ").unwrap(), "Ctrl+Shift+K");
        assert_eq!(parse_combo("CmdOrCtrl+Shift+Space").unwrap(), SUGGESTED);
        assert_eq!(parse_combo("Cmd+Option+keyj").unwrap(), "Alt+Super+J");
        assert_eq!(parse_combo("alt+f9").unwrap(), "Alt+F9");
        assert_eq!(parse_combo("Super+digit5").unwrap(), "Super+5");
        assert_eq!(parse_combo("ctrl+alt+`").unwrap(), "Ctrl+Alt+Backquote");
    }

    #[test]
    fn unsafe_or_odd_combos_are_refused() {
        for bad in ["", "Space", "Shift+A", "Ctrl+", "+A", "Ctrl+Ctrl+A", "Hyper+A", "Ctrl+F13", "Ctrl+F0", "Ctrl+Esc", "CmdOrCtrl+Ctrl+A", "Ctrl+fx", "Ctrl+ab"] {
            assert!(parse_combo(bad).is_err(), "{bad} should be refused");
        }
        assert!(parse_combo(&"Ctrl+".repeat(20)).is_err());
    }

    #[test]
    fn canonical_combos_parse_again_unchanged() {
        for c in ["Ctrl+Shift+Space", "CmdOrCtrl+Alt+K", "Alt+Super+Shift+F12"] {
            assert_eq!(parse_combo(c).unwrap(), c);
        }
    }

    #[test]
    fn labels() {
        let l = label("CmdOrCtrl+Shift+Space");
        assert!(l == "Ctrl+Shift+Space" || l == "Cmd+Shift+Space");
    }
}
