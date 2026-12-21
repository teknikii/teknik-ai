// Projects: chats grouped with shared instructions and files. Sidebar section + project page.
// Works against a Teknik Core and in local mode (the local backend answers the same /api/projects paths).
import { api } from './api.js';
import { el, ICONS } from './render.js';

const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
function fmtWhen(s) {
  const d = new Date(s); if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function createProjects(ctx) {
  // ctx: { toast, listEl, thread, setTitle, openConversation, newChatIn(project), attachToNewChat(project, file),
  //        getCurrent(): {convProjectId, projectPageId}, setDrawer, onOpenPage(project) }
  const state = { projects: [], open: null, loaded: false };

  async function load() {
    try { state.projects = (await api.get('/api/projects')).data || []; state.loaded = true; }
    catch (e) { state.projects = []; if (e.status !== 404 && e.status !== 401) ctx.toast(e.message, 'error'); }
    render();
  }

  function byId(id) { return state.projects.find((p) => p.id === id) || null; }

  // One Projects list (RD3): the folders opened as projects in the desktop app (this computer or over SSH, from
  // ctx.folderProjects()) and the projects kept by Teknik Core or own-AI storage (instructions and files).
  function render() {
    const cur = ctx.getCurrent();
    const activeId = cur.projectPageId || cur.convProjectId;
    const add = el('button', { type: 'button', class: 'icon-btn proj-add', 'aria-label': 'Open a project', title: 'Open a project', html: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>' });
    add.addEventListener('click', () => (ctx.openSheet ? ctx.openSheet() : startCreate()));
    const head = el('div', { class: 'proj-head' }, el('span', { text: 'Projects' }), add);
    const folders = (ctx.folderProjects ? ctx.folderProjects() : []).map((f) => {
      const b = el('button', { type: 'button', class: 'proj-item proj-folder', title: f.title || f.name },
        el('span', { class: 'proj-icon', html: f.where === 'ssh' ? ICONS.globe : ICONS.folder }), el('span', { class: 'proj-name', text: f.name }),
        el('span', { class: 'proj-where', text: f.label || '' }));
      b.addEventListener('click', () => f.open());
      if (f.menu) b.addEventListener('contextmenu', (e) => { e.preventDefault(); f.menu(e); });
      return b;
    });
    const items = state.projects.map((p) => {
      const a = el('a', { href: `/p/${p.id}`, class: 'proj-item' + (activeId === p.id ? ' active' : ''), title: p.name },
        el('span', { class: 'proj-icon', html: ICONS.folder }), el('span', { class: 'proj-name', text: p.name }),
        p.chat_count ? el('span', { class: 'proj-count', text: String(p.chat_count) }) : null);
      a.addEventListener('click', (e) => { e.preventDefault(); open(p.id); });
      return a;
    });
    ctx.listEl.replaceChildren(head, ...folders, ...items);
    ctx.listEl.hidden = false;
  }

  function startCreate() {
    const input = el('input', { class: 'rename proj-new-input', placeholder: 'Project name', 'aria-label': 'Project name', maxlength: '80' });
    const row = el('div', { class: 'proj-new' }, input);
    ctx.listEl.insertBefore(row, ctx.listEl.children[1] || null);
    input.focus();
    let done = false;
    const finish = async (save) => {
      if (done) return; done = true;
      const name = input.value.trim();
      row.remove();
      if (!save || !name) return;
      try {
        const p = await api.post('/api/projects', { name });
        state.projects.unshift({ ...p, chat_count: 0, file_count: 0 });
        render();
        open(p.id);
      } catch (e) { ctx.toast(e.message, 'error'); }
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
    input.addEventListener('blur', () => finish(true));
  }

  async function open(id, { push = true } = {}) {
    ctx.setDrawer(false);
    if (push && location.pathname !== `/p/${id}`) history.pushState({ project: id }, '', `/p/${id}`);
    ctx.thread.replaceChildren(el('div', { class: 'empty' }, el('div', { class: 'typing' }, el('span'), el('span'), el('span'))));
    let p;
    try { p = await api.get(`/api/projects/${id}`); }
    catch (e) {
      if (e.status === 404) { ctx.toast('That project no longer exists', 'error'); await load(); ctx.newChatIn(null); return; }
      ctx.thread.replaceChildren(el('div', { class: 'notice', text: e.message })); return;
    }
    state.open = p;
    ctx.onOpenPage(p);
    ctx.setTitle(p.name);
    renderPage(p);
    render();
  }

  function renderPage(p) {
    const newBtn = el('button', { type: 'button', class: 'btn btn-primary', html: `<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg><span>New chat in this project</span>` });
    newBtn.addEventListener('click', () => ctx.newChatIn(p));
    const menuBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Project options', html: ICONS.dots });
    menuBtn.addEventListener('click', (e) => { e.stopPropagation(); projectMenu(p, menuBtn); });

    // chats
    const chats = el('div', { class: 'proj-chats' });
    if (!p.conversations.length) chats.append(el('p', { class: 'muted', text: 'No chats yet. Start one and it will see this project\'s instructions and files.' }));
    for (const c of p.conversations) {
      const a = el('a', { href: `/c/${c.id}`, class: 'proj-chat' }, el('span', { text: c.title || 'New chat' }), el('small', { text: fmtWhen(c.updated_at) }));
      a.addEventListener('click', (e) => { e.preventDefault(); ctx.openConversation(c.id); });
      chats.append(a);
    }

    // instructions
    const ta = el('textarea', { class: 'proj-instr', placeholder: 'For example: This project is my home lab. Answer for Arch Linux and an RX 6900 XT. Keep scripts POSIX.', 'aria-label': 'Project instructions' });
    ta.value = p.instructions || '';
    const saved = el('span', { class: 'saved-note', hidden: true, text: 'Saved' });
    const save = el('button', { type: 'button', class: 'btn btn-sm', text: 'Save' });
    save.addEventListener('click', async () => {
      save.disabled = true;
      try { const r = await api.patch(`/api/projects/${p.id}`, { instructions: ta.value }); p.instructions = r.instructions; saved.hidden = false; setTimeout(() => { saved.hidden = true; }, 1800); }
      catch (e) { ctx.toast(e.message, 'error'); } finally { save.disabled = false; }
    });

    // files
    const fileList = el('div', { class: 'proj-files' });
    const renderFiles = () => {
      fileList.replaceChildren();
      if (!p.files.length) fileList.append(el('p', { class: 'muted', text: 'Add notes, docs, code or PDFs. Text goes into every chat here; images can be attached to a message.' }));
      for (const f of p.files) {
        const rm = el('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove ${f.name}`, html: ICONS.trash });
        rm.addEventListener('click', async () => {
          try { p.files = (await api.del(`/api/projects/${p.id}/files/${f.id}`)).files; renderFiles(); bump(p.id, { file_count: p.files.length }); }
          catch (e) { ctx.toast(e.message, 'error'); }
        });
        const thumb = f.kind === 'image' ? el('img', { src: f.url, alt: '', class: 'proj-thumb', loading: 'lazy' }) : el('span', { class: 'proj-ficon', html: ICONS.file });
        const extra = f.kind === 'image' ? el('button', { type: 'button', class: 'btn btn-sm', text: 'Attach', title: 'Attach to a new chat in this project' }) : null;
        if (extra) extra.addEventListener('click', () => ctx.attachToNewChat(p, f));
        fileList.append(el('div', { class: 'proj-file' }, thumb,
          el('div', { class: 'proj-fmain' }, el('b', { text: f.name }), el('small', { text: `${f.kind === 'text' ? 'In every chat' : f.kind === 'image' ? 'Image' : 'Not readable as text'} · ${fmtSize(f.size)}` })),
          extra, rm));
      }
    };
    renderFiles();
    const fileInput = el('input', { type: 'file', multiple: true, hidden: true, accept: '.txt,.md,.markdown,.csv,.json,.yaml,.yml,.xml,.html,.pdf,.js,.ts,.py,.sh,.toml,.ini,.log,image/*,text/*' });
    const upBtn = el('button', { type: 'button', class: 'btn btn-sm', html: `${ICONS.file}<span>Add files</span>` });
    upBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const list = [...fileInput.files]; fileInput.value = '';
      for (const file of list) {
        if (file.size > 25 * 1024 * 1024) { ctx.toast(`${file.name} is over 25 MB`, 'error'); continue; }
        upBtn.disabled = true;
        try {
          const up = await api.uploadFile(file);
          p.files = (await api.post(`/api/projects/${p.id}/files`, { file_id: up.id, file: up })).files;
          renderFiles(); bump(p.id, { file_count: p.files.length });
        } catch (e) { ctx.toast(`${file.name}: ${e.message}`, 'error'); }
        finally { upBtn.disabled = false; }
      }
    });

    const page = el('div', { class: 'proj-page' },
      el('header', { class: 'proj-page-head' },
        el('div', { class: 'proj-page-title' }, el('span', { class: 'proj-icon big', html: ICONS.folder }), el('h1', { text: p.name })),
        menuBtn),
      el('div', { class: 'proj-page-actions' }, newBtn),
      el('div', { class: 'proj-grid' },
        el('section', { class: 'proj-card' }, el('h2', { text: 'Chats' }), chats),
        el('div', { class: 'proj-side' },
          el('section', { class: 'proj-card' }, el('h2', { text: 'Instructions' }),
            el('p', { class: 'muted small', text: 'Teknik reads these in every chat in this project, after your general instructions.' }),
            ta, el('div', { class: 'panel-actions' }, save, saved)),
          el('section', { class: 'proj-card' }, el('div', { class: 'proj-card-head' }, el('h2', { text: 'Files' }), upBtn, fileInput), fileList))));
    ctx.thread.replaceChildren(page);
  }

  function bump(id, patch) { const p = byId(id); if (p) Object.assign(p, patch); render(); }

  function projectMenu(p, btn) {
    document.querySelectorAll('.menu.proj-menu').forEach((m) => m.remove());
    const node = el('div', { class: 'menu proj-menu', role: 'menu' },
      el('button', { role: 'menuitem', type: 'button', html: `${ICONS.edit}<span>Rename</span>`, onclick: async () => {
        node.remove();
        const name = prompt('Project name', p.name);
        if (!name || !name.trim() || name.trim() === p.name) return;
        try { const r = await api.patch(`/api/projects/${p.id}`, { name: name.trim() }); p.name = r.name; bump(p.id, { name: r.name }); ctx.setTitle(r.name); renderPage(p); }
        catch (e) { ctx.toast(e.message, 'error'); }
      } }),
      el('button', { role: 'menuitem', type: 'button', class: 'danger', html: `${ICONS.trash}<span>Delete project</span>`, onclick: async () => {
        node.remove();
        if (!confirm(`Delete the project "${p.name}"? Its chats are kept, they just leave the project.`)) return;
        try { await api.del(`/api/projects/${p.id}`); state.projects = state.projects.filter((x) => x.id !== p.id); state.open = null; render(); ctx.toast('Project deleted'); ctx.newChatIn(null); ctx.refreshChats(); }
        catch (e) { ctx.toast(e.message, 'error'); }
      } }));
    document.body.append(node);
    const r = btn.getBoundingClientRect();
    node.style.left = `${Math.max(8, Math.min(r.right - node.offsetWidth, innerWidth - node.offsetWidth - 8))}px`;
    node.style.top = `${r.bottom + 4}px`;
    const close = (e) => { if (!node.contains(e.target)) { node.remove(); document.removeEventListener('click', close); } };
    setTimeout(() => document.addEventListener('click', close), 0);
    node.querySelector('button').focus();
  }

  return { load, render, open, byId, get list() { return state.projects; }, bump, startCreate };
}
