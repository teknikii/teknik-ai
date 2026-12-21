// Teknik browser endpoint (phase 18 B2), Chrome: drives a Teknik tab through chrome.debugger (the Chrome DevTools
// Protocol). The snapshot is the accessibility tree with short refs (e12) for controls; clicks and typing are real
// input events. Chrome shows its own "started debugging this browser" bar while attached; pressing Cancel there
// counts as Stop. Firefox has no chrome.debugger and uses driver-page.js instead.
'use strict';

const TeknikCdp = (() => {
  const INTERACTIVE = new Set(['link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'slider', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'spinbutton', 'treeitem']);
  const OUR_BAR = new Set(['Stop Teknik', 'Teknik is using this tab']);
  const attached = new Set();
  const refs = new Map(); // tabId -> Map(ref -> backendNodeId)
  let onUserCancel = null;
  if (chrome.debugger && chrome.debugger.onDetach) {
    chrome.debugger.onDetach.addListener((src, reason) => {
      attached.delete(src.tabId); refs.delete(src.tabId);
      if (reason === 'canceled_by_user' && onUserCancel) onUserCancel(src.tabId);
    });
  }
  const send = (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params || {});
  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 200);
  const fail = (message, code) => Object.assign(new Error(message), { code });

  async function attach(tabId) {
    if (attached.has(tabId)) return;
    try { await chrome.debugger.attach({ tabId }, '1.3'); } catch (e) {
      if (!/already attached/i.test(e.message || '')) throw fail(`Teknik could not control this tab: ${e.message}`, 'attach_failed');
    }
    attached.add(tabId);
    await send(tabId, 'DOM.enable').catch(() => {});
    await send(tabId, 'DOM.getDocument', { depth: 0 }).catch(() => {});
  }
  async function detachAll() {
    for (const tabId of [...attached]) { try { await chrome.debugger.detach({ tabId }); } catch { /* gone */ } attached.delete(tabId); }
    refs.clear();
  }
  function node(tabId, ref) {
    const id = refs.get(tabId) && refs.get(tabId).get(ref);
    if (!id) throw fail(`${ref} is not in the latest snapshot of this tab. Take a new snapshot.`, 'stale_ref');
    return id;
  }
  async function objectFor(tabId, ref) {
    try { return (await send(tabId, 'DOM.resolveNode', { backendNodeId: node(tabId, ref) })).object.objectId; } catch (e) {
      if (e.code) throw e;
      throw fail(`${ref} is not on the page any more. Take a new snapshot.`, 'stale_ref');
    }
  }
  async function callOn(tabId, ref, fn, args = []) {
    const objectId = await objectFor(tabId, ref);
    const r = await send(tabId, 'Runtime.callFunctionOn', { objectId, functionDeclaration: fn.toString(), arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw fail(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : 'the page refused that', 'page_error');
    return r.result ? r.result.value : undefined;
  }

  async function snapshot(tabId, max = 12000) {
    await attach(tabId);
    const { nodes } = await send(tabId, 'Accessibility.getFullAXTree', {});
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const root = nodes.find((n) => !n.parentId) || nodes[0];
    const items = []; const map = new Map(); let n = 0;
    const walk = (nd, inside, depth) => {
      if (!nd || depth > 400) return;
      const role = nd.role && nd.role.value;
      const name = clean(nd.name && nd.name.value);
      let skipKids = inside;
      if (!nd.ignored && !OUR_BAR.has(name)) {
        if (INTERACTIVE.has(role) && nd.backendDOMNodeId) {
          const ref = `e${++n}`;
          map.set(ref, nd.backendDOMNodeId);
          const props = {};
          for (const p of nd.properties || []) props[p.name] = p.value && p.value.value;
          items.push({ kind: 'ctl', ref, role, name, value: nd.value && nd.value.value, checked: props.checked, backendNodeId: nd.backendDOMNodeId });
          skipKids = true;
        } else if (!inside) {
          if (role === 'heading' && name) { items.push({ kind: 'line', text: `- heading "${name}"` }); skipKids = true; }
          else if ((role === 'image' || role === 'img') && name) { items.push({ kind: 'line', text: `- img "${name}"` }); skipKids = true; }
          else if (role === 'StaticText' && name) items.push({ kind: 'line', text: `- text "${name}"` });
        }
      }
      for (const id of nd.childIds || []) walk(byId.get(id), skipKids, depth + 1);
    };
    walk(root, false, 0);
    refs.set(tabId, map);
    // Attributes the accessibility tree leaves out: field type, autocomplete and link targets (for the approval rules).
    const page = await send(tabId, 'Runtime.evaluate', { expression: '({title: document.title, url: location.href})', returnByValue: true }).catch(() => null);
    const pageUrl = page && page.result && page.result.value ? page.result.value.url : '';
    const out = []; const refList = []; let size = 0; let described = 0;
    for (const it of items) {
      if (size > max) break;
      if (it.kind === 'line') { if (out[out.length - 1] !== it.text) { out.push(it.text); size += it.text.length + 1; } continue; }
      const info = { ref: it.ref, role: it.role, name: it.name };
      if (described++ < 300) {
        try {
          const d = (await send(tabId, 'DOM.describeNode', { backendNodeId: it.backendNodeId })).node;
          const a = {}; for (let i = 0; i + 1 < (d.attributes || []).length; i += 2) a[d.attributes[i]] = d.attributes[i + 1];
          if (a.type) info.type = a.type.toLowerCase();
          if (a.autocomplete) info.autocomplete = a.autocomplete;
          if (a.href && it.role === 'link') { try { info.href = new URL(a.href, pageUrl).href; } catch { /* odd link */ } }
          if (info.type === 'password') info.secret = true;
        } catch { /* gone */ }
      }
      refList.push(info);
      let line = `- ${it.role} "${it.name}" [ref=${it.ref}]`;
      if (info.secret) { if (it.value) line += ' value="(hidden)"'; }
      else if (it.value && it.role !== 'link' && it.role !== 'button') line += ` value="${clean(it.value)}"`;
      if (it.checked === 'true' || it.checked === true) line += ' checked';
      out.push(line); size += line.length + 1;
    }
    const meta = (page && page.result && page.result.value) || {};
    return { title: meta.title || '', url: meta.url || '', snapshot: out.join('\n') + (size > max ? '\n[cut: the page is longer than this]' : ''), refs: refList };
  }

  async function click(tabId, ref) {
    await attach(tabId);
    const backendNodeId = node(tabId, ref);
    await send(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
    let quads;
    try { quads = (await send(tabId, 'DOM.getContentQuads', { backendNodeId })).quads; } catch { throw fail(`${ref} is not on the page any more. Take a new snapshot.`, 'stale_ref'); }
    if (!quads || !quads.length) throw fail(`${ref} is not visible, so it cannot be clicked.`, 'not_visible');
    const q = quads[0];
    const x = (q[0] + q[2] + q[4] + q[6]) / 4; const y = (q[1] + q[3] + q[5] + q[7]) / 4;
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async function type(tabId, ref, text, submit) {
    await attach(tabId);
    const backendNodeId = node(tabId, ref);
    await send(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
    try { await send(tabId, 'DOM.focus', { backendNodeId }); } catch { throw fail(`${ref} cannot take typing.`, 'not_editable'); }
    const ok = await callOn(tabId, ref, function () {
      if (typeof this.value === 'string' && this.tagName !== 'SELECT') { if (this.select) this.select(); this.value = ''; this.dispatchEvent(new Event('input', { bubbles: true })); return true; }
      if (this.isContentEditable) { this.textContent = ''; return true; }
      return false;
    });
    if (!ok) throw fail(`${ref} is not a text field.`, 'not_editable');
    if (text) await send(tabId, 'Input.insertText', { text });
    if (submit) {
      const k = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...k });
      await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...k });
    }
  }

  async function select(tabId, ref, value) {
    await attach(tabId);
    const r = await callOn(tabId, ref, function (v) {
      if (this.tagName !== 'SELECT') return 'not_select';
      const o = [...this.options].find((x) => x.value === v || x.text.trim() === v || x.label === v);
      if (!o) return 'no_option';
      this.value = o.value;
      this.dispatchEvent(new Event('input', { bubbles: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    }, [value]);
    if (r === 'not_select') throw fail(`${ref} is not a list to pick from.`, 'not_select');
    if (r === 'no_option') throw fail(`There is no option "${value}" in ${ref}.`, 'no_option');
  }

  async function scroll(tabId, direction, ref) {
    await attach(tabId);
    if (ref) {
      await callOn(tabId, ref, function (d) {
        const v = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[d] || [0, 1];
        this.scrollBy(v[0] * this.clientWidth * 0.8, v[1] * this.clientHeight * 0.8);
      }, [direction]);
      return;
    }
    const v = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[direction] || [0, 1];
    await send(tabId, 'Runtime.evaluate', { expression: `window.scrollBy(${v[0]} * innerWidth * 0.8, ${v[1]} * innerHeight * 0.8)` });
  }

  async function back(tabId) {
    await attach(tabId);
    await send(tabId, 'Runtime.evaluate', { expression: 'history.back()' });
  }

  async function screenshot(tabId, full) {
    await attach(tabId);
    const params = { format: 'png' };
    if (full) {
      const m = await send(tabId, 'Page.getLayoutMetrics');
      const size = m.cssContentSize || m.contentSize;
      params.captureBeyondViewport = true;
      params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(Math.ceil(size.height), 16384), scale: 1 };
    }
    const r = await send(tabId, 'Page.captureScreenshot', params);
    return { image: r.data };
  }

  return { kind: 'cdp', attach, detachAll, snapshot, click, type, select, scroll, back, screenshot,
    set onUserCancel(fn) { onUserCancel = fn; }, _refs: refs };
})();

if (typeof globalThis !== 'undefined') globalThis.TeknikCdp = TeknikCdp;
