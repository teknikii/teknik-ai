//! git for the Code view. Runs `git` with an argument LIST (never a shell string) in the project folder. Only a
//! fixed set of subcommands is allowed, and option-looking values are rejected where a path or name is expected
//! (the web side always puts "--" before paths). Moved unchanged from editor/src-tauri.
use std::process::{Command, Stdio};

use serde::Serialize;

use super::err;

const GIT_ALLOWED: &[&str] = &["status", "diff", "show", "add", "restore", "commit", "branch", "switch", "log", "rev-parse"];

#[derive(Serialize)]
pub struct GitOut {
    code: i32,
    stdout: String,
    stderr: String,
}

pub(crate) fn git_check_args(args: &[String]) -> Result<(), String> {
    let first = args.first().ok_or("no git command")?;
    if !GIT_ALLOWED.contains(&first.as_str()) {
        return Err(format!("git {} is not allowed here", first));
    }
    if args.iter().any(|a| a.contains('\0')) {
        return Err("bad argument".into());
    }
    // `switch <branch>`: the branch must not look like an option. The one exception is the History view's
    // "Check out" of a commit: exactly `switch --detach <commit id>`.
    if first == "switch" && !is_detach_commit(args) && args.iter().skip(1).any(|a| a.starts_with('-') && a != "--") {
        return Err("bad branch name".into());
    }
    Ok(())
}

fn is_detach_commit(args: &[String]) -> bool {
    args.len() == 3
        && args[1].as_str() == "--detach"
        && (7..=40).contains(&args[2].len())
        && args[2].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn git_blocking(cwd: String, args: Vec<String>) -> Result<GitOut, String> {
    git_check_args(&args)?;
    let out = Command::new("git")
        .arg("-c").arg("core.quotepath=off")
        .arg("-c").arg("color.ui=false")
        .args(&args)
        .current_dir(&cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { "git is not installed".to_string() } else { e.to_string() })?;
    Ok(GitOut {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

#[tauri::command]
pub async fn git_run(cwd: String, args: Vec<String>) -> Result<GitOut, String> {
    tauri::async_runtime::spawn_blocking(move || git_blocking(cwd, args)).await.map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::git_check_args;

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn allowed_subcommands_pass() {
        for a in [
            v(&["status", "--porcelain=v1"]),
            v(&["diff", "--", "src/main.js"]),
            v(&["add", "--", "a.txt"]),
            v(&["commit", "-m", "message"]),
            v(&["switch", "feature"]),
            v(&["switch", "--", "feature"]),
            v(&["rev-parse", "--abbrev-ref", "HEAD"]),
            v(&["switch", "--detach", "0123abc"]),
        ] {
            assert!(git_check_args(&a).is_ok(), "{a:?} should pass");
        }
    }

    #[test]
    fn other_subcommands_fail() {
        for a in [v(&[]), v(&["push"]), v(&["config", "core.hooksPath", "x"]), v(&["-c", "x=y", "status"]), v(&["clone", "url"]), v(&["--exec-path"])] {
            assert!(git_check_args(&a).is_err(), "{a:?} should fail");
        }
    }

    #[test]
    fn nul_bytes_and_option_branches_fail() {
        assert!(git_check_args(&v(&["status", "a\0b"])).is_err());
        assert!(git_check_args(&v(&["switch", "--orphan", "x"])).is_err());
        assert!(git_check_args(&v(&["switch", "-c", "x"])).is_err());
        assert!(git_check_args(&v(&["switch", "--detach"])).is_err());
        assert!(git_check_args(&v(&["switch", "--detach", "main"])).is_err());
        assert!(git_check_args(&v(&["switch", "--detach", "0123abc", "-c"])).is_err());
    }
}
