// Settings (RD2): one page in the main window, grouped the way docs/plans/redesign.md "One Settings, grouped" lists it.
// It replaces the old Settings dialog and its 16 tabs; each control is in one place. While it is open the sidebar
// shows the groups. Addresses: /settings/<group>; settings.open(<old tab name>) still works and lands on the group
// and the section that took that tab in (TAB_TO_GROUP). Computers and providers live in Computers and models
// (computers.js); This computer too (here.js).
import { setTheme, themeChoice, lookChoice, setLook } from './shell.js';
import { api, backendKind, localData, linked as linkedPhone } from './api.js';
import { computerPanel, coreLinkApi } from './phone-link-ui.js';
import * as linkTransport from './link-transport.js';
import { sheet } from './models-ui.js';
import { saveChoice, savedChoice } from './connect.js';
import { el, ICONS, copyText } from './render.js';
import * as localCfg from './local/config.js';
import { toolsPanel } from './tools-panel.js';
import { securityPanel, scopePicker, scopeText } from './security.js';
import { connectionsPanel } from './connections.js';
import { auditPanel } from './audit.js';
import { cloudPanel, backupsPanel } from './cloud-panel.js';
import { pendingLinksSection } from './link.js';
import { nativeOs, desktopPanel, comboLabel } from './native-os.js';
import * as commands from './commands.js';
import * as webOs from './web-os.js'; // WP-W1: notifications and the badge in a browser
import { hereAvailable, hereStatus, packUpdate, packUpdateText, restartCore, cmpVersion } from './here.js';
import { coreIsHere } from './this-computer.js';
import { countModels, modelsText } from './model-count.js';
import { computerLabel } from './this-computer.js';
import { MODES as PERMISSION_MODES, MODE_INFO as PERMISSION_INFO } from './permissions.js';
import { confirmBypass } from './permission-picker.js';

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
// A settings row: title and a line under it on the left, the control on the right.
function srow(title, sub, control, attrs = {}) {
  return el('div', { class: 'srow', ...attrs }, el('div', { class: 'srow-t' }, el('b', { text: title }), sub ? el('small', { text: sub }) : null), control ? el('div', { class: 'srow-c' }, control) : null);
}
const desktopApp = () => { const n = window.teknikNative; return !!(n && n.apiVersion >= 2 && ['windows', 'macos', 'linux'].includes(n.platform)); };

const SVG = (d) => `<svg viewBox="0 0 24 24">${d}</svg>`;
// The groups, in the order of the plan. `you` starts the second part of the list ("You").
export const GROUPS = [
  { id: 'general', title: 'General', icon: SVG('<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>'), lead: 'How Teknik starts, and its updates.',
    sections: ['desktop', 'updates', 'about'], words: 'startup start tray open in teknik file manager updates version about language' },
  { id: 'appearance', title: 'Appearance', icon: SVG('<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 0 0 16z" fill="currentColor"/>'), lead: "Teknik follows your computer's look unless you change it here.",
    sections: ['theme', 'look'], words: 'theme light dark accent colour color sidebar see-through mica density compact comfortable font' },
  { id: 'ai', title: 'AI and models', icon: SVG('<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>'), lead: 'One setup for everything: conversations, projects, Hands-on, the terminal agent and Quick ask.',
    sections: ['providers', 'defaults', 'memory'], words: 'providers models default model instructions history memory remember key openai anthropic ollama' },
  { id: 'computers', title: 'Computers', icon: ICONS.pc, lead: 'The computers that run your models, and which one Hands-on uses.',
    sections: ['engines', 'phone', 'handson'], words: 'computers this computer gpu hands-on default computer share models core phone link qr scan relay' },
  { id: 'permissions', title: 'Permissions', icon: SVG('<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/>'), lead: 'What runs without asking.',
    sections: ['permissions'], words: 'permissions approve auto-approve ask run commands write files' },
  { id: 'tools', title: 'Tools and connections', icon: SVG('<path d="M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0zM12 16v5"/>'), lead: 'Tools the AI can use, your email and calendar, and work Teknik does on a schedule.',
    sections: ['tools', 'connections', 'schedules'], words: 'tools mcp plugins email calendar connections schedules' },
  { id: 'notifications', title: 'Notifications', icon: SVG('<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0"/>'), lead: 'What Teknik tells you about while it is in the background.',
    sections: ['notify'], words: 'notifications badge approvals finished downloads' },
  { id: 'shortcuts', title: 'Shortcuts', icon: SVG('<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h1M11 10h1M15 10h2M7 14h10"/>'), lead: 'Every shortcut, and the Quick ask hotkey.',
    sections: ['quickask', 'keys-list'], words: 'shortcuts keyboard keys hotkey quick ask' },
  { id: 'editor', title: 'Editor', icon: ICONS.code, lead: 'The editor in projects: font, tabs, saving and language servers.',
    sections: ['editor'], words: 'editor code font tabs autosave language servers lsp' },
  { id: 'account', title: 'Account and sign-in', you: true, icon: SVG('<circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/>'), lead: 'Who you are signed in as, and how you sign in.',
    sections: ['account', 'security'], words: 'account sign in sign out password two-step 2fa passkeys' },
  { id: 'keys', title: 'Keys, SSH and devices', you: true, icon: SVG('<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3"/>'), lead: 'Keys for other apps, devices you linked, and what happened on your account.',
    sections: ['keys', 'install', 'activity'], words: 'api keys devices link install cli terminal extension chrome activity audit ssh' },
  { id: 'data', title: 'Data and backups', you: true, icon: SVG('<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>'), lead: 'Your data, its backups, and the Teknik Core this app uses.',
    sections: ['server', 'data', 'cloud', 'backups'], words: 'data export backup sync server address change server delete' },
];
// Old tab names (Settings dialog, docs, links) to the group that took them in.
export const TAB_TO_GROUP = { general: 'ai', providers: 'ai', permissions: 'permissions', engines: 'computers', tools: 'tools', connections: 'tools', memory: 'ai',
  schedules: 'tools', keys: 'keys', security: 'account', activity: 'keys', data: 'data', cloud: 'data', backups: 'data', install: 'keys', desktop: 'general', account: 'account',
  appearance: 'appearance', notifications: 'notifications', shortcuts: 'shortcuts', editor: 'editor', server: 'data', updates: 'general' };
