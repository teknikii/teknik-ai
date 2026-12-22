// First run (RD2): a four-step sheet in the main window, attached to the title bar: where your AI runs, models, your
// folders, shortcuts. It replaces the desktop start page (desktop/connect) and the old "Use your own AI" card.
// Kept from WP-U1: the choices are equal and none is preselected; downloads have plain names; the status says
// "Setting up" while the first models download; add-ons (voice, spoken replies, images) are offered only once the
// main model works, unticked; "Start with my computer" is unticked; only the models picked are downloaded; signed in
// to a Teknik Core, lending this computer's GPU to it comes first and keeps the conversations on that Core.
// The same sheet changes it later (Settings, Data and backups, Change server; the app menu): mode 'change'.
import { el } from './render.js';
import { providerForm } from './local/provider-form.js';
import * as localCfg from './local/config.js';
import { ROLE_LABEL, fmtBytes, fitBadge, meter, hfFinder, budgetFrom, budgetBar, hardwareSummary, fitLeft } from './models-ui.js';
import { native, hereAvailable, hereStatus, waitForRuntime, controlApi, stepName } from './here.js';
import { connectCore, saveChoice, savedChoice, currentChoice, loadConnect } from './connect.js';
import { nativeOs, comboLabel } from './native-os.js';
import { phonePanel } from './phone-link-ui.js';
import { phoneCoreHere, phoneCoreBlocked } from './android-core.js';

const STEPS = ['Where your AI runs', 'Models', 'Your folders', 'Shortcuts'];
const PHONE_STEPS = ['Where your AI runs', 'Models', 'Name', 'Review']; // On this phone: no folders, no keys
// The Teknik app on a phone (Android, iPhone): linking to your computer comes first, with no address to type
// (contracts section 46). Typing an address stays under Advanced.
const onPhone = () => { const n = window.teknikNative; return !!(n && (n.platform === 'android' || n.platform === 'ios')); };
// Teknik Core on the phone itself (Android; docs/plans/android-core.md): the same steps as on a computer, in a
// phone's words, without lending (a phone is never another Core's GPU), the models folder or start with the phone.
const phoneHere = () => onPhone() && phoneCoreHere();
/** The here-flow's words on a phone: "this computer" becomes "this phone". */
const dv = (t) => (phoneHere() ? String(t).replace(/\bthis computer\b/g, 'this phone').replace(/\bThis computer\b/g, 'This phone').replace(/\byour computer\b/g, 'your phone').replace(/\bYour computer\b/g, 'Your phone') : t);
const SUGGESTED_QUICK = 'CommandOrControl+Shift+Space';
// Where the desktop app comes from (the project's own releases page; nothing hosted by us is needed to run it).
export const DOWNLOAD_URL = 'https://github.com/teknikii/teknik-ai/releases/latest';

/**
 * ctx: {toast, bundled() (desktop app's own page), coreAvailable() (a Teknik Core serves this page),
 *   onProvider() (a provider was saved: start the app on it), onUseCore() (sign in to the Core on this site),
 *   onKeep() (change mode: keep what I have), openComputers(path)}
 */
