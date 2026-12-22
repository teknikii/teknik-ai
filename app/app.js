// Teknik (the app): entry point.
import { guardPlainHttp } from './js/plain-http.js';
import { api, streamMessage, setUnauthorizedHandler, setBackend, backendKind, savedMode, saveMode, detect } from './js/api.js';
import * as localCfg from './js/local/config.js';
import { el, ICONS, TurnView, renderUserMessage, renderStored } from './js/render.js';
import { Recorder, toWav16k } from './js/voice.js';
import { Settings, openPhoneLinkSheet } from './js/settings.js';
import { createProjects } from './js/projects.js';
import { attachPrompts } from './js/prompts.js';
import { secondStepForm } from './js/security.js';
import { createCrew } from './js/crew.js';
import { createStudio } from './js/studio.js';
import { createLinkPage } from './js/link.js';
import { createLive } from './js/live.js'; // WP-R5a: live sessions page + sidebar list
import { createWaiting } from './js/waiting.js';
import { createDeviceAsk } from './js/device-ask.js';
import * as webProjects from './js/web-projects.js'; // WP-W1: projects opened with Code in the browser
import * as webOs from './js/web-os.js'; // WP-W1: browser notifications (opt-in) and the app badge
import { openProjectSheet } from './js/open-project.js'; // RD3: Open a project (this computer, a linked computer, SSH) // RD3: Waiting for you, every pending approval in one list
import { createComputerFiles, pathOf as computerPath } from './js/computer-files.js'; // WP-R4: a computer's folders
import * as nos from './js/native-os.js'; // WP-U2b: desktop notifications, badge, Quick ask, Open in Teknik
import * as commands from './js/commands.js'; // RD1: one command registry (palette, app menu, shortcuts, right-click)
import { createPalette } from './js/palette.js';
import { setupShell, setTheme, themeChoice, native as nativeDesktop } from './js/shell.js';
import { setupMobile, ready as mobileReady, shareParts } from './js/mobile.js'; // WP-M1: phones and foldables
import { createComputers } from './js/computers.js'; // RD2: Computers and models
import { createSetup } from './js/setup-sheet.js'; // RD2: first run as a sheet in this window
import { hereAvailable, setServedByCore } from './js/here.js';
import { initPhoneCore, smokeCore, phoneCoreHere, phoneComputer, androidNative } from './js/android-core.js'; // Teknik Core on an Android phone
import { countModels, modelsText, providerModels } from './js/model-count.js';
import { computerLabel } from './js/this-computer.js';
import { permissionPicker, planBar, HINTS as PERMISSION_HINTS } from './js/permission-picker.js'; // permission modes (docs/plans/permission-modes.md)
import { MODE_INFO as PERMISSION_INFO } from './js/permissions.js';
import { isBundled, savedChoice, currentChoice, nativeGo, connectCore, saveChoice } from './js/connect.js';
import * as linkTransport from './js/link-transport.js'; // Phase 19: this phone linked to a computer (contracts 46)
import { setTransport } from './js/api.js';
import { startLinkMedia, stopLinkMedia } from './js/link-media.js'; // pictures and downloads through the link (contracts 46.6)
guardPlainHttp(); // phone apps: plain http only inside your own network (contracts 47.6)

const $ = (sel) => document.querySelector(sel);
let projectsUI = null; // set once the projects module is wired (below)
let crewUI = null;     // Teknik Crew pages under /crew (core mode only)
let studioUI = null;   // Image Studio under /images (core mode only)
let linkUI = null;     // Link a device under /link (core mode only)
let waitingUI = null;  // RD3: Waiting for you page (/waiting)
let liveUI = null;     // WP-R5a: shared terminal sessions under /live/<id> (core mode only)
let filesUI = null;    // WP-R4: a computer's folders under /computers/<name> (core mode, owner only)
const coarse = matchMedia('(pointer: coarse)').matches;

const state = {
  status: null,
  settings: null,
  conversations: [],
  conv: null,            // current conversation object (without messages)
  draftModel: null,      // model for a chat not created yet
  draftMode: 'chat',
  draftComputer: null,   // computer Hands-on uses in a chat not created yet (null: the default), contracts section 31
  computers: null,       // GET /api/computers: {data:[computer], default} (owner, core mode), or null
  streaming: null,       // {controller, turn}
  attachments: [],       // {id?, url?, file, preview, uploading, failed}
  search: '',
  audio: null,
  coreAvailable: false,
  draftProject: null,    // project for a chat not created yet
  draftPermission: null, // permission mode for a chat (outside a project) not created yet; null: the default
  projectPage: null,     // id of the project page being shown
};

const ui = {
  boot: $('#boot'), login: $('#login'), shell: $('#shell'), hint: $('#composer-hint'),
  convList: $('#conv-list'), thread: $('#thread'), scroll: $('#thread-scroll'),
  input: $('#input'), send: $('#send-btn'), composer: $('#composer'), attachments: $('#attachments'),
  fileInput: $('#file-input'), attach: $('#attach-btn'), mic: $('#mic-btn'), rec: $('#rec-indicator'), recTime: $('#rec-time'),
  modelSelect: $('#model-select'), modeButtons: [...document.querySelectorAll('#place-menu [data-mode]')],
  title: $('#topbar-title'), banner: $('#cowork-banner'), bannerText: $('#cowork-text'), bannerPick: $('#cowork-computer'),
  pill: $('#status-pill'), pillSub: $('#status-sub'), jump: $('#jump-bottom'), drop: $('#drop-overlay'), scrim: $('#scrim'),
  projectList: $('#project-list'),
  place: $('#place'), placeChip: $('#place-chip'), placeMenu: $('#place-menu'), placeLabel: $('#place-label'),
  working: $('#working-chip'), workingText: $('#working-text'), waiting: $('#waiting-nav'), waitingCount: $('#waiting-count'),
};
const shell = setupShell();

/* ---------- toasts ---------- */
// WP-M1: window size classes, the hinge on foldables, Back closes the drawer, Share to Teknik. Before the popstate
// handler below, so Back can close an open drawer without re-routing.
setupMobile();

function toast(message, kind = '') {
  const t = el('div', { class: `toast ${kind}`, text: message });
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'error' ? 5000 : 2600);
}

/* ---------- auth ---------- */
setUnauthorizedHandler(() => showLogin());

// GET /api/device/here: this Core runs in the Teknik app on this computer (core/api/device.js).
async function approveHere() {
  try { const r = await fetch('/api/device/here', { headers: { accept: 'application/json' } }); return r.ok && (await r.json()).approve_in_app === true; } catch { return false; }
}
function showApproveHere() {
  ui.boot.hidden = true; ui.shell.hidden = true; ui.login.hidden = false;
  const code = new URLSearchParams(location.search).get('code') || '';
  const card = el('div', { class: 'login-card link-here', role: 'status' },
    el('div', { class: 'login-logo', 'aria-hidden': 'true' }, el('span', { class: 'logo-mark', 'aria-hidden': 'true' })),
    el('h1', { text: 'Approve this in the Teknik app on this computer' }),
    el('p', { class: 'muted', text: 'The Teknik app shows the request with the same code. Check the code and press Allow there. No password is needed.' }),
    ...(/^[A-Z0-9-]{8,9}$/i.test(code) ? [el('p', { class: 'link-here-code', text: code.toUpperCase() })] : []),
    el('p', { class: 'muted small', text: 'You can close this tab.' }));
  $('#login-form').hidden = true;
  ui.login.querySelector('.link-here')?.remove();
  ui.login.append(card);
}

function showLogin() {
  stopStreaming();
  setBackend('core'); document.body.classList.remove('local-mode');
  ui.boot.hidden = true; ui.shell.hidden = true; ui.login.hidden = false; setupUI.close();
  $('#login-form').hidden = false; ui.login.querySelector('.link-here')?.remove();
  setTimeout(() => $('#login-password').focus(), 50);
}

/* ---------- a phone linked to a computer (contracts section 46) ---------- */
// Every Core request goes through the encrypted phone link; the UI is the same as when signed in to a Core.
async function enterLinked(id, { conn = null } = {}) {
  const rec = linkTransport.record(id);
  if (!rec) { saveChoice(null); setBackend('local'); document.body.classList.add('local-mode'); showSetup('first'); return; }
  stopStreaming();
  linkTransport.use(rec);
  if (conn) linkTransport.adopt(conn);
  setTransport(linkTransport.linkFetch);
  startLinkMedia((p) => linkTransport.linkFetch(p));
  setBackend('core'); document.body.classList.remove('local-mode'); document.body.classList.add('linked-mode');
  ui.boot.hidden = false;
  try { await linkTransport.ensure(); } catch (e) {
    ui.boot.hidden = true;
    setTransport(null); stopLinkMedia(); setBackend('local'); document.body.classList.add('local-mode');
    const why = e && e.code === 'unlinked' ? `${rec.name} unlinked this phone. Link it again.` : e && e.code === 'key_missing' ? e.message : `Could not reach ${rec.name}. Check that it is on and Teknik is open on it, then try again.`;
    showSetup('change', { error: why, linkError: true });
    return;
  }
  ui.boot.hidden = true; ui.login.hidden = true;
  // The private key into the phone's secure storage (Android Keystore, iOS Keychain), once; elsewhere it stays put.
  linkTransport.secureRecord(linkTransport.record(id)).catch((err) => console.warn('[phone link] key stays in app storage:', err.message));
  await startApp();
}
function onPhoneLinked(record, conn) {
  saveChoice(linkTransport.choiceFor(record.device_id));
  toast(`Linked to ${record.name}`);
  enterLinked(record.device_id, { conn });
}
// A teknik://link?... link opened from the camera app (Android hands it over): link with it, no typing.
function takePendingLink() {
  const t = window.teknikPendingLink; if (!t) return;
  window.teknikPendingLink = null;
  setupUI.open(currentChoice() ? 'change' : 'first', { link: t });
}
window.addEventListener('teknik-phone-link', takePendingLink);

/* ---------- local mode: your own AI ---------- */
function enterLocal({ quiet = false } = {}) {
  stopStreaming();
  setBackend('local');
  document.body.classList.add('local-mode');
  ui.hint.textContent = 'Answers come from the AI you set up. Conversations stay on this device.';
  const cfg = localCfg.load();
  if (!cfg.providers.length && !quiet) { showSetup(); return; }
  startApp();
}

// No AI yet (RD2): the app opens behind the first-run sheet, which asks where the AI runs.
function showSetup(mode = 'first', opts) {
  startApp();
  setupUI.open(mode, opts);
}

$('#use-local').addEventListener('click', () => { saveMode('local'); ui.login.hidden = true; enterLocal(); });

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = $('#login-password').value;
  const err = $('#login-error');
  const btn = e.submitter || e.target.querySelector('button[type="submit"]');
  err.hidden = true; btn.disabled = true;
  try {
    const r = await api.login(pw);
    $('#login-password').value = '';
    if (r && r.needs_2fa) { showSecondStep(r); return; }
    ui.login.hidden = true;
    await startApp();
  } catch (ex) {
    err.textContent = ex.status === 429 ? 'Too many tries. Wait a few minutes and try again.' : (ex.status === 401 ? 'That password is not right.' : ex.message);
    err.hidden = false;
  } finally { btn.disabled = false; }
});

// Two-step sign-in: the password was right, now ask for a code or a passkey.
function showSecondStep({ ticket, methods }) {
  const pwForm = $('#login-form');
  const done = () => { step.remove(); pwForm.hidden = false; };
  const step = secondStepForm({
    ticket, methods,
    onDone: async () => { done(); ui.login.hidden = true; await startApp(); },
    onBack: () => { done(); setTimeout(() => $('#login-password').focus(), 30); },
  });
  pwForm.hidden = true;
  ui.login.append(step);
}

/* ---------- status ---------- */
let statusTimer = null;
async function refreshStatus() {
  try {
    state.status = await api.status();
    if (backendKind() !== 'local') state.computers = await api.get('/api/computers').catch(() => null); // owner only: others get null
    if (filesUI) filesUI.setComputers(state.computers && state.computers.data); // WP-R4
  } catch (e) {
    if (e.status === 401) return;
    state.status = state.status ? { ...state.status, nodes: [], offlineCore: true } : { nodes: [], models: [], features: {}, offlineCore: true };
  }
  renderStatus();
}

