// Settings dialog: general, permissions, memory, schedules, API keys, install, account.
import { setTheme, themeChoice } from './shell.js';
import { api, backendKind, localData } from './api.js';
import { el, ICONS, copyText } from './render.js';
import * as localCfg from './local/config.js';
import { providerForm } from './local/provider-form.js';
import { toolsPanel } from './tools-panel.js';
import { securityPanel, scopePicker, scopeText } from './security.js';
import { connectionsPanel } from './connections.js';
import { auditPanel } from './audit.js';
import { enginesPanel } from './engines.js';
import { cloudPanel, backupsPanel } from './cloud-panel.js';
import { pendingLinksSection } from './link.js';
import { nativeOs, desktopPanel } from './native-os.js';

// This Core's own address, as the browser sees it (install commands and API base URLs use it).
const ORIGIN = location.origin;

function cmdBox(text) {
  const b = el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Copy command', title: 'Copy', html: ICONS.copy });
  b.addEventListener('click', async () => { await copyText(text); b.innerHTML = ICONS.check; setTimeout(() => { b.innerHTML = ICONS.copy; }, 1500); });
  return el('div', { class: 'cmd' }, el('code', { text }), b);
}

function fmtDate(s) {
  if (!s) return 'never';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function toggle(checked, onChange, label) {
  const input = el('input', { type: 'checkbox', 'aria-label': label });
  input.checked = !!checked;
  input.addEventListener('change', () => onChange(input.checked, input));
  return el('label', { class: 'switch' }, input, el('span'));
}

export class Settings {
  constructor({ dialog, toast, getStatus, onLogout, onSettingsChanged, openConversation, onLocalChanged, onUseCore, coreAvailable }) {
    this.dialog = dialog; this.toast = toast; this.getStatus = getStatus; this.onLogout = onLogout;
    this.onSettingsChanged = onSettingsChanged; this.openConversation = openConversation;
    this.onLocalChanged = onLocalChanged || (() => {}); this.onUseCore = onUseCore || (() => {}); this.coreAvailable = coreAvailable || (() => false);
    this.panels = dialog.querySelector('#settings-panels');
    this.tabs = [...dialog.querySelectorAll('[role="tab"]')];
    // Settings > Desktop exists only in the desktop app (native-os.js).
    this.tabs.forEach((t) => { if (t.hasAttribute('data-desktop-only')) t.hidden = !nativeOs(); });
    this.tabs.forEach((t) => t.addEventListener('click', () => this.show(t.dataset.tab)));
    dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
    this.settings = null;
  }

  open(tab = 'general') { if (!this.dialog.open) this.dialog.showModal(); this.show(tab); }

  get local() { return backendKind() === 'local'; }

  show(tab) {
    const allowed = (t) => (this.local ? !t.hasAttribute('data-core-only') : !t.hasAttribute('data-local-only')) && (!t.hasAttribute('data-desktop-only') || !!nativeOs());
    const want = this.tabs.find((t) => t.dataset.tab === tab);
    if (!want || !allowed(want)) tab = 'general';
    this.tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === tab)));
    const sel = this.tabs.find((t) => t.dataset.tab === tab);
    if (sel) sel.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.panels.replaceChildren(el('div', { class: 'panel' }, el('p', { class: 'muted', text: 'Loading' })));
    this.panels.scrollTop = 0;
    const fn = this[`panel_${tab}`];
    Promise.resolve(fn.call(this)).then((node) => { if (node) this.panels.replaceChildren(node); })
      .catch((e) => this.panels.replaceChildren(el('div', { class: 'panel' }, el('div', { class: 'notice', text: e.message }))));
  }

  async loadSettings() { this.settings = await api.get('/api/settings'); return this.settings; }

  async save(patch) {
    this.settings = await api.patch('/api/settings', patch);
    if (this.onSettingsChanged) this.onSettingsChanged(this.settings);
    return this.settings;
  }

  async panel_general() {
    const s = await this.loadSettings();
    const status = this.getStatus();
    const ta = el('textarea', { id: 'set-instructions', placeholder: 'For example: I use Arch Linux. Keep answers short. Explain code changes step by step.' });
    ta.value = s.instructions || '';
    const sel = el('select', { id: 'set-default-model' });
    for (const m of ((status && status.models) || [{ id: 'main', label: 'Main', available: true }]).filter((x) => !x.deprecated)) {
      const label = m.group ? `${m.group}: ${m.label || m.id}` : (m.label || m.id);
      const o = el('option', { value: m.id, text: label + (m.available ? '' : ' (offline)') });
      sel.append(o);
    }
    if (s.default_model && ![...sel.options].some((o) => o.value === s.default_model)) sel.append(el('option', { value: s.default_model, text: s.default_model }));
    sel.value = s.default_model || 'main';
    // Chat history policy (Core only): newest messages word for word, older ones summarized or left out.
    const h = s.history || { recent: 0, summarize: false };
    const recent = el('input', { class: 'input', type: 'number', min: '0', id: 'set-history-recent', value: String(h.recent || 0) });
    let summarizeOn = !!h.summarize;
    const summarize = toggle(summarizeOn, (v) => { summarizeOn = v; }, 'Summarize older messages');
    const note = el('span', { class: 'saved-note', hidden: true, text: 'Saved' });
    const saveBtn = el('button', { type: 'button', class: 'btn btn-primary', text: 'Save' });
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      try { await this.save({ instructions: ta.value, default_model: sel.value, ...(this.local ? {} : { history: { recent: Number(recent.value) || 0, summarize: summarizeOn } }) }); note.hidden = false; setTimeout(() => { note.hidden = true; }, 2000); }
      catch (e) { this.toast(e.message, 'error'); } finally { saveBtn.disabled = false; }
    });
    return el('div', { class: 'panel' },
      el('h3', { text: 'General' }),
      el('p', { class: 'lead', text: this.local ? 'These apply to every chat in this browser.' : 'These apply to every conversation in every Teknik app.' }),
      el('label', { class: 'field' }, el('span', { text: 'Custom instructions' }), ta,
        el('span', { class: 'hint', text: 'Teknik reads these before every reply, along with everything in Memory.' })),
      el('label', { class: 'field' }, el('span', { text: 'Default model' }), sel),
      this.local ? null : el('label', { class: 'field' }, el('span', { text: 'Chat history: newest messages sent word for word (0 = all)' }), recent,
        el('span', { class: 'hint', text: 'Long chats stay fast and fit the model. Tool approvals are always sent word for word.' })),
      this.local ? null : el('div', { class: 'field' }, el('div', { class: 'row' }, summarize, el('span', { text: 'Summarize older messages with the Quick model instead of leaving them out' }))),
      el('div', { class: 'panel-actions' }, saveBtn, note),
      appearanceFields());
  }

  // MCP servers and plugins (Phase 4). Lives in tools-panel.js.
  async panel_tools() { return toolsPanel({ toast: this.toast, getStatus: this.getStatus }); }

  async panel_permissions() {
    const s = await this.loadSettings();
    const auto = new Set(s.auto_approve || []);
    const row = (tool, title, desc) => el('div', { class: 'toggle-row' },
      el('div', { class: 'row-main' }, el('b', { text: title }), el('small', { text: desc })),
      toggle(auto.has(tool), async (on, input) => {
        if (on) auto.add(tool); else auto.delete(tool);
        try { await this.save({ auto_approve: [...auto] }); this.toast(on ? `${title} now runs without asking` : `${title} will ask first`); }
        catch (e) { input.checked = !on; if (on) auto.delete(tool); else auto.add(tool); this.toast(e.message, 'error'); }
      }, title));
    const status = this.getStatus();
    const node = status && status.nodes && status.nodes[0];
    const sandbox = node && node.capabilities ? node.capabilities.sandbox : null;
    // Approvals answered "always" on one computer (pc_shell@vps): listed so they can be taken back.
    const perComputer = [...auto].filter((x) => x.includes('@')).sort();
    const perRows = perComputer.map((entry) => {
      const [tool, pc] = entry.split('@');
      const title = `${tool === 'pc_shell' ? 'Run commands' : 'Write files'} on ${pc}`;
      return row(entry, title, `Always allowed on ${pc} only.`);
    });
    return el('div', { class: 'panel' },
      el('h3', { text: 'Permissions' }),
      el('p', { class: 'lead', text: 'In Hands-on mode Teknik can use your computer through Teknik Core on it. Reading files never asks. Running commands and writing files ask first unless you turn on auto-approve.' }),
      this.local ? null : await this.defaultComputerRow(s),
      this.local ? null : this.shareModelsRow(s),
      row('pc_shell', 'Run commands', 'Shell commands in your Teknik workspace folder, on every computer.'),
      row('pc_write_file', 'Write files', 'Create or overwrite files in your Teknik workspace folder, on every computer.'),
      ...perRows,
      el('div', { class: 'notice soft', text: sandbox === 'bwrap'
        ? 'Your computer runs commands in a sandbox: the rest of your system is read-only and only the workspace folder can change.'
        : (node ? 'Your computer has no sandbox installed, so commands run as your user. Keep auto-approve off.' : 'Your computer is offline. These settings apply when it connects.') }));
  }

  // Default computer for Hands-on (contracts section 31): the owner's computers from /api/computers. A chat can pick
  // another one in its banner. Not shown when the list is not available (another user, an older Core).
  async defaultComputerRow(s) {
    const r = await api.get('/api/computers').catch(() => null);
    this.ownsComputers = !!(r && Array.isArray(r.data));
    if (!r || !Array.isArray(r.data)) return null;
    const sel = el('select', { id: 'set-default-computer', 'aria-label': 'Default computer for Hands-on' },
      el('option', { value: '', text: r.data.length > 1 ? 'None: ask in each chat' : 'None' }),
      ...r.data.map((c) => el('option', { value: c.name, text: c.online ? (c.tools ? c.name : `${c.name} (computer tools off)`) : `${c.name} (offline)` })));
    sel.value = r.default || s.default_computer || '';
    sel.addEventListener('change', async () => {
      const prev = r.default || '';
      try { await this.save({ default_computer: sel.value || null }); r.default = sel.value || null; this.toast(sel.value ? `Hands-on uses ${sel.value} unless a chat picks another` : 'No default computer'); }
      catch (e) { sel.value = prev; this.toast(e.message, 'error'); }
    });
    return el('label', { class: 'field' }, el('span', { text: 'Default computer for Hands-on' }), sel,
      el('span', { class: 'hint', text: r.data.length ? 'Each chat can pick another one in its Hands-on banner. Hands-on never switches to another computer by itself.' : 'No computer is joined to this Core yet.' }));
  }

  // Model serving (contracts section 31): the owner's computers serve their models to every user of this Core unless
  // the owner turns this off. Owner only (shown when /api/computers answered); other users' computers serve only them.
  shareModelsRow(s) {
    if (!this.ownsComputers) return null;
    return el('div', { class: 'row' },
      el('div', { class: 'row-main' }, el('b', { text: 'Share my computers\' models' }),
        el('small', { text: 'Everyone who uses this Core can chat with the models on your computers. Computers that other people join serve only them.' })),
      toggle(s.share_computer_models !== false, async (on, input) => {
        try { await this.save({ share_computer_models: on }); s.share_computer_models = on; this.toast(on ? 'Everyone on this Core can use your computers\' models' : 'Only you can use your computers\' models'); }
        catch (e) { input.checked = !on; this.toast(e.message, 'error'); }
      }, 'Share my computers\' models'));
  }

  async panel_memory() {
    const list = el('div', { class: 'row-list' });
    const load = async () => {
      const r = await api.get('/api/memories');
      list.replaceChildren();
      if (!r.data.length) { list.append(el('div', { class: 'empty-row', text: 'Nothing saved yet. Tell Teknik "remember that..." in any chat, or add something here.' })); return; }
      for (const m of r.data) {
        const del = el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Delete memory', title: 'Delete', html: ICONS.trash });
        del.addEventListener('click', async () => {
          try { await api.del(`/api/memories/${m.id}`); await load(); } catch (e) { this.toast(e.message, 'error'); }
        });
        const edit = el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Edit memory', title: 'Edit', html: ICONS.edit || ICONS.pencil || 'Edit' });
        edit.addEventListener('click', async () => {
          const t = prompt('Change this memory', m.text);
          if (!t || !t.trim() || t === m.text) return;
          try { await api.patch(`/api/memories/${m.id}`, { text: t.trim() }); await load(); } catch (e) { this.toast(e.message, 'error'); }
        });
        list.append(el('div', { class: 'row' }, el('div', { class: 'row-main' }, el('div', { class: 'text', text: m.text }), el('small', { text: fmtDate(m.created_at) })), el('div', { class: 'row-actions' }, edit, del)));
      }
    };
    const input = el('input', { class: 'input', placeholder: 'Something Teknik should always know', 'aria-label': 'New memory' });
    const form = el('form', { class: 'inline-form' }, input, el('button', { type: 'submit', class: 'btn btn-primary', text: 'Add' }));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = input.value.trim(); if (!text) return;
      try { await api.post('/api/memories', { text }); input.value = ''; await load(); } catch (err) { this.toast(err.message, 'error'); }
    });
    await load();
    return el('div', { class: 'panel' }, el('h3', { text: 'Memory' }),
      el('p', { class: 'lead', text: 'Long-term facts Teknik keeps about you. They are added to every conversation.' }), form, list);
  }

  async panel_keys() {
    const list = el('div', { class: 'row-list' });
    const reveal = el('div');
    const load = async () => {
      const r = await api.get('/api/keys');
      list.replaceChildren();
      if (!r.data.length) { list.append(el('div', { class: 'empty-row', text: 'No keys yet.' })); return; }
      for (const k of r.data) {
        const rev = el('button', { type: 'button', class: 'btn btn-sm btn-danger', text: 'Revoke' });
        rev.addEventListener('click', async () => {
          if (!confirm(`Revoke "${k.name}"? Anything using it stops working.`)) return;
          try { await api.del(`/api/keys/${k.id}`); await load(); this.toast('Key revoked'); } catch (e) { this.toast(e.message, 'error'); }
        });
        list.append(el('div', { class: 'row' },
          el('div', { class: 'row-main' }, el('b', { text: k.name }), el('small', { text: `${k.prefix}... ${scopeText(k.scopes)}, created ${fmtDate(k.created_at)}, last used ${fmtDate(k.last_used_at)}` })),
          el('div', { class: 'row-actions' }, rev)));
      }
    };
    const input = el('input', { class: 'input', placeholder: 'Key name, for example laptop-cli', 'aria-label': 'Key name' });
    const scopes = scopePicker();
    const form = el('form', { class: 'inline-form' }, input, el('button', { type: 'submit', class: 'btn btn-primary', text: 'Create key' }));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = input.value.trim(); if (!name) return;
      try {
        const want = scopes.value();
        if (want && !want.length) { this.toast('Pick at least one scope, or Full access', 'error'); return; }
        const k = await api.post('/api/keys', { name, scopes: want });
        input.value = '';
        reveal.replaceChildren(el('div', { class: 'key-reveal' },
          el('p', { text: `Copy the key for "${k.name}" now. It will not be shown again.` }), cmdBox(k.key)));
        await load();
      } catch (err) { this.toast(err.message, 'error'); }
    });
    await load();
    // Devices waiting for approval (device link) come first; approving one adds a key to the list below.
    const waiting = await pendingLinksSection({ toast: (m, k) => this.toast(m, k), onChanged: () => load() });
    return el('div', { class: 'panel' }, el('h3', { text: 'API keys' }), waiting,
      el('p', { class: 'lead', text: 'Keys let other Teknik apps and OpenAI-compatible tools use your account. Use base URL ' + ORIGIN + '/v1 with model teknik.' }),
      form, scopes.node, reveal, list);
  }

  async panel_schedules() {
    const status = this.getStatus();
    const models = ((status && status.models) || [{ id: 'main' }]).filter((m) => !m.deprecated).map((m) => m.id);
    const wrap = el('div', { class: 'panel' });
    const list = el('div', { class: 'row-list' });
    const formSlot = el('div');
    const load = async () => {
      const r = await api.get('/api/schedules');
      list.replaceChildren();
      if (!r.data.length) { list.append(el('div', { class: 'empty-row', text: 'No schedules. Create one to have Teknik do something on its own, like a morning summary.' })); return; }
      for (const s of r.data) {
        const runBtn = el('button', { type: 'button', class: 'btn btn-sm', text: 'Run now' });
        runBtn.addEventListener('click', async () => {
          runBtn.disabled = true;
          try { await api.post(`/api/schedules/${s.id}/run`, {}); this.toast(`Started "${s.name}"`); setTimeout(load, 1500); }
          catch (e) { this.toast(e.message, 'error'); } finally { runBtn.disabled = false; }
        });
        const editBtn = el('button', { type: 'button', class: 'btn btn-sm', text: 'Edit' });
        editBtn.addEventListener('click', () => showForm(s));
        const delBtn = el('button', { type: 'button', class: 'btn btn-sm btn-danger', text: 'Delete' });
        delBtn.addEventListener('click', async () => {
          if (!confirm(`Delete the schedule "${s.name}"?`)) return;
          try { await api.del(`/api/schedules/${s.id}`); await load(); } catch (e) { this.toast(e.message, 'error'); }
        });
        const actions = el('div', { class: 'row-actions' }, runBtn, editBtn, delBtn);
        if (s.conversation_id) {
          const openBtn = el('button', { type: 'button', class: 'btn btn-sm', text: 'Open chat' });
          openBtn.addEventListener('click', () => { this.dialog.close(); this.openConversation(s.conversation_id); });
          actions.prepend(openBtn);
        }
        const st = s.last_status ? el('span', { class: 'badge ' + (/ok|success|done/i.test(s.last_status) ? 'ok' : (/err|fail/i.test(s.last_status) ? 'err' : '')), text: s.last_status }) : null;
        list.append(el('div', { class: 'row' },
          toggle(s.enabled, async (on, input) => {
            try { await api.patch(`/api/schedules/${s.id}`, { enabled: on }); s.enabled = on; } catch (e) { input.checked = !on; this.toast(e.message, 'error'); }
          }, `Enable ${s.name}`),
          el('div', { class: 'row-main' },
            el('b', {}, s.name, st),
            el('small', { text: `${s.cron} UTC, next ${s.enabled ? fmtDate(s.next_run_at) : 'paused'}, last ${fmtDate(s.last_run_at)}` })),
          actions));
      }
    };
    const showForm = (s) => {
      const name = el('input', { required: true, value: s ? s.name : '', placeholder: 'Morning summary' });
      const cron = el('input', { required: true, value: s ? s.cron : '0 8 * * 1-5', placeholder: '0 8 * * 1-5', spellcheck: 'false' });
      const model = el('select');
      for (const id of models) model.append(el('option', { value: id, text: id }));
      model.value = (s && s.model) || models[0] || 'main';
      const prompt = el('textarea', { required: true, placeholder: 'Search the web for news about AMD GPUs and Linux, then give me five bullet points.' });
      prompt.value = s ? s.prompt : '';
      const enabled = el('input', { type: 'checkbox' }); enabled.checked = s ? !!s.enabled : true;
      const cancel = el('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => formSlot.replaceChildren(addBtn) });
      const form = el('form', { class: 'sched-form' },
        el('label', { class: 'field' }, el('span', { text: 'Name' }), name),
        el('label', { class: 'field' }, el('span', { text: 'When (cron, UTC)' }), cron, el('span', { class: 'hint', text: 'minute hour day month weekday. 0 8 * * 1-5 is 8:00 on weekdays.' })),
        el('label', { class: 'field full' }, el('span', { text: 'What Teknik should do' }), prompt),
        el('label', { class: 'field' }, el('span', { text: 'Model' }), model),
        el('label', { class: 'field' }, el('span', { text: 'Enabled' }), el('span', { class: 'switch' }, enabled, el('span'))),
        el('div', { class: 'panel-actions full' }, el('button', { type: 'submit', class: 'btn btn-primary', text: s ? 'Save' : 'Create schedule' }), cancel));
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = { name: name.value.trim(), cron: cron.value.trim(), prompt: prompt.value.trim(), model: model.value, enabled: enabled.checked };
        try {
          if (s) await api.patch(`/api/schedules/${s.id}`, body); else await api.post('/api/schedules', body);
          formSlot.replaceChildren(addBtn); await load(); this.toast(s ? 'Schedule saved' : 'Schedule created');
        } catch (err) { this.toast(err.message, 'error'); }
      });
      formSlot.replaceChildren(form);
      name.focus();
    };
    const addBtn = el('button', { type: 'button', class: 'btn btn-primary', text: 'New schedule', onclick: () => showForm(null) });
    formSlot.append(addBtn);
    await load();
    wrap.append(el('h3', { text: 'Schedules' }),
      el('p', { class: 'lead', text: 'Teknik runs these on its own and posts each result into its own chat. Actions that need approval are skipped.' }),
      formSlot, list);
    return wrap;
  }

  // Teknik Core desktop app: pair this server with a computer by a short code (no token copying).
  pairStep() {
    const out = el('div', { class: 'pair-out' });
    const btn = el('button', { class: 'btn btn-primary', type: 'button', text: 'Make a pairing code' });
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = await api.post('/api/nodes/pair-codes', {});
        const mins = Math.max(1, Math.round((new Date(r.expires_at) - Date.now()) / 60000));
        out.replaceChildren(
          el('p', { class: 'pair-code', text: r.code }),
          el('p', { class: 'muted', text: `In the Teknik Core app on that computer, choose "Connect to my Teknik server", enter ${r.core} and this code. It works once, for ${mins} minutes.` }));
      } catch (e) { out.replaceChildren(el('p', { class: 'error', text: e.message })); } finally { btn.disabled = false; }
    });
    return el('div', { class: 'install-step' },
      el('h4', { text: 'Pair a computer (Teknik Core app)' }),
      el('p', { text: 'Let a computer with a GPU run models for this server. Install the Teknik Core app on it, then pair it with a code.' }),
      btn, out);
  }

  panel_install() {
    return el('div', { class: 'panel' },
      el('h3', { text: 'Install' }),
      el('p', { class: 'lead', text: 'Every Teknik app shares the same chats, memory and settings.' }),
      this.pairStep(),
      el('div', { class: 'install-step' },
        el('h4', { text: 'Teknik Core on another computer (runs the models)' }),
        el('p', { text: 'Easiest: install the Teknik Core app on that computer (downloads at teknik.sh/download, or build it from the source), choose "Join another Teknik Core" and pair it with the code above. On a Linux machine without a desktop, run this instead (make the token on the server: node bin/teknik.js engine-token create my-computer).' }),
        cmdBox(`curl -fsSL ${ORIGIN}/install/core.sh | bash -s -- --token <computer token>`)),
      el('div', { class: 'install-step' },
        el('h4', { text: 'Teknik Code CLI (terminal agent)' }),
        el('p', { text: 'Installs the coding agent in your terminal and connects it to your account. It asks for an API key from the API keys tab.' }),
        cmdBox(`curl -fsSL ${ORIGIN}/install/code.sh | bash`)),
      el('div', { class: 'install-step' },
        el('h4', { text: 'Teknik for Chrome' }),
        el('p', {}, 'Download ', el('a', { href: '/install/teknik-chrome.zip', download: 'teknik-chrome.zip', text: 'teknik-chrome.zip' }), ', then:'),
        el('ol', {},
          el('li', { text: 'Unzip it into a folder you will keep.' }),
          el('li', { text: 'Open chrome://extensions and turn on Developer mode.' }),
          el('li', { text: 'Click Load unpacked and pick that folder.' }),
          el('li', { text: 'Open the Teknik side panel and paste an API key.' }))),
      el('div', { class: 'install-step' },
        el('h4', { text: 'This app on your phone or desktop' }),
        el('p', { text: 'In Chrome or Edge use Install app from the address bar menu. On iPhone use Share, then Add to Home Screen.' })));
  }

  async panel_account() {
    if (this.local) return this.panel_account_local();
    const me = await api.me().catch(() => null);
    const status = this.getStatus();
    const out = el('button', { type: 'button', class: 'btn btn-danger', text: 'Sign out' });
    out.addEventListener('click', async () => { try { await api.logout(); } catch { /* ignore */ } this.dialog.close(); this.onLogout(); });
    const nodes = (status && status.nodes) || [];
    return el('div', { class: 'panel' },
      el('h3', { text: 'Account' }),
      el('p', { class: 'lead', text: me && me.user ? `Signed in as ${typeof me.user === 'string' ? me.user : me.user.name}.` : 'Signed in.' }),
      el('div', { class: 'row-list' },
        ...(nodes.length ? nodes.map((n) => el('div', { class: 'row' }, el('div', { class: 'row-main' },
          el('b', { text: n.name }), el('small', { text: `Online since ${fmtDate(n.connected_at)}. Models: ${(n.models || []).join(', ') || 'none'}` })))) :
          [el('div', { class: 'empty-row', text: 'No computer connected right now.' })]),
        el('div', { class: 'row' }, el('div', { class: 'row-main' }, el('b', { text: 'Teknik Core' }), el('small', { text: `Version ${(status && status.version) || 'unknown'}` })))),
      el('div', { class: 'panel-actions', style: 'margin-top:18px' }, out));
  }

  /* ---------- providers: your own AI (both modes) ---------- */
  async panel_providers() { return this.local ? this.providersLocal() : this.providersCore(); }

  // Core mode: providers are saved on the Teknik Core (keys encrypted there) and used when no computer serves a model.
  async providersCore() {
    const wrap = el('div', { class: 'panel' });
    const ALIASES = ['main', 'coder', 'quick']; // model roles (old names teknik, teknik-code, teknik-fast are read as these)
    const testModels = async (c) => {
      const body = c.coreId ? { id: c.coreId, base_url: c.baseUrl, ...(c.apiKey ? { api_key: c.apiKey } : {}) } : { kind: c.kind, base_url: c.baseUrl, api_key: c.apiKey, name: c.name };
      const r = await api.post('/api/providers/test', body);
      if (!r.ok) throw new Error(r.error || 'Could not connect');
      return r.models;
    };
    const render = async () => {
      const [r, s] = await Promise.all([api.get('/api/providers'), this.loadSettings()]);
      const aliases = s.aliases || {};
      const list = el('div', { class: 'row-list' });
      if (!r.data.length) list.append(el('div', { class: 'empty-row', text: 'No provider yet. Add one to use an API key or a model server when your computer is off.' }));
      for (const p of r.data) {
        const usedBy = ALIASES.filter((a) => aliases[a] && String(aliases[a].provider_id) === String(p.id));
        const edit = el('button', { type: 'button', class: 'btn', text: 'Edit' });
        const del = el('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove ${p.name}`, title: 'Remove', html: ICONS.trash });
        const use = el('button', { type: 'button', class: 'btn', text: 'Use for Teknik', hidden: usedBy.length === ALIASES.length || !p.default_model });
        edit.addEventListener('click', () => showForm(p));
        del.addEventListener('click', async () => {
          if (!confirm(`Remove ${p.name}? Its saved API key is deleted from your Core.`)) return;
          try {
            if (usedBy.length) await this.save({ aliases: Object.fromEntries(usedBy.map((a) => [a, null])) });
            await api.del(`/api/providers/${p.id}`); this.onLocalChanged(); await render();
          } catch (e) { this.toast(e.message, 'error'); }
        });
        use.addEventListener('click', async () => {
          try {
            await this.save({ aliases: Object.fromEntries(ALIASES.map((a) => [a, { provider_id: p.id, model: p.default_model }])) });
            this.onLocalChanged(); await render(); this.toast(`Teknik uses ${p.name} when your computer is off`);
          } catch (e) { this.toast(e.message, 'error'); }
        });
        const on = toggle(p.enabled, async (v, input) => {
          try { await api.patch(`/api/providers/${p.id}`, { enabled: v }); this.onLocalChanged(); } catch (e) { input.checked = !v; this.toast(e.message, 'error'); }
        }, `Enable ${p.name}`);
        const key = p.has_key ? `key ending in ${p.key_last4}` : 'no key';
        list.append(el('div', { class: 'row provider-row' },
          el('div', { class: 'row-main' },
            el('b', {}, p.name, ...(usedBy.length ? [el('span', { class: 'badge', text: 'Used for Teknik' })] : [])),
            el('small', { text: `${p.default_model || 'no model'} at ${p.base_url}, ${key}. Model ids: ${p.slug}:<model>` })),
          el('div', { class: 'row-actions' }, on, use, edit, del)));
      }
      const add = el('button', { type: 'button', class: 'btn btn-primary', text: 'Add provider' });
      add.addEventListener('click', () => showForm(null));
      wrap.replaceChildren(el('h3', { text: 'Providers' }),
        el('p', { class: 'lead', text: 'Bring your own AI: an API key (OpenAI, Anthropic, OpenRouter and more) or any OpenAI-compatible server. Your computer is used first when it is online; providers take over when it is not.' }),
        list, el('div', { class: 'panel-actions', style: 'margin-top:14px' }, add));
    };
    const showForm = (p) => {
      const initial = p ? { id: String(p.id), coreId: p.id, preset: p.preset || 'custom', kind: p.kind, name: p.name, baseUrl: p.base_url, apiKey: '', model: p.default_model || '', thinking: p.thinking, models: p.models || [] } : null;
      wrap.replaceChildren(el('h3', { text: p ? `Edit ${p.name}` : 'Add a provider' }),
        providerForm({ initial, mode: 'core', keyLast4: p && p.has_key ? p.key_last4 : null, testModels, toast: this.toast, onCancel: () => render(), onSave: async (np) => {
          const body = { name: np.name, kind: np.kind, preset: np.preset, base_url: np.baseUrl, default_model: np.model, thinking: !!np.thinking, models: np.models || [] };
          if (np.apiKey) body.api_key = np.apiKey;
          const saved = p ? await api.patch(`/api/providers/${p.id}`, body) : await api.post('/api/providers', body);
          const st = await this.loadSettings();
          if (!p && !Object.keys(st.aliases || {}).length && saved.default_model) {
            await this.save({ aliases: Object.fromEntries(ALIASES.map((a) => [a, { provider_id: saved.id, model: saved.default_model }])) });
          }
          this.onLocalChanged(); this.toast(`${np.name} saved`); await render();
        } }));
    };
    await render();
    return wrap;
  }

  /* ---------- local mode (your own AI) ---------- */
  async providersLocal() {
    const wrap = el('div', { class: 'panel' });
    const render = () => {
      const cfg = localCfg.load();
      const active = localCfg.activeProvider(cfg);
      const list = el('div', { class: 'row-list' });
      if (!cfg.providers.length) list.append(el('div', { class: 'empty-row', text: 'No provider yet. Add one below.' }));
      const st = this.getStatus() || {};
      for (const p of cfg.providers) {
        const reach = (st.providers || []).find((x) => x.id === p.id);
        const edit = el('button', { type: 'button', class: 'btn', text: 'Edit' });
        const del = el('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove ${p.name}`, title: 'Remove', html: ICONS.trash });
        const use = el('button', { type: 'button', class: 'btn', text: 'Use', hidden: active && active.id === p.id });
        edit.addEventListener('click', () => showForm(p));
        del.addEventListener('click', () => {
          if (!confirm(`Remove ${p.name}? Its API key is deleted from this browser.`)) return;
          localCfg.update((c) => { c.providers = c.providers.filter((x) => x.id !== p.id); if (c.activeProvider === p.id) c.activeProvider = c.providers[0] ? c.providers[0].id : null; if (c.settings.default_model && c.settings.default_model.startsWith(`${p.id}::`)) c.settings.default_model = null; });
          localData.forgetProbe(p.id); this.onLocalChanged(); render();
        });
        use.addEventListener('click', () => {
          localCfg.update((c) => { c.activeProvider = p.id; c.settings.default_model = localCfg.modelId(p.id, p.model); });
          this.onLocalChanged(); render(); this.toast(`New chats use ${p.name}`);
        });
        const state = reach ? (reach.ok ? 'Connected' : 'Not reachable') : '';
        list.append(el('div', { class: 'row provider-row' },
          el('div', { class: 'row-main' },
            el('b', {}, p.name, ...(active && active.id === p.id ? [el('span', { class: 'badge', text: 'Default' })] : [])),
            el('small', { text: `${p.model || 'no model'} at ${p.baseUrl}${state ? `. ${state}` : ''}` })),
          el('div', { class: 'row-actions' }, use, edit, del)));
      }
      const add = el('button', { type: 'button', class: 'btn btn-primary', text: 'Add provider' });
      add.addEventListener('click', () => showForm(null));
      wrap.replaceChildren(el('h3', { text: 'Providers' }),
        el('p', { class: 'lead', text: 'The AI that answers you. Keys are stored only in this browser and only sent to the provider they belong to.' }),
        list, el('div', { class: 'panel-actions', style: 'margin-top:14px' }, add));
    };
    const showForm = (p) => {
      wrap.replaceChildren(el('h3', { text: p ? `Edit ${p.name}` : 'Add a provider' }),
        providerForm({ initial: p, toast: this.toast, onCancel: render, onSave: async (np) => {
          localCfg.update((c) => {
            const i = c.providers.findIndex((x) => x.id === np.id);
            if (i >= 0) c.providers[i] = np; else c.providers.push(np);
            if (!c.activeProvider || !c.providers.some((x) => x.id === c.activeProvider)) c.activeProvider = np.id;
            if (c.activeProvider === np.id) c.settings.default_model = localCfg.modelId(np.id, np.model);
          });
          localData.forgetProbe(np.id); this.onLocalChanged(); this.toast(`${np.name} saved`); render();
        } }));
    };
    render();
    return wrap;
  }

  async panel_data() {
    const clear = el('button', { type: 'button', class: 'btn btn-danger', text: 'Delete everything in this browser' });
    clear.addEventListener('click', async () => {
      if (!confirm('Delete all chats, memories, providers and keys stored in this browser? This cannot be undone.')) return;
      const { store } = await import('./local/store.js');
      await store.clearAll();
      try { localStorage.removeItem('teknik.local.v1'); } catch { /* ignore */ }
      this.dialog.close(); location.reload();
    });
    const toBackup = el('button', { type: 'button', class: 'btn', text: 'Open Sync and backup' });
    toBackup.addEventListener('click', () => { const t = document.querySelector('[role="tab"][data-tab="cloud"]'); if (t) t.click(); });
    return el('div', { class: 'panel' }, el('h3', { text: 'Your data' }),
      el('p', { class: 'lead', text: 'In this mode your chats, memories, settings and keys live in this browser. To keep a copy or move it to another device, download a backup file or pick a place to sync to in Sync and backup.' }),
      el('div', { class: 'panel-actions' }, toBackup),
      el('h3', { text: 'Start over', style: 'margin-top:26px' }),
      el('div', { class: 'panel-actions' }, clear));
  }

  async panel_account_local() {
    const items = [el('h3', { text: 'Account' }),
      el('p', { class: 'lead', text: 'You are using your own AI. There is no account: your chats stay in this browser and go only to the providers you set up.' })];
    if (this.coreAvailable()) {
      const b = el('button', { type: 'button', class: 'btn', text: 'Sign in to Teknik Core instead' });
      b.addEventListener('click', () => { this.dialog.close(); this.onUseCore(); });
      items.push(el('div', { class: 'row-list' }, el('div', { class: 'row' }, el('div', { class: 'row-main' }, el('b', { text: 'Teknik Core on this site' }),
        el('small', { text: 'Use its models, tools and synced history. Your local chats stay here.' })), b)));
    }
    return el('div', { class: 'panel' }, ...items);
  }
}

// Desktop tab (desktop app only: notifications, Quick ask shortcut, Open in Teknik, badge) lives in native-os.js.
Settings.prototype.panel_desktop = function () { return desktopPanel({ toast: this.toast }); };

// Security tab (two-step sign-in, passkeys, devices) lives in security.js.
Settings.prototype.panel_security = function panelSecurity() { return securityPanel(this); };
// Connections tab (email, calendar, notifications) lives in connections.js.
Settings.prototype.panel_connections = function panelConnections() { return connectionsPanel(this); };
Settings.prototype.panel_activity = function panelActivity() { return auditPanel(this); };
Settings.prototype.panel_engines = function panelEngines() { return enginesPanel(this); };
// Sync and backup (own-AI mode) and Backups (Core) live in cloud-panel.js.
Settings.prototype.panel_cloud = function panelCloud() { return cloudPanel(this); };
Settings.prototype.panel_backups = function panelBackups() { return backupsPanel(this); };

// Settings > General, below the saved settings: light or dark (kept in this browser or app), and in the desktop
// app the server it uses ("Change server" left the app menu in RD1; it lives here and in the palette).
function appearanceFields() {
  const theme = el('select', { id: 'set-theme', 'aria-label': 'Appearance' },
    el('option', { value: 'system', text: 'Match the system' }), el('option', { value: 'light', text: 'Light' }), el('option', { value: 'dark', text: 'Dark' }));
  theme.value = themeChoice();
  theme.addEventListener('change', () => setTheme(theme.value));
  const n = window.teknikNative;
  const desktop = n && n.apiVersion >= 2 && typeof n.changeServer === 'function';
  const where = /^https?:$/.test(location.protocol) ? location.host : 'Your own AI, no server';
  return el('div', { class: 'panel-group' },
    el('h3', { text: 'Appearance' }),
    el('label', { class: 'field' }, el('span', { text: 'Light or dark' }), theme,
      el('span', { class: 'hint', text: 'The accent follows your system accent colour in the desktop app, else Teknik teal.' })),
    desktop ? el('div', { class: 'field' }, el('span', { text: 'Server' }),
      el('div', { class: 'row' }, el('code', { text: where }),
        el('button', { type: 'button', class: 'btn btn-sm', id: 'set-change-server', text: 'Change server', onclick: () => n.changeServer() }))) : null);
}
