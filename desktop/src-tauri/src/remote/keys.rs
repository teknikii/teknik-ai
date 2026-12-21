//! "Use an SSH key for this computer" (contract section 33, "SSH key setup"), the parts that need no Tauri.
//!
//! Teknik only ever reads PUBLIC keys (`~/.ssh/*.pub`). A new key is made by the system `ssh-keygen` (ed25519, at
//! `~/.ssh/id_ed25519`, never over an existing file; its passphrase goes to ssh-keygen through the askpass prompt,
//! never on a command line). Installing puts the public key line in `~/.ssh/authorized_keys` on the remote, with
//! `ssh-copy-id` when it is here, else with one `sh -c` over the system ssh that creates the folder and file with
//! modes 700 and 600, skips a key that is already there and appends otherwise.
use std::path::{Path, PathBuf};

use super::ssh::{self, Target};

/// The key files looked for, best first.
pub const KEY_NAMES: &[&str] = &["id_ed25519", "id_ecdsa", "id_ed25519_sk", "id_ecdsa_sk", "id_rsa"];
pub const DEFAULT_KEY: &str = "id_ed25519";
/// Printed by the install script so the app knows what happened.
pub const ADDED: &str = "TEKNIK-KEY-ADDED";
pub const PRESENT: &str = "TEKNIK-KEY-PRESENT";
const MAX_PUB: u64 = 16 * 1024;

/// `~/.ssh` (`USERPROFILE\.ssh` on Windows). `TEKNIK_SSH_DIR` overrides it (tests).
pub fn ssh_dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("TEKNIK_SSH_DIR").filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(d));
    }
    let home = if cfg!(windows) { std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) } else { std::env::var_os("HOME") };
    home.filter(|h| !h.is_empty()).map(|h| PathBuf::from(h).join(".ssh"))
}

/// A public key line that is safe to put in authorized_keys: one line, a known type, base64 data, an optional
/// comment without control characters. Returns (type, the line trimmed).
pub fn public_key(text: &str) -> Option<(String, String)> {
    let line = text.trim();
    if line.is_empty() || line.len() > MAX_PUB as usize || line.chars().any(|c| c.is_control()) {
        return None;
    }
    let mut parts = line.splitn(3, ' ');
    let kind = parts.next()?;
    let data = parts.next()?;
    let known = kind.starts_with("ssh-") || kind.starts_with("ecdsa-sha2-") || kind.starts_with("sk-");
    let kind_ok = kind.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '@' | '.'));
    let data_ok = data.len() >= 16 && data.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='));
    (known && kind_ok && data_ok).then(|| (kind.to_string(), line.to_string()))
}

/// A key found in `~/.ssh`.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct KeyInfo {
    /// The private key's path (shown, never read).
    pub path: String,
    /// The `.pub` file.
    pub pub_path: String,
    pub kind: String,
    pub public_key: String,
}

/// The keys in `dir`, best first. Only `.pub` files are read.
pub fn find_keys(dir: &Path) -> Vec<KeyInfo> {
    KEY_NAMES
        .iter()
        .filter_map(|n| {
            let pubp = dir.join(format!("{n}.pub"));
            let meta = std::fs::metadata(&pubp).ok()?;
            if !meta.is_file() || meta.len() > MAX_PUB {
                return None;
            }
            let (kind, line) = public_key(&std::fs::read_to_string(&pubp).ok()?)?;
            Some(KeyInfo { path: dir.join(n).display().to_string(), pub_path: pubp.display().to_string(), kind, public_key: line })
        })
        .collect()
}

/// `TEKNIK_SSH_KEYGEN_BIN` or the system `ssh-keygen`.
pub fn keygen_bin() -> String {
    std::env::var("TEKNIK_SSH_KEYGEN_BIN").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "ssh-keygen".into())
}