function renderStatus() {
  const s = state.status || {};
  if (backendKind() === 'local') {
    const p = (s.providers || []).find((x) => x.id === s.active) || (s.providers || [])[0];
    ui.pill.dataset.state = p && p.ok ? 'online' : 'offline';
    ui.pill.querySelector('.label').textContent = p ? (p.ok ? p.name : `${p.name} not reachable`) : 'No AI set up';
    ui.pill.title = p && !p.ok && p.error ? p.error : 'Your AI provider';
  } else
  {
  const node = (s.nodes || [])[0];
  if (s.offlineCore) { ui.pill.dataset.state = 'offline'; ui.pill.querySelector('.label').textContent = 'Server unreachable'; }
  else if (node) {
    const inst = node.installed || (node.capabilities && node.capabilities.installed);
    ui.pill.dataset.state = 'online'; ui.pill.querySelector('.label').textContent = `${node.name} online`;
    ui.pill.title = `Teknik Core on ${computerLabel(node)}.${inst && inst.names && inst.names.length ? ` Models: ${inst.names.join(', ')}` : ''}`;
  }
  else if ((s.models || []).some((m) => m.available)) {
    // No computer connected, but a cloud or self-hosted provider in Core can answer.
    const provs = (s.providers || []).filter((p) => p.enabled !== false).map((p) => p.name).filter(Boolean);
    ui.pill.dataset.state = 'online'; ui.pill.querySelector('.label').textContent = 'AI ready';
    ui.pill.title = provs.length ? `Answering with: ${provs.join(', ')}` : 'A model is available';
  }
  else { ui.pill.dataset.state = 'offline'; ui.pill.querySelector('.label').textContent = 'No computer online'; ui.pill.title = nativeComputer() ? 'Click to run models on this computer, or add a provider in Settings' : 'Start Teknik Core on your computer, or add a provider in Settings'; }
  }
  ui.pillSub.textContent = statusSub(s);
  const f = s.features || {};
  ui.mic.hidden = !f.voice_in || !Recorder.supported();
  document.body.classList.toggle('no-tts', !f.voice_out);
  document.querySelectorAll('.speak-btn').forEach((b) => { b.hidden = !f.voice_out; });
  renderModelSelect();
  renderBanner();
}

// The second line of the "where your AI runs" strip at the foot of the sidebar.
function statusSub(s) {
  if (backendKind() === 'local') return (s.providers || []).length ? 'Your own AI, from this browser' : 'Set up your AI';
  if (s.offlineCore) return 'Check the address in Settings';
  // Models = model files on your computers (js/model-count.js), never the roles that point at them.
  const nodes = s.nodes || [];
  const mine = countModels(nodes);
  if (nodes.length > 1) return `and ${nodes.length - 1} more, ${modelsText(mine).replace(/^No models yet$/, 'no models yet')}`;
  if (nodes.length) return modelsText(mine);
  const prov = providerModels(s);
  if (prov) return `${prov} ${prov === 1 ? 'model' : 'models'} ready`;
  return nativeComputer() ? 'Run models here or add a provider' : 'Add a provider in Settings';
}

function currentModel() { return (state.conv && state.conv.model) || state.draftModel || (state.settings && state.settings.default_model) || (state.status && state.status.default_model) || 'main'; }
function currentMode() { return (state.conv && state.conv.mode) || state.draftMode || 'chat'; }

const ROLE_LABEL = { main: 'Main', coder: 'Coder', quick: 'Quick' };

function renderModelSelect() {
  const models = (state.status && state.status.models && state.status.models.length) ? state.status.models : [{ id: currentModel(), available: true }];
  const want = currentModel();
  ui.modelSelect.replaceChildren();
  const ids = new Set(); const groups = new Map();
  for (const m of models) {
    // Old role ids (teknik, teknik-code, teknik-fast) are hidden unless a chat still uses one; they show as their role.
    if (m.deprecated && m.id !== want) continue;
    ids.add(m.id);
    const label = m.label || (m.deprecated && ROLE_LABEL[m.role]) || m.id;
    const opt = el('option', { value: m.id, text: label + (m.available ? '' : ' (offline)'), disabled: !m.available && m.id !== want });
    if (m.group && m.group !== 'teknik') {
      if (!groups.has(m.group)) { const g = el('optgroup', { label: m.group }); groups.set(m.group, g); ui.modelSelect.append(g); }
      groups.get(m.group).append(opt);
    } else ui.modelSelect.append(opt);
  }
  if (!ids.has(want)) ui.modelSelect.append(el('option', { value: want, text: `${backendKind() === 'local' ? localCfg.parseModelId(want).model : want} (offline)` }));
  // Signed in to a Core with nothing that can answer: say where models come from, right in the menu.
  const none = backendKind() !== 'local' && state.status && !state.status.offlineCore && !(state.status.nodes || []).length && !models.some((m) => m.available);
  if (none) {
    const g = el('optgroup', { label: 'No model can answer yet' });
    if (nativeComputer()) g.append(el('option', { value: HELP_RUN_HERE, text: 'Run models on this computer' }));
    g.append(el('option', { value: HELP_PROVIDER, text: 'Add a provider' }));
    ui.modelSelect.append(g);
  }
  // Model picker > Manage models: Computers and models, at the computer that runs the models (RD2).
  ui.modelSelect.append(el('option', { value: HELP_MANAGE, text: 'Manage models...' }));
  ui.modelSelect.value = want;
}
function manageModelsPath() {
  if (hereAvailable()) return '/models/this/models';
  const node = state.status && (state.status.nodes || [])[0];
  return node && backendKind() !== 'local' ? `/models/pc/${encodeURIComponent(node.name)}/models` : '/models';
}
// The "where your AI runs" strip at the foot of the sidebar opens Computers and models (RD2).
// Nothing set up yet (the first-run sheet was closed): the strip opens the sheet again instead.
ui.pill.addEventListener('click', () => { if (noAiSetUp()) { openSetupAgain(); return; } commands.run('view.computers'); });
function noAiSetUp() { return backendKind() === 'local' && !((state.status && state.status.providers) || []).length && !currentChoice(); }
function openComputers(path = '/models') {
  setDrawer(false);
  if (computersUI.open(path)) return;
  // A Teknik Core's web app in the desktop app: This computer is in the app's own page.
  const pc = nativeComputer(); if (pc) pc.openComputer('home');
}
// This computer: here in the desktop app's own page, else the app shows it (a Teknik Core's page cannot).
function openThisComputer(section = 'home') {
  if (hereAvailable()) { openComputers(`/models/this${section === 'home' ? '' : `/${section}`}`); return; }
  const pc = nativeComputer(); if (pc) { setDrawer(false); pc.openComputer(section); }
}
const HELP_RUN_HERE = '__teknik_run_here'; const HELP_PROVIDER = '__teknik_add_provider'; const HELP_MANAGE = '__teknik_manage_models';
// The menu's help entries are actions, not models: run them and put the menu back.
function modelHelp(value) {
  if (value === HELP_RUN_HERE) openThisComputer('models');
  else if (value === HELP_PROVIDER) openComputers('/models/provider/new');
  else if (value === HELP_MANAGE) openComputers(manageModelsPath());
  else return false;
  ui.modelSelect.value = currentModel();
  return true;
}

// The computers Hands-on can use, from /api/computers (or the status list for an older Core or a non-owner).
function handsOnComputers() {
  if (state.computers && Array.isArray(state.computers.data)) return { list: state.computers.data, def: state.computers.default || null };
  const list = ((state.status && state.status.nodes) || []).map((n) => ({ name: n.name, online: true, tools: !!(n.capabilities && n.capabilities.tools && n.capabilities.tools.length), workspace: n.capabilities && n.capabilities.workspace, sandbox: n.capabilities && n.capabilities.sandbox }));
  return { list, def: (state.settings && state.settings.default_computer) || null };
}
function chosenComputer() { return state.conv ? ((state.conv.meta && state.conv.meta.computer) || null) : state.draftComputer; }

// Which computer this chat's Hands-on uses, the same way Core decides (contracts section 31): the chat's choice, else
// the default; never another one. {pc, name, reason: 'ok'|'offline'|'none'|'ambiguous'}.
function handsOnTarget() {
  const { list, def } = handsOnComputers();
  const want = chosenComputer() || def;
  if (want) { const pc = list.find((c) => c.name === want && c.online && c.tools); return pc ? { pc, name: want, reason: 'ok' } : { pc: null, name: want, reason: 'offline' }; }
  const ready = list.filter((c) => c.online && c.tools);
  if (ready.length === 1) return { pc: ready[0], name: ready[0].name, reason: 'ok' };
  return { pc: null, name: null, reason: ready.length ? 'ambiguous' : 'none' };
}

// The "Works on [computer]" picker: the default, then every computer (offline ones say so).
// Which browser the browser_* tools use in this chat (conversations.meta.browser, Phase 18): the AI's own browser on
// the Hands-on computer, or the owner's browser through the Teknik extension.
function renderBrowserPick() {
  const sel = document.getElementById('cowork-browser');
  if (!sel) return;
  const meta = (state.conv && state.conv.meta) || {};
  sel.parentElement.hidden = backendKind() === 'local';
  sel.value = (state.conv ? meta.browser : state.draftBrowser) || 'computer';
  if (!sel.parentElement.hidden) loadBrowserEndpoints().then(() => {
    // Short options ("Its own", "Yours") so the strip never cuts them; the full meaning is the option's tooltip,
    // the select's tooltip, and a hint after it when "Yours" cannot work yet.
    const opt = sel.querySelector('option[value="your-browser"]');
    const own = sel.querySelector('option[value="computer"]');
    if (!opt || !own) return;
    const eps = state.browserEndpoints;
    const on = (eps || []).filter((e) => e.connected);
    const t = handsOnTarget();
    own.title = `The AI opens its own browser on ${t && t.name ? t.name : 'the computer it works on'}`;
    opt.title = eps === null ? 'Your browser, through the Teknik extension (this Teknik Core cannot use it yet)'
      : on.length ? `Your browser, through the Teknik extension: ${on.map((e) => e.name).join(', ')}`
        : eps.length ? 'Your browser, through the Teknik extension (not connected right now)' : 'Your browser, through the Teknik extension (pair it first)';
    sel.title = sel.value === 'your-browser' ? opt.title : own.title;
    const hint = document.getElementById('cowork-browser-hint');
    if (hint) {
      const why = sel.value !== 'your-browser' || on.length ? '' : eps === null ? 'Needs the Teknik extension' : eps.length ? 'Your browser is not connected' : 'Pair the Teknik extension first';
      hint.textContent = why; hint.hidden = !why; hint.title = why ? opt.title : '';
    }
  });
}
// The owner's browsers paired through the extension (GET /api/browser/endpoints); null when this Core has none.
let endpointsAt = 0; let endpointsP = null;
function loadBrowserEndpoints() {
  if (endpointsP && Date.now() - endpointsAt < 30000) return endpointsP;
  if (!(state.status && state.status.features && state.status.features.browser_endpoints)) { state.browserEndpoints = null; endpointsP = null; return Promise.resolve(); }
  endpointsAt = Date.now();
  endpointsP = api.get('/api/browser/endpoints').then((r) => { state.browserEndpoints = (r && Array.isArray(r.data)) ? r.data : []; }, () => { state.browserEndpoints = null; });
  return endpointsP;
}
document.getElementById('cowork-browser')?.addEventListener('change', async (e) => {
  const v = e.target.value;
  if (state.conv) {
    try { state.conv = { ...state.conv, ...(await api.patch(`/api/conversations/${state.conv.id}`, { meta: { browser: v } })) }; toast(v === 'your-browser' ? 'The AI uses your browser in this chat, through the Teknik extension' : 'The AI uses its own browser on the computer'); }
    catch (err) { toast(err.message, 'error'); }
  } else state.draftBrowser = v;
  renderBrowserPick();
});

function renderComputerPick(target) {
  const { list, def } = handsOnComputers();
  const sel = ui.bannerPick;
  if (!sel) return;
  const names = [...new Set([...list.map((c) => c.name), ...(chosenComputer() ? [chosenComputer()] : [])])].sort();
  sel.parentElement.hidden = !names.length;
  sel.replaceChildren(el('option', { value: '', text: def ? `Default (${def})` : (target.reason === 'ambiguous' ? 'Pick a computer' : 'Default') }),
    ...names.map((n) => { const c = list.find((x) => x.name === n); return el('option', { value: n, text: c && c.online ? (c.tools ? computerLabel(c) : `${n} (computer tools off)`) : `${n} (offline)` }); }));
  sel.value = chosenComputer() || '';
}

