// AI panel: Ask about the code, or Edit the open file. Edits come back as an inline diff the user reviews
// change by change (Accept / Reject) before anything is saved. Uses the one shared provider layer.
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { streamChat } from './providers.js';
import { providerFrom, aiConfigured } from './settings.js';
import { el, icon, toast, relPath } from './ui.js';

const MAX_FILE = 60000;

export function lastCodeBlock(text) {
  const re = /```[^\n`]*\n([\s\S]*?)```/g; let m; let last = null;
  while ((m = re.exec(text))) last = m[1];
  return last;
}

export class AiPanel {
  constructor({ host, editor, getSettings, getRoot, openSettings }) {
    this.host = host; this.editor = editor; this.getSettings = getSettings; this.getRoot = getRoot; this.openSettings = openSettings;
    this.messages = []; this.abort = null; this.mode = 'edit';
    this.label = el('span', { class: 'ai-provider' });
    this.list = el('div', { class: 'ai-messages', 'aria-live': 'polite' });
    this.input = el('textarea', { class: 'ai-input', rows: '3', placeholder: 'Ask for an edit to the open file', 'aria-label': 'Message' });
    this.sendBtn = el('button', { class: 'btn primary icon-btn', title: 'Send', 'aria-label': 'Send', onclick: () => (this.abort ? this.stop() : this.send()) }, icon('send'));
    this.askBtn = el('button', { type: 'button', class: 'seg', text: 'Ask', 'aria-pressed': 'false', onclick: () => this.setMode('ask') });
    this.editBtn = el('button', { type: 'button', class: 'seg', text: 'Edit file', 'aria-pressed': 'true', onclick: () => this.setMode('edit') });
    this.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!this.abort) this.send(); } });
    host.append(
      el('div', { class: 'panel-head' }, el('span', { class: 'panel-title', text: 'AI' }), this.label,
        el('button', { class: 'icon-btn ghost', title: 'New conversation', 'aria-label': 'New conversation', onclick: () => this.clear() }, icon('refresh')),
        el('button', { class: 'icon-btn ghost', title: 'AI settings', 'aria-label': 'AI settings', onclick: () => this.openSettings() }, icon('gear'))),
      this.list,
      el('div', { class: 'ai-composer' }, el('div', { class: 'segs small' }, this.askBtn, this.editBtn), el('div', { class: 'ai-row' }, this.input, this.sendBtn)));
    this.refresh();
  }

  setMode(m) { this.mode = m; this.askBtn.setAttribute('aria-pressed', String(m === 'ask')); this.editBtn.setAttribute('aria-pressed', String(m === 'edit')); this.input.placeholder = m === 'edit' ? 'Ask for an edit to the open file' : 'Ask about your code'; }
  refresh() {
    const ai = this.getSettings().ai;
    this.label.textContent = aiConfigured(ai) ? providerFrom(ai).label : 'Not set up';
    if (!aiConfigured(ai) && !this.list.childElementCount) this.list.append(el('div', { class: 'ai-empty' }, el('p', { text: 'Connect your own AI (OpenAI, Anthropic, OpenRouter, Ollama, llama.cpp, LM Studio) or a Teknik Core to edit with AI.' }), el('button', { class: 'btn primary', text: 'Set up AI', onclick: () => this.openSettings() })));
  }
  clear() { this.stop(); this.messages = []; this.list.replaceChildren(); this.refresh(); }
  stop() { if (this.abort) { this.abort.abort(); this.abort = null; } this.sendBtn.replaceChildren(icon('send')); this.sendBtn.title = 'Send'; }

  context() {
    const tab = this.editor.activeTab();
    if (!tab) return { system: 'You are Teknik Code, a coding assistant inside the user\'s editor. No file is open.', file: null };
    const text = this.editor.text();
    const rel = relPath(this.getRoot(), tab.path);
    const sel = this.editor.selection();
    const body = text.length > MAX_FILE ? text.slice(0, MAX_FILE) + '\n[file truncated]' : text;
    const lines = [
      'You are Teknik Code, a coding assistant inside the user\'s editor. Be concise.',
      `The open file is ${rel} (${tab.lang.name}). Its current content:`, '```', body, '```',
    ];
    if (sel) lines.push(`The user selected this part:`, '```', sel.text, '```');
    if (this.mode === 'edit') lines.push('Edit the file to do what the user asks. Reply with one short sentence saying what you changed, then the COMPLETE updated file in a single fenced code block. Never use any other code block. Keep everything you were not asked to change exactly as it is.');
    return { system: lines.join('\n'), file: tab.path };
  }

  bubble(role, text = '') {
    const b = el('div', { class: `ai-msg ${role}` });
    if (role === 'user') b.textContent = text;
    this.list.append(b); this.list.scrollTop = this.list.scrollHeight;
    return b;
  }
  renderAssistant(b, text, { final = false, editFile = null } = {}) {
    b.innerHTML = DOMPurify.sanitize(marked.parse(text || ''));
    for (const pre of b.querySelectorAll('pre')) {
      const code = pre.textContent;
      const bar = el('div', { class: 'code-actions' },
        el('button', { class: 'btn small', text: 'Copy', onclick: () => navigator.clipboard.writeText(code).then(() => toast('Copied')) }),
        final ? el('button', { class: 'btn small primary', text: 'Review in file', onclick: () => this.applyCode(code) }) : null);
      pre.prepend(bar);
    }
    if (final && editFile) {
      const block = lastCodeBlock(text);
      if (block !== null) this.applyCode(block);
    }
    this.list.scrollTop = this.list.scrollHeight;
  }
  applyCode(code) {
    if (!this.editor.activeTab()) { toast('Open a file first', 'bad'); return; }
    const cur = this.editor.text();
    let next = code;
    if (cur.endsWith('\n') && !next.endsWith('\n')) next += '\n';
    if (!this.editor.propose(next)) toast('No changes to review');
  }

  async send() {
    const text = this.input.value.trim(); if (!text) return;
    const st = this.getSettings();
    if (!aiConfigured(st.ai)) { this.openSettings(); return; }
    const { provider, model } = providerFrom(st.ai);
    const ctx = this.context();
    const editFile = this.mode === 'edit' ? ctx.file : null;
    if (this.mode === 'edit' && !editFile) { toast('Open a file to edit it', 'bad'); return; }
    if (this.editor.inReview()) { toast('Finish reviewing the current change first', 'bad'); return; }
    this.input.value = '';
    this.list.querySelector('.ai-empty')?.remove();
    this.bubble('user', text);
    this.messages.push({ role: 'user', content: text });
    const b = this.bubble('assistant'); b.classList.add('streaming');
    this.abort = new AbortController();
    this.sendBtn.replaceChildren(icon('stop')); this.sendBtn.title = 'Stop';
    let out = ''; let err = null;
    try {
      for await (const ev of streamChat(provider, { model, system: ctx.system, messages: this.messages, signal: this.abort.signal })) {
        if (ev.type === 'text') { out += ev.text; this.renderAssistant(b, out); }
        else if (ev.type === 'error') err = ev.message;
      }
    } catch (e) { if (e.name !== 'AbortError') err = e.message || String(e); }
    b.classList.remove('streaming');
    const aborted = this.abort && this.abort.signal.aborted;
    this.stop();
    if (err) { b.classList.add('error'); b.textContent = `The AI could not answer: ${err}`; this.messages.pop(); return; }
    this.messages.push({ role: 'assistant', content: out });
    this.renderAssistant(b, out, { final: !aborted, editFile: aborted ? null : editFile });
  }
}