/// argv for a new ed25519 key at `path`. With no passphrase it is given as `-N ""`; otherwise ssh-keygen asks for it
/// (through askpass), so it never appears in a process list.
pub fn keygen_args(path: &Path, comment: &str, empty_passphrase: bool) -> Vec<String> {
    let mut v: Vec<String> = vec!["-q".into(), "-t".into(), "ed25519".into(), "-f".into(), path.display().to_string(), "-C".into(), comment.into()];
    if empty_passphrase {
        v.extend(["-N".into(), String::new()]);
    }
    v
}

/// The script that adds `key` (a checked public key line) to `~/.ssh/authorized_keys` on the remote.
pub fn install_script(key: &str) -> String {
    [
        "umask 077".to_string(),
        r#"D="$HOME/.ssh"; F="$D/authorized_keys""#.to_string(),
        r#"mkdir -p "$D" && chmod 700 "$D" && touch "$F" && chmod 600 "$F" || exit 3"#.to_string(),
        format!("K={}", ssh::sh_quote(key)),
        format!(r#"if grep -qxF "$K" "$F"; then echo {PRESENT}; exit 0; fi"#),
        r#"if [ -s "$F" ] && [ -n "$(tail -c 1 "$F")" ]; then echo >> "$F"; fi"#.to_string(),
        format!(r#"printf '%s\n' "$K" >> "$F" && echo {ADDED}"#),
    ]
    .join("\n")
}

/// argv (after the program) for installing with the system ssh: no BatchMode (the password comes through askpass).
pub fn install_ssh_args(t: &Target, control: Option<&Path>, key: &str) -> Vec<String> {
    let mut v = vec!["-T".to_string()];
    v.extend(ssh::interactive_opts(control));
    v.push("--".into());
    v.push(t.dest.clone());
    v.push(format!("sh -c {}", ssh::sh_quote(&install_script(key))));
    v
}

/// `ssh-copy-id` when it can be used: POSIX, found on PATH (or `TEKNIK_SSH_COPY_ID_BIN`), the system ssh (it runs
/// `ssh` itself, so not with `TEKNIK_SSH_BIN`), and a target without a port or IPv6 brackets.
pub fn copy_id_bin(t: &Target) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("TEKNIK_SSH_COPY_ID_BIN").filter(|p| !p.is_empty()) {
        return Some(PathBuf::from(p));
    }
    if cfg!(windows) || std::env::var_os("TEKNIK_SSH_BIN").is_some_and(|b| !b.is_empty()) || t.dest.starts_with("ssh://") {
        return None;
    }
    std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join("ssh-copy-id")).find(|p| p.is_file()))
}

