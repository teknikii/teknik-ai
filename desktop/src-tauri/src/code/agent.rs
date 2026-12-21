//! The Code view's coding agent: OpenCode, the engine `teknik code` runs, as `opencode serve` for the open project
//! folder (desktop/code/src/agent). The web side builds the config (the same provider entries as `teknik code`) and
//! talks to the server over HTTP; this file only finds, installs, starts and stops OpenCode.
//!
//! - `agent_opencode_find`: the OpenCode this computer has: TEKNIK_OPENCODE_BIN, the copy this app installed
//!   (`<teknik data>/opencode/bin`, which `teknik code` also looks in), OpenCode's own installer's place, an npm
//!   install under `<teknik data>/opencode`, then the PATH.
//! - `agent_opencode_plan` / `agent_opencode_install`: OpenCode's own release for this platform from the npm
//!   registry (`@opencode/cli-<os>-<arch>`, what its npm installer picks), size shown before anything downloads,
//!   checked against the registry's sha512 integrity, then only `bin/opencode` is unpacked. Only after the user
//!   said yes in the panel.
//! - `agent_start`: `opencode serve --stdio --hostname 127.0.0.1 --port 0` in the folder, with the config in
//!   OPENCODE_CONFIG_CONTENT, the random password in OPENCODE_PASSWORD and the AI key in the server's environment
//!   only (never in argv, never on disk). The server prints `{"url"}` first and ends when its stdin closes, so it
//!   never outlives the app. Each server belongs to the Code window that started it and stops with it.
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use sha2::{Digest, Sha512};
use tauri::{AppHandle, Emitter, Manager, State, Webview};

use super::err;

/// The OpenCode release the Teknik plugin is tested with (packages/cli/commands/code.js OPENCODE_VERSION).
pub const OPENCODE_VERSION: &str = "2.6.4";
const REGISTRY: &str = "https://registry.npmjs.org";
/// Environment the web side may hand to the server: the AI key and the Core address, nothing else.
const ENV_ALLOWED: &[&str] = &["TEKNIK_API_KEY", "TEKNIK_PROVIDER_KEY", "TEKNIK_CORE"];
const START_TIMEOUT: Duration = Duration::from_secs(90);
const LOG_LINES: usize = 80;
const MAX_BINARY: u64 = 1 << 30;

// ---------- pure parts (unit tests below) ----------

/// The npm package with OpenCode's binary for a platform, as OpenCode's own npm installer picks it:
/// `@opencode/cli-<linux|darwin|windows>-<x64|arm64>[-baseline][-musl]` (baseline: an x64 CPU without AVX2).
pub fn npm_platform(os: &str, arch: &str, avx2: bool, musl: bool) -> Option<String> {
    let os = match os {
        "linux" => "linux",
        "macos" => "darwin",
        "windows" => "windows",
        _ => return None,
    };
    let arch = match arch {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return None,
    };
    let baseline = if arch == "x64" && !avx2 { "-baseline" } else { "" };
    let musl = if os == "linux" && musl { "-musl" } else { "" };
    Some(format!("@opencode/cli-{os}-{arch}{baseline}{musl}"))
}

/// The first `x.y.z` in `opencode --version` output.
pub fn parse_version(text: &str) -> Option<String> {
    let b = text.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i].is_ascii_digit() && (i == 0 || !b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'v' || b[i - 1] == b'V') {
            // x.y.z: digits and two dots
            let mut j = i;
            let mut dots = 0;
            while j < b.len() && (b[j].is_ascii_digit() || (b[j] == b'.' && dots < 2 && j + 1 < b.len() && b[j + 1].is_ascii_digit())) {
                if b[j] == b'.' {
                    dots += 1;
                }
                j += 1;
            }
            if dots == 2 {
                // an optional pre-release or build suffix
                if j < b.len() && b[j] == b'-' {
                    j += 1;
                    while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'.' || b[j] == b'-') {
                        j += 1;
                    }
                }
                return Some(text[i..j].trim_end_matches(|c: char| c == '.' || c == '-').to_string());
            }
            i = j.max(i + 1);
        } else {
            i += 1;
        }
    }
    None
}

