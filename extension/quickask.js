// Quick ask (phase 18 B4): the window the keyboard shortcut opens. Asks about the tab you were on, streams the answer,
// and "Open in Teknik" continues the chat in the full app. Chats go to the same place as the side panel's.
'use strict';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const tabId = Number(params.get('tab')) || null;
const state = { convId: null, busy: false, abort: null, text: '' };

function notice(text) { $('qa-notice').textContent = text || ''; $('qa-notice').classList.toggle('hidden', !text); }
function render(text, cursor) {
  const a = $('qa-answer');
  a.classList.remove('hidden');
  a.innerHTML = DOMPurify.sanitize(marked.parse(text || '', { breaks: true, gfm: true }));
  a.querySelectorAll('a').forEach((x) => { x.target = '_blank'; x.rel = 'noopener noreferrer'; });
  a.classList.toggle('cursor', !!cursor);
}

async function ask() {
  if (state.busy) { if (state.abort) state.abort.abort(); return; }
  const question = $('qa-input').value.trim();
  const usePage = tabId && $('qa-page').checked;
  if (!question && !usePage) return;
  state.busy = true; $('qa-send').textContent = 'Stop'; notice('');
  let content = question;
  if (usePage) {
    try { content = TeknikPageCtx.pageContext(await TeknikPageCtx.readPage(tabId)) + (question || 'Summarize this page.'); }
    catch (e) { notice(`Could not read the page (${/permission|Cannot access/i.test(e.message) ? 'the browser blocked it' : e.message}). Asking without it.`); content = question; }
    if (!content) { state.busy = false; $('qa-send').textContent = 'Ask'; return; }
  }
  $('qa-input').value = '';
  state.text = '';
  render('', true);
  const ac = new AbortController(); state.abort = ac;
  try {
    if (!state.convId) {
      const { model } = await chrome.storage.local.get('model');
      const c = await TeknikApi.json('POST', '/api/conversations', { body: { source: 'chrome', model: model || 'main', title: question ? undefined : 'Quick ask' } });
      state.convId = c.id;
      if ((await TeknikApi.mode()) !== 'local') $('qa-open').classList.remove('hidden');
    }
    await TeknikApi.stream(`/api/conversations/${state.convId}/messages`, { content, stream: true }, (ev, d) => {
      if (ev === 'delta') { state.text += d.text || ''; render(state.text, true); }
      else if (ev === 'approval_required') notice('This needs your OK. Open it in Teknik to answer.');
      else if (ev === 'error') notice(d.message || 'Something went wrong.');
    }, ac.signal);
    render(state.text, false);
  } catch (e) {
    render(state.text, false);
    if (e.name !== 'AbortError') notice(e.status === 401 ? 'Your sign-in was not accepted. Open the Teknik settings.' : e.message);
  } finally {
    state.busy = false; state.abort = null; $('qa-send').textContent = 'Ask';
    $('qa-page').checked = false; // follow-up questions go without the page again
    $('qa-input').focus();
  }
}

async function init() {
  if (!(await TeknikApi.configured())) {
    notice('Set up Teknik first: open its settings from the toolbar icon.');
    $('qa-send').disabled = true;
    return;
  }
  if (tabId) {
    try {
      const t = await chrome.tabs.get(tabId);
      if (/^https?:/.test(t.url || '') || t.title) {
        $('qa-page-label').textContent = `About: ${t.title || t.url}`;
        $('qa-page-wrap').title = t.url || '';
        $('qa-page-wrap').classList.remove('hidden');
      }
    } catch { /* tab closed */ }
  }
  $('qa-input').focus();
}

$('qa-form').addEventListener('submit', (e) => { e.preventDefault(); ask(); });
$('qa-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask(); }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.close(); });
$('qa-close').addEventListener('click', () => window.close());
$('qa-open').addEventListener('click', async () => { if (await TeknikPageCtx.openInTeknik(state.convId)) window.close(); });
init();
