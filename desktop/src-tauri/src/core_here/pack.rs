//! Core pack: check the signed manifest, check a downloaded pack and unpack it safely
//! (docs/contracts.md section 29).
//!
//! - The manifest (`core-pack.json`) sits next to the update feed. Its signature (`core-pack.json.sig`, made by
//!   `tauri signer sign` with the updater key) is checked against the updater public key over the exact bytes
//!   **before** any field is read. The signature covers every sha256, so the tarballs are not signed one by one.
//! - The pack version must equal the app version (version lock).
//! - A download lives in `<root>/<version>.partial/pack.tar.gz`; its size and sha256 are checked, it is unpacked
//!   into `<version>.partial/` and the folder is renamed to `<root>/<version>/`.
//! - Only plain files and folders under `pack.json`, `node/` and `teknik/` are accepted. Absolute paths, `..`,
//!   links and device files reject the whole pack.
//!
//! Downloading (HTTP Range resume) and starting the runtime live in the runtime module (WP-D6b).
#![allow(dead_code)] // the runtime module (WP-D6b) calls these

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};

use base64::Engine as _;
use sha2::{Digest, Sha256};
use tauri::Url;

pub const FORMAT: &str = "teknik-core-pack";
pub const SCHEMA: u64 = 1;
pub const MANIFEST_NAME: &str = "core-pack.json";
/// Name of the download inside `<version>.partial/`.
pub const DOWNLOAD_NAME: &str = "pack.tar.gz";
/// The runtime's entry point inside an unpacked pack.
pub const RUNTIME_MAIN: &str = "teknik/packages/core-runtime/main.js";
const TOP_LEVEL: [&str; 3] = ["pack.json", "node", "teknik"];

#[derive(Debug)]
pub enum PackError {
    /// Bad or missing signature: nothing may be downloaded.
    Signature(String),
    Manifest(String),
    Version { pack: String, app: String },
    Schema(u64),
    Address(String),
    NoTarget(String),
    File(String),
    Unpack(String),
    Io(io::Error),
}

impl fmt::Display for PackError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PackError::Signature(e) => write!(f, "The Teknik Core pack list is not signed by Teknik ({e}). Nothing was downloaded."),
            PackError::Manifest(e) => write!(f, "The Teknik Core pack list could not be read: {e}"),
            PackError::Version { pack, app } => write!(f, "This Teknik Core pack is for version {pack}; this app is {app}"),
            PackError::Schema(n) => write!(f, "This Teknik Core pack needs a newer Teknik (pack list format {n})"),
            PackError::Address(u) => write!(f, "The Teknik Core pack address was refused: {u}"),
            PackError::NoTarget(t) => write!(f, "There is no Teknik Core pack for this computer ({t})"),
            PackError::File(e) => write!(f, "The downloaded Teknik Core pack was deleted: {e}"),
            PackError::Unpack(e) => write!(f, "The Teknik Core pack was rejected: {e}"),
            PackError::Io(e) => write!(f, "Teknik Core pack: {e}"),
        }
    }
}

impl std::error::Error for PackError {}

impl From<io::Error> for PackError {
    fn from(e: io::Error) -> Self {
        PackError::Io(e)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackFile {
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone)]
pub struct Manifest {
    pub version: String,
    pub node: String,
    pub pub_date: String,
    pub files: BTreeMap<String, PackFile>,
}

impl Manifest {
    pub fn file_for(&self, target: &str) -> Result<&PackFile, PackError> {
        self.files.get(target).ok_or_else(|| PackError::NoTarget(target.to_string()))
    }
}

/// This computer's pack target (Tauri updater names), or None where no pack is built.
pub fn current_target() -> Option<&'static str> {
    if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some("linux-x86_64")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some("linux-aarch64")
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some("windows-x86_64")
    } else if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
        Some("windows-aarch64")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("darwin-aarch64")
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        Some("darwin-x86_64")
    } else {
        None
    }
}

