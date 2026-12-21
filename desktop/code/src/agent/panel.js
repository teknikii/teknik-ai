// The Code view's AI panel as a real coding agent: OpenCode (`opencode serve`, the engine `teknik code` runs) works
// in the project folder. The panel shows the conversation and each step as a compact card: files read, files written
// or edited (with the diff), commands run (with their output as it comes), and the agent's requests for permission
// (Allow once, Always allow, Refuse). Follow-ups continue the same session; Stop interrupts it. Sessions are kept per
// project by OpenCode and saved to Teknik's chat history (history.js, source "editor").
//
// Build mode is OpenCode's build agent (edits files, asks before every command); Ask mode is its read-only plan agent.
// When OpenCode is missing the panel says what it would download and installs it only after a yes. The simple
// assistant (ai.js) stays one click away and is what remote folders and the browser demo use.
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { el, icon, toast, relPath } from '../ui.js';
import { CodeHistory, newConversationId } from '../history.js';
import { session as coreSession, normCore } from '../core-link.js';
import { providerFrom } from '../settings.js';
import { aiSetup, setupLabel } from './setup.js';
import { AGENTS } from './config.js';
// Permission modes (docs/plans/permission-modes.md): the same picker as the app's composer, and the same decision.
import { permissionPicker, planBar } from '../../../../app/js/permission-picker.js';
import { explain, normalizeMode, DEFAULT_MODE, MODE_INFO } from '../../../../packages/permissions/index.js';
import { AgentRunner, OPENCODE_VERSION } from './runner.js';
import { emptyState, applyEvent, fromMessages, describeTool, toolDiffs, changedFiles, historyMessages, beforeFromPatch, quoteText, splitQuote } from './model.js';
// RD3: the one approval card, shared with the app (Hands-on, live sessions, Waiting for you).
import { approvalCard } from '../../../../app/js/approval-card.js';

const DIFF_LINES = 40;
// perm: the mode each project folder remembers; permDefault: the mode for folders that never picked one;
// bypassOk: the Bypass warning was accepted once. mode: the old Build/Ask switch (Ask was the plan agent).
const LS = { session: (folder) => `teknik.code.agent.session:${folder}`, conv: (sid) => `teknik.code.agent.conv:${sid}`, mode: 'teknik.code.agent.mode',
  perm: (folder) => `teknik.code.agent.perm:${folder}`, permDefault: 'teknik.code.agent.perm.default', bypassOk: 'teknik.code.agent.bypassOk' };
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* storage off */ } };

export const mb = (n) => (typeof n === 'number' && n > 0 ? `${Math.max(1, Math.round(n / 1048576))} MB` : null);

