//! Project search for the Code view (respects .gitignore). Moved unchanged from editor/src-tauri.
use serde::Serialize;

use super::err;

const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Serialize)]
pub struct Hit {
    path: String,
    line: usize,
    col: usize,
    text: String,
}

fn search_blocking(root: String, query: String, case_sensitive: bool, max: usize) -> Vec<Hit> {
    let mut hits = Vec::new();
    if query.is_empty() {
        return hits;
    }
    let needle = if case_sensitive { query.clone() } else { query.to_lowercase() };
    // Respects .gitignore and skips hidden folders such as .git.
    for ent in ignore::WalkBuilder::new(&root).build().flatten() {
        if hits.len() >= max {
            break;
        }
        if !ent.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = ent.path();
        match std::fs::metadata(path) {
            Ok(m) if m.len() <= MAX_SEARCH_FILE_BYTES => {}
            _ => continue,
        }
        let bytes = match std::fs::read(path) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if bytes.iter().take(8000).any(|b| *b == 0) {
            continue; // binary
        }
        let text = String::from_utf8_lossy(&bytes);
        for (i, line) in text.lines().enumerate() {
            let hay = if case_sensitive { line.to_string() } else { line.to_lowercase() };
            if let Some(byte_col) = hay.find(&needle) {
                let col = hay[..byte_col].chars().count() + 1;
                hits.push(Hit {
                    path: path.to_string_lossy().into_owned(),
                    line: i + 1,
                    col,
                    text: line.chars().take(300).collect(),
                });
                if hits.len() >= max {
                    break;
                }
            }
        }
    }
    hits
}

#[tauri::command]
pub async fn search(root: String, query: String, case_sensitive: bool, max: usize) -> Result<Vec<Hit>, String> {
    tauri::async_runtime::spawn_blocking(move || search_blocking(root, query, case_sensitive, max.min(10000)))
        .await
        .map_err(err)
}
