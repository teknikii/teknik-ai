//! JSON-RPC 2.0 over the helper's stdin/stdout (contract section 33), without Tauri so `cargo test` can drive it
//! with stand-in helpers. The helper prints `\x1eTEKNIK RPC 1\n` first; every byte before it (login banners, motd)
//! is dropped. After it, one JSON message per line, at most 64 MB a line.
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

pub const SENTINEL: &[u8] = b"\x1eTEKNIK RPC 1\n";
/// Longest line the helper may send (contract section 33). Longer is a protocol error that closes the connection.
pub const MAX_LINE: usize = 64 * 1024 * 1024;
/// Bytes kept from before the sentinel while looking for it (banners can be long; nothing there is used).
const PRE_KEEP: usize = 64 * 1024;
/// stderr lines kept for the "connection closed" message.
pub const LOG_LINES: usize = 50;

/// Splits the helper's stdout into protocol lines: drops everything before the sentinel, then yields complete
/// lines, keeping a partial line for the next chunk.
#[derive(Default)]
pub struct LineReader {
    started: bool,
    buf: Vec<u8>,
}

impl LineReader {
    pub fn started(&self) -> bool {
        self.started
    }

    /// Feed a chunk; returns the complete lines (without `\n`, a trailing `\r` removed). Err on an over-long line.
    pub fn feed(&mut self, chunk: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        if !self.started {
            match find(&self.buf, SENTINEL) {
                Some(i) => {
                    self.buf.drain(..i + SENTINEL.len());
                    self.started = true;
                }
                None => {
                    // Keep only the tail that could still be the start of a split sentinel.
                    if self.buf.len() > PRE_KEEP {
                        let cut = self.buf.len() - (SENTINEL.len() - 1);
                        self.buf.drain(..cut);
                    }
                    return Ok(out);
                }
            }
        }
        let mut start = 0;
        while let Some(rel) = self.buf[start..].iter().position(|&b| b == b'\n') {
            let end = start + rel;
            let mut line = &self.buf[start..end];
            if line.last() == Some(&b'\r') {
                line = &line[..line.len() - 1];
            }
            if line.len() > MAX_LINE {
                return Err("the remote helper sent a line over 64 MB".into());
            }
            if !line.iter().all(|b| b.is_ascii_whitespace()) {
                out.push(line.to_vec());
            }
            start = end + 1;
        }
        self.buf.drain(..start);
        if self.buf.len() > MAX_LINE {
            return Err("the remote helper sent a line over 64 MB".into());
        }
        Ok(out)
    }
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// A request as one NDJSON line.
pub fn request_line(id: u64, method: &str, params: &Value) -> String {
    let mut s = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string();
    s.push('\n');
    s
}

/// A notification (no id) as one NDJSON line.
pub fn notification_line(method: &str, params: &Value) -> String {
    let mut s = json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string();
    s.push('\n');
    s
}

/// An error answer from the helper.
#[derive(Clone, Debug, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

/// One message from the helper.
#[derive(Debug, PartialEq)]
pub enum Incoming {
    Response { id: u64, result: Result<Value, RpcError> },
    Notification { method: String, params: Value },
}

pub fn parse_message(line: &[u8]) -> Result<Incoming, String> {
    let v: Value = serde_json::from_slice(line).map_err(|_| "the remote helper sent something that is not JSON".to_string())?;
    if let Some(method) = v.get("method").and_then(Value::as_str) {
        if v.get("id").map_or(true, Value::is_null) {
            return Ok(Incoming::Notification { method: method.to_string(), params: v.get("params").cloned().unwrap_or(Value::Null) });
        }
        // The helper never sends requests to the desktop in protocol 1.
        return Err(format!("the remote helper sent an unexpected request: {method}"));
    }
    let id = v.get("id").and_then(Value::as_u64).ok_or("the remote helper sent a message without an id")?;
    if let Some(e) = v.get("error") {
        let code = e.get("code").and_then(Value::as_i64).unwrap_or(-32000);
        let message = e.get("message").and_then(Value::as_str).unwrap_or("the remote helper failed").to_string();
        return Ok(Incoming::Response { id, result: Err(RpcError { code, message }) });
    }
    Ok(Incoming::Response { id, result: Ok(v.get("result").cloned().unwrap_or(Value::Null)) })
}

/// How the connection ended, for `remote-closed` and the connect error.
#[derive(Clone, Debug, PartialEq)]
pub struct Closed {
    /// The sentinel arrived (the helper ran).
    pub started: bool,
    /// ssh's exit code, when it exited within a few seconds of closing stdout.
    pub exit_code: Option<i32>,
    /// A protocol problem, when that is why it closed.
    pub protocol: Option<String>,
    /// The last stderr lines (ssh's messages and the helper's log).
    pub log: Vec<String>,
}

/// Things the helper sends that are not answers.
pub enum Event {
    Notification { method: String, params: Value },
    Closed(Closed),
}

/// Why a call did not get an answer.
#[derive(Debug, PartialEq)]
pub enum CallError {
    Rpc(RpcError),
    Closed,
    Timeout,
    Io(String),
}

type Pending = Arc<Mutex<HashMap<u64, SyncSender<Result<Value, CallError>>>>>;

/// A running helper: ssh (or `TEKNIK_SSH_BIN`) with piped stdio.
pub struct Client {
    stdin: Mutex<Option<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    pending: Pending,
    next: AtomicU64,
    closed: Arc<AtomicBool>,
    log: Arc<Mutex<VecDeque<String>>>,
}

impl Client {
    /// Start `cmd` and read its output on threads. `on_event` gets notifications and, once, `Closed`.
    pub fn spawn(mut cmd: Command, on_event: impl Fn(Event) + Send + Sync + 'static) -> Result<Arc<Client>, String> {
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = cmd.spawn().map_err(|e| format!("could not start ssh: {e}"))?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let mut stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take().ok_or("no stderr")?;
        let client = Arc::new(Client {
            stdin: Mutex::new(Some(stdin)),
            child: Arc::new(Mutex::new(child)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next: AtomicU64::new(0),
            closed: Arc::new(AtomicBool::new(false)),
            log: Arc::new(Mutex::new(VecDeque::new())),
        });

        // stderr: keep the last lines.
        let log = client.log.clone();
        let (err_done_tx, err_done_rx) = sync_channel::<()>(1);
        std::thread::spawn(move || {
            let mut r = BufReader::new(stderr);
            let mut line = Vec::new();
            loop {
                line.clear();
                match r.read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let s = String::from_utf8_lossy(&line).trim_end().to_string();
                        if s.is_empty() {
                            continue;
                        }
                        if let Ok(mut l) = log.lock() {
                            l.push_back(s.chars().take(2000).collect());
                            while l.len() > LOG_LINES {
                                l.pop_front();
                            }
                        }
                    }
                }
            }
            let _ = err_done_tx.send(());
        });

