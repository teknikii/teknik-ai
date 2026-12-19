# winget manifests (draft)

Drafts for submitting the Windows apps to the Windows Package Manager community repository
(github.com/microsoft/winget-pkgs). Schema 1.6.0, one folder per package and version.

| Package | Status |
|---|---|
| `Teknik.Teknik` 0.3.0 | Ready to validate: installer `Teknik-windows-x64-setup.exe` (NSIS, per-user), SHA256 from the v0.3.0 `SHA256SUMS`. |
| `Teknik.TeknikCode` | Placeholder: fill version and SHA256 from the first release that contains `TeknikCode-windows-x64-setup.exe`. |
| `Teknik.TeknikCore` | Placeholder: fill version and SHA256 from the first release that contains `TeknikCore-windows-x64-setup.exe`. |

Important before submitting:
- winget pins the SHA256 of the file at the URL. `https://teknik.sh/dl/<name>` always redirects to the LATEST release,
  so its hash changes with every release and an old manifest would break. Either submit a new manifest version for
  every release (wingetcreate can automate this in CI), or use versioned URLs:
  `https://github.com/teknikii/teknik-ai/releases/download/v<version>/<name>` (or add a versioned
  `teknik.sh/dl/v<version>/<name>` redirect first).
- The installers are not code-signed yet; winget accepts unsigned installers, but SmartScreen will still warn.

Validate and submit (on Windows):
```
winget validate --manifest store\winget\manifests\t\Teknik\Teknik\0.3.0
winget install --manifest store\winget\manifests\t\Teknik\Teknik\0.3.0
wingetcreate submit store\winget\manifests\t\Teknik\Teknik\0.3.0
```

The Microsoft Store is a separate route (Partner Center account, MSIX or the existing MSI/EXE as a "Win32 app" listing);
the listing text can reuse `store/chrome/listing.md`'s description with the desktop app's features.
