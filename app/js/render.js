// Rendering: markdown, messages, assistant turns (thinking, text, tool cards).
import { approvalCard } from './approval-card.js';
export const ICONS = {
  copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  speaker: '<svg viewBox="0 0 24 24"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>',
  stopAudio: '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>',
  retry: '<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.5M20 4v4.5h-4.5M20 12a8 8 0 0 1-13.7 5.6L4 15.5M4 20v-4.5h4.5"/></svg>',
  chevRight: '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>',
  chevDown: '<svg class="chev" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  dots: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/></svg>',
  edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/></svg>',
  globe: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.5 5.4 3.5 8.5s-1 5.9-3.5 8.5c-2.5-2.6-3.5-5.4-3.5-8.5s1-5.9 3.5-8.5z"/></svg>',
  brain: '<svg viewBox="0 0 24 24"><path d="M12 5a3 3 0 0 0-5.8 1A3 3 0 0 0 4 10.5a3 3 0 0 0 1 5A3 3 0 0 0 9 19a3 3 0 0 0 3-1.5V5z"/><path d="M12 5a3 3 0 0 1 5.8 1 3 3 0 0 1 2.2 4.5 3 3 0 0 1-1 5A3 3 0 0 1 15 19a3 3 0 0 1-3-1.5"/></svg>',
  image: '<svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><circle cx="9" cy="10" r="1.8"/><path d="M20.5 16l-5-5-9 8.5"/></svg>',
  terminal: '<svg viewBox="0 0 24 24"><rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M7.5 9.5l3 2.5-3 2.5M12.5 15h4"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5z"/><path d="M14 3.5v5h5"/></svg>',
  folder: '<svg viewBox="0 0 24 24"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>',
  tool: '<svg viewBox="0 0 24 24"><path d="M14.5 6.5a4 4 0 0 0 5 5L13 18a2.1 2.1 0 0 1-3-3l6.5-6.5a4 4 0 0 0-2-2z"/></svg>',
  pen: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>',
  inbox: '<svg viewBox="0 0 24 24"><path d="M4 13l2.5-7.5h11L20 13v5.5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM4 13h4.5l1 2h5l1-2H20"/></svg>',
  hand: '<svg viewBox="0 0 24 24"><path d="M8 11V5.5a1.5 1.5 0 0 1 3 0V11M11 10V4.5a1.5 1.5 0 0 1 3 0V10M14 10V6a1.5 1.5 0 0 1 3 0v7c0 4-2.5 7-6.3 7-2.6 0-4-1.2-5.4-3.3L3.6 13.5a1.4 1.4 0 0 1 2.3-1.6L8 14"/></svg>',
  chat: '<svg viewBox="0 0 24 24"><path d="M5 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H10l-4 3v-3H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/></svg>',
  code: '<svg viewBox="0 0 24 24"><path d="M9 8l-4 4 4 4M15 8l4 4-4 4M13 5l-2 14"/></svg>',
  live: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14"/></svg>',
  menu: '<svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  sidebar: '<svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M9.5 5v14"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8"/></svg>',
  pc: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/></svg>',
  sparkle: '<svg viewBox="0 0 24 24"><path d="M12 4l1.8 5.2L19 11l-5.2 1.8L12 18l-1.8-5.2L5 11l5.2-1.8z"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M14 6l-6 6 6 6"/></svg>',
  kbd: '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M17 14H7"/></svg>',
  server: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="7" rx="1.5"/><rect x="4" y="13" width="16" height="7" rx="1.5"/><path d="M8 7.5h.01M8 16.5h.01"/></svg>',
};

