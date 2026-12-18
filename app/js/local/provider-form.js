// Add / edit one AI provider. Used by the first-run screen and by Settings > Providers.
import { el } from '../render.js';
import { PRESETS, LOCAL_BROWSER_NOTE, newId } from './config.js';
import { listModels, isLocalUrl } from '../providers/index.js';

const presetById = (id) => PRESETS.find((p) => p.id === id) || PRESETS[PRESETS.length - 1];

// mode 'browser': keys stay in this browser (local mode). mode 'core': saved encrypted on the Teknik Core,
// which calls the provider itself; pass testModels(c) to list models through the core.
export function providerForm({ initial = null, onSave, onCancel, saveLabel = 'Save provider', toast = () => {}, mode = 'browser', testModels = null, keyLast4 = null }) {
  const onCore = mode === 'core';
  const p = initial ? { ...initial } : { id: newId(), preset: 'ollama', ...presetFields('ollama'), apiKey: '', model: '', tools: true, thinking: false };
  const preset = el('select', { 'aria-label': 'Provider' }, ...PRESETS.map((x) => el('option', { value: x.id, text: x.name })));
  preset.value = p.preset || 'custom';
  const name = el('input', { value: p.name || '', placeholder: 'Name shown in the app', autocomplete: 'off' });
  const baseUrl = el('input', { value: p.baseUrl || '', placeholder: 'https://example.com/v1', autocomplete: 'off', spellcheck: 'false', inputmode: 'url' });
  const apiKey = el('input', { type: 'password', value: p.apiKey || '', placeholder: 'Leave empty if your server has no key', autocomplete: 'new-password', spellcheck: 'false' });
  const listId = `models-${p.id}`;
  const datalist = el('datalist', { id: listId });
  const model = el('input', { value: p.model || '', placeholder: 'Model name, for example llama3.2', list: listId, autocomplete: 'off', spellcheck: 'false' });
  const tools = el('input', { type: 'checkbox' }); tools.checked = p.tools !== false;
  const thinking = el('input', { type: 'checkbox' }); thinking.checked = !!p.thinking;
  const thinkingRow = el('label', { class: 'check-row' }, thinking, el('span', { text: 'Extended thinking (Claude models that support it)' }));
  const help = el('div', { class: 'notice soft cors-help' });
  const msg = el('p', { class: 'form-msg', role: 'status' });
  const loadBtn = el('button', { type: 'button', class: 'btn', text: 'Load models' });
  const saveBtn = el('button', { type: 'submit', class: 'btn btn-primary', text: saveLabel });
  let models = Array.isArray(p.models) ? p.models : [];

  function presetFields(id) { const x = presetById(id); return { name: x.id === 'custom' ? '' : x.name, kind: x.kind, baseUrl: x.baseUrl }; }
  function current() {
    const x = presetById(preset.value);
    return { ...p, preset: preset.value, kind: x.kind, name: name.value.trim() || x.name, baseUrl: baseUrl.value.trim().replace(/\/+$/, ''),
      apiKey: apiKey.value.trim(), model: model.value.trim(), tools: tools.checked, thinking: x.kind === 'anthropic' && thinking.checked, models };
  }
  function renderHelp() {
    const x = presetById(preset.value);
    const local = x.local || isLocalUrl(baseUrl.value);
    help.replaceChildren();
    if (onCore) {
      help.append(el('p', { text: local
        ? 'Your Teknik Core calls this address itself, so "localhost" means the machine the Core runs on.'
        : `Your key is stored encrypted on your Teknik Core and sent only to ${x.id === 'custom' ? 'this address' : x.name}. It is never shown again after saving.` }));
    } else if (local) {
      help.append(el('p', { text: (x.help || 'Your server must allow requests from this site (CORS).').replace('{ORIGIN}', location.origin) }));
      if (location.protocol === 'https:') help.append(el('p', { text: LOCAL_BROWSER_NOTE }));
      help.append(el('p', {}, el('a', { href: 'https://teknik.sh/help/local-ai', target: '_blank', rel: 'noopener', text: "Can't connect to your local AI? Read the setup guide" })));
    } else if (x.kind === 'anthropic') {
      help.append(el('p', { text: 'Your key is stored only in this browser and sent only to Anthropic. Get one at console.anthropic.com.' }));
    } else {
      help.append(el('p', { text: `Your key is stored only in this browser and sent only to ${x.id === 'custom' ? 'this address' : x.name}.` }));
    }
    thinkingRow.hidden = x.kind !== 'anthropic';
    apiKey.placeholder = keyLast4 ? `Saved key ending in ${keyLast4}. Leave empty to keep it.` : (x.needsKey ? 'Required' : 'Leave empty if your server has no key');
  }
  function setModels(list) {
    models = list;
    datalist.replaceChildren(...list.slice(0, 300).map((m) => el('option', { value: m })));
  }
  setModels(models);
  preset.addEventListener('change', () => {
    const f = presetFields(preset.value);
    name.value = f.name; baseUrl.value = f.baseUrl; setModels([]); model.value = ''; msg.textContent = '';
    renderHelp();
  });
  baseUrl.addEventListener('input', renderHelp);

  async function load() {
    const c = current();
    if (!c.baseUrl) { msg.textContent = 'Enter the address first.'; msg.className = 'form-msg err'; return false; }
    loadBtn.disabled = true; msg.textContent = 'Connecting'; msg.className = 'form-msg';
    try {
      const list = testModels ? await testModels(c) : await listModels(c);
      setModels(list);
      if (!model.value && list.length) model.value = list[0];
      msg.textContent = list.length ? `Connected. ${list.length} model${list.length === 1 ? '' : 's'} found.` : 'Connected, but it listed no models. Type a model name.';
      msg.className = 'form-msg ok';
      return true;
    } catch (e) {
      msg.textContent = e.message; msg.className = 'form-msg err';
      return false;
    } finally { loadBtn.disabled = false; }
  }
  loadBtn.addEventListener('click', load);

  const form = el('form', { class: 'provider-form' },
    el('label', { class: 'field' }, el('span', { text: 'Provider' }), preset),
    el('div', { class: 'field-row' },
      el('label', { class: 'field' }, el('span', { text: 'Name' }), name),
      el('label', { class: 'field' }, el('span', { text: 'Address (base URL)' }), baseUrl)),
    el('label', { class: 'field' }, el('span', { text: 'API key' }), apiKey),
    el('label', { class: 'field' }, el('span', { text: 'Model' }), el('div', { class: 'input-with-btn' }, model, loadBtn), datalist),
    ...(onCore ? [] : [el('label', { class: 'check-row' }, tools, el('span', { text: 'Let the model save and search memories (needs a model with tool support)' }))]),
    thinkingRow,
    help, msg,
    el('div', { class: 'panel-actions' }, saveBtn, ...(onCancel ? [el('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: onCancel })] : [])));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const c = current();
    if (!c.baseUrl) { msg.textContent = 'Enter the address.'; msg.className = 'form-msg err'; return; }
    if (presetById(c.preset).needsKey && !c.apiKey && !keyLast4) { msg.textContent = 'This provider needs an API key.'; msg.className = 'form-msg err'; return; }
    saveBtn.disabled = true;
    try {
      const ok = models.length ? true : await load();
      const after = current();
      if (!after.model) { msg.textContent = ok ? 'Pick or type a model.' : `${msg.textContent} You can still type a model name and save.`; msg.className = 'form-msg err'; return; }
      await onSave(after);
    } catch (ex) { toast(ex.message, 'error'); }
    finally { saveBtn.disabled = false; }
  });
  renderHelp();
  return form;
}