export class AgentPanel {
  // Same options as AiPanel (ai.js), plus makeSimple: () => an AiPanel in the same host, for "Use the simple assistant".
  constructor(opts) {
    const { host, editor, getSettings, getRoot, openSettings, adapter, openFile, onFilesChanged, makeSimple, project } = opts;
    Object.assign(this, { host, editor, getSettings, getRoot, openSettings, adapter, openFile, makeSimple });
    // RD3: the project page around the panel (src/project.js): its sidebar lists the sessions, the editor pane opens
    // the files the agent touched (with the change to review), the AI terminal shows the commands it ran, Waiting for
    // you counts its questions. Every hook is optional (tests and the browser demo run without them).
    this.project = project || {};
    this.quotes = [];
    this.onFilesChanged = onFilesChanged || (() => {});
    this.mode = this.savedMode();
    this.state = null; this.sessions = []; this.nodes = new Map(); this.done = new Set(); this.polls = new Map();
    this.events = null; this.simple = null;
    // WP-W1: in a browser the agent runs on a linked computer (agent/live-client.js) and brings its own runner.
    this.runner = adapter.agent && typeof adapter.agent.runner === 'function' ? adapter.agent.runner({ getRoot, onChange: () => this.renderStatus() })
      : new AgentRunner({ agent: adapter.agent, getRoot, getSetup: () => aiSetup(getSettings()), onChange: () => this.renderStatus() });
    this.history = new CodeHistory({ target: () => this.historyTarget(), folder: () => this.getRoot(), remote: () => null,
      onError: (e) => toast(`This conversation could not be saved to your Teknik history: ${e.message || e}`, 'bad') });

    this.label = el('span', { class: 'ai-provider' });
    this.picker = el('select', { class: 'agent-sessions', 'aria-label': 'Conversation', onchange: () => this.pick(this.picker.value) });
    this.list = el('div', { class: 'ai-messages agent-log', 'aria-live': 'polite' });
    this.statusBox = el('div', { class: 'agent-status' });
    this.input = el('textarea', { class: 'ai-input', rows: '3', 'aria-label': 'Message' });
    this.sendBtn = el('button', { class: 'btn primary icon-btn', title: 'Send', 'aria-label': 'Send', onclick: () => (this.busy() ? this.stop() : this.send()) }, icon('send'));
    this.picker2 = permissionPicker({
      getMode: () => this.mode, setMode: (m) => this.setMode(m),
      canBypass: () => lsGet(LS.bypassOk) === '1', acceptBypass: () => lsSet(LS.bypassOk, '1'),
    });
    this.picker2.bindShortcut(this.input);
    this.plan = planBar({ onApprove: (m) => this.approvePlan(m) });
    this.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!this.busy()) this.send(); } });
    this.quoteBox = el('div', { class: 'ai-quotes', hidden: true });
    this.input.addEventListener('focus', () => this.activate());
    this.root = el('div', { class: 'agent-panel' },
      el('div', { class: 'panel-head' }, el('span', { class: 'panel-title', text: 'AI' }), this.label,
        el('button', { class: 'icon-btn ghost', title: 'New conversation', 'aria-label': 'New conversation', onclick: () => this.newSession() }, icon('plus')),
        el('button', { class: 'icon-btn ghost', title: 'AI settings', 'aria-label': 'AI settings', onclick: () => this.openSettings() }, icon('gear'))),
      el('div', { class: 'agent-bar' }, this.picker),
      this.statusBox, this.list,
      el('div', { class: 'ai-composer' }, this.plan.node, this.quoteBox, el('div', { class: 'ai-row' }, this.input, this.sendBtn), el('div', { class: 'ai-composer-bar' }, this.picker2.node)));
    host.append(this.root);
    // A session on a computer always uses the build agent: no Build and Ask switch there.
    // A session on a computer answers its own questions there (the Teknik plugin): no picker here.
    if (adapter.agent && adapter.agent.modes === false) { this.picker2.node.hidden = true; this.mode = 'ask'; this.remote = true; }
    this.setMode(this.mode, { save: false });
    this.refresh();
  }

  /* ---------- the workbench's hooks (same as AiPanel) ---------- */

  // Settings changed: new label, and a restart when the AI setup changed (ensure() compares).
  refresh() {
    if (this.simple) return this.simple.refresh();
    this.label.textContent = setupLabel(aiSetup(this.getSettings()));
    if (this.runner.status !== 'idle' || this.started) this.activate();
    else this.renderStatus();
    return undefined;
  }
  onReviewChange() { if (this.simple) this.simple.onReviewChange(); }
  // The permission mode this project folder remembers, else the default (Auto). The old Ask switch was Plan.
  savedMode() {
    const root = this.getRoot && this.getRoot();
    const own = root ? normalizeMode(lsGet(LS.perm(root))) : null;
    if (own) return own;
    if (lsGet(LS.mode) === 'ask') return 'plan';
    return normalizeMode(lsGet(LS.permDefault)) || DEFAULT_MODE;
  }
  // m: a permission mode (ask, edits, auto, plan, bypass); 'build' from older callers means the default.
  setMode(m, { save = true } = {}) {
    if (this.simple) return this.simple.setMode(m);
    const mode = normalizeMode(m) || (m === 'build' ? (normalizeMode(lsGet(LS.permDefault)) || DEFAULT_MODE) : null);
    if (!mode) return undefined;
    this.mode = this.remote ? 'ask' : mode;
    const root = this.getRoot && this.getRoot();
    if (save && root && !this.remote) { lsSet(LS.perm(root), this.mode); lsSet(LS.mode, null); }
    this.modeRoot = root;
    this.input.placeholder = this.mode === 'plan' ? 'Ask about the project: the agent reads and plans, it changes nothing yet' : 'Ask the agent to build, change, fix or run anything in this project';
    if (this.picker2) this.picker2.render();
    this.renderPlan();
    // Questions already waiting may be settled by the new mode.
    if (this.state) for (const p of this.state.items) if (p.kind === 'permission' && !p.decision) this.autoAnswer(p);
    return undefined;
  }
  // Another project folder was opened: its own mode.
  folderChanged() { if (!this.remote && this.getRoot() !== this.modeRoot) this.setMode(this.savedMode(), { save: false }); }

  // Answers an OpenCode permission request by the mode: allowed ones once at once, refused ones rejected, the rest
  // wait for the card. Never Bypass a password, card or payment (packages/permissions).
  autoAnswer(p) {
    if (this.remote || p.decision || p.auto || !this.client || !this.state || !this.state.sessionID) return;
    const v = explain(this.mode, { tool: p.action, resources: p.resources || [] }, { source: 'opencode', root: this.getRoot() });
    if (v.decision === 'ask') return;
    p.auto = { decision: v.decision, reason: v.reason, mode: this.mode };
    this.decide(p, v.decision === 'allow' ? 'once' : 'reject').catch(() => { p.auto = null; this.scheduleRender(); });
    this.scheduleRender();
  }

  // Plan: once the agent has answered, approve the plan and work on in the mode picked (Auto unless changed).
  renderPlan() {
    if (!this.plan) return;
    const answered = !!(this.state && this.state.items.some((i) => i.kind === 'text'));
    this.plan.show(this.mode === 'plan' && !this.remote && answered && !this.busy());
  }
  async approvePlan(m) {
    this.setMode(m);
    this.input.value = 'Go ahead with the plan.';
    await this.send();
  }
  clear() { return this.newSession(); }

  // The panel was opened (or the input focused): start the agent for this folder.
  async activate() {
    if (this.simple) return null;
    this.folderChanged();
    this.started = true;
    const client = await this.runner.ensure();
    if (client && client !== this.client) await this.attach(client);
    return client;
  }

  busy() { return !!(this.state && this.state.busy); }

  /* ---------- server and session ---------- */

  async attach(client) {
    this.client = client;
    if (this.events) this.events.abort();
    this.events = new AbortController();
    client.events({ signal: this.events.signal, onEvent: (ev) => this.onEvent(ev), onReconnect: () => this.reload() });
    await this.loadSessions();
    const want = lsGet(LS.session(this.getRoot()));
    if (want && this.sessions.some((s) => s.id === want)) await this.open(want);
    else this.show(emptyState(null));
  }

  async loadSessions() {
    const folder = this.getRoot();
    try { this.sessions = (await this.client.sessions()).filter((s) => !s.location || !s.location.directory || s.location.directory === folder); } catch { this.sessions = []; }
    this.renderPicker();
  }

  renderPicker() {
    const cur = this.state && this.state.sessionID;
    const opts = [el('option', { value: '', text: 'New conversation', selected: !cur })];
    for (const s of this.sessions) opts.push(el('option', { value: s.id, text: s.title || 'Untitled conversation', selected: s.id === cur }));
    this.picker.replaceChildren(...opts);
    this.picker.hidden = !this.client;
    this.notifySessions();
  }

  // The project's conversations for the sidebar: OpenCode's sessions in this folder, the open one marked.
  sessionList() {
    const cur = this.state && this.state.sessionID;
    const list = this.sessions.map((s) => ({ id: s.id, title: s.title || 'Untitled conversation', current: s.id === cur, busy: s.id === cur && this.busy() }));
    if (!cur) list.unshift({ id: '', title: 'New conversation', current: true, busy: false });
    return list;
  }
  title() {
    const cur = this.state && this.state.sessionID;
    const s = cur && this.sessions.find((x) => x.id === cur);
    return (this.state && this.state.title) || (s && s.title) || (cur ? 'Untitled conversation' : 'New conversation');
  }
  notifySessions() { if (this.project.onSessions) this.project.onSessions(this.sessionList(), this.title()); }

  // Ctrl+L in the editor: the selection, quoted into the next message ("schedule.ts, lines 14 to 17").
  quote(q) {
    if (!q || !q.text) return;
    this.quotes = this.quotes.filter((x) => !(x.file === q.file && x.from === q.from && x.to === q.to));
    this.quotes.push(q);
    this.renderQuotes();
    this.input.focus();
  }
  renderQuotes() {
    this.quoteBox.hidden = !this.quotes.length;
    this.quoteBox.replaceChildren(...this.quotes.map((q, i) => el('span', { class: 'ai-quote-chip', title: q.text.slice(0, 400) }, icon('spark'),
      el('span', { text: `${q.file} ${q.from === q.to ? q.from : `${q.from} to ${q.to}`}` }),
      el('button', { type: 'button', class: 'ai-quote-x', 'aria-label': `Remove ${q.file} from the message`, onclick: () => { this.quotes.splice(i, 1); this.renderQuotes(); } }, icon('x')))));
  }
  // Questions the agent is waiting on, for Waiting for you.
  pendingApprovals() {
    if (!this.state) return [];
    return this.state.items.filter((p) => p.kind === 'permission' && !p.decision && !p.auto).map((p) => ({
      id: p.id, question: this.permissionText(p), resources: p.resources || [], where: `In ${this.title()}`,
      decide: (d) => this.decide(p, d === 'refuse' ? 'reject' : d),
    }));
  }

  async pick(id) { if (!id) return this.newSession(); return this.open(id); }

  async open(id) {
    if (!this.client) return;
    try {
      const meta = this.sessions.find((s) => s.id === id);
      let st;
      if (this.client.state) st = await this.client.state(id); // a live session on a computer: its events so far
      else {
        st = fromMessages(id, await this.client.messages(id));
        for (const p of await this.client.permissions(id).catch(() => [])) applyEvent(st, { type: 'permission.asked', data: p });
        st.busy = !!(meta && meta.time && meta.time.busy && (!meta.time.idle || meta.time.busy > meta.time.idle));
      }
      st.title = meta && meta.title;
      for (const it of st.items) if (it.kind === 'tool') this.done.add(it.id);
      this.show(st);
      for (const p of st.items) if (p.kind === 'permission' && !p.decision) this.autoAnswer(p);
      lsSet(LS.session(this.getRoot()), id);
      this.bindHistory(id);
    } catch (e) { toast(`Could not open that conversation: ${e.message || e}`, 'bad'); }
  }

  async newSession() {
    if (this.simple) return this.simple.clear();
    if (this.busy()) await this.stop();
    lsSet(LS.session(this.getRoot()), null);
    this.show(emptyState(null));
    this.history.reset();
    return undefined;
  }

  // Events can be missed while the stream reconnects: read the session again.
  async reload() { if (this.state && this.state.sessionID) await this.open(this.state.sessionID); }

  show(st) {
    this.state = st;
    this.nodes.clear();
    this.list.replaceChildren();
    for (const t of this.polls.values()) clearInterval(t);
    this.polls.clear();
    this.renderPicker();
    this.render();
    this.renderPlan();
    if (this.project.onPending) this.project.onPending();
  }

  onEvent(ev) {
    // Before the first message there is no session yet, so nothing to follow.
    if (!this.state || !this.state.sessionID) return;
    const wasBusy = this.state.busy;
    if (!applyEvent(this.state, ev)) return;
    if (ev.type === 'session.renamed') { const s = this.sessions.find((x) => x.id === this.state.sessionID); if (s) { s.title = this.state.title; this.renderPicker(); } }
    this.scheduleRender();
    if (wasBusy !== this.state.busy) this.notifySessions();
    if (ev.type === 'permission.asked') { const p = this.state.items.find((i) => i.kind === 'permission' && i.id === (ev.data && ev.data.id)); if (p) this.autoAnswer(p); }
    if (ev.type === 'permission.asked' || ev.type === 'permission.replied') { if (this.project.onPending) this.project.onPending(); }
    if (wasBusy && !this.state.busy) this.turnEnded();
    if (wasBusy !== this.state.busy) this.renderPlan();
  }

  scheduleRender() {
    if (this.raf) return;
    const run = () => { this.raf = null; this.render(); };
    this.raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : setTimeout(run, 16);
  }

  /* ---------- sending ---------- */

  async send() {
    const typed = this.input.value.trim(); if (!typed) return;
    const text = this.quotes.length ? `${this.quotes.map(quoteText).join('\n\n')}\n\n${typed}` : typed;
    if (!aiSetup(this.getSettings())) { this.openSettings(); return; }
    if (!this.getRoot()) { toast('Open a folder first', 'bad'); return; }
    const client = await this.activate();
    if (!client) { toast(this.runner.status === 'missing' ? 'Install OpenCode first (see above)' : 'The coding agent is not running', 'bad'); return; }
    const agent = AGENTS[this.mode];
    try {
      if (!this.state.sessionID) {
        const s = await client.createSession({ agent });
        this.state.sessionID = s.id; this.state.agent = agent;
        this.sessions.unshift({ id: s.id, title: null, location: s.location });
        lsSet(LS.session(this.getRoot()), s.id);
        this.bindHistory(s.id);
        this.renderPicker();
      } else if (this.state.agent !== agent) {
        await client.switchAgent(this.state.sessionID, agent);
        this.state.agent = agent;
      }
      this.input.value = ''; this.quotes = []; this.renderQuotes();
      this.state.busy = true; this.render();
      await client.prompt(this.state.sessionID, text);
    } catch (e) {
      this.state.busy = false;
      if (e && e.cancelled) { this.render(); return; } // the person said no to starting a session
      this.state.items.push({ kind: 'error', id: `send${Date.now()}`, text: `Could not send: ${e.message || e}` });
      this.render();
    }
  }

  async stop() {
    if (!this.client || !this.state || !this.state.sessionID) return;
    try { await this.client.interrupt(this.state.sessionID); } catch (e) { toast(e.message || String(e), 'bad'); }
  }

  async decide(item, decision) {
    try { await this.client.reply(this.state.sessionID, item.id, decision); }
    catch (e) { toast(`Could not answer: ${e.message || e}`, 'bad'); throw e; }
  }

  turnEnded() {
    this.saveHistory();
    this.onFilesChanged(); // commands may have added or removed files
    this.loadSessions();
  }

  /* ---------- history (Teknik's chat list) ---------- */

  historyTarget() {
    if (this.adapter.agent && this.adapter.agent.mirrors) return null; // saved by the Teknik plugin where the agent runs
    const ai = this.getSettings().ai;
    if (ai.mode === 'core') {
      const key = coreSession.keyFor(ai.coreUrl);
      return key ? { mode: 'core', core: normCore(ai.coreUrl), key, model: ai.coreModel || 'coder' } : null;
    }
    const own = providerFrom(ai);
    return own.provider && own.modelRef ? { mode: 'own', modelRef: own.modelRef } : null;
  }

  // One Teknik conversation per OpenCode session; how much of it is saved is remembered too.
  bindHistory(sessionID) {
    this.history.reset();
    let m = null; try { m = JSON.parse(lsGet(LS.conv(sessionID)) || 'null'); } catch { m = null; }
    if (!m || !m.id) { m = { id: newConversationId(), saved: 0 }; lsSet(LS.conv(sessionID), JSON.stringify(m)); }
    this.history.id = m.id; this.history.saved = m.saved || 0; this.historySession = sessionID;
  }

  saveHistory() {
    const sid = this.state && this.state.sessionID; if (!sid || sid !== this.historySession) return;
    const msgs = historyMessages(this.state);
    // One save at a time, so a quick follow-up never saves the same messages twice.
    this.historyChain = (this.historyChain || Promise.resolve()).then(() => this.history.sync(msgs))
      .then(() => { lsSet(LS.conv(sid), JSON.stringify({ id: this.history.id, saved: this.history.saved })); }).catch(() => {});
  }

  /* ---------- files the agent changed ---------- */

  absPath(file) {
    if (/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(file)) return file;
    const root = this.getRoot() || '';
    const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
    return `${root.replace(/[\\/]+$/, '')}${sep}${file.replace(/^\.[\\/]/, '').replace(/[\\/]/g, sep)}`;
  }

  async filesChanged(tool) {
    const diffs = toolDiffs(tool);
    for (const f of changedFiles(tool)) {
      const abs = this.absPath(f);
      const tab = this.editor.tabs.find((t) => t.path === abs);
      let after = null;
      try { after = await this.adapter.readFile(abs); } catch { after = null; }
      // RD3: what the file was before, so the editor can mark the change and offer Keep or Undo, naming this
      // conversation. From the open tab when it has no edits of its own, else by undoing OpenCode's patch.
      const d = diffs.find((x) => x.file && this.absPath(x.file) === abs) || diffs[0];
      let before = null;
      if (tab && !this.editor.isDirty(tab.path === this.editor.active ? { ...tab, state: this.editor.view.state } : tab)) before = tab.saved;
      else if (tool.name === 'write') before = '';
      else if (after !== null && d && d.patch) before = beforeFromPatch(after, d.patch);
      if (after !== null && before !== null && before !== after && this.project.onAgentChange) {
        this.project.onAgentChange({ path: abs, before, created: tool.name === 'write' && before === '', title: this.title(), sessionID: this.state && this.state.sessionID });
      }
      if (!tab) continue;
      const cur = tab.path === this.editor.active ? { ...tab, state: this.editor.view.state } : tab;
      if (this.editor.isDirty(cur)) { toast(`${relPath(this.getRoot(), abs)} was changed by the agent; your unsaved edits are still in the editor`, 'bad'); continue; }
      if (after !== null) this.editor.externalWrite(abs, after);
      if (this.project.afterExternalWrite) this.project.afterExternalWrite(abs);
    }
    this.onFilesChanged();
  }

  /* ---------- rendering ---------- */

  renderStatus() {
    const r = this.runner; const box = this.statusBox;
    this.label.textContent = setupLabel(aiSetup(this.getSettings()));
    const busy = this.busy();
    this.sendBtn.replaceChildren(icon(busy ? 'stop' : 'send'));
    this.sendBtn.title = busy ? 'Stop' : 'Send'; this.sendBtn.setAttribute('aria-label', busy ? 'Stop' : 'Send');
    const simpleLink = () => el('button', { class: 'btn small ghost', text: 'Use the simple assistant', onclick: () => this.useSimple() });
    let body = null;
    if (!aiSetup(this.getSettings())) {
      body = el('div', { class: 'ai-empty' }, el('p', { text: 'Connect your own AI (OpenAI, Anthropic, OpenRouter, Ollama, llama.cpp, LM Studio) or a Teknik Core to use the coding agent.' }),
        el('button', { class: 'btn primary', text: 'Set up AI', onclick: () => this.openSettings() }));
    } else if (r.status === 'missing' || r.status === 'installing') {
      const p = r.plan || {};
      const size = mb(p.size); const disk = mb(p.unpacked);
      const what = size ? `It downloads ${size}${disk ? ` (${disk} on disk)` : ''} from the npm registry.` : p.error ? `Its size could not be checked: ${p.error}` : 'Checking the download size.';
      const bar = r.status === 'installing' ? el('div', { class: 'agent-progress', role: 'progressbar', 'aria-label': 'Downloading OpenCode',
        'aria-valuemin': '0', 'aria-valuemax': String((r.progress && r.progress.total) || 100), 'aria-valuenow': String((r.progress && r.progress.done) || 0) },
      el('span', { style: `width:${r.progress && r.progress.total ? Math.min(100, Math.round((r.progress.done / r.progress.total) * 100)) : 5}%` })) : null;
      body = el('div', { class: 'agent-card setup' },
        el('strong', { text: 'Install the coding agent' }),
        el('p', { text: `The agent uses OpenCode ${OPENCODE_VERSION}, the same engine as the teknik code command, so it can read and change files and run commands in this folder. ${what}` }),
        r.error ? el('p', { class: 'bad', text: r.error }) : null,
        bar,
        el('div', { class: 'agent-actions' },
          el('button', { class: 'btn primary small', text: r.status === 'installing' ? 'Installing' : 'Install OpenCode', disabled: r.status === 'installing', onclick: () => this.install() }),
          r.status === 'installing' ? null : simpleLink()));
    } else if (r.status === 'starting') {
      body = el('div', { class: 'agent-note', text: 'Starting the coding agent' });
    } else if (r.status === 'error') {
      body = el('div', { class: 'agent-card bad' }, el('strong', { text: 'The coding agent is not running' }), el('p', { text: r.error || '' }),
        r.log ? el('details', {}, el('summary', { text: 'Details' }), el('pre', { text: r.log })) : null,
        el('div', { class: 'agent-actions' }, el('button', { class: 'btn small primary', text: 'Try again', onclick: () => this.activate() }), simpleLink()));
    }
    box.replaceChildren(...(body ? [body] : []));
    box.hidden = !body;
    this.picker.hidden = !this.client;
  }

  async install() { const client = await this.runner.install(); if (client) await this.attach(client); }

  useSimple() {
    if (this.simple || !this.makeSimple) return;
    this.root.hidden = true;
    this.simple = this.makeSimple();
    this.input = this.simple.input;
  }

  render() {
    this.renderStatus();
    const st = this.state; if (!st) return;
    const atBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 40;
    if (!st.items.length && !this.list.querySelector('.agent-hint')) {
      this.list.replaceChildren(el('div', { class: 'agent-hint' },
        el('p', { text: 'The agent works in this folder: it reads and edits files, creates new ones and runs commands. The mode below says when it asks you first.' }),
        el('p', { text: 'Try: "add a test for the login page and run it".' })));
    } else if (st.items.length) this.list.querySelector('.agent-hint')?.remove();
    for (const it of st.items) {
      const sig = this.sig(it);
      const have = this.nodes.get(it.kind + it.id);
      if (have && have.sig === sig) continue;
      const node = this.renderItem(it);
      if (have) have.node.replaceWith(node); else this.list.append(node);
      this.nodes.set(it.kind + it.id, { node, sig });
      if (it.kind === 'tool') this.afterTool(it);
    }
    if (atBottom) this.list.scrollTop = this.list.scrollHeight;
  }

  sig(it) {
    if (it.kind === 'form') return it.state;
    if (it.kind === 'tool') return `${it.status}|${this.waitingOn(it) ? 1 : 0}|${it.input ? JSON.stringify(it.input).length : 0}|${(it.live || '').length}|${it.output.length}|${it.shellRunning ? 1 : 0}|${it.open ? 1 : 0}`;
    if (it.kind === 'permission') return `${it.decision}|${it.auto ? it.auto.decision : ''}`;
    return `${(it.text || '').length}|${it.done ? 1 : 0}`;
  }

  waitingOn(it) { return this.state.items.some((p) => p.kind === 'permission' && p.callID === it.id && !p.decision); }

  afterTool(it) {
    if (describeTool(it).kind === 'shell' && (it.status === 'ok' || it.status === 'error') && !this.ranShown?.has(it.id)) {
      (this.ranShown || (this.ranShown = new Set())).add(it.id);
      if (this.project.aiTerminal) this.project.aiTerminal({ id: it.id, command: describeTool(it).target, output: it.output || it.live || '', exit: it.exit, title: this.title() });
    }
    if (it.status === 'ok' && !this.done.has(it.id)) { this.done.add(it.id); if (changedFiles(it).length) this.filesChanged(it); }
    if (it.shellID && it.shellRunning && !this.polls.has(it.id)) this.pollShell(it);
  }

  // A running command's output, read as it comes (GET /api/shell/:id/output).
  pollShell(it) {
    let cursor = 0; let busy = false;
    const t = setInterval(async () => {
      if (busy) return; busy = true;
      try {
        const o = await this.client.shellOutput(it.shellID, cursor);
        if (o && o.output) { it.live = (it.live || '') + o.output; cursor = o.cursor; this.scheduleRender(); }
      } catch { /* finished and removed */ }
      busy = false;
      if (!it.shellRunning) { clearInterval(t); this.polls.delete(it.id); }
    }, 400);
    this.polls.set(it.id, t);
  }

  renderItem(it) {
    switch (it.kind) {
      case 'user': {
        // A message with a quoted selection (Ctrl+L): the quote's file and lines on top, a link to them.
        const q = splitQuote(it.text || '');
        if (!q) return el('div', { class: 'ai-msg user', text: it.text });
        return el('div', { class: 'ai-msg user quoted' },
          el('button', { type: 'button', class: 'ai-quote-head', title: `Open ${q.file} at line ${q.from}`, onclick: () => this.openAt(q.file, q.from) }, icon('spark'), el('span', { text: `${q.file}, ${q.from === q.to ? `line ${q.from}` : `lines ${q.from} to ${q.to}`}` })),
          el('span', { class: 'ai-quote-text', text: q.rest }));
      }
      case 'text': {
        const b = el('div', { class: `ai-msg assistant${it.done ? '' : ' streaming'}` });
        b.innerHTML = DOMPurify.sanitize(marked.parse(it.text || ''));
        return b;
      }
      case 'reasoning': return el('details', { class: 'agent-reasoning' }, el('summary', { text: it.done ? 'Thought it over' : 'Thinking' }), el('div', { text: it.text }));
      case 'tool': return this.renderTool(it);
      case 'permission': return this.renderPermission(it);
      case 'form': return this.renderForm(it);
      case 'error': return el('div', { class: 'agent-card bad', role: 'alert', text: it.text });
      default: return el('div');
    }
  }

  renderTool(it) {
    const d = describeTool(it);
    const root = this.getRoot();
    const target = d.kind === 'shell' ? d.target : relPath(root, d.target);
    const asking = this.waitingOn(it);
    const state = it.status === 'ok' ? '' : it.status === 'error' ? (it.error || 'failed') : asking ? 'waiting for your answer' : 'working';
    const card = el('div', { class: `agent-tool ${d.kind} ${it.status}`, dataset: { tool: it.name || '' } });
    // RD3: the card links to what it touched: a file opens in the editor beside the conversation, a command in
    // the AI terminal.
    const fileTool = d.kind !== 'shell' && d.kind !== 'search' && d.kind !== 'web' && !!d.target;
    const targetEl = !target ? null : fileTool
      ? el('button', { type: 'button', class: 'agent-tool-target agent-link', text: target, title: `Open ${target} in Code`, onclick: () => this.openFile(this.absPath(d.target), { beside: true }) })
      : el('code', { class: 'agent-tool-target', text: target, title: target });
    const head = el('div', { class: 'agent-tool-head' },
      el('span', { class: 'agent-tool-verb', text: d.verb }),
      targetEl,
      state ? el('span', { class: `agent-tool-state ${it.status}`, text: state }) : null);
    if (d.kind === 'shell' && (it.status === 'ok' || it.status === 'error') && this.project.showAiTerminal) {
      head.append(el('button', { type: 'button', class: 'agent-go', title: 'Show it in the AI terminal', onclick: () => this.project.showAiTerminal(it.id) }, 'In the AI terminal', icon('chevron')));
    }
    card.append(head);
    if (d.kind === 'write' || d.kind === 'edit') {
      const diffs = it.status === 'ok' || it.name === 'write' ? toolDiffs(it) : [];
      for (const f of diffs) {
        const rel = relPath(root, this.absPath(f.file || ''));
        head.append(el('span', { class: 'agent-stats' }, f.status === 'added' ? el('span', { class: 'prop-new', text: 'new' }) : null,
          el('span', { class: 'add', text: `+${f.additions}` }), ' ', el('span', { class: 'del', text: `-${f.deletions}` })));
        const lines = it.open ? f.lines : f.lines.slice(0, DIFF_LINES);
        card.append(el('pre', { class: 'agent-diff', 'aria-label': `Changes to ${rel}` }, ...lines.map((l) => el('div', { class: `dl ${l.type}`, text: `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : l.type === 'hunk' ? '' : ' '}${l.text}` }))));
        const actions = el('div', { class: 'agent-actions' });
        if (f.lines.length > DIFF_LINES && !it.open) actions.append(el('button', { class: 'btn small ghost', text: `Show all ${f.lines.length} lines`, onclick: () => { it.open = true; this.render(); } }));
        if (it.status === 'ok') actions.append(el('button', { class: 'btn small agent-open-beside', text: 'Open in Code', title: 'Open the file in Code, with the change marked', onclick: () => this.openFile(this.absPath(f.file), { beside: true }) }));
        if (actions.childElementCount) card.append(actions);
      }
    } else if (d.kind === 'shell') {
      const out = it.status === 'ok' || it.status === 'error' ? (it.output || it.live || '') : (it.live || '');
      if (out || it.status !== 'pending') card.append(el('pre', { class: 'agent-output', 'aria-label': 'Command output', text: out.length > 20000 ? `...${out.slice(-20000)}` : out }));
      if (typeof it.exit === 'number' && it.exit !== 0) card.append(el('div', { class: 'agent-exit', text: `Exited with code ${it.exit}` }));
    } else if (it.status === 'error' && it.output) {
      card.append(el('pre', { class: 'agent-output', text: it.output.slice(0, 4000) }));
    }
    return card;
  }

  permissionText(it) {
    return it.action === 'shell' ? 'The agent wants to run a command' : it.action === 'edit' ? 'The agent wants to change a file'
      : it.action === 'external_directory' ? 'The agent wants to use a folder outside this project' : `The agent wants to use ${it.action}`;
  }

  // The one approval card (app/js/approval-card.js): Allow once (Enter), Always allow here, Refuse (Esc).
  renderPermission(it) {
    const what = this.permissionText(it);
    if (it.auto) {
      const label = MODE_INFO[it.auto.mode] ? MODE_INFO[it.auto.mode].label : it.auto.mode;
      const reason = it.auto.reason && it.auto.reason !== it.auto.mode && it.auto.reason !== label ? `: ${it.auto.reason}` : '';
      const note = `${it.auto.decision === 'allow' ? 'Allowed' : 'Refused'} by ${label}${reason}`;
      return el('div', { class: `agent-card permission answered auto ${it.auto.decision}`, role: 'note', 'aria-label': what, 'data-auto': it.auto.decision },
        el('span', { class: 'agent-auto-what', text: what }), ...(it.resources || []).slice(0, 3).map((r) => el('code', { class: 'agent-resource', text: r })), el('span', { class: 'agent-decision', text: note }));
    }
    const always = it.save && it.save.length ? `Always allow ${it.save.join(', ')} in this project` : 'Always allow this in this project';
    const card = approvalCard({
      question: what, resources: it.resources || [], alwaysTitle: always,
      onDecide: async (d) => { await this.decide(it, d === 'refuse' ? 'reject' : d); return false; },
    });
    for (const c of card.node.querySelectorAll('.ap-code')) c.classList.add('agent-resource');
    if (it.decision) card.settle({ once: 'Allowed once', always: 'Always allowed here', reject: 'Refused', expired: 'Not answered' }[it.decision] || 'Answered');
    const box = el('div', { class: `agent-card permission${it.decision ? ' answered' : ''}`, role: 'group', 'aria-label': what }, card.node);
    if (!it.decision) setTimeout(() => { if (box.isConnected && !this.input.matches(':focus')) card.buttons.once.focus({ preventScroll: true }); }, 0);
    return box;
  }

  // A file and line from a quote: open it beside the conversation.
  openAt(file, line) { this.openFile(this.absPath(file), { beside: true, line }); }

  renderForm(it) {
    const card = el('div', { class: 'agent-card form' }, el('strong', { text: it.title || 'The agent has a question' }));
    if (it.state !== 'pending') { card.append(el('span', { class: 'agent-decision', text: it.state === 'answered' ? 'Answered' : 'Skipped' })); return card; }
    const inputs = [];
    for (const f of it.fields || []) {
      const label = f.title || f.key; const hint = f.description ? el('span', { class: 'field-hint', text: f.description }) : null;
      if (f.type === 'boolean') { const c = el('input', { type: 'checkbox' }); inputs.push([f, () => c.checked]); card.append(el('label', { class: 'agent-field check' }, c, ` ${label}`, hint)); }
      else if (f.type === 'multiselect') {
        const boxes = (f.options || []).map((o) => { const c = el('input', { type: 'checkbox', value: o.value }); return [c, el('label', { class: 'agent-field check' }, c, ` ${o.label}`)]; });
        inputs.push([f, () => boxes.filter(([c]) => c.checked).map(([c]) => c.value)]);
        card.append(el('div', { class: 'agent-field' }, el('span', { text: label }), ...boxes.map(([, l]) => l), hint));
      } else if (f.type === 'external') card.append(el('p', { text: `${label}: ${f.url}` }));
      else {
        const i = el('input', { type: f.type === 'string' ? 'text' : 'number', placeholder: f.placeholder || '' });
        inputs.push([f, () => (f.type === 'string' ? i.value : Number(i.value))]);
        card.append(el('label', { class: 'agent-field' }, el('span', { text: label }), i, hint));
      }
    }
    card.append(el('div', { class: 'agent-actions' },
      el('button', { class: 'btn small primary', text: 'Answer', onclick: () => {
        const answer = {}; for (const [f, get] of inputs) { const v = get(); if (v !== '' && !(typeof v === 'number' && Number.isNaN(v))) answer[f.key] = v; }
        this.client.formReply(this.state.sessionID, it.id, answer).catch((e) => toast(e.message || String(e), 'bad'));
      } }),
      el('button', { class: 'btn small', text: 'Skip', onclick: () => this.client.formCancel(this.state.sessionID, it.id).catch((e) => toast(e.message || String(e), 'bad')) })));
    return card;
  }
}