/// The address `opencode serve --stdio` prints on its first line: `{"url":"http://127.0.0.1:<port>"}`. Anything
/// else (another host, no port) is refused.
pub fn parse_listen_line(line: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    let url = v.get("url")?.as_str()?.trim_end_matches('/');
    let rest = url.strip_prefix("http://127.0.0.1:")?;
    if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(url.to_string())
}

/// The variables the server gets from the web side: only the allowed names, non-empty, no NUL.
pub fn child_env(given: &HashMap<String, String>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = given
        .iter()
        .filter(|(k, v)| ENV_ALLOWED.contains(&k.as_str()) && !v.is_empty() && !v.contains('\0'))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    out.sort();
    out
}

/// npm's `sha512-<base64>` integrity against the bytes' digest.
pub fn integrity_matches(integrity: &str, digest: &[u8]) -> bool {
    use base64::Engine;
    match integrity.trim().strip_prefix("sha512-") {
        Some(b64) => base64::engine::general_purpose::STANDARD.encode(digest) == b64,
        None => false,
    }
}

/// Teknik's data folder (contract section 30): TEKNIK_HOME, else %LOCALAPPDATA%\Teknik on Windows, else
/// ~/.local/share/teknik.
pub fn teknik_data_dir(teknik_home: Option<&str>, home: Option<&str>, local_app_data: Option<&str>, windows: bool) -> Option<PathBuf> {
    if let Some(h) = teknik_home.filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(h));
    }
    if windows {
        return local_app_data.filter(|s| !s.is_empty()).map(|d| Path::new(d).join("Teknik"));
    }
    home.filter(|s| !s.is_empty()).map(|h| Path::new(h).join(".local").join("share").join("teknik"))
}

/// Where to look for OpenCode, in order (the PATH comes after these).
pub fn candidates(data: Option<&Path>, home: Option<&Path>, windows: bool) -> Vec<PathBuf> {
    let exe = if windows { "opencode.exe" } else { "opencode" };
    let mut out = Vec::new();
    if let Some(d) = data {
        out.push(d.join("opencode").join("bin").join(exe));
    }
    if let Some(h) = home {
        out.push(h.join(".opencode").join("bin").join(exe));
    }
    if let Some(d) = data {
        // `teknik code --setup` on Windows installs with npm under the data folder.
        out.push(d.join("opencode").join("node_modules").join("@opencode").join("cli").join("bin").join(exe));
        if !windows {
            out.push(d.join("opencode").join("node_modules").join(".bin").join(exe));
        }
    }
    out
}

/// The binary inside the platform package's tarball.
pub fn tar_binary_name(windows: bool) -> &'static str {
    if windows {
        "package/bin/opencode.exe"
    } else {
        "package/bin/opencode"
    }
}

/// Unpacks only the OpenCode binary from a package tarball (.tgz) into `dest`. Returns its size.
pub fn unpack_binary<R: Read>(tgz: R, windows: bool, dest: &Path) -> Result<u64, String> {
    let want = tar_binary_name(windows);
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(tgz));
    for entry in archive.entries().map_err(err)? {
        let mut entry = entry.map_err(err)?;
        let path = entry.path().map_err(err)?.to_string_lossy().replace('\\', "/");
        if path != want || !entry.header().entry_type().is_file() {
            continue;
        }
        let size = entry.header().size().map_err(err)?;
        if size == 0 || size > MAX_BINARY {
            return Err(format!("The OpenCode download has an unexpected binary ({size} bytes)."));
        }
        if let Some(dir) = dest.parent() {
            fs::create_dir_all(dir).map_err(err)?;
        }
        let mut out = fs::File::create(dest).map_err(err)?;
        let n = io::copy(&mut (&mut entry).take(MAX_BINARY), &mut out).map_err(err)?;
        out.flush().map_err(err)?;
        if n != size {
            return Err("The OpenCode download ended early.".into());
        }
        return Ok(n);
    }
    Err("The OpenCode download has no program in it.".into())
}

// ---------- finding OpenCode ----------

#[derive(Clone, Serialize)]
pub struct Found {
    pub path: String,
    pub version: Option<String>,
}

fn env_str(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|s| !s.is_empty())
}

