'use strict';
// Projects: the one teknik-ai repo shown as separate, GitHub-style projects (core, app, extension, ...).
// Each project is a view over the same bare mirror with its own roots. Paths in project URLs are relative to
// the project: a single-folder project (app/) shows that folder's contents at its root; a multi-root project
// (core/, migrations/, ...) shows each root as a top-level entry under its own name.
// Synced copies and other duplicates listed in projects.json "shared" are never shown as files of the project
// that holds the copy; they become one linked entry to the project that owns the original.
const fs = require('fs');
const { cleanPath, GitError } = require('./git');

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const enc = (p) => String(p).split('/').map(encodeURIComponent).join('/');

class ProjectView {
  constructor(def, repo, ctx) {
    if (!SLUG_RE.test(def.slug) || def.slug === 'all') throw new Error(`bad project slug ${def.slug}`);
    this.name = def.slug; this.title = def.name; this.repo = repo; this.ctx = ctx;
    this.roots = def.roots.map((r) => cleanPath(r)).filter(Boolean);
    if (!this.roots.length) throw new Error(`project ${def.slug} has no roots`);
    this.single = this.roots.length === 1 && !/\.[\w-]+$/.test(this.roots[0]) ? this.roots[0] : null; // one folder
    this.uses = def.uses || [];
    this.readmeReal = def.readme ? cleanPath(def.readme) : null;
    this.meta = { description: def.description || '', github: repo.meta.github, project: true };
  }

  /* ---- path mapping ---- */
  contains(real) { return this.roots.some((r) => real === r || real.startsWith(r + '/')); }
  toReal(vp) {
    const p = cleanPath(vp);
    if (this.single) return p ? `${this.single}/${p}` : this.single;
    if (!p) return '';
    return this.contains(p) ? p : null;
  }
  toVirtual(real) {
    if (!this.contains(real)) return null;
    if (this.single) return real === this.single ? '' : real.slice(this.single.length + 1);
    return real;
  }
  sharedFor(real) { return this.ctx.sharedFor(real); }
  realOrThrow(vp) {
    const r = this.toReal(vp);
    if (r === null) throw new GitError('not part of this project');
    return r;
  }

  /* ---- Repo interface used by site/src/code.js and server.js ---- */
  defaultBranch() { return this.repo.defaultBranch(); }
  refs() { return this.repo.refs(); }
  resolve(ref) { return this.repo.resolve(ref); }
  async objectType(sha, vp) {
    if (!vp && !this.single) return 'tree';
    return this.repo.objectType(sha, this.realOrThrow(vp));
  }
  async tree(sha, vp) {
    let entries;
    let base;
    if (!vp && !this.single) {
      base = '';
      entries = [];
      for (const r of this.roots) {
        let type; try { type = await this.repo.objectType(sha, r); } catch { continue; } // root not in this commit
        const size = type === 'blob' ? (await this.repo.blobInfo(sha, r)).size : null;
        entries.push({ mode: '', type, oid: '', size, name: r });
      }
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'tree' ? -1 : 1));
    } else {
      base = this.realOrThrow(vp);
      entries = await this.repo.tree(sha, base);
    }
    return entries.map((e) => {
      const real = base ? `${base}/${e.name}` : e.name;
      const sh = this.ctx.sharedExact(real);
      if (!sh) return e;
      return { ...e, type: 'shared', dir: e.type === 'tree', shared: { ...sh, href: this.ctx.sharedHref(sh), projectName: this.ctx.title(sh.project) } };
    });
  }
  blobInfo(sha, vp) { return this.repo.blobInfo(sha, this.realOrThrow(vp)); }
  blob(sha, vp) { return this.repo.blob(sha, this.realOrThrow(vp)); }
  rawStream(sha, vp) { return this.repo.rawStream(sha, this.realOrThrow(vp)); }
  archiveStream(sha, prefix) { return this.repo.archiveStream(sha, prefix, this.roots); }
  lastCommit(sha, vp) { return this.repo.lastCommit(sha, vp ? this.realOrThrow(vp) : this.roots); }
  commits(sha, opts = {}) { return this.repo.commits(sha, { ...opts, p: opts.p ? this.realOrThrow(opts.p) : this.roots }); }
  countCommits(sha) { return this.repo.countCommits(sha, this.roots); }

  // The commit, keeping only this project's files (paths made project-relative). Files elsewhere are
  // summarised per owning project so the page can link to them.
  async commit(sha) {
    const c = await this.repo.commit(sha);
    const mine = []; const others = new Map(); let outside = 0;
    for (const f of c.files) {
      const real = f.status === 'deleted' ? f.from : f.to;
      if (this.contains(real) && !this.ctx.sharedFor(real)) {
        mine.push({ ...f, to: f.to && this.contains(f.to) ? this.toVirtual(f.to) : f.to, from: f.from && this.contains(f.from) ? this.toVirtual(f.from) : f.from });
        continue;
      }
      outside++;
      const sh = this.ctx.sharedFor(real); // a synced copy counts for the project that owns the original
      const owner = sh ? this.ctx.bySlug.get(sh.project) : this.ctx.ownerOf(real);
      const key = owner ? owner.name : 'all';
      others.set(key, (others.get(key) || 0) + 1);
    }
    const order = (slug) => { const i = this.ctx.list.findIndex((p) => p.name === slug); return i < 0 ? 1e9 : i; };
    const list = [...others].sort((x, y) => order(x[0]) - order(y[0]))
      .map(([slug, n]) => ({ slug, name: slug === 'all' ? 'other files' : this.ctx.title(slug), count: n }));
    return { ...c, files: mine, others: list, otherCount: outside };
  }

  /* ---- extras for the pages ---- */
  readmeInfo() {
    if (!this.readmeReal) return null;
    const owner = this.ctx.ownerOf(this.readmeReal);
    const vp = owner ? owner.toVirtual(this.readmeReal) : this.readmeReal;
    return { real: this.readmeReal, title: this.readmeReal.split('/').pop(), href: owner ? `/code/${owner.name}/blob/main/${enc(vp)}` : `/code/all/blob/main/${enc(this.readmeReal)}` };
  }
  githubUrl(ref = 'main') {
    if (!this.meta.github) return null;
    const r = this.roots[0];
    return `https://github.com/${this.meta.github}/${/\.[\w-]+$/.test(r) && !this.single ? 'blob' : 'tree'}/${encodeURIComponent(ref)}/${enc(r)}`;
  }
  usedBy() { return this.ctx.list.filter((p) => p !== this && (p.uses.includes(this.name) || this.ctx.shared.some((s) => s.project === this.name && p.contains(s.path)))).map((p) => p.name); }
}