        // stdout: protocol lines.
        let pending = client.pending.clone();
        let closed = client.closed.clone();
        let child = client.child.clone();
        let log = client.log.clone();
        std::thread::spawn(move || {
            let mut reader = LineReader::default();
            let mut buf = vec![0u8; 64 * 1024];
            let mut protocol: Option<String> = None;
            'read: loop {
                let n = match stdout.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                let lines = match reader.feed(&buf[..n]) {
                    Ok(l) => l,
                    Err(e) => {
                        protocol = Some(e);
                        break;
                    }
                };
                for line in lines {
                    match parse_message(&line) {
                        Ok(Incoming::Response { id, result }) => {
                            let tx = pending.lock().ok().and_then(|mut p| p.remove(&id));
                            if let Some(tx) = tx {
                                let _ = tx.try_send(result.map_err(CallError::Rpc));
                            }
                        }
                        Ok(Incoming::Notification { method, params }) => on_event(Event::Notification { method, params }),
                        Err(e) => {
                            protocol = Some(e);
                            break 'read;
                        }
                    }
                }
            }
            closed.store(true, Ordering::SeqCst);
            // Fail every waiting call.
            if let Ok(mut p) = pending.lock() {
                for (_, tx) in p.drain() {
                    let _ = tx.try_send(Err(CallError::Closed));
                }
            }
            if protocol.is_some() {
                if let Ok(mut c) = child.lock() {
                    let _ = c.kill();
                }
            }
            // ssh's exit code: wait a little (it exits right after its stdout closes).
            let mut exit_code = None;
            for _ in 0..250 {
                let status = child.lock().ok().and_then(|mut c| c.try_wait().ok().flatten());
                if let Some(s) = status {
                    exit_code = s.code();
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let _ = err_done_rx.recv_timeout(Duration::from_secs(1));
            let log = log.lock().map(|l| l.iter().cloned().collect()).unwrap_or_default();
            on_event(Event::Closed(Closed { started: reader.started(), exit_code, protocol, log }));
        });
        Ok(client)
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn log(&self) -> Vec<String> {
        self.log.lock().map(|l| l.iter().cloned().collect()).unwrap_or_default()
    }

    fn write(&self, line: &str) -> Result<(), CallError> {
        let mut guard = self.stdin.lock().map_err(|e| CallError::Io(e.to_string()))?;
        let stdin = guard.as_mut().ok_or(CallError::Closed)?;
        stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).map_err(|_| CallError::Closed)
    }

