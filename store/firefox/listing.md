# Firefox Add-ons (AMO) listing: Teknik for Firefox

Upload: `dist/teknik-firefox.zip` (built by `bin/build-extension.sh`; add-on id `teknik@teknik.sh`, Firefox 128 or newer).

**Name**: Teknik

**Add-on URL slug**: teknik

**Summary** (max 250 characters):
Your own AI in the Firefox sidebar: ask about the page you are on, a selection or a screenshot, using your Teknik Core, your API key, or a model on your own computer. Open source, no tracking.

**Description**: use the Chrome description from `store/chrome/listing.md`, replacing "Chrome's side panel" with "the Firefox sidebar" and "Teknik for Chrome" with "Teknik for Firefox".

**Categories**: Other (and, if the form allows a second, Search Tools). Pick the closest match the form offers; AMO's category list changes over time.

**Tags**: ai, assistant, sidebar, privacy, open source

**Support email**: leave empty. **Support site**: https://github.com/teknikii/teknik-ai/issues
**Homepage**: https://teknik.sh/tools/chrome
**License**: MIT License
**Privacy policy**: paste a link and short text: "See https://teknik.sh/legal/privacy". No data is collected by the developer.

**Screenshots**: the five `screenshot-*.png` files in this folder (1280x800; they show the Chrome side panel, which looks the same in the Firefox sidebar).

**Source code submission**: AMO asks for source code when files are minified. The only minified files are the vendored third-party libraries (`extension/vendor/marked.*`, `extension/vendor/purify.*`); answer "Yes, my add-on contains minified code from third-party libraries" and give their versions and upstream links (listed in `extension/vendor/`). Our own code is plain, unminified JavaScript.

**Notes to reviewer**:
The extension talks only to the AI service the user configures in its settings (a Teknik Core or an OpenAI-compatible or Anthropic API). Page text or a screenshot is read only when the user clicks "Use this page", "Screenshot" or a context menu item. To test without an account, choose "Your own AI" in settings and point it at any OpenAI-compatible endpoint, for example a local Ollama at http://localhost:11434/v1.
