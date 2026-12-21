// One approval card for every agent that asks before it acts (docs/plans/redesign.md, RD3): Hands-on tool calls
// (js/render.js), the Code view's coding agent (desktop/code/src/agent/panel.js), shared terminal sessions
// (js/live.js) and the Waiting for you list (js/waiting.js). Same words, same buttons, same keys everywhere:
// Allow once (Enter), Always allow here, Refuse (Esc).
//
// No imports, so the Code view's bundle (esbuild, desktop/scripts/build-code.mjs) and the app (plain modules served
// by Teknik Core or bundled in the desktop app) share this file. Styles: app/components.css.

export const DECISIONS = ['once', 'always', 'refuse'];
export const LABELS = { once: 'Allow once', always: 'Always allow here', refuse: 'Refuse' };
const DONE = { once: 'Allowed once', always: 'Always allowed here', refuse: 'Refused' };
// data-approve keeps the names the app's Enter and Esc commands look for (conversation.allow, conversation.deny).
const DATA = { once: 'allow', always: 'always', refuse: 'deny' };

function h(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') n.textContent = v;
    else if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) n.append(c);
  return n;
}

/**
 * approvalCard({ question, resources, details, where, decisions, alwaysTitle, onDecide, compact, keys })
 * - question: what the agent wants, as a plain sentence ("Teknik wants to run a command. Run on vps?").
 * - resources: short strings shown as code (a command, a path).
 * - details: longer text (JSON, a diff) folded under "Details".
 * - where: a small line under the buttons ("In Rain check for watering on nas-01").
 * - decisions: which buttons to show, from DECISIONS (default all three).
 * - onDecide(decision): may return a promise; the buttons stay disabled while it runs, and come back if it throws.
 * - keys: true to show the Enter and Esc hints (the newest waiting card answers them).
 * Returns { node, settle(text), decide(decision) }. settle() replaces the buttons with a note ("Allowed once").
 */
export function approvalCard(opts = {}) {
  // Always in the same order (Allow once, Always allow here, Refuse), whatever order the caller lists them in.
  const asked = opts.decisions && opts.decisions.length ? opts.decisions : DECISIONS;
  const decisions = DECISIONS.filter((d) => asked.includes(d));
  const node = h('div', { class: `ap-card${opts.compact ? ' compact' : ''}`, role: 'group', 'aria-label': opts.question || 'Approval', 'data-state': 'waiting', tabindex: '-1' });
  node.append(h('p', { class: 'ap-q', text: opts.question || 'Allow this step?' }));
  const res = (opts.resources || []).filter(Boolean);
  if (res.length) node.append(h('div', { class: 'ap-res' }, res.map((r) => h('code', { class: 'ap-code', text: String(r) }))));
  if (opts.details) node.append(h('details', { class: 'ap-more' }, h('summary', { text: 'Details' }), h('pre', { text: String(opts.details) })));
  const row = h('div', { class: 'ap-actions' });
  const buttons = {};
  for (const d of decisions) {
    const b = h('button', { type: 'button', class: `btn btn-sm ap-btn ap-${d}${d === 'once' ? ' btn-primary primary' : ''}`, 'data-approve': DATA[d], 'data-decision': d, title: d === 'always' ? (opts.alwaysTitle || 'Allow this from now on, here only') : null,
      'aria-keyshortcuts': d === 'once' ? 'Enter' : d === 'refuse' ? 'Escape' : null }, LABELS[d]);
    if (opts.keys !== false && d === 'once') b.append(h('kbd', { text: 'Enter' }));
    if (opts.keys !== false && d === 'refuse') b.append(h('kbd', { text: 'Esc' }));
    b.addEventListener('click', () => { decide(d); });
    buttons[d] = b;
    row.append(b);
  }
  node.append(row);
  if (opts.where) node.append(h('p', { class: 'ap-where', text: opts.where }));

  let busy = false;
  async function decide(d) {
    if (busy || node.dataset.state === 'done' || !buttons[d]) return;
    busy = true;
    for (const b of Object.values(buttons)) b.disabled = true;
    try {
      const r = opts.onDecide ? await opts.onDecide(d) : undefined;
      if (r !== false) settle(DONE[d]);
    } catch {
      for (const b of Object.values(buttons)) b.disabled = false;
    } finally { busy = false; }
  }
  function settle(text) {
    node.dataset.state = 'done';
    row.replaceChildren(h('span', { class: 'ap-done', text: text || 'Answered' }));
  }
  // Keyboard on the card itself: Enter allows once, Esc refuses (focus moves here when the card appears).
  node.addEventListener('keydown', (e) => {
    if (node.dataset.state !== 'waiting' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target && e.target.closest && e.target.closest('details, input, textarea')) return;
    if (e.key === 'Enter' && buttons.once && (e.target === node || e.target === buttons.once)) { e.preventDefault(); e.stopPropagation(); decide('once'); }
    if (e.key === 'Escape' && buttons.refuse) { e.preventDefault(); e.stopPropagation(); decide('refuse'); }
  });
  return { node, settle, decide, buttons };
}

// The newest card still waiting in `root`, for global Enter and Esc handlers.
export function newestWaiting(root = document) {
  const all = root.querySelectorAll('.ap-card[data-state="waiting"]');
  return all.length ? all[all.length - 1] : null;
}

// What an inbox item (GET /api/approvals) will touch, in one line, and the question to ask about it.
export function approvalPreview(args, tool) {
  if (!args || typeof args !== 'object') return '';
  if (args.truncated) return String(args.preview || '');
  if (typeof args.command === 'string') return args.command;
  if (typeof args.cmd === 'string') return args.cmd;
  if (typeof args.path === 'string') return args.path;
  // Browser and computer steps (Phase 18): the page, or the element and how much is typed (never what).
  if (/^(browser|computer)_/.test(String(tool || ''))) {
    if (typeof args.url === 'string') return args.url;
    if (typeof args.ref === 'string') return typeof args.text === 'string' ? `${args.ref}, ${args.text.length} characters` : args.ref;
    if (typeof args.text === 'string') return `${args.text.length} characters`;
    if (typeof args.keys === 'string') return args.keys;
  }
  if (Array.isArray(args.resources)) return args.resources.join(', ');
  return '';
}

export function questionFor(a) {
  const on = a.computer ? ` on ${a.computer}` : '';
  if (a.kind === 'live') return `OpenCode asks to ${a.tool || 'continue'}${on}`;
  if (a.kind === 'crew_task') return `${a.member && a.member.name ? a.member.name : 'A Crew member'} wants to use ${a.tool || 'a tool'}`;
  if (a.reason) return `Teknik wants to ${a.reason}${on}`; // browser and computer steps say why they ask
  return `Teknik wants to use ${a.tool || 'a tool'}${on}`;
}
