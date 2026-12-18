// Teknik for Chrome and Firefox: background script.
// Opens the panel from the toolbar and handles the two context menu items.
// Chrome has the sidePanel API; Firefox has sidebarAction instead (same sidepanel.html page).
'use strict';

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
