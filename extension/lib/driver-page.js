// Teknik browser endpoint (phase 18 B2), Firefox: no chrome.debugger there, so the page is read and driven by the
// functions in page-tools.js, injected as content scripts, and screenshots come from tabs.captureVisibleTab (or
// browser.tabs.captureTab for a whole page, where Firefox has it). Clicks here are DOM clicks, which a few sites
// ignore; Chrome's driver-cdp.js sends real input events.
'use strict';

const TeknikPageDriver = (() => {
  const fail = (message, code) => Object.assign(new Error(message), { code });
  async function run(tabId, func, args) {
    let res;
    try { [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args: args || [] }); } catch (e) {
      throw fail(`Teknik could not reach this page: ${e.message}`, 'inject_failed');
    }
    return res ? res.result : undefined;
  }
  async function act(tabId, op, ref, a, b) {
    const r = await run(tabId, tkAct, [op, ref || null, a === undefined ? null : a, b === undefined ? null : b]);
    if (!r || !r.ok) throw fail((r && r.error) || 'the page did not answer', (r && r.code) || 'page_error');
  }
  async function screenshot(tabId, full) {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) { await chrome.tabs.update(tabId, { active: true }); await new Promise((r) => setTimeout(r, 150)); }
    const ff = typeof browser !== 'undefined' && browser.tabs && typeof browser.tabs.captureTab === 'function' ? browser.tabs : null;
    if (full && ff) {
      const size = await run(tabId, () => ({ w: document.documentElement.scrollWidth, h: Math.min(document.documentElement.scrollHeight, 16384) }));
      return { image: await ff.captureTab(tabId, { format: 'png', rect: { x: 0, y: 0, width: size.w, height: size.h } }) };
    }
    let image;
    // Both browsers allow this only with access to every site (or right after the person clicked the toolbar button).
    try { image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }); } catch (e) {
      throw fail('This browser lets Teknik take screenshots only with access to all sites. The owner can allow that under "Sites Teknik may use" in the Teknik extension settings.', 'needs_all_sites');
    }
    return full ? { image, note: 'Only the visible part of the page could be captured in this browser.' } : { image };
  }
  return {
    kind: 'page',
    async attach() {},
    async detachAll() {},
    snapshot: async (tabId, max = 12000) => {
      const r = await run(tabId, tkSnapshot, [max]);
      if (!r) throw fail('the page did not answer', 'page_error');
      return r;
    },
    click: (tabId, ref) => act(tabId, 'click', ref),
    type: (tabId, ref, text, submit) => act(tabId, 'type', ref, text, !!submit),
    select: (tabId, ref, value) => act(tabId, 'select', ref, value),
    scroll: (tabId, direction, ref) => (ref ? act(tabId, 'scroll', ref, direction) : act(tabId, 'scrollPage', null, direction)),
    back: (tabId) => act(tabId, 'back'),
    screenshot,
  };
})();

if (typeof globalThis !== 'undefined') globalThis.TeknikPageDriver = TeknikPageDriver;