fn data_dir() -> Option<PathBuf> {
    teknik_data_dir(env_str("TEKNIK_HOME").as_deref(), env_str("HOME").as_deref(), env_str("LOCALAPPDATA").as_deref(), cfg!(windows))
}

fn home_dir() -> Option<PathBuf> {
    env_str(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

fn installed_path() -> Option<PathBuf> {
    data_dir().map(|d| d.join("opencode").join("bin").join(if cfg!(windows) { "opencode.exe" } else { "opencode" }))
}

fn on_path() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let names: &[&str] = if cfg!(windows) { &["opencode.exe"] } else { &["opencode"] };
    std::env::split_paths(&path).flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| p.is_file())
}

fn quiet(c: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    let _ = c;
}

/// `<bin> --version`, at most 20 s.
fn version_of(bin: &Path) -> Option<String> {
    let mut c = Command::new(bin);
    c.arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    quiet(&mut c);
    let mut child = c.spawn().ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() < Duration::from_secs(20) => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut out = String::new();
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    parse_version(&out)
}

fn find() -> Option<PathBuf> {
    if let Some(b) = env_str("TEKNIK_OPENCODE_BIN") {
        let p = PathBuf::from(b);
        return p.is_file().then_some(p);
    }
    let home = home_dir();
    let data = data_dir();
    candidates(data.as_deref(), home.as_deref(), cfg!(windows)).into_iter().find(|p| p.is_file()).or_else(on_path)
}

#[tauri::command]
pub async fn agent_opencode_find() -> Result<Option<Found>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        find().map(|p| Found { version: version_of(&p), path: p.to_string_lossy().into_owned() })
    })
    .await
    .map_err(err)
}

// ---------- installing OpenCode ----------

#[derive(Clone, Serialize)]
pub struct Plan {
    pub package: String,
    pub version: String,
    /// bytes to download
    pub size: Option<u64>,
    /// bytes on disk once unpacked
    pub unpacked: Option<u64>,
    #[serde(skip)]
    tarball: String,
    #[serde(skip)]
    integrity: String,
}

fn this_platform() -> Option<String> {
    #[cfg(target_arch = "x86_64")]
    let avx2 = std::is_x86_feature_detected!("avx2");
    #[cfg(not(target_arch = "x86_64"))]
    let avx2 = false;
    let musl = cfg!(target_os = "linux") && Path::new("/etc/alpine-release").exists();
    npm_platform(std::env::consts::OS, std::env::consts::ARCH, avx2, musl)
}

fn client() -> Result<reqwest::Client, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .user_agent(concat!("Teknik/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| format!("Could not start a download: {e}"))
}

fn check_version(v: &str) -> Result<(), String> {
    if v.is_empty() || v.len() > 40 || !v.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
        return Err("That is not an OpenCode version.".into());
    }
    Ok(())
}

async fn plan_for(client: &reqwest::Client, version: &str) -> Result<Plan, String> {
    check_version(version)?;
    let package = this_platform().ok_or("OpenCode has no build for this computer.")?;
    let url = format!("{REGISTRY}/{package}/{version}");
    let fail = |e: String| format!("Could not look up OpenCode {version} ({e}). Check the connection and try again.");
    let resp = client.get(&url).send().await.and_then(|r| r.error_for_status()).map_err(|e| fail(e.to_string()))?;
    let body = resp.bytes().await.map_err(|e| fail(e.to_string()))?;
    let j: serde_json::Value = serde_json::from_slice(&body).map_err(|e| fail(e.to_string()))?;
    let dist = j.get("dist").ok_or_else(|| fail("no dist".into()))?;
    let tarball = dist.get("tarball").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let integrity = dist.get("integrity").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if !tarball.starts_with("https://") || !integrity.starts_with("sha512-") {
        return Err(fail("the registry entry has no checked download".into()));
    }
    let unpacked = dist.get("unpackedSize").and_then(|v| v.as_u64());
    let size = client
        .head(&tarball)
        .send()
        .await
        .ok()
        .and_then(|r| r.headers().get(reqwest::header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|s| s.parse().ok()));
    Ok(Plan { package, version: version.to_string(), size, unpacked, tarball, integrity })
}