// Sections that only make sense in one mode (Core: signed in to a Teknik Core; local: your own AI).
const CORE_ONLY = new Set(['permissions', 'tools', 'connections', 'schedules', 'keys', 'security', 'activity', 'backups', 'install', 'handson']);
const LOCAL_ONLY = new Set(['data', 'cloud']);

export class Settings {
  constructor({ thread, nav, setTitle, setDrawer, onEnter, toast, getStatus, onLogout, onSettingsChanged, openConversation, onLocalChanged, onUseCore, coreAvailable, openComputers, openSetup }) {
    this.thread = thread; this.nav = nav; this.setTitle = setTitle || (() => {}); this.setDrawer = setDrawer || (() => {}); this.onEnter = onEnter || (() => {});
    this.toast = toast; this.getStatus = getStatus; this.onLogout = onLogout;
    this.onSettingsChanged = onSettingsChanged; this.openConversation = openConversation;
    this.onLocalChanged = onLocalChanged || (() => {}); this.onUseCore = onUseCore || (() => {}); this.coreAvailable = coreAvailable || (() => false);
    this.openComputers = openComputers || (() => {});
    this.openSetup = openSetup || null; // the first-run sheet, again (WP-U5: it can always be closed and reopened)
    this.settings = null; this.group = null; this.page = null; this.query = '';
    this.renderNav();
  }

  get local() { return backendKind() === 'local'; }
  isOpen() { return document.body.classList.contains('settings-view'); }
  allowed(section) { return this.local ? !CORE_ONLY.has(section) : !LOCAL_ONLY.has(section); }
  groups() { return GROUPS.filter((g) => g.sections.some((x) => this.allowed(x))); }

  /** Open Settings at a group (or an old tab name, which also scrolls to its section). */
  open(target = 'general', { push = true } = {}) {
    let group = GROUPS.find((g) => g.id === target) ? target : TAB_TO_GROUP[target] || 'general';
    if (!this.groups().some((g) => g.id === group)) group = 'general';
    const section = GROUPS.find((g) => g.id === target) ? null : target;
    this.setDrawer(false);
    const entering = !this.isOpen() || !this.page || !this.page.isConnected;
    if (entering) {
      this.onEnter();
      document.body.classList.add('settings-view');
      this.page = el('div', { class: 'sp-page' });
      this.thread.replaceChildren(this.page);
      const gone = new MutationObserver(() => { if (this.page && !this.page.isConnected) { gone.disconnect(); this.leave(); } });
      gone.observe(this.thread, { childList: true });
    }
    const path = `/settings/${group}`;
    // One history entry for Settings: moving between groups replaces it, so Back leaves Settings.
    if (entering) this.pushedEntry = push && location.pathname !== path;
    if (location.pathname !== path) { if (push && entering) history.pushState({ settings: group }, '', path); else history.replaceState({ settings: group }, '', path); }
    this.show(group, section);
    return true;
  }
  /** /settings/<group> addresses; false when the path is not one. */
  route(path, opts) {
    const m = String(path || '').match(/^\/settings(?:\/([a-z-]+))?\/?$/);
    if (!m) return false;
    return this.open(m[1] || 'general', opts);
  }
  leave() {
    if (!this.isOpen()) return;
    document.body.classList.remove('settings-view');
    this.page = null; this.group = null;
    this.renderNav();
  }

