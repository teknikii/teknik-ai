//! Files for the Code view: list, read, write, create, rename, delete. Moved unchanged from editor/src-tauri.
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::err;

const MAX_OPEN_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Serialize)]
pub struct Entry {
    name: String,
    path: String,
    dir: bool,
}

/// A new file or folder name: one path part, never "." or "..", no separators.
pub(crate) fn check_name(name: &str) -> Result<(), String> {
    let n = name.trim();
    if n.is_empty() || n == "." || n == ".." || n.contains('/') || n.contains('\\') {
        return Err(format!("\"{}\" is not a valid name", name));
    }
    Ok(())
}

fn exists_msg(e: std::io::Error, name: &str) -> String {
    if e.kind() == std::io::ErrorKind::AlreadyExists {
        format!("{} already exists", name.trim())
    } else {
        e.to_string()
    }
}

#[tauri::command]
pub fn list_dir(dir: String) -> Result<Vec<Entry>, String> {
    let mut out = Vec::new();
    for ent in std::fs::read_dir(&dir).map_err(err)? {
        let ent = ent.map_err(err)?;
        let path = ent.path();
        let is_dir = match ent.file_type() {
            Ok(ft) if ft.is_symlink() => path.is_dir(),
            Ok(ft) => ft.is_dir(),
            Err(_) => false,
        };
        out.push(Entry {
            name: ent.file_name().to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            dir: is_dir,
        });
    }
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[tauri::command]
pub fn read_file(path: String) -> Result<String, String> {
    let meta = std::fs::metadata(&path).map_err(err)?;
    if meta.len() > MAX_OPEN_BYTES {
        return Err("This file is too large to open in the editor (over 20 MB).".into());
    }
    let bytes = std::fs::read(&path).map_err(err)?;
    String::from_utf8(bytes).map_err(|_| "This file is not text (or not UTF-8), so it cannot be opened here.".to_string())
}

#[tauri::command]
pub fn write_file(path: String, text: String) -> Result<(), String> {
    std::fs::write(&path, text.as_bytes()).map_err(err)
}

#[tauri::command]
pub fn create_file(dir: String, name: String) -> Result<String, String> {
    check_name(&name)?;
    let p = Path::new(&dir).join(name.trim());
    std::fs::OpenOptions::new().write(true).create_new(true).open(&p).map_err(|e| exists_msg(e, &name))?;
    Ok(p.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn create_dir(dir: String, name: String) -> Result<String, String> {
    check_name(&name)?;
    let p = Path::new(&dir).join(name.trim());
    std::fs::create_dir(&p).map_err(|e| exists_msg(e, &name))?;
    Ok(p.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn rename_path(path: String, new_name: String) -> Result<String, String> {
    check_name(&new_name)?;
    let from = PathBuf::from(&path);
    let parent = from.parent().ok_or("cannot rename this path")?;
    let to = parent.join(new_name.trim());
    if to.exists() {
        return Err(format!("{} already exists", new_name.trim()));
    }
    std::fs::rename(&from, &to).map_err(err)?;
    Ok(to.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn remove_path(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let meta = std::fs::symlink_metadata(&p).map_err(err)?;
    if meta.is_dir() {
        std::fs::remove_dir_all(&p).map_err(err)
    } else {
        std::fs::remove_file(&p).map_err(err)
    }
}

#[cfg(test)]
mod tests {
    use super::check_name;

    #[test]
    fn plain_names_pass() {
        for n in ["a.txt", "src", " notes.md ", ".gitignore", "..hidden", "a..b"] {
            assert!(check_name(n).is_ok(), "{n:?} should pass");
        }
    }

    #[test]
    fn separators_and_dots_fail() {
        for n in ["", "   ", ".", "..", " .. ", "a/b", "../x", "a\\b", "..\\x", "/", "\\"] {
            assert!(check_name(n).is_err(), "{n:?} should fail");
        }
    }

    #[test]
    fn create_and_rename_refuse_bad_names() {
        let dir = std::env::temp_dir().join(format!("teknik-code-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let d = dir.to_string_lossy().into_owned();
        assert!(super::create_file(d.clone(), "../escape.txt".into()).is_err());
        assert!(super::create_dir(d.clone(), "..".into()).is_err());
        let made = super::create_file(d.clone(), "ok.txt".into()).unwrap();
        assert!(super::create_file(d.clone(), "ok.txt".into()).unwrap_err().contains("already exists"));
        assert!(super::rename_path(made.clone(), "../moved.txt".into()).is_err());
        let moved = super::rename_path(made, "moved.txt".into()).unwrap();
        assert!(moved.ends_with("moved.txt"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
