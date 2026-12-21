// The phone link key on iPhone and iPad (contracts section 46.8): the private half of the key pair a phone makes
// when it links to a computer is kept in the iOS Keychain as a generic password of this app (readable by this app
// only, while the device is unlocked; not synced to iCloud Keychain). The page keeps only the public half.
// Android keeps it with the Android Keystore in MainActivity.kt (the `vault` message); desktops and browsers keep it
// in the app's storage, as before (app/js/link-vault.js says so).
//
// Three commands, for bundled pages only (the gate in lib.rs, capabilities/vault.json): put, get and delete one
// named secret. Names are short and plain; values are at most 16 KB.

const SERVICE: &str = "sh.teknik.phone-link";

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 80 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

#[tauri::command]
pub fn vault_put(name: String, value: String) -> Result<(), String> {
    if !valid_name(&name) || value.len() > 16 * 1024 {
        return Err("bad name or value".into());
    }
    put(&name, value.as_bytes())
}

#[tauri::command]
pub fn vault_get(name: String) -> Result<Option<String>, String> {
    if !valid_name(&name) {
        return Err("bad name".into());
    }
    get(&name)
}

#[tauri::command]
pub fn vault_delete(name: String) -> Result<(), String> {
    if !valid_name(&name) {
        return Err("bad name".into());
    }
    delete(&name)
}

#[cfg(target_os = "ios")]
fn put(name: &str, value: &[u8]) -> Result<(), String> {
    security_framework::passwords::set_generic_password(SERVICE, name, value).map_err(|e| e.to_string())
}

#[cfg(target_os = "ios")]
fn get(name: &str) -> Result<Option<String>, String> {
    match security_framework::passwords::get_generic_password(SERVICE, name) {
        Ok(v) => String::from_utf8(v).map(Some).map_err(|_| "not text".to_string()),
        // errSecItemNotFound: nothing stored under that name
        Err(e) if e.code() == -25300 => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(target_os = "ios")]
fn delete(name: &str) -> Result<(), String> {
    match security_framework::passwords::delete_generic_password(SERVICE, name) {
        Ok(()) => Ok(()),
        Err(e) if e.code() == -25300 => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

// Android uses the Keystore through MainActivity.kt; these commands answer "not here" on it.
#[cfg(not(target_os = "ios"))]
fn put(_name: &str, _value: &[u8]) -> Result<(), String> {
    let _ = SERVICE;
    Err("unavailable".into())
}

#[cfg(not(target_os = "ios"))]
fn get(_name: &str) -> Result<Option<String>, String> {
    Err("unavailable".into())
}

#[cfg(not(target_os = "ios"))]
fn delete(_name: &str) -> Result<(), String> {
    Err("unavailable".into())
}