  renderNav() {
    const nav = this.nav; if (!nav) return;
    const q = this.query.trim().toLowerCase();
    const match = (g) => !q || g.title.toLowerCase().includes(q) || g.words.includes(q) || g.lead.toLowerCase().includes(q);
    const search = el('input', { type: 'search', class: 'sn-search', placeholder: 'Search settings', 'aria-label': 'Search settings', value: this.query });
    search.addEventListener('input', () => { this.query = search.value; this.renderNav(); const f = this.nav.querySelector('.sn-search'); if (f) { f.focus(); f.setSelectionRange(f.value.length, f.value.length); } });
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const first = this.nav.querySelector('.sn-item'); if (first) first.click(); } });
    const item = (g) => {
      const a = el('a', { class: 'sn-item', href: `/settings/${g.id}`, 'data-group': g.id, 'aria-current': this.group === g.id ? 'page' : null }, el('span', { class: 'sn-ico', html: g.icon }), el('span', { text: g.title }));
      a.addEventListener('click', (e) => { e.preventDefault(); this.open(g.id); });
      return a;
    };
    const list = this.groups().filter(match);
    const back = el('button', { type: 'button', class: 'sn-back', 'aria-label': 'Back', title: 'Back', html: ICONS.back || '<svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>' });
    back.addEventListener('click', () => {
      if (this.pushedEntry) { history.back(); return; }
      // Opened straight at /settings: back to the start.
      history.pushState({}, '', '/'); window.dispatchEvent(new PopStateEvent('popstate'));
    });
    nav.replaceChildren(el('div', { class: 'sn-head' }, back, el('span', { class: 'sn-title', text: 'Settings' })), search,
      el('div', { class: 'sn-list' }, ...list.filter((g) => !g.you).map(item), list.some((g) => g.you) ? el('div', { class: 'sn-sh', text: 'You' }) : null, ...list.filter((g) => g.you).map(item),
        list.length ? null : el('p', { class: 'sn-none', text: 'No setting matches.' })));
    nav.hidden = !this.isOpen();
  }

  show(group, section) {
    const g = GROUPS.find((x) => x.id === group);
    this.group = group;
    this.renderNav();
    this.setTitle('Settings');
    // On a phone the sidebar is a drawer: a group picker at the top of the page as well.
    const pick = el('select', { class: 'input sp-pick only-phone', 'aria-label': 'Settings group' }, ...this.groups().map((x) => el('option', { value: x.id, text: x.title, selected: x.id === group ? 'selected' : null })));
    pick.addEventListener('change', () => this.open(pick.value));
    const body = el('div', { class: 'sp-body', id: 'settings-panels', 'data-group': group });
    this.page.replaceChildren(el('div', { class: 'sp-inner' }, pick, el('h1', { class: 'sp-h1', text: g.title }), el('p', { class: 'sp-lead', text: this.groupLead(g) }), body));
    this.page.scrollTop = 0; if (this.thread.parentElement) this.thread.parentElement.scrollTop = 0;
    const secs = g.sections.filter((x) => this.allowed(x));
    for (const id of secs) {
      const box = el('section', { class: 'sp-sec', 'data-section': id }, el('p', { class: 'muted', text: 'Loading' }));
      body.append(box);
      const fn = this[`panel_${id.replace(/-/g, '_')}`];
      Promise.resolve(fn ? fn.call(this) : null).then((node) => {
        if (node) box.replaceChildren(node); else box.remove();
        if (section && id === section) box.scrollIntoView({ block: 'start' });
      }).catch((e) => box.replaceChildren(el('div', { class: 'notice', text: e.message })));
    }
  }
  groupLead(g) {
    if (g.id === 'ai' && this.local) return 'One setup for everything in this app: conversations, projects and Quick ask.';
    return g.lead;
  }

  async loadSettings() { this.settings = await api.get('/api/settings'); return this.settings; }

  async save(patch) {
    this.settings = await api.patch('/api/settings', patch);
    if (this.onSettingsChanged) this.onSettingsChanged(this.settings);
    return this.settings;
  }

  async panel_defaults() {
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
      el('h3', { text: 'Default model and instructions' }),
      el('p', { class: 'lead', text: this.local ? 'These apply to every conversation in this app. The model menu in a conversation changes it for that conversation only.' : 'These apply to every conversation in every Teknik app. The model menu in a conversation changes it for that conversation only.' }),
      el('label', { class: 'field' }, el('span', { text: 'Custom instructions' }), ta,
        el('span', { class: 'hint', text: 'Teknik reads these before every reply, along with everything in Memory.' })),
      el('label', { class: 'field' }, el('span', { text: 'Default model for conversations' }), sel),
      this.local ? null : el('label', { class: 'field' }, el('span', { text: 'Chat history: newest messages sent word for word (0 = all)' }), recent,
        el('span', { class: 'hint', text: 'Long chats stay fast and fit the model. Tool approvals are always sent word for word.' })),
      this.local ? null : el('div', { class: 'field' }, el('div', { class: 'row' }, summarize, el('span', { text: 'Summarize older messages with the Quick model instead of leaving them out' }))),
      el('div', { class: 'panel-actions' }, saveBtn, note));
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
    // Permission modes (docs/plans/permission-modes.md): the mode new chats and projects start in, and Auto's check.
    const pm = { default_mode: 'auto', model_check: false, bypass_ok: false, ...(s.permissions || {}) };
    const modeSel = el('select', { id: 'set-permission-mode', 'aria-label': 'Default permission mode' },
      ...PERMISSION_MODES.map((m) => el('option', { value: m, text: `${PERMISSION_INFO[m].label}: ${PERMISSION_INFO[m].description}` })));
    modeSel.value = pm.default_mode;
    modeSel.addEventListener('change', async () => {
      const m = modeSel.value;
      if (m === 'bypass' && !pm.bypass_ok) {
        if (!(await confirmBypass())) { modeSel.value = pm.default_mode; return; }
        pm.bypass_ok = true;
      }
      try {
        const out = await this.save({ permissions: { default_mode: m, bypass_ok: pm.bypass_ok } });
        pm.default_mode = m; this.toast(`New chats start in ${PERMISSION_INFO[m].label}`);
        window.dispatchEvent(new CustomEvent('teknik-settings-changed', { detail: out }));
      } catch (e) { modeSel.value = pm.default_mode; this.toast(e.message, 'error'); }
    });
    const checkRow = el('div', { class: 'toggle-row' },
      el('div', { class: 'row-main' }, el('b', { text: 'Check unclear commands with the Quick model' }),
        el('small', { text: 'Auto only. Commands the rules do not know go to the Quick model on their own (never the chat) and run only if it says they are safe. Off: they ask.' })),
      toggle(pm.model_check, async (on, input) => {
        try { await this.save({ permissions: { model_check: on } }); pm.model_check = on; this.toast(on ? 'The Quick model checks unclear commands' : 'Unclear commands ask'); }
        catch (e) { input.checked = !on; this.toast(e.message, 'error'); }
      }, 'Check unclear commands with the Quick model'));
    return el('div', { class: 'panel' },
      el('h3', { text: 'Permissions' }),
      el('label', { class: 'field' }, el('span', { text: 'Mode for new chats and projects' }), modeSel,
        el('span', { class: 'hint', text: 'Each project remembers its own mode, and so does each chat outside a project. Change it in the message box, or press Shift+Tab there.' })),
      checkRow,
      el('p', { class: 'lead', text: 'In Hands-on mode Teknik can use your computer through Teknik Core on it. "Always allow" below works in every mode, on top of it.' }),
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
    // Two sections, one heading each: Link a device (programs waiting for approval come first; approving one adds a
    // key to the list below), then API keys.
    const waiting = await pendingLinksSection({ toast: (m, k) => this.toast(m, k), onChanged: () => load() });
    return el('div', { class: 'panel', 'data-keys': '' }, waiting, el('h3', { text: 'API keys' }),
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

  panel_install() {
    return el('div', { class: 'panel' },
      el('h3', { text: 'Devices and other apps' }),
      el('p', { class: 'lead', text: 'Every Teknik app shares the same conversations, memory and settings. To link a computer that runs models, use Add a computer or provider in Computers and models.' }),
      el('div', { class: 'install-step' },
        el('h4', { text: 'Teknik Code CLI (terminal agent)' }),
        el('p', { text: 'Installs the coding agent in your terminal and connects it to your account. It asks for an API key: make one above.' }),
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
    out.addEventListener('click', async () => { try { await api.logout(); } catch { /* ignore */ } this.leave(); this.onLogout(); });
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

  /* ---------- AI and models: where answers come from (the forms are in Computers and models) ---------- */
  async panel_providers() {
    const rows = [];
    const open = (path) => () => this.openComputers(path);
    if (this.local) {
      const cfg = localCfg.load(); const active = localCfg.activeProvider(cfg);
      for (const p of cfg.providers) rows.push(srow(p.name + (active && active.id === p.id ? ' (default)' : ''), `${p.model || 'no model'} at ${p.baseUrl}`, el('button', { type: 'button', class: 'btn btn-sm', text: 'Edit', onclick: open(`/models/provider/${encodeURIComponent(p.id)}`) })));
    } else {
      const status = this.getStatus() || {};
      const nodes = status.nodes || [];
      // The same count as the sidebar and Computers and models: model files, not roles (js/model-count.js).
      const mine = countModels(nodes);
      if (nodes.length) rows.push(srow(`Teknik Core on ${computerLabel(nodes[0])}${nodes.length > 1 ? ` and ${nodes.length - 1} more` : ''}`, `${modelsText(mine)} on your computers`.replace(/^No models yet on your computers$/, 'No models on your computers yet'), el('button', { type: 'button', class: 'btn btn-sm', text: 'Manage models', onclick: open(`/models/pc/${encodeURIComponent(nodes[0].name)}/models`) })));
      const r = await api.get('/api/providers').catch(() => ({ data: [] }));
      for (const p of r.data) rows.push(srow(p.name, `${p.default_model || 'no model'}${p.has_key ? `, your key ending ${p.key_last4}` : ''}${p.enabled === false ? ', off' : ''}`, el('button', { type: 'button', class: 'btn btn-sm', text: 'Edit', onclick: open(`/models/provider/${p.id}`) })));
    }
    if (!rows.length) rows.push(srow('Nothing answers yet', 'Add a computer that runs Teknik Core, or a provider with your own key.', null));
    if (this.openSetup) rows.push(srow('Set up Teknik', 'The first-run steps again: where your AI runs and which models fit this computer.', el('button', { type: 'button', class: 'btn btn-sm', 'data-action': 'setup.open', text: 'Set up', onclick: () => this.openSetup() })));
    rows.push(el('button', { type: 'button', class: 'srow srow-add', 'data-action': 'add-provider', onclick: open('/models/provider/new') }, el('span', { html: ICONS.plus }), el('span', { text: 'Add a provider: OpenAI, Anthropic, Gemini, LM Studio or any OpenAI-compatible server' })));
    return el('div', { class: 'panel' }, el('h3', { text: 'Where answers come from' }), el('div', { class: 'sgroup' }, ...rows));
  }

  async panel_data() {
    const clear = el('button', { type: 'button', class: 'btn btn-danger', text: 'Delete everything in this browser' });
    clear.addEventListener('click', async () => {
      if (!confirm('Delete all chats, memories, providers and keys stored in this browser? This cannot be undone.')) return;
      const { store } = await import('./local/store.js');
      await store.clearAll();
      try { localStorage.removeItem('teknik.local.v1'); } catch { /* ignore */ }
      location.reload();
    });
    return el('div', { class: 'panel' }, el('h3', { text: 'Your data' }),
      el('p', { class: 'lead', text: 'With your own AI, your conversations, memories, settings and keys live in this app. To keep a copy or move it to another device, download a backup file or pick a place to sync to under Sync and backup, below.' }),
      el('h3', { text: 'Start over', style: 'margin-top:26px' }),
      el('div', { class: 'panel-actions' }, clear));
  }

  async panel_account_local() {
    const items = [el('h3', { text: 'Account' }),
      el('p', { class: 'lead', text: 'You are using your own AI. There is no account: your chats stay in this browser and go only to the providers you set up.' })];
    if (this.coreAvailable()) {
      const b = el('button', { type: 'button', class: 'btn', text: 'Sign in to Teknik Core instead' });
      b.addEventListener('click', () => { this.leave(); this.onUseCore(); });
      items.push(el('div', { class: 'row-list' }, el('div', { class: 'row' }, el('div', { class: 'row-main' }, el('b', { text: 'Teknik Core on this site' }),
        el('small', { text: 'Use its models, tools and synced history. Your local chats stay here.' })), b)));
    }
    return el('div', { class: 'panel' }, ...items);
  }
}

// Desktop tab (desktop app only: notifications, Quick ask shortcut, Open in Teknik, badge) lives in native-os.js.
// General: how Teknik starts and Open in Teknik (desktop only).
Settings.prototype.panel_desktop = function panelDesktop() {
  // WP-W1: in a browser, say what is the desktop app's alone instead of hiding it.
  if (!desktopApp()) {
    if (window.teknikNative) return null;
    return el('div', { class: 'panel' }, el('h3', { text: 'Startup' }), el('div', { class: 'sgroup' },
      srow('Install Teknik from the browser', 'Your browser\'s Install app (in its menu or address bar) gives Teknik its own window and icon.', null),
      srow('Start when I sign in, the tray and Open in Teknik', 'Need the Teknik desktop app.', null)));
  }
  const parts = [];
  // Start with my computer: Teknik's own login item, asked through the bundled page (core_here_*_autostart). A Teknik
  // Core's page in the app cannot ask (native.rs allows core_here_* on the bundled page only): it says where to change
  // it instead of showing nothing (or "null").
  const inv = window.__TAURI__ && window.__TAURI__.core;
  const n = window.teknikNative;
  const LEAD = 'Teknik opens in the tray, so Quick ask and Teknik Core on this computer are ready.';
  if (inv && hereAvailable()) {
    const box = el('input', { type: 'checkbox', 'aria-label': 'Start Teknik when I sign in', 'data-autostart': '1' });
    const row = srow('Start Teknik when I sign in', LEAD, el('label', { class: 'switch' }, box, el('span')));
    inv.invoke('core_here_get_autostart').then((on) => { box.checked = !!on; })
      .catch(() => row.replaceWith(srow('Start Teknik when I sign in', 'Not available on this computer right now.', null)));
    box.addEventListener('change', () => inv.invoke('core_here_set_autostart', { enabled: box.checked }).catch((e) => { box.checked = !box.checked; this.toast(String(e), 'error'); }));
    parts.push(row);
  } else if (n && n.apiVersion >= 2 && typeof n.openComputer === 'function' && n.features && n.features.coreHere !== false) {
    parts.push(srow('Start Teknik when I sign in', 'Set in This computer, under Settings.', el('button', { type: 'button', class: 'btn btn-sm', 'data-autostart-open': '1', text: 'Open', onclick: () => n.openComputer('settings') })));
  } else {
    parts.push(srow('Start Teknik when I sign in', 'Not available in this version of Teknik.', null));
  }
  const os = nativeOs() ? desktopPanel({ toast: this.toast, parts: ['openWith'] }) : null;
  if (!parts.length && !os) return null;
  return el('div', { class: 'panel' }, el('h3', { text: 'Startup' }), parts.length ? el('div', { class: 'sgroup' }, ...parts) : null, os);
};
Settings.prototype.panel_updates = function panelUpdates() {
  const n = window.teknikNative;
  // WP-M1: the phone apps have no updater: a new APK installs over the old one; a sideloaded iPhone app is refreshed
  // and updated in the person's own sideloading tool.
  const phone = n && n.apiVersion >= 2 && (n.platform === 'android' || n.platform === 'ios') ? n.platform : null;
  if (phone) {
    return el('div', { class: 'panel' }, el('h3', { text: 'Updates' }), el('div', { class: 'sgroup' },
      srow(`Teknik for ${phone === 'android' ? 'Android' : 'iPhone and iPad'} ${n.version}`, phone === 'android'
        ? 'New versions are on teknik.sh/download. Install the new APK over this one; your settings stay.'
        : 'Sideloaded with your own Apple ID: refresh it in your sideloading tool before 7 days pass. Install a newer .ipa from teknik.sh/download the same way.', null)));
  }
  if (!(n && n.apiVersion >= 2 && typeof n.checkUpdates === 'function' && n.autoUpdates !== null && n.autoUpdates !== undefined)) {
    const status = this.getStatus() || {};
    return el('div', { class: 'panel' }, el('h3', { text: 'Updates' }), el('div', { class: 'sgroup' },
      srow('Teknik in the browser', this.local ? 'This page is always the newest version the site serves.' : `It is the version your Teknik Core runs${status.version ? ` (${status.version})` : ''}. Update Teknik Core to update it.`, null)));
  }
  const auto = toggle(n.autoUpdates, (on) => n.setAutoUpdates(on), 'Check for updates automatically');
  return el('div', { class: 'panel', 'data-section-id': 'updates' }, el('h3', { text: 'Updates' }), el('div', { class: 'sgroup' },
    srow('Check for updates automatically', 'Teknik only checks. It always asks before downloading or installing anything.', auto),
    srow(`Teknik ${n.version || ''}`.trim(), 'Look for a newer version now.', el('button', { type: 'button', class: 'btn btn-sm', text: 'Check for updates', onclick: () => { n.checkUpdates(); this.toast('Checking for updates'); } }))));
};
// About > Teknik Core: say when a newer Teknik Core comes with this app (docs/desktop.md, Updates). In the bundled
// page: the pack that runs, the one that downloads or is ready, and Restart. On Teknik Core's own page in the app
// (it runs on this computer, older than the app): where to update it.
function coreUpdateRow(row, status, n, toast) {
  const sub = row.querySelector('small');
  const set = (text, control, state) => { if (sub) sub.textContent = text; row.dataset.coreUpdate = state; if (control) row.append(el('div', { class: 'srow-c' }, control)); };
  if (hereAvailable()) {
    hereStatus().then((st) => {
      const u = packUpdate(st); if (!u) return;
      set(packUpdateText(u), el('button', { type: 'button', class: 'btn btn-sm', text: 'Restart Teknik Core', onclick: () => restartCore().then(() => toast('Restarting Teknik Core')).catch((e) => toast(String(e), 'error')) }), u.ready ? 'ready' : 'downloading');
    });
    return;
  }
  if (n && n.version && status.version && coreIsHere() && cmpVersion(status.version, n.version) < 0 && typeof n.openComputer === 'function') {
    set(`Version ${status.version}. Teknik ${n.version} comes with a newer Teknik Core: open This computer to restart it with the new version.`,
      el('button', { type: 'button', class: 'btn btn-sm', text: 'Open This computer', onclick: () => n.openComputer('home') }), 'older');
  }
}

Settings.prototype.panel_about = function panelAbout() {
  const status = this.getStatus() || {};
  const n = window.teknikNative;
  const rows = [];
  if (n && n.version) rows.push(srow('Teknik', `Version ${n.version}`, null));
  if (!this.local) {
    const core = srow('Teknik Core', `Version ${status.version || 'unknown'}`, null);
    rows.push(core);
    coreUpdateRow(core, status, n, this.toast);
  }
  rows.push(srow('Help and source', 'Teknik is open source. Your data stays on the computers and providers you pick.', null));
  return el('div', { class: 'panel' }, el('h3', { text: 'About' }), el('div', { class: 'sgroup' }, ...rows));
};

// Appearance: light or dark, accent, see-through sidebar, density, fonts. Kept in this app (localStorage).
Settings.prototype.panel_theme = function panelTheme() {
  const cards = el('div', { class: 'theme-cards', role: 'radiogroup', 'aria-label': 'Theme' });
  const draw = () => cards.replaceChildren(...[['system', 'Match system'], ['light', 'Light'], ['dark', 'Dark']].map(([v, t]) => {
    const on = themeChoice() === v;
    const b = el('button', { type: 'button', role: 'radio', class: `theme-card t-${v}`, 'aria-checked': String(on), 'data-theme-choice': v },
      el('span', { class: 'tc-preview', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')), el('span', { class: 'tc-label' }, on ? el('span', { class: 'tc-dot' }) : null, t));
    b.addEventListener('click', () => { setTheme(v); draw(); });
    return b;
  }));
  draw();
  // The old select stays for keyboards and tests that pick by value.
  const sel = el('select', { id: 'set-theme', class: 'sr-only', 'aria-label': 'Appearance', tabindex: '-1' },
    el('option', { value: 'system', text: 'Match the system' }), el('option', { value: 'light', text: 'Light' }), el('option', { value: 'dark', text: 'Dark' }));
  sel.value = themeChoice(); sel.addEventListener('change', () => { setTheme(sel.value); draw(); });
  return el('div', { class: 'panel' }, el('h3', { text: 'Theme' }), cards, sel);
};
const ACCENTS = [['system', 'Your system colour'], ['teal', 'Teknik teal'], ['blue', 'Blue'], ['violet', 'Violet'], ['orange', 'Orange'], ['slate', 'Slate']];
Settings.prototype.panel_look = function panelLook() {
  const look = lookChoice();
  const sw = el('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Accent colour' });
  const drawSw = () => sw.replaceChildren(...ACCENTS.map(([v, t]) => el('button', { type: 'button', role: 'radio', class: `swatch a-${v}`, title: t, 'aria-label': t, 'aria-checked': String(lookChoice().accent === v),
    onclick: () => { setLook({ accent: v }); drawSw(); } })));
  drawSw();
  const vib = document.documentElement.dataset.vibrancy;
  const n = window.teknikNative;
  const rows = [srow('Accent colour', 'Buttons, selection and the Hands-on frame. The first one is your system\'s, when it has one.', sw)];
  if (vib || (n && (n.platform === 'windows' || n.platform === 'macos'))) {
    rows.push(srow('See-through sidebar', n && n.platform === 'macos' ? 'Uses the macOS sidebar material' : 'Uses Mica on Windows 11', toggle(!look.solidSidebar, (on) => setLook({ solidSidebar: !on }), 'See-through sidebar')));
  }
  const seg = el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Density' });
  const drawSeg = () => seg.replaceChildren(...[['compact', 'Compact'], ['comfortable', 'Comfortable']].map(([v, t]) => el('button', { type: 'button', role: 'radio', 'aria-checked': String((lookChoice().density || 'compact') === v), text: t, onclick: () => { setLook({ density: v }); drawSeg(); } })));
  drawSeg();
  rows.push(srow('Density', 'Compact fits more conversations and files on screen', seg));
  const font = getComputedStyle(document.documentElement).getPropertyValue('--font-ui').split(',')[0].replace(/["']/g, '').trim();
  rows.push(srow('Fonts', `The system font for text (${font || 'system'}); the editor font for code is set under Editor.`, null));
  return el('div', { class: 'panel' }, el('h3', { text: 'Look and feel' }), el('div', { class: 'sgroup' }, ...rows));
};

// Computers: the page that has them, and which computer Hands-on uses.
Settings.prototype.panel_engines = function panelEngines() {
  const status = this.getStatus() || {};
  const nodes = status.nodes || [];
  return el('div', { class: 'panel' }, el('h3', { text: 'Computers and models' }), el('div', { class: 'sgroup' },
    srow(this.local ? 'Your providers, and This computer in the desktop app' : nodes.length ? `${nodes.map((x) => x.name).join(', ')} online` : 'No computer online',
      'Models, GPU, folders, Teknik Core on or off, logs, health and tuning for each computer, and your providers.',
      el('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-action': 'open-computers', text: 'Open Computers and models', onclick: () => this.openComputers('/models') }))));
};
// Phone link (contracts section 46): on a Core, link a phone with a code; on a linked phone, which computer it uses.
// Where this phone keeps its link key (contracts 46.8), in plain words.
const KEY_PLACES = {
  keystore: 'Kept in Android\'s secure key storage on this phone. It never leaves the phone.',
  keychain: 'Kept in the iPhone Keychain on this device. It never leaves the phone.',
  app: 'Kept in Teknik\'s own storage on this device. This device has no secure key storage that Teknik can use.',
};
/** The sheet with the code: "Use Teknik on your phone". */
export function openPhoneLinkSheet(toast) {
  const p = computerPanel(coreLinkApi(api), { toast });
  sheet('Use Teknik on your phone', p.node, { wide: true, onClose: () => p.stop() });
}
Settings.prototype.panel_phone = function panelPhone() {
  const id = linkTransport.idOfChoice(savedChoice());
  if (linkedPhone() && id) {
    const rec = linkTransport.record(id) || { name: 'your computer' };
    const st = linkTransport.linkState();
    const how = st.state === 'connected' ? (st.via === 'relay' ? 'Connected through the relay' : 'Connected on this Wi-Fi') : st.state === 'connecting' ? 'Connecting' : 'Not connected right now';
    return el('div', { class: 'panel', 'data-section-id': 'phone' }, el('h3', { text: 'This phone' }), el('div', { class: 'sgroup' },
      srow(`Linked to ${rec.name}`, `${how}. Chats, approvals, folders and models all come from that computer.`,
        el('button', { type: 'button', class: 'btn btn-sm', 'data-action': 'phone.unlink', text: 'Unlink this phone', onclick: () => {
          if (!confirm(`Unlink this phone from ${rec.name}? To use it again, scan a new code.`)) return;
          linkTransport.forget(id); saveChoice(null); location.reload();
        } })),
      srow('Link key', KEY_PLACES[linkTransport.keyStorage()] || KEY_PLACES.app)));
  }
  if (this.local) return null;
  return el('div', { class: 'panel', 'data-section-id': 'phone' }, el('h3', { text: 'Your phone' }), el('div', { class: 'sgroup' },
    srow('Use Teknik on your phone', 'Show a code here and scan it with the Teknik app on your phone. It reaches this computer at home and away, with nothing to type.',
      el('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-action': 'phone.link', id: 'open-phone-link', text: 'Link a phone', onclick: () => openPhoneLinkSheet(this.toast) }))));
};
Settings.prototype.panel_handson = async function panelHandsOn() {
  const s = await this.loadSettings();
  const def = await this.defaultComputerRow(s);
  const share = this.shareModelsRow(s);
  if (!def && !share) return null;
  return el('div', { class: 'panel' }, el('h3', { text: 'Hands-on' }), def, share);
};

// Notifications and the badge (desktop); the shortcut list and Quick ask; the editor.
Settings.prototype.panel_notify = function panelNotify() {
  if (!nativeOs()) return this.webNotifyPanel();
  return desktopPanel({ toast: this.toast, parts: ['notifications', 'badge'], title: 'Desktop notifications' });
};
// WP-W1: in a browser, notifications from this page (opt-in, the browser asks once) and the badge on the installed
// app's icon. Allow and Deny on a notification need the desktop app; a click opens the page that waits.
Settings.prototype.webNotifyPanel = function webNotifyPanel() {
  const rows = [];
  const phoneApp = typeof window.teknikAndroidNotify === 'string'; // the Android app shows them (MainActivity.kt)
  if (webOs.canNotify()) {
    const blocked = webOs.notifyPermission() === 'denied';
    const sw = toggle(webOs.notifyOn() && !blocked, async (on, input) => {
      const now = await webOs.setNotify(on);
      input.checked = now;
      if (on && !now) this.toast(phoneApp ? 'Android did not allow notifications. Allow them for Teknik in Android\'s settings, under Apps.' : 'The browser did not allow notifications. Allow them for this site in the browser\'s site settings.', 'error');
    }, phoneApp ? 'Notifications' : 'Notifications from this page');
    sw.querySelector('input').dataset.webNotify = '1';
    if (phoneApp) rows.push(srow('Notifications', blocked ? 'Android blocks notifications for Teknik. Allow them in Android\'s settings (Apps, Teknik, Notifications), then turn this on.'
      : 'Approvals waiting and long answers ready, while Teknik is open in the background. Android asks once. After a while in the background Android may pause Teknik, and then nothing arrives until you open it again.', sw));
    else rows.push(srow('Notifications from this page', blocked ? 'The browser blocks notifications for this site. Allow them in its site settings, then turn this on.'
      : 'Approvals waiting and long answers ready, while Teknik is open in the background. The browser asks once.', sw));
  } else rows.push(srow('Notifications', 'This browser cannot show notifications from a page.', null));
  if (!phoneApp) rows.push(srow('Count on the app icon', webOs.canBadge() ? 'When Teknik is installed from the browser, its icon shows how many things wait for you.' : 'This browser cannot put a count on the app icon.', null));
  rows.push(srow('In the Teknik desktop app', 'Allow and Deny right on the notification, and finished downloads.', null));
  return el('div', { class: 'panel', 'data-section-id': 'notify' }, el('h3', { text: 'Notifications' }), el('div', { class: 'sgroup' }, ...rows),
    this.local ? null : el('p', { class: 'hint', text: 'Notifications on your phone, even with Teknik closed, are under Tools and connections.' }));
};
Settings.prototype.panel_quickask = function panelQuickAsk() {
  if (!nativeOs()) {
    return el('div', { class: 'panel' }, el('h3', { text: 'Quick ask' }), el('div', { class: 'sgroup' },
      srow('From the app icon', 'Install Teknik from the browser, then right-click (or long-press) its icon: New conversation, Quick ask and Open a project.', null),
      srow('A hotkey from anywhere', 'Needs the Teknik desktop app: a browser cannot listen for keys while it is in the background.', null)));
  }
  return desktopPanel({ toast: this.toast, parts: ['quickAsk'], title: 'Quick ask' });
};
Settings.prototype.panel_keys_list = function panelKeysList() {
  const list = commands.list ? commands.list().filter((c) => c.keys) : [];
  const rows = list.map((c) => srow(c.title, c.hint || null, el('kbd', { class: 'skbd', text: commands.keyLabel(c.keys) })));
  return el('div', { class: 'panel' }, el('h3', { text: 'Keyboard shortcuts' }),
    el('p', { class: 'lead', text: 'Every command is also in Search everything (Ctrl+K, or Cmd+K on a Mac).' }), el('div', { class: 'sgroup' }, ...rows));
};
Settings.prototype.panel_editor = function panelEditor() {
  const n = window.teknikNative;
  const code = n && n.apiVersion >= 2 && n.features && n.features.code;
  // WP-W1: in a browser signed in to a Teknik Core, the editor is Code in the browser (/code/).
  const web = !n && !this.local;
  return el('div', { class: 'panel' }, el('h3', { text: 'Editor' }), el('div', { class: 'sgroup' },
    srow('Font, tabs, autosave and language servers', code ? 'These are kept with the editor: open a project, then its gear.'
      : web ? 'These are kept with the editor in this browser: open a project, then its gear. Language servers need the desktop app.' : 'The editor is in the Teknik desktop app.',
      code && typeof n.openCode === 'function' ? el('button', { type: 'button', class: 'btn btn-sm', text: 'Open the editor', onclick: () => n.openCode() })
        : web ? el('a', { class: 'btn btn-sm', href: '/code/', text: 'Open Code' }) : null)));
};

// Data and backups: the Teknik Core this app uses, as a plain field (Change server).
Settings.prototype.panel_server = function panelServer() {
  const n = window.teknikNative;
  const desktop = n && n.apiVersion >= 2 && typeof n.changeServer === 'function';
  const where = this.local ? 'Your own AI, no server' : (/^https?:$/.test(location.protocol) ? location.host : 'Teknik Core');
  return el('div', { class: 'panel' }, el('h3', { text: 'Teknik Core' }), el('div', { class: 'sgroup' },
    srow('Server', desktop ? 'The Teknik Core this app uses. Changing it keeps everything on the old one.' : 'The Teknik Core this page comes from.',
      el('div', { class: 'srow-c2' }, el('code', { class: 'server-addr', text: where }),
        desktop ? el('button', { type: 'button', class: 'btn btn-sm', id: 'set-change-server', text: 'Change server', onclick: () => n.changeServer() }) : null))));
};

// Security tab (two-step sign-in, passkeys, devices) lives in security.js.
Settings.prototype.panel_security = function panelSecurity() { return securityPanel(this); };
// Connections tab (email, calendar, notifications) lives in connections.js.
Settings.prototype.panel_connections = function panelConnections() { return connectionsPanel(this); };
Settings.prototype.panel_activity = function panelActivity() { return auditPanel(this); };
// Sync and backup (own-AI mode) and Backups (Core) live in cloud-panel.js.
Settings.prototype.panel_cloud = function panelCloud() { return cloudPanel(this); };
Settings.prototype.panel_backups = function panelBackups() { return backupsPanel(this); };

