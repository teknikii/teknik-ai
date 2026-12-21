// The app commands are listed here so Tauri's ACL applies to them. Without an app manifest every app command
// would be callable from any page, including a remote Teknik Core page shown in the main window. With it, a command
// runs only in windows whose capability grants `allow-<command>` (capabilities/code.json: the main window and `code-*`
// windows; capabilities/computer.json: the main window, `core_here_*` only), and only for bundled pages. The invoke
// gate in src/lib.rs then allows each command only on its own page (native::command_allowed). capabilities/quick.json:
// the `quick` window, `os_quick_*` only; capabilities/notify.json: `os_notify`, main window, bundled pages.
// Keep this list in sync with the invoke_handler in src/lib.rs (test/desktop-capabilities.test.js checks both).
const COMMANDS: &[&str] = &[
    "list_dir",
    "read_file",
    "write_file",
    "create_file",
    "create_dir",
    "rename_path",
    "remove_path",
    "search",
    "pty_spawn",
    "pty_write",
    "pty_resize",
    "pty_kill",
    "lsp_start",
    "lsp_send",
    "lsp_stop",
    "git_run",
    "agent_opencode_find",
    "agent_opencode_plan",
    "agent_opencode_install",
    "agent_start",
    "agent_stop",
    "agent_log",
    "code_credentials_get",
    "code_credentials_set",
    "code_credentials_clear",
    "code_host_name",
    "code_open_folder",
    "remote_connect",
    "remote_call",
    "remote_disconnect",
    "remote_pty_spawn",
    "remote_recent",
    "remote_install",
    "code_open_remote",
    "remote_askpass_answer",
    "remote_key_status",
    "remote_key_create",
    "remote_key_install",
    "check_updates",
    "get_auto_updates",
    "set_auto_updates",
    "core_here_status",
    "core_here_enable",
    "core_here_disable",
    "core_here_info",
    "core_here_log",
    "core_here_engine",
    "core_here_open_teknik",
    "core_here_get_autostart",
    "core_here_set_autostart",
    "os_quick_send",
    "os_quick_continue",
    "os_quick_hide",
    "os_notify",
    // Phones only (src/vault.rs, capabilities/vault.json): the phone link key in the iOS Keychain.
    "vault_put",
    "vault_get",
    "vault_delete",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
