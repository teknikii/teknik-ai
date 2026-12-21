//! "Open in Teknik" from the file manager, the launcher and jump list entries, and the command line arguments
//! behind them.
//!
//! Arguments (first launch or a second launch through single instance):
//! - `--code <dir>`: the Code view on that folder (handled in lib.rs, contract section 28).
//! - `--attach <file>`: a new chat with the file attached (pictures up to 10 MB, text files up to 512 KB).
//! - `--new-chat`, `--quick-ask`, `--open-code` (the folder picker), `--computer` (This computer).
//!
//! File manager entries are per user and exist only while Settings > Desktop > "Open in Teknik" is on (turning it
//! off removes them; nothing needs admin rights):
//! - Linux: a hidden `.desktop` entry for folders (so "Open with" lists Teknik, never as the default), a Nautilus
//!   script and Dolphin service menus (KDE 5 and 6).
//! - Windows: `HKCU\Software\Classes` context menu entries for folders, folder backgrounds and files.
//! - macOS: not done (a Services entry needs an NSServices provider in the app; Tauri has no hook for it yet).
//!
//! The Windows jump list (New chat, Quick ask, Open Code, This computer) is the app's own list and is always set.
//! The Linux launcher actions come from the .deb's desktop file (src-tauri/linux/teknik.desktop).
use std::path::{Path, PathBuf};

use base64::Engine;
use serde_json::json;
use tauri::AppHandle;

pub const CONFIRM_TEXT: &str = "Add \"Open in Teknik\" to your file manager? Folders open in the Code view and files are attached to a new chat. You can remove it again in Settings.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Arg {
    Attach(PathBuf),
    NewChat,
    QuickAsk,
    OpenCode,
    Computer,
}

/// The first of our arguments in a command line (program name first). `--code` is not ours (lib.rs).
pub fn parse_args(args: &[String], cwd: &Path) -> Option<Arg> {
    let mut it = args.iter().skip(1);
    while let Some(a) = it.next() {
        let attach = if a == "--attach" { it.next().cloned() } else { a.strip_prefix("--attach=").map(str::to_string) };
        if let Some(f) = attach {
            if f.trim().is_empty() {
                return None;
            }
            let p = PathBuf::from(f);
            return Some(Arg::Attach(if p.is_absolute() { p } else { cwd.join(p) }));
        }
        match a.as_str() {
            "--new-chat" => return Some(Arg::NewChat),
            "--quick-ask" => return Some(Arg::QuickAsk),
            "--open-code" => return Some(Arg::OpenCode),
            "--computer" => return Some(Arg::Computer),
            _ => {}
        }
    }
    None
}

pub fn run_arg(app: &AppHandle, arg: Arg) {
    match arg {
        Arg::Attach(p) => attach(app, &p),
        Arg::NewChat => super::open_target(app, "new"),
        Arg::QuickAsk => super::quick::show(app),
        // The Code view's folder picker (one function to point elsewhere when the Code view moves).
        Arg::OpenCode => crate::code::pick_and_open(app, None),
        Arg::Computer => crate::core_here::open_computer_or_offer(app, None),
    }
}

pub const MAX_IMAGE: u64 = 10 * 1024 * 1024;
pub const MAX_TEXT: u64 = 512 * 1024;

/// Picture types the chat can attach, by extension.
pub fn image_type(name: &str) -> Option<&'static str> {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase())?;
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    })
}

/// What the page gets for a file: `{name, type, data}` (base64) for a picture, `{name, text}` for a text file,
/// `{name, error}` otherwise (`too_big`, `not_supported`, `unreadable`).
pub fn attachment(name: &str, size: u64, read: impl FnOnce() -> std::io::Result<Vec<u8>>) -> serde_json::Value {
    if let Some(t) = image_type(name) {
        if size > MAX_IMAGE {
            return json!({ "name": name, "error": "too_big" });
        }
        return match read() {
            Ok(b) => json!({ "name": name, "type": t, "data": base64::engine::general_purpose::STANDARD.encode(b) }),
            Err(_) => json!({ "name": name, "error": "unreadable" }),
        };
    }
    if size > MAX_TEXT {
        return json!({ "name": name, "error": "too_big" });
    }
    match read() {
        Ok(b) if !b.contains(&0) => match String::from_utf8(b) {
            Ok(text) => json!({ "name": name, "text": text }),
            Err(_) => json!({ "name": name, "error": "not_supported" }),
        },
        Ok(_) => json!({ "name": name, "error": "not_supported" }),
        Err(_) => json!({ "name": name, "error": "unreadable" }),
    }
}