/// What installing OpenCode `version` downloads, for the question in the panel.
#[tauri::command]
pub async fn agent_opencode_plan(version: Option<String>) -> Result<Plan, String> {
    let v = version.unwrap_or_else(|| OPENCODE_VERSION.to_string());
    plan_for(&client()?, &v).await
}

#[derive(Clone, Serialize)]
struct Progress {
    done: u64,
    total: Option<u64>,
}

/// Downloads, checks and installs OpenCode `version` into `<teknik data>/opencode/bin`. Progress goes to the
/// calling window as `agent-install-progress {done, total}`.
#[tauri::command]
pub async fn agent_opencode_install(app: AppHandle, webview: Webview, version: Option<String>) -> Result<Found, String> {
    let owner = webview.label().to_string();
    let v = version.unwrap_or_else(|| OPENCODE_VERSION.to_string());
    let c = client()?;
    let plan = plan_for(&c, &v).await?;
    let dest = installed_path().ok_or("There is no folder to install OpenCode into (no home folder).")?;
    let dir = dest.parent().ok_or("bad install folder")?.to_path_buf();
    fs::create_dir_all(&dir).map_err(err)?;
    let tgz = dir.join(format!("opencode-{}.tgz.part", plan.version));
    let fail = |e: String| format!("The OpenCode download stopped ({e}). Try again.");
    let mut resp = c.get(&plan.tarball).send().await.and_then(|r| r.error_for_status()).map_err(|e| fail(e.to_string()))?;
    let total = plan.size.or(resp.content_length());
    let mut file = fs::File::create(&tgz).map_err(err)?;
    let mut hash = Sha512::new();
    let mut done: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let _ = app.emit_to(owner.as_str(), "agent-install-progress", Progress { done, total });
    while let Some(chunk) = resp.chunk().await.map_err(|e| fail(e.to_string()))? {
        done += chunk.len() as u64;
        if done > MAX_BINARY {
            drop(file);
            let _ = fs::remove_file(&tgz);
            return Err("The OpenCode download is far bigger than expected, so it was stopped.".into());
        }
        hash.update(&chunk);
        file.write_all(&chunk).map_err(err)?;
        if last_emit.elapsed() > Duration::from_millis(200) {
            last_emit = Instant::now();
            let _ = app.emit_to(owner.as_str(), "agent-install-progress", Progress { done, total });
        }
    }
    file.flush().map_err(err)?;
    drop(file);
    let _ = app.emit_to(owner.as_str(), "agent-install-progress", Progress { done, total });
    if !integrity_matches(&plan.integrity, &hash.finalize()) {
        let _ = fs::remove_file(&tgz);
        return Err("The OpenCode download did not match its checksum, so it was deleted. Try again.".into());
    }
    let tmp = dir.join(if cfg!(windows) { "opencode.new.exe" } else { "opencode.new" });
    let tgz2 = tgz.clone();
    let tmp2 = tmp.clone();
    let unpacked = tauri::async_runtime::spawn_blocking(move || {
        let f = fs::File::open(&tgz2).map_err(err)?;
        unpack_binary(f, cfg!(windows), &tmp2)
    })
    .await
    .map_err(err)?;
    let _ = fs::remove_file(&tgz);
    unpacked?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755)).map_err(err)?;
    }
    if dest.exists() {
        let _ = fs::remove_file(&dest);
    }
    fs::rename(&tmp, &dest).map_err(err)?;
    let d2 = dest.clone();
    let version = tauri::async_runtime::spawn_blocking(move || version_of(&d2)).await.map_err(err)?;
    if version.is_none() {
        return Err("OpenCode was installed but does not start on this computer.".into());
    }
    Ok(Found { path: dest.to_string_lossy().into_owned(), version })
}

// ---------- running `opencode serve` ----------

struct Server {
    owner: String,
    child: Arc<Mutex<Child>>,
    stdin: Option<ChildStdin>,
    log: Arc<Mutex<VecDeque<String>>>,
}

#[derive(Default)]
pub struct Agents {
    next: AtomicU32,
    map: Mutex<HashMap<u32, Server>>,
}

