// Code browser: syntax highlighting and sanitized markdown. Runs only on /code pages.
(function () {
  // Highlight the whole file at once so multi-line tokens stay correct; line numbers live in a separate gutter.
  const code = document.querySelector('code[data-hl]');
  if (code && window.hljs) {
    const n = code.textContent.split('\n').length;
    if (n < 6000 && code.textContent.length < 400000) {
      try {
        if (code.className.includes('language-')) window.hljs.highlightElement(code);
        else { const r = window.hljs.highlightAuto(code.textContent); code.innerHTML = r.value; code.classList.add('hljs'); }
      } catch { /* leave plain */ }
    }
    if (location.hash && /^#L\d+$/.test(location.hash)) {
      const a = document.getElementById(location.hash.slice(1));
      if (a) a.scrollIntoView({ block: 'center' });
    }
  }

  const md = document.querySelectorAll('[data-md]');
  if (!md.length || !window.marked || !window.DOMPurify) return;
  const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
  function resolve(dir, rel) {
    const parts = dir ? dir.split('/') : [];
    for (const seg of rel.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') parts.pop(); else parts.push(seg);
    }
    return parts.join('/');
  }
  md.forEach((box) => {
    const src = box.querySelector('textarea');
    if (!src) return;
    const repo = box.getAttribute('data-repo');
    const ref = box.getAttribute('data-ref');
    const sha = box.getAttribute('data-sha');
    const dir = box.getAttribute('data-dir') || '';
    const html = window.DOMPurify.sanitize(window.marked.parse(src.value, { gfm: true }), { USE_PROFILES: { html: true } });
    const out = document.createElement('div');
    out.innerHTML = html;
    // Relative links and images point into the repository.
    out.querySelectorAll('a[href]').forEach((a) => {
      const h = a.getAttribute('href');
      if (/^(https?:|mailto:|#)/i.test(h)) { if (/^https?:/i.test(h)) a.rel = 'noopener nofollow'; return; }
      const [pathPart, hash] = h.split('#');
      const p = pathPart.startsWith('/') ? pathPart.slice(1) : resolve(dir, pathPart);
      a.setAttribute('href', `/code/${repo}/blob/${encodeURIComponent(ref)}/${encPath(p)}${hash ? '#' + hash : ''}`);
    });
    out.querySelectorAll('img[src]').forEach((img) => {
      const s = img.getAttribute('src');
      if (/^(https?:|data:)/i.test(s)) return;
      const p = s.startsWith('/') ? s.slice(1) : resolve(dir, s);
      img.setAttribute('src', `/code/${repo}/raw/${sha}/${encPath(p)}`);
      img.loading = 'lazy';
    });
    if (window.hljs) out.querySelectorAll('pre code').forEach((c) => { try { window.hljs.highlightElement(c); } catch { /* ignore */ } });
    box.appendChild(out);
    box.classList.add('rendered');
  });
})();