export const TOOL_INFO = {
  web_search: { label: 'Web search', icon: 'search', arg: 'query', ask: 'search the web' },
  fetch_url: { label: 'Read page', icon: 'globe', arg: 'url' },
  remember: { label: 'Save to memory', icon: 'brain', arg: 'text' },
  recall: { label: 'Search memory', icon: 'brain', arg: 'query' },
  generate_image: { label: 'Create image', icon: 'image', arg: 'prompt' },
  edit_image: { label: 'Edit image', icon: 'image', arg: 'prompt' },
  pc_shell: { label: 'Run command on your computer', icon: 'terminal', arg: 'command', ask: 'run this command on your computer' },
  pc_read_file: { label: 'Read file', icon: 'file', arg: 'path' },
  pc_write_file: { label: 'Write file', icon: 'pen', arg: 'path', ask: 'write this file on your computer' },
  pc_list_dir: { label: 'List folder', icon: 'folder', arg: 'path' },
  // Phase 18: the AI's browser (on a computer or in your own browser) and desktop computer use.
  browser_open: { label: 'Open page', icon: 'globe', arg: 'url', ask: 'open this page' },
  browser_snapshot: { label: 'Look at page', icon: 'globe' },
  browser_click: { label: 'Click on page', icon: 'globe', arg: 'ref', ask: 'click on the page' },
  browser_type: { label: 'Type on page', icon: 'kbd', arg: 'ref', ask: 'type on the page' },
  browser_select: { label: 'Choose on page', icon: 'globe', arg: 'value', ask: 'choose an option on the page' },
  browser_scroll: { label: 'Scroll page', icon: 'globe', arg: 'direction' },
  browser_back: { label: 'Go back', icon: 'back' },
  browser_screenshot: { label: 'Page screenshot', icon: 'image' },
  browser_tabs: { label: 'Browser tabs', icon: 'globe', arg: 'action' },
  computer_screenshot: { label: 'Screenshot of the screen', icon: 'pc' },
  computer_click: { label: 'Click on the screen', icon: 'pc', ask: 'click on the screen' },
  computer_type: { label: 'Type on the computer', icon: 'kbd', ask: 'type on the computer' },
  computer_key: { label: 'Press keys', icon: 'kbd', arg: 'keys', ask: 'press keys on the computer' },
  computer_scroll: { label: 'Scroll on the screen', icon: 'pc' },
  computer_move: { label: 'Move the pointer', icon: 'pc' },
};
// Tools whose picture after an action is a small preview (the owner watches); *_screenshot pictures are full size.
const PREVIEW_TOOLS = /^(browser|computer)_(?!screenshot)/;

export function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'html') n.innerHTML = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(String(c)));
  return n;
}

let purifyReady = false;
function setupPurify() {
  if (purifyReady || !window.DOMPurify) return;
  window.DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.getAttribute('href')) { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
  });
  purifyReady = true;
}

export function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = el('textarea', { style: 'position:fixed;opacity:0' }); ta.value = text; document.body.append(ta); ta.select();
  try { document.execCommand('copy'); } finally { ta.remove(); }
  return Promise.resolve();
}

export function copyButton(getText, label = 'Copy') {
  const b = el('button', { type: 'button', html: `${ICONS.copy}<span>${label}</span>` });
  b.addEventListener('click', async () => {
    await copyText(getText());
    b.innerHTML = `${ICONS.check}<span>Copied</span>`;
    setTimeout(() => { b.innerHTML = `${ICONS.copy}<span>${label}</span>`; }, 1500);
  });
  return b;
}

