// Settings > Tools: MCP servers and plugins (Teknik Core only).
import { api } from './api.js';
import { el, ICONS } from './render.js';

function toggle(checked, onChange, label) {
  const input = el('input', { type: 'checkbox', 'aria-label': label });
  input.checked = !!checked;
  input.addEventListener('change', () => onChange(input.checked, input));
  return el('label', { class: 'switch' }, input, el('span'));
}

// "Name: value" lines <-> object (headers), "NAME=value" lines <-> object (env), one arg per line.
function parsePairs(text, sep) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const i = line.indexOf(sep);
    if (i <= 0) { if (line.trim()) throw new Error(`"${line.trim()}" needs a ${sep === '=' ? 'NAME=value' : 'Name: value'} format`); continue; }
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export async function toolsPanel(ctx) {
  const { toast } = ctx;
  const wrap = el('div', { class: 'panel tools-panel' });
  const status = ctx.getStatus();
  const pcMcp = !!(status && (status.nodes || []).some((n) => n.capabilities && n.capabilities.mcp));

  // ---------- MCP ----------
  const mcpList = el('div', { class: 'tp-list' });
  async function loadMcp() {
    let data = [];
    try { data = (await api.get('/api/mcp/servers')).data || []; } catch (e) { mcpList.replaceChildren(el('div', { class: 'notice', text: e.message })); return; }
    mcpList.replaceChildren(...(data.length ? data.map(serverCard) : [el('p', { class: 'muted', text: 'No MCP servers yet.' })]));
  }

  function toolRows(kind, owner, list) {
    return list.map((t) => el('div', { class: 'tp-tool' },
      el('div', { class: 'row-main' }, el('b', { text: t.name }), t.description ? el('small', { text: t.description }) : null),
      el('div', { class: 'tp-tool-ctl' },
        el('span', { class: 'tp-lbl', text: 'On' }),
        toggle(t.enabled, async (on, input) => {
          try { await api.patch(`/api/${kind}/${owner.id}`, { tools: { [t.name]: { enabled: on } } }); t.enabled = on; }
          catch (e) { input.checked = !on; toast(e.message, 'error'); }
        }, `Use ${t.name}`),
        ...(t.read_only && kind === 'plugins'
          ? [el('span', { class: 'tp-lbl', text: 'Read-only, never asks' })]
          : [el('span', { class: 'tp-lbl', text: 'No asking' }),
            toggle(t.auto, async (on, input) => {
              try { await api.patch(`/api/${kind}/${owner.id}`, { tools: { [t.name]: { auto: on } } }); t.auto = on; toast(on ? `${t.name} runs without asking` : `${t.name} asks first`); }
              catch (e) { input.checked = !on; toast(e.message, 'error'); }
            }, `Run ${t.name} without asking`)]))));
  }

  function serverCard(s) {
    const refresh = el('button', { type: 'button', class: 'btn btn-sm', text: 'Reconnect' });
    refresh.addEventListener('click', async () => { refresh.disabled = true; try { await api.post(`/api/mcp/servers/${s.id}/refresh`); await loadMcp(); } catch (e) { toast(e.message, 'error'); } finally { refresh.disabled = false; } });
    const del = el('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove ${s.name}`, html: ICONS.trash });
    del.addEventListener('click', async () => { if (!confirm(`Remove the MCP server "${s.name}"?`)) return; try { await api.del(`/api/mcp/servers/${s.id}`); await loadMcp(); } catch (e) { toast(e.message, 'error'); } });
    const where = s.transport === 'http' ? s.url : `${s.command} ${(s.args || []).join(' ')}`.trim();
    return el('div', { class: 'tp-card' },
      el('div', { class: 'tp-head' },
        el('div', { class: 'row-main' },
          el('b', { text: s.name }),
          el('small', { text: `${s.transport === 'http' ? 'Remote (HTTP)' : 'On your Engine (stdio)'}: ${where}` })),
        toggle(s.enabled, async (on, input) => { try { await api.patch(`/api/mcp/servers/${s.id}`, { enabled: on }); } catch (e) { input.checked = !on; toast(e.message, 'error'); } }, `Enable ${s.name}`),
        refresh, del),
      s.plugin_id ? el('p', { class: 'muted small', text: 'Added by a plugin.' }) : null,
      s.last_error ? el('div', { class: 'notice soft', text: s.last_error }) : null,
      s.tools.length ? el('div', { class: 'tp-tools' }, ...toolRows('mcp/servers', s, s.tools)) : (s.last_error ? null : el('p', { class: 'muted small', text: 'No tools listed yet.' })));
  }

  // add form
  const name = el('input', { placeholder: 'GitHub', 'aria-label': 'Server name' });
  const transport = el('select', { 'aria-label': 'Where it runs' }, el('option', { value: 'http', text: 'Remote server (HTTP URL)' }), el('option', { value: 'stdio', text: 'Command on my computer (stdio)' }));
  const url = el('input', { placeholder: 'https://example.com/mcp', 'aria-label': 'Server URL' });
  const headers = el('textarea', { rows: 2, placeholder: 'Authorization: Bearer ...', 'aria-label': 'Headers' });
  const command = el('input', { placeholder: 'npx', 'aria-label': 'Command' });
  const args = el('textarea', { rows: 2, placeholder: '-y\n@modelcontextprotocol/server-filesystem\n/home/me/TeknikWork', 'aria-label': 'Arguments, one per line' });
  const env = el('textarea', { rows: 2, placeholder: 'GITHUB_TOKEN=...', 'aria-label': 'Environment variables' });
  const httpFields = el('div', {}, el('label', { class: 'field' }, el('span', { text: 'URL' }), url),
    el('label', { class: 'field' }, el('span', { text: 'Headers (optional, one per line, stored encrypted)' }), headers));
  const stdioFields = el('div', { hidden: true },
    el('label', { class: 'field' }, el('span', { text: 'Command' }), command),
    el('label', { class: 'field' }, el('span', { text: 'Arguments (one per line)' }), args),
    el('label', { class: 'field' }, el('span', { text: 'Environment (NAME=value per line, stored encrypted)' }), env),
    el('p', { class: 'hint', text: pcMcp ? 'Runs on your computer through its Teknik Engine, in your Teknik workspace folder.' : 'Runs on your computer through its Teknik Engine. The Engine is offline or has MCP turned off, so its tools appear when it connects.' }));
  transport.addEventListener('change', () => { httpFields.hidden = transport.value !== 'http'; stdioFields.hidden = transport.value === 'http'; });
  const add = el('button', { type: 'button', class: 'btn btn-primary', text: 'Add server' });
  add.addEventListener('click', async () => {
    let body;
    try {
      body = transport.value === 'http'
        ? { name: name.value.trim(), transport: 'http', url: url.value.trim(), headers: parsePairs(headers.value, ':') }
        : { name: name.value.trim(), transport: 'stdio', command: command.value.trim(), args: args.value.split('\n').map((x) => x.trim()).filter(Boolean), env: parsePairs(env.value, '=') };
    } catch (e) { toast(e.message, 'error'); return; }
    add.disabled = true; add.textContent = 'Connecting';
    try {
      const s = await api.post('/api/mcp/servers', body);
      toast(s.last_error ? `Added, but it did not connect: ${s.last_error}` : `Connected: ${s.tools.length} ${s.tools.length === 1 ? "tool" : "tools"}`, s.last_error ? 'error' : '');
      [name, url, headers, command, args, env].forEach((x) => { x.value = ''; });
      addForm.open = false;
      await loadMcp();
    } catch (e) { toast(e.message, 'error'); } finally { add.disabled = false; add.textContent = 'Add server'; }
  });
  const addForm = el('details', { class: 'tp-add' }, el('summary', { text: 'Add an MCP server' }),
    el('label', { class: 'field' }, el('span', { text: 'Name' }), name),
    el('label', { class: 'field' }, el('span', { text: 'Where it runs' }), transport),
    httpFields, stdioFields, el('div', { class: 'panel-actions' }, add));

  // ---------- plugins ----------
  const plugList = el('div', { class: 'tp-list' });
  async function loadPlugins() {
    let data = [];
    try { data = (await api.get('/api/plugins')).data || []; } catch (e) { plugList.replaceChildren(el('div', { class: 'notice', text: e.message })); return; }
    plugList.replaceChildren(...(data.length ? data.map(pluginCard) : [el('p', { class: 'muted', text: 'No plugins yet.' })]));
  }

  function pluginCard(p) {
    const del = el('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove ${p.name}`, html: ICONS.trash });
    del.addEventListener('click', async () => { if (!confirm(`Remove the plugin "${p.name}"?`)) return; try { await api.del(`/api/plugins/${p.id}`); await loadPlugins(); await loadMcp(); } catch (e) { toast(e.message, 'error'); } });
    const fields = p.settings.map((f) => {
      const input = f.type === 'boolean' ? el('input', { type: 'checkbox' }) : el('input', { type: f.secret ? 'password' : (f.type === 'number' ? 'number' : 'text'), placeholder: f.secret && f.has_value ? 'Saved (type to replace)' : String(f.default ?? ''), autocomplete: 'off' });
      if (f.type === 'boolean') input.checked = !!f.value; else if (!f.secret && f.value !== undefined && f.value !== null) input.value = String(f.value);
      return { f, input, node: el('label', { class: 'field' }, el('span', { text: `${f.label}${f.required ? ' (required)' : ''}` }), input, f.help ? el('span', { class: 'hint', text: f.help }) : null) };
    });
    let save = null;
    if (fields.length) {
      save = el('button', { type: 'button', class: 'btn btn-sm', text: 'Save settings' });
      save.addEventListener('click', async () => {
        const settings = {};
        for (const { f, input } of fields) {
          if (f.type === 'boolean') settings[f.key] = input.checked;
          else if (f.secret && !input.value) continue;
          else settings[f.key] = input.value;
        }
        save.disabled = true;
        try { await api.patch(`/api/plugins/${p.id}`, { settings }); toast('Plugin settings saved'); await loadPlugins(); } catch (e) { toast(e.message, 'error'); } finally { save.disabled = false; }
      });
    }
    return el('div', { class: 'tp-card' },
      el('div', { class: 'tp-head' },
        el('div', { class: 'row-main' }, el('b', { text: `${p.name} ${p.version}` }), el('small', { text: p.description || p.source })),
        toggle(p.enabled, async (on, input) => { try { await api.patch(`/api/plugins/${p.id}`, { enabled: on }); } catch (e) { input.checked = !on; toast(e.message, 'error'); } }, `Enable ${p.name}`),
        del),
      p.prompts.length ? el('p', { class: 'muted small', text: `Quick prompts: ${p.prompts.map((x) => `/${x.name}`).join(', ')} (type / in the message box)` }) : null,
      p.tools.length ? el('div', { class: 'tp-tools' }, ...toolRows('plugins', p, p.tools)) : null,
      p.mcp_server_id ? el('p', { class: 'muted small', text: 'Its tools come from an MCP server, listed above.' }) : null,
      fields.length ? el('div', { class: 'tp-settings' }, ...fields.map((x) => x.node), el('div', { class: 'panel-actions' }, save)) : null);
  }

  const src = el('input', { placeholder: 'https://example.com/my-plugin/  or  /srv/plugins/my-plugin', 'aria-label': 'Plugin URL or server folder' });
  const install = el('button', { type: 'button', class: 'btn btn-primary', text: 'Install' });
  install.addEventListener('click', async () => {
    const v = src.value.trim(); if (!v) return;
    install.disabled = true;
    try {
      const p = await api.post('/api/plugins', /^https?:\/\//i.test(v) ? { url: v } : { path: v });
      toast(`Installed ${p.name}`); src.value = '';
      await loadPlugins(); await loadMcp();
    } catch (e) { toast(e.message, 'error'); } finally { install.disabled = false; }
  });
  const installForm = el('div', { class: 'tp-install' },
    el('label', { class: 'field' }, el('span', { text: 'Install a plugin' }), el('div', { class: 'tp-row' }, src, install),
      el('span', { class: 'hint', text: 'A URL to a teknik-plugin.json (or its folder), or a folder on the Core server. Format: docs/plugins.md.' })));

  wrap.append(
    el('h3', { text: 'Tools' }),
    el('p', { class: 'lead', text: 'Connect MCP servers and plugins to give Teknik new tools in every app. Their tools ask for your OK before running unless you turn that off.' }),
    el('h4', { class: 'tp-h', text: 'MCP servers' }), mcpList, addForm,
    el('h4', { class: 'tp-h', text: 'Plugins' }), plugList, installForm);
  await Promise.all([loadMcp(), loadPlugins()]);
  return wrap;
}