// The composer's place chip: just talk, or Hands-on on a computer (replaces the old Chat / Hands-on switch).
function renderPlace(mode) {
  const local = backendKind() === 'local';
  ui.place.hidden = local;
  const target = mode === 'cowork' ? handsOnTarget() : null;
  ui.placeLabel.textContent = mode === 'cowork' ? (target && target.name ? target.name : 'Hands-on') : 'Just talk';
  ui.placeChip.classList.toggle('on', mode === 'cowork');
  ui.placeChip.title = mode === 'cowork' ? 'Hands-on mode: the AI works on a computer and asks before it changes anything' : 'Where the AI works';
  ui.placeChip.querySelector('.place-ico').innerHTML = mode === 'cowork' ? ICONS.hand : ICONS.chat;
  renderWorking();
}
// While a Hands-on conversation is working on a computer: the title bar chip and the accent frame.
function renderWorking() {
  const on = !!state.streaming && currentMode() === 'cowork' && backendKind() !== 'local';
  const t = on ? handsOnTarget() : null;
  ui.working.hidden = !on;
  // Computer use (Phase 18): the AI moves the mouse and types on that computer, so say so plainly.
  const ctl = on && state.streaming && state.streaming.controlling;
  if (on) ui.workingText.textContent = t && t.name ? `${ctl ? 'Controlling' : 'Working on'} ${t.name}` : (ctl ? 'Controlling your computer' : 'Working on your computer');
  document.body.classList.toggle('handson-working', on);
}
function setPlaceMenu(open) {
  ui.placeMenu.hidden = !open;
  ui.placeChip.setAttribute('aria-expanded', String(open));
  if (open) (ui.placeMenu.querySelector('[aria-checked="true"]') || ui.modeButtons[0]).focus();
}
ui.placeChip.addEventListener('click', (e) => { e.stopPropagation(); setPlaceMenu(ui.placeMenu.hidden); });
document.addEventListener('mousedown', (e) => { if (!ui.placeMenu.hidden && !ui.place.contains(e.target)) setPlaceMenu(false); });
ui.placeMenu.addEventListener('keydown', (e) => {
  const i = ui.modeButtons.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); ui.modeButtons[(i + (e.key === 'ArrowDown' ? 1 : ui.modeButtons.length - 1)) % ui.modeButtons.length].focus(); }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setPlaceMenu(false); ui.placeChip.focus(); }
});

function renderBanner() {
  renderPermission();
  const mode = currentMode();
  ui.modeButtons.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === mode)));
  renderPlace(mode);
  const show = mode === 'cowork';
  ui.banner.hidden = !show;
  if (!show) return;
  const target = handsOnTarget();
  const node = target.pc;
  const ws = node && node.workspace;
  renderComputerPick(target);
  renderBrowserPick();
  ui.banner.dataset.target = target.reason;
  ui.banner.classList.toggle('offline', !node);
  ui.bannerText.replaceChildren();
  if (target.reason === 'offline') ui.bannerText.append(`${target.name} is offline right now. Hands-on does not use another computer instead.`);
  else if (target.reason === 'ambiguous') ui.bannerText.append('Pick which computer Hands-on uses in this chat.');
  else if (!node) ui.bannerText.append('Hands-on mode needs your computer, and it is offline right now.');
  else if (ws) ui.bannerText.append('in ', el('code', { text: ws }));
  // Nothing more to say when the computer has no workspace folder: the picker already names it.
  // WP-R4: "Browse" opens that computer's folders.
  let browse = ui.banner.querySelector('.cowork-browse');
  if (node && node.files && backendKind() !== 'local') {
    if (!browse) { browse = el('a', { class: 'cowork-browse', text: 'Browse' }); browse.addEventListener('click', (e) => { e.preventDefault(); if (filesUI) filesUI.open(browse.getAttribute('href')); }); ui.banner.append(browse); }
    browse.setAttribute('href', computerPath(node.name));
    browse.setAttribute('aria-label', `Browse the folders on ${node.name}`);
  } else if (browse) browse.remove();
  // The computer reports sandbox 'none' when bubblewrap is missing or blocked (and always on macOS and Windows):
  // commands then run with the user's full access. One short flag on the same line; the sentence is its tooltip.
  // The strip stays one line: the folder shortens with an ellipsis (full path on hover).
  const unsandboxed = !!node && node.sandbox === 'none';
  ui.banner.classList.toggle('offline', !node);
  ui.banner.toggleAttribute('data-unsandboxed', unsandboxed);
  ui.bannerText.title = ws ? `The AI works in ${ws}` : ui.bannerText.textContent;
  let flag = ui.banner.querySelector('.sandbox-flag');
  if (unsandboxed) {
    if (!flag) flag = el('a', { class: 'sandbox-flag', href: 'https://github.com/teknikii/teknik-ai/blob/main/docs/security.md#pc-sandbox', target: '_blank', rel: 'noopener', text: 'No sandbox' });
    flag.title = `No sandbox on ${node.name}: commands run with your full user access. Click to read how to turn one on.`;
    flag.setAttribute('aria-label', flag.title);
    ui.bannerText.after(flag);
  } else if (flag) flag.remove();
}

if (ui.bannerPick) ui.bannerPick.addEventListener('change', async () => {
  const name = ui.bannerPick.value || null;
  if (state.conv) {
    try { state.conv = { ...state.conv, ...(await api.patch(`/api/conversations/${state.conv.id}`, { meta: { computer: name } })) }; }
    catch (e) { toast(e.message, 'error'); }
  } else state.draftComputer = name;
  renderBanner();
});

ui.modelSelect.addEventListener('change', async () => {
  if (modelHelp(ui.modelSelect.value)) return;
  const model = ui.modelSelect.value;
  if (state.conv) {
    try { state.conv = { ...state.conv, ...(await api.patch(`/api/conversations/${state.conv.id}`, { model })) }; }
    catch (e) { toast(e.message, 'error'); }
  } else state.draftModel = model;
  renderModelSelect();
});

ui.modeButtons.forEach((b) => b.addEventListener('click', () => { setPlaceMenu(false); setMode(b.dataset.mode); }));
async function setMode(mode) {
  if (mode === currentMode()) return;
  if (state.conv) {
    try { state.conv = { ...state.conv, ...(await api.patch(`/api/conversations/${state.conv.id}`, { mode })) }; }
    catch (e) { toast(e.message, 'error'); return; }
  } else state.draftMode = mode;
  renderBanner();
  toast(mode === 'cowork' ? 'Hands-on mode: Teknik can use your computer, with your approval' : 'Just talk: no computer');
}

/* ---------- permission mode (docs/plans/permission-modes.md) ---------- */
// The chip next to the place chip: Ask, Accept edits, Auto, Plan or Bypass. A chat in a project uses (and changes)
// the project's mode; a chat outside one has its own; new ones start with Settings > Permissions (Auto).
const defaultPermission = () => (state.settings && state.settings.permissions && state.settings.permissions.default_mode) || 'auto';
function currentPermission() {
  if (state.conv && state.conv.permission) return state.conv.permission.mode;
  const pid = (state.conv && state.conv.project_id) || (state.draftProject && state.draftProject.id) || null;
  if (pid) { const p = projectsUI && projectsUI.byId(pid); return (p && p.permission_mode) || defaultPermission(); }
  return state.draftPermission || defaultPermission();
}
async function setPermission(mode) {
  try {
    if (state.conv) {
      const p = await api.put(`/api/conversations/${state.conv.id}/permission`, { mode });
      state.conv = { ...state.conv, permission: p };
      if (p.project_id && projectsUI) projectsUI.bump(p.project_id, { permission_mode: p.mode });
    } else if (state.draftProject) {
      const r = await api.patch(`/api/projects/${state.draftProject.id}`, { permission_mode: mode });
      if (projectsUI) projectsUI.bump(state.draftProject.id, { permission_mode: r.permission_mode });
    } else state.draftPermission = mode;
  } catch (e) { toast(e.message, 'error'); throw e; }
  renderPermission();
  toast(`${PERMISSION_INFO[mode].label}: ${PERMISSION_INFO[mode].description}`);
}
const permUI = permissionPicker({
  getMode: currentPermission,
  setMode: setPermission,
  canBypass: () => !!(state.settings && state.settings.permissions && state.settings.permissions.bypass_ok),
  acceptBypass: async () => {
    const s = await api.patch('/api/settings', { permissions: { bypass_ok: true } });
    state.settings = { ...(state.settings || {}), ...s };
  },
});
ui.place.after(permUI.node);
permUI.bindShortcut(ui.input);
const planUI = planBar({
  onApprove: async (mode) => {
    if (!state.conv) return;
    try { const p = await api.post(`/api/conversations/${state.conv.id}/plan`, { mode }); state.conv = { ...state.conv, permission: p }; }
    catch (e) { toast(e.message, 'error'); return; }
    renderPermission();
    sendMessage('Go ahead with the plan.');
  },
});
ui.composer.prepend(planUI.node);
const DEFAULT_HINT = ui.hint.textContent;
window.addEventListener('teknik-settings-changed', (e) => { if (e.detail) { state.settings = { ...(state.settings || {}), ...e.detail }; renderPermission(); } });
function renderPermission() {
  const core = backendKind() !== 'local';
  permUI.node.hidden = !core; // own AI without a Core has no tools that change things
  if (!core) { planUI.show(false); ui.hint.textContent = DEFAULT_HINT; document.body.classList.remove('perm-bypass'); return; }
  permUI.render();
  const mode = currentPermission();
  ui.hint.textContent = PERMISSION_HINTS[mode] || DEFAULT_HINT;
  ui.hint.classList.toggle('bypass', mode === 'bypass');
  document.body.classList.toggle('perm-bypass', mode === 'bypass');
  const answered = !!(state.conv && ui.thread.querySelector('.msg-assistant'));
  planUI.show(mode === 'plan' && !!state.conv && !state.streaming && answered);
}

/* ---------- conversation list ---------- */
async function loadConversations() {
  const q = state.search ? `&q=${encodeURIComponent(state.search)}` : '';
  try {
    const r = await api.get(`/api/conversations?limit=100${q}`);
    state.conversations = r.data || [];
  } catch (e) { if (e.status !== 401) toast(e.message, 'error'); }
  renderConversations();
}

const SOURCE_LABEL = { cli: 'Terminal', editor: 'Code', chrome: 'Chrome', schedule: 'Scheduled' };

/* ---------- desktop app: Code view entry points (window.teknikNative v2, docs/contracts.md section 28) ---------- */
// The desktop app's shim works by navigation only: these calls ask the app to open the folder picker or a Code
// window, and nothing comes back to the page. A browser, the phone app or an older desktop app (no apiVersion) has
// no Code view, so nothing here shows.
function nativeCode() {
  const n = window.teknikNative;
  return n && n.apiVersion >= 2 && n.features && n.features.code === true ? n : null;
}
// The project folder a terminal or Code conversation was started in (meta.folder), if any.
function convFolder(c) {
  const f = c && c.meta && c.meta.folder;
  return typeof f === 'string' && f ? f : null;
}
const folderBase = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p);
// One app (WP-U1): the Code view uses the AI this chat uses. Signed in to a Teknik Core that the Code view is not
// signed in to yet, the chat (which has the session) asks the Core for a Code sign-in and approves it right away;
// the app hands the one-time device code to the Code view, which collects its own key. Own AI needs nothing.
async function codeLink(n) {
  if (backendKind() === 'local' || n.codeCore === location.origin) return {};
  try {
    const start = await api.post('/api/device/start', { name: 'Teknik Code view', client: 'code', scopes: ['chat', 'conversations', 'files', 'tools'] });
    const list = (await api.get(`/api/device/pending?user_code=${encodeURIComponent(start.user_code)}`)).data || [];
    const link = list.find((l) => l.user_code === start.user_code) || list[0];
    if (!link) return {};
    await api.post(`/api/device/${link.id}/approve`, { name: 'Teknik Code view' });
    return { link: start.device_code };
  } catch { return {}; } // an older Core: the Code view asks to sign in, as before
}
async function openCodeFolder(n, folder) { n.openCode(folder, await codeLink(n)); }
async function openCodeRecent(n, i, newWindow) { n.openRecent(i, { ...(await codeLink(n)), newWindow: !!newWindow }); }
function openInCode(c, file = null, line = null) {
  const n = nativeCode(); const f = convFolder(c);
  if (n && f) openProjectIn(n, { folder: f, remote: (c.meta && typeof c.meta.remote === 'string' && c.meta.remote) || null, file, line });
}

// "Open in new window" for a recent project (right-click): the one way to get a second window.
function codeRecentMenu(e, n, i) {
  e.preventDefault();
  document.querySelectorAll('.code-recent-menu').forEach((m) => m.remove());
  const menu = el('div', { class: 'code-recent-menu', role: 'menu', style: `position:fixed;left:${e.clientX}px;top:${e.clientY}px;z-index:1000` },
    el('button', { type: 'button', role: 'menuitem', text: 'Open', onclick: () => { menu.remove(); setDrawer(false); openCodeRecent(n, i, false); } }),
    el('button', { type: 'button', role: 'menuitem', text: 'Open in new window', onclick: () => { menu.remove(); openCodeRecent(n, i, true); } }));
  document.body.append(menu);
  setTimeout(() => document.addEventListener('click', () => menu.remove(), { once: true }), 0);
}

// "This computer": Teknik Core on this computer (desktop app only), shown in this window.
function nativeComputer() {
  const phone = phoneComputer(); if (phone) return phone; // Android: a Teknik Core page goes back to the app's own page
  const n = window.teknikNative;
  return n && n.apiVersion >= 2 && n.features && n.features.coreHere === true && typeof n.openComputer === 'function' ? n : null;
}

