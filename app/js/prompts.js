// Plugin quick prompts: type "/" at the start of the message box to pick one.
import { api } from './api.js';
import { el } from './render.js';

export function attachPrompts({ input, composer, onChange, enabled }) {
  let cache = null; let cachedAt = 0; let items = []; let sel = 0; let menu = null;

  async function prompts() {
    if (cache && Date.now() - cachedAt < 30000) return cache;
    try { cache = (await api.get('/api/plugins/prompts')).data || []; } catch { cache = []; }
    cachedAt = Date.now();
    return cache;
  }

  function close() { if (menu) { menu.remove(); menu = null; } input.removeAttribute('aria-activedescendant'); input.setAttribute('aria-expanded', 'false'); }

  function choose(i) {
    const p = items[i];
    if (!p) return;
    input.value = p.prompt;
    close();
    onChange();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  function render() {
    if (!items.length) { close(); return; }
    if (!menu) {
      menu = el('div', { class: 'prompt-menu', role: 'listbox', id: 'prompt-menu', 'aria-label': 'Quick prompts' });
      composer.parentElement.append(menu);
      input.setAttribute('aria-expanded', 'true');
    }
    menu.replaceChildren(...items.map((p, i) => {
      const o = el('div', { class: 'prompt-opt' + (i === sel ? ' sel' : ''), role: 'option', id: `prompt-opt-${i}`, 'aria-selected': String(i === sel) },
        el('b', { text: `/${p.name}` }), el('span', { text: p.title }), el('small', { text: p.plugin_name }));
      o.addEventListener('mousedown', (e) => { e.preventDefault(); choose(i); });
      return o;
    }));
    input.setAttribute('aria-activedescendant', `prompt-opt-${sel}`);
  }

  input.setAttribute('aria-controls', 'prompt-menu');
  input.setAttribute('aria-autocomplete', 'list');

  input.addEventListener('input', async () => {
    const v = input.value;
    if (!enabled() || !v.startsWith('/') || v.includes('\n') || v.includes(' ')) { close(); return; }
    const q = v.slice(1).toLowerCase();
    const all = await prompts();
    if (input.value !== v) return;
    items = all.filter((p) => !q || p.name.includes(q) || p.title.toLowerCase().includes(q)).slice(0, 8);
    sel = 0;
    render();
  });

  // Capture phase so Enter picks a prompt instead of sending the message.
  input.addEventListener('keydown', (e) => {
    if (!menu) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length; render(); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopImmediatePropagation(); choose(sel); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
  }, true);
  input.addEventListener('blur', () => setTimeout(close, 150));
}