    /// Send a request; returns its id and a receiver for the answer.
    pub fn send(&self, method: &str, params: &Value) -> Result<(u64, Receiver<Result<Value, CallError>>), CallError> {
        if self.is_closed() {
            return Err(CallError::Closed);
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = sync_channel(1);
        self.pending.lock().map_err(|e| CallError::Io(e.to_string()))?.insert(id, tx);
        // The reader may have failed every waiting call just before this one was added.
        let write = if self.is_closed() { Err(CallError::Closed) } else { self.write(&request_line(id, method, params)) };
        if let Err(e) = write {
            if let Ok(mut p) = self.pending.lock() {
                p.remove(&id);
            }
            return Err(e);
        }
        Ok((id, rx))
    }

    /// Send a request and wait for its answer (blocking; run it off the async runtime).
    pub fn call(&self, method: &str, params: &Value, timeout: Option<Duration>) -> Result<Value, CallError> {
        let (id, rx) = self.send(method, params)?;
        let got = match timeout {
            Some(t) => rx.recv_timeout(t),
            None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        match got {
            Ok(r) => r,
            Err(RecvTimeoutError::Timeout) => {
                if let Ok(mut p) = self.pending.lock() {
                    p.remove(&id);
                }
                Err(CallError::Timeout)
            }
            Err(RecvTimeoutError::Disconnected) => Err(CallError::Closed),
        }
    }

    pub fn notify(&self, method: &str, params: &Value) -> Result<(), CallError> {
        self.write(&notification_line(method, params))
    }

    /// Close stdin (the helper stops its language servers and exits), then end ssh.
    pub fn close(&self) {
        if let Ok(mut s) = self.stdin.lock() {
            s.take();
        }
        let child = self.child.clone();
        let closed = self.closed.clone();
        std::thread::spawn(move || {
            for _ in 0..50 {
                if closed.load(Ordering::SeqCst) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            if let Ok(mut c) = child.lock() {
                if c.try_wait().ok().flatten().is_none() {
                    let _ = c.kill();
                }
            }
        });
    }

    /// End ssh now.
    pub fn kill(&self) {
        if let Ok(mut s) = self.stdin.lock() {
            s.take();
        }
        if let Ok(mut c) = self.child.lock() {
            let _ = c.kill();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drops_banners_before_the_sentinel() {
        let mut r = LineReader::default();
        assert!(r.feed(b"Welcome to Ubuntu\n{\"not\":\"protocol\"}\n").unwrap().is_empty());
        assert!(!r.started());
        // The sentinel split across chunks.
        assert!(r.feed(b"motd\x1eTEKNIK R").unwrap().is_empty());
        let lines = r.feed(b"PC 1\n{\"id\":1}\n{\"id\"").unwrap();
        assert!(r.started());
        assert_eq!(lines, vec![b"{\"id\":1}".to_vec()]);
        assert_eq!(r.feed(b":2}\r\n\n").unwrap(), vec![b"{\"id\":2}".to_vec()]);
    }

    #[test]
    fn a_wrong_sentinel_never_starts() {
        let mut r = LineReader::default();
        assert!(r.feed(b"\x1eTEKNIK RPC 2\n{\"id\":1}\n").unwrap().is_empty());
        assert!(!r.started());
        // A long banner does not grow the buffer without bound, and a sentinel after it still counts.
        let banner = vec![b'x'; PRE_KEEP * 3];
        assert!(r.feed(&banner).unwrap().is_empty());
        assert!(r.buf.len() <= PRE_KEEP);
        assert_eq!(r.feed(b"\x1eTEKNIK RPC 1\n{}\n").unwrap(), vec![b"{}".to_vec()]);
    }

    #[test]
    fn partial_lines_byte_by_byte() {
        let mut r = LineReader::default();
        let all = b"\x1eTEKNIK RPC 1\n{\"a\":\"\xc3\xa9\"}\n{\"b\":2}\n";
        let mut got = Vec::new();
        for b in all.iter() {
            got.extend(r.feed(&[*b]).unwrap());
        }
        assert_eq!(got, vec!["{\"a\":\"é\"}".as_bytes().to_vec(), b"{\"b\":2}".to_vec()]);
    }

    #[test]
    fn messages() {
        let req = request_line(3, "fs.listDir", &json!({"dir": "/srv"}));
        assert!(req.ends_with('\n') && !req[..req.len() - 1].contains('\n'), "one line");
        assert_eq!(serde_json::from_str::<Value>(&req).unwrap(), json!({"jsonrpc": "2.0", "id": 3, "method": "fs.listDir", "params": {"dir": "/srv"}}));
        let note = notification_line("$/cancel", &json!({"id": 3}));
        assert_eq!(serde_json::from_str::<Value>(&note).unwrap(), json!({"jsonrpc": "2.0", "method": "$/cancel", "params": {"id": 3}}));
        assert_eq!(parse_message(br#"{"jsonrpc":"2.0","id":4,"result":[1]}"#).unwrap(), Incoming::Response { id: 4, result: Ok(json!([1])) });
        assert_eq!(parse_message(br#"{"jsonrpc":"2.0","id":5,"result":null}"#).unwrap(), Incoming::Response { id: 5, result: Ok(Value::Null) });
        assert_eq!(
            parse_message(br#"{"jsonrpc":"2.0","id":6,"error":{"code":-32000,"message":"a.txt already exists"}}"#).unwrap(),
            Incoming::Response { id: 6, result: Err(RpcError { code: -32000, message: "a.txt already exists".into() }) }
        );
        assert_eq!(
            parse_message(br#"{"jsonrpc":"2.0","method":"lsp.message","params":{"id":1,"message":"{}"}}"#).unwrap(),
            Incoming::Notification { method: "lsp.message".into(), params: json!({"id": 1, "message": "{}"}) }
        );
        assert!(parse_message(b"not json").is_err());
        assert!(parse_message(br#"{"jsonrpc":"2.0","id":1,"method":"x"}"#).is_err());
        assert!(parse_message(br#"{"jsonrpc":"2.0","result":1}"#).is_err());
    }

    #[cfg(unix)]
    fn sh(script: &str) -> Command {
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg(script);
        c
    }

    #[cfg(unix)]
    fn closed_rx() -> (impl Fn(Event) + Send + Sync + 'static, std::sync::mpsc::Receiver<(String, Value)>) {
        let (tx, rx) = std::sync::mpsc::channel::<(String, Value)>();
        let tx = Mutex::new(tx);
        let f = move |e: Event| {
            let msg = match e {
                Event::Notification { method, params } => (method, params),
                Event::Closed(c) => ("closed".into(), json!({"started": c.started, "code": c.exit_code, "protocol": c.protocol, "log": c.log})),
            };
            let _ = tx.lock().unwrap().send(msg);
        };
        (f, rx)
    }

    #[cfg(unix)]
    #[test]
    fn calls_and_notifications_through_a_stand_in_helper() {
        // Answers every request with its own id, after a banner and a notification.
        let script = r#"printf 'Last login: today\n\036TEKNIK RPC 1\n{"jsonrpc":"2.0","method":"lsp.message","params":{"id":7,"message":"hi"}}\n'
echo "starting" >&2
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
  case "$line" in
    *'"fail"'*) printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"x already exists"}}\n' "$id" ;;
    *) printf '{"jsonrpc":"2.0","id":%s,"result":"pong %s"}\n' "$id" "$id" ;;
  esac
done
echo "bye" >&2
exit 0"#;
        let (f, rx) = closed_rx();
        let c = Client::spawn(sh(script), f).unwrap();
        let t = Some(Duration::from_secs(10));
        assert_eq!(c.call("hello", &json!({}), t).unwrap(), json!("pong 1"));
        assert_eq!(c.call("fs.listDir", &json!({"dir": "/"}), t).unwrap(), json!("pong 2"));
        assert_eq!(c.call("fail", &json!({}), t).unwrap_err(), CallError::Rpc(RpcError { code: -32000, message: "x already exists".into() }));
        let (m, p) = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!((m.as_str(), p), ("lsp.message", json!({"id": 7, "message": "hi"})));
        c.close();
        let (m, p) = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(m, "closed");
        assert_eq!(p["started"], json!(true));
        assert_eq!(p["code"], json!(0));
        assert_eq!(p["log"], json!(["starting", "bye"]));
        assert_eq!(c.call("hello", &json!({}), t).unwrap_err(), CallError::Closed);
    }

    #[cfg(unix)]
    #[test]
    fn a_missing_helper_closes_without_the_sentinel() {
        let (f, rx) = closed_rx();
        let c = Client::spawn(sh("echo 'sh: 1: exec: /home/me/.local/bin/teknik: not found' >&2; exit 127"), f).unwrap();
        assert_eq!(c.call("hello", &json!({}), Some(Duration::from_secs(10))).unwrap_err(), CallError::Closed);
        let (m, p) = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(m, "closed");
        assert_eq!(p["started"], json!(false));
        assert_eq!(p["code"], json!(127));
        assert_eq!(p["log"][0], json!("sh: 1: exec: /home/me/.local/bin/teknik: not found"));
    }

    #[cfg(unix)]
    #[test]
    fn garbage_after_the_sentinel_is_a_protocol_error() {
        let (f, rx) = closed_rx();
        let c = Client::spawn(sh("printf '\\036TEKNIK RPC 1\\nnot json\\n'; sleep 30"), f).unwrap();
        let (m, p) = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(m, "closed");
        assert_eq!(p["protocol"], json!("the remote helper sent something that is not JSON"));
        assert!(c.is_closed());
    }

    #[cfg(unix)]
    #[test]
    fn a_call_can_time_out() {
        let (f, _rx) = closed_rx();
        let c = Client::spawn(sh("printf '\\036TEKNIK RPC 1\\n'; sleep 30"), f).unwrap();
        assert_eq!(c.call("hello", &json!({}), Some(Duration::from_millis(200))).unwrap_err(), CallError::Timeout);
        c.kill();
    }
}