/// argv for `ssh-copy-id -i <pub> -o ... -- <dest>`.
pub fn copy_id_args(t: &Target, control: Option<&Path>, pub_path: &Path) -> Vec<String> {
    let mut v = vec!["-i".to_string(), pub_path.display().to_string()];
    v.extend(ssh::interactive_opts(control));
    v.push("--".into());
    v.push(t.dest.clone());
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq2 me@laptop it's mine";

    #[test]
    fn public_keys_are_checked() {
        assert_eq!(public_key(&format!("{KEY}\n")).unwrap().0, "ssh-ed25519");
        assert!(public_key("ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAI").is_some());
        assert!(public_key("sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29t").is_some());
        for bad in ["", "-----BEGIN OPENSSH PRIVATE KEY-----", "ssh-ed25519", "ssh-ed25519 short", "ssh-ed25519 AAAA$(rm -rf ~)AAAAAAAAAAAA", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq2 a\nssh-rsa AAAAB3NzaC1yc2EAAAADAQAB", "rsa AAAAB3NzaC1yc2EAAAADAQAB"] {
            assert!(public_key(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn only_pub_files_are_read() {
        let dir = std::env::temp_dir().join(format!("teknik-keys-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("id_rsa"), "PRIVATE").unwrap();
        std::fs::write(dir.join("id_rsa.pub"), "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAB me@x\n").unwrap();
        std::fs::write(dir.join("id_ed25519.pub"), format!("{KEY}\n")).unwrap();
        std::fs::write(dir.join("id_ecdsa.pub"), "not a key").unwrap();
        let k = find_keys(&dir);
        assert_eq!(k.iter().map(|k| k.kind.as_str()).collect::<Vec<_>>(), ["ssh-ed25519", "ssh-rsa"]);
        assert!(k[0].path.ends_with("id_ed25519") && k[0].pub_path.ends_with("id_ed25519.pub"));
        assert!(!k.iter().any(|k| k.public_key.contains("PRIVATE")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn keygen_never_puts_a_passphrase_in_argv() {
        let a = keygen_args(Path::new("/home/me/.ssh/id_ed25519"), "me@laptop", false);
        assert_eq!(a, ["-q", "-t", "ed25519", "-f", "/home/me/.ssh/id_ed25519", "-C", "me@laptop"]);
        let b = keygen_args(Path::new("/k"), "c", true);
        assert_eq!(&b[b.len() - 2..], ["-N", ""]);
    }

    fn t(s: &str) -> Target {
        ssh::target(s).unwrap()
    }

    #[test]
    fn install_argv_quotes_the_key_and_keeps_host_key_checks() {
        let a = install_ssh_args(&t("me@vps:2222"), None, KEY);
        assert_eq!(a[0], "-T");
        assert!(!a.iter().any(|x| x.contains("BatchMode")), "the password comes through askpass");
        assert!(!a.iter().any(|x| x.contains("StrictHostKeyChecking") || x == "-i"));
        let dd = a.iter().position(|x| x == "--").unwrap();
        assert_eq!(a[dd + 1], "ssh://me@vps:2222");
        assert_eq!(a.len(), dd + 3);
        assert!(a[dd + 2].starts_with("sh -c '"));
        assert!(install_script(KEY).contains(r"K='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq2 me@laptop it'\''s mine'"), "the key is one quoted word");
        assert_eq!(a[dd + 2], format!("sh -c {}", ssh::sh_quote(&install_script(KEY))), "and the script one quoted word around it");
        let c = copy_id_args(&t("me@vps"), None, Path::new("/home/me/.ssh/id_ed25519.pub"));
        assert_eq!(&c[..2], ["-i", "/home/me/.ssh/id_ed25519.pub"]);
        assert_eq!(&c[c.len() - 2..], ["--", "me@vps"]);
    }

    #[test]
    fn install_script_runs_in_posix_sh() {
        if cfg!(windows) || !Path::new("/bin/sh").exists() {
            return;
        }
        let home = std::env::temp_dir().join(format!("teknik-authkeys-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let run = |key: &str| {
            // What ssh hands the remote shell: the last argument of install_ssh_args.
            let cmd = install_ssh_args(&t("vps"), None, key).pop().unwrap();
            let out = std::process::Command::new("/bin/sh").arg("-c").arg(&cmd).env("HOME", &home).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::write(home.join(".ssh/authorized_keys"), "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAB old").unwrap(); // no final newline
        assert_eq!(run(KEY), ADDED);
        assert_eq!(run(KEY), PRESENT, "never added twice");
        let text = std::fs::read_to_string(home.join(".ssh/authorized_keys")).unwrap();
        assert_eq!(text, format!("ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAB old\n{KEY}\n"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(home.join(".ssh")).unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(std::fs::metadata(home.join(".ssh/authorized_keys")).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // A fresh remote: the folder and file are created.
        std::fs::remove_dir_all(home.join(".ssh")).unwrap();
        assert_eq!(run(KEY), ADDED);
        assert_eq!(std::fs::read_to_string(home.join(".ssh/authorized_keys")).unwrap(), format!("{KEY}\n"));
        let _ = std::fs::remove_dir_all(&home);
    }
}