// RD3: folders opened as projects (this computer or over SSH) are in the one Projects list (js/projects.js), not a
// list of their own. #code-nav stays empty.
function renderCodeNav() {
  const nav = $('#code-nav');
  nav.hidden = true; nav.replaceChildren();
  if (projectsUI) projectsUI.render();
}
// The desktop app's projects (Rust keeps the full paths; the page sees names, and where they are).
function folderProjects() {
  const n = nativeCode();
  if (!n) return webFolderProjects();
  return (n.recentFolders || []).slice(0, 8).map((r, i) => ({
    name: r.name, where: r.where === 'ssh' ? 'ssh' : 'local',
    label: r.where === 'ssh' ? `${r.host || 'server'}, ssh` : 'this computer',
    title: r.where === 'ssh' ? `${r.name} on ${r.host || 'a server'} (right-click for a new window)` : `${r.name} on this computer (right-click for a new window)`,
    open: () => { setDrawer(false); openCodeRecent(n, i, false); },
    menu: (e) => codeRecentMenu(e, n, i),
  }));
}
// WP-W1: in a browser, the projects opened with Code in the browser (/code/): folders on a linked computer, and
// folders on this computer the browser was given (Chromium's File System Access). Same list, same sheet.
function webFolderProjects() {
  if (backendKind() === 'local') return [];
  return webProjects.recentProjects().slice(0, 8).map((p) => ({
    name: p.name, where: p.kind === 'browser' ? 'local' : 'computer',
    label: p.kind === 'browser' ? 'this browser' : p.computer,
    title: p.kind === 'browser' ? `${p.name}, a folder this browser opened` : `${p.name} on ${p.computer}`,
    open: () => { setDrawer(false); location.assign(webProjects.projectUrl(p)); },
  }));
}
const SSH_WEB_NOTE = 'Over SSH needs the desktop app: a browser cannot open SSH connections. Link that computer to Teknik Core instead (teknik-core link), and its folders open here.';

// Linked computers that can share folders right now (Core: online and folders turned on).
function linkedFolders() {
  return backendKind() !== 'local' && filesUI ? ((state.computers && state.computers.data) || []).filter((c) => c.online && c.files) : [];
}
// Open a project: this computer (the desktop app's folder picker), a linked computer (its folders page, Core) or
// over SSH (the Code view's ssh flow: fingerprint, password once, add my key). A project without a folder too.
function openProjectChooser(start) {
  const n = nativeCode();
  const list = linkedFolders();
  const linked = backendKind() !== 'local' && filesUI ? list : null;
  // In a browser that cannot open folders here, start on the linked computers when there are some (WP-W1).
  if (!n && (!start || start === 'local') && !webProjects.canPickFolders() && list.length) start = 'linked';
  openProjectSheet({
    start,
    local: n ? { recent: folderProjects().filter((f) => f.where === 'local').map((f) => ({ name: f.name, where: f.label, open: f.open })), choose: () => openCodeFolder(n) } : webLocal(),
    linked: linked ? { computers: linked.map((c) => ({ name: c.name, detail: c.os || 'Browse folders' })), browse: (name) => filesUI.open(computerPath(name)) } : null,
    ssh: n && typeof n.openProject === 'function' ? { open: ({ target, folder }) => openProjectIn(n, { remote: target, folder, ask: true }) } : !n && backendKind() !== 'local' ? { unavailable: SSH_WEB_NOTE } : null,
    notes: projectsUI ? () => { setDrawer(true); projectsUI.startCreate(); } : null,
  });
}
// WP-W1: "This computer" in a browser: a folder the browser is given (Chromium), opened with Code in the browser.
function webLocal() {
  if (backendKind() === 'local') return null;
  const recent = webProjects.recentProjects().filter((p) => p.kind === 'browser')
    .map((p) => ({ name: p.name, where: 'this browser', open: () => location.assign(webProjects.projectUrl(p)) }));
  if (!webProjects.canPickFolders()) {
    return { recent: [], unavailable: 'This browser cannot open folders on this computer. Chrome, Edge and other Chromium browsers can. Or open a folder on a linked computer, or use the desktop app.' };
  }
  return { recent, note: 'The folder stays on this computer. Teknik reads and saves files through the browser; commands and the coding agent need a linked computer or the desktop app.',
    choose: async () => { try { const p = await webProjects.chooseBrowserFolder(); if (p) location.assign(webProjects.projectUrl(p)); } catch (e) { toast(e.message, 'error'); } } };
}
// A conversation's folder, or one of its files, as a project in this window (desktop app). Rust opens it directly
// only when it is one of the person's projects already; otherwise the folder picker (or the SSH sheet) asks.
async function openProjectIn(n, { folder, remote = null, file = null, line = null, ask = false }) {
  if (typeof n.openProject !== 'function') { if (!remote) openCodeFolder(n, folder); return; }
  n.openProject({ folder, remote, file, line, ask, ...(await codeLink(n)) });
}
// The app refreshes the recent folders when the window gets focus (a Code window may have opened meanwhile).
window.addEventListener('teknik-native-change', () => { renderCodeNav(); renderConversations(); linkFiles(); if (state.conv) setChatTitle(state.conv.title, state.conv.project_id); });

