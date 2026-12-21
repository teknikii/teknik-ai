//! Password, passphrase and host key prompts for the app's own ssh runs (contract section 33, "Prompts"), without
//! Tauri so `cargo test` can drive it.
//!
//! Each interactive ssh run gets a `Session`: a listener on 127.0.0.1 with a fresh random token, and the environment
//! that makes ssh ask through `teknik-askpass` (`SSH_ASKPASS`, `SSH_ASKPASS_REQUIRE=force`). Every question goes to
//! the session's handler (the app shows it in the window that started the run) and the answer goes back to ssh.
//! Nothing is stored: answers live only in the reply. A host key question is answered only by the person ("yes" or
//! "no"); nothing here answers it on its own.
use std::io::{self, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::askpass_wire as wire;

/// What ssh is asking for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// "me@vps's password: "
    Password,
    /// "Enter passphrase for key '/home/me/.ssh/id_ed25519': " (also ssh-keygen's new passphrase questions)
    Passphrase,
    /// "The authenticity of host ... Are you sure you want to continue connecting (yes/no/[fingerprint])? "
    HostKey,
    /// A yes/no question (`SSH_ASKPASS_PROMPT=confirm`, for example a key that needs confirmation).
    Confirm,
    /// Anything else ssh asks (a one-time code, keyboard-interactive): answered as a secret.
    Text,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Password => "password",
            Kind::Passphrase => "passphrase",
            Kind::HostKey => "hostkey",
            Kind::Confirm => "confirm",
            Kind::Text => "text",
        }
    }
    /// A yes/no question: the only answers are "yes" and "no".
    pub fn yes_no(self) -> bool {
        matches!(self, Kind::HostKey | Kind::Confirm)
    }
}

/// Sort ssh's prompt.
pub fn classify(prompt: &str, hint: &str) -> Kind {
    let p = prompt.to_ascii_lowercase();
    if p.contains("authenticity of host") || p.contains("continue connecting") {
        return Kind::HostKey;
    }
    if hint.eq_ignore_ascii_case("confirm") {
        return Kind::Confirm;
    }
    if p.contains("passphrase") {
        return Kind::Passphrase;
    }
    if p.contains("password") {
        return Kind::Password;
    }
    Kind::Text
}

/// One question for the handler.
#[derive(Clone, Debug)]
pub struct Prompt {
    pub kind: Kind,
    /// ssh's own words, unchanged (at most 16 KB).
    pub text: String,
}

/// Answers a question: `Some(answer)` or `None` to cancel. Runs on the session's thread and may block until the
/// person answers.
pub type Handler = Arc<dyn Fn(Prompt) -> Option<String> + Send + Sync>;

/// The reply ssh gets for a handler answer. A yes/no question accepts exactly "yes"; anything else is "no".
pub fn shape_answer(kind: Kind, answer: Option<String>) -> Option<String> {
    let a = answer?;
    if kind.yes_no() {
        return Some(if a.trim().eq_ignore_ascii_case("yes") { "yes".into() } else { "no".into() });
    }
    // ssh reads one line: a newline would end the answer early.
    Some(a.split(['\r', '\n']).next().unwrap_or("").to_string())
}

/// The askpass program next to the app (`teknik-askpass`, `teknik-askpass.exe`), or `TEKNIK_ASKPASS_BIN`.
pub fn helper_path() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("TEKNIK_ASKPASS_BIN").filter(|p| !p.is_empty()) {
        return Some(PathBuf::from(p));
    }
    let exe = std::env::current_exe().ok()?;
    let name = if cfg!(windows) { "teknik-askpass.exe" } else { "teknik-askpass" };
    let p = exe.parent()?.join(name);
    p.is_file().then_some(p)
}

fn new_token() -> io::Result<String> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

/// A listener for one ssh run. Dropping it stops answering.
pub struct Session {
    port: u16,
    token: String,
    helper: PathBuf,
    stop: Arc<AtomicBool>,
}

