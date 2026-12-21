//! Runs Teknik Core on this computer from the Core pack (docs/contracts.md section 29), ported from the Core app's
//! shell (core-app/src-tauri/src/lib.rs):
//!
//! - **Download.** The signed manifest sits next to the update feed (the user's `TEKNIK_UPDATE_URL` /
//!   `updates.json` url, else the feed in tauri.conf.json; no other address). The pack downloads with HTTP Range
//!   resume into `<app data>/core-pack/<version>.partial/`, is checked and unpacked by `pack::install`. Nothing is
//!   downloaded unless the owner turned Core here on.
//! - **Process.** `node/bin/node teknik/packages/core-runtime/main.js --data <dir> --resources teknik` with
//!   `std::process::Command` (no shell plugin). JSON lines both ways: stdout events `ready`, `status`, `fatal`,
//!   `open`; stdin commands `start`, `stop`, `restart`, `open`, `quit`. Closing stdin also stops it, so the runtime
//!   never outlives the app.
//! - **Supervision.** An unexpected exit restarts it after 3 s, doubling up to 60 s; after 6 quick failures it stays
//!   stopped and says why (the Core app used to crash-loop).
//! - **Version lock.** After an app update the old pack keeps running while the new one downloads and is checked;
//!   the new one is used from the next restart of Teknik Core (next app start, a crash restart, or "Restart Teknik
//!   Core"). The two newest packs are kept; older ones are deleted once the app's own version has started.
use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager, Url};

use super::{pack, tray};

const MAX_FAILURES: u32 = 6;
const LOG_LINES: usize = 80;
/// The manifest and its signature are small; anything bigger is not ours.
const MANIFEST_MAX: usize = 1 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Off,
    Downloading,
    Starting,
    Running,
    Restarting,
    Error,
}

/// Address and token of the runtime's control API (127.0.0.1, per-run token), for the "This computer" window.
#[derive(Debug, Default, Clone, Serialize)]
pub struct RuntimeInfo {
    pub control: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    pub done: u64,
    pub total: u64,
}

/// What the status command and the tray show.
#[derive(Debug, Clone)]
pub struct Snapshot {
    pub phase: Phase,
    pub message: Option<String>,
    pub progress: Option<Progress>,
    pub status_text: String,
    pub pack_version: Option<String>,
    pub update_ready: bool,
}

struct Inner {
    phase: Phase,
    message: Option<String>,
    progress: Option<Progress>,
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    info: Option<RuntimeInfo>,
    status_text: String,
    log: VecDeque<String>,
    /// Bumped for every start and stop: watchers of an older process leave it alone.
    gen: u64,
    /// The owner wants it running (supervision restarts it only then).
    wanted: bool,
    /// A pack is being prepared (download or unpack): no second start meanwhile.
    busy: bool,
    pack_version: Option<String>,
    /// A newer pack (the app's own version) is installed and waits for the next restart.
    update_ready: bool,
    started: Option<Instant>,
    failures: u32,
    last_notify: Option<Instant>,
}

impl Default for Inner {
    fn default() -> Self {
        Inner {
            phase: Phase::Off,
            message: None,
            progress: None,
            child: None,
            stdin: None,
            info: None,
            status_text: String::new(),
            log: VecDeque::new(),
            gen: 0,
            wanted: false,
            busy: false,
            pack_version: None,
            update_ready: false,
            started: None,
            failures: 0,
            last_notify: None,
        }
    }
}

#[derive(Default)]
pub struct Shell {
    inner: Mutex<Inner>,
}

fn with<T>(app: &AppHandle, f: impl FnOnce(&mut Inner) -> T) -> T {
    let shell = app.state::<Shell>();
    let mut guard = shell.inner.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut guard)
}

fn remember(inner: &mut Inner, line: String) {
    if inner.log.len() >= LOG_LINES {
        inner.log.pop_front();
    }
    inner.log.push_back(line);
}

pub fn snapshot(app: &AppHandle) -> Snapshot {
    with(app, |s| Snapshot {
        phase: s.phase,
        message: s.message.clone(),
        progress: s.progress.clone(),
        status_text: s.status_text.clone(),
        pack_version: s.pack_version.clone(),
        update_ready: s.update_ready,
    })
}