// What kind of work a conversation is, for its icon: Code, terminal, Hands-on or a plain conversation.
function convIcon(c) {
  if (c.source === 'editor') return ICONS.code;
  if (c.source === 'cli') return ICONS.terminal;
  if (c.mode === 'cowork') return ICONS.hand;
  return ICONS.chat;
}
function renderConversations() {
  ui.convList.replaceChildren();
  const visible = state.search ? state.conversations : state.conversations.filter((c) => !c.project_id);
  if (projectsUI) projectsUI.render();
  if (!visible.length) {
    ui.convList.append(el('div', { class: 'conv-empty', text: state.search ? 'No conversations match that search.' : 'Your conversations show up here.' }));
    return;
  }
  for (const c of visible) {
    const a = el('a', { href: `/c/${c.id}`, title: c.title || 'New conversation' }, el('span', { class: 'kind', html: convIcon(c) }), el('span', { class: 't', text: c.title || 'New conversation' }));
    if (SOURCE_LABEL[c.source]) a.append(el('span', { class: `src src-${c.source}`, text: SOURCE_LABEL[c.source] }));
    if (state.search && c.project_id && projectsUI && projectsUI.byId(c.project_id)) a.append(el('span', { class: 'src', text: projectsUI.byId(c.project_id).name }));
    a.addEventListener('click', (e) => { e.preventDefault(); openConversation(c.id); });
    const menuBtn = el('button', { type: 'button', class: 'icon-btn conv-menu-btn', 'aria-label': `Options for ${c.title || 'conversation'}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', html: ICONS.dots });
    menuBtn.addEventListener('click', (e) => { e.stopPropagation(); openConvMenu(c, menuBtn); });
    const item = el('div', { class: 'conv-item' + (state.conv && state.conv.id === c.id ? ' active' : ''), 'data-id': c.id }, a, menuBtn);
    if (state.conv && state.conv.id === c.id) a.setAttribute('aria-current', 'page');
    // Right-click: the same menu as the dots button.
    item.addEventListener('contextmenu', (e) => { e.preventDefault(); openConvMenu(c, menuBtn, { x: e.clientX, y: e.clientY }); });
    ui.convList.append(item);
  }
}

let openMenu = null;
function closeMenu() { if (openMenu) { openMenu.btn.setAttribute('aria-expanded', 'false'); openMenu.node.remove(); openMenu = null; } }
document.addEventListener('click', closeMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

function openConvMenu(c, btn, at = null) {
  closeMenu();
  const node = el('div', { class: 'menu pop', role: 'menu' },
    nativeCode() && convFolder(c) ? el('button', { role: 'menuitem', type: 'button', html: `${ICONS.folder}<span>Open in project</span>`, onclick: () => { closeMenu(); openInCode(c); } }) : null,
    el('button', { role: 'menuitem', type: 'button', html: `${ICONS.edit}<span>Rename</span>`, onclick: () => { closeMenu(); startRename(c); } }),
    el('button', { role: 'menuitem', type: 'button', class: 'danger', html: `${ICONS.trash}<span>Delete</span>`, onclick: () => { closeMenu(); deleteConversation(c); } }));
  document.body.append(node);
  const r = at ? { right: at.x + 0, bottom: at.y, top: at.y } : btn.getBoundingClientRect();
  const w = node.offsetWidth; const h = node.offsetHeight;
  node.style.left = `${Math.max(8, Math.min(at ? at.x : r.right - w, innerWidth - w - 8))}px`;
  node.style.top = `${r.bottom + h + 8 > innerHeight ? r.top - h - 4 : r.bottom + 4}px`;
  btn.setAttribute('aria-expanded', 'true');
  openMenu = { node, btn };
  node.addEventListener('click', (e) => e.stopPropagation());
  node.querySelector('button').focus();
}

function startRename(c) {
  const item = ui.convList.querySelector(`.conv-item[data-id="${c.id}"]`);
  if (!item) return;
  const input = el('input', { class: 'rename', value: c.title || '', 'aria-label': 'Chat name' });
  item.replaceChildren(input);
  input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const title = input.value.trim();
    if (save && title && title !== c.title) {
      try { await api.patch(`/api/conversations/${c.id}`, { title }); c.title = title; if (state.conv && state.conv.id === c.id) { state.conv.title = title; setChatTitle(title, state.conv.project_id); } }
      catch (e) { toast(e.message, 'error'); }
    }
    renderConversations();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
  input.addEventListener('blur', () => finish(true));
}

async function deleteConversation(c) {
  if (!confirm(`Delete "${c.title || 'this chat'}"? This cannot be undone.`)) return;
  try {
    await api.del(`/api/conversations/${c.id}`);
    state.conversations = state.conversations.filter((x) => x.id !== c.id);
    if (state.conv && state.conv.id === c.id) newChat();
    renderConversations();
    toast('Chat deleted');
  } catch (e) { toast(e.message, 'error'); }
}


/* ---------- drawer ---------- */
function setDrawer(open) {
  ui.shell.classList.toggle('drawer-open', open);
  ui.scrim.hidden = !open;
}
$('#open-drawer').addEventListener('click', () => setDrawer(true));
$('#close-drawer').addEventListener('click', () => setDrawer(false));
ui.scrim.addEventListener('click', () => setDrawer(false));

/* ---------- thread ---------- */
// The title bar: "Project / Conversation", the last part strong.
function setTitle(t) {
  const text = t || 'New conversation';
  const cut = text.lastIndexOf(' / ');
  ui.title.replaceChildren(...(cut > 0 ? [el('span', { class: 'crumb', text: text.slice(0, cut + 3) })] : []), el('span', { class: 't', text: cut > 0 ? text.slice(cut + 3) : text }));
  document.title = t ? `${t} - Teknik` : 'Teknik';
}
function projectName(id) { const p = id && projectsUI ? projectsUI.byId(id) : null; return p ? p.name : null; }
function setChatTitle(title, projectId) {
  const pn = projectName(projectId);
  setTitle(pn ? `${pn} / ${title || 'New conversation'}` : title);
  // Chats that started in the terminal or the Code view carry a small badge in the header, and "Open in project" in
  // the desktop app when they know their folder. Elsewhere the folder name shows in the badge's tooltip.
  const c = state.conv;
  if (!c) return;
  const folder = convFolder(c);
  const where = folder ? ` in ${folderBase(folder)}` : '';
  if (c.source === 'cli') ui.title.append(' ', el('span', { class: 'src-badge', title: `Started in the terminal${where}`, text: 'Terminal' }));
  if (c.source === 'editor') ui.title.append(' ', el('span', { class: 'src-badge', title: `Started in the Code view${where}`, text: 'Code' }));
  if (folder && nativeCode()) {
    ui.title.append(' ', el('button', { type: 'button', class: 'open-in-code', title: `Open ${folderBase(folder)} as a project, with the editor beside this conversation`, onclick: () => openInCode(c) },
      el('span', { class: 'code-nav-icon', html: ICONS.folder }), el('span', { text: 'Open in project' })));
  }
}

// RD3: in a conversation that has a project folder (Code or terminal conversations, meta.folder), a file it names in
// inline code is a link: the desktop app opens the project with that file in the editor beside the conversation.
const FILE_RE = /^(?:\.\/)?(?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z0-9]{1,10}(?::(\d{1,7}))?$/;
function fileRef(text, folder) {
  let t = String(text || '').trim();
  if (!t || t.length > 300 || /\s/.test(t)) return null;
  const root = String(folder || '').replace(/[\\/]+$/, '');
  if (root && (t.startsWith(`${root}/`) || t.startsWith(`${root}\\`))) t = t.slice(root.length + 1).replace(/\\/g, '/');
  const m = FILE_RE.exec(t);
  if (!m || t.split('/').includes('..') || /^\d+(\.\d+)+$/.test(t)) return null;
  return { file: t.replace(/^\.\//, '').replace(/:\d+$/, ''), line: m[1] ? Number(m[1]) : null };
}
function linkFiles() {
  const c = state.conv; const folder = c && convFolder(c);
  if (!folder || !nativeCode()) { // Code turned off (or no folder): plain text again
    for (const code of ui.thread.querySelectorAll('.md code.file-link')) {
      code.classList.remove('file-link'); code.removeAttribute('role'); code.removeAttribute('tabindex'); code.removeAttribute('title');
      delete code.dataset.file; delete code.dataset.line; delete code.dataset.fileChecked;
    }
    return;
  }
  for (const code of ui.thread.querySelectorAll('.md code:not(pre code):not([data-file-checked])')) {
    code.dataset.fileChecked = '1';
    const ref = fileRef(code.textContent, folder);
    if (!ref) continue;
    code.classList.add('file-link'); code.setAttribute('role', 'link'); code.tabIndex = 0;
    code.title = `Open ${ref.file} in ${folderBase(folder)}, beside this conversation`;
    code.dataset.file = ref.file; if (ref.line) code.dataset.line = String(ref.line);
  }
}
let linkRaf = 0;
new MutationObserver(() => { if (!linkRaf) linkRaf = requestAnimationFrame(() => { linkRaf = 0; linkFiles(); }); }).observe(ui.thread, { childList: true, subtree: true });
const openFileLink = (e) => {
  const code = e.target.closest && e.target.closest('code.file-link');
  if (!code || !state.conv || (e.type === 'keydown' && e.key !== 'Enter')) return;
  e.preventDefault();
  openInCode(state.conv, code.dataset.file, code.dataset.line ? Number(code.dataset.line) : null);
};
ui.thread.addEventListener('click', openFileLink);
ui.thread.addEventListener('keydown', openFileLink);

const SUGGESTIONS = [
  { title: 'Explain something', text: 'How is Vulkan different from ROCm for running AI models on an AMD GPU?' },
  { title: 'Write code', text: 'Write a bash script that backs up my home folder to an external drive every night.' },
  { title: 'Search the web', text: 'What changed in the latest llama.cpp release?' },
  { title: 'Use my computer', text: 'List the ten biggest files in my workspace and tell me what they are.', mode: 'cowork' },
];

function renderEmpty() {
  const chips = el('div', { class: 'chips' });
  const local = backendKind() === 'local';
  for (const s of SUGGESTIONS.filter((x) => !local || (!x.mode && x.title !== 'Search the web'))) {
    chips.append(el('button', { type: 'button', class: 'chip', onclick: async () => {
      if (s.mode && s.mode !== currentMode()) { state.draftMode = s.mode; if (state.conv) await api.patch(`/api/conversations/${state.conv.id}`, { mode: s.mode }).catch(() => {}); renderBanner(); }
      ui.input.value = s.text; autosize(); updateSend(); ui.input.focus();
    } }, el('b', { text: s.title }), s.text));
  }
  const hour = new Date().getHours();
  const greet = hour < 5 ? 'Up late?' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const proj = state.draftProject;
  ui.thread.replaceChildren(el('div', { class: 'empty' },
    el('div', { class: 'empty-mark' }, el('span', { class: 'logo-mark', 'aria-hidden': 'true' })),
    el('h1', { text: greet }),
    el('p', { text: proj ? `New chat in ${proj.name}. It sees the project's instructions and files.` : 'What should we work on?' }),
    chips));
}

function makeTurn() {
  const t = new TurnView({ onSpeak: speak, onApproval: sendApproval });
  t.canAlways = backendKind() !== 'local'; // "Always allow here" goes through the approvals inbox (Teknik Core)
  return t;
}

function nearBottom() { const s = ui.scroll; return s.scrollHeight - s.scrollTop - s.clientHeight < 120; }
function scrollToBottom(force = false) { if (force || stick) ui.scroll.scrollTop = ui.scroll.scrollHeight; }
let stick = true;
ui.scroll.addEventListener('scroll', () => { stick = nearBottom(); ui.jump.hidden = stick; }, { passive: true });
ui.jump.addEventListener('click', () => { stick = true; scrollToBottom(true); ui.jump.hidden = true; });
new ResizeObserver(() => scrollToBottom()).observe(ui.thread);

async function openConversation(id, { push = true } = {}) {
  if (crewUI) crewUI.leave();
  if (studioUI) studioUI.leave();
  if (linkUI) linkUI.leave();
  stopStreaming();
  setDrawer(false);
  if (push && location.pathname !== `/c/${id}`) history.pushState({ id }, '', `/c/${id}`);
  ui.thread.replaceChildren(el('div', { class: 'empty' }, el('div', { class: 'typing' }, el('span'), el('span'), el('span'))));
  try {
    const c = await api.get(`/api/conversations/${id}`);
    const { messages, ...conv } = c;
    state.conv = conv; state.projectPage = null; state.draftProject = null;
    setChatTitle(conv.title, conv.project_id);
    ui.thread.replaceChildren(...renderStored(messages || [], makeTurn));
    if (!(messages || []).length) renderEmpty();
    renderModelSelect(); renderBanner(); renderConversations(); renderStatus();
    stick = true; scrollToBottom(true);
  } catch (e) {
    if (e.status === 404) { toast('That chat no longer exists', 'error'); newChat(); return; }
    ui.thread.replaceChildren(el('div', { class: 'notice', text: e.message }));
  }
  if (!coarse) ui.input.focus();
}

function newChat({ push = true, project = null } = {}) {
  if (crewUI) crewUI.leave();
  if (studioUI) studioUI.leave();
  if (linkUI) linkUI.leave();
  stopStreaming();
  state.conv = null; state.draftModel = null; state.draftMode = 'chat'; state.draftComputer = null; state.draftBrowser = null; state.draftPermission = null;
  state.projectPage = null; state.draftProject = project || null;
  if (push && location.pathname !== '/') history.pushState({}, '', '/');
  setChatTitle(null, project && project.id);
  renderEmpty(); renderModelSelect(); renderBanner(); renderConversations();
  setDrawer(false);
  if (!coarse) ui.input.focus();
}
document.querySelector('[data-nav="home"]').addEventListener('click', (e) => { e.preventDefault(); newChat(); });
window.addEventListener('popstate', () => routeFromLocation(false));
window.addEventListener('hashchange', () => { if (/^#\/(models|settings|setup)(\/|$)/.test(location.hash) && !ui.shell.hidden) routeFromLocation(false); });

function routeFromLocation(push) {
  // WP-R4: an old #/computers/<name> link opens the page /computers/<name>.
  if (/^#\/computers\//.test(location.hash)) history.replaceState(history.state, '', location.hash.slice(1));
  // RD2: the desktop app opens This computer, Settings and the first-run sheet as index.html#/models/..., #/settings/...
  // and #/setup[/here|lend|change] (Rust and the redirect pages for old links).
  if (/^#\/(models|settings)(\/|$)/.test(location.hash)) history.replaceState(history.state, '', location.hash.slice(1));
  const setupHash = location.hash.match(/^#\/setup(?:\/(here|lend|change))?$/);
  if (setupHash) { history.replaceState(history.state, '', location.pathname.replace(/\/(models|settings)(\/.*)?$/, '/') ); setupUI.open(setupHash[1] || 'first'); }
  // The desktop app comes back from the Code view to a chat of the own-AI app as index.html#/c/<id>.
  const h = location.hash.match(/^#\/c\/([A-Za-z0-9_-]{1,80})$/);
  if (h) { history.replaceState(history.state, '', location.pathname); openConversation(h[1], { push: false }); return; }
  const m = location.pathname.match(/^\/c\/([0-9a-f-]{36})\/?$/i);
  const p = location.pathname.match(/^\/p\/([0-9a-f-]{36})\/?$/i);
  if (m) openConversation(m[1], { push });
  else if (p && projectsUI) { if (crewUI) crewUI.leave(); if (studioUI) studioUI.leave(); if (linkUI) linkUI.leave(); projectsUI.open(p[1], { push }); }
  else if (/^\/images(\/|$)/.test(location.pathname) && studioUI && backendKind() !== 'local') { if (crewUI) crewUI.leave(); studioUI.open(location.pathname + location.search, { push }); }
  else if (/^\/link(\/|$)/.test(location.pathname) && linkUI && backendKind() !== 'local') linkUI.open(location.pathname + location.search, { push });
  else if (/^\/crew(\/|$)/.test(location.pathname) && crewUI && backendKind() !== 'local') crewUI.open(location.pathname + location.search, { push });
  else if (/^\/live\/[A-Za-z0-9_-]{22}\/?$/.test(location.pathname) && liveUI && backendKind() !== 'local') liveUI.open(location.pathname, { push }); // WP-R5a
  else if (/^\/waiting\/?$/.test(location.pathname) && backendKind() !== 'local') waitingUI.open({ push: false }); // RD3
  else if (/^\/computers\/[^/]+\/?$/.test(location.pathname) && filesUI && backendKind() !== 'local' && filesUI.open(location.pathname + location.search, { push })) { /* WP-R4 */ }
  else if (/^\/settings(\/|$)/.test(location.pathname) && settings.route(location.pathname, { push: false })) { /* RD2 */ }
  else if (/^\/models(\/|$)/.test(location.pathname) && computersUI.open(location.pathname, { push: false })) { /* RD2 */ }
  else if (location.pathname === '/' && /[?&]do=(ask|project)\b/.test(location.search)) webShortcut(new URLSearchParams(location.search).get('do'));
  else newChat({ push: false });
}
// WP-W1: the installed web app's icon menu (manifest shortcuts): Quick ask (/?do=ask, a new conversation with the
// message box ready) and Open a project (/?do=project, the Open a project sheet).
function webShortcut(what) {
  history.replaceState(history.state, '', '/');
  newChat({ push: false });
  if (what === 'project') setTimeout(() => openProjectChooser(), 0);
  else setTimeout(() => { ui.input.focus(); document.body.classList.add('quick-ask'); }, 0);
}

/* ---------- composer ---------- */
function autosize() {
  ui.input.style.height = 'auto';
  ui.input.style.height = `${Math.min(ui.input.scrollHeight, innerHeight * 0.4)}px`;
}
function updateSend() {
  if (state.streaming) { ui.send.disabled = false; return; }
  const uploading = state.attachments.some((a) => a.uploading);
  const has = ui.input.value.trim() || state.attachments.some((a) => a.id);
  ui.send.disabled = !has || uploading;
}
ui.input.addEventListener('input', () => { autosize(); updateSend(); });
ui.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !coarse) { e.preventDefault(); if (!ui.send.disabled && !state.streaming) ui.composer.requestSubmit(); }
});
ui.composer.addEventListener('submit', (e) => {
  e.preventDefault();
  if (state.streaming) { stopStreaming(); return; }
  sendMessage();
});

function renderAttachments() {
  ui.attachments.hidden = !state.attachments.length;
  ui.attachments.replaceChildren(...state.attachments.map((a) => {
    const rm = el('button', { type: 'button', 'aria-label': 'Remove image', html: ICONS.close });
    rm.addEventListener('click', () => { state.attachments = state.attachments.filter((x) => x !== a); URL.revokeObjectURL(a.preview); renderAttachments(); updateSend(); });
    return el('div', { class: 'att' + (a.uploading ? ' uploading' : '') + (a.failed ? ' failed' : ''), title: a.failed ? 'Upload failed' : (a.file.name || 'image') }, el('img', { src: a.preview, alt: '' }), rm);
  }));
}

async function addFiles(files) {
  const imgs = [...files].filter((f) => f.type && f.type.startsWith('image/'));
  if (!imgs.length) { if (files.length) toast('Only images can be attached', 'error'); return; }
  for (const file of imgs) {
    if (file.size > 25 * 1024 * 1024) { toast(`${file.name || 'Image'} is over 25 MB`, 'error'); continue; }
    const a = { file, preview: URL.createObjectURL(file), uploading: true };
    state.attachments.push(a);
    renderAttachments(); updateSend();
    api.uploadFile(file).then((r) => { a.id = r.id; a.url = r.url || `/api/files/${r.id}`; })
      .catch((e) => { a.failed = true; toast(`Upload failed: ${e.message}`, 'error'); })
      .finally(() => { a.uploading = false; renderAttachments(); updateSend(); });
  }
}
ui.attach.addEventListener('click', () => ui.fileInput.click());
ui.fileInput.addEventListener('change', () => { addFiles(ui.fileInput.files); ui.fileInput.value = ''; });
ui.input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData && e.clipboardData.files || [])];
  if (files.some((f) => f.type.startsWith('image/'))) { e.preventDefault(); addFiles(files); }
});
let dragDepth = 0;
const main = document.querySelector('.main');
main.addEventListener('dragenter', (e) => { if ([...e.dataTransfer.types].includes('Files')) { dragDepth++; ui.drop.hidden = false; } });
main.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) ui.drop.hidden = true; });
main.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
main.addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; ui.drop.hidden = true; addFiles(e.dataTransfer.files); });

