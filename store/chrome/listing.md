# Chrome Web Store listing: Teknik for Chrome

Upload: `dist/teknik-chrome.zip` (built by `bin/build-extension.sh`). Field values below are ready to paste.

## Store listing tab

**Name** (from the manifest): Teknik for Chrome

**Summary** (manifest `description`, max 132 characters, currently 92):
Your Teknik AI in a side panel: ask about the page you are on, a selection, or a screenshot.

**Description** (max 16,000 characters):

Teknik for Chrome puts an AI assistant in Chrome's side panel, next to whatever you are reading. It works with the AI you choose: your own Teknik Core, an API key from a provider such as OpenAI, Anthropic, OpenRouter or Groq, or a model running on your own computer with Ollama, llama.cpp or LM Studio.

What you can do:
- Ask about the page you are on. One click adds the page's text to your question.
- Select text and ask Teknik to explain, rewrite or translate it, from the right-click menu.
- Summarize a whole page from the right-click menu.
- Send a screenshot of the visible tab to a vision model and ask what it sees.
- Pick up recent chats and switch models.
- With a Teknik Core: use tools like web search and memory. Anything that acts, such as running a command on your computer, waits for you to click Allow or Deny.

Private by design:
- No accounts, no ads, no analytics, no tracking.
- Settings and keys stay in your browser.
- The extension only reads a page when you ask it to, and sends it only to the Core or AI provider you configured.
- Access to all websites is optional and only requested the first time you use page reading or screenshots.

Open source under the MIT license. Read every line at https://teknik.sh/code/extension

**Category**: Productivity, subcategory Tools (pick "Tools" if the dashboard shows the new two-level categories).

**Language**: English

**Graphic assets** (all in `store/chrome/`):
- Store icon 128x128: `extension/icons/icon128.png`
- Screenshots 1280x800 (5): `screenshot-1-page.png`, `screenshot-2-explain.png`, `screenshot-3-screenshot.png`, `screenshot-4-approval.png`, `screenshot-5-settings.png`
- Small promo tile 440x280: `promo-small-440x280.png`
- Marquee promo tile 1400x560: `marquee-1400x560.png`

**Official URL**: https://teknik.sh (verify the domain in Google Search Console first, optional)
**Homepage URL**: https://teknik.sh/tools/chrome
**Support URL**: https://github.com/teknikii/teknik-ai/issues

## Privacy practices tab

**Single purpose description**:
Teknik for Chrome lets the user chat with an AI model of their choice in the side panel, optionally including the current page's text, a selection or a screenshot as context for their question.

**Permission justifications**:
- `sidePanel`: the extension's whole interface is a chat in Chrome's side panel, opened from the toolbar icon.
- `storage`: saves the user's settings (their Core address or AI provider, and their key) and, in "your own AI" mode, their chat history, locally in the browser.
- `contextMenus`: adds two right-click items, "Ask Teknik about selection" and "Summarize this page", that open the side panel with that request.
- `activeTab`: reads the current tab's title, address, selected text and visible text, or captures a screenshot, only when the user clicks "Use this page", "Screenshot" or a right-click item.
- `scripting`: runs a small function in the current tab, at the user's request, to collect its title, URL, selection and visible text for the question.
- No fixed host permissions. When the user saves a Teknik Core address or an AI provider address in settings, the extension asks for access to that one site (`optional_host_permissions`) and talks only to it.
- Optional host permission `<all_urls>`: requested at runtime, the first time the user turns on page reading or screenshots, or saves a Core or AI provider at another address, so the extension can read pages on any site the user chooses and reach the address they configured. In the background only for "Let Teknik use this browser", only on sites the user allowed, only in Teknik tabs.
- `debugger`: only when the user pairs the browser with their Teknik Core and turns on "Let Teknik use this browser": attaches to the tabs in the Teknik tab group to read the page's accessibility tree and send clicks and typing the user's own AI asked for, with an approval for anything risky. Chrome shows its debugging bar while attached.
- `tabGroups`: keeps the tabs Teknik may use in one "Teknik" tab group, so the user sees which tabs those are and can drag a tab in or out.
- `alarms`: reconnects to the user's Teknik Core once a minute while "Let Teknik use this browser" is on.
- Keyboard shortcut (`commands`): Alt+Shift+K opens a quick ask about the current page.

**Remote code**: No, I am not using remote code. All JavaScript is packaged in the extension (including vendored marked and DOMPurify).

**Data usage** (check exactly these):
- Website content: Yes. Page text, selection or screenshot, only when the user asks, sent to the AI service the user configured.
- Authentication information: Yes. The API key the user enters is stored locally and sent only to the Core or provider the user configured.
- Everything else (personally identifiable information, health, financial, personal communications, location, web history, user activity): No.

**Certifications** (check all three): data is not sold to third parties; not used or transferred for purposes unrelated to the item's single purpose; not used to determine creditworthiness or for lending.

**Privacy policy URL**: https://teknik.sh/legal/privacy

## Distribution tab
Visibility: Public. Regions: all.