/// Where Node sits inside a pack for `target`.
pub fn node_path(target: &str) -> &'static str {
    if target.starts_with("windows-") {
        "node/node.exe"
    } else {
        "node/bin/node"
    }
}

/// The manifest address: the update feed with its last path part replaced by `core-pack.json`.
pub fn manifest_url(feed: &Url) -> Result<Url, PackError> {
    feed.join(MANIFEST_NAME).map_err(|e| PackError::Address(format!("{feed}: {e}")))
}

/// The signature address: the manifest address + `.sig`.
pub fn signature_url(manifest: &Url) -> Result<Url, PackError> {
    Url::parse(&format!("{}.sig", manifest.as_str())).map_err(|e| PackError::Address(e.to_string()))
}

/// A pack's address: relative to the manifest (the normal case, so mirrors work) or absolute https.
/// Anything else is refused.
pub fn file_url(manifest: &Url, url: &str) -> Result<Url, PackError> {
    let u = url.trim();
    let refuse = || PackError::Address(url.to_string());
    if u.is_empty() {
        return Err(refuse());
    }
    if let Ok(abs) = Url::parse(u) {
        return if abs.scheme() == "https" && abs.host_str().is_some() { Ok(abs) } else { Err(refuse()) };
    }
    if u.starts_with('/') || u.starts_with('\\') || u.contains("..") || u.contains(':') || u.contains('\\') {
        return Err(refuse());
    }
    manifest.join(u).map_err(|_| refuse())
}

fn b64_text(s: &str, what: &str) -> Result<String, PackError> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(s.trim())
        .map_err(|e| PackError::Signature(format!("{what} is not base64: {e}")))?;
    String::from_utf8(bytes).map_err(|_| PackError::Signature(format!("{what} is not text")))
}

/// Checks `sig_b64` (base64 of a minisign signature file) over `bytes` with `pubkey_b64` (base64 of a minisign
/// public key file, as in tauri.conf.json `plugins.updater.pubkey`). Same rules as the Tauri updater.
pub fn verify_signature(bytes: &[u8], sig_b64: &str, pubkey_b64: &str) -> Result<(), PackError> {
    if sig_b64.trim().is_empty() {
        return Err(PackError::Signature("no signature".into()));
    }
    let pk = minisign_verify::PublicKey::decode(&b64_text(pubkey_b64, "the public key")?)
        .map_err(|e| PackError::Signature(format!("public key: {e}")))?;
    let sig = minisign_verify::Signature::decode(&b64_text(sig_b64, "the signature")?)
        .map_err(|e| PackError::Signature(format!("signature: {e}")))?;
    pk.verify(bytes, &sig, true).map_err(|e| PackError::Signature(e.to_string()))
}

fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Reads the fields of a manifest whose signature was already checked.
pub fn parse_manifest(bytes: &[u8], app_version: &str) -> Result<Manifest, PackError> {
    let v: serde_json::Value = serde_json::from_slice(bytes).map_err(|e| PackError::Manifest(e.to_string()))?;
    let text = |k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_string);
    if text("format").as_deref() != Some(FORMAT) {
        return Err(PackError::Manifest("this is not a Teknik Core pack list".into()));
    }
    match v.get("schema").and_then(|x| x.as_u64()) {
        Some(SCHEMA) => {}
        other => return Err(PackError::Schema(other.unwrap_or(0))),
    }
    let version = text("version").ok_or_else(|| PackError::Manifest("no version".into()))?;
    if version != app_version {
        return Err(PackError::Version { pack: version, app: app_version.to_string() });
    }
    let obj = v
        .get("files")
        .and_then(|x| x.as_object())
        .ok_or_else(|| PackError::Manifest("no files".into()))?;
    let mut files = BTreeMap::new();
    for (target, f) in obj {
        let bad = || PackError::Manifest(format!("bad entry for {target}"));
        let url = f.get("url").and_then(|x| x.as_str()).ok_or_else(bad)?.to_string();
        let sha256 = f.get("sha256").and_then(|x| x.as_str()).ok_or_else(bad)?.to_string();
        let size = f.get("size").and_then(|x| x.as_u64()).ok_or_else(bad)?;
        if !is_sha256(&sha256) || size == 0 {
            return Err(bad());
        }
        files.insert(target.clone(), PackFile { url, sha256, size });
    }
    Ok(Manifest { version, node: text("node").unwrap_or_default(), pub_date: text("pub_date").unwrap_or_default(), files })
}

