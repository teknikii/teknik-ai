# Flathub: what a submission would need (draft, do not submit yet)

Apps: Teknik (`sh.teknik.app`), Teknik Code (`sh.teknik.code`), later Teknik Core.

1. **App id and repo**: Flathub uses reverse-DNS ids that match a domain we control: `sh.teknik.Teknik` style is
   preferred (capitalized last part). Domain verification: serve `https://teknik.sh/.well-known/org.flathub.VerifiedApps.txt`
   with the token Flathub gives. Each app gets its own repo under github.com/flathub/<app-id>.
2. **Manifest** (`sh.teknik.Teknik.yml`): runtime `org.gnome.Platform` (WebKitGTK is part of it; Tauri uses webkit2gtk-4.1),
   SDK `org.gnome.Sdk` + `org.freedesktop.Sdk.Extension.rust-stable` and `node20` for building. Flathub builds offline,
   so cargo and npm dependencies must be vendored with `flatpak-cargo-generator.py` and `flatpak-node-generator.py`
   into `cargo-sources.json` / `node-sources.json`. Alternatively the manifest can repackage our released `.deb`
   (allowed for extra-data/binary apps, but source builds are strongly preferred for open-source apps).
3. **finish-args** (permissions), keep minimal:
   `--share=network`, `--socket=wayland`, `--socket=fallback-x11`, `--share=ipc`, `--device=dri`;
   Teknik Code also needs `--filesystem=home` (or portals) for opening projects, and `--talk-name=org.freedesktop.Flatpak`
   only if its terminal must run host commands (Flathub reviewers question this; document why).
   Teknik Core (engine) needs GPU access (`--device=dri`, plus `--device=all` for some AMD/NVIDIA compute setups) and
   would bundle llama.cpp: build it in the manifest rather than downloading binaries at runtime.
4. **AppStream metadata** (`sh.teknik.Teknik.metainfo.xml`): name, summary, description, screenshots (hosted URLs, e.g.
   teknik.sh/static/...), releases with dates, `<content_rating type="oars-1.1"/>`, license `MIT`, developer id,
   homepage `https://teknik.sh`, bugtracker, privacy policy `https://teknik.sh/legal/privacy`.
5. **Desktop file and icons**: `sh.teknik.Teknik.desktop`, icons 128/256/512 PNG from `brand/` (teal mark on dark).
6. **Updates**: disable the built-in Tauri updater in the Flatpak build (Flathub ships updates itself), for example
   with a build-time flag that hides "Check for updates".
7. **Submit**: open a PR to github.com/flathub/flathub with the manifest on the `new-pr` branch; reviewers test the build.
