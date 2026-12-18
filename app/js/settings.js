// Settings dialog: general, permissions, memory, schedules, API keys, install, account.
import { api } from './api.js';
import { el, ICONS, copyText } from './render.js';

const ORIGIN = location.origin.includes('localhost') || location.origin.includes('127.0.0.1') ? 'https://ai.teknik.sh' : location.origin;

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
  constructor({ dialog, toast, getStatus, onLogout, onSettingsChanged, openConversation }) {
    this.dialog = dialog; this.toast = toast; this.getStatus = getStatus; this.onLogout = onLogout;
    this.onSettingsChanged = onSettingsChanged; this.openConversation = openConversation;
    this.panels = dialog.querySelector('#settings-panels');
    this.tabs = [...dialog.querySelectorAll('[role="tab"]')];
    this.tabs.forEach((t) => t.addEventListener('click', () => this.show(t.dataset.tab)));
    dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
    this.settings = null;
  }

  open(tab = 'general') { if (!this.dialog.open) this.dialog.showModal(); this.show(tab); }

  show(tab) {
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
    for (const m of (status && status.models) || [{ id: 'teknik', available: true }]) {
      const o = el('option', { value: m.id, text: m.id + (m.available ? '' : ' (offline)') });
      sel.append(o);
    }
    sel.value = s.default_model || 'teknik';
    const note = el('span', { class: 'saved-note', hidden: true, text: 'Saved' });
    const saveBtn = el('button', { type: 'button', class: 'btn btn-primary', text: 'Save' });
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      try { await this.save({ instructions: ta.value, default_model: sel.value }); note.hidden = false; setTimeout(() => { note.hidden = true; }, 2000); }
      catch (e) { this.toast(e.message, 'error'); } finally { saveBtn.disabled = false; }
    });
    return el('div', { class: 'panel' },
      el('h3', { text: 'General' }),
      el('p', { class: 'lead', text: 'These apply to every conversation in every Teknik app.' }),
      el('label', { class: 'field' }, el('span', { text: 'Custom instructions' }), ta,
        el('span', { class: 'hint', text: 'Teknik reads these before every reply, along with everything in Memory.' })),
      el('label', { class: 'field' }, el('span', { text: 'Default model' }), sel),
      el('div', { class: 'panel-actions' }, saveBtn, note));
  }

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
    return el('div', { class: 'panel' },
      el('h3', { text: 'Permissions' }),
      el('p', { class: 'lead', text: 'In Cowork mode Teknik can use your PC. Reading files never asks. Running commands and writing files ask first unless you turn on auto-approve.' }),
      row('pc_shell', 'Run commands', 'Shell commands in your Teknik workspace folder.'),
      row('pc_write_file', 'Write files', 'Create or overwrite files in your Teknik workspace folder.'),
      el('div', { class: 'notice soft', text: sandbox === 'bwrap'
        ? 'Your PC runs commands in a sandbox: the rest of your system is read-only and only the workspace folder can change.'
        : (node ? 'Your PC has no sandbox installed, so commands run as your user. Keep auto-approve off.' : 'Your home PC is offline. These settings apply when it connects.') }));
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
        list.append(el('div', { class: 'row' }, el('div', { class: 'row-main' }, el('div', { class: 'text', text: m.text }), el('small', { text: fmtDate(m.created_at) })), el('div', { class: 'row-actions' }, del)));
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
          el('div', { class: 'row-main' }, el('b', { text: k.name }), el('small', { text: `${k.prefix}... created ${fmtDate(k.created_at)}, last used ${fmtDate(k.last_used_at)}` })),
          el('div', { class: 'row-actions' }, rev)));
      }
    };
    const input = el('input', { class: 'input', placeholder: 'Key name, for example laptop-cli', 'aria-label': 'Key name' });
    const form = el('form', { class: 'inline-form' }, input, el('button', { type: 'submit', class: 'btn btn-primary', text: 'Create key' }));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = input.value.trim(); if (!name) return;
      try {
        const k = await api.post('/api/keys', { name });
        input.value = '';
        reveal.replaceChildren(el('div', { class: 'key-reveal' },
          el('p', { text: `Copy the key for "${k.name}" now. It will not be shown again.` }), cmdBox(k.key)));
        await load();
      } catch (err) { this.toast(err.message, 'error'); }
    });
    await load();
    return el('div', { class: 'panel' }, el('h3', { text: 'API keys' }),
      el('p', { class: 'lead', text: 'Keys let other Teknik apps and OpenAI-compatible tools use your account. Use base URL ' + ORIGIN + '/v1 with model teknik.' }),
      form, reveal, list);
  }

  async panel_schedules() {
    const status = this.getStatus();
    const models = ((status && status.models) || [{ id: 'teknik' }]).map((m) => m.id);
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
      model.value = (s && s.model) || models[0] || 'teknik';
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

  panel_install() {
    return el('div', { class: 'panel' },
      el('h3', { text: 'Install' }),
      el('p', { class: 'lead', text: 'Every Teknik app shares the same chats, memory and settings.' }),
      el('div', { class: 'install-step' },
        el('h4', { text: 'Home PC (runs the models)' }),
        el('p', { text: 'Run this on your Linux PC. The node token comes from the server: run node bin/teknik.js node-token create home-pc in /srv/apps/teknik-ai.' }),
        cmdBox(`curl -fsSL ${ORIGIN}/install/node.sh | bash -s -- --token <node token>`)),
      el('div', { class: 'install-step' },
        el('h4', { text: 'Teknik Code (terminal agent)' }),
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
}