export function renderMarkdown(target, text) {
  setupPurify();
  const html = window.marked ? window.marked.parse(text || '', { gfm: true, breaks: false }) : escapeHtml(text || '');
  target.innerHTML = window.DOMPurify ? window.DOMPurify.sanitize(html) : escapeHtml(text || '');
  for (const pre of target.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    const lang = code ? ((code.className.match(/language-([\w+#-]+)/) || [])[1] || '') : '';
    if (code && window.hljs) {
      try {
        if (lang && window.hljs.getLanguage(lang)) window.hljs.highlightElement(code);
        else if (code.textContent.length < 20000) { code.innerHTML = window.hljs.highlightAuto(code.textContent).value; code.classList.add('hljs'); }
      } catch { /* leave plain */ }
    }
    const wrap = el('div', { class: 'code-block' });
    const head = el('div', { class: 'code-head' }, el('span', { text: lang || 'code' }), copyButton(() => (code || pre).textContent));
    pre.replaceWith(wrap);
    wrap.append(head, pre);
  }
  for (const img of target.querySelectorAll('img')) img.addEventListener('click', () => lightbox(img.src));
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function lightbox(src) {
  const lb = el('div', { class: 'lightbox', role: 'dialog', 'aria-label': 'Image' }, el('img', { src, alt: '' }));
  const close = () => { lb.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  lb.addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  document.body.append(lb);
}

export function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

export function contentImages(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((p) => p.type === 'image_url' && p.image_url && p.image_url.url).map((p) => p.image_url.url);
}

export function renderUserMessage(content) {
  const wrap = el('div', { class: 'msg msg-user' });
  const imgs = contentImages(content);
  if (imgs.length) {
    const row = el('div', { class: 'user-images' });
    for (const src of imgs) row.append(el('img', { src, alt: 'Attached image', loading: 'lazy', onclick: () => lightbox(src) }));
    wrap.append(row);
  }
  const text = contentText(content);
  if (text) wrap.append(el('div', { class: 'bubble', text }));
  return wrap;
}

// MCP and plugin tools arrive as mcp__<server>__<tool> / plugin__<plugin>__<tool>.
export function toolInfo(name, source) {
  if (TOOL_INFO[name]) return TOOL_INFO[name];
  const m = String(name || '').match(/^(mcp|plugin)__(.+?)__(.+)$/);
  if (m) {
    const owner = source ? (source.server || source.plugin) : m[2];
    const tool = (source && source.tool) || m[3];
    return { label: `${tool.replace(/_/g, ' ')}`, sub: m[1] === 'mcp' ? `MCP: ${owner}` : `Plugin: ${owner}`, icon: 'tool', ask: `use ${tool.replace(/_/g, ' ')} from ${owner}` };
  }
  return { label: name, icon: 'tool' };
}

function argSummary(name, args) {
  const info = TOOL_INFO[name];
  if (!args || typeof args !== 'object') return typeof args === 'string' ? args : '';
  // What is typed is never shown, here or in Input (it may be a password the owner gave).
  if (name === 'browser_type') return `${args.ref || ''}${typeof args.text === 'string' ? `, ${args.text.length} characters${args.submit ? ', then submit' : ''}` : ''}`;
  if (name === 'computer_type') return typeof args.text === 'string' ? `${args.text.length} characters` : '';
  if (/^computer_(click|move|scroll)$/.test(name) && args.x != null) return `at ${args.x}, ${args.y}${args.button && args.button !== 'left' ? `, ${args.button}` : ''}`;
  if (info && args[info.arg] != null) return String(args[info.arg]);
  const first = Object.values(args)[0];
  return first == null ? '' : (typeof first === 'string' ? first : JSON.stringify(first));
}

function hideTyped(name, args) {
  if (!/^(browser|computer)_type$/.test(name) || !args || typeof args !== 'object' || typeof args.text !== 'string') return args;
  return { ...args, text: `(${args.text.length} characters, hidden)` };
}

function prettyArgs(args) {
  if (args == null) return '';
  if (typeof args === 'string') { try { return JSON.stringify(JSON.parse(args), null, 2); } catch { return args; } }
  return JSON.stringify(args, null, 2);
}

function parseArgs(args) {
  if (typeof args === 'string') { try { return JSON.parse(args); } catch { return args; } }
  return args;
}

const STATUS_TEXT = { running: 'Running', ok: 'Done', error: 'Failed', denied: 'Denied', approval: 'Needs approval', waiting: 'Waiting' };

// One assistant turn: a sequence of thinking blocks, text blocks and tool cards.
export class TurnView {
  constructor({ onSpeak, onApproval } = {}) {
    this.onSpeak = onSpeak; this.onApproval = onApproval;
    this.root = el('div', { class: 'msg msg-assistant' });
    this.avatar = el('div', { class: 'avatar' }, el('span', { class: 'logo-mark', 'aria-hidden': 'true' }));
    this.body = el('div', { class: 'turn' });
    this.root.append(this.avatar, this.body);
    this.tools = new Map();
    this.curText = null; this.curThinking = null;
    this.texts = [];
    this.pending = null;
    this.typing = null;
  }

  showTyping() {
    if (this.typing) return;
    this.typing = el('div', { class: 'typing', 'aria-label': 'Teknik is thinking' }, el('span'), el('span'), el('span'));
    this.body.append(this.typing);
  }
  hideTyping() { if (this.typing) { this.typing.remove(); this.typing = null; } }

  addReasoning(text, live = true) {
    this.hideTyping();
    if (!this.curThinking) {
      const details = el('details', { class: 'thinking' + (live ? ' live' : '') });
      const summary = el('summary', { html: `${ICONS.chevRight}<span class="label">${live ? 'Thinking' : 'Thought process'}</span>` });
      const bodyEl = el('div', { class: 'thinking-body' });
      details.append(summary, bodyEl);
      this.body.append(details);
      this.curThinking = { details, bodyEl, text: '' };
      this.curText = null;
    }
    this.curThinking.text += text;
    this.curThinking.bodyEl.textContent = this.curThinking.text;
  }

  endThinking() {
    if (!this.curThinking) return;
    this.curThinking.details.classList.remove('live');
    this.curThinking.details.querySelector('.label').textContent = 'Thought process';
    this.curThinking = null;
  }

  addDelta(text) {
    this.hideTyping();
    this.endThinking();
    if (!this.curText) {
      const node = el('div', { class: 'md' });
      this.body.append(node);
      this.curText = { node, text: '' };
      this.texts.push(this.curText);
    }
    this.curText.text += text;
    this.scheduleRender(this.curText);
  }

  scheduleRender(seg) {
    if (seg.raf) return;
    seg.raf = requestAnimationFrame(() => { seg.raf = 0; renderMarkdown(seg.node, seg.text); seg.node.classList.add('cursor'); });
  }

  setText(text) {
    this.hideTyping();
    const node = el('div', { class: 'md' });
    renderMarkdown(node, text);
    this.body.append(node);
    this.texts.push({ node, text });
    this.curText = null;
  }

  addToolCall({ call_id, name, arguments: args, needs_approval, source, computer }) {
    this.hideTyping();
    this.endThinking();
    this.curText = null;
    const info = toolInfo(name, source);
    const parsed = parseArgs(args);
    const card = el('div', { class: 'tool', 'data-state': needs_approval ? 'waiting' : 'running' });
    const head = el('button', { type: 'button', class: 'tool-head', 'aria-expanded': 'false' },
      el('span', { class: 'tool-icon', html: ICONS[info.icon] || ICONS.tool }),
      el('span', { class: 'tool-title' }, el('b', { text: info.label }), el('small', { text: info.sub ? `${info.sub}${argSummary(name, parsed) ? ` · ${argSummary(name, parsed)}` : ''}` : argSummary(name, parsed) })),
      // Which computer a Hands-on call runs on (contracts section 31).
      computer ? el('span', { class: 'tool-computer', title: `Runs on ${computer}`, text: `on ${computer}` }) : null,
      el('span', { class: 'tool-status', text: STATUS_TEXT[needs_approval ? 'waiting' : 'running'] }),
      el('span', { html: ICONS.chevDown }));
    const bodyEl = el('div', { class: 'tool-body' },
      el('div', { class: 'tool-label', text: 'Input' }), el('pre', { text: prettyArgs(hideTyped(name, parsed)) }));
    head.addEventListener('click', () => { card.classList.toggle('open'); head.setAttribute('aria-expanded', card.classList.contains('open')); });
    card.append(head, bodyEl);
    this.body.append(card);
    const t = { card, head, bodyEl, name, args: parsed, source, computer: computer || null };
    this.tools.set(call_id, t);
    return t;
  }

  setToolState(t, state) {
    t.card.dataset.state = state;
    t.head.querySelector('.tool-status').textContent = STATUS_TEXT[state] || state;
  }

  requireApproval({ call_id, name, arguments: args, computer, reason, decisions, site, sensitive }) {
    // The owner's browser (core/browser-endpoint.js) asks with its reason and site inside the arguments, and only once or no.
    if (!reason && args && typeof args === 'object' && typeof args.why === 'string') {
      reason = args.why.charAt(0).toLowerCase() + args.why.slice(1); site = site || args.site || null; decisions = decisions || ['once', 'refuse'];
      const { why: _w, site: _s, ...rest } = args; args = rest;
    }
    let t = this.tools.get(call_id);
    if (!t) t = this.addToolCall({ call_id, name, arguments: args, needs_approval: true, computer });
    this.setToolState(t, 'approval');
    const info = toolInfo(t.name, t.source);
    const on = computer || t.computer;
    let what = argSummary(t.name, t.args);
    // Browser and computer steps say why they ask (a new site, a submit button, a password field). A password or card
    // step shows how much will be typed, not what, and has no "Always allow here".
    if (sensitive && t.args && typeof t.args.text === 'string') what = `${t.args.ref ? `${t.args.ref}: ` : ''}${'\u2022'.repeat(Math.min(t.args.text.length, 12))} (${t.args.text.length} characters)`;
    else if (t.name === 'browser_open' && t.args && t.args.url) what = String(t.args.url);
    const allowed = Array.isArray(decisions) && decisions.length ? decisions : ['once', 'always', 'refuse'];
    const always = this.canAlways && allowed.includes('always');
    // The one approval card (js/approval-card.js): Allow once (Enter), Always allow here, Refuse (Esc). "Always"
    // needs the approvals inbox (Teknik Core), so it shows only when the app says it can (this.canAlways).
    const card = approvalCard({
      question: reason ? `Teknik wants to ${reason}${on ? ` (on ${on})` : ''}. Allow it?` : `Teknik wants to ${info.ask || `use ${info.label}`}. ${on ? `Run on ${on}?` : 'Allow it?'}`,
      resources: what ? [what] : [],
      decisions: always ? ['once', 'always', 'refuse'] : ['once', 'refuse'],
      alwaysTitle: site ? `Allow everything on ${site} from now on without asking (passwords and card numbers still ask)` : on ? `Allow ${info.label} on ${on} from now on without asking` : `Allow ${info.label} from now on without asking`,
      onDecide: async (decision) => {
        await this.onApproval(call_id, decision !== 'refuse', decision);
        box.remove(); t.approveBox = null;
        this.setToolState(t, decision === 'refuse' ? 'denied' : 'running');
        return false;
      },
    });
    const box = el('div', { class: 'tool-approve' }, card.node);
    t.bodyEl.append(box);
    t.approveBox = box;
    card.buttons.once.focus({ preventScroll: true });
  }

  toolResult({ call_id, name, ok, result, file, denied, preview }) {
    let t = this.tools.get(call_id);
    if (!t) t = this.addToolCall({ call_id, name, arguments: {}, needs_approval: false });
    if (t.approveBox) { t.approveBox.remove(); t.approveBox = null; }
    const isDenied = denied || (!ok && /denied|not approved/i.test(String(result || '')));
    this.setToolState(t, ok ? 'ok' : (isDenied ? 'denied' : 'error'));
    if (result != null && result !== '') {
      t.bodyEl.append(el('div', { class: 'tool-label', text: ok ? 'Result' : 'Error' }), el('pre', { text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }));
    }
    if (file && file.url && (!file.mime || file.mime.startsWith('image/'))) {
      // Browser and computer use: a small picture after each action so the owner can watch; a screenshot full size.
      const small = preview || PREVIEW_TOOLS.test(t.name || name || '');
      const shot = /^(browser|computer)_/.test(t.name || name || '');
      const img = el('img', { class: small ? 'gen-image tool-shot' : 'gen-image', src: file.url, alt: shot ? (/^computer_/.test(t.name || name) ? 'Screenshot of the screen' : 'Screenshot of the page') : ((t.args && t.args.prompt) || 'Generated image'), loading: 'lazy', onclick: () => lightbox(file.url) });
      t.card.after(img);
    }
  }

  // opts (a model server that failed, core/backend-errors.js): detail = the raw text, shown small under the words;
  // onLogs = open This computer > Logs (only when that computer is the one this app runs on); where = a line that
  // says where to look instead, for another computer.
  error(message, onRetry, opts = {}) {
    this.hideTyping();
    this.endThinking();
    const words = el('div', {}, el('div', { text: message }));
    if (opts.where) words.append(el('div', { class: 'notice-where', text: opts.where }));
    if (opts.detail) words.append(el('div', { class: 'notice-detail', text: `Details: ${opts.detail}` }));
    const n = el('div', { class: 'notice', role: 'alert' }, words);
    if (opts.onLogs) n.append(el('button', { type: 'button', class: 'btn btn-sm', 'data-action': 'error-logs', text: 'Logs', onclick: () => opts.onLogs() }));
    if (onRetry) n.append(el('button', { type: 'button', class: 'btn btn-sm', html: `${ICONS.retry}<span>Retry</span>`, onclick: () => { n.remove(); onRetry(); } }));
    this.body.append(n);
  }

  note(message) { this.body.append(el('div', { class: 'notice soft', text: message })); }

  finish({ meta, speakable = true } = {}) {
    this.hideTyping();
    this.endThinking();
    for (const seg of this.texts) {
      if (seg.raf) { cancelAnimationFrame(seg.raf); seg.raf = 0; renderMarkdown(seg.node, seg.text); }
      seg.node.classList.remove('cursor');
    }
    for (const t of this.tools.values()) {
      if (t.card.dataset.state === 'running' || t.card.dataset.state === 'waiting' || t.card.dataset.state === 'approval') {
        if (t.approveBox) { t.approveBox.remove(); t.approveBox = null; }
        this.setToolState(t, 'error');
        t.head.querySelector('.tool-status').textContent = 'Stopped';
      }
    }
    const text = this.fullText();
    if (!text && !this.tools.size && !this.body.querySelector('.notice')) return;
    if (this.actions) this.actions.remove();
    const actions = el('div', { class: 'turn-actions' });
    if (text) {
      const copy = el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Copy reply', title: 'Copy', html: ICONS.copy });
      copy.addEventListener('click', async () => { await copyText(text); copy.innerHTML = ICONS.check; setTimeout(() => { copy.innerHTML = ICONS.copy; }, 1500); });
      actions.append(copy);
      if (speakable && this.onSpeak) {
        const sp = el('button', { type: 'button', class: 'icon-btn speak-btn', 'aria-label': 'Read aloud', title: 'Read aloud', html: ICONS.speaker });
        sp.addEventListener('click', () => this.onSpeak(text, sp));
        actions.append(sp);
      }
    }
    if (meta) actions.append(el('span', { class: 'turn-meta', text: meta }));
    this.actions = actions;
    this.body.append(actions);
  }

  fullText() { return this.texts.map((s) => s.text).join('\n\n').trim(); }
}

// Build turn views from stored messages (assistant + tool messages grouped).
export function renderStored(messages, makeTurn) {
  const nodes = [];
  let turn = null;
  const flush = () => { if (turn) { turn.view.finish({ meta: turn.meta }); nodes.push(turn.view.root); turn = null; } };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') { flush(); nodes.push(renderUserMessage(m.content)); continue; }
    if (!turn) turn = { view: makeTurn(), meta: '' };
    const v = turn.view;
    if (m.role === 'assistant') {
      if (m.reasoning) { v.addReasoning(m.reasoning, false); v.endThinking(); }
      const text = contentText(m.content);
      if (text) v.setText(text);
      for (const tc of m.tool_calls || []) {
        v.addToolCall({ call_id: tc.id, name: tc.name || (tc.function && tc.function.name), arguments: tc.arguments ?? (tc.function && tc.function.arguments), needs_approval: false, computer: tc.computer || null });
      }
      if (m.partial) v.note('This reply was cut off.');
      if (m.model) turn.meta = m.model;
    } else if (m.role === 'tool') {
      const imgs = contentImages(m.content);
      const text = contentText(m.content);
      const t = v.tools.get(m.tool_call_id);
      const failed = /^(error|denied)\b/i.test(text);
      v.toolResult({ call_id: m.tool_call_id, name: m.name || (t && t.name), ok: !failed, result: text, file: imgs[0] ? { url: imgs[0], mime: 'image/png' } : null });
    }
  }
  flush();
  return nodes;
}