pub fn info(app: &AppHandle) -> Result<RuntimeInfo, String> {
    with(app, |s| {
        if let Some(i) = s.info.clone() {
            return Ok(i);
        }
        if s.phase == Phase::Error {
            return Err(format!("fatal: {}", s.message.clone().unwrap_or_else(|| "Teknik Core stopped".into())));
        }
        if s.phase == Phase::Off {
            return Err("off".into());
        }
        Err("starting".into())
    })
}

pub fn log(app: &AppHandle) -> Vec<String> {
    with(app, |s| s.log.iter().cloned().collect())
}

/// Something changed. The "This computer" page asks for the status itself (`core_here_status`); the chat page's
/// `teknikNative.features.coreHereOn` follows the on/off setting (`super::set_on`).
fn notify(app: &AppHandle) {
    let _ = app;
}

fn set_phase(app: &AppHandle, phase: Phase, message: Option<String>) {
    with(app, |s| {
        s.phase = phase;
        s.message = message.clone();
        if phase != Phase::Downloading {
            s.progress = None;
        }
    });
    let line = match (phase, &message) {
        (Phase::Error, Some(m)) => m.clone(),
        (Phase::Downloading, _) => "Downloading Teknik Core...".into(),
        (Phase::Starting, _) => "Teknik Core is starting...".into(),
        (Phase::Restarting, _) => "Teknik Core is restarting...".into(),
        _ => String::new(),
    };
    if !line.is_empty() {
        tray::set_status(app, &line);
    }
    notify(app);
}

fn app_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

/* ------------------------------------------------------------------ download ----------------------------------- */

/// The update feed the manifest sits next to: the user's override, else the app's own configured feed.
pub fn feed(app: &AppHandle) -> Result<Url, String> {
    crate::prefs::feed_url(app).or_else(|| configured_feed(app)).ok_or_else(|| {
        "No update feed is set, so there is nowhere to download Teknik Core from. Set one in updates.json (\"url\") \
         or TEKNIK_UPDATE_URL."
            .to_string()
    })
}

fn updater_config(app: &AppHandle) -> Option<serde_json::Value> {
    app.config().plugins.0.get("updater").cloned()
}

fn configured_feed(app: &AppHandle) -> Option<Url> {
    updater_config(app)?.get("endpoints")?.as_array()?.first()?.as_str()?.parse().ok()
}

fn pubkey(app: &AppHandle) -> Result<String, String> {
    updater_config(app)
        .and_then(|c| c.get("pubkey").and_then(|v| v.as_str()).map(str::to_string))
        .filter(|k| !k.trim().is_empty())
        .ok_or_else(|| "This build has no updater key, so a Teknik Core pack cannot be checked.".to_string())
}

fn client() -> Result<reqwest::Client, String> {
    // Same TLS set-up as the updater plugin (rustls with ring).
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

async fn get_small(client: &reqwest::Client, url: &Url) -> Result<Vec<u8>, String> {
    let mut resp = client
        .get(url.as_str())
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Could not download {url}: {e}"))?;
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("Could not download {url}: {e}"))? {
        out.extend_from_slice(&chunk);
        if out.len() > MANIFEST_MAX {
            return Err(format!("{url} is too big to be a Teknik Core pack list"));
        }
    }
    Ok(out)
}

/// How to continue a download of `size` bytes when `have` bytes are already on disk.
#[derive(Debug, PartialEq, Eq)]
pub enum Resume {
    /// Already whole (size and sha256 are checked by `pack::install`).
    Done,
    /// Ask for the rest with `Range: bytes=<n>-`.
    From(u64),
    /// Start over (nothing there, or more than the list says).
    Fresh,
}

pub fn resume_plan(have: u64, size: u64) -> Resume {
    if have == 0 || have > size {
        Resume::Fresh
    } else if have == size {
        Resume::Done
    } else {
        Resume::From(have)
    }
}