/* ---------- sending ---------- */
async function ensureConversation() {
  if (state.conv) return state.conv;
  const body = { source: 'app', model: currentModel(), mode: currentMode() };
  if (state.draftProject) body.project_id = state.draftProject.id;
  if (state.draftComputer && body.mode === 'cowork') body.meta = { computer: state.draftComputer };
  if (state.draftBrowser && body.mode === 'cowork') body.meta = { ...(body.meta || {}), browser: state.draftBrowser };
  if (state.draftPermission && !state.draftProject) body.meta = { ...(body.meta || {}), permission_mode: state.draftPermission };
  const c = await api.post('/api/conversations', body);
  if (state.draftProject) {
    const pr = projectsUI.byId(state.draftProject.id);
    projectsUI.bump(state.draftProject.id, { chat_count: ((pr && pr.chat_count) || 0) + 1 });
    state.draftProject = null;
  }
  if (state.projectPage) { state.projectPage = null; ui.thread.replaceChildren(); setChatTitle(null, c.project_id); }
  state.conv = c;
  history.pushState({ id: c.id }, '', `/c/${c.id}`);
  state.conversations.unshift(c);
  renderConversations();
  return c;
}

async function sendMessage(retryContent) {
  let content = retryContent;
  if (!content) {
    const text = ui.input.value.trim();
    const imgs = state.attachments.filter((a) => a.id);
    if (!text && !imgs.length) return;
    content = imgs.length
      ? [...(text ? [{ type: 'text', text }] : []), ...imgs.map((a) => ({ type: 'image_url', image_url: { url: a.url } }))]
      : text;
    ui.input.value = ''; autosize();
    state.attachments.forEach((a) => URL.revokeObjectURL(a.preview));
    state.attachments = []; renderAttachments();
  }
  let conv;
  try { conv = await ensureConversation(); } catch (e) { toast(e.message, 'error'); return; }

  if (ui.thread.querySelector('.empty')) ui.thread.replaceChildren();
  ui.thread.append(renderUserMessage(content));
  const turn = makeTurn();
  ui.thread.append(turn.root);
  turn.showTyping();
  stick = true; scrollToBottom(true);

  const controller = new AbortController();
  state.streaming = { controller, turn, convId: conv.id };
  setStreamingUI(true);
  let finished = false; let model = currentModel();
  const startedAt = Date.now();
  const qa = quickAsking; quickAsking = null; // a Quick ask question from the desktop app (native-os.js)
  if (qa) qa.started(conv.id);
  try {
    await streamMessage(conv.id, { content, model }, {
      signal: controller.signal,
      onEvent: (name, d) => {
        switch (name) {
          case 'start': if (d && d.model) model = d.model; break;
          case 'reasoning': turn.addReasoning(d.text || ''); break;
          case 'delta': turn.addDelta(d.text || ''); if (qa) qa.progress(turn.fullText()); break;
          case 'tool_call': turn.addToolCall(d); if (/^computer_/.test(d.name || '') && state.streaming) { state.streaming.controlling = true; renderWorking(); } break;
          case 'notice': if (d && d.message) turn.note(d.message); break; // e.g. the model cannot see screenshots
          case 'approval_required': turn.requireApproval(d); if (!document.hasFocus()) notifyApproval(d, conv); break;
          case 'tool_result': turn.toolResult(d); break;
          case 'done':
            finished = true;
            if (d && d.content && !turn.fullText() && !turn.tools.size) turn.setText(d.content);
            turn.finish({ meta: (d && d.model) || model });
            if (qa) qa.done(turn.fullText()); else if (!nos.replyFinished(conv, startedAt) && !nos.nativeOs() && conv && Date.now() - startedAt >= 15000) webOs.webNotify('reply', conv.title ? `"${String(conv.title).slice(0, 80)}" has an answer.` : 'Your answer is ready.', `/c/${conv.id}`);
            break;
          case 'error':
            finished = true;
            if (qa) qa.error(friendlyError(d && d.message));
            turn.error(friendlyError(d && d.message), () => { turn.root.remove(); sendMessage(content); }, modelErrorOpts(d));
            turn.finish({ meta: model });
            break;
          default: break;
        }
        scrollToBottom();
      },
    });
    if (!finished) { turn.finish({ meta: model }); }
  } catch (e) {
    if (qa) qa.error(e.name === 'AbortError' ? 'Stopped.' : friendlyError(e.message, e.type));
    if (e.name === 'AbortError') { turn.note('Stopped.'); turn.finish({ meta: model }); }
    else { turn.error(friendlyError(e.message, e.type), () => { turn.root.remove(); sendMessage(content); }, modelErrorOpts(e)); turn.finish(); }
  } finally {
    state.streaming = null;
    setStreamingUI(false);
    renderStatus();
    renderPermission();
    refreshAfterSend(conv.id);
  }
}

function friendlyError(msg, type) {
  if (backendKind() === 'local') return msg || 'Something went wrong.';
  if (type === 'backend_offline' || /offline/i.test(msg || '')) return 'No AI is available right now: your computer is offline and no provider answered. Start Teknik Core on it or add a provider in Settings.';
  return msg || 'Something went wrong.';
}

// A model server that failed (core/backend-errors.js sends detail, computer, local): the raw text as a detail line,
// and the logs. "Logs" opens This computer > Logs only when that computer is the one this app runs on (Core is on
// 127.0.0.1 here and the model runs next to it); for another computer the card says where to look.
function modelErrorOpts(d) {
  if (!d || typeof d.detail !== 'string') return {};
  const hereLoopback = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname);
  if (d.local && hereLoopback && (hereAvailable() || nativeComputer())) return { detail: d.detail, onLogs: () => openThisComputer('logs') };
  const where = d.computer ? `The logs are on ${d.computer}: open Teknik there and go to This computer > Logs, or run teknik core logs in a terminal there.` : '';
  return { detail: d.detail, where };
}

function notifyApproval(d, conv) {
  // Desktop app: a system notification that opens this chat (native-os.js); the approvals poll will not repeat it.
  if (nos.nativeOs()) {
    if (conv) approvalWatch.markSeen(`conv:${conv.id}:${d.call_id}`);
    nos.notify('approval', d.reason ? `Teknik wants to ${d.reason}${d.computer ? ` (on ${d.computer})` : ''}. Allow it?` : `Allow ${d.name}${d.computer ? ` on ${d.computer}` : ''}?`, conv ? `c/${conv.id}` : 'new');
    return;
  }
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try { new Notification('Teknik needs your approval', { body: d.reason ? `Teknik wants to ${d.reason}. Allow it?` : `Allow ${d.name}?`, icon: '/icons/icon-192.png' }); } catch { /* ignore */ }
}

async function refreshAfterSend(id) {
  try {
    const r = await api.get('/api/conversations?limit=100' + (state.search ? `&q=${encodeURIComponent(state.search)}` : ''));
    state.conversations = r.data || [];
    const c = state.conversations.find((x) => x.id === id);
    if (c && state.conv && state.conv.id === id) { state.conv.title = c.title; setChatTitle(c.title, c.project_id); }
    renderConversations();
  } catch { /* ignore */ }
}

function setStreamingUI(on) {
  renderWorking();
  ui.send.classList.toggle('stop', on);
  ui.send.setAttribute('aria-label', on ? 'Stop' : 'Send');
  updateSend();
}

function stopStreaming() {
  if (state.streaming) { state.streaming.controller.abort(); state.streaming = null; setStreamingUI(false); }
}

async function sendApproval(callId, approve, decision) {
  const id = state.streaming ? state.streaming.convId : state.conv && state.conv.id;
  try {
    // Always allow here: the inbox stores the rule (the tool, on this computer) and allows this call (section 26).
    if (decision === 'always') await api.post(`/api/approvals/${encodeURIComponent(`conv:${id}:${callId}`)}/decide`, { decision: 'always' });
    else await api.post(`/api/conversations/${id}/approvals`, { call_id: callId, approve });
    approvalWatch.poll();
  } catch (e) { toast(e.status === 400 && /always_not_available/.test(`${e.type} ${e.message}`) ? 'This step cannot be always allowed. Allow it once instead.' : e.message, 'error'); throw e; }
}

/* ---------- voice ---------- */
const recorder = new Recorder();
let recTimer = null;
ui.mic.addEventListener('click', async () => {
  if (ui.mic.classList.contains('recording')) {
    clearInterval(recTimer);
    ui.mic.classList.remove('recording'); ui.rec.hidden = true;
    const blob = await recorder.stop();
    if (!blob || !blob.size) return;
    ui.mic.disabled = true;
    const prevPh = ui.input.placeholder; ui.input.placeholder = 'Transcribing';
    try {
      const wav = await toWav16k(blob);
      const r = await api.post('/api/audio/transcribe', wav, { headers: { 'content-type': 'audio/wav' } });
      const text = (r && r.text || '').trim();
      if (text) { ui.input.value = ui.input.value ? `${ui.input.value.replace(/\s+$/, '')} ${text}` : text; autosize(); updateSend(); ui.input.focus(); }
      else toast('No speech heard');
    } catch (e) { toast(friendlyError(e.message, e.type), 'error'); }
    finally { ui.mic.disabled = false; ui.input.placeholder = prevPh; }
    return;
  }
  try { await recorder.start(); } catch (e) { toast(e.name === 'NotAllowedError' ? 'Microphone access was blocked' : `Microphone: ${e.message}`, 'error'); return; }
  ui.mic.classList.add('recording'); ui.mic.setAttribute('aria-label', 'Stop dictation'); ui.rec.hidden = false;
  const t0 = Date.now();
  ui.recTime.textContent = '0:00';
  recTimer = setInterval(() => { const s = Math.floor((Date.now() - t0) / 1000); ui.recTime.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; if (s >= 300) ui.mic.click(); }, 500);
});