export function createSetup(ctx) {
  let root = null; let s = null; // s: the sheet's state

  function close() { if (s && s.es) { s.es.close(); s.es = null; } if (root) { root.remove(); root = null; } document.removeEventListener('keydown', onKey, true); document.body.classList.remove('setup-open'); }
  const isOpen = () => !!(root && root.isConnected);
  // Esc closes the sheet on every step (a sheet over the search box or a select keeps its own Esc).
  function onKey(e) {
    if (e.key !== 'Escape' || !s || !root) return;
    if (document.querySelector('.msheet-back')) return;
    e.stopPropagation(); e.preventDefault(); requestClose();
  }
  function keep() { close(); if (ctx.onKeep) ctx.onKeep(); }
  const activeDownloads = () => Object.entries((s && s.progress) || {}).filter(([, p]) => p && !p.finished && !p.error && p.total).map(([id]) => id);
  // Cancel or Close: always a way out. Only a running download asks first; closing leaves the app usable without AI
  // ("No AI set up"), and setup is there again from Settings and the strip at the foot of the sidebar.
  async function requestClose() {
    const running = activeDownloads();
    if (running.length) {
      if (!confirm('Stop the download and close?')) return;
      for (const id of running) { try { await s.api('POST', `/models/${encodeURIComponent(id)}/cancel`); } catch { /* it may have finished */ } }
    }
    const mode = s.mode;
    close();
    if (mode === 'change' && ctx.onKeep) ctx.onKeep();
    else if (ctx.onClosed) ctx.onClosed({ step: s.step });
  }

  /** mode: 'first' | 'change' | 'here' (straight to Teknik Core on this computer) | 'lend' (its GPU for a Core). */
  function open(mode = 'first', { error = null, address = '', link = null } = {}) {
    const current = currentChoice(); const last = savedChoice();
    const canHere = !!(ctx.bundled() && hereAvailable());
    const signedCore = current === 'core' ? last : null;
    s = { mode, step: 0, choice: null, sub: null, canHere, current, signedCore, msg: error, address: address || (current === 'core' ? last : ''), plan: null, sel: null, C: null, api: null, done: false, ok: {} };
    // Where Teknik Core cannot run (a browser, a phone): the sign-in to the Core serving this page comes first when there is
    // one, else the provider. The desktop app keeps every choice equal (nothing preselected).
    if (!canHere && mode === 'first') s.choice = ctx.coreAvailable() ? 'signin' : onPhone() ? 'link' : 'provider';
    if (link) { s.choice = 'link'; s.linkText = link; }
    if (mode === 'here' && canHere) { s.choice = 'here'; s.sub = 'local'; s.step = 1; }
    if (mode === 'lend' && canHere) { s.choice = 'here'; s.sub = 'attach'; s.step = 1; }
    if (error && onPhone()) { s.choice = 'link'; s.linkMsg = error; s.msg = null; } else if (error) s.choice = 'core';
    if (!root) {
      root = el('div', { class: 'setup-back', id: 'setup-sheet' });
      document.body.append(root); document.body.classList.add('setup-open');
      document.addEventListener('keydown', onKey, true);
    }
    render();
  }

  // ---------- step 1: where your AI runs ----------
  function choices() {
    const list = [];
    const host = (u) => { try { return new URL(u).host; } catch { return u; } };
    const here = phoneHere()
      ? { id: 'here', title: 'On this phone', blurb: 'Teknik Core runs on this phone: your conversations, Crew, tools and the AI itself. Only the models you pick are downloaded. Phones run smaller models than computers, and answers come slower.' }
      : { id: 'here', title: onPhone() ? 'On this phone' : 'On this computer', blurb: ctx.bundled() && !onPhone() ? 'Teknik Core runs here and downloads the models you pick. About 60 MB, then the models. Your conversations, Crew and tools are kept on this computer.' : onPhone() ? 'Teknik Core running on the phone itself.' : 'Needs the Teknik desktop app for Windows, macOS or Linux.',
        disabled: !s.canHere, why: phoneCoreBlocked() || (ctx.bundled() ? 'Teknik Core runs on Windows, macOS or Linux. On this device, use a Teknik Core on another computer or a provider.' : 'Teknik Core runs in the Teknik desktop app on Windows, macOS or Linux. Get the app, or pick another way.') };
    // Where it cannot run (a browser, a phone) it cannot be picked: shown last, as unavailable (a browser gets the
    // download link).
    if (s.canHere) list.push(here);
    if (ctx.coreAvailable()) list.push({ id: 'signin', title: 'Sign in to the Teknik Core on this site', blurb: 'Use its models, tools and your synced conversations.' });
    if (onPhone()) list.push({ id: 'link', title: 'Link to your computer', blurb: 'Scan the code your computer shows. Nothing to type, at home or away.' });
    else list.push({ id: 'core', title: 'On another computer that runs Teknik Core', blurb: s.signedCore ? `Now: ${host(s.signedCore)}. Your own, or one someone gave you access to. You need its address.` : 'Your own, or one someone gave you access to. You need its address.' });
    list.push({ id: 'provider', title: 'With a provider or model server you already use', blurb: `OpenAI, Anthropic, OpenRouter, Gemini, or Ollama and LM Studio on your network. Your key stays ${ctx.bundled() ? (onPhone() ? 'on this phone' : 'on this computer') : 'in this browser'}.` });
    if (!s.canHere) list.push({ ...here, unavailable: true });
    return list;
  }
  function stepWhere() {
    const list = choices();
    const cards = list.map((c) => {
      const on = s.choice === c.id;
      const isNow = s.mode === 'change' && ((c.id === 'here' && s.current === 'here') || (c.id === 'core' && s.current === 'core') || (c.id === 'link' && (s.current === 'link' || s.current === 'core')) || (c.id === 'provider' && s.current === 'chat'));
      const card = el('div', { class: `setup-choice${on ? ' on' : ''}${c.disabled ? ' off' : ''}`, 'data-choice': c.id },
        el('button', { type: 'button', role: 'radio', class: 'setup-radio', id: `choice-${c.id}`, 'aria-checked': String(on), 'aria-pressed': String(on), 'aria-describedby': `blurb-${c.id}`, 'aria-disabled': c.unavailable ? 'true' : null,
          onclick: () => { if (c.unavailable) return; s.choice = c.id; s.msg = null; render(); } },
          el('span', { class: 'rb', 'aria-hidden': 'true' }), el('span', { class: 'setup-choice-t' }, el('strong', {}, c.title, isNow ? el('span', { class: 'now', text: 'Current' }) : null),
            el('span', { class: 'blurb', id: `blurb-${c.id}`, text: c.blurb }))));
      if (on) card.append(choiceBody(c));
      else if (c.unavailable) card.append(el('p', { class: 'setup-why', id: 'here-no' }, `${c.why} `,
        phoneCoreBlocked() ? el('a', { href: '#', id: 'here-link', text: 'Link to your computer', onclick: (e) => { e.preventDefault(); s.choice = 'link'; s.msg = null; render(); } })
          : ctx.bundled() ? null : el('a', { href: DOWNLOAD_URL, target: '_blank', rel: 'noopener', id: 'here-download', text: 'Download Teknik' })));
      return card;
    });
    return [el('h2', { text: s.mode === 'change' ? 'Where should your AI run from now on?' : 'Where should your AI run?' }),
      el('p', { class: 'setup-lead', text: 'Pick one to start. You can add the others later and use several at once.' }),
      el('div', { class: 'setup-choices', role: 'radiogroup', 'aria-label': 'Where your AI runs' }, cards),
      s.mode === 'change' && s.current ? el('p', { class: 'setup-keep', id: 'keep' }, el('a', { href: '#', id: 'keep-link', text: 'Keep what I have', onclick: (e) => { e.preventDefault(); keep(); } })) : null,
      s.mode === 'change' && s.current === 'here' && s.choice && s.choice !== 'here' ? el('p', { class: 'setup-note', id: 'here-still' }, dv('Teknik Core on this computer keeps running. '),
        el('a', { href: '#', id: 'open-computer', text: 'Turn it off in Computers and models', onclick: (e) => { e.preventDefault(); close(); ctx.openComputers('/models/this/settings'); } })) : null];
  }
  function choiceBody(c) {
    if (c.disabled) return el('p', { class: 'setup-why', id: 'here-no', text: c.why });
    if (c.id === 'here' && phoneHere()) {
      s.sub = 'local';
      return el('div', { class: 'setup-sub', id: 'here-ok' },
        el('p', { class: 'setup-small', text: 'Teknik Core runs while you use it and shows a notification with Stop. Nothing downloads until you finish, and only the models you pick.' }));
    }
    if (c.id === 'here') {
      // Signed in to a Teknik Core: lending this GPU to it is the likely reason, so it comes first and names it.
      const host = s.signedCore ? (() => { try { return new URL(s.signedCore).host; } catch { return s.signedCore; } })() : null;
      const subs = [['local', 'Keep my conversations on this computer', 'This computer is your Teknik Core: conversations, Crew, tools and the AI itself. Best for most people.'],
        ['attach', host ? `Use this computer's GPU for ${host}` : "Lend this computer's GPU to a Teknik Core", 'Your conversations stay on that Teknik Core. This computer runs its models. You pair it with a code.']];
      if (host) subs.reverse();
      if (!s.sub) s.sub = subs[0][0];
      return el('div', { class: 'setup-sub', id: 'here-ok', role: 'radiogroup', 'aria-label': 'How this computer is used' }, subs.map(([id, t, d]) => el('label', { class: 'setup-subopt' },
        el('input', { type: 'radio', name: 'here-sub', id: `here-${id}`, checked: s.sub === id, onchange: () => { s.sub = id; } }), el('span', {}, el('b', { text: t }), el('small', { text: d })))),
        el('p', { class: 'setup-small', text: 'Nothing downloads until you finish. Only the models you pick are downloaded; voice, spoken replies and pictures only if you tick them later.' }));
    }
    if (c.id === 'link') {
      if (!s.linkPanel) {
        s.linkPanel = phonePanel({ toast: ctx.toast, initial: s.linkText || null, message: s.linkMsg || null,
          onLinked: (record, conn) => { close(); if (ctx.onLinked) ctx.onLinked(record, conn); },
          advanced: () => addressBox(true) });
      }
      return el('div', { class: 'setup-sub' }, s.linkPanel);
    }
    if (c.id === 'core') return addressBox(false);
    return el('span');
  }
  // The address field: the 'core' choice on a computer; under Advanced (with its own Connect) on a phone.
  function addressBox(withButton) {
    {
      const url = el('input', { class: 'input', id: 'setup-url', type: 'url', inputmode: 'url', autocomplete: 'url', placeholder: 'https://core.example.com or http://192.168.1.20:3000', 'aria-label': 'Teknik Core address', value: s.address || '', oninput: (e) => { s.address = e.target.value; } });
      if (!withButton) setTimeout(() => { if (url.isConnected && !url.value) url.focus(); }, 30);
      url.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (withButton) connectAddress(); else next(); } });
      if (withButton) return el('div', {}, el('div', { class: 'pl-row' }, url, el('button', { type: 'button', class: 'btn', id: 'setup-url-go', text: 'Connect', onclick: () => connectAddress() })),
        el('p', { class: `setup-msg${s.msg && s.msgBad !== false ? ' bad' : ''}`, id: 'setup-msg', role: 'status', text: s.msg || '' }));
      return el('div', { class: 'setup-sub' }, url, el('p', { class: `setup-msg${s.msg && s.msgBad !== false ? ' bad' : ''}`, id: 'setup-msg', role: 'status', text: s.msg || '' }));
    }
  }
  async function connectAddress() {
    s.msgBad = true;
    const ok = await connectCore(s.address, (t, bad) => { s.msg = t; s.msgBad = !!bad; const m = root && root.querySelector('#setup-msg'); if (m) { m.textContent = t; m.classList.toggle('bad', !!bad); } });
    if (!ok) render();
  }

  // ---------- step 2: models ----------
  async function startHere() {
    s.busy = true; render();
    const show = (node) => { s.waitView = node; render(); };
    const st = await hereStatus();
    if (st && !st.on && st.supported !== false) { try { await native('enable'); } catch (e) { ctx.toast(String(e), 'error'); } }
    const C = await waitForRuntime(show, { autoEnable: true, toast: ctx.toast, alive: isOpen });
    s.waitView = null;
    if (!C) { s.busy = false; return; }
    s.C = C; s.api = controlApi(C);
    try {
      const state = await s.api('GET', '/state'); s.state = state;
      if (s.sub === 'local' && state.mode !== 'local') { await s.api('POST', '/setup/local'); }
      if (s.sub === 'local' || state.mode) await loadPlan();
    } catch (e) { ctx.toast(e.message, 'error'); }
    s.busy = false; render();
  }
  async function loadPlan() {
    const plan = await s.api('GET', '/setup/plan');
    const roles = {};
    for (const r of ['main', 'coder', 'fast']) roles[r] = plan.picks[r] ? { ...plan.picks[r] } : { kind: 'none' };
    const ex = plan.extras || {};
    s.plan = plan;
    s.sel = { roles, imageModel: ex.imageModel || (ex.installed && ex.installed.imageModel) || 'zimage', modelsDir: plan.modelsDir, name: plan.name };
    s.state = await s.api('GET', '/state');
  }
  const optKey = (o) => `${o.kind}:${o.id || o.repo || ''}`;
  // Download total: a model shared by two roles downloads once.
  function total() { const seen = new Map(); for (const o of Object.values(s.sel.roles)) if (o && ((o.kind === 'curated' && !o.found) || o.kind === 'hf')) seen.set(optKey(o), Math.max(seen.get(optKey(o)) || 0, o.size || 0)); return [...seen.values()].reduce((a, b) => a + b, 0); }
  // The budget for the picks now (chat models only here; add-ons join once they are ticked, after the model works).
  const mem = () => (s.plan && s.plan.memory) || null;
  const extrasPicked = () => (s.addOns ? { voice: s.addOns.voice, speech: s.addOns.speech, images: s.addOns.images ? s.addOns.imageModel : null } : {});
  const budget = () => (mem() ? budgetFrom(mem(), { ...s.sel.roles, ...extrasPicked() }) : null);
  // A role that shares the Main model follows it when Main changes.
  function setRole(r, o) {
    s.sel.roles[r] = o; s.ok[r] = false;
    if (r === 'main') for (const x of ['coder', 'fast']) if (s.sel.roles[x] && s.sel.roles[x].shared === 'main') s.sel.roles[x] = o && o.kind !== 'none' ? { ...o, shared: 'main' } : { kind: 'none' };
  }
  // Big picks are never taken silently: a tight or too big model needs "Use it anyway" before Continue.
  const needsOk = (r) => { const o = s.sel.roles[r]; return !!o && !o.shared && (o.fits === 'tight' || o.fits === 'no') && !s.ok[r]; };
  const blocked = () => ['main', 'coder', 'fast'].some(needsOk);
  function roleField(r) {
    const plan = s.plan; const sel = s.sel; const opts = plan.roles[r] || []; const cur = sel.roles[r];
    const found = opts.filter((o) => o.source === 'found'); const rec = opts.filter((o) => o.source !== 'found');
    // Judged against what is left after the other picks (voice and spoken replies stay loaded beside it).
    const b = budget(); const staying = b ? b.stay : 0;
    const fitOf = (o) => (mem() ? fitLeft(mem(), o, staying) : o.fits);
    const fitText = (o) => { const f = fitOf(o); return f === 'over' ? 'Too big with your other picks' : o.fitLabel || ''; };
    const label = (o) => `${o.name} (${o.kind === 'installed' && !o.external ? 'installed' : o.found || o.external ? dv('on this computer, no download') : fmtBytes(o.size)}), ${fitText(o)}`;
    const main = sel.roles.main && sel.roles.main.kind !== 'none' ? sel.roles.main : null;
    const src = Object.fromEntries((plan.sources || []).map((x) => [x.id, x.title]));
    const pick = el('select', { class: 'input', 'aria-label': `${ROLE_LABEL[r]} model`, onchange: (ev) => {
      const v = ev.target.value;
      if (v === 'none') setRole(r, { kind: 'none' });
      else if (v === 'shared') setRole(r, { ...main, shared: 'main' });
      else if (v === 'search' || v === 'uncensored') { s.searchFor = r; s.searchUncensored = v === 'uncensored'; render(); return; }
      else { const o = opts.find((x) => optKey(x) === v); setRole(r, { ...o, fits: fitOf(o) === 'over' ? 'no' : o.fits }); }
      render();
    } },
    r !== 'main' && main ? el('option', { value: 'shared', selected: !!(cur && cur.shared === 'main'), text: `Same as Main: ${main.name} (shared, no extra download)` }) : null,
    found.length ? el('optgroup', { label: dv(src.found || 'Found on this computer') }, found.map((o) => el('option', { value: optKey(o), 'data-fit': fitOf(o) || '', selected: !!(cur && !cur.shared && optKey(cur) === optKey(o)), text: label(o) }))) : null,
    el('optgroup', { label: src.recommended || 'Recommended for you' }, rec.map((o) => el('option', { value: optKey(o), 'data-fit': fitOf(o) || '', selected: !!(cur && !cur.shared && optKey(cur) === optKey(o)), text: label(o) }))),
    cur && cur.kind === 'hf' ? el('option', { value: optKey(cur), selected: true, text: `${cur.name}  (${fmtBytes(cur.size)})` }) : null,
    el('option', { value: 'search', text: `${src.search || 'Search Hugging Face'}...` }),
    el('option', { value: 'uncensored', text: `${src.uncensored || 'Uncensored models'}...` }),
    el('option', { value: 'none', selected: !cur || cur.kind === 'none', text: src.none || 'None for this role' }));
    const what = { main: 'Conversations and Hands-on', coder: 'Projects with code and the terminal agent', fast: 'Quick ask, titles and summaries' }[r];
    const badge = cur && cur.shared ? el('span', { class: 'mbadge ok', 'data-shared': 'main', text: 'Shared with Main' }) : cur && cur.fitLabel ? fitBadge(cur.fits || '', cur.fits === 'no' && fitOf(cur) === 'over' ? 'Too big with your other picks' : cur.fitLabel) : null;
    const confirmRow = needsOk(r) ? el('div', { class: `setup-confirm${cur.fits === 'no' ? ' no' : ''}`, 'data-confirm': r, role: 'alert' },
      el('span', { text: dv(cur.fits === 'no' ? `${cur.name} is too big for this computer. It can freeze it.` : `${cur.name} is a tight fit. Your computer may slow down while it runs.`) }),
      r !== 'main' && main ? el('button', { type: 'button', class: 'btn btn-sm', text: 'Share the Main model', onclick: () => { setRole(r, { ...main, shared: 'main' }); render(); } }) : null,
      el('button', { type: 'button', class: 'btn btn-sm', 'data-action': 'confirm-big', text: 'Use it anyway', onclick: () => { s.ok[r] = true; render(); } })) : null;
    return el('div', { class: 'srow setup-role', 'data-role': r }, el('div', { class: 'srow-t' }, el('b', { text: ROLE_LABEL[r] }), el('small', { text: what })),
      el('div', { class: 'srow-c' }, pick, badge), confirmRow);
  }
  // Over budget: share Main, or pick the smaller safe default for that role.
  function smallerFor(r) {
    const opts = (s.plan.roles[r] || []).filter((o) => o.fits === 'easy' && o.loaded).sort((a, b) => b.loaded - a.loaded);
    const b = budget(); const staying = b ? b.stay : 0;
    const o = opts.find((x) => fitLeft(mem(), x, staying) === 'easy');
    if (o) setRole(r, { ...o }); render();
  }
  function attachForm() {
    const core = el('input', { class: 'input', placeholder: 'https://ai.example.com', autocomplete: 'url', 'aria-label': 'Core address', value: /^https?:\/\//.test(s.signedCore || '') ? s.signedCore : '' });
    const code = el('input', { class: 'input', placeholder: 'ABCD-EFGH', autocomplete: 'one-time-code', 'aria-label': 'Pairing code' });
    const go = el('button', { type: 'button', class: 'btn btn-primary', text: 'Pair' });
    go.addEventListener('click', async () => {
      go.disabled = true;
      try { await s.api('POST', '/setup/attach', { core: core.value, code: code.value }); await loadPlan(); ctx.toast('Paired'); render(); }
      catch (e) { ctx.toast(e.message, 'error'); go.disabled = false; }
    });
    return el('div', { class: 'setup-attach' }, el('h3', { text: "Use this computer's GPU for another Teknik Core" }),
      el('p', { class: 'setup-lead', text: 'Your conversations stay on that Teknik Core. This computer runs its models. On that Core: Computers and models, Add a computer or provider, Make a pairing code.' }),
      el('label', { class: 'field' }, el('span', { text: 'Core address' }), core),
      el('label', { class: 'field' }, el('span', { text: 'Pairing code' }), code), el('div', { class: 'mrow' }, go),
      el('button', { type: 'button', class: 'btn btn-ghost', text: 'Keep my conversations on this computer instead', onclick: async () => { s.sub = 'local'; try { await s.api('POST', '/setup/local'); await loadPlan(); } catch (e) { ctx.toast(e.message, 'error'); } render(); } }));
  }
  function stepModels() {
    if (s.choice === 'provider') {
      return [el('h2', { text: 'Your provider and model' }), el('p', { class: 'setup-lead', text: 'Pick the provider, paste your key or the address of your model server, then load its models.' }),
        el('div', { id: 'setup-form' }, providerForm({ saveLabel: 'Continue', toast: ctx.toast, onSave: async (p) => {
          localCfg.update((c) => { c.providers.push(p); c.activeProvider = p.id; c.settings.default_model = localCfg.modelId(p.id, p.model); });
          saveChoice('local'); s.providerSaved = p; s.step = 2; render();
        } }))];
    }
    if (s.waitView) return [el('h2', { text: 'Getting Teknik Core ready' }), s.waitView];
    if (!s.api) { if (!s.busy) { s.busy = true; setTimeout(() => { s.busy = false; startHere(); }, 0); } return [el('h2', { text: 'Getting Teknik Core ready' }), el('p', { class: 'setup-lead', text: dv('Starting Teknik Core on this computer...') })]; }
    if (s.sub === 'attach' && !(s.state && s.state.mode)) return [attachForm()];
    if (!s.plan) { loadPlan().then(render).catch((e) => ctx.toast(e.message, 'error')); return [el('h2', { text: dv('Checking this computer') }), el('p', { class: 'setup-lead', text: dv('Looking for models already on this computer...') })]; }
    const t = total(); const over = s.plan.freeDisk != null && t > s.plan.freeDisk;
    const m = mem();
    const none = !s.sel.roles.main || s.sel.roles.main.kind === 'none';
    return [el('h2', { text: 'Choose your models' }), el('p', { class: 'setup-lead', text: dv('One small model that fits easily is picked for you and shared by every role. Models already on this computer are used where they are, never downloaded again.') }),
      hardwareSummary(m),
      m ? budgetBar(m, budget(), { onShare: (r) => { setRole(r, { ...s.sel.roles.main, shared: 'main' }); render(); }, onSmaller: (r) => smallerFor(r) }) : null,
      none && s.plan.picks && !s.plan.picks.main ? el('p', { class: 'setup-note', 'data-none-fits': '1', text: dv('No recommended model fits this computer with room to spare. Pick one anyway below, or go back and use a provider or another computer.') }) : null,
      el('section', { 'data-step': 'roles', class: 'sgroup' }, ['main', 'coder', 'fast'].map(roleField)),
      s.searchFor ? el('div', { class: 'setup-search' }, el('div', { class: 'mrow' }, el('b', { text: `Pick a model for ${ROLE_LABEL[s.searchFor]}` }), el('button', { type: 'button', class: 'btn btn-sm', text: 'Cancel', onclick: () => { s.searchFor = null; render(); } })),
        (() => {
          const f = hfFinder({ search: (q, unc) => s.api('GET', unc ? '/hf/search?uncensored=1' : `/hf/search?q=${encodeURIComponent(q)}`), repo: (id) => s.api('GET', `/hf/repo?id=${encodeURIComponent(id)}`) },
            { toast: ctx.toast, pickOnly: ROLE_LABEL[s.searchFor], onPicked: ({ item, quant }) => {
              const fits = quant.fit ? quant.fit.fit : { gpu: 'easy', partial: 'tight', cpu: 'tight', no: 'no' }[quant.plan.fits] || 'tight';
              setRole(s.searchFor, { kind: 'hf', repo: item.id, quant: quant.quant, name: `${item.id.split('/')[1].replace(/-GGUF$/i, '')} (${quant.quant})`, size: quant.size, loaded: quant.fit ? quant.fit.loaded : quant.size * 1.1, fitLabel: quant.fit ? quant.fit.label : quant.plan.label, fits });
              s.searchFor = null; render();
            } });
          if (s.searchUncensored) { s.searchUncensored = false; setTimeout(() => { const b = f.querySelectorAll('.msearch .btn')[1]; if (b) b.click(); }); }
          return f;
        })()) : null,
      el('p', { class: over ? 'merror' : 'setup-small', 'data-total': String(t), text: `Download: ${fmtBytes(t)}${s.plan.freeDisk != null ? `, free disk ${fmtBytes(s.plan.freeDisk)}` : ''}${over ? '. More than your free disk.' : ''}` })];
  }

  // ---------- step 3: folders ----------
  function stepFolders() {
    if (s.choice === 'provider') {
      return [el('h2', { text: 'Your folders' }), el('p', { class: 'setup-lead', text: 'Projects are folders you open: Ctrl+O, or Projects in the sidebar. The AI only works in a folder you open. The mode in the message box says when it asks you first.' }),
        el('div', { class: 'sgroup' }, el('div', { class: 'srow' }, el('div', { class: 'srow-t' }, el('b', { text: 'Nothing to set now' }), el('small', { text: 'Add folders when you open your first project.' }))))];
    }
    const sel = s.sel;
    if (phoneHere()) {
      // A phone keeps models in Teknik's own storage (removed with the app): only the name is asked.
      const name = el('input', { class: 'input', value: sel.name || '', 'aria-label': 'Name for this phone', oninput: (ev) => { sel.name = ev.target.value; } });
      return [el('h2', { text: 'Name and storage' }), el('p', { class: 'setup-lead', text: 'Models are kept in Teknik\'s own storage on this phone and are removed with the app.' }),
        el('section', { 'data-step': 'folder', class: 'sgroup' },
          el('label', { 'data-step': 'name', class: 'srow' }, el('span', { class: 'srow-t' }, el('b', { text: 'Name' }), el('small', { text: 'How this phone shows in Teknik.' })), el('span', { class: 'srow-c wide' }, name)))];
    }
    const folder = el('input', { class: 'input', value: sel.modelsDir || '', 'aria-label': 'Models folder', oninput: (ev) => { sel.modelsDir = ev.target.value.trim(); } });
    const name = el('input', { class: 'input', value: sel.name || '', 'aria-label': 'Name for this computer', oninput: (ev) => { sel.name = ev.target.value; } });
    return [el('h2', { text: 'Your folders' }), el('p', { class: 'setup-lead', text: 'Where models are kept, and what this computer is called in Teknik. Projects and Hands-on stay inside your workspace and the folders you add later.' }),
      el('section', { 'data-step': 'folder', class: 'sgroup' },
        el('label', { class: 'srow' }, el('span', { class: 'srow-t' }, el('b', { text: 'Models folder' }), el('small', { text: 'New models download here. A big disk is fine. Models in other known folders stay where they are.' })), el('span', { class: 'srow-c wide' }, folder)),
        (s.plan.folders || []).filter((f) => !f.primary).length ? el('div', { class: 'srow' }, el('div', { class: 'srow-t' }, el('b', { text: 'Also looking in' }), el('small', { text: s.plan.folders.filter((f) => !f.primary).map((f) => f.path).join(', ') }))) : null,
        el('label', { 'data-step': 'name', class: 'srow' }, el('span', { class: 'srow-t' }, el('b', { text: 'Name' }), el('small', { text: 'How this computer shows in Teknik.' })), el('span', { class: 'srow-c wide' }, name)))];
  }

  // ---------- step 4: shortcuts, then finish ----------
  function stepShortcuts() {
    const n = nativeOs();
    const rows = [];
    if (n) {
      const os = n.os || {};
      if (s.quick === undefined) s.quick = false;
      const box = el('input', { type: 'checkbox', checked: !!(s.quick || os.quickAsk), disabled: !!os.quickAsk, onchange: (e) => { s.quick = e.target.checked; } });
      rows.push(el('label', { class: 'srow' }, el('span', { class: 'srow-t' }, el('b', { text: `Quick ask on ${comboLabel(os.quickAsk || SUGGESTED_QUICK)}` }), el('small', { text: 'A small window from anywhere, answered by the same AI. Teknik asks before taking the keys. Off unless you tick it.' })), el('span', { class: 'switch' }, box, el('span'))));
    }
    if (s.choice === 'here' && s.api && !phoneHere()) {
      if (s.autostart === undefined) s.autostart = false;
      rows.push(el('label', { class: 'srow' }, el('span', { class: 'srow-t' }, el('b', { text: 'Start with my computer' }), el('small', { text: 'So your AI is always ready. Off unless you tick it.' })),
        el('span', { class: 'switch' }, el('input', { type: 'checkbox', 'data-autostart': '1', checked: false, onchange: (e) => { s.autostart = e.target.checked; } }), el('span'))));
    }
    if (!phoneHere()) rows.push(el('div', { class: 'srow' }, el('div', { class: 'srow-t' }, el('b', { text: 'Search everything' }), el('small', { text: 'Conversations, projects, files and every command.' })), el('kbd', { class: 'skbd', text: /Mac/.test(navigator.platform) ? 'Cmd+K' : 'Ctrl+K' })));
    if (!phoneHere()) rows.push(el('div', { class: 'srow' }, el('div', { class: 'srow-t' }, el('b', { text: 'New conversation' }), el('small', { text: 'All shortcuts are in Settings, Shortcuts.' })), el('kbd', { class: 'skbd', text: /Mac/.test(navigator.platform) ? 'Cmd+N' : 'Ctrl+N' })));
    if (s.choice === 'here' && s.plan) {
      const line = (k, v) => el('div', { class: 'srow' }, el('div', { class: 'srow-t' }, el('b', { text: k })), el('div', { class: 'srow-c', text: v }));
      const roleText = (o) => (!o || o.kind === 'none' ? 'none' : o.shared === 'main' ? `${o.name} (same as Main)` : `${o.name} (${o.kind === 'installed' && !o.external ? 'installed' : o.found || o.external ? dv('on this computer, no download') : fmtBytes(o.size || 0)})`);
      rows.push(el('section', { 'data-step': 'review', class: 'sgroup setup-review' }, line('Main', roleText(s.sel.roles.main)), line('Coder', roleText(s.sel.roles.coder)), line('Quick', roleText(s.sel.roles.fast)),
        phoneHere() ? null : line('Folder', s.sel.modelsDir), line('Name', s.sel.name || '-'), line('Download', fmtBytes(total()))));
    }
    if (phoneHere()) return [el('h2', { text: 'Ready to set up' }), el('p', { class: 'setup-lead', text: 'Only these models download. Use Wi-Fi if your data plan is small.' }), el('div', { class: 'sgroup' }, ...rows)];
    return [el('h2', { text: 'Shortcuts' }), el('p', { class: 'setup-lead', text: 'Two keys worth knowing. Nothing here is on unless you tick it.' }), el('div', { class: 'sgroup' }, ...rows)];
  }

  // After "Download and set up": what downloads, in plain words; then add-ons (unticked) and Start my AI.
  function stepDownloading() {
    const st = s.state || {};
    const active = Object.entries(s.progress || {}).filter(([, p]) => p && !p.finished && !p.error && p.total);
    const done = (st.models && st.models.installed.length > 0) && !active.length && !(st.setup && st.setup.running);
    const models = [...(s.models || []), ...Object.values((s.plan && s.plan.picks) || {})];
    const out = [el('h2', { text: done ? 'All set' : 'Downloading' })];
    if (!done && !active.length) out.push(el('p', { class: 'setup-lead', 'data-setup': 'preparing', text: 'Getting ready to download...' }));
    if (active.length) {
      out.push(el('div', { class: 'sgroup' }, active.map(([id, p]) => el('div', { class: 'srow', 'data-download': id }, el('div', { class: 'srow-t' }, el('b', { text: stepName(id, models) })),
        el('div', { class: 'srow-c wide' }, meter(p.done, p.total, `${fmtBytes(p.done || 0)} of ${fmtBytes(p.total || 0)}${p.bps ? `, ${fmtBytes(p.bps)}/s` : ''}`))))));
      out.push(el('p', { class: 'setup-small', text: 'You can close this; the downloads keep going and show in Computers and models.' }));
    }
    if (done) out.push(addOns());
    return out;
  }
  function addOns() {
    const ex = (s.plan && s.plan.extras) || {}; const inst = ex.installed || {}; const sizes = ex.sizes || {};
    const av = ex.available || { voice: { ok: true }, images: { ok: true }, tts: { ok: true } };
    const sel = s.addOns || (s.addOns = { voice: false, speech: false, images: false, imageModel: s.sel.imageModel || 'zimage' });
    const size = (b, have) => (have ? dv('on this computer, no download') : fmtBytes(b || 0));
    const ttsOk = !av.tts || av.tts.ok;
    const redraw = () => { const old = root && root.querySelector('.setup-addons .mbudget'); const m = mem(); if (old && m) old.replaceWith(budgetBar(m, budget())); };
    const box2 = (k, text, ok) => el('label', { class: 'hc-check' }, el('input', { type: 'checkbox', 'data-addon': k, checked: sel[k], disabled: !ok, onchange: (ev) => { sel[k] = ev.target.checked; redraw(); } }), text);
    return el('section', { 'data-step': 'extras', class: 'setup-addons' }, el('h3', { text: 'Add-ons (optional)' }),
      mem() ? budgetBar(mem(), budget()) : null,
      el('p', { class: 'setup-small', text: 'Your AI works without these. Tick only what you want; you can add them later under Computers and models.' }),
      box2('voice', `Talk to your AI: speech to text (${size(sizes.listen || sizes.voice, inst.complete ? inst.complete.voice : inst.voice)})`, !!((av.whisper || av.voice) && (av.whisper || av.voice).ok)),
      box2('speech', `Spoken replies (${size(sizes.speech, (ex.bins || {}).tts)})`, ttsOk),
      box2('images', `Make pictures with ${sel.imageModel === 'chroma' ? 'Chroma1-HD' : 'Z-Image Turbo'} (${size(sizes[sel.imageModel], inst[sel.imageModel])})`, !!(av.images && av.images.ok)),
      el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', 'data-action': 'extras.set', text: 'Add the ticked ones', onclick: async () => {
        if (!sel.voice && !sel.speech && !sel.images) return;
        try { await s.api('POST', '/extras', { voice: sel.voice, speech: sel.speech, images: sel.images, imageModel: sel.imageModel }); ctx.toast('Adding. They download in the background.'); } catch (e) { ctx.toast(e.message, 'error'); }
      } })));
  }
  function watch() {
    if (s.es || !s.C) return;
    s.progress = s.progress || {};
    s.es = new EventSource(`${s.C.control}/events?token=${encodeURIComponent(s.C.token)}`);
    const refresh = async () => { try { s.state = await s.api('GET', '/state'); s.models = (await s.api('GET', '/models')).data; } catch { /* next event */ } if (isOpen()) render(); };
    s.es.addEventListener('progress', (e) => { const p = JSON.parse(e.data); s.progress[p.id] = p; if (p.finished || p.error) { if (p.error && p.error !== 'cancelled') ctx.toast(`Download stopped: ${p.error}`, 'error'); refresh(); } else if (isOpen()) render(); });
    s.es.addEventListener('changed', refresh); s.es.addEventListener('models', refresh);
    refresh();
  }

  // ---------- moving between steps ----------
  async function next() {
    if (s.step === 0) {
      if (!s.choice) return;
      if (s.choice === 'signin') { close(); ctx.onUseCore(); return; }
      if (s.choice === 'core') { await connectAddress(); return; }
      if (s.choice === 'link') return; // the panel links by itself
      if (s.choice === 'here') {
        if (!s.canHere) return;
        // Lending the GPU to a Teknik Core keeps the conversations on that Core: its address stays the one this app opens.
        if (s.sub !== 'attach' || s.current !== 'core') saveChoice('here');
      }
      s.step = 1; render(); return;
    }
    if (s.step === 1) { if (s.choice === 'here' && (!s.plan || blocked())) return; s.step = 2; render(); return; }
    if (s.step === 2) { s.step = 3; render(); return; }
    if (s.step === 3) { await finish(); }
  }
  async function finish() {
    const n = nativeOs();
    if (n && s.quick && !(n.os && n.os.quickAsk)) n.setOs('quickAsk', SUGGESTED_QUICK);
    if (s.choice === 'provider') { close(); ctx.onProvider(s.providerSaved); return; }
    // Teknik Core here: apply the picks (only those download), then watch the downloads in the sheet.
    const sel = s.sel; const t = total();
    if (s.plan.freeDisk != null && t > s.plan.freeDisk && !confirm('That is more than your free disk. Continue anyway?')) return;
    const roles = Object.fromEntries(Object.entries(sel.roles).map(([r, o]) => [r, !o || o.kind === 'none' ? { kind: 'none' } : o.kind === 'hf' ? { kind: 'hf', repo: o.repo, quant: o.quant } : { kind: o.kind, id: o.id }]));
    // An HF pick shared by Coder or Quick: the runtime downloads it for Main; the shared roles get it afterwards.
    for (const r of ['coder', 'fast']) if (sel.roles[r] && sel.roles[r].shared === 'main' && sel.roles[r].kind === 'hf') roles[r] = { kind: 'none' };
    try {
      await s.api('POST', '/setup/apply', { roles, modelsDir: sel.modelsDir, name: sel.name });
      await native('setAutostart', { enabled: !!s.autostart }).catch(() => {});
      await s.api('POST', '/settings', { autostartAsked: true }).catch(() => {});
    } catch (e) { ctx.toast(e.message, 'error'); return; }
    s.step = 4; watch(); render();
  }
  async function startAi() {
    const local = s.state && s.state.mode === 'local';
    try { await s.api('POST', '/engine/start'); } catch (e) {
      ctx.toast(e.message, 'error');
      // On a phone its chats open anyway: the AI can be started again under This phone, and a phone build without the
      // model server (the emulator's) still has its chats. A computer stays on this step to try again.
      if (!(local && phoneHere())) return;
    }
    if (s.es) s.es.close();
    close();
    // Teknik Core on this computer: its conversations, signed in, in this window. Lending: back to that Core.
    if (local) await native('openTeknik').catch(() => ctx.openComputers('/models/this'));
    else ctx.openComputers('/models/this');
  }

  // ---------- the sheet ----------
  // Teknik Core here is being set up from the moment it is turned on: the pill never says Stopped meanwhile (WP-U1).
  function settingUp() { return s.step === 4 || (s.choice === 'here' && s.step >= 1) || !!(s.state && s.state.setup && s.state.setup.running); }
  function render() {
    if (!root) return;
    const step = Math.min(s.step, 3);
    const body = s.step === 0 ? stepWhere() : s.step === 1 ? stepModels() : s.step === 2 ? stepFolders() : s.step === 3 ? stepShortcuts() : stepDownloading();
    const rail = el('ol', { class: 'setup-steps' }, (phoneHere() && s.choice === 'here' ? PHONE_STEPS : STEPS).map((t, i) => el('li', { class: i === step ? 'on' : i < step ? 'done' : '', 'aria-current': i === step ? 'step' : null }, el('span', { class: 'n', text: String(i + 1) }), el('span', { text: t }))));
    const pill = settingUp() ? el('span', { class: 'hc-pill', 'data-state': 'starting', id: 'pill' }, el('span', { class: 'dot' }), el('span', { id: 'pill-text', text: 'Setting up' })) : null;
    const back = s.step > 0 && s.step < 4 ? el('button', { type: 'button', class: 'btn', id: 'setup-back', text: 'Back', onclick: () => { s.step -= 1; s.searchFor = null; render(); } }) : null;
    const cancel = el('button', { type: 'button', class: 'btn btn-ghost', id: 'setup-cancel', text: s.step >= 4 ? 'Close' : 'Cancel', onclick: () => requestClose() });
    let main = null;
    if (s.step === 4) {
      const done = s.state && s.state.models && s.state.models.installed.length > 0 && !Object.values(s.progress || {}).some((p) => p && !p.finished && !p.error && p.total) && !(s.state.setup && s.state.setup.running);
      main = done ? el('button', { type: 'button', class: 'btn btn-primary', text: 'Start my AI', onclick: startAi })
        : el('button', { type: 'button', class: 'btn', text: 'Keep going in the background', onclick: () => { if (s.es) s.es.close(); close(); ctx.openComputers('/models/this'); } });
    } else if (!(s.step === 1 && s.choice === 'provider') && !(s.step === 0 && s.choice === 'link')) {
      const label = s.step === 3 ? (s.choice === 'here' ? 'Download and set up' : 'Finish') : s.step === 0 && s.choice === 'core' ? 'Connect' : 'Continue';
      const can = s.step === 0 ? !!s.choice && !(s.choice === 'here' && !s.canHere) : s.step === 1 ? !(s.choice === 'here' && (!s.plan || blocked())) : true;
      main = el('button', { type: 'button', class: 'btn btn-primary', id: 'setup-next', text: label, disabled: !can, onclick: next });
    }
    const card = el('div', { class: 'setup-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'setup-title' },
      el('aside', { class: 'setup-rail' }, el('div', { class: 'setup-brand' }, el('span', { class: 'logo-mark', 'aria-hidden': 'true' }), el('span', { id: 'setup-title', text: s.mode === 'change' ? 'Change how Teknik works' : 'Set up Teknik' }),
          el('button', { type: 'button', class: 'ib setup-x', id: 'setup-close', 'aria-label': 'Close', title: 'Close (Esc)', html: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>', onclick: () => requestClose() })),
        rail, pill, el('p', { class: 'setup-note-small', text: 'You can change all of this later in Settings. Nothing downloads until you say so.' })),
      el('div', { class: 'setup-main' }, el('div', { class: 'setup-content', 'data-step-index': String(s.step) }, ...body.flat().filter(Boolean)),
        el('div', { class: 'setup-foot' }, el('span', { class: 'setup-count', text: s.step < 4 ? `Step ${step + 1} of 4` : '' }), el('span', { class: 'spacer' }), cancel, back, main)));
    const keepFocus = document.activeElement && root.contains(document.activeElement) && document.activeElement.id;
    root.replaceChildren(card);
    if (keepFocus) { const f = root.querySelector(`#${CSS.escape(keepFocus)}`); if (f) f.focus(); }
  }

  loadConnect(); // ready for the address check
  return { open, close, isOpen, get state() { return s; } };
}