/// Downloads `url` into `dest`, continuing a partial file with an HTTP Range request. Stops as soon as more than
/// `size` bytes arrive (the file is deleted). A server that ignores Range sends the whole file, which replaces the
/// partial one. `progress(done, total)` is called as bytes arrive.
pub async fn download(
    client: &reqwest::Client,
    url: &Url,
    dest: &Path,
    size: u64,
    mut progress: impl FnMut(u64, u64),
) -> Result<(), String> {
    use reqwest::header::{CONTENT_RANGE, RANGE};
    use reqwest::StatusCode;
    if let Some(dir) = dest.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let fail = |e: String| format!("The Teknik Core download stopped ({e}). It continues where it left off next time.");
    for _attempt in 0..2 {
        let have = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
        let from = match resume_plan(have, size) {
            Resume::Done => return Ok(()),
            Resume::From(n) => n,
            Resume::Fresh => {
                let _ = fs::remove_file(dest);
                0
            }
        };
        let mut req = client.get(url.as_str());
        if from > 0 {
            req = req.header(RANGE, format!("bytes={from}-"));
        }
        let mut resp = req.send().await.map_err(|e| fail(e.to_string()))?;
        let status = resp.status();
        let mut done = if from > 0 && status == StatusCode::PARTIAL_CONTENT {
            let range = resp.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()).unwrap_or("");
            if !range.starts_with(&format!("bytes {from}-")) {
                // Not the part we asked for: start over.
                let _ = fs::remove_file(dest);
                continue;
            }
            from
        } else if status == StatusCode::RANGE_NOT_SATISFIABLE {
            let _ = fs::remove_file(dest);
            continue;
        } else if status.is_success() {
            0
        } else {
            return Err(fail(format!("the server answered {status}")));
        };
        let mut file = if done > 0 {
            fs::OpenOptions::new().append(true).open(dest)
        } else {
            fs::File::create(dest)
        }
        .map_err(|e| e.to_string())?;
        progress(done, size);
        while let Some(chunk) = resp.chunk().await.map_err(|e| fail(e.to_string()))? {
            done += chunk.len() as u64;
            if done > size {
                drop(file);
                let _ = fs::remove_file(dest);
                return Err(format!(
                    "The downloaded Teknik Core pack was deleted: it is bigger than the list says ({size} bytes)."
                ));
            }
            file.write_all(&chunk).map_err(|e| e.to_string())?;
            progress(done, size);
        }
        file.flush().map_err(|e| e.to_string())?;
        return if done == size { Ok(()) } else { Err(fail(format!("{done} of {size} bytes"))) };
    }
    Err(fail("the server did not send the part that was missing".into()))
}

/// Fetches, checks and installs the pack for the app's own version. Returns its folder.
async fn fetch_pack(app: &AppHandle, show: bool) -> Result<PathBuf, String> {
    let target = pack::current_target().ok_or("There is no Teknik Core pack for this computer.")?;
    let root = super::pack_root(app)?;
    let version = app_version(app);
    if let Some(dir) = pack::installed(&root, &version, target) {
        return Ok(dir);
    }
    if show {
        set_phase(app, Phase::Downloading, None);
    }
    let manifest_url = pack::manifest_url(&feed(app)?).map_err(|e| e.to_string())?;
    let sig_url = pack::signature_url(&manifest_url).map_err(|e| e.to_string())?;
    let client = client()?;
    let bytes = get_small(&client, &manifest_url).await?;
    let sig = get_small(&client, &sig_url).await?;
    let sig = String::from_utf8(sig).map_err(|_| "The Teknik Core pack signature is not text.".to_string())?;
    let manifest = pack::verify_manifest(&bytes, &sig, &pubkey(app)?, &version).map_err(|e| e.to_string())?;
    let file = manifest.file_for(target).map_err(|e| e.to_string())?.clone();
    let url = pack::file_url(&manifest_url, &file.url).map_err(|e| e.to_string())?;
    let dest = pack::download_path(&root, &version);
    let handle = app.clone();
    download(&client, &url, &dest, file.size, move |done, total| {
        if !show {
            return;
        }
        let tell = with(&handle, |s| {
            s.progress = Some(Progress { done, total });
            let due = s.last_notify.map_or(true, |t| t.elapsed() >= Duration::from_millis(400)) || done == total;
            if due {
                s.last_notify = Some(Instant::now());
            }
            due
        });
        if tell {
            let pct = if total > 0 { done * 100 / total } else { 0 };
            tray::set_status(&handle, &format!("Downloading Teknik Core ({pct}%)"));
            notify(&handle);
        }
    })
    .await?;
    let (r, v, t) = (root.clone(), version.clone(), target.to_string());
    tauri::async_runtime::spawn_blocking(move || pack::install(&r, &v, &t, &file))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// `x.y.z[-pre]` as numbers for sorting (anything unreadable sorts first).
pub fn version_key(v: &str) -> (u64, u64, u64, bool, String) {
    let (core, pre) = match v.split_once('-') {
        Some((c, p)) => (c, p.to_string()),
        None => (v, String::new()),
    };
    let mut n = core.split('.').map(|x| x.parse::<u64>().unwrap_or(0));
    let (a, b, c) = (n.next().unwrap_or(0), n.next().unwrap_or(0), n.next().unwrap_or(0));
    // A release sorts after its pre-releases.
    (a, b, c, pre.is_empty(), pre)
}

/// Installed packs for `target`, newest first.
pub fn installed_versions(root: &Path, target: &str) -> Vec<(String, PathBuf)> {
    let mut out: Vec<(String, PathBuf)> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str().map(str::to_string))
        .filter(|name| !name.ends_with(".partial"))
        .filter_map(|v| pack::installed(root, &v, target).map(|d| (v, d)))
        .collect();
    out.sort_by(|a, b| version_key(&b.0).cmp(&version_key(&a.0)));
    out
}