async function speak(text, btn) {
  if (state.audio) {
    const same = state.audio.btn === btn;
    state.audio.el.pause(); state.audio.btn.innerHTML = ICONS.speaker; URL.revokeObjectURL(state.audio.url); state.audio = null;
    if (same) return;
  }
  btn.disabled = true;
  try {
    const plain = text.replace(/```[\s\S]*?```/g, ' code block omitted. ').replace(/[#*_`>|]/g, '').slice(0, 4000);
    const res = await api.post('/api/audio/speech', { text: plain }, { raw: true });
    const url = URL.createObjectURL(await res.blob());
    const audio = new Audio(url);
    state.audio = { el: audio, btn, url };
    btn.innerHTML = ICONS.stopAudio;
    audio.addEventListener('ended', () => { btn.innerHTML = ICONS.speaker; URL.revokeObjectURL(url); if (state.audio && state.audio.el === audio) state.audio = null; });
    await audio.play();
  } catch (e) { toast(friendlyError(e.message, e.type), 'error'); }
  finally { btn.disabled = false; }
}

/* ---------- settings ---------- */
// Opening Settings or Computers and models: no conversation is open; those pages have their own controls.
const leavePages = () => { if (crewUI) crewUI.leave(); if (studioUI) studioUI.leave(); if (linkUI) linkUI.leave(); stopStreaming(); state.conv = null; state.projectPage = null; state.draftProject = null; renderConversations(); };
const settings = new Settings({
  thread: ui.thread, nav: $('#settings-nav'), setTitle, setDrawer, onEnter: leavePages, openComputers: (p) => openComputers(p), toast,
  getStatus: () => state.status,
  onLogout: () => { clearInterval(statusTimer); showLogin(); },
  onSettingsChanged: (s) => {
    state.settings = s; renderModelSelect();
    if (state.computers && 'default_computer' in s && state.computers.default !== (s.default_computer || null)) refreshStatus(); // the picker shows the new default
  },
  openConversation: (id) => openConversation(id),
  onLocalChanged: () => { refreshStatus(); loadConversations(); state.settings = null; api.get('/api/settings').then((x) => { state.settings = x; renderModelSelect(); }).catch(() => {}); },
  onUseCore: () => { saveMode(null); showLogin(); },
  coreAvailable: () => state.coreAvailable,
  openSetup: () => openSetupAgain(),
});
const computersUI = createComputers({
  thread: ui.thread, setTitle, setDrawer, onEnter: leavePages, toast,
  getStatus: () => state.status,
  coreServesThis: () => state.coreAvailable,
  openFiles: (name) => { if (filesUI) filesUI.open(computerPath(name)); },
  openSetup: (mode) => setupUI.open(mode),
  onSettingsChanged: (s) => { state.settings = s; renderModelSelect(); },
  onProvidersChanged: () => { refreshStatus(); state.settings = null; api.get('/api/settings').then((x) => { state.settings = x; renderModelSelect(); }).catch(() => {}); },
});
const setupUI = createSetup({
  toast,
  bundled: () => isBundled(state.coreAvailable),
  coreAvailable: () => state.coreAvailable,
  onProvider: () => { if (backendKind() !== 'local') { saveMode('local'); enterLocal(); return; } refreshStatus(); loadConversations(); api.get('/api/settings').then((x) => { state.settings = x; renderModelSelect(); }).catch(() => {}); newChat(); },
  onUseCore: () => { saveMode(null); showLogin(); },
  onKeep: () => launch({ again: true }),
  // Closed without finishing (WP-U5): the app stays usable with "No AI set up"; the strip and Settings reopen it.
  onClosed: () => { refreshStatus(); },
  openComputers: (p) => openComputers(p),
  onLinked: (record, conn) => onPhoneLinked(record, conn), // a phone linked to a computer (contracts 46)
});
// The first-run sheet again, from Settings or the strip: a first run when nothing is set up, else "change".
function openSetupAgain() { const c = currentChoice(); setupUI.open(c ? 'change' : 'first'); }

/* ---------- projects + plugin prompts ---------- */
projectsUI = createProjects({
  toast, listEl: ui.projectList, thread: ui.thread, setTitle, setDrawer,
  openConversation: (id) => openConversation(id),
  newChatIn: (project) => newChat({ project }),
  attachToNewChat: (project, f) => {
    newChat({ project });
    state.attachments.push({ id: f.id, url: f.url, file: { name: f.name }, preview: f.url });
    renderAttachments(); updateSend(); ui.input.focus();
  },
  getCurrent: () => ({ projectPageId: state.projectPage, convProjectId: (state.conv && state.conv.project_id) || (state.draftProject && state.draftProject.id) || null }),
  // On a project page the composer starts a new chat in that project.
  onOpenPage: (p) => { if (crewUI) crewUI.leave(); if (studioUI) studioUI.leave(); stopStreaming(); state.conv = null; state.draftProject = p; state.projectPage = p.id; renderModelSelect(); renderBanner(); renderConversations(); },
  refreshChats: () => loadConversations(),
  folderProjects: () => folderProjects(),
  // Without the desktop app and without a linked computer sharing folders there is nothing to open: "+" makes a
  // project for notes and files, as before.
  // In a browser, a folder on this computer is opened from Open a project (Ctrl+O, the app icon's shortcut) or /code/.
  openSheet: () => (nativeCode() || linkedFolders().length ? openProjectChooser() : projectsUI.startCreate()),
});
crewUI = createCrew({
  toast, thread: ui.thread, scroll: ui.scroll, setTitle, setDrawer, navEl: $('#crew-nav'), onSpeak: speak,
  // Entering a crew page: no regular chat is open; the crew page has its own composer.
  onEnter: () => { if (studioUI) studioUI.leave(); if (linkUI) linkUI.leave(); stopStreaming(); state.conv = null; state.projectPage = null; state.draftProject = null; renderConversations(); },
  onLeave: () => {},
});
studioUI = createStudio({
  toast, thread: ui.thread, scroll: ui.scroll, setTitle, setDrawer, navEl: $('#studio-nav'),
  // Entering the studio: no regular chat is open; the studio has its own form.
  onEnter: () => { if (crewUI) crewUI.leave(); if (linkUI) linkUI.leave(); stopStreaming(); state.conv = null; state.projectPage = null; state.draftProject = null; renderConversations(); },
  openChat: (id) => { loadConversations(); openConversation(id); },
});
linkUI = createLinkPage({
  toast, thread: ui.thread, setTitle, setDrawer,
  // Entering the link page: no regular chat is open.
  onEnter: () => { if (crewUI) crewUI.leave(); if (studioUI) studioUI.leave(); stopStreaming(); state.conv = null; state.projectPage = null; state.draftProject = null; renderConversations(); },
  onDone: () => newChat(),
});
// WP-R5a: live sessions. Opening any other page replaces the thread, which closes the live page by itself.
liveUI = createLive({
  toast, thread: ui.thread, scroll: ui.scroll, setTitle, setDrawer, navEl: $('#live-nav'),
  onEnter: () => { if (crewUI) crewUI.leave(); if (studioUI) studioUI.leave(); if (linkUI) linkUI.leave(); stopStreaming(); state.conv = null; state.projectPage = null; state.draftProject = null; renderConversations(); },
  onDone: () => newChat(),
});
// WP-R4: a computer's folders. Like the live page, another page replacing the thread closes it.
filesUI = createComputerFiles({
  toast, thread: ui.thread, scroll: ui.scroll, setTitle, setDrawer, navEl: $('#computers-nav'),
  onEnter: () => { if (crewUI) crewUI.leave(); if (studioUI) studioUI.leave(); if (linkUI) linkUI.leave(); stopStreaming(); state.conv = null; state.projectPage = null; state.draftProject = null; renderConversations(); },
});
// Settings > Computers "Open files".
window.addEventListener('teknik:open-computer', (e) => { if (filesUI && e.detail && e.detail.name) filesUI.open(computerPath(e.detail.name)); });
attachPrompts({ input: ui.input, composer: ui.composer, onChange: () => { autosize(); updateSend(); }, enabled: () => backendKind() !== 'local' });

/* ---------- desktop app: native OS features (WP-U2b, docs/contracts.md section 37) ---------- */
let quickAsking = null;
let nativeReady = false;
// WP-W1: in a browser (no desktop app), the badge and opt-in notifications come from the web platform instead.
const webWaiting = webOs.createWebWaitingWatch((a) => [a.kind === 'live' ? 'session' : 'approval', nos.approvalText(a), `/${nos.approvalTarget(a) === 'new' ? '' : nos.approvalTarget(a)}`]);
// "Firefox wants to connect" (a device waiting to sign in): a sheet over the app, once per request (js/device-ask.js).
const deviceAsk = createDeviceAsk({ toast, onAnswered: () => approvalWatch.poll() });
const approvalWatch = nos.createApprovalWatch({ get: (p) => api.get(p), onList: (list) => { renderWaiting(list); if (location.pathname !== '/link') deviceAsk.offer(list); /* /link is already the approve page */ if (!nos.nativeOs()) webWaiting(list); } });
// Coming back to the window (from the browser that asked to connect, say): look again at once, not in 15 seconds.
window.addEventListener('focus', () => { if (backendKind() !== 'local' && !ui.shell.hidden) approvalWatch.poll(); });
function nativeOpen(target) {
  const t = String(target || '');
  const local = backendKind() === 'local';
  if (t.startsWith('c/')) openConversation(t.slice(2));
  else if (t === 'crew' && !local && crewUI) crewUI.open('/crew', { push: true });
  else if (t.startsWith('live/') && !local && liveUI) liveUI.open(`/${t}`, { push: true });
  else newChat();
}
function nativeAttach(p) {
  const a = nos.readAttachment(p);
  if (a.error) { toast(a.error, 'error'); return; }
  newChat();
  if (a.file) addFiles([a.file]);
  else { ui.input.value = nos.textForComposer(a.name, a.text) + ui.input.value; autosize(); updateSend(); ui.input.focus(); }
}
function nativeQuick(p) {
  const rep = nos.createQuickReporter(String(p.id || ''));
  const text = String(p.text || '').trim();
  if (!text) { rep.error('The question was empty.'); return; }
  if (state.streaming) { rep.error('Teknik is answering in the main window right now. Try again when it is done.'); return; }
  newChat();
  ui.input.value = text; autosize();
  quickAsking = rep;
  sendMessage().finally(() => { if (quickAsking === rep) { quickAsking = null; rep.error('Teknik could not start this chat.'); } });
}
// WP-M1: text, pictures and text files shared to Teknik from another app (Android) start a new conversation with them
// in the composer. Nothing is sent until the person sends it.
function nativeShare(shared) {
  const { text, files } = shareParts(shared);
  newChat();
  let composed = text ? `${text}\n\n` : '';
  for (const f of files) {
    const a = nos.readAttachment(f);
    if (a.error) toast(a.error, 'error');
    else if (a.file) addFiles([a.file]);
    else composed += nos.textForComposer(a.name, a.text);
  }
  ui.input.value = composed.replace(/\s+$/, ''); autosize(); updateSend(); ui.input.focus();
}
function takeNative() { if (nativeReady) nos.drainPending({ open: (p) => nativeOpen(p.target), attach: nativeAttach, quick: nativeQuick }); }
window.addEventListener('teknik-native-pending', takeNative);


/* ---------- commands: one registry for the palette, the app menu, shortcuts and right-click menus (RD1) ---------- */
let waitingList = [];
function renderWaiting(list) {
  waitingList = Array.isArray(list) ? list : [];
  ui.waitingCount.hidden = !waitingList.length;
  ui.waitingCount.textContent = String(waitingList.length);
  ui.waiting.classList.toggle('has', waitingList.length > 0);
  if (waitingUI) waitingUI.update(waitingList);
}
// RD3: Waiting for you is a page (/waiting) with the approval card for each item, not a menu.
waitingUI = createWaiting({
  thread: ui.thread, setTitle, setDrawer, toast,
  onEnter: () => { if (crewUI) crewUI.leave(); if (studioUI) studioUI.leave(); if (linkUI) linkUI.leave(); stopStreaming(); state.conv = null; state.projectPage = null; state.draftProject = null; renderConversations(); ui.waiting.setAttribute('aria-current', 'page'); },
  openTarget: (a) => nativeOpen(nos.approvalTarget(a)),
  poll: () => approvalWatch.poll(),
  getList: () => waitingList,
  onLeave: () => ui.waiting.removeAttribute('aria-current'),
});
function openWaiting() { waitingUI.open(); }
const inCore = () => backendKind() !== 'local';
const currentProjectId = () => (state.conv && state.conv.project_id) || (state.draftProject && state.draftProject.id) || state.projectPage || null;
const pendingApproval = (which) => {
  if (document.querySelector('dialog[open]') || palette.isOpen()) return null;
  const all = [...ui.thread.querySelectorAll(`.ap-card[data-state="waiting"] [data-approve="${which}"]:not(:disabled)`)];
  return all[all.length - 1] || null;
};
function lastAnswer() {
  const all = [...ui.thread.querySelectorAll('.msg-assistant')];
  const m = all[all.length - 1];
  const body = m && (m.querySelector('.md, .content, .text') || m);
  return body ? body.innerText.trim() : '';
}
async function exportConversation() {
  if (!state.conv) return;
  try {
    const c = await api.get(`/api/conversations/${state.conv.id}`);
    const text = (m) => (typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n') : ''));
    const md = [`# ${c.title || 'Conversation'}`, '', ...(c.messages || []).filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => `## ${m.role === 'user' ? 'You' : 'Teknik'}\n\n${text(m)}\n`)].join('\n');
    const a = el('a', { href: URL.createObjectURL(new Blob([md], { type: 'text/markdown' })), download: `${(c.title || 'conversation').replace(/[^\w .-]+/g, '').trim() || 'conversation'}.md` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } catch (e) { toast(e.message, 'error'); }
}
const winAction = (action) => { const n = nativeDesktop(); if (n && typeof n.window === 'function') n.window(action); };
const hasWindow = () => { const n = nativeDesktop(); return !!(n && typeof n.window === 'function'); };

commands.registerAll([
  { id: 'conversation.new', title: 'New conversation', keys: 'mod+n', icon: ICONS.edit, run: () => newChat() },
  { id: 'conversation.newInProject', title: 'New conversation in this project', keys: 'mod+shift+n', icon: ICONS.plus, when: () => !!(currentProjectId() && projectsUI && projectsUI.byId(currentProjectId())), run: () => newChat({ project: projectsUI.byId(currentProjectId()) }) },
  { id: 'palette.open', title: 'Search everything', keys: 'mod+k', icon: ICONS.search, palette: false, inFields: true, run: () => palette.open() },
  { id: 'go.conversation', title: 'Go to a conversation', icon: ICONS.chat, aliases: 'find search', run: () => palette.open({ filter: 'conversations' }) },
  { id: 'edit.find', title: 'Find in conversations', keys: 'mod+shift+f', icon: ICONS.search, palette: false, run: () => palette.open({ filter: 'conversations' }) },
  { id: 'project.openFolder', title: 'Open a project', hint: 'A folder on this computer, a linked computer or over SSH', keys: 'mod+o', icon: ICONS.folder, when: () => !!nativeCode() || (inCore() && !!filesUI) || !!projectsUI, run: () => openProjectChooser('local') },
  { id: 'project.openSsh', title: 'Open a project over SSH', icon: ICONS.globe, when: () => { const n = nativeCode(); return !!(n && typeof n.openProject === 'function'); }, run: () => openProjectChooser('ssh') },
  { id: 'project.new', title: 'New project', icon: ICONS.folder, when: () => !!projectsUI, run: () => { setDrawer(true); projectsUI.startCreate(); } },
  { id: 'conversation.stop', title: 'Stop', hint: 'Stop the answer or the work in progress', keys: 'mod+period', icon: ICONS.stopAudio, when: () => !!state.streaming, run: () => stopStreaming() },
  { id: 'conversation.handsOn', title: 'Hands-on mode on or off', menuTitle: 'Work on a computer', hint: 'The AI works on a computer and asks first', keys: 'mod+shift+h', icon: ICONS.hand, when: inCore, run: () => setMode(currentMode() === 'cowork' ? 'chat' : 'cowork') },
  { id: 'conversation.model', title: 'Change the model', keys: 'mod+shift+m', icon: ICONS.sparkle, run: () => { ui.modelSelect.focus(); try { ui.modelSelect.showPicker(); } catch { /* older engine: focused */ } } },
  { id: 'conversation.allow', title: 'Allow', keys: 'enter', palette: false, when: () => !!pendingApproval('allow'), run: () => pendingApproval('allow').click() },
  { id: 'conversation.deny', title: 'Deny', keys: 'escape', palette: false, when: () => !!pendingApproval('deny'), run: () => pendingApproval('deny').click() },
  { id: 'conversation.copyLast', title: 'Copy the last answer', keys: 'mod+shift+c', icon: ICONS.copy, when: () => !!lastAnswer(), run: async () => { try { await navigator.clipboard.writeText(lastAnswer()); toast('Copied'); } catch { toast('Could not copy', 'error'); } } },
  { id: 'conversation.export', title: 'Export this conversation', hint: 'As a Markdown file', icon: ICONS.file, when: () => !!state.conv, run: exportConversation },
  { id: 'conversation.rename', title: 'Rename this conversation', icon: ICONS.edit, when: () => !!(state.conv && ui.convList.querySelector(`.conv-item[data-id="${state.conv.id}"]`)), run: () => startRename(state.conv) },
  { id: 'conversation.delete', title: 'Delete this conversation', icon: ICONS.trash, when: () => !!state.conv, run: () => deleteConversation(state.conv) },
  { id: 'view.sidebar', title: 'Show or hide the sidebar', keys: 'mod+b', icon: ICONS.sidebar, run: () => shell.toggleSidebar() },
  { id: 'waiting.open', title: 'Waiting for you', hint: 'Approvals and finished work', icon: ICONS.inbox, when: inCore, run: openWaiting },
  { id: 'view.computers', title: 'Computers and models', hint: 'Where your AI runs', icon: ICONS.pc, run: openComputers },
  { id: 'app.thisComputer', title: 'This computer', hint: 'Teknik Core on this computer', icon: ICONS.pc, when: () => hereAvailable() || !!nativeComputer(), run: () => openThisComputer('home') },
  { id: 'phone.link', title: 'Use Teknik on your phone', hint: 'Show a code to scan with your phone', aliases: 'phone link qr scan mobile android iphone pair', icon: ICONS.pc, when: () => backendKind() !== 'local' && !linkTransport.idOfChoice(savedChoice()), run: () => openPhoneLinkSheet(toast) },
  { id: 'models.add', title: 'Add a model', hint: 'Download one from Hugging Face', aliases: 'download model hugging face', icon: ICONS.plus, when: () => hereAvailable() || !!(backendKind() !== 'local' && state.status && (state.status.nodes || []).length), run: () => openComputers(manageModelsPath()) },
  { id: 'computers.add', title: 'Add a computer or provider', aliases: 'connect core provider pair', icon: ICONS.plus, run: () => { openComputers('/models'); computersUI.openAdd(); } },
  { id: 'go.images', title: 'Images', icon: ICONS.image, when: () => inCore() && !!studioUI, run: () => studioUI.open('/images') },
  { id: 'go.crew', title: 'Crew', icon: ICONS.inbox, when: () => inCore() && !!crewUI, run: () => crewUI.open('/crew') },
  { id: 'settings.open', title: 'Settings', keys: 'mod+comma', icon: ICONS.gear, run: () => { setDrawer(false); settings.open('general'); } },
  ...[['appearance', 'Appearance'], ['ai', 'AI and models'], ['permissions', 'Permissions'], ['tools', 'Tools and connections'], ['notifications', 'Notifications'], ['shortcuts', 'Shortcuts'], ['account', 'Account and sign-in'], ['keys', 'Keys, SSH and devices'], ['data', 'Data and backups']]
    .map(([g, t]) => ({ id: `settings.${g}`, title: `Settings: ${t}`, icon: ICONS.gear, menu: false, run: () => settings.open(g) })),
  { id: 'server.change', title: 'Change server', hint: 'Use another Teknik Core', icon: ICONS.server, when: () => { const n = window.teknikNative; return !!(n && n.apiVersion >= 2 && typeof n.changeServer === 'function'); }, run: () => window.teknikNative.changeServer() },
  { id: 'theme.system', title: 'Look: match the system', icon: ICONS.sparkle, when: () => themeChoice() !== 'system', run: () => setTheme('system') },
  { id: 'theme.light', title: 'Look: light', icon: ICONS.sparkle, when: () => themeChoice() !== 'light', run: () => setTheme('light') },
  { id: 'theme.dark', title: 'Look: dark', icon: ICONS.sparkle, when: () => themeChoice() !== 'dark', run: () => setTheme('dark') },
  { id: 'view.zoomIn', title: 'Zoom in', keys: 'mod+=', altKeys: ['mod+shift+='], icon: ICONS.plus, when: hasWindow, run: () => winAction('zoomIn') },
  { id: 'view.zoomOut', title: 'Zoom out', keys: 'mod+-', when: hasWindow, run: () => winAction('zoomOut') },
  { id: 'view.zoomReset', title: 'Actual size', keys: 'mod+0', when: hasWindow, run: () => winAction('zoomReset') },
  { id: 'view.fullscreen', title: 'Full screen', keys: 'f11', when: hasWindow, run: () => winAction('fullscreen') },
  { id: 'go.back', title: 'Back', keys: 'alt+left', palette: false, run: () => history.back() },
  { id: 'go.forward', title: 'Forward', keys: 'alt+right', palette: false, run: () => history.forward() },
  { id: 'help.shortcuts', title: 'Keyboard shortcuts', icon: ICONS.kbd, run: () => palette.open({ filter: 'commands' }) },
]);

const palette = createPalette({
  conversations: () => state.conversations,
  projects: () => {
    const out = (projectsUI ? projectsUI.list : []).map((p) => ({ name: p.name, kind: 'Project', detail: p.chat_count ? `${p.chat_count} ${p.chat_count === 1 ? 'conversation' : 'conversations'}` : '', open: () => projectsUI.open(p.id) }));
    folderProjects().forEach((f) => out.push({ name: f.name, kind: 'Project', detail: f.label, open: f.open }));
    return out;
  },
  searchServer: async (q) => ((await api.get(`/api/conversations?limit=20&q=${encodeURIComponent(q)}`)).data || []),
  openConversation: (id) => openConversation(id),
  describe: (c) => [projectName(c.project_id), SOURCE_LABEL[c.source]].filter(Boolean).join(', '),
});
commands.bindKeys();
commands.labelKeys();
// Buttons that name a command run it (sidebar, title bar).
document.addEventListener('click', (e) => {
  const b = e.target.closest && e.target.closest('[data-command]');
  if (b && !b.disabled) { e.preventDefault(); commands.run(b.dataset.command, undefined, { source: 'click' }); }
});
// The title bar's "More": this conversation's commands.
$('#conv-more').addEventListener('click', (e) => {
  e.stopPropagation();
  commands.showMenu([{ command: 'conversation.rename' }, { command: 'conversation.export' }, { command: 'conversation.copyLast' }, '-',
    { command: 'conversation.model' }, { command: 'conversation.handsOn' }, '-', { command: 'conversation.delete', danger: true }, '-', { command: 'palette.open' }, { command: 'settings.open' }],
  $('#conv-more'), { label: 'Conversation' });
});
// Right-click in the conversation (outside text you selected, links and fields): its commands.
ui.scroll.addEventListener('contextmenu', (e) => {
  if (String(window.getSelection && window.getSelection()) || e.target.closest('a, input, textarea, select, pre, code')) return;
  commands.contextMenu(e, [{ command: 'conversation.copyLast' }, { command: 'conversation.export' }, '-', { command: 'conversation.new' }, { command: 'conversation.newInProject' }, { command: 'conversation.handsOn' }, '-', { command: 'palette.open' }]);
});

/* ---------- boot ---------- */
async function startApp() {
  ui.boot.hidden = true; ui.login.hidden = true; ui.shell.hidden = false;
  crewUI.setEnabled(backendKind() !== 'local');
  studioUI.setEnabled(backendKind() !== 'local');
  linkUI.setEnabled(backendKind() !== 'local');
  liveUI.setEnabled(backendKind() !== 'local'); liveUI.load(); // WP-R5a
  filesUI.setEnabled(backendKind() !== 'local'); // WP-R4
  ui.waiting.hidden = backendKind() === 'local'; renderWaiting([]);
  renderCodeNav();
  routeFromLocation(false);
  nativeReady = true; takeNative(); // WP-U2b: a clicked notification, a file to attach, a Quick ask question
  mobileReady({ onShare: nativeShare }); // WP-M1: Share to Teknik (Android)
  if (backendKind() !== 'local') approvalWatch.start(); else approvalWatch.stop();
  await Promise.all([
    refreshStatus(),
    projectsUI.load(),
    crewUI.load(),
    loadConversations(),
    api.get('/api/settings').then((s) => { state.settings = s; renderModelSelect(); renderPermission(); }).catch(() => {}),
  ]);
  // Own-AI mode: Teknik Cloud sync (if this browser connected an account and auto-sync is on).
  if (backendKind() === 'local') import('./js/cloud-sync.js').then((m) => m.startAuto({ onSynced: () => { loadConversations(); projectsUI.load(); } })).catch(() => {});
  clearInterval(statusTimer);
  statusTimer = setInterval(() => { refreshStatus(); crewUI.load(); }, 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshStatus(); });
}

// The desktop app's own page (RD2, replaces desktop/connect): the first start shows the first-run sheet; later starts
// go where the person chose: a Teknik Core's address, Teknik Core on this computer (Rust opens it), or own AI here.
// Once per session, so coming back to this page (Change server, This computer) does not jump away again.
const LAUNCHED = 'teknik.launched';
async function launch({ again = false } = {}) {
  const hash = location.hash;
  // A linked phone stays linked whatever page it comes back to (the Code view leaves to index.html#/models, ...).
  const linkedFirst = linkTransport.idOfChoice(savedChoice());
  if (linkedFirst && !again) { try { sessionStorage.setItem(LAUNCHED, '1'); } catch { /* ignore */ } await enterLinked(linkedFirst); takePendingLink(); return; }
  if (/^#\/(setup|models|settings)(\/|$)/.test(hash) && !again) { try { sessionStorage.setItem(LAUNCHED, '1'); } catch { /* ignore */ } enterLocal({ quiet: true }); return; }
  let first = false; try { first = !sessionStorage.getItem(LAUNCHED); sessionStorage.setItem(LAUNCHED, '1'); } catch { first = true; }
  const last = savedChoice();
  const linkedId = linkTransport.idOfChoice(last);
  if (linkedId) { await enterLinked(linkedId); takePendingLink(); return; }
  if (first || again) {
    if (last === 'here' && phoneCoreHere()) { enterLocal({ quiet: true }); androidNative('openTeknik').catch(() => openComputers('/models/this')); return; }
    if (last === 'here') { enterLocal({ quiet: true }); nativeGo('core-here?open=1'); return; }
    if (last && last !== 'local') {
      ui.boot.hidden = false;
      const ok = await connectCore(last, () => {});
      if (!ok) { saveMode('local'); setBackend('local'); showSetup('change', { error: `Could not reach ${last}. Check that it is running, or pick another way.`, address: last }); }
      return;
    }
  }
  if (!last) { setBackend('local'); document.body.classList.add('local-mode'); showSetup('first'); return; }
  enterLocal();
}

async function boot() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/sw.js').catch(() => {});
  const det = await detect();
  state.coreAvailable = det.core;
  setServedByCore(det.core); // a Teknik Core's own page never runs This computer itself (here.js)
  initPhoneCore({ smoke: () => smokeCore().catch((e) => console.error('teknik-core smoke:', e && e.message)) });
  if (isBundled(det.core)) { saveMode('local'); await launch(); takePendingLink(); return; }
  // A browser page with no Core behind it can be a linked phone too (the relay is https).
  if (!det.core && linkTransport.idOfChoice(savedChoice())) { await enterLinked(linkTransport.idOfChoice(savedChoice())); return; }
  // A Teknik Core serves this page: its sign-in is the default, unless this browser chose its own AI.
  // /link (approving a device) always needs the Core sign-in, even in a browser that chose its own AI.
  if (det.core && (savedMode() !== 'local' || /^\/link(\/|$)/.test(location.pathname))) {
    setBackend('core');
    if (det.signedIn) { await startApp(); return; }
    // The Teknik app's own Core, opened from this computer (for example the extension's old "Open Teknik to approve"):
    // the app approves the request, so there is no password to ask for.
    if (/^\/link(\/|$)/.test(location.pathname) && await approveHere()) { showApproveHere(); return; }
    showLogin();
    return;
  }
  // No core here (for example a static host): the app runs on the visitor's own AI.
  enterLocal();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
