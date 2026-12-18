// Teknik for Chrome: service worker.
// Opens the side panel from the toolbar and handles the two context menu items.
'use strict';

chrome.runtime.onInstalled.addListener((details) => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'teknik-ask-selection', title: 'Ask Teknik about selection', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'teknik-summarize-page', title: 'Summarize this page', contexts: ['page'] });
  });
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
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
  // sidePanel.open must run inside the click gesture, before any await.
  const opening = chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
  (async () => {
    const pending = { id: Date.now(), tabId: tab.id, title: tab.title || '', url: tab.url || info.pageUrl || '' };
    if (info.menuItemId === 'teknik-ask-selection') {
      pending.type = 'selection';
      pending.selection = (info.selectionText || '').slice(0, 5000);
    } else if (info.menuItemId === 'teknik-summarize-page') {
      pending.type = 'summarize';
      try { pending.page = await readTab(tab.id); } catch (e) { pending.error = 'Chrome does not let extensions read this page.'; }
    } else return;
    await chrome.storage.session.set({ pending });
    await opening;
  })();
});