/// Keeps the two newest packs and the download of `current`; deletes older packs and other half downloads.
pub fn prune(root: &Path, target: &str, current: &str) {
    let keep: Vec<String> = installed_versions(root, target).into_iter().take(2).map(|(v, _)| v).collect();
    let Ok(entries) = fs::read_dir(root) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let version = name.strip_suffix(".partial").unwrap_or(&name);
        let keep_it = if name.ends_with(".partial") { version == current } else { keep.iter().any(|k| k == version) };
        if !keep_it && e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

/// The pack to start: the app's own version, else (after an app update) the newest older one while the new one
/// downloads in the background. With none, downloads the app's version first.
async fn prepare(app: &AppHandle) -> Result<PathBuf, String> {
    let target = pack::current_target().ok_or("There is no Teknik Core pack for this computer.")?;
    let root = super::pack_root(app)?;
    let version = app_version(app);
    if let Some(dir) = pack::installed(&root, &version, target) {
        return Ok(dir);
    }
    if let Some((old, dir)) = installed_versions(&root, target).into_iter().next() {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            match fetch_pack(&handle, false).await {
                Ok(_) => {
                    with(&handle, |s| {
                        s.update_ready = true;
                        remember(s, "Teknik Core update downloaded; it is used from the next restart.".into());
                    });
                    notify(&handle);
                }
                Err(e) => with(&handle, |s| remember(s, format!("Teknik Core update: {e}"))),
            }
        });
        with(app, |s| remember(s, format!("Starting Teknik Core {old} while {version} downloads.")));
        return Ok(dir);
    }
    fetch_pack(app, true).await
}

/* ------------------------------------------------------------------ process ------------------------------------ */

/// The runtime's command line (contract section 29), run from the pack's own Node.
pub fn command(pack_dir: &Path, target: &str, data: &Path) -> Command {
    let teknik = pack_dir.join("teknik");
    let mut c = Command::new(pack_dir.join(pack::node_path(target)));
    c.arg(pack_dir.join(pack::RUNTIME_MAIN))
        .arg("--data")
        .arg(data)
        .arg("--resources")
        .arg(&teknik)
        .current_dir(&teknik)
        .env("TEKNIK_CORE_DATA", data)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

/// Turn on, or resume at app start: make sure a pack is there (download if needed), then start it, and show the
/// tray. Does nothing when it already runs or is being prepared.
pub fn turn_on(app: &AppHandle) {
    let go = with(app, |s| {
        s.wanted = true;
        if s.busy || s.child.is_some() {
            return false;
        }
        s.busy = true;
        s.failures = 0;
        true
    });
    tray::show(app);
    if !go {
        return;
    }
    set_phase(app, Phase::Starting, None);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let r = prepare(&handle).await;
        let wanted = with(&handle, |s| {
            s.busy = false;
            s.wanted
        });
        match r {
            Ok(dir) if wanted => start(&handle, &dir),
            Ok(_) => set_phase(&handle, Phase::Off, None),
            Err(e) => {
                with(&handle, |s| remember(s, e.clone()));
                set_phase(&handle, Phase::Error, Some(e));
            }
        }
    });
}

