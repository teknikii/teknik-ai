// teknik.sh: menu toggle, copy buttons, ref picker. Plain script, no dependencies.
(function () {
  const btn = document.querySelector('.menu-btn');
  const nav = document.getElementById('site-nav');
  if (btn && nav) {
    btn.addEventListener('click', () => {
      const open = nav.classList.toggle('open');
      btn.setAttribute('aria-expanded', String(open));
    });
  }

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('.copy');
    if (!b) return;
    let text = b.getAttribute('data-copy');
    if (b.hasAttribute('data-copy-from')) {
      const el = document.querySelector('.code-view code, .markdown textarea');
      text = el ? (el.tagName === 'TEXTAREA' ? el.value : el.textContent) : '';
    }
    if (text == null) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch { /* ignore */ }
      ta.remove();
    }
    const label = b.querySelector('span');
    const old = label ? label.textContent : null;
    b.classList.add('done'); if (label) label.textContent = 'Copied';
    setTimeout(() => { b.classList.remove('done'); if (label) label.textContent = old; }, 1400);
  });

  document.querySelectorAll('select[data-ref-nav]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const base = sel.getAttribute('data-ref-nav');
      const p = sel.getAttribute('data-ref-path');
      const ref = sel.value.split('/').map(encodeURIComponent).join('/');
      location.href = base + ref + (p ? '/' + p : '');
    });
  });
})();
