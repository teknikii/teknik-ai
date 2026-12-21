//! The system `ssh` for remote folders (contracts sections 32 and 33). Teknik never has an SSH client of its own:
//! the user's `~/.ssh/config`, keys, agent, ProxyJump and known_hosts all apply. This file only checks the target
//! the user typed and builds argument LISTS (never a local shell string). It never reads or stores keys, never
//! passes `-i`, and never turns host key checking off.
use std::path::{Path, PathBuf};

/// Most characters a target may have (contract section 32).
const MAX_TARGET: usize = 255;
/// Most characters a remote folder path may have (same as `meta.folder`, contract section 27).
const MAX_PATH: usize = 1024;

pub const BAD_TARGET: &str = "not a valid ssh target";

/// An ssh target the user typed, checked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    /// As typed, without a path: `me@vps`, `me@vps:2222`, `vps-alias`, `ssh://me@vps:2222`, `me@[::1]:22`.
    /// Window labels, the `?remote=` address and the recent list use this.
    pub display: String,
    /// What goes to ssh after `--`. OpenSSH reads `host:port` as a host name, so a port becomes an ssh:// URI.
    pub dest: String,
    /// The host name alone, for titles and messages ("Install teknik on vps").
    pub host: String,
}

fn bad_char(c: char) -> bool {
    c.is_whitespace() || c.is_control() || matches!(c, '\'' | '"' | ';' | '`' | '$' | '|' | '&' | '<' | '>' | '\\')
}

fn host_ok(h: &str) -> bool {
    !h.is_empty() && h.len() <= 253 && !h.starts_with('-') && h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

fn user_ok(u: &str) -> bool {
    !u.is_empty() && !u.starts_with('-') && u.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'))
}

fn port_ok(p: &str) -> bool {
    !p.is_empty() && p.len() <= 5 && p.chars().all(|c| c.is_ascii_digit()) && p.parse::<u32>().map(|n| (1..=65535).contains(&n)).unwrap_or(false)
}

/// A remote folder path: absolute, `~` or `~/...`, at most 1024 characters, no control characters.
pub fn check_path(p: &str) -> Result<String, String> {
    let ok = !p.is_empty()
        && p.chars().count() <= MAX_PATH
        && !p.chars().any(|c| c.is_control())
        && (p.starts_with('/') || p == "~" || p.starts_with("~/"));
    if ok {
        Ok(p.to_string())
    } else {
        Err(format!("\"{p}\" is not a folder path on the remote (start it with / or ~/)"))
    }
}

/// Host part after the optional `user@`: `host`, `host:port`, `[v6]` or `[v6]:port`. Returns (host, port).
fn split_host_port(rest: &str) -> Option<(String, Option<String>)> {
    if let Some(inner) = rest.strip_prefix('[') {
        let end = inner.find(']')?;
        let host = &inner[..end];
        if host.is_empty() || !host.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.') {
            return None;
        }
        let after = &inner[end + 1..];
        let port = match after.strip_prefix(':') {
            Some(p) if port_ok(p) => Some(p.to_string()),
            Some(_) => return None,
            None if after.is_empty() => None,
            None => return None,
        };
        return Some((format!("[{host}]"), port));
    }
    let (host, port) = match rest.split_once(':') {
        Some((h, p)) if port_ok(p) => (h, Some(p.to_string())),
        Some(_) => return None,
        None => (rest, None),
    };
    host_ok(host).then(|| (host.to_string(), port))
}