fn start(app: &AppHandle, dir: &Path) {
    let Some(target) = pack::current_target() else { return };
    let data = match super::data_dir(app).and_then(|d| fs::create_dir_all(&d).map(|_| d).map_err(|e| e.to_string())) {
        Ok(d) => d,
        Err(e) => {
            set_phase(app, Phase::Error, Some(format!("Teknik Core has no data folder: {e}")));
            return;
        }
    };
    let mut child = match command(dir, target, &data).spawn() {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("Could not launch Teknik Core: {e}");
            with(app, |s| remember(s, msg.clone()));
            set_phase(app, Phase::Error, Some(msg));
            return;
        }
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let version = dir.file_name().map(|n| n.to_string_lossy().into_owned());
    let gen = with(app, |s| {
        s.gen += 1;
        s.stdin = child.stdin.take();
        s.child = Some(child);
        s.info = None;
        s.pack_version = version.clone();
        s.update_ready = false;
        s.started = Some(Instant::now());
        s.gen
    });
    set_phase(app, Phase::Starting, None);
    if let Some(out) = stdout {
        let handle = app.clone();
        thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                let Ok(line) = line else { break };
                on_line(&handle, gen, &line);
            }
        });
    }
    if let Some(err) = stderr {
        let handle = app.clone();
        thread::spawn(move || {
            for line in BufReader::new(err).lines() {
                let Ok(line) = line else { break };
                let text = line.trim_end().to_string();
                eprintln!("[runtime] {text}");
                with(&handle, |s| remember(s, text));
            }
        });
    }
    let handle = app.clone();
    thread::spawn(move || supervise(&handle, gen));
}

/// One JSON line from the runtime's stdout.
fn on_line(app: &AppHandle, gen: u64, line: &str) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { return };
    if with(app, |s| s.gen) != gen {
        return;
    }
    match v["event"].as_str() {
        Some("ready") => {
            let version = with(app, |s| {
                s.info = Some(RuntimeInfo {
                    control: v["control"].as_str().unwrap_or_default().into(),
                    token: v["token"].as_str().unwrap_or_default().into(),
                });
                s.pack_version.clone()
            });
            set_phase(app, Phase::Running, None);
            // The app's own version started once: older packs can go (the two newest stay).
            if version.as_deref() == Some(app_version(app).as_str()) {
                if let (Ok(root), Some(target)) = (super::pack_root(app), pack::current_target()) {
                    prune(&root, target, &app_version(app));
                }
            }
        }
        Some("status") => {
            let text = v["text"].as_str().unwrap_or("Teknik Core").to_string();
            with(app, |s| s.status_text = text.clone());
            tray::set_status(app, &text);
            notify(app);
        }
        Some("fatal") => {
            let msg = v["message"].as_str().unwrap_or("unknown error").to_string();
            with(app, |s| {
                remember(s, format!("fatal: {msg}"));
                s.message = Some(msg);
            });
            notify(app);
        }
        Some("open") => match v["url"].as_str() {
            Some(url) => open_in_main(app, url),
            None => super::open_computer(app, Some("home")),
        },
        _ => {}
    }
}

/// Shows the local Core's sign-in link in the main window. Only loopback addresses are accepted.
fn open_in_main(app: &AppHandle, url: &str) {
    let Ok(u) = url.parse::<Url>() else { return };
    if !is_loopback_http(&u) {
        return;
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.navigate(u);
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

pub fn is_loopback_http(u: &Url) -> bool {
    u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1") | Some("localhost") | Some("[::1]"))
}

/// Backoff before restart number `n` (1-based): 3 s, 6 s, 12 s ... up to 60 s.
pub fn backoff(n: u32) -> Duration {
    Duration::from_secs((3u64 << n.saturating_sub(1).min(5)).min(60))
}

fn supervise(app: &AppHandle, gen: u64) {
    loop {
        thread::sleep(Duration::from_millis(300));
        let exited = with(app, |s| {
            if s.gen != gen {
                return Some(None);
            }
            let Some(child) = s.child.as_mut() else { return Some(None) };
            match child.try_wait() {
                Ok(Some(status)) => Some(Some(status.code())),
                Ok(None) => None,
                Err(_) => Some(Some(None)),
            }
        });
        let code = match exited {
            None => continue,
            Some(None) => return, // stopped on purpose, or replaced
            Some(Some(code)) => code,
        };
        let restart = with(app, |s| {
            s.child = None;
            s.stdin = None;
            s.info = None;
            remember(s, format!("Teknik Core stopped (exit code {code:?})"));
            if !s.wanted {
                return None;
            }
            if s.started.map_or(false, |t| t.elapsed() > Duration::from_secs(60)) {
                s.failures = 0;
            }
            s.failures += 1;
            if s.failures > MAX_FAILURES {
                return Some(None);
            }
            Some(Some(backoff(s.failures)))
        });
        match restart {
            None => set_phase(app, Phase::Off, None),
            Some(None) => {
                let why = snapshot(app).message.unwrap_or_default();
                let msg = format!(
                    "Teknik Core stopped again and again, so it was not restarted.{} Copy the details, then press Start.",
                    if why.is_empty() { String::new() } else { format!(" Last error: {why}.") }
                );
                set_phase(app, Phase::Error, Some(msg));
                with(app, |s| s.wanted = false);
            }
            Some(Some(delay)) => {
                set_phase(app, Phase::Restarting, None);
                thread::sleep(delay);
                // Still wanted, and nobody started or stopped it meanwhile.
                let again = with(app, |s| s.wanted && s.gen == gen && s.child.is_none() && !s.busy);
                if again {
                    // Picks up a pack update that finished meanwhile.
                    with(app, |s| s.busy = true);
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let r = prepare(&handle).await;
                        with(&handle, |s| s.busy = false);
                        match r {
                            Ok(dir) if with(&handle, |s| s.wanted) => start(&handle, &dir),
                            Ok(_) => set_phase(&handle, Phase::Off, None),
                            Err(e) => set_phase(&handle, Phase::Error, Some(e)),
                        }
                    });
                }
            }
        }
        return;
    }
}

