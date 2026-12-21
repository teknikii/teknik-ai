// Teknik for Chrome and Firefox: background script.
// Opens the panel from the toolbar, handles the context menu items and the quick ask shortcut, and runs the browser
// endpoint (lib/endpoint.js) when the owner lets Teknik use this browser.
// Chrome has the sidePanel API; Firefox has sidebarAction instead (same sidepanel.html page).
// Chrome loads the libraries below with importScripts (a service worker); Firefox lists the same files before this one
// in its manifest (bin/firefox-manifest.mjs), because its background is an event page.
'use strict';

const BG_LIBS = ['lib/page-tools.js', 'lib/driver-cdp.js', 'lib/driver-page.js', 'lib/endpoint.js'];
if (typeof importScripts === 'function') {
  try { importScripts(...BG_LIBS); } catch (e) { console.error('[teknik] could not load the browser endpoint', e); }
}
const ENDPOINT = typeof TeknikEndpoint !== 'undefined' ? TeknikEndpoint : null;

const HAS_SIDE_PANEL = !!(chrome.sidePanel && chrome.sidePanel.open);
const SIDEBAR = !HAS_SIDE_PANEL && typeof browser !== 'undefined' && browser.sidebarAction ? browser.sidebarAction : null;

function panelOnActionClick() {
  if (HAS_SIDE_PANEL) chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

// Must be called inside the user's click, before any await.
function openPanel(tabId) {
  if (HAS_SIDE_PANEL) return chrome.sidePanel.open({ tabId }).catch(() => {});
  if (SIDEBAR) return SIDEBAR.open().catch(() => {});
  return Promise.resolve();
}

// Firefox: the toolbar button toggles the sidebar (Chrome does this through setPanelBehavior).
if (SIDEBAR) chrome.action.onClicked.addListener(() => { SIDEBAR.toggle().catch(() => {}); });

chrome.runtime.onInstalled.addListener((details) => {
  panelOnActionClick();
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'teknik-ask-selection', title: 'Ask Teknik about selection', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'teknik-summarize-page', title: 'Summarize this page', contexts: ['page'] });
  });
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});

chrome.runtime.onStartup.addListener(() => {
  panelOnActionClick();
});

// Reads the page in the tab. The context menu click grants activeTab, so this works on any site.
async function readTab(tabId) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => ({
      title: document.title,
      url: location.href,
      selection: String(window.getSelection() || '').slice(0, 5000),
      text: (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 20000),
    }),
  });
  return res && res.result;
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || tab.id === undefined) return;
  // Opening the panel must run inside the click gesture, before any await.
  const opening = openPanel(tab.id);
  (async () => {
    const pending = { id: Date.now(), tabId: tab.id, title: tab.title || '', url: tab.url || info.pageUrl || '' };
    if (info.menuItemId === 'teknik-ask-selection') {
      pending.type = 'selection';
      pending.selection = (info.selectionText || '').slice(0, 5000);
    } else if (info.menuItemId === 'teknik-summarize-page') {
      pending.type = 'summarize';
      try { pending.page = await readTab(tab.id); } catch (e) { pending.error = 'The browser does not let extensions read this page.'; }
    } else return;
    await chrome.storage.session.set({ pending });
    await opening;
  })();
});

// Quick ask (Alt+Shift+K by default; people change it in the browser's extension shortcut settings): a small window
// that asks about the tab you are on. The shortcut grants activeTab, so the page can be read without a prompt.
async function onCommand(command, tab) {
  if (command !== 'quick-ask') return;
  let t = tab;
  if (!t || t.id === undefined) [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  await chrome.windows.create({ url: `quickask.html${t && t.id !== undefined ? `?tab=${t.id}` : ''}`, type: 'popup', width: 560, height: 520 });
}
if (chrome.commands && chrome.commands.onCommand) chrome.commands.onCommand.addListener(onCommand);
globalThis.teknikCommand = onCommand; // the automated test calls this: a headless browser cannot press the shortcut

// Messages from the page bar (Stop) and the side panel (share this tab).
if (chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (!msg || !ENDPOINT) return undefined;
    if (msg.teknik === 'stop') { ENDPOINT.stopFromPage().then(() => reply({ ok: true })); return true; }
    if (msg.teknik === 'share' && Number.isInteger(msg.tabId) && !(sender && sender.tab)) { ENDPOINT.shareTab(msg.tabId).then(() => reply({ ok: true })); return true; }
    return undefined;
  });
}

// The browser endpoint: connect when turned on, and come back after the browser stops the background.
if (ENDPOINT) {
  if (chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.browserToken || changes.browserCore) { ENDPOINT.disconnect(); ENDPOINT.start(); }
      else if (changes.browserOn) ENDPOINT.start();
    });
  }
  if (chrome.alarms) {
    chrome.alarms.create('teknik-endpoint', { periodInMinutes: 1 });
    chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'teknik-endpoint') ENDPOINT.start(); });
  }
  ENDPOINT.start();
}
