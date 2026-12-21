//! Plain words for what ssh said when it could not connect (contract section 33, "Errors people see"). The same
//! reasons and wording as `explainSsh` in `packages/cli/ssh/ssh.js`.
//!
//! `reason`: `host_key_changed`, `host_key`, `auth_key`, `auth`, `unreachable`, `askpass`. A changed host key is never
//! something Teknik offers to override: the message says how to check it and what to run once it is understood.

/// `(reason, message)` for ssh's last stderr lines, or None when nothing known is there.
pub fn explain(log: &[String], host: &str, display: &str) -> Option<(&'static str, String)> {
    let all = log.join("\n");
    let low = all.to_ascii_lowercase();
    if low.contains("remote host identification has changed") || low.contains("host key for") && low.contains("has changed") {
        return Some((
            "host_key_changed",
            format!(
                "The identity (host key) of {host} has changed since you last connected, so Teknik did not connect. This happens when that computer was reinstalled, and also when someone is intercepting the connection. Ask whoever runs {host} whether its key changed. Only if it did, remove the old key with `ssh-keygen -R {host}` in a terminal, then try again and check the new fingerprint."
            ),
        ));
    }
    if low.contains("host key verification failed") || low.contains("no matching host key") {
        return Some((
            "host_key",
            format!("The identity of {host} was not confirmed, so Teknik did not connect. Try again and check the fingerprint ssh shows before you trust it."),
        ));
    }
    if low.contains("teknik-askpass") || low.contains("ssh_askpass") && (low.contains("no such file") || low.contains("exec")) {
        return Some((
            "askpass",
            "ssh could not ask for your password through Teknik. Run `ssh ".to_string()
                + display
                + "` once in a terminal, or set up an SSH key for this computer.",
        ));
    }
    if let Some(line) = all.lines().rev().find(|l| l.contains("Permission denied (")) {
        let methods = line.split("Permission denied (").nth(1).unwrap_or("").to_ascii_lowercase();
        if !methods.contains("password") && !methods.contains("keyboard-interactive") {
            return Some((
                "auth_key",
                format!("{host} only signs in with SSH keys, and none of the keys on this computer is allowed there. Set up an SSH key for this computer below, or add your public key to ~/.ssh/authorized_keys on {host} another way."),
            ));
        }
        return Some((
            "auth",
            format!("{host} did not accept the sign-in. Check the user name and password (or key passphrase) and try again, or set up an SSH key for this computer."),
        ));
    }
    if low.contains("too many authentication failures") {
        return Some((
            "auth",
            format!("{host} stopped the sign-in after too many tries (ssh offered too many keys). Set up one SSH key for this computer, or set IdentitiesOnly in your ssh config."),
        ));
    }
    if low.contains("could not resolve hostname") || low.contains("name or service not known") || low.contains("nodename nor servname") {
        return Some(("unreachable", format!("Could not find a computer called {host}. Check the name, or add it to your ssh config.")));
    }
    if low.contains("connection refused") {
        return Some(("unreachable", format!("{host} is reachable but does not accept ssh on that port. Check that its ssh server runs, and the port.")));
    }
    if low.contains("timed out") || low.contains("no route to host") || low.contains("network is unreachable") || low.contains("connection reset") || low.contains("kex_exchange_identification") {
        return Some(("unreachable", format!("Could not reach {host}. Check that it is on and that this computer can reach it (network, VPN, firewall).")));
    }
    None
}

/// Whether a reason means a key would help (the window offers "Set up an SSH key").
pub fn key_helps(reason: &str) -> bool {
    matches!(reason, "auth" | "auth_key" | "askpass")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(lines: &[&str]) -> Option<&'static str> {
        explain(&lines.iter().map(|s| s.to_string()).collect::<Vec<_>>(), "vps", "me@vps").map(|x| x.0)
    }

    #[test]
    fn ssh_messages_become_reasons() {
        assert_eq!(r(&["me@vps: Permission denied (publickey)."]), Some("auth_key"));
        assert_eq!(r(&["me@vps: Permission denied (publickey,password)."]), Some("auth"));
        assert_eq!(r(&["Permission denied, please try again.", "me@vps: Permission denied (publickey,keyboard-interactive)."]), Some("auth"));
        assert_eq!(r(&["Received disconnect from 10.0.0.2 port 22:2: Too many authentication failures"]), Some("auth"));
        assert_eq!(r(&["ssh: Could not resolve hostname vps: Name or service not known"]), Some("unreachable"));
        assert_eq!(r(&["ssh: connect to host vps port 22: Connection refused"]), Some("unreachable"));
        assert_eq!(r(&["ssh: connect to host vps port 22: Connection timed out"]), Some("unreachable"));
        assert_eq!(r(&["ssh: connect to host vps port 22: No route to host"]), Some("unreachable"));
        assert_eq!(r(&["Host key verification failed."]), Some("host_key"));
        assert_eq!(r(&["sh: 1: exec: teknik: not found"]), None);
        assert_eq!(r(&[]), None);
    }

    #[test]
    fn a_changed_host_key_is_refused_with_how_to_check() {
        let log: Vec<String> = [
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
            "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
            "IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!",
            "Host key for vps has changed and you have requested strict checking.",
            "Host key verification failed.",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let (reason, msg) = explain(&log, "vps", "me@vps").unwrap();
        assert_eq!(reason, "host_key_changed");
        assert!(msg.contains("ssh-keygen -R vps"), "{msg}");
        assert!(msg.contains("did not connect"), "{msg}");
        assert!(!key_helps(reason), "no key button for a changed host key");
        assert!(key_helps("auth_key") && key_helps("auth"));
    }
}
