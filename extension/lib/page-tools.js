// Teknik browser endpoint (phase 18 B2): code that runs inside a web page, injected with chrome.scripting.executeScript.
// Each function stands alone (executeScript sends its source, not its closure). They run in the extension's isolated
// world, so page scripts cannot read the element refs kept here.
//   tkSnapshot(max)          the page as text lines with refs for controls: the Firefox path (Chrome uses CDP, driver-cdp.js)
//   tkAct(op, ref, a, b)     click, type, select, scroll, scrollPage, back on an element from the latest snapshot
//   tkBar(on)                the "Teknik is using this tab" bar with Stop (both browsers)
'use strict';

/* eslint-disable no-unused-vars */
function tkSnapshot(max) {
  const st = globalThis.__teknikPage || (globalThis.__teknikPage = { refs: new Map() });
  st.refs = new Map();
  const BAR = 'teknik-bar-host';
  const INTERACTIVE = new Set(['link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'slider', 'switch', 'tab', 'menuitem', 'option', 'spinbutton']);
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const lines = []; const refs = []; let n = 0; let size = 0;
  const push = (l) => { if (size <= max) { lines.push(l); size += l.length + 1; } };
  const visible = (el) => {
    if (el.getAttribute('aria-hidden') === 'true' || el.hidden) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    if (el.tagName === 'BODY' || el.tagName === 'HTML') return true;
    const r = el.getBoundingClientRect();
    return (r.width > 0 && r.height > 0) || cs.display === 'contents';
  };
  const roleOf = (el) => {
    const r = el.getAttribute('role');
    if (r) return r.trim().split(/\s+/)[0];
    const t = el.tagName.toLowerCase();
    if (t === 'a' && el.hasAttribute('href')) return 'link';
    if (t === 'button') return 'button';
    if (t === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (t === 'textarea') return 'textbox';
    if (t === 'input') {
      const ty = (el.getAttribute('type') || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image'].includes(ty)) return 'button';
      if (ty === 'checkbox' || ty === 'radio') return ty;
      if (ty === 'range') return 'slider';
      if (ty === 'hidden') return null;
      if (ty === 'search') return 'searchbox';
      return 'textbox';
    }
    if (/^h[1-6]$/.test(t)) return 'heading';
    if (t === 'img') return 'img';
    if (el.isContentEditable && el.hasAttribute('contenteditable')) return 'textbox';
    return null;
  };
  const nameOf = (el) => {
    const al = el.getAttribute('aria-label');
    if (al) return al;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const s = lb.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map((x) => x.textContent).join(' '); if (s.trim()) return s; }
    const t = el.tagName;
    if (t === 'INPUT' && ['button', 'submit', 'reset'].includes((el.type || '').toLowerCase())) return el.value || el.type;
    if (t === 'IMG' || (t === 'INPUT' && el.type === 'image')) return el.alt || '';
    if (el.labels && el.labels.length) return [...el.labels].map((l) => l.textContent).join(' ');
    if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(t)) { const x = (el.innerText || el.textContent || '').trim(); if (x) return x; }
    return el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '';
  };
  const walk = (el) => {
    if (!el || el.nodeType !== 1 || el.id === BAR || size > max) return;
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'svg'].includes(el.tagName)) return;
    if (!visible(el)) return;
    const role = roleOf(el);
    if (role && INTERACTIVE.has(role)) {
      const ref = `e${++n}`;
      st.refs.set(ref, el);
      const info = { ref, role, name: clean(nameOf(el)) };
      const ty = el.getAttribute('type'); if (ty) info.type = ty.toLowerCase();
      const ac = el.getAttribute('autocomplete'); if (ac) info.autocomplete = ac;
      if (role === 'link' && el.href) info.href = el.href;
      if (info.type === 'password') info.secret = true;
      if (el.labels && el.labels.length) info.label = clean([...el.labels].map((l) => l.textContent).join(' '));
      refs.push(info);
      let line = `- ${role} "${info.name}" [ref=${ref}]`;
      if (info.secret) { if (el.value) line += ' value="(hidden)"'; }
      else if (el.tagName !== 'BUTTON' && role !== 'button' && typeof el.value === 'string' && el.value && role !== 'link') line += ` value="${clean(el.value)}"`;
      if ((role === 'checkbox' || role === 'radio') && el.checked) line += ' checked';
      if (el.tagName === 'SELECT') line += ` options: ${[...el.options].slice(0, 40).map((o) => `"${clean(o.text)}"`).join(', ')}`;
      push(line);
      return; // a control's children are its name
    }
    if (role === 'heading') { const h = clean(el.innerText || el.textContent); if (h) push(`- heading "${h}"`); return; }
    if (role === 'img') { const a = clean(el.alt); if (a) push(`- img "${a}"`); return; }
    let text = '';
    for (const c of el.childNodes) if (c.nodeType === 3) text += c.textContent;
    text = clean(text);
    if (text) push(`- text "${text}"`);
    for (const c of el.children) walk(c);
    if (el.shadowRoot) for (const c of el.shadowRoot.children) walk(c);
  };
  walk(document.body || document.documentElement);
  return { title: document.title, url: location.href, snapshot: lines.join('\n') + (size > max ? '\n[cut: the page is longer than this]' : ''), refs };
}

