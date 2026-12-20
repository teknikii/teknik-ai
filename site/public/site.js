// teknik.sh: menu toggle, copy buttons, ref picker, download button, setup builder. Plain script, no dependencies.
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

  // Download page: reveal the primary button for this visitor's platform and highlight its card.
  const prim = document.querySelectorAll('.dl-primary');
  if (prim.length) {
    const ua = navigator.userAgent || '';
    const plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    let os = '';
    if (/iPhone|iPad|iPod/.test(ua) || (/Mac/.test(plat) && navigator.maxTouchPoints > 1)) os = 'ios';
    else if (/Android/i.test(ua)) os = 'android';
    else if (/Win/i.test(plat) || /Windows/.test(ua)) os = 'windows';
    else if (/Mac/i.test(plat) || /Mac OS X/.test(ua)) os = 'mac';
    else if (/Linux|X11|CrOS/i.test(plat + ' ' + ua)) os = 'linux';
    prim.forEach((a) => { if (a.dataset.os === os) a.hidden = false; });
    // Highlight the matching card and move it to the front of its row. Without JS every card is shown in order.
    const lead = (card) => {
      if (!card) return;
      card.classList.add('mine');
      const row = card.parentNode;
      if (row && row.firstElementChild && row.firstElementChild !== card) row.insertBefore(card, row.firstElementChild);
    };
    lead(document.querySelector(`.dl-card[data-os="${os}"]`));
    // Browser extension: Firefox gets the Firefox add-on, Chromium browsers the Chrome one, Safari (and every
    // browser on iPhone and iPad, which are Safari underneath) the note that there is no Safari version.
    // Phones other than that get no extension highlight (mobile Chrome has no extensions).
    let browser = '';
    if (os === 'ios') browser = 'safari';
    else if (os !== 'android') {
      if (/Firefox\//.test(ua)) browser = 'firefox';
      else if (/Chrome\/|Chromium\/|Edg\/|OPR\//.test(ua)) browser = 'chrome';
      else if (/Safari\//.test(ua)) browser = 'safari';
    }
    if (browser) lead(document.querySelector(`.dl-card[data-browser="${browser}"]`));
  }

  // Home page setup builder: the questions are plain HTML radios; this writes the matching steps.
  const form = document.getElementById('setup');
  const list = document.getElementById('setup-steps');
  if (form && list) {
    const CHAT = 'https://chat.teknik.sh/';
    // Each step: [bold first sentence, rest, links [[href, label]], optional command]
    const coreSetup = ['Set up Teknik Core on your computer or a server.', 'On a computer it runs inside the Teknik app. On a server, one command installs it with Docker.',
      [['/download#teknik-core', 'Teknik Core for your computer'], ['/docs#server', 'Server guide']], 'curl -fsSL https://teknik.sh/install/self-host.sh | bash'];
    const STEPS = {
      ai: {
        gpu: [['Install Teknik and run Teknik Core on your computer.', 'It finds your GPU and suggests models that fit. Windows, macOS and Linux.', [['/download#teknik-core', 'Get Teknik']]]],
        key: [['Paste your API key into Teknik.', 'Your browser or the app sends it straight to the provider. Any OpenAI-compatible service works, and Anthropic too.', [['/tools/teknik', 'How Teknik connects']]]],
        local: [['Point Teknik at your local server.', 'Ollama listens on port 11434, LM Studio on 1234. In a browser, allow the site in the server\'s CORS setting.', [['/help/local-ai', 'Local model help']], 'http://localhost:11434/v1']],
        shared: [['Enter the Core address and the code you were given.', 'Open that address in a browser, or add it in the desktop or phone app.', [['/docs#apps', 'Connecting apps']]]],
      },
      data: {
        browser: [['Open Teknik in your browser.', 'Chats stay in that browser and nowhere else. Use chat.teknik.sh or any copy you host yourself.', [[CHAT, 'chat.teknik.sh'], ['/download#web-app', 'Install it as an app']]]],
        core: [['Sign in to your Core from each app.', 'History, memory and tools follow you between the web, desktop, phone, Chrome and the terminal.', [['/download', 'Get the apps'], ['/docs#apps', 'Connecting apps']]]],
      },
      bk: {
        file: [['Settings, Backups, Download a backup.', 'It is encrypted with a passphrase you choose. Keep the file wherever you like.', []]],
        webdav: [['Settings, Backups, WebDAV.', 'Add the folder URL and an app password from Nextcloud, your NAS or any WebDAV server.', []]],
        cloud: [['Settings, Backups, Teknik Cloud server.', 'Enter any Teknik Cloud server: cloud.teknik.sh is free, or run your own. Your device encrypts everything first.', [['/cloud', 'About Teknik Cloud'], ['/cloud#run-your-own', 'Run your own']]]],
        none: [['No backups for now.', 'You can turn them on later in Settings, Backups.', []]],
      },
    };
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const empty = list.innerHTML;
    const render = () => {
      const pick = (n) => { const el = form.querySelector(`input[name="${n}"]:checked`); return el ? el.value : ''; };
      const ai = pick('ai'); const data = pick('data'); const bk = pick('bk');
      const out = [];
      if (ai) out.push(...STEPS.ai[ai]);
      // Chats on a Core need a Core, unless Teknik Core is already on this computer or someone else runs it.
      if (data === 'core' && ai !== 'gpu' && ai !== 'shared') out.push(coreSetup);
      if (data) out.push(...STEPS.data[data]);
      if (bk) out.push(...STEPS.bk[bk]);
      if (jump) { jump.textContent = out.length ? (out.length === 1 ? "See your step" : `See your ${out.length} steps`) : ''; jump.hidden = !out.length || planVisible; }
      list.innerHTML = out.length ? out.map(([b, rest, links, cmd]) => `<li><strong>${esc(b)}</strong> ${esc(rest)}${cmd ? `<code>${esc(cmd)}</code>` : ''}${links && links.length ? `<span class="plan-links">${links.map(([h, l]) => `<a href="${esc(h)}">${esc(l)}</a>`).join('')}</span>` : ''}</li>`).join('') : empty;
    };
    // On narrow screens the plan sits under the questions: a sticky link points to it until it is on screen.
    const jump = form.querySelector('.plan-jump');
    let planVisible = false;
    if (jump && 'IntersectionObserver' in window) {
      const io = new IntersectionObserver((es) => { planVisible = es[0].isIntersecting; jump.hidden = planVisible || !jump.textContent; });
      io.observe(form.querySelector('.plan'));
    }
    form.addEventListener('change', render);
    form.addEventListener('submit', (e) => e.preventDefault());
    render();
  }
})();