impl Session {
    /// Listen on 127.0.0.1 (a free port) for the askpass program at `helper`.
    pub fn start(helper: PathBuf, handler: Handler) -> io::Result<Session> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let token = new_token()?;
        let stop = Arc::new(AtomicBool::new(false));
        let (tok, st) = (token.clone(), stop.clone());
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                if st.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = conn else { continue };
                let (tok, h) = (tok.clone(), handler.clone());
                std::thread::spawn(move || {
                    let _ = serve(stream, &tok, &h);
                });
            }
        });
        Ok(Session { port, token, helper, stop })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// The environment ssh (or ssh-keygen, ssh-copy-id, `teknik remote install`) gets so every question comes here.
    /// ssh 8.4 and newer honour `SSH_ASKPASS_REQUIRE=force`; older ssh uses askpass when it has no terminal and
    /// `DISPLAY` is set, so Windows (which has no `DISPLAY`) gets a placeholder one.
    pub fn env(&self) -> Vec<(String, String)> {
        let mut v = vec![
            ("SSH_ASKPASS".to_string(), self.helper.display().to_string()),
            ("SSH_ASKPASS_REQUIRE".to_string(), "force".to_string()),
            (wire::ENV_PORT.to_string(), self.port.to_string()),
            (wire::ENV_TOKEN.to_string(), self.token.clone()),
        ];
        if cfg!(windows) && std::env::var_os("DISPLAY").is_none() {
            v.push(("DISPLAY".to_string(), "localhost:0".to_string()));
        }
        v
    }

    pub fn apply(&self, cmd: &mut std::process::Command) {
        for (k, v) in self.env() {
            cmd.env(k, v);
        }
    }

    #[cfg(test)]
    pub fn token(&self) -> &str {
        &self.token
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wake the accept loop so it sees the stop flag.
        let _ = TcpStream::connect_timeout(&std::net::SocketAddr::from(([127, 0, 0, 1], self.port)), Duration::from_millis(200));
    }
}

/// Longest prompt passed on (ssh's are a few hundred bytes).
const MAX_PROMPT: usize = 16 * 1024;

fn serve(mut s: TcpStream, token: &str, handler: &Handler) -> io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(10)))?;
    let line = wire::read_line(&mut s)?;
    let reply = match wire::parse_request(&line) {
        Ok(r) if wire::same(&r.token, token) && r.prompt.len() <= MAX_PROMPT => {
            let kind = classify(&r.prompt, &r.hint);
            shape_answer(kind, handler(Prompt { kind, text: r.prompt }))
        }
        _ => None,
    };
    s.write_all(wire::reply_line(reply.as_deref()).as_bytes())?;
    s.flush()
}

#[cfg(test)]
    pub fn token(&self) -> &str {
        &self.token
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wake the accept loop so it sees the stop flag.
        let _ = TcpStream::connect_timeout(&std::net::SocketAddr::from(([127, 0, 0, 1], self.port)), Duration::from_millis(200));
    }
}

/// Longest prompt passed on (ssh's are a few hundred bytes).
const MAX_PROMPT: usize = 16 * 1024;

fn serve(mut s: TcpStream, token: &str, handler: &Handler) -> io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(10)))?;
    let line = wire::read_line(&mut s)?;
    let reply = match wire::parse_request(&line) {
        Ok(r) if wire::same(&r.token, token) && r.prompt.len() <= MAX_PROMPT => {
            let kind = classify(&r.prompt, &r.hint);
            shape_answer(kind, handler(Prompt { kind, text: r.prompt }))
        }
        _ => None,
    };
    s.write_all(wire::reply_line(reply.as_deref()).as_bytes())?;
    s.flush()
}