/// `--attach <file>`: the main window opens a new chat with the file (the owner chose this file in the file
/// manager or typed it, so its content goes to the page they use).
fn attach(app: &AppHandle, path: &Path) {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
    let payload = match std::fs::metadata(path) {
        Ok(m) if m.is_dir() => {
            // A folder handed to --attach opens in the Code view instead.
            crate::code::open_window(app, path);
            return;
        }
        Ok(m) => attachment(&name, m.len(), || std::fs::read(path)),
        Err(_) => json!({ "name": name, "error": "unreadable" }),
    };
    super::show_main(app);
    super::queue(app, "attach", payload);
}

/* ------------------------------------------------------------------ which program to start --------------------- */

/// The program the entries start: the AppImage file itself when running from one (its mounted copy is temporary).
pub fn program() -> Option<PathBuf> {
    if let Some(a) = std::env::var_os("APPIMAGE").filter(|a| !a.is_empty()) {
        return Some(PathBuf::from(a));
    }
    std::env::current_exe().ok()
}

/* ------------------------------------------------------------------ Linux --------------------------------------- */

/// One argument for a desktop entry's Exec line (freedesktop rules: quoted, with `"`, `` ` ``, `$` and `\`
/// escaped, and `%` doubled).
pub fn desktop_quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' | '`' | '$' | '\\' => {
                out.push('\\');
                out.push(c);
            }
            '%' => out.push_str("%%"),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// One argument for a POSIX shell (single quotes).
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

const MARK: &str = "Added by Teknik (Settings > Desktop > Open in Teknik). Turning that off removes this file.";

/// The files for Linux file managers: (path under the home folder, content, executable).
pub fn linux_files(exe: &str) -> Vec<(&'static str, String, bool)> {
    let q = desktop_quote(exe);
    let open_with = format!(
        "[Desktop Entry]\n# {MARK}\nType=Application\nName=Teknik\nGenericName=Open in Teknik\nComment=Open this folder in the Code view\nExec={q} --code %f\nIcon=teknik\nMimeType=inode/directory;\nNoDisplay=true\nTerminal=false\n"
    );
    let nautilus = format!(
        "#!/bin/sh\n# {MARK}\nprintf '%s\\n' \"$NAUTILUS_SCRIPT_SELECTED_FILE_PATHS\" | while IFS= read -r p; do\n  [ -n \"$p\" ] || continue\n  if [ -d \"$p\" ]; then {s} --code \"$p\"; else {s} --attach \"$p\"; fi\ndone\n",
        s = sh_quote(exe)
    );
    let folder_menu = |extra: &str| {
        format!(
            "[Desktop Entry]\n# {MARK}\nType=Service\n{extra}MimeType=inode/directory;\nActions=teknikOpen;\nX-KDE-Priority=TopLevel\n\n[Desktop Action teknikOpen]\nName=Open in Teknik\nIcon=teknik\nExec={q} --code %f\n"
        )
    };
    let file_menu = |extra: &str| {
        format!(
            "[Desktop Entry]\n# {MARK}\nType=Service\n{extra}MimeType=all/allfiles;\nActions=teknikAttach;\n\n[Desktop Action teknikAttach]\nName=Open in Teknik\nIcon=teknik\nExec={q} --attach %f\n"
        )
    };
    let kf5 = "X-KDE-ServiceTypes=KonqPopupMenu/Plugin\n";
    vec![
        (".local/share/applications/sh.teknik.app.open.desktop", open_with, false),
        (".local/share/nautilus/scripts/Open in Teknik", nautilus, true),
        (".local/share/kio/servicemenus/teknik-open-folder.desktop", folder_menu(""), true),
        (".local/share/kio/servicemenus/teknik-attach-file.desktop", file_menu(""), true),
        (".local/share/kservices5/ServiceMenus/teknik-open-folder.desktop", folder_menu(kf5), false),
        (".local/share/kservices5/ServiceMenus/teknik-attach-file.desktop", file_menu(kf5), false),
    ]
}

#[cfg(all(unix, not(target_os = "macos")))]
fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn install_linux() -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let home = home().ok_or("No home folder.")?;
    let exe = program().ok_or("Teknik could not find its own program file.")?;
    for (rel, content, exec) in linux_files(&exe.to_string_lossy()) {
        let p = home.join(rel);
        if let Some(dir) = p.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        std::fs::write(&p, content).map_err(|e| format!("{}: {e}", p.display()))?;
        let mode = if exec { 0o755 } else { 0o644 };
        let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode));
    }
    refresh_linux(&home);
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn remove_linux() {
    let Some(home) = home() else { return };
    for (rel, _, _) in linux_files("") {
        let p = home.join(rel);
        // Only our own files (they carry the mark).
        if std::fs::read_to_string(&p).map(|t| t.contains(MARK)).unwrap_or(false) {
            let _ = std::fs::remove_file(&p);
        }
    }
    refresh_linux(&home);
}

/// Lets the desktop see the change now (both tools are optional).
#[cfg(all(unix, not(target_os = "macos")))]
fn refresh_linux(home: &Path) {
    let apps = home.join(".local/share/applications");
    for cmd in [("update-desktop-database", vec![apps.to_string_lossy().into_owned()]), ("kbuildsycoca6", vec![]), ("kbuildsycoca5", vec![])] {
        if let Ok(mut c) = std::process::Command::new(cmd.0).args(&cmd.1).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn() {
            std::thread::spawn(move || {
                let _ = c.wait();
            });
        }
    }
}

/* ------------------------------------------------------------------ Windows ------------------------------------- */

/// A registry value under HKEY_CURRENT_USER: (key, value name or "" for the default value, data).
pub type RegValue = (String, &'static str, String);

/// Top keys our entries live under (removed as whole trees when the setting is turned off).
pub const REG_KEYS: [&str; 3] = [
    r"Software\Classes\Directory\shell\Teknik",
    r"Software\Classes\Directory\Background\shell\Teknik",
    r"Software\Classes\*\shell\Teknik",
];

/// One argument for a Windows command line (quoted, inner quotes escaped).
pub fn win_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\\\""))
}

/// The context menu entries: folders and folder backgrounds open in the Code view, files are attached.
pub fn registry_values(exe: &str) -> Vec<RegValue> {
    let q = win_quote(exe);
    let icon = format!("{exe},0");
    let mut v = Vec::new();
    for (key, arg) in [(REG_KEYS[0], "--code \"%1\""), (REG_KEYS[1], "--code \"%V\""), (REG_KEYS[2], "--attach \"%1\"")] {
        v.push((key.to_string(), "", "Open in Teknik".to_string()));
        v.push((key.to_string(), "Icon", icon.clone()));
        v.push((format!(r"{key}\command"), "", format!("{q} {arg}")));
    }
    v
}

/// Jump list tasks (Windows) and launcher actions: (title, argument).
pub const TASKS: [(&str, &str); 4] = [
    ("New chat", "--new-chat"),
    ("Quick ask", "--quick-ask"),
    ("Open Code", "--open-code"),
    ("This computer", "--computer"),
];

/* ------------------------------------------------------------------ on and off ---------------------------------- */

#[cfg(all(unix, not(target_os = "macos")))]
pub fn install(_app: &AppHandle) -> Result<(), String> {
    install_linux()
}

#[cfg(windows)]
pub fn install(_app: &AppHandle) -> Result<(), String> {
    let exe = program().ok_or("Teknik could not find its own program file.")?;
    super::win::set_values(&registry_values(&exe.to_string_lossy()))
}

#[cfg(not(any(windows, all(unix, not(target_os = "macos")))))]
pub fn install(_app: &AppHandle) -> Result<(), String> {
    Err("Open in Teknik is not available on this system yet.".into())
}

pub fn remove(_app: &AppHandle) {
    #[cfg(all(unix, not(target_os = "macos")))]
    remove_linux();
    #[cfg(windows)]
    super::win::delete_trees(&REG_KEYS);
}

/// At start: the jump list, and the file manager entries rewritten while the setting is on (the program may have
/// moved: a new AppImage, an update to another folder).
pub fn setup(app: &AppHandle) {
    #[cfg(windows)]
    if let Some(exe) = program() {
        let exe = exe.to_string_lossy().into_owned();
        std::thread::spawn(move || {
            if let Err(e) = super::win::set_jump_list(&exe, &TASKS) {
                eprintln!("Teknik: could not set the jump list: {e}");
            }
        });
    }
    if super::read(app).open_with {
        if let Err(e) = install(app) {
            eprintln!("Teknik: could not refresh Open in Teknik: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn arguments() {
        let cwd = Path::new("/home/me");
        assert_eq!(parse_args(&v(&["teknik", "--attach", "notes.txt"]), cwd), Some(Arg::Attach("/home/me/notes.txt".into())));
        assert_eq!(parse_args(&v(&["teknik", "--attach=/tmp/a b.png"]), cwd), Some(Arg::Attach("/tmp/a b.png".into())));
        assert_eq!(parse_args(&v(&["teknik", "--quick-ask"]), cwd), Some(Arg::QuickAsk));
        assert_eq!(parse_args(&v(&["teknik", "--new-chat"]), cwd), Some(Arg::NewChat));
        assert_eq!(parse_args(&v(&["teknik", "--open-code"]), cwd), Some(Arg::OpenCode));
        assert_eq!(parse_args(&v(&["teknik", "--computer"]), cwd), Some(Arg::Computer));
        assert_eq!(parse_args(&v(&["teknik", "--code", "/x"]), cwd), None, "--code is lib.rs's");
        assert_eq!(parse_args(&v(&["teknik", "--attach"]), cwd), None);
        assert_eq!(parse_args(&v(&["teknik", "--attach", " "]), cwd), None);
        assert_eq!(parse_args(&v(&["--quick-ask"]), cwd), None, "the program name is not an argument");
        assert_eq!(parse_args(&v(&["teknik", "--minimized"]), cwd), None);
    }

    #[test]
    fn attachments() {
        assert_eq!(image_type("a.PNG"), Some("image/png"));
        assert_eq!(image_type("a.tar.gz"), None);
        assert_eq!(image_type("noext"), None);
        let pic = attachment("p.png", 3, || Ok(vec![1, 2, 3]));
        assert_eq!(pic, json!({"name": "p.png", "type": "image/png", "data": "AQID"}));
        assert_eq!(attachment("big.jpg", MAX_IMAGE + 1, || panic!("not read"))["error"], "too_big");
        assert_eq!(attachment("n.md", 5, || Ok(b"# Hi\n".to_vec())), json!({"name": "n.md", "text": "# Hi\n"}));
        assert_eq!(attachment("bin.dat", 3, || Ok(vec![0, 1, 2]))["error"], "not_supported");
        assert_eq!(attachment("bad.txt", 2, || Ok(vec![0xff, 0xfe]))["error"], "not_supported");
        assert_eq!(attachment("huge.log", MAX_TEXT + 1, || panic!("not read"))["error"], "too_big");
        assert_eq!(attachment("x.txt", 1, || Err(std::io::Error::other("no")))["error"], "unreadable");
    }

    #[test]
    fn desktop_files() {
        assert_eq!(desktop_quote("/opt/Teknik $1/te\"k%"), r#""/opt/Teknik \$1/te\"k%%""#);
        assert_eq!(sh_quote("/a/it's"), r"'/a/it'\''s'");
        let files = linux_files("/usr/bin/teknik");
        assert_eq!(files.len(), 6);
        let (path, open_with, exec) = &files[0];
        assert_eq!(*path, ".local/share/applications/sh.teknik.app.open.desktop");
        assert!(!exec);
        assert!(open_with.contains("Exec=\"/usr/bin/teknik\" --code %f\n"));
        assert!(open_with.contains("MimeType=inode/directory;\n") && open_with.contains("NoDisplay=true\n"));
        let (_, script, exec) = &files[1];
        assert!(*exec && script.starts_with("#!/bin/sh\n"));
        assert!(script.contains("'/usr/bin/teknik' --code \"$p\"") && script.contains("'/usr/bin/teknik' --attach \"$p\""));
        for (_, content, _) in &files {
            assert!(content.contains(MARK), "every file carries the mark, so turning off removes only ours");
        }
        assert!(files[2].1.contains("Exec=\"/usr/bin/teknik\" --code %f") && files[2].2, "KDE 6 service menus must be executable");
        assert!(files[3].1.contains("MimeType=all/allfiles;") && files[3].1.contains("--attach %f"));
        assert!(files[4].1.contains("X-KDE-ServiceTypes=KonqPopupMenu/Plugin"));
    }

    #[test]
    fn windows_entries() {
        assert_eq!(win_quote(r"C:\Program Files\Teknik\teknik.exe"), r#""C:\Program Files\Teknik\teknik.exe""#);
        let v = registry_values(r"C:\Users\me\AppData\Local\Teknik\teknik.exe");
        assert_eq!(v.len(), 9);
        assert!(v.iter().all(|(k, _, _)| k.starts_with(r"Software\Classes\")), "per user only (HKCU), no admin");
        assert!(v.iter().all(|(k, _, _)| REG_KEYS.iter().any(|r| k == r || k.starts_with(&format!(r"{r}\")))), "removing REG_KEYS removes everything");
        assert!(v.contains(&(r"Software\Classes\Directory\shell\Teknik\command".into(), "", r#""C:\Users\me\AppData\Local\Teknik\teknik.exe" --code "%1""#.into())));
        assert!(v.contains(&(r"Software\Classes\Directory\Background\shell\Teknik\command".into(), "", r#""C:\Users\me\AppData\Local\Teknik\teknik.exe" --code "%V""#.into())));
        assert!(v.contains(&(r"Software\Classes\*\shell\Teknik\command".into(), "", r#""C:\Users\me\AppData\Local\Teknik\teknik.exe" --attach "%1""#.into())));
        assert!(v.contains(&(r"Software\Classes\*\shell\Teknik".into(), "", "Open in Teknik".into())));
    }

    #[test]
    fn tasks_have_arguments_we_handle() {
        let cwd = Path::new("/");
        for (title, arg) in TASKS {
            assert!(!title.is_empty());
            assert!(parse_args(&v(&["teknik", arg]), cwd).is_some(), "{arg}");
        }
    }
}