fn stop_server(mut s: Server) {
    drop(s.stdin.take()); // --stdio: the server ends when its stdin closes
    let child = s.child.clone();
    std::thread::spawn(move || {
        let start = Instant::now();
        loop {
            let Ok(mut c) = child.lock() else { return };
            match c.try_wait() {
                Ok(Some(_)) | Err(_) => return,
                Ok(None) if start.elapsed() > Duration::from_secs(5) => {
                    let _ = c.kill();
                    let _ = c.wait();
                    return;
                }
                Ok(None) => {}
            }
            drop(c);
            std::thread::sleep(Duration::from_millis(100));
        }
    });
}

impl Agents {
    /// Stop every server the window `label` started.
    pub fn stop_owned_by(&self, label: &str) {
        if let Ok(mut map) = self.map.lock() {
            let ids: Vec<u32> = map.iter().filter(|(_, s)| s.owner == label).map(|(id, _)| *id).collect();
            for id in ids {
                if let Some(s) = map.remove(&id) {
                    stop_server(s);
                }
            }
        }
    }
}

#[derive(Clone, Serialize)]
pub struct Started {
    pub id: u32,
    pub url: String,
    pub version: Option<String>,
}

#[derive(Clone, Serialize)]
struct Exit {
    id: u32,
    code: Option<i32>,
    log: String,
}

/// Starts `opencode serve` for `folder`. `config` is the OPENCODE_CONFIG_CONTENT JSON, `password` the random
/// server password, `env` the AI key (only TEKNIK_API_KEY, TEKNIK_PROVIDER_KEY and TEKNIK_CORE are passed on).
#[tauri::command]
pub async fn agent_start(
    app: AppHandle,
    webview: Webview,
    folder: String,
    config: String,
    password: String,
    env: HashMap<String, String>,
) -> Result<Started, String> {
    let owner = webview.label().to_string();
    let dir = PathBuf::from(&folder);
    if !dir.is_dir() {
        return Err(format!("There is no folder {folder} on this computer."));
    }
    if serde_json::from_str::<serde_json::Value>(&config).map(|v| !v.is_object()).unwrap_or(true) {
        return Err("The agent's settings are not valid.".into());
    }
    if password.len() < 16 || password.contains('\0') {
        return Err("The agent needs a stronger password.".into());
    }
    let bin = tauri::async_runtime::spawn_blocking(find).await.map_err(err)?.ok_or("OpenCode is not installed.")?;
    let b2 = bin.clone();
    let version = tauri::async_runtime::spawn_blocking(move || version_of(&b2)).await.map_err(err)?;
    let mut c = Command::new(&bin);
    c.args(["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"])
        .current_dir(&dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_remove("OPENCODE_SERVER_PASSWORD")
        .env("OPENCODE_CONFIG_CONTENT", &config)
        .env("OPENCODE_PASSWORD", &password);
    for (k, v) in child_env(&env) {
        c.env(k, v);
    }
    quiet(&mut c);
    let mut child = c.spawn().map_err(|e| format!("Could not start OpenCode ({e})."))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let log: Arc<Mutex<VecDeque<String>>> = Arc::default();
    let log2 = log.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if let Ok(mut l) = log2.lock() {
                if l.len() >= LOG_LINES {
                    l.pop_front();
                }
                l.push_back(line);
            }
        }
    });
    let (tx, rx) = mpsc::channel::<Option<String>>();
    std::thread::spawn(move || {
        let mut r = BufReader::new(stdout);
        let mut first = String::new();
        let ok = r.read_line(&mut first).ok().filter(|n| *n > 0).and_then(|_| parse_listen_line(&first));
        let _ = tx.send(ok);
        // Keep reading so the server never blocks on a full pipe.
        let mut sink = [0u8; 4096];
        while matches!(r.read(&mut sink), Ok(n) if n > 0) {}
    });
    let child = Arc::new(Mutex::new(child));
    let url = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(START_TIMEOUT).ok().flatten()).await.map_err(err)?;
    let Some(url) = url else {
        let text = log.lock().map(|l| l.iter().cloned().collect::<Vec<_>>().join("\n")).unwrap_or_default();
        stop_server(Server { owner, child, stdin, log });
        return Err(if text.is_empty() { "OpenCode did not start.".to_string() } else { format!("OpenCode did not start:\n{text}") });
    };
    let agents = app.state::<Agents>();
    let id = agents.next.fetch_add(1, Ordering::SeqCst) + 1;
    agents.map.lock().map_err(err)?.insert(id, Server { owner: owner.clone(), child: child.clone(), stdin, log: log.clone() });
    // Tell the window when the server ends on its own.
    let app2 = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(500));
        let code = match child.lock() {
            Ok(mut c) => match c.try_wait() {
                Ok(Some(s)) => Some(s.code()),
                Ok(None) => None,
                Err(_) => Some(None),
            },
            Err(_) => Some(None),
        };
        if let Some(code) = code {
            if let Some(a) = app2.try_state::<Agents>() {
                if let Ok(mut m) = a.map.lock() {
                    m.remove(&id);
                }
            }
            let text = log.lock().map(|l| l.iter().cloned().collect::<Vec<_>>().join("\n")).unwrap_or_default();
            let _ = app2.emit_to(owner.as_str(), "agent-exit", Exit { id, code, log: text });
            return;
        }
    });
    Ok(Started { id, url, version })
}

