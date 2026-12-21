// AI panel: Ask about the code, or Edit the open file. Edits come back as an inline diff the user reviews
// change by change (Accept / Reject) before anything is saved. Uses the one shared provider layer.
// Every conversation is saved to Teknik's chat history (history.js): the chat app's own store with your own AI, or
// your Teknik Core when signed in there. It shows in the chat list with a "Code" badge.
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { streamChat } from './providers.js';
import { providerFrom, aiConfigured, appModels, saveSettings } from './settings.js';
import { el, icon, toast, relPath, dialog } from './ui.js';
import { runProject, systemPrompt as projectSystem, CORE_TOOLS } from './project-ai.js';
import { CodeHistory } from './history.js';
import { session, coreFeatures, normCore } from './core-link.js';

const MAX_FILE = 60000;

export function lastCodeBlock(text) {
  const re = /```[^\n`]*\n([\s\S]*?)```/g; let m; let last = null;
  while ((m = re.exec(text))) last = m[1];
  return last;
}

export class AiPanel {
  constructor({ host, editor, getSettings, getRoot, openSettings, adapter, openFile, onFilesChanged }) {
    this.host = host; this.editor = editor; this.getSettings = getSettings; this.getRoot = getRoot; this.openSettings = openSettings;
    this.adapter = adapter; this.openFile = openFile; this.onFilesChanged = onFilesChanged || (() => {});
    this.proposals = []; this.proposalCard = null; this.reviewing = null;
    this.messages = []; this.abort = null; this.mode = 'edit';
    this.history = new CodeHistory({ target: () => this.historyTarget(), folder: () => this.getRoot(), remote: () => (adapter && adapter.remote) || null,
      onError: (e) => toast(`This conversation could not be saved to your Teknik history: ${e.message || e}`, 'bad') });
    this.label = el('span', { class: 'ai-provider' });
    this.list = el('div', { class: 'ai-messages', 'aria-live': 'polite' });
    this.input = el('textarea', { class: 'ai-input', rows: '3', placeholder: 'Ask for an edit to the open file', 'aria-label': 'Message' });
    this.sendBtn = el('button', { class: 'btn primary icon-btn', title: 'Send', 'aria-label': 'Send', onclick: () => (this.abort ? this.stop() : this.send()) }, icon('send'));
    this.askBtn = el('button', { type: 'button', class: 'seg', text: 'Ask', 'aria-pressed': 'false', onclick: () => this.setMode('ask') });
    this.editBtn = el('button', { type: 'button', class: 'seg', text: 'Edit file', 'aria-pressed': 'true', onclick: () => this.setMode('edit') });
    this.projectBtn = el('button', { type: 'button', class: 'seg', text: 'Project', 'aria-pressed': 'false', title: 'Let the AI read and search the project and propose edits across files', onclick: () => this.setMode('project') });
    this.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!this.abort) this.send(); } });
    // The same models as the chat's model menu (settings.appModels), in the main window.
    this.modelSel = el('select', { class: 'ai-model', 'aria-label': 'Model', hidden: true, onchange: () => this.pickModel(this.modelSel.value) });
    host.append(
      el('div', { class: 'panel-head' }, el('span', { class: 'panel-title', text: 'AI' }), this.label, this.modelSel,
        el('button', { class: 'icon-btn ghost', title: 'New conversation', 'aria-label': 'New conversation', onclick: () => this.clear() }, icon('refresh')),
        el('button', { class: 'icon-btn ghost', title: 'AI settings', 'aria-label': 'AI settings', onclick: () => this.openSettings() }, icon('gear'))),
      this.list,
      el('div', { class: 'ai-composer' }, el('div', { class: 'segs small' }, this.askBtn, this.editBtn, this.projectBtn), el('div', { class: 'ai-row' }, this.input, this.sendBtn)));
    this.refresh();
  }

  setMode(m) {
    this.mode = m;
    this.askBtn.setAttribute('aria-pressed', String(m === 'ask')); this.editBtn.setAttribute('aria-pressed', String(m === 'edit')); this.projectBtn.setAttribute('aria-pressed', String(m === 'project'));
    this.input.placeholder = m === 'edit' ? 'Ask for an edit to the open file' : m === 'project' ? 'Ask for a change anywhere in the project' : 'Ask about your code';
  }
  refresh() {
    const ai = this.getSettings().ai;
    this.label.textContent = aiConfigured(ai) ? providerFrom(ai).label : 'Not set up';
    if (aiConfigured(ai)) this.list.querySelector('.ai-empty')?.remove();
    // In the main window the Code view uses the chat's AI: when there is none, one line points to the app's own
    // setup (no second setup form). A Code view without the app around it keeps its own setup.
    const inApp = !!(window.teknikNative && window.teknikNative.apiVersion >= 2);
    if (!aiConfigured(ai) && !this.list.childElementCount) {
      this.list.append(inApp
        ? el('div', { class: 'ai-empty', 'data-ai-empty': 'app' }, el('p', {}, ai.mode === 'core' ? 'Open Code from the Teknik sidebar to use your Teknik Core here. ' : 'No AI is set up in Teknik yet. Add one in Settings, Providers. ',
          el('button', { class: 'btn small', text: 'Go to Teknik', onclick: () => window.teknikNative.openChat() })))
        : el('div', { class: 'ai-empty' }, el('p', { text: 'Connect your own AI (OpenAI, Anthropic, OpenRouter, Ollama, llama.cpp, LM Studio) or a Teknik Core to edit with AI.' }), el('button', { class: 'btn primary', text: 'Set up AI', onclick: () => this.openSettings() })));
    }
    this.loadModels();
  }
  async loadModels() {
    const ai = this.getSettings().ai;
    // Only in the main window, where the AI is the chat's: elsewhere the label shows the one model in use.
    const inApp = !!(window.teknikNative && window.teknikNative.apiVersion >= 2);
    const list = inApp && aiConfigured(ai) ? await appModels(ai) : [];
    const cur = ai.mode === 'core' ? (ai.coreModel || 'coder') : (providerFrom(ai).modelRef || '');
    this.modelSel.replaceChildren(...list.map((m) => el('option', { value: m.value, text: m.label, selected: m.value === cur })));
    if (list.length && !list.some((m) => m.value === cur)) this.modelSel.prepend(el('option', { value: cur, text: cur, selected: true }));
    this.modelSel.hidden = !list.length;
    this.label.hidden = !!list.length;
  }
  pickModel(v) {
    const s = this.getSettings();
    if (s.ai.mode === 'core') s.ai.coreModel = v;
    else { const i = v.indexOf('::'); if (i > 0) { s.ai.providerId = v.slice(0, i); s.ai.model = v.slice(i + 2); } }
    saveSettings(s);
    this.label.textContent = providerFrom(s.ai).label;
  }
  clear() { this.stop(); this.messages = []; this.history.reset(); this.list.replaceChildren(); this.refresh(); }

  // Where this conversation is saved: the chat app's store (own AI) or the signed-in Teknik Core.
  historyTarget() {
    const ai = this.getSettings().ai;
    if (ai.mode === 'core') {
      const key = session.keyFor(ai.coreUrl);
      return key ? { mode: 'core', core: normCore(ai.coreUrl), key, model: ai.coreModel || 'coder' } : null;
    }
    const own = providerFrom(ai);
    return own.provider && own.modelRef ? { mode: 'own', modelRef: own.modelRef } : null;
  }
  saveHistory() { this.history.sync(this.messages).catch(() => {}); }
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
    if (this.mode === 'project') return this.sendProject(text, st);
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
    this.saveHistory();
  }

  /* ---------------- Project mode: tools + multi-file proposals ---------------- */
  async sendProject(text, st) {
    const root = this.getRoot();
    if (!root) { toast('Open a folder first', 'bad'); return; }
    if (this.proposals.some((p) => p.state === 'pending' || p.state === 'reviewing')) { toast('Finish the proposed changes first (accept or reject them)', 'bad'); return; }
    const { provider, model } = providerFrom(st.ai);
    this.input.value = '';
    this.list.querySelector('.ai-empty')?.remove();
    this.bubble('user', text);
    this.messages.push({ role: 'user', content: text });
    const steps = el('div', { class: 'ai-steps' }); this.list.append(steps);
    const b = this.bubble('assistant'); b.classList.add('streaming');
    this.abort = new AbortController();
    this.sendBtn.replaceChildren(icon('stop')); this.sendBtn.title = 'Stop';
    this.proposals = []; this.renderProposals();
    const top = await this.adapter.listDir(root).catch(() => []);
    const tab = this.editor.activeTab();
    const system = projectSystem({ root, openRel: tab ? relPath(root, tab.path) : null, topLevel: top.map((i) => (i.dir ? `${i.name}/` : i.name)) });
    // Core tools only when the Core says it has them; an older or unreachable Core just means no web tools.
    const core = st.ai.mode === 'core' ? { url: normCore(st.ai.coreUrl), key: session.keyFor(st.ai.coreUrl) } : null;
    const features = core ? await coreFeatures({ core: core.url, key: core.key }) : null;
    const coreTools = features ? CORE_TOOLS.filter((t) => t.name !== 'web_search' || features.web_search !== false) : [];
    const io = {
      adapter: this.adapter, root,
      readOpen: (abs) => { const t = this.editor.tabs.find((x) => x.path === abs); if (!t) return null; return (t.path === this.editor.active ? this.editor.view.state : t.state).doc.toString(); },
      coreTool: core ? (name, args) => this.coreTool(core, name, args) : async () => null,
    };
    const label = { list_dir: (a) => `Listed ${a.path || '.'}`, read_file: (a) => `Read ${a.path}`, search: (a) => `Searched for "${a.query}"`, propose_edit: (a) => `Proposed changes to ${a.path}`, web_search: (a) => `Searched the web for "${a.query}"`, fetch_url: (a) => `Read ${a.url}` };
    let err = null; let res = null;
    try {
      res = await runProject({ streamChat, provider, model, messages: this.messages, system, io, signal: this.abort.signal, coreTools,
        ui: {
          onText: (t) => this.renderAssistant(b, t),
          onTool: (name, args, result, ok) => { steps.append(el('div', { class: `ai-step${ok ? '' : ' bad'}`, title: String(result).slice(0, 400), text: (label[name] || ((x) => name))(args) + (ok ? '' : ' (failed)') })); this.list.scrollTop = this.list.scrollHeight; },
          onProposal: (p) => { this.proposals = this.proposals.filter((x) => x.path !== p.path).concat(p); this.renderProposals(); },
        } });
    } catch (e) { if (e.name !== 'AbortError') err = e.message || String(e); }
    b.classList.remove('streaming');
    this.stop();
    if (err) { b.classList.add('error'); b.textContent = `The AI could not finish: ${err}`; return; }
    if (res) this.renderAssistant(b, res.text || (this.proposals.length ? 'Proposed changes are ready to review below.' : ''));
    this.renderProposals();
    this.saveHistory();
  }

  async coreTool(core, name, args) {
    const r = await fetch(`${core.url}/api/tools/${encodeURIComponent(name)}/run`, {
      method: 'POST', headers: { authorization: `Bearer ${core.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ args }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j.error && j.error.message) || `Core answered ${r.status}`);
    return String(j.result || '');
  }

  renderProposals() {
    if (this.proposalCard) this.proposalCard.remove();
    this.proposalCard = null;
    if (!this.proposals.length) return;
    const open = this.proposals.filter((p) => p.state === 'pending' || p.state === 'reviewing');
    const stateText = { pending: 'Not reviewed', reviewing: 'In review', accepted: 'Accepted', partial: 'Partly accepted', rejected: 'Rejected' };
    const rows = this.proposals.map((p) => el('div', { class: `prop-row ${p.state}`, dataset: { path: p.rel } },
      el('div', { class: 'prop-main' },
        el('span', { class: 'prop-file', text: p.rel }), p.original === null ? el('span', { class: 'prop-new', text: 'new' }) : null,
        el('span', { class: 'prop-stats' }, el('span', { class: 'add', text: `+${p.stats.add}` }), ' ', el('span', { class: 'del', text: `-${p.stats.del}` }))),
      p.summary ? el('div', { class: 'prop-summary', text: p.summary }) : null,
      el('div', { class: 'prop-actions' },
        el('span', { class: 'prop-state', text: stateText[p.state] }),
        ...(p.state === 'pending' || p.state === 'reviewing' ? [
          el('button', { class: 'btn small', text: 'Review', onclick: () => this.reviewProposal(p) }),
          el('button', { class: 'btn small primary', text: 'Accept', onclick: () => this.acceptProposal(p) }),
          el('button', { class: 'btn small', text: 'Reject', onclick: () => this.rejectProposal(p) })] : []))));
    this.proposalCard = el('div', { class: 'proposals', 'aria-label': 'Proposed changes' },
      el('div', { class: 'prop-head' }, el('strong', { text: `Proposed changes (${this.proposals.length} ${this.proposals.length === 1 ? 'file' : 'files'})` }),
        open.length > 1 ? el('div', { class: 'prop-all' },
          el('button', { class: 'btn small primary', text: 'Accept all', onclick: () => this.acceptAllProposals() }),
          el('button', { class: 'btn small', text: 'Reject all', onclick: () => this.rejectAllProposals() })) : null),
      ...rows);
    this.list.append(this.proposalCard); this.list.scrollTop = this.list.scrollHeight;
  }

  async ensureFile(p) {
    if (p.original !== null) return;
    const root = this.getRoot(); const parts = p.rel.split('/'); const name = parts.pop();
    let dir = root;
    for (const seg of parts) { const next = `${dir}/${seg}`; try { await this.adapter.createDir(dir, seg); } catch { /* exists */ } dir = next; }
    try { await this.adapter.createFile(dir, name); } catch { /* exists */ }
    this.onFilesChanged();
  }

  async reviewProposal(p) {
    if (this.reviewing && this.reviewing !== p && this.editor.inReview()) { toast('Finish the review that is open first', 'bad'); return; }
    await this.ensureFile(p);
    await this.openFile(p.path);
    const t = this.editor.activeTab(); if (!t || t.path !== p.path) return;
    if (this.editor.inReview()) this.editor.rejectAll();
    if (!this.editor.propose(p.content.endsWith('\n') || !this.editor.text().endsWith('\n') ? p.content : p.content + '\n')) { p.state = 'accepted'; this.renderProposals(); return; }
    p.state = 'reviewing'; this.reviewing = p; this.renderProposals();
  }

  // Called by the workbench when the editor's review state changes.
  onReviewChange() {
    const p = this.reviewing; if (!p) return;
    const tab = this.editor.tabs.find((t) => t.path === p.path);
    if (!tab || (tab.path === this.editor.active && this.editor.inReview())) return;
    this.reviewing = null;
    const text = (tab.path === this.editor.active ? this.editor.view.state : tab.state).doc.toString();
    const norm = (x) => String(x || '').replace(/\n$/, '');
    p.state = norm(text) === norm(p.content) ? 'accepted' : norm(text) === norm(p.original) ? 'rejected' : 'partial';
    if (p.state !== 'rejected') this.editor.save(p.path).catch((e) => toast(e.message, 'bad'));
    this.renderProposals();
  }

  async acceptProposal(p) {
    if (this.reviewing === p && this.editor.inReview()) { this.editor.acceptAll(); return; }
    try {
      await this.ensureFile(p);
      const tab = this.editor.tabs.find((t) => t.path === p.path);
      if (tab && this.editor.isDirty(tab.path === this.editor.active ? { ...tab, state: this.editor.view.state } : tab)) {
        const ok = await dialog({ title: `Replace unsaved changes in ${p.rel}?`, message: 'The file has edits that are not saved. Accepting replaces them with the proposed version.', okText: 'Replace', danger: true });
        if (!ok) return;
      }
      await this.adapter.writeFile(p.path, p.content);
      this.editor.externalWrite(p.path, p.content);
      p.state = 'accepted';
    } catch (e) { toast(e.message || String(e), 'bad'); }
    this.renderProposals(); this.onFilesChanged();
  }
  rejectProposal(p) {
    if (this.reviewing === p && this.editor.inReview()) { this.editor.rejectAll(); return; }
    p.state = 'rejected'; this.renderProposals();
  }
  async acceptAllProposals() { for (const p of this.proposals) if (p.state === 'pending' || p.state === 'reviewing') await this.acceptProposal(p); }
  rejectAllProposals() { for (const p of this.proposals) if (p.state === 'pending' || p.state === 'reviewing') this.rejectProposal(p); }
}