/// The program path for messages ("Teknik could not find its password helper").
pub fn describe(p: Option<&Path>) -> String {
    p.map(|p| p.display().to_string()).unwrap_or_else(|| "teknik-askpass (not found next to the app)".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn ask_as_helper(s: &Session, token: &str, prompt: &str, hint: &str) -> (String, i32) {
        let port = s.port().to_string();
        let (t, h) = (token.to_string(), hint.to_string());
        wire::run_helper(&[prompt.to_string()], move |k| match k {
            wire::ENV_PORT => Some(port.clone()),
            wire::ENV_TOKEN => Some(t.clone()),
            "SSH_ASKPASS_PROMPT" => Some(h.clone()).filter(|h| !h.is_empty()),
            _ => None,
        })
    }

    #[test]
    fn prompts_are_sorted() {
        assert_eq!(classify("me@vps's password: ", ""), Kind::Password);
        assert_eq!(classify("(me@vps) Password: ", ""), Kind::Password);
        assert_eq!(classify("Enter passphrase for key '/home/me/.ssh/id_ed25519': ", ""), Kind::Passphrase);
        assert_eq!(classify("Enter passphrase (empty for no passphrase): ", ""), Kind::Passphrase);
        let hk = "The authenticity of host 'vps (10.0.0.2)' can't be established.\nED25519 key fingerprint is SHA256:abc.\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ";
        assert_eq!(classify(hk, ""), Kind::HostKey);
        assert_eq!(classify("Allow use of key /home/me/.ssh/id_ed25519?", "confirm"), Kind::Confirm);
        assert_eq!(classify("Verification code: ", ""), Kind::Text);
    }

    #[test]
    fn yes_no_answers_are_only_yes_or_no() {
        assert_eq!(shape_answer(Kind::HostKey, Some("yes".into())).as_deref(), Some("yes"));
        assert_eq!(shape_answer(Kind::HostKey, Some(" YES ".into())).as_deref(), Some("yes"));
        assert_eq!(shape_answer(Kind::HostKey, Some("SHA256:abc".into())).as_deref(), Some("no"));
        assert_eq!(shape_answer(Kind::HostKey, Some("".into())).as_deref(), Some("no"));
        assert_eq!(shape_answer(Kind::HostKey, None), None);
        assert_eq!(shape_answer(Kind::Password, Some("a\nb".into())).as_deref(), Some("a"));
    }

    #[test]
    fn a_question_goes_to_the_handler_and_the_answer_back_to_ssh() {
        let seen: Arc<Mutex<Vec<(Kind, String)>>> = Arc::default();
        let s2 = seen.clone();
        let handler: Handler = Arc::new(move |p: Prompt| {
            s2.lock().unwrap().push((p.kind, p.text.clone()));
            match p.kind {
                Kind::Password => Some("hunter2 with 'quotes'".into()),
                Kind::HostKey => Some("yes".into()),
                _ => None,
            }
        });
        let s = Session::start(PathBuf::from("/x/teknik-askpass"), handler).unwrap();
        let tok = s.token().to_string();
        assert_eq!(ask_as_helper(&s, &tok, "me@vps's password: ", ""), ("hunter2 with 'quotes'\n".into(), 0));
        assert_eq!(ask_as_helper(&s, &tok, "Are you sure you want to continue connecting (yes/no/[fingerprint])? ", ""), ("yes\n".into(), 0));
        // Cancelled: exit 1, nothing printed.
        assert_eq!(ask_as_helper(&s, &tok, "Verification code: ", ""), (String::new(), 1));
        assert_eq!(seen.lock().unwrap().len(), 3);
        // A wrong token never reaches the handler.
        assert_eq!(ask_as_helper(&s, "0".repeat(64).as_str(), "me@vps's password: ", ""), (String::new(), 1));
        assert_eq!(seen.lock().unwrap().len(), 3, "the handler was not asked");
        // The environment ssh gets.
        let env: std::collections::HashMap<String, String> = s.env().into_iter().collect();
        assert_eq!(env["SSH_ASKPASS"], "/x/teknik-askpass");
        assert_eq!(env["SSH_ASKPASS_REQUIRE"], "force");
        assert_eq!(env[wire::ENV_PORT], s.port().to_string());
        assert_eq!(env[wire::ENV_TOKEN].len(), 64);
        // A stopped session answers nothing.
        let port = s.port();
        drop(s);
        std::thread::sleep(Duration::from_millis(100));
        let (out, code) = wire::run_helper(&["Password: ".into()], move |k| match k {
            wire::ENV_PORT => Some(port.to_string()),
            wire::ENV_TOKEN => Some(tok.clone()),
            _ => None,
        });
        assert_eq!((out.as_str(), code), ("", 1));
    }

    #[test]
    fn tokens_are_fresh() {
        let h: Handler = Arc::new(|_| None);
        let a = Session::start(PathBuf::from("x"), h.clone()).unwrap();
        let b = Session::start(PathBuf::from("x"), h).unwrap();
        assert_ne!(a.token(), b.token());
        assert_ne!(a.port(), b.port());
    }
}