/// Signature first, then the fields: the only way the app reads a manifest.
pub fn verify_manifest(bytes: &[u8], sig_b64: &str, pubkey_b64: &str, app_version: &str) -> Result<Manifest, PackError> {
    verify_signature(bytes, sig_b64, pubkey_b64)?;
    parse_manifest(bytes, app_version)
}

/// sha256 of a file, lowercase hex.
pub fn sha256_file(path: &Path) -> Result<String, PackError> {
    let mut f = fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Checks a downloaded pack's exact size and sha256 against its manifest entry.
pub fn check_file(path: &Path, want: &PackFile) -> Result<(), PackError> {
    let size = fs::metadata(path)?.len();
    if size != want.size {
        return Err(PackError::File(format!("its size is {size} bytes, the list says {}", want.size)));
    }
    if sha256_file(path)? != want.sha256 {
        return Err(PackError::File("its sha256 does not match the list".into()));
    }
    Ok(())
}

/// A tar entry name as a safe relative path (None for the archive root, "./").
fn safe_rel(raw: &Path) -> Result<Option<PathBuf>, PackError> {
    let mut out = PathBuf::new();
    for c in raw.components() {
        match c {
            Component::Normal(p) => {
                let s = p.to_str().ok_or_else(|| PackError::Unpack(format!("name is not text: {}", raw.display())))?;
                if s.contains(':') || s.contains('\\') {
                    return Err(PackError::Unpack(format!("unsafe name {}", raw.display())));
                }
                out.push(p);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(PackError::Unpack(format!("unsafe path {}", raw.display())));
            }
        }
    }
    Ok(if out.as_os_str().is_empty() { None } else { Some(out) })
}

/// Unpacks `tar_gz` into `dest` and checks its pack.json against `version` and `target`. On an error the caller
/// deletes `dest` (`install` does).
pub fn unpack(tar_gz: &Path, dest: &Path, version: &str, target: &str) -> Result<(), PackError> {
    let unpack_err = |e: io::Error| PackError::Unpack(e.to_string());
    let file = fs::File::open(tar_gz)?;
    let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(io::BufReader::new(file)));
    fs::create_dir_all(dest)?;
    for entry in ar.entries().map_err(unpack_err)? {
        let mut entry = entry.map_err(unpack_err)?;
        let kind = entry.header().entry_type();
        let raw = entry.path().map_err(unpack_err)?.into_owned();
        let rel = match safe_rel(&raw)? {
            Some(r) => r,
            None if kind.is_dir() => continue,
            None => return Err(PackError::Unpack(format!("unsafe path {}", raw.display()))),
        };
        let top = rel.components().next().and_then(|c| c.as_os_str().to_str()).unwrap_or("");
        if !TOP_LEVEL.contains(&top) {
            return Err(PackError::Unpack(format!("unexpected {}", raw.display())));
        }
        let out = dest.join(&rel);
        if kind.is_dir() {
            fs::create_dir_all(&out)?;
        } else if kind.is_file() {
            if let Some(parent) = out.parent() {
                fs::create_dir_all(parent)?;
            }
            if fs::symlink_metadata(&out).is_ok() {
                return Err(PackError::Unpack(format!("{} is in the pack twice", raw.display())));
            }
            let mut w = fs::File::create(&out)?;
            io::copy(&mut entry, &mut w)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let exec = entry.header().mode().unwrap_or(0o644) & 0o111 != 0;
                fs::set_permissions(&out, fs::Permissions::from_mode(if exec { 0o755 } else { 0o644 }))?;
            }
        } else {
            return Err(PackError::Unpack(format!("{} is a link or a special file", raw.display())));
        }
    }
    check_unpacked(dest, version, target)
}