/// Parse `[user@]host[:port][:/path]`, an ssh config alias, `ssh://[user@]host[:port][/path]` or IPv6 in brackets.
/// Returns the target and the path when one was given. Anything that could reach ssh as an option or a shell word
/// (`-oProxyCommand=...`, `host;rm`, quotes, spaces) is refused with "not a valid ssh target".
pub fn parse(input: &str) -> Result<(Target, Option<String>), String> {
    let s = input;
    if s.is_empty() || s.chars().count() > MAX_TARGET || s.starts_with('-') || s.chars().any(bad_char) {
        return Err(BAD_TARGET.into());
    }
    let bad = || BAD_TARGET.to_string();
    if let Some(rest) = s.strip_prefix("ssh://") {
        let (auth, path) = match rest.find('/') {
            Some(i) => (&rest[..i], Some(rest[i..].to_string())),
            None => (rest, None),
        };
        let (user, hp) = match auth.rsplit_once('@') {
            Some((u, h)) => (Some(u), h),
            None => (None, auth),
        };
        if user.is_some_and(|u| !user_ok(u)) {
            return Err(bad());
        }
        let (host, _port) = split_host_port(hp).ok_or_else(bad)?;
        let display = format!("ssh://{auth}");
        // `ssh://host/` has no path; `ssh://host/srv/app` has `/srv/app`.
        let path = match path {
            Some(p) if p.len() > 1 => Some(check_path(&p)?),
            _ => None,
        };
        return Ok((Target { dest: display.clone(), display, host: host.trim_matches(['[', ']']).to_string() }, path));
    }
    // The path starts at the first ":/" or ":~" outside brackets.
    let mut depth = 0i32;
    let mut cut = None;
    let b = s.as_bytes();
    for i in 0..b.len() {
        match b[i] {
            b'[' => depth += 1,
            b']' => depth -= 1,
            b':' if depth == 0 && matches!(b.get(i + 1), Some(b'/') | Some(b'~')) => {
                cut = Some(i);
                break;
            }
            _ => {}
        }
    }
    let (t, path) = match cut {
        Some(i) => (&s[..i], Some(check_path(&s[i + 1..])?)),
        None => (s, None),
    };
    let (user, hp) = match t.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, t),
    };
    if user.is_some_and(|u| !user_ok(u)) {
        return Err(bad());
    }
    let (host, port) = split_host_port(hp).ok_or_else(bad)?;
    let at = user.map(|u| format!("{u}@")).unwrap_or_default();
    let dest = match (&port, host.starts_with('[')) {
        (Some(p), _) => format!("ssh://{at}{host}:{p}"),
        (None, true) => format!("ssh://{at}{host}"),
        (None, false) => format!("{at}{host}"),
    };
    Ok((Target { display: t.to_string(), dest, host: host.trim_matches(['[', ']']).to_string() }, path))
}

/// A target with no path (the `?remote=` address, `remote_connect`, the recent list).
pub fn target(input: &str) -> Result<Target, String> {
    match parse(input)? {
        (t, None) if t.display == input => Ok(t),
        _ => Err(BAD_TARGET.into()),
    }
}

/// `TEKNIK_SSH_BIN` (tests, non-standard installs) or the system `ssh`.
pub fn ssh_bin() -> String {
    std::env::var("TEKNIK_SSH_BIN").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "ssh".into())
}

/// `<TEKNIK_HOME>/run/ssh` on POSIX: `$TEKNIK_HOME`, else `~/.local/share/teknik` (contract section 30). The same
/// folder `teknik code --ssh` uses, so the desktop and the terminal share one connection per host.
pub fn control_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        return None;
    }
    let home = std::env::var_os("TEKNIK_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").filter(|v| !v.is_empty()).map(|h| Path::new(&h).join(".local/share/teknik")))?;
    Some(home.join("run").join("ssh"))
}

/// Create the ControlPath folder with mode 0700. None (no connection sharing) when it cannot be made private.
pub fn ensure_control_dir() -> Option<PathBuf> {
    let dir = control_dir()?;
    std::fs::create_dir_all(&dir).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).ok()?;
    }
    Some(dir)
}

/// Options every ssh run gets. `batch`: BatchMode, so ssh fails with a message instead of asking (used only when
/// the askpass program is missing; normally the app answers ssh's questions through askpass, see `askpass.rs`).
/// Connection sharing only on POSIX (Windows OpenSSH has no ControlMaster): after one sign-in, the terminal and
/// later windows for the same host reuse the connection, so a password is asked once per session.
pub fn opts(control: Option<&Path>, batch: bool) -> Vec<String> {
    let mut v: Vec<String> = Vec::new();
    if batch {
        v.extend(["-o".to_string(), "BatchMode=yes".to_string()]);
    }
    v.extend(["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"].iter().map(|s| s.to_string()));
    if let Some(dir) = control {
        v.extend([
            "-o".into(),
            "ControlMaster=auto".into(),
            "-o".into(),
            format!("ControlPath={}", dir.join("%C").display()),
            "-o".into(),
            "ControlPersist=60".into(),
        ]);
    }
    v
}

/// Options for a run that may ask (through askpass, or in the terminal's own PTY).
pub fn interactive_opts(control: Option<&Path>) -> Vec<String> {
    opts(control, false)
}