/// Sends a command to the runtime (`start`, `stop`, `restart`, `open`, `quit`).
pub fn send(app: &AppHandle, cmd: &str) -> Result<(), String> {
    if !["start", "stop", "restart", "open", "quit"].contains(&cmd) {
        return Err(format!("unknown command {cmd}"));
    }
    with(app, |s| match s.stdin.as_mut() {
        Some(w) => w
            .write_all(format!("{{\"cmd\":\"{cmd}\"}}\n").as_bytes())
            .and_then(|_| w.flush())
            .map_err(|e| e.to_string()),
        None => Err("Teknik Core is not running.".into()),
    })
}

/// Stops the runtime and waits for it (up to `wait`, then it is killed). Supervision leaves it stopped.
pub fn stop_blocking(app: &AppHandle, wait: Duration) {
    let (child, stdin) = with(app, |s| {
        s.wanted = false;
        s.gen += 1;
        s.info = None;
        (s.child.take(), s.stdin.take())
    });
    if let Some(mut child) = child {
        if let Some(mut w) = stdin {
            let _ = w.write_all(b"{\"cmd\":\"quit\"}\n");
            let _ = w.flush();
            // Closing stdin also tells the runtime to shut down.
        }
        let until = Instant::now() + wait;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < until => thread::sleep(Duration::from_millis(200)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
            }
        }
    }
    set_phase(app, Phase::Off, None);
}

/// Restarts the whole runtime (and moves to a downloaded update).
pub fn restart_core(app: &AppHandle) {
    let handle = app.clone();
    thread::spawn(move || {
        stop_blocking(&handle, Duration::from_secs(10));
        turn_on(&handle);
    });
}