class Projects {
  constructor(config, repo) {
    this.repoName = config.repo;
    this.repo = repo;
    this.list = []; this.bySlug = new Map();
    this.shared = (config.shared || []).map((s) => ({ ...s, path: cleanPath(s.path), target: s.target ? cleanPath(s.target) : null }));
    for (const def of config.projects) {
      const v = new ProjectView(def, repo, this);
      if (this.bySlug.has(v.name)) throw new Error(`duplicate project ${v.name}`);
      this.list.push(v); this.bySlug.set(v.name, v);
    }
    for (const s of this.shared) if (!this.bySlug.has(s.project)) throw new Error(`shared ${s.path}: unknown project ${s.project}`);
    // "All code": the whole repo, like before, for paths that span projects.
    this.all = Object.create(repo);
    this.all.name = 'all'; this.all.title = 'All code';
    this.all.meta = { ...repo.meta, description: 'Every Teknik project in one tree, exactly as it is in git.' };
  }
  get(slug) { return slug === 'all' ? this.all : this.bySlug.get(slug) || null; }
  title(slug) { const p = this.bySlug.get(slug); return p ? p.title : slug; }
  // The project whose roots hold this repo path (the most specific root wins).
  ownerOf(real) {
    let best = null; let len = -1;
    for (const p of this.list) for (const r of p.roots) if ((real === r || real.startsWith(r + '/')) && r.length > len) { best = p; len = r.length; }
    return best;
  }
  sharedFor(real) { return this.shared.find((s) => real === s.path || real.startsWith(s.path + '/')) || null; }
  sharedExact(real) { return this.shared.find((s) => s.path === real) || null; }
  sharedHref(s) {
    const proj = this.bySlug.get(s.project);
    if (!s.target) return `/code/${proj.name}`;
    const vp = proj.toVirtual(s.target);
    return vp === null ? `/code/${proj.name}` : `/code/${proj.name}/blob/main/${enc(vp)}`;
  }
  // Link for any path at or inside a shared copy: a file inside a synced folder goes to the same file in the original.
  sharedHrefFor(real) {
    const s = this.sharedFor(real);
    if (!s) return null;
    if (real === s.path || s.target) return this.sharedHref(s);
    const proj = this.bySlug.get(s.project);
    if (!proj.single) return this.sharedHref(s);
    const vp = proj.toVirtual(proj.single + real.slice(s.path.length));
    return vp ? `/code/${proj.name}/blob/main/${enc(vp)}` : this.sharedHref(s);
  }
  // Where an old /code/<repo>/... path should go now. Returns {slug, vp} or {shared} or null (spans projects).
  route(real) {
    if (!real) return null;
    const sh = this.sharedFor(real);
    if (sh) return { shared: sh, href: this.sharedHrefFor(real) };
    const owner = this.ownerOf(real);
    if (!owner) return null;
    return { slug: owner.name, vp: owner.toVirtual(real) };
  }
}

function loadProjects(file, repos) {
  if (!file || !fs.existsSync(file)) return null;
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const repo = repos.get(config.repo);
  if (!repo) return null;
  return new Projects(config, repo);
}

// URL builders for pages that link into the code browser by real repo path (changelog, roadmap, plugins).
// With projects: the owning project's page (or "All code"); without: the plain repo browser.
function codeLinks(projects, repoName) {
  const plain = (kind, ref, real) => `/code/${repoName}/${kind}/${enc(ref)}${real ? `/${enc(real)}` : ''}`;
  const viaProject = (kind, ref, real) => {
    const r = projects.route(real);
    if (!r) return `/code/all/${kind}/${enc(ref)}${real ? `/${enc(real)}` : ''}`;
    if (r.shared) return kind === 'raw' ? r.href.replace('/blob/', '/raw/') : r.href;
    return r.vp ? `/code/${r.slug}/${kind}/${enc(ref)}/${enc(r.vp)}` : `/code/${r.slug}/tree/${enc(ref)}`;
  };
  return {
    commit: (sha) => (projects ? `/code/all/commit/${sha}` : `/code/${repoName}/commit/${sha}`),
    commits: (sha) => (projects ? `/code/all/commits/${sha}` : `/code/${repoName}/commits/${sha}`),
    tree: (ref, real = '') => (projects ? viaProject('tree', ref, real) : plain('tree', ref, real)),
    blob: (ref, real) => (projects ? viaProject('blob', ref, real) : plain('blob', ref, real)),
    raw: (ref, real) => (projects ? viaProject('raw', ref, real) : plain('raw', ref, real)),
    home: () => (projects ? '/code' : `/code/${repoName}`),
    zip: (ref) => (projects ? `/code/all/archive/${enc(ref)}.zip` : `/code/${repoName}/archive/${enc(ref)}.zip`),
  };
}

module.exports = { loadProjects, Projects, ProjectView, enc, codeLinks };
