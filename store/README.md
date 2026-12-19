# Store listings

Everything needed to publish Teknik in app and extension stores. The step-by-step checklist is in
[docs/store-listings.md](../docs/store-listings.md).

| Folder | Store | State |
|---|---|---|
| `chrome/` | Chrome Web Store | Listing text, permission justifications, data disclosures, 5 screenshots 1280x800, promo tiles 440x280 and 1400x560 |
| `firefox/` | Firefox Add-ons (AMO) | Listing text, reviewer notes, screenshots |
| `winget/` | Windows Package Manager | Manifests: Teknik 0.3.0 ready; Teknik Code and Teknik Core placeholders |
| `flathub/` | Flathub (Linux) | Notes on what a submission needs; nothing to submit yet |
| `google-play/` | Google Play | Listing text, data safety answers, CI changes for an AAB |
| `tools/` | | Scripts that regenerate the extension screenshots and tiles |

Regenerate the Chrome images (needs Chromium, puppeteer-core and playwright-core):
```
PUPPETEER_CORE=/path/to/puppeteer-core node store/tools/capture.js      # real extension against store/tools/store-mock.js
PLAYWRIGHT_CORE=/path/to/playwright-core node store/tools/compose.js    # composes the exact-size images into store/chrome/
```
