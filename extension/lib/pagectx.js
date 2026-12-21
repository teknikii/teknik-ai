// Page context for messages, shared by the side panel and the quick ask window: read a tab's text, wrap one page or
// several tabs as context, and open a chat in the full Teknik app ("Open in Teknik").
'use strict';

const TeknikPageCtx = (() => {
  const OPEN = '[Page context]\n';
  const CLOSE = '\n[/Page context]\n\n';
  const TAB_TEXT_MAX = 8000; // per tab when several are sent

  async function readPage(tabId) {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        title: document.title,
        url: location.href,
        selection: String(window.getSelection() || '').slice(0, 5000),
        text: (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 20000),
      }),
    });
    if (!res || !res.result) throw new Error('Could not read this page.');
    return res.result;
  }

  function pageContext(page) {
    const lines = [`Title: ${page.title || ''}`, `URL: ${page.url || ''}`];
    if (page.selection) lines.push(`Selected text:\n${page.selection}`);
    lines.push(`Page text:\n${page.text || ''}`);
    return OPEN + lines.join('\n') + CLOSE;
  }

  // Several tabs in one block. pages: [{title, url, text} | {title, url, error}].
  function tabsContext(pages) {
    const parts = [`Title: ${pages.length} tabs`];
    pages.forEach((p, i) => {
      parts.push(`--- Tab ${i + 1}: ${p.title || ''}\nURL: ${p.url || ''}`);
      parts.push(p.error ? `(Could not read this tab: ${p.error})` : (p.text || '').slice(0, TAB_TEXT_MAX));
    });
    return OPEN + parts.join('\n') + CLOSE;
  }

  // Tabs a person can pick to send: normal web pages in one window.
  async function pickableTabs(windowId) {
    const tabs = await chrome.tabs.query(windowId === undefined ? { currentWindow: true } : { windowId });
    return tabs.filter((t) => /^https?:/.test(t.url || ''));
  }

  async function readTabs(tabIds) {
    const out = [];
    for (const id of tabIds) {
      let tab = null;
      try { tab = await chrome.tabs.get(id); } catch { continue; }
      try { out.push(await readPage(id)); } catch (e) {
        out.push({ title: tab.title || '', url: tab.url || '', error: /permission|Cannot access/i.test(e.message) ? 'the browser did not allow it' : e.message });
      }
    }
    return out;
  }

  // The chat in the full app: <Core>/c/<id>. Needs a Teknik Core (chats made with "Just chat" stay in this browser).
  async function openInTeknik(convId) {
    const { coreUrl } = await TeknikApi.settings();
    if (!coreUrl || !convId) return false;
    await chrome.tabs.create({ url: `${coreUrl}/c/${encodeURIComponent(convId)}` });
    return true;
  }

  return { OPEN, CLOSE, readPage, pageContext, tabsContext, pickableTabs, readTabs, openInTeknik };
})();

self.TeknikPageCtx = TeknikPageCtx;