function tkAct(op, ref, a, b) {
  const dirs = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
  if (op === 'scrollPage') { const d = dirs[a] || dirs.down; window.scrollBy(d[0] * innerWidth * 0.8, d[1] * innerHeight * 0.8); return { ok: true }; }
  if (op === 'back') { history.back(); return { ok: true }; }
  const st = globalThis.__teknikPage;
  const el = st && st.refs.get(ref);
  if (!el || !el.isConnected) return { ok: false, error: `${ref} is not on the page any more. Take a new snapshot.`, code: 'stale_ref' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  if (op === 'click') { if (el.focus) el.focus(); el.click(); return { ok: true }; }
  if (op === 'type') {
    if (el.focus) el.focus();
    if (typeof el.value === 'string' && el.tagName !== 'SELECT') {
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      if (d && d.set) d.set.call(el, a); else el.value = a;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      el.textContent = a;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else return { ok: false, error: `${ref} is not a text field.` };
    if (b) {
      const k = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      const go = el.dispatchEvent(new KeyboardEvent('keydown', k));
      el.dispatchEvent(new KeyboardEvent('keyup', k));
      if (go && el.form) { if (el.form.requestSubmit) el.form.requestSubmit(); else el.form.submit(); }
    }
    return { ok: true };
  }
  if (op === 'select') {
    if (el.tagName !== 'SELECT') return { ok: false, error: `${ref} is not a list to pick from.` };
    const o = [...el.options].find((x) => x.value === a || x.text.trim() === a || x.label === a);
    if (!o) return { ok: false, error: `There is no option "${a}" in ${ref}.` };
    el.value = o.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  }
  if (op === 'scroll') { const d = dirs[a] || dirs.down; el.scrollBy(d[0] * el.clientWidth * 0.8, d[1] * el.clientHeight * 0.8); return { ok: true }; }
  return { ok: false, error: `unknown action ${op}` };
}

function tkBar(on) {
  const ID = 'teknik-bar-host';
  let host = document.getElementById(ID);
  if (!on) { if (host) host.remove(); return true; }
  if (host) return true;
  host = document.createElement('div');
  host.id = ID;
  host.style.cssText = 'all:initial;position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>.b{font:13px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;gap:10px;align-items:center;background:rgba(22,25,27,.94);color:#e8ecea;'
    + 'border:1px solid #4fc3ad;border-radius:999px;padding:5px 5px 5px 14px;box-shadow:0 6px 20px rgba(0,0,0,.28)}'
    + '.d{width:8px;height:8px;border-radius:50%;background:#4fc3ad}'
    + 'button{font:inherit;font-weight:600;cursor:pointer;background:#4fc3ad;color:#0b0e0f;border:0;border-radius:999px;padding:5px 14px}'
    + 'button:focus-visible{outline:2px solid #e8ecea;outline-offset:2px}</style>'
    + '<div class="b" role="status"><span class="d"></span><span class="t">Teknik is using this tab</span><button type="button" aria-label="Stop Teknik">Stop</button></div>';
  root.querySelector('button').addEventListener('click', (e) => {
    if (!e.isTrusted) return; // only a real click by the person, never a page script
    try { chrome.runtime.sendMessage({ teknik: 'stop' }); } catch { /* extension reloaded */ }
    host.remove();
  });
  (document.body || document.documentElement).appendChild(host);
  return true;
}

if (typeof globalThis !== 'undefined') Object.assign(globalThis, { tkSnapshot, tkAct, tkBar });
