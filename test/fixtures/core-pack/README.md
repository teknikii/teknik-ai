# Core pack test fixture

`core-pack.json` (version 9.9.9) signed with a throwaway minisign key made only for these tests, in the
format `tauri signer sign` writes (prehashed "ED", base64 of the signature file). `test-key.pub.b64` is that
key's public half in the form tauri.conf.json uses. The private half was not kept: tests that need to sign make
their own key. Used by `test/core-pack-manifest.test.js` and the Rust tests in
`desktop/src-tauri/src/core_here/pack.rs`. Never use this key for anything real.
