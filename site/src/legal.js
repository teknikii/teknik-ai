'use strict';
// Privacy policy and terms for Teknik's own products (teknik.sh, chat.teknik.sh, the browser extension,
// the apps). Luna's policies live on lunako.app; teknik.sh/privacy and /terms keep redirecting there.
// DRAFT for the owner to review (see docs/store-listings.md). Keep statements true to the code.
const { page } = require('./layout');

const UPDATED = '2026-12-20';
const REPORT = 'https://github.com/teknikii/teknik-ai/security/advisories/new';
const ISSUES = 'https://github.com/teknikii/teknik-ai/issues';

const updated = `<p class="legal-meta">Last updated ${UPDATED}.</p>`;
const nav = `<nav class="legal-nav" aria-label="Legal pages"><a href="/legal">Legal</a><a href="/legal/privacy">Privacy</a><a href="/legal/terms">Terms</a></nav>`;

function index() {
  const body = `<article class="prose">
${nav}
<h1>Legal</h1>
<p>Teknik is a set of open-source tools under the MIT license. These pages cover Teknik's own products: teknik.sh, Teknik on the web at chat.teknik.sh, Teknik Cloud at cloud.teknik.sh, Teknik for Chrome and Firefox, and the Teknik apps for Windows, macOS, Linux and Android.</p>
<ul>
<li><a href="/legal/privacy">Privacy policy</a>: what data each part of Teknik handles, and where it goes.</li>
<li><a href="/legal/terms">Terms of use</a>: the rules for using teknik.sh and the Teknik software.</li>
</ul>
<p>Looking for Luna, the Discord bot? Its policies are on <a href="https://lunako.app/privacy">lunako.app</a>.</p>
${updated}
</article>`;
  return page({ title: 'Legal', body, path: '/legal', description: 'Privacy policy and terms of use for Teknik.' });
}

function privacy() {
  const body = `<article class="prose">
${nav}
<h1>Privacy policy</h1>
${updated}
<p>Teknik is built so that you bring your own AI. Your chats go to the AI provider or the Teknik Core you choose, not to us. This page explains, product by product, what is stored and where it is sent.</p>

<h2 id="summary">In short</h2>
<ul>
<li>We do not sell data, show ads, or use analytics or tracking scripts in any Teknik product.</li>
<li>teknik.sh has no accounts and does not store anything about you beyond standard web server logs.</li>
<li>Teknik on the web and the browser extension keep your chats and keys on your own device.</li>
<li>Teknik Cloud, if you choose to use it, stores only end-to-end encrypted copies that we cannot read.</li>
<li>When you use an AI provider (OpenAI, Anthropic, OpenRouter and others) or a Teknik Core, your messages go to that service under its own privacy policy.</li>
</ul>

<h2 id="teknik-sh">teknik.sh</h2>
<p>The website, including the code browser and download pages, has no sign-up and sets no tracking cookies. Like almost every website, our web server keeps a log of requests: the IP address, time, page requested, referring page and browser name. These logs are used only to keep the site running and secure, are kept for about 14 days, and are then deleted. teknik.sh is served through Cloudflare, which processes requests under <a href="https://www.cloudflare.com/privacypolicy/">its own privacy policy</a>.</p>
<p>Download links on teknik.sh/download redirect to the files on GitHub, so GitHub sees the download request under <a href="https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement">its privacy statement</a>.</p>

<h2 id="chat">Teknik on the web (chat.teknik.sh)</h2>
<p>Teknik on the web runs entirely in your browser. Your provider settings and API keys are stored in your browser's local storage, and your chats, memories and attached images are stored in your browser's IndexedDB. They never reach teknik.sh. If you turn on Teknik Cloud sync, encrypted copies are stored there (see below).</p>
<p>When you send a message, your browser sends it directly to the provider or local AI server you configured (for example OpenAI, Anthropic, or Ollama on your own computer). That provider's privacy policy applies to what you send. You can export or delete all your chat data from Settings at any time; clearing your browser's site data for chat.teknik.sh deletes it too. The web server that delivers the app's files keeps the same short request logs as teknik.sh.</p>

<h2 id="extension">Teknik for Chrome and Firefox</h2>
<p>The extension stores its settings (the address of your Teknik Core or AI provider, and the key you enter) in the browser's extension storage on your device. In "your own AI" mode it also stores your chat history there.</p>
<p>The extension reads a web page only when you ask it to: when you turn on "Use this page", choose a right-click action such as "Summarize this page", or take a screenshot. That page's title, address, selected text and visible text, or the screenshot, are then sent with your message to the Teknik Core or AI provider you configured, and nowhere else. Access to all websites is optional and is only requested the first time you use one of these features. The extension does not collect browsing history and does not send anything to teknik.sh or to us.</p>

<h2 id="apps">Teknik apps (Windows, macOS, Linux, Android) and Teknik Code</h2>
<p>The apps connect to the Teknik Core address you enter, or to the AI provider you choose in "your own AI" mode, and store their settings on your device. The desktop apps check teknik.sh's release feed on GitHub for updates and ask before installing one. Teknik Code (the editor and the terminal agent) sends the files and context you choose to the AI you configured.</p>

<h2 id="core">Teknik Core and self-hosting</h2>
<p>Teknik Core is software you or someone else runs. Whoever runs a Core controls the data stored in it, such as chats, files, memories, connected accounts and API keys, and is responsible for it. If you use a Core that someone else hosts, their privacy terms apply. Teknik does not operate a public Core service; the Core at ai.teknik.sh is the maintainer's private instance and is not offered to the public.</p>
<p>Features you turn on in your own Core, such as connecting email and calendar accounts, store their credentials encrypted inside that Core and talk directly to those services.</p>

<h2 id="cloud">Teknik Cloud (cloud.teknik.sh)</h2>
<p>Teknik Cloud is an optional, free sync and backup service. It is end-to-end encrypted: your device encrypts your chats, projects, memories, settings and Core backups with a key made from your sync passphrase before sending them, and the passphrase and key never reach us. We cannot read your data, and we cannot recover it if you lose the passphrase.</p>
<p>What Teknik Cloud stores: your username; a one-way hash of your password; the encrypted data; for each stored item its type (for example "conversations"), a random id, its size and when it changed; the names your devices give themselves (for example "Teknik on Chrome, Linux") and when each was last used. It does not ask for an email address. Your IP address is used only in memory to limit abuse (sign-up and sign-in attempts) and in the short web server logs described above; it is not stored with your account.</p>
<p>Provider API keys are synced or backed up only if you turn that on, and then only encrypted. Teknik Cloud never sends your data to an AI or to anyone else, and does not run any AI.</p>
<p>You can delete single backups, sign out devices, or delete your whole account and everything in it at any time from Settings. Accounts with no sign-in or sync for 12 months are deleted with their data; the app shows a warning first if you open it in that time. Deleted data is gone from the service right away; it is not kept in our own backups of the service.</p>

<h2 id="children">Children</h2>
<p>Teknik is not directed at children under 13, and we do not knowingly collect information from them.</p>

<h2 id="changes">Changes</h2>
<p>If this policy changes, we will update this page and the date at the top. The full history of this page is public in the <a href="/code/website">website's source code</a>.</p>

<h2 id="contact">Contact</h2>
<p>For privacy questions, open an issue on <a href="${ISSUES}">GitHub</a>. To report a security or privacy problem privately, use <a href="${REPORT}">private vulnerability reporting</a>.</p>
</article>`;
  return page({ title: 'Privacy policy', body, path: '/legal/privacy', description: 'How Teknik handles your data: no tracking, chats stay on your device or go to the AI you choose.' });
}