/// One word for POSIX sh: `'...'` with `'` written as `'\''`.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The command ssh runs on the remote: `sh -lc '<script>'`, the script finding `teknik` on PATH or in
/// `~/.local/bin` and passing every argument quoted (contract section 32).
pub fn remote_cmd(args: &[&str]) -> String {
    let quoted: Vec<String> = args.iter().map(|a| sh_quote(a)).collect();
    let script = format!(r#"T=$(command -v teknik || echo "$HOME/.local/bin/teknik"); exec "$T" {}"#, quoted.join(" "));
    format!("sh -lc {}", sh_quote(&script))
}

/// argv (after the program) for the JSON-RPC helper: `ssh -T [opts] -- <dest> "<remote cmd> remote --stdio"`.
/// `batch` only when there is no askpass program to answer ssh's questions.
pub fn rpc_args(t: &Target, control: Option<&Path>, batch: bool) -> Vec<String> {
    let mut v = vec!["-T".to_string()];
    v.extend(opts(control, batch));
    v.push("--".into());
    v.push(t.dest.clone());
    v.push(remote_cmd(&["remote", "--stdio"]));
    v
}

/// argv for a terminal in the remote folder: `ssh -t [opts] -- <dest> "cd '<cwd>' && exec \"${SHELL:-sh}\" -l"`,
/// run in a local PTY so resize, colours and job control go through ssh's own window-change handling. No BatchMode:
/// the terminal is a real terminal, so ssh asks there (password, host key) when the connection is not shared yet.
pub fn pty_args(t: &Target, control: Option<&Path>, cwd: &str) -> Vec<String> {
    let mut v = vec!["-t".to_string()];
    v.extend(interactive_opts(control));
    v.push("--".into());
    v.push(t.dest.clone());
    let cd = match cwd {
        "~" | "" => "cd".to_string(),
        c => match c.strip_prefix("~/") {
            Some(rest) => format!("cd \"$HOME\"/{}", sh_quote(rest)),
            None => format!("cd {}", sh_quote(c)),
        },
    };
    v.push(format!(r#"{cd} && exec "${{SHELL:-sh}}" -l"#));
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: &str) -> Target {
        parse(s).unwrap_or_else(|e| panic!("{s}: {e}")).0
    }

    #[test]
    fn accepts_the_target_forms() {
        assert_eq!(t("vps"), Target { display: "vps".into(), dest: "vps".into(), host: "vps".into() });
        assert_eq!(t("me@vps.example.com").dest, "me@vps.example.com");
        assert_eq!(t("me@vps:2222").dest, "ssh://me@vps:2222");
        assert_eq!(t("me@vps:2222").display, "me@vps:2222");
        assert_eq!(t("me@vps:2222").host, "vps");
        assert_eq!(t("ssh://me@vps:2222").dest, "ssh://me@vps:2222");
        assert_eq!(t("me@[2001:db8::1]:22").dest, "ssh://me@[2001:db8::1]:22");
        assert_eq!(t("[::1]").dest, "ssh://[::1]");
        assert_eq!(t("[::1]").host, "::1");
        assert_eq!(t("my_alias-2").dest, "my_alias-2");
    }

    #[test]
    fn splits_a_path() {
        assert_eq!(parse("me@vps:/srv/app").unwrap(), (t("me@vps"), Some("/srv/app".into())));
        assert_eq!(parse("me@vps:2222:/srv/app").unwrap().1.as_deref(), Some("/srv/app"));
        assert_eq!(parse("me@vps:2222:/srv/app").unwrap().0.dest, "ssh://me@vps:2222");
        assert_eq!(parse("vps:~/site").unwrap().1.as_deref(), Some("~/site"));
        assert_eq!(parse("me@[::1]:22:/x").unwrap().1.as_deref(), Some("/x"));
        assert_eq!(parse("ssh://me@vps:2222/srv/app").unwrap().1.as_deref(), Some("/srv/app"));
        assert_eq!(parse("ssh://me@vps/").unwrap().1, None);
        assert_eq!(parse("vps:/a@b").unwrap().0.display, "vps");
    }

    #[test]
    fn refuses_unsafe_targets() {
        for bad in [
            "",
            "-oProxyCommand=sh",
            "-p22",
            "host;rm -rf ~",
            "host;rm",
            "host rm",
            "host\trm",
            "host\nrm",
            "'host'",
            "\"host\"",
            "host`id`",
            "host$(id)",
            "host|id",
            "host&",
            "host>x",
            "host<x",
            "me@-oProxyCommand=x",
            "-me@host",
            "host:abc",
            "host:0",
            "host:70000",
            "[::1]x",
            "[zz]",
            "ssh://me@-x",
            "a@b@",
            "vps:relative/path",
        ] {
            assert!(parse(bad).is_err(), "{bad:?} should be refused");
        }
        assert!(parse(&format!("me@{}", "a".repeat(253))).is_err(), "256 characters");
        assert!(parse(&format!("me@{}", "a".repeat(252))).is_ok(), "255 characters");
        assert!(parse(&"a".repeat(254)).is_err(), "host names stop at 253");
        assert_eq!(parse("-x").unwrap_err(), BAD_TARGET);
    }

    #[test]
    fn target_alone_has_no_path() {
        assert!(target("me@vps").is_ok());
        assert!(target("me@vps:/srv").is_err());
    }

    #[test]
    fn paths() {
        for ok in ["/", "/srv/my app", "~", "~/site"] {
            assert!(check_path(ok).is_ok(), "{ok}");
        }
        for bad in ["", "srv", "~me/x", "/a\nb", "/a\0b"] {
            assert!(check_path(bad).is_err(), "{bad:?}");
        }
        assert!(check_path(&format!("/{}", "a".repeat(1024))).is_err());
    }

    #[test]
    fn rpc_argv_asks_through_askpass_with_the_target_after_dashdash() {
        let dir = PathBuf::from("/home/me/.local/share/teknik/run/ssh");
        let a = rpc_args(&t("me@vps:2222"), Some(&dir), false);
        assert_eq!(a[0], "-T");
        assert!(!a.iter().any(|x| x.contains("BatchMode")), "questions go to the window through askpass");
        assert!(rpc_args(&t("vps"), None, true).windows(2).any(|w| w == ["-o", "BatchMode=yes"]), "BatchMode only without askpass");
        assert!(a.windows(2).any(|w| w == ["-o", "ServerAliveInterval=15"]));
        assert!(a.windows(2).any(|w| w == ["-o", "ServerAliveCountMax=3"]));
        assert!(a.windows(2).any(|w| w == ["-o", "ControlMaster=auto"]));
        assert!(a.windows(2).any(|w| w[1] == "ControlPath=/home/me/.local/share/teknik/run/ssh/%C"));
        assert!(a.windows(2).any(|w| w == ["-o", "ControlPersist=60"]));
        let dd = a.iter().position(|x| x == "--").unwrap();
        assert_eq!(a[dd + 1], "ssh://me@vps:2222");
        assert_eq!(a.len(), dd + 3, "nothing but the remote command after the target");
        assert!(a[dd + 2].starts_with("sh -lc '"));
        for x in &a {
            assert!(!x.contains("StrictHostKeyChecking"), "never overrides host key checking");
            assert!(!x.contains("UserKnownHostsFile"));
            assert_ne!(x, "-i", "never picks a key");
        }
        // No ControlMaster without a control folder (Windows).
        let w = rpc_args(&t("vps"), None, false);
        assert!(!w.iter().any(|x| x.contains("Control")));
    }

    #[test]
    fn control_folder_only_on_posix() {
        if cfg!(windows) {
            assert_eq!(control_dir(), None);
        } else if std::env::var_os("TEKNIK_HOME").is_none() && std::env::var_os("HOME").is_some() {
            assert!(control_dir().unwrap().ends_with(".local/share/teknik/run/ssh"));
        }
    }

    #[test]
    fn remote_command_quotes_every_argument() {
        assert_eq!(
            remote_cmd(&["remote", "--stdio"]),
            r#"sh -lc 'T=$(command -v teknik || echo "$HOME/.local/bin/teknik"); exec "$T" '\''remote'\'' '\''--stdio'\'''"#
        );
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
        assert_eq!(sh_quote(""), "''");
    }

    #[test]
    fn remote_command_runs_in_posix_sh() {
        // The quoted script must survive a real sh: with a stand-in `teknik` on PATH it prints its arguments.
        if cfg!(windows) || !Path::new("/bin/sh").exists() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("teknik-ssh-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("teknik");
        std::fs::write(&fake, "#!/bin/sh\nfor a in \"$@\"; do printf '[%s]' \"$a\"; done\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let cmd = remote_cmd(&["remote", "--stdio", "it's $HOME"]);
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(&cmd)
            .env("PATH", format!("{}:/usr/bin:/bin", dir.display()))
            .output()
            .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(String::from_utf8_lossy(&out.stdout), "[remote][--stdio][it's $HOME]");
    }

    #[test]
    fn terminal_argv() {
        let a = pty_args(&t("me@vps"), None, "/srv/my app's");
        assert_eq!(a[0], "-t");
        assert!(!a.iter().any(|x| x.contains("BatchMode")), "the terminal asks in the terminal");
        let dd = a.iter().position(|x| x == "--").unwrap();
        assert_eq!(a[dd + 1], "me@vps");
        assert_eq!(a[dd + 2], r#"cd '/srv/my app'\''s' && exec "${SHELL:-sh}" -l"#);
        assert_eq!(pty_args(&t("vps"), None, "~/site").last().unwrap(), r#"cd "$HOME"/'site' && exec "${SHELL:-sh}" -l"#);
        assert_eq!(pty_args(&t("vps"), None, "~").last().unwrap(), r#"cd && exec "${SHELL:-sh}" -l"#);
    }
}
