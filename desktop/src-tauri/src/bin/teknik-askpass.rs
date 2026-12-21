//! `teknik-askpass`: the program the Teknik app gives ssh as `SSH_ASKPASS` (contract section 33, "Prompts").
//!
//! ssh runs it with its prompt ("me@vps's password: ", "Enter passphrase for key ...", the host key question) when
//! it needs an answer. It asks the running app over 127.0.0.1 with the one-off port and token of that ssh run
//! (`TEKNIK_ASKPASS_PORT`, `TEKNIK_ASKPASS_TOKEN`), the app shows the question in its window, and the answer goes to
//! ssh on stdout. It saves nothing, and without those variables it answers nothing.
//!
//! A separate program (not the app itself) so the app's single-instance handling never sees it.
#[path = "../remote/askpass_wire.rs"]
#[allow(dead_code)]
mod askpass_wire;

use std::io::Write;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (out, code) = askpass_wire::run_helper(&args, |k| std::env::var(k).ok());
    let mut stdout = std::io::stdout();
    let _ = stdout.write_all(out.as_bytes());
    let _ = stdout.flush();
    std::process::exit(code);
}