function terms() {
  const body = `<article class="prose">
${nav}
<h1>Terms of use</h1>
${updated}
<p>These terms cover teknik.sh, Teknik Cloud and the Teknik software (Teknik on the web and the Teknik apps, Teknik Core, Teknik for Chrome and Firefox, Teknik Code and Teknik Code CLI). By using them you agree to these terms.</p>

<h2 id="license">Open-source license</h2>
<p>The Teknik software is free and open source under the <a href="/code/docs/blob/main/LICENSE">MIT license</a>. You may use, copy, modify and distribute it, including commercially, as long as you keep the license notice. Where these terms and the MIT license differ about the software itself, the MIT license wins.</p>

<h2 id="no-warranty">No warranty</h2>
<p>Teknik is provided "as is", without warranty of any kind. AI output can be wrong, incomplete or harmful; check anything important before relying on it. Features that act on your computer or accounts (running commands, editing files, sending email) ask for your approval by default. If you turn approvals off, you are responsible for what is done.</p>

<h2 id="your-ai">Your AI providers and accounts</h2>
<p>Teknik works with AI providers and services you choose. You are responsible for following their terms, for any costs they charge, and for keeping your API keys and passwords safe.</p>

<h2 id="acceptable-use">Acceptable use</h2>
<p>Do not use teknik.sh or the Teknik software to break the law, to harm others, or to attack, overload or scrape teknik.sh or any other service. We may block traffic that does.</p>

<h2 id="cloud">Teknik Cloud</h2>
<p>Teknik Cloud is free and offered as is, with no warranty and no guarantee that it will be available or keep your data. Keep your own copy of anything important: the app's export, your own Teknik Core, or your own Teknik Cloud. Each account has a storage limit (currently 100 MB, uploads up to 50 MB, the newest 7 backups kept); when the service is full, new accounts and uploads pause. Accounts unused for 12 months are deleted. We may close accounts that break these terms or overload the service, and we may change or end the service; if we end it, we will announce it on teknik.sh in advance where we can. Because your data is end-to-end encrypted, we cannot recover it if you lose your sync passphrase.</p>

<h2 id="self-hosting">Self-hosting</h2>
<p>If you run a Teknik Core or a Teknik Cloud for other people, you are the operator of that service and are responsible for it, including its own privacy policy and terms.</p>

<h2 id="liability">Limitation of liability</h2>
<p>To the extent the law allows, the Teknik maintainers and contributors are not liable for any damages arising from the use of teknik.sh or the Teknik software.</p>

<h2 id="trademarks">Name and logo</h2>
<p>The code is MIT licensed, but the Teknik name and logomark identify the official project. If you ship a modified version, give it a name and logo that do not suggest it is the official Teknik release.</p>

<h2 id="changes">Changes</h2>
<p>We may update these terms; the date at the top shows the latest version, and the full history is public in the <a href="/code/website">website's source code</a>.</p>

<h2 id="contact">Contact</h2>
<p>Questions: open an issue on <a href="${ISSUES}">GitHub</a>. Security problems: <a href="${REPORT}">private vulnerability reporting</a>.</p>
</article>`;
  return page({ title: 'Terms of use', body, path: '/legal/terms', description: 'Terms of use for teknik.sh and the open-source Teknik software.' });
}

module.exports = { index, privacy, terms, UPDATED };