/// Checks an unpacked pack: pack.json matches, Node and the runtime are there.
pub fn check_unpacked(dir: &Path, version: &str, target: &str) -> Result<(), PackError> {
    let pj = fs::read(dir.join("pack.json")).map_err(|_| PackError::Unpack("no pack.json".into()))?;
    let v: serde_json::Value = serde_json::from_slice(&pj).map_err(|e| PackError::Unpack(format!("pack.json: {e}")))?;
    let field = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("");
    if field("format") != FORMAT || field("version") != version || field("target") != target {
        return Err(PackError::Unpack(format!(
            "pack.json is for {} {} (want {version} {target})",
            field("version"),
            field("target")
        )));
    }
    for need in [node_path(target), RUNTIME_MAIN] {
        if !dir.join(need).is_file() {
            return Err(PackError::Unpack(format!("{need} is missing")));
        }
    }
    Ok(())
}

pub fn partial_dir(root: &Path, version: &str) -> PathBuf {
    root.join(format!("{version}.partial"))
}

pub fn version_dir(root: &Path, version: &str) -> PathBuf {
    root.join(version)
}

/// Where a download goes: `<root>/<version>.partial/pack.tar.gz`.
pub fn download_path(root: &Path, version: &str) -> PathBuf {
    partial_dir(root, version).join(DOWNLOAD_NAME)
}

/// Finishes an install once the download is complete: checks size and sha256, unpacks into
/// `<version>.partial/`, then renames it to `<root>/<version>/`. Any failure deletes the partial folder
/// (download included). Returns the pack folder.
pub fn install(root: &Path, version: &str, target: &str, want: &PackFile) -> Result<PathBuf, PackError> {
    let partial = partial_dir(root, version);
    let tgz = partial.join(DOWNLOAD_NAME);
    let result = (|| -> Result<PathBuf, PackError> {
        check_file(&tgz, want)?;
        // Leftovers from an earlier try that stopped half way.
        for e in fs::read_dir(&partial)? {
            let e = e?;
            if e.file_name() != DOWNLOAD_NAME {
                let p = e.path();
                if e.file_type()?.is_dir() {
                    fs::remove_dir_all(&p)?;
                } else {
                    fs::remove_file(&p)?;
                }
            }
        }
        unpack(&tgz, &partial, version, target)?;
        fs::remove_file(&tgz)?;
        let done = version_dir(root, version);
        if done.exists() {
            fs::remove_dir_all(&done)?;
        }
        fs::rename(&partial, &done)?;
        Ok(done)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&partial);
    }
    result
}