#[tauri::command]
pub fn agent_stop(agents: State<'_, Agents>, id: u32) -> Result<(), String> {
    if let Some(s) = agents.map.lock().map_err(err)?.remove(&id) {
        stop_server(s);
    }
    Ok(())
}

/// The last lines OpenCode wrote to stderr, for an error report.
#[tauri::command]
pub fn agent_log(agents: State<'_, Agents>, id: u32) -> Result<String, String> {
    let map = agents.map.lock().map_err(err)?;
    let s = map.get(&id).ok_or("The agent is not running.")?;
    let text = s.log.lock().map(|l| l.iter().cloned().collect::<Vec<_>>().join("\n")).unwrap_or_default();
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_packages() {
        assert_eq!(npm_platform("linux", "x86_64", true, false).as_deref(), Some("@opencode/cli-linux-x64"));
        assert_eq!(npm_platform("linux", "x86_64", false, false).as_deref(), Some("@opencode/cli-linux-x64-baseline"));
        assert_eq!(npm_platform("linux", "x86_64", false, true).as_deref(), Some("@opencode/cli-linux-x64-baseline-musl"));
        assert_eq!(npm_platform("linux", "aarch64", false, true).as_deref(), Some("@opencode/cli-linux-arm64-musl"));
        assert_eq!(npm_platform("macos", "aarch64", false, false).as_deref(), Some("@opencode/cli-darwin-arm64"));
        assert_eq!(npm_platform("macos", "x86_64", true, true).as_deref(), Some("@opencode/cli-darwin-x64"));
        assert_eq!(npm_platform("windows", "x86_64", true, false).as_deref(), Some("@opencode/cli-windows-x64"));
        assert_eq!(npm_platform("windows", "aarch64", false, false).as_deref(), Some("@opencode/cli-windows-arm64"));
        assert_eq!(npm_platform("freebsd", "x86_64", true, false), None);
        assert_eq!(npm_platform("linux", "riscv64", true, false), None);
    }

    #[test]
    fn versions() {
        assert_eq!(parse_version("opencode v2.6.4\n").as_deref(), Some("2.6.4"));
        assert_eq!(parse_version("2.7.0-beta.1").as_deref(), Some("2.7.0-beta.1"));
        assert_eq!(parse_version("no version here"), None);
        assert_eq!(parse_version("v1.2 then 3.4.5").as_deref(), Some("3.4.5"));
    }

    #[test]
    fn listen_line() {
        assert_eq!(parse_listen_line("{\"url\":\"http://127.0.0.1:46251\"}\n").as_deref(), Some("http://127.0.0.1:46251"));
        assert_eq!(parse_listen_line("{\"url\":\"http://127.0.0.1:46251/\"}").as_deref(), Some("http://127.0.0.1:46251"));
        assert_eq!(parse_listen_line("{\"url\":\"http://0.0.0.0:46251\"}"), None);
        assert_eq!(parse_listen_line("{\"url\":\"http://127.0.0.1:\"}"), None);
        assert_eq!(parse_listen_line("{\"url\":\"http://127.0.0.1:80/x\"}"), None);
        assert_eq!(parse_listen_line("listening"), None);
    }

    #[test]
    fn only_the_key_and_core_reach_the_server() {
        let mut given = HashMap::new();
        given.insert("TEKNIK_API_KEY".to_string(), "tk_x".to_string());
        given.insert("TEKNIK_PROVIDER_KEY".to_string(), "".to_string());
        given.insert("PATH".to_string(), "/evil".to_string());
        given.insert("OPENCODE_CONFIG_CONTENT".to_string(), "{}".to_string());
        given.insert("TEKNIK_CORE".to_string(), "https://core.example.net".to_string());
        assert_eq!(
            child_env(&given),
            vec![
                ("TEKNIK_API_KEY".to_string(), "tk_x".to_string()),
                ("TEKNIK_CORE".to_string(), "https://core.example.net".to_string())
            ]
        );
    }

    #[test]
    fn integrity() {
        let digest = Sha512::digest(b"hello");
        use base64::Engine;
        let good = format!("sha512-{}", base64::engine::general_purpose::STANDARD.encode(digest));
        assert!(integrity_matches(&good, &digest));
        assert!(!integrity_matches(&good, &Sha512::digest(b"hellp")));
        assert!(!integrity_matches("sha1-abc", &digest));
    }

    #[test]
    fn folders() {
        assert_eq!(teknik_data_dir(Some("/t"), Some("/home/me"), None, false), Some(PathBuf::from("/t")));
        assert_eq!(teknik_data_dir(None, Some("/home/me"), None, false), Some(PathBuf::from("/home/me/.local/share/teknik")));
        assert_eq!(teknik_data_dir(None, None, Some("C:\\Users\\me\\AppData\\Local"), true), Some(Path::new("C:\\Users\\me\\AppData\\Local").join("Teknik")));
        assert_eq!(teknik_data_dir(None, None, None, true), None);
        let c = candidates(Some(Path::new("/d")), Some(Path::new("/h")), false);
        assert_eq!(c[0], PathBuf::from("/d/opencode/bin/opencode"));
        assert_eq!(c[1], PathBuf::from("/h/.opencode/bin/opencode"));
        assert!(c.contains(&PathBuf::from("/d/opencode/node_modules/.bin/opencode")));
        let w = candidates(Some(Path::new("/d")), None, true);
        assert!(w.iter().all(|p| p.to_string_lossy().ends_with("opencode.exe")));
    }

    fn tgz(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let gz = flate2::write::GzEncoder::new(&mut out, flate2::Compression::fast());
            let mut b = tar::Builder::new(gz);
            for (name, data) in entries {
                let mut h = tar::Header::new_gnu();
                h.set_size(data.len() as u64);
                h.set_mode(0o755);
                h.set_entry_type(tar::EntryType::Regular);
                h.set_cksum();
                b.append_data(&mut h, name, *data).unwrap();
            }
            b.into_inner().unwrap().finish().unwrap();
        }
        out
    }

    #[test]
    fn only_the_binary_is_unpacked() {
        let dir = std::env::temp_dir().join(format!("teknik-agent-unpack-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let data = tgz(&[("package/package.json", b"{}"), ("package/bin/opencode", b"#!/bin/sh\necho v2.6.4\n"), ("package/bin/other", b"x")]);
        let dest = dir.join("bin").join("opencode");
        assert_eq!(unpack_binary(&data[..], false, &dest).unwrap(), 22);
        assert_eq!(fs::read(&dest).unwrap(), b"#!/bin/sh\necho v2.6.4\n");
        assert!(!dir.join("bin").join("other").exists());
        let none = tgz(&[("package/package.json", b"{}")]);
        assert!(unpack_binary(&none[..], false, &dir.join("x")).is_err());
        let win = tgz(&[("package/bin/opencode.exe", b"MZ")]);
        assert_eq!(unpack_binary(&win[..], true, &dir.join("o.exe")).unwrap(), 2);
        let _ = fs::remove_dir_all(&dir);
    }
}