/// "Quit Teknik" in the tray: stop the runtime cleanly, then leave.
pub fn quit_app(app: &AppHandle) {
    let handle = app.clone();
    thread::spawn(move || {
        stop_blocking(&handle, Duration::from_secs(10));
        handle.exit(0);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;
    use std::sync::Arc;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("teknik-runtime-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn resume_plans() {
        assert_eq!(resume_plan(0, 10), Resume::Fresh);
        assert_eq!(resume_plan(4, 10), Resume::From(4));
        assert_eq!(resume_plan(10, 10), Resume::Done);
        assert_eq!(resume_plan(11, 10), Resume::Fresh, "more than the list says: start over");
    }

    #[test]
    fn backoff_doubles_up_to_a_minute() {
        let secs: Vec<u64> = (1..=8).map(|n| backoff(n).as_secs()).collect();
        assert_eq!(secs, vec![3, 6, 12, 24, 48, 60, 60, 60]);
    }

    #[test]
    fn versions_sort_newest_first() {
        let mut v = vec!["0.8.0", "0.10.0", "0.9.1", "0.9.1-beta.1", "junk"];
        v.sort_by(|a, b| version_key(b).cmp(&version_key(a)));
        assert_eq!(v, vec!["0.10.0", "0.9.1", "0.9.1-beta.1", "0.8.0", "junk"]);
    }

    #[test]
    fn only_loopback_sign_in_links_open() {
        for ok in ["http://127.0.0.1:8080/api/auth/desktop?t=x", "http://localhost:1/"] {
            assert!(is_loopback_http(&ok.parse().unwrap()), "{ok}");
        }
        for bad in ["https://127.0.0.1/", "http://127.0.0.1.evil.com/", "http://example.com/", "file:///etc/passwd"] {
            assert!(!is_loopback_http(&bad.parse().unwrap()), "{bad}");
        }
    }

    fn fake_pack(root: &Path, version: &str, target: &str) {
        let d = root.join(version);
        fs::create_dir_all(d.join("node/bin")).unwrap();
        fs::create_dir_all(d.join("node")).unwrap();
        fs::create_dir_all(d.join("teknik/packages/core-runtime")).unwrap();
        fs::write(d.join(pack::node_path(target)), "x").unwrap();
        fs::write(d.join(pack::RUNTIME_MAIN), "x").unwrap();
        let pj = format!(r#"{{"format":"teknik-core-pack","version":"{version}","target":"{target}"}}"#);
        fs::write(d.join("pack.json"), pj).unwrap();
    }

    #[test]
    fn keeps_the_two_newest_packs() {
        let root = tmp("prune");
        let t = "linux-x86_64";
        for v in ["0.7.0", "0.8.0", "0.9.0"] {
            fake_pack(&root, v, t);
        }
        fs::create_dir_all(root.join("0.6.0.partial")).unwrap();
        fs::create_dir_all(root.join("0.9.0.partial")).unwrap();
        fs::create_dir_all(root.join("broken")).unwrap();
        assert_eq!(installed_versions(&root, t).iter().map(|(v, _)| v.as_str()).collect::<Vec<_>>(), ["0.9.0", "0.8.0", "0.7.0"]);
        prune(&root, t, "0.9.0");
        let mut left: Vec<String> = fs::read_dir(&root).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, ["0.8.0", "0.9.0", "0.9.0.partial"]);
        let _ = fs::remove_dir_all(root);
    }

    /// A tiny HTTP server for one file: honours Range unless `ignore_range`, can send `extra` bytes too many.
    fn serve(body: Arc<Vec<u8>>, ignore_range: bool, extra: usize) -> (Url, Arc<Mutex<Vec<String>>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url: Url = format!("http://{}/pack.tar.gz", l.local_addr().unwrap()).parse().unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        thread::spawn(move || {
            for stream in l.incoming() {
                let Ok(mut s) = stream else { continue };
                let mut req = Vec::new();
                let mut b = [0u8; 1];
                while !req.ends_with(b"\r\n\r\n") && s.read(&mut b).unwrap_or(0) == 1 {
                    req.push(b[0]);
                }
                let req = String::from_utf8_lossy(&req).to_lowercase();
                let range = req.lines().find_map(|l| l.strip_prefix("range: bytes=").map(|r| r.trim_end_matches('-').parse::<usize>().unwrap_or(0)));
                seen2.lock().unwrap().push(range.map(|r| format!("from {r}")).unwrap_or_else(|| "whole".into()));
                let mut data = body.to_vec();
                data.extend(std::iter::repeat(b'!').take(extra));
                let head = match range {
                    Some(from) if !ignore_range => {
                        let total = data.len();
                        data = data[from..].to_vec();
                        format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {from}-{}/{total}\r\n", total - 1)
                    }
                    _ => "HTTP/1.1 200 OK\r\n".to_string(),
                };
                let _ = s.write_all(format!("{head}Content-Length: {}\r\nConnection: close\r\n\r\n", data.len()).as_bytes());
                let _ = s.write_all(&data);
            }
        });
        (url, seen)
    }

    fn body() -> Arc<Vec<u8>> {
        Arc::new((0..50_000u32).map(|i| (i % 251) as u8).collect())
    }

    fn run(url: &Url, dest: &Path, size: u64) -> Result<(), String> {
        let c = client().unwrap();
        tauri::async_runtime::block_on(download(&c, url, dest, size, |_, _| {}))
    }

    #[test]
    fn download_resumes_with_range() {
        let b = body();
        let (url, seen) = serve(b.clone(), false, 0);
        let dir = tmp("resume");
        let dest = dir.join("x.partial").join("pack.tar.gz");
        fs::create_dir_all(dest.parent().unwrap()).unwrap();
        fs::write(&dest, &b[..12_345]).unwrap();
        run(&url, &dest, b.len() as u64).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), *b);
        assert_eq!(*seen.lock().unwrap(), vec!["from 12345".to_string()]);
        // Already whole: no request at all.
        run(&url, &dest, b.len() as u64).unwrap();
        assert_eq!(seen.lock().unwrap().len(), 1);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_server_without_range_sends_it_all_again() {
        let b = body();
        let (url, seen) = serve(b.clone(), true, 0);
        let dir = tmp("norange");
        let dest = dir.join("pack.tar.gz");
        fs::write(&dest, &b[..999]).unwrap();
        run(&url, &dest, b.len() as u64).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), *b);
        assert_eq!(*seen.lock().unwrap(), vec!["from 999".to_string()]);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn too_many_bytes_abort_and_delete() {
        let b = body();
        let (url, _) = serve(b.clone(), false, 10);
        let dir = tmp("toobig");
        let dest = dir.join("pack.tar.gz");
        let e = run(&url, &dest, b.len() as u64).unwrap_err();
        assert!(e.contains("bigger than the list says"), "{e}");
        assert!(!dest.exists());
        // A partial file longer than the list is thrown away and fetched again.
        let (url2, seen2) = serve(b.clone(), false, 0);
        fs::write(&dest, vec![0u8; b.len() + 5]).unwrap();
        run(&url2, &dest, b.len() as u64).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), *b);
        assert_eq!(*seen2.lock().unwrap(), vec!["whole".to_string()]);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_short_download_keeps_what_arrived() {
        let b = body();
        let (url, _) = serve(Arc::new(b[..20_000].to_vec()), false, 0);
        let dir = tmp("short");
        let dest = dir.join("pack.tar.gz");
        let e = run(&url, &dest, b.len() as u64).unwrap_err();
        assert!(e.contains("continues where it left off"), "{e}");
        assert_eq!(fs::metadata(&dest).unwrap().len(), 20_000, "kept for the next try");
        let _ = fs::remove_dir_all(dir);
    }

    /// CI (the core-pack job): starts the runtime from the real pack built for this runner, waits for `ready`,
    /// asks for a status line, sends `quit` and checks it exits. Skipped unless TEKNIK_CORE_PACK_DIR is set.
    #[test]
    fn ci_pack_runs() {
        let Ok(dir) = std::env::var("TEKNIK_CORE_PACK_DIR") else {
            eprintln!("ci_pack_runs skipped (TEKNIK_CORE_PACK_DIR not set)");
            return;
        };
        let dir = PathBuf::from(dir);
        let target = pack::current_target().expect("a pack target for this runner");
        let version = env!("CARGO_PKG_VERSION");
        let root = tmp("ci");
        let dl = pack::download_path(&root, version);
        fs::create_dir_all(dl.parent().unwrap()).unwrap();
        let name = format!("TeknikCorePack-{target}.tar.gz");
        fs::copy(dir.join(&name), &dl).unwrap();
        let want = pack::PackFile { url: name, sha256: pack::sha256_file(&dl).unwrap(), size: fs::metadata(&dl).unwrap().len() };
        let pack_dir = pack::install(&root, version, target, &want).unwrap();
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();
        let mut child = command(&pack_dir, target, &data).spawn().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let out = child.stdout.take().unwrap();
        thread::spawn(move || {
            for l in BufReader::new(out).lines().map_while(Result::ok) {
                let _ = tx.send(l);
            }
        });
        let wait_for = |ev: &str| -> serde_json::Value {
            let until = Instant::now() + Duration::from_secs(90);
            while Instant::now() < until {
                if let Ok(l) = rx.recv_timeout(Duration::from_secs(1)) {
                    eprintln!("[runtime] {l}");
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&l) {
                        if v["event"] == ev {
                            return v;
                        }
                    }
                }
            }
            panic!("no {ev} event from the runtime");
        };
        let ready = wait_for("ready");
        assert!(ready["control"].as_str().unwrap().starts_with("http://127.0.0.1:"));
        assert!(ready["token"].as_str().unwrap().len() >= 16);
        stdin.write_all(b"{\"cmd\":\"open\"}\n").unwrap();
        let open = wait_for("open");
        assert!(open["url"].is_null(), "no mode chosen yet: the shell shows the setup instead");
        stdin.write_all(b"{\"cmd\":\"quit\"}\n").unwrap();
        let until = Instant::now() + Duration::from_secs(30);
        let status = loop {
            if let Some(s) = child.try_wait().unwrap() {
                break s;
            }
            assert!(Instant::now() < until, "the runtime did not quit");
            thread::sleep(Duration::from_millis(200));
        };
        assert!(status.success(), "{status:?}");
        assert!(data.join("settings.json").is_file(), "the runtime used the data folder it was given");
        let _ = fs::remove_dir_all(root);
    }
}