/// The installed pack for `version`, if it is there and whole.
pub fn installed(root: &Path, version: &str, target: &str) -> Option<PathBuf> {
    let dir = version_dir(root, version);
    check_unpacked(&dir, version, target).ok().map(|_| dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    // A throwaway test key (test/fixtures/core-pack/README.md); never used for anything real.
    const FIX_MANIFEST: &[u8] = include_bytes!("../../../../test/fixtures/core-pack/core-pack.json");
    const FIX_SIG: &str = include_str!("../../../../test/fixtures/core-pack/core-pack.json.sig");
    const FIX_PUB: &str = include_str!("../../../../test/fixtures/core-pack/test-key.pub.b64");
    const FIX_VERSION: &str = "9.9.9";

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("teknik-pack-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn entry<W: Write>(b: &mut tar::Builder<W>, name: &[u8], kind: tar::EntryType, data: &[u8], link: Option<&str>) {
        let mut h = tar::Header::new_gnu();
        h.as_old_mut().name[..name.len()].copy_from_slice(name);
        h.set_entry_type(kind);
        h.set_size(data.len() as u64);
        h.set_mode(if name.ends_with(b"node") { 0o755 } else { 0o644 });
        if let Some(l) = link {
            h.set_link_name(l).unwrap();
        }
        h.set_cksum();
        b.append(&h, data).unwrap();
    }

    type Extra<'a> = &'a dyn Fn(&mut tar::Builder<flate2::write::GzEncoder<fs::File>>);

    fn make_pack(path: &Path, version: &str, target: &str, extra: Extra) {
        let enc = flate2::write::GzEncoder::new(fs::File::create(path).unwrap(), flate2::Compression::default());
        let mut b = tar::Builder::new(enc);
        let pj = format!(r#"{{"format":"teknik-core-pack","version":"{version}","target":"{target}","node":"20.20.2"}}"#);
        entry(&mut b, b"pack.json", tar::EntryType::Regular, pj.as_bytes(), None);
        entry(&mut b, b"node/", tar::EntryType::Directory, b"", None);
        entry(&mut b, node_path(target).as_bytes(), tar::EntryType::Regular, b"#!/bin/sh\n", None);
        entry(&mut b, RUNTIME_MAIN.as_bytes(), tar::EntryType::Regular, b"'use strict';\n", None);
        extra(&mut b);
        b.into_inner().unwrap().finish().unwrap();
    }

    fn pack_file(path: &Path) -> PackFile {
        PackFile { url: "x".into(), sha256: sha256_file(path).unwrap(), size: fs::metadata(path).unwrap().len() }
    }

    fn try_install(name: &str, target: &str, pj_target: &str, extra: Extra) -> (PathBuf, Result<PathBuf, PackError>) {
        let root = tmp(name);
        let tgz = download_path(&root, "1.2.3");
        fs::create_dir_all(tgz.parent().unwrap()).unwrap();
        make_pack(&tgz, "1.2.3", pj_target, extra);
        let want = pack_file(&tgz);
        let r = install(&root, "1.2.3", target, &want);
        (root, r)
    }

    #[test]
    fn signed_manifest_is_accepted() {
        let m = verify_manifest(FIX_MANIFEST, FIX_SIG, FIX_PUB, FIX_VERSION).unwrap();
        assert_eq!(m.version, FIX_VERSION);
        let f = m.file_for("linux-x86_64").unwrap();
        assert_eq!(f.url, "TeknikCorePack-linux-x86_64.tar.gz");
        assert!(is_sha256(&f.sha256));
        assert!(matches!(m.file_for("plan9-mips"), Err(PackError::NoTarget(_))));
    }

    #[test]
    fn signature_is_checked_before_the_fields() {
        let mut bad = FIX_MANIFEST.to_vec();
        let i = bad.iter().position(|&c| c == b'9').unwrap();
        bad[i] = b'8';
        assert!(matches!(verify_manifest(&bad, FIX_SIG, FIX_PUB, FIX_VERSION), Err(PackError::Signature(_))));
        // Not even JSON: still a signature error, because the fields are never read.
        assert!(matches!(verify_manifest(b"not json", FIX_SIG, FIX_PUB, FIX_VERSION), Err(PackError::Signature(_))));
        assert!(matches!(verify_manifest(FIX_MANIFEST, "", FIX_PUB, FIX_VERSION), Err(PackError::Signature(_))));
        assert!(matches!(verify_manifest(FIX_MANIFEST, "@@@", FIX_PUB, FIX_VERSION), Err(PackError::Signature(_))));
    }

    #[test]
    fn another_key_is_refused() {
        // The real updater key did not sign the test manifest.
        let conf: serde_json::Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let real = conf["plugins"]["updater"]["pubkey"].as_str().unwrap();
        assert!(matches!(verify_manifest(FIX_MANIFEST, FIX_SIG, real, FIX_VERSION), Err(PackError::Signature(_))));
    }

    #[test]
    fn version_lock() {
        match verify_manifest(FIX_MANIFEST, FIX_SIG, FIX_PUB, "9.9.8") {
            Err(e @ PackError::Version { .. }) => {
                assert_eq!(e.to_string(), "This Teknik Core pack is for version 9.9.9; this app is 9.9.8")
            }
            other => panic!("expected a version error, got {other:?}"),
        }
        let newer = br#"{"format":"teknik-core-pack","schema":2,"version":"9.9.9","files":{}}"#;
        assert!(matches!(parse_manifest(newer, "9.9.9"), Err(PackError::Schema(2))));
        let short = br#"{"format":"teknik-core-pack","schema":1,"version":"9.9.9","files":{"linux-x86_64":{"url":"a","sha256":"abc","size":1}}}"#;
        assert!(matches!(parse_manifest(short, "9.9.9"), Err(PackError::Manifest(_))));
    }

    #[test]
    fn addresses() {
        let feed = Url::parse("https://example.org/releases/latest/download/latest.json").unwrap();
        let m = manifest_url(&feed).unwrap();
        assert_eq!(m.as_str(), "https://example.org/releases/latest/download/core-pack.json");
        assert_eq!(signature_url(&m).unwrap().as_str(), "https://example.org/releases/latest/download/core-pack.json.sig");
        assert_eq!(
            file_url(&m, "TeknikCorePack-linux-x86_64.tar.gz").unwrap().as_str(),
            "https://example.org/releases/latest/download/TeknikCorePack-linux-x86_64.tar.gz"
        );
        assert_eq!(file_url(&m, "https://mirror.example/p.tar.gz").unwrap().as_str(), "https://mirror.example/p.tar.gz");
        for bad in ["http://mirror.example/p.tar.gz", "file:///etc/passwd", "../p.tar.gz", "/p.tar.gz", "//evil.example/p", "a\\b", "", "javascript:x"] {
            assert!(file_url(&m, bad).is_err(), "{bad} should be refused");
        }
    }

    #[test]
    fn good_pack_installs() {
        let (root, r) = try_install("good", "linux-x86_64", "linux-x86_64", &|_| {});
        let dir = r.unwrap();
        assert_eq!(dir, root.join("1.2.3"));
        assert!(dir.join("node/bin/node").is_file());
        assert!(dir.join(RUNTIME_MAIN).is_file());
        assert!(!dir.join(DOWNLOAD_NAME).exists());
        assert!(!partial_dir(&root, "1.2.3").exists());
        assert_eq!(installed(&root, "1.2.3", "linux-x86_64"), Some(dir.clone()));
        assert_eq!(installed(&root, "1.2.4", "linux-x86_64"), None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(dir.join("node/bin/node")).unwrap().permissions().mode() & 0o777, 0o755);
            assert_eq!(fs::metadata(dir.join("pack.json")).unwrap().permissions().mode() & 0o777, 0o644);
        }
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn windows_pack_has_node_exe() {
        let (root, r) = try_install("win", "windows-x86_64", "windows-x86_64", &|_| {});
        assert!(r.unwrap().join("node/node.exe").is_file());
        let _ = fs::remove_dir_all(root);
    }

    fn refused(name: &str, extra: Extra) {
        let (root, r) = try_install(name, "linux-x86_64", "linux-x86_64", extra);
        assert!(matches!(r, Err(PackError::Unpack(_))), "{name}: {r:?}");
        assert!(!partial_dir(&root, "1.2.3").exists(), "{name}: partial folder left behind");
        assert!(!version_dir(&root, "1.2.3").exists(), "{name}: installed anyway");
        assert!(!root.join("evil").exists() && !root.parent().unwrap().join("evil").exists(), "{name}: wrote outside");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn unsafe_packs_are_rejected_whole() {
        refused("parent", &|b| entry(b, b"teknik/../../evil", tar::EntryType::Regular, b"x", None));
        refused("dotdot", &|b| entry(b, b"../evil", tar::EntryType::Regular, b"x", None));
        refused("absolute", &|b| entry(b, b"/tmp/evil", tar::EntryType::Regular, b"x", None));
        refused("symlink", &|b| entry(b, b"teknik/link", tar::EntryType::Symlink, b"", Some("/etc/passwd")));
        refused("hardlink", &|b| entry(b, b"teknik/hard", tar::EntryType::Link, b"", Some("pack.json")));
        refused("device", &|b| entry(b, b"teknik/dev", tar::EntryType::Char, b"", None));
        refused("fifo", &|b| entry(b, b"teknik/fifo", tar::EntryType::Fifo, b"", None));
        refused("toplevel", &|b| entry(b, b"evil", tar::EntryType::Regular, b"x", None));
        refused("download", &|b| entry(b, b"pack.tar.gz", tar::EntryType::Regular, b"x", None));
        refused("twice", &|b| entry(b, b"pack.json", tar::EntryType::Regular, b"{}", None));
        refused("colon", &|b| entry(b, b"teknik/a:b", tar::EntryType::Regular, b"x", None));
    }

    #[test]
    fn pack_json_must_match() {
        let (root, r) = try_install("target", "linux-aarch64", "linux-x86_64", &|_| {});
        assert!(matches!(r, Err(PackError::Unpack(_))));
        assert!(!partial_dir(&root, "1.2.3").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn size_and_sha256_are_checked() {
        let root = tmp("sha");
        let tgz = download_path(&root, "1.2.3");
        fs::create_dir_all(tgz.parent().unwrap()).unwrap();
        make_pack(&tgz, "1.2.3", "linux-x86_64", &|_| {});
        let good = pack_file(&tgz);
        let wrong_sum = PackFile { sha256: "0".repeat(64), ..good.clone() };
        assert!(matches!(install(&root, "1.2.3", "linux-x86_64", &wrong_sum), Err(PackError::File(_))));
        assert!(!partial_dir(&root, "1.2.3").exists(), "a bad download is deleted");
        fs::create_dir_all(tgz.parent().unwrap()).unwrap();
        make_pack(&tgz, "1.2.3", "linux-x86_64", &|_| {});
        let wrong_size = PackFile { size: good.size + 1, ..pack_file(&tgz) };
        assert!(matches!(install(&root, "1.2.3", "linux-x86_64", &wrong_size), Err(PackError::File(_))));
        let _ = fs::remove_dir_all(root);
    }

    /// CI (the core-pack job): checks the real packs it just built and signed with a throwaway key, then runs
    /// the unpacked Node. Skipped unless TEKNIK_CORE_PACK_DIR and TEKNIK_CORE_PACK_PUBKEY are set.
    #[test]
    fn ci_built_pack() {
        let (Ok(dir), Ok(pubkey)) = (std::env::var("TEKNIK_CORE_PACK_DIR"), std::env::var("TEKNIK_CORE_PACK_PUBKEY")) else {
            eprintln!("ci_built_pack skipped (TEKNIK_CORE_PACK_DIR not set)");
            return;
        };
        let dir = PathBuf::from(dir);
        let bytes = fs::read(dir.join(MANIFEST_NAME)).unwrap();
        let sig = fs::read_to_string(dir.join(format!("{MANIFEST_NAME}.sig"))).unwrap();
        let version = env!("CARGO_PKG_VERSION");
        let m = verify_manifest(&bytes, &sig, &pubkey, version).unwrap();
        let target = current_target().expect("a pack target for this runner");
        let f = m.file_for(target).unwrap();
        let root = tmp("ci");
        let dl = download_path(&root, version);
        fs::create_dir_all(dl.parent().unwrap()).unwrap();
        fs::copy(dir.join(&f.url), &dl).unwrap();
        let pack = install(&root, version, target, f).unwrap();
        let out = std::process::Command::new(pack.join(node_path(target))).arg("--version").output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), format!("v{}", m.node));
        let _ = fs::remove_dir_all(root);
    }
}
