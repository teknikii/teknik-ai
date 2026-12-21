//! The askpass wire (contract section 33, "Prompts"), shared by the app (`remote::askpass`, the listening side)
//! and the small `teknik-askpass` program (`src/bin/teknik-askpass.rs`) that ssh runs as `SSH_ASKPASS`.
//!
//! ssh runs `teknik-askpass "<prompt>"` whenever it needs a password, a key passphrase or a yes/no answer (host
//! key). The program connects to `127.0.0.1:<TEKNIK_ASKPASS_PORT>`, sends one JSON line
//! `{"v":1,"token":"<TEKNIK_ASKPASS_TOKEN>","prompt":"<ssh's prompt>","hint":"<SSH_ASKPASS_PROMPT or empty>"}`
//! and reads one JSON line back: `{"ok":true,"answer":"..."}` (print the answer, exit 0) or `{"ok":false}`
//! (cancelled: print nothing, exit 1, so ssh stops asking). The port and token belong to one ssh run; the app
//! closes the listener when that run ends. Nothing is written to disk on either side.
//!
//! This file is std + serde_json only, so the askpass program stays small and never loads the app.
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

use serde_json::{json, Value};

pub const ENV_PORT: &str = "TEKNIK_ASKPASS_PORT";
pub const ENV_TOKEN: &str = "TEKNIK_ASKPASS_TOKEN";
/// The longest line either side accepts (ssh's host key prompt is a few hundred bytes).
pub const MAX_LINE: usize = 64 * 1024;
/// How long the program waits for the person to answer before giving up (the app gives up a little earlier).
pub const ANSWER_WAIT: Duration = Duration::from_secs(11 * 60);
/// Protocol version in every request.
pub const VERSION: u64 = 1;

/// One request line (with its `\n`).
pub fn request_line(token: &str, prompt: &str, hint: &str) -> String {
    let mut s = json!({ "v": VERSION, "token": token, "prompt": prompt, "hint": hint }).to_string();
    s.push('\n');
    s
}

/// One reply line: `Some(answer)` answers, `None` cancels.
pub fn reply_line(answer: Option<&str>) -> String {
    let mut s = match answer {
        Some(a) => json!({ "ok": true, "answer": a }).to_string(),
        None => json!({ "ok": false }).to_string(),
    };
    s.push('\n');
    s
}

/// A parsed request.
#[derive(Debug, PartialEq, Eq)]
pub struct Request {
    pub token: String,
    pub prompt: String,
    pub hint: String,
}

pub fn parse_request(line: &str) -> Result<Request, String> {
    let v: Value = serde_json::from_str(line.trim()).map_err(|_| "not JSON".to_string())?;
    if v.get("v").and_then(Value::as_u64) != Some(VERSION) {
        return Err("unknown version".into());
    }
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    Ok(Request { token: s("token").ok_or("no token")?, prompt: s("prompt").unwrap_or_default(), hint: s("hint").unwrap_or_default() })
}

/// `Some(answer)` or `None` (cancelled, or anything unexpected).
pub fn parse_reply(line: &str) -> Option<String> {
    let v: Value = serde_json::from_str(line.trim()).ok()?;
    if v.get("ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    v.get("answer").and_then(Value::as_str).map(str::to_string)
}

/// Read one `\n`-terminated line of at most `MAX_LINE` bytes.
pub fn read_line(r: impl Read) -> io::Result<String> {
    let mut buf = Vec::new();
    let mut lim = BufReader::new(r).take(MAX_LINE as u64 + 1);
    lim.read_until(b'\n', &mut buf)?;
    if buf.len() > MAX_LINE {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "line too long"));
    }
    String::from_utf8(buf).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "not UTF-8"))
}

/// Equal without an early exit (the token check).
pub fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The askpass program: `args` are its arguments after the program name (ssh passes the prompt as the first),
/// `env` reads its environment. Returns what to print on stdout and the exit code.
pub fn run_helper(args: &[String], env: impl Fn(&str) -> Option<String>) -> (String, i32) {
    let prompt = args.first().cloned().unwrap_or_default();
    let hint = env("SSH_ASKPASS_PROMPT").unwrap_or_default();
    let port: Option<u16> = env(ENV_PORT).and_then(|p| p.trim().parse().ok()).filter(|p| *p != 0);
    let token = env(ENV_TOKEN).unwrap_or_default();
    let (Some(port), false) = (port, token.is_empty()) else {
        // Started by something other than Teknik's ssh: never guess an answer.
        eprintln!("teknik-askpass: this program answers ssh prompts for the Teknik app and is not meant to be run by hand");
        return (String::new(), 1);
    };
    match ask(port, &token, &prompt, &hint) {
        Ok(Some(answer)) => (format!("{answer}\n"), 0),
        Ok(None) => (String::new(), 1),
        Err(e) => {
            eprintln!("teknik-askpass: could not reach the Teknik app: {e}");
            (String::new(), 1)
        }
    }
}

fn ask(port: u16, token: &str, prompt: &str, hint: &str) -> io::Result<Option<String>> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(5))?;
    s.set_read_timeout(Some(ANSWER_WAIT))?;
    s.write_all(request_line(token, prompt, hint).as_bytes())?;
    s.flush()?;
    let line = read_line(&mut s)?;
    Ok(parse_reply(&line))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_round_trip() {
        let r = parse_request(&request_line("tok", "me@vps's password: ", "")).unwrap();
        assert_eq!(r, Request { token: "tok".into(), prompt: "me@vps's password: ".into(), hint: "".into() });
        assert_eq!(parse_reply(&reply_line(Some("p'a\"ss\nword"))), Some("p'a\"ss\nword".into()));
        assert_eq!(parse_reply(&reply_line(None)), None);
        assert_eq!(parse_reply("{\"ok\":true}"), None, "ok without an answer is not an answer");
        assert_eq!(parse_reply("garbage"), None);
        assert!(parse_request("{\"v\":2,\"token\":\"t\"}").is_err());
        assert!(parse_request("{\"v\":1}").is_err());
        assert!(request_line("t", "a\nb", "").ends_with('\n') && request_line("t", "a\nb", "").matches('\n').count() == 1);
    }

    #[test]
    fn token_compare() {
        assert!(same("abc", "abc"));
        assert!(!same("abc", "abd"));
        assert!(!same("abc", "ab"));
        assert!(!same("", "a"));
    }

    #[test]
    fn helper_without_the_app_answers_nothing() {
        let (out, code) = run_helper(&["Password: ".into()], |_| None);
        assert_eq!((out.as_str(), code), ("", 1));
        // A port where nothing listens: cancelled, never a made-up answer.
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port().to_string();
        drop(l);
        let (out, code) = run_helper(&["Password: ".into()], |k| match k {
            ENV_PORT => Some(port.clone()),
            ENV_TOKEN => Some("t".into()),
            _ => None,
        });
        assert_eq!((out.as_str(), code), ("", 1));
    }

    #[test]
    fn lines_are_bounded() {
        let long = vec![b'a'; MAX_LINE + 10];
        assert!(read_line(&long[..]).is_err());
        assert_eq!(read_line(&b"one\ntwo\n"[..]).unwrap(), "one\n");
    }
}
