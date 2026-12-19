// Composes store images at exact pixel sizes from the raw captures. Logomark only, teal on dark.
const fs = require('fs'); const path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const RAW = process.env.RAW_DIR || path.join(__dirname, 'raw'); const OUT = path.join(__dirname, '..', 'chrome');
const b64 = (f) => 'data:image/png;base64,' + fs.readFileSync(path.join(RAW, f)).toString('base64');
const logo = 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(__dirname, '..', '..', 'brand', 'teknik-logo.svg')).toString('base64');
const CSS = `*{box-sizing:border-box}body{margin:0;font-family:'Noto Sans','DejaVu Sans',sans-serif;color:#eef3f3;background:radial-gradient(1100px 600px at 90% -10%,#143029 0%,#0b0e0f 60%);overflow:hidden}
.mark{display:inline-block;aspect-ratio:129.9/111.6;background:#4fc3ad;-webkit-mask:url(${logo}) center/contain no-repeat;mask:url(${logo}) center/contain no-repeat}
h1{margin:0;font-weight:800;letter-spacing:-.02em}p{margin:0;color:#9fb0b2}
.win{position:absolute;border-radius:16px;overflow:hidden;background:#fbfaf7;box-shadow:0 30px 80px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.08)}
.bar{height:38px;background:#1d2326;display:flex;align-items:center;gap:8px;padding:0 14px}.dot{width:11px;height:11px;border-radius:50%;background:#3a4246}
.url{margin-left:14px;flex:1;height:24px;border-radius:12px;background:#11161a;color:#8a9799;font-size:12px;line-height:24px;padding-left:12px}
.content{position:absolute;top:38px;left:0;right:0;bottom:0;display:flex}.page{flex:1;background-size:cover;background-position:top left}
.panel{border-left:1px solid #232b2f;background:#0b0e0f}.panel img{display:block;height:100%}`;
function slide(head, sub, panel, url = 'example.com/planning-a-vegetable-garden') {
  return `<html><head><style>${CSS}</style></head><body style="width:1280px;height:800px">
  <div style="position:absolute;left:64px;top:44px;display:flex;align-items:center;gap:14px"><span class="mark" style="width:40px"></span><span style="font-weight:700;font-size:22px">Teknik for Chrome</span></div>
  <h1 style="position:absolute;left:64px;top:96px;font-size:44px">${head}</h1>
  <p style="position:absolute;left:64px;top:156px;font-size:21px;max-width:1100px">${sub}</p>
  <div class="win" style="left:64px;top:214px;width:1152px;height:560px"><div class="bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="url">${url}</span></div>
  <div class="content"><div class="page" style="background-image:url(${b64('article.png')})"></div><div class="panel" style="height:522px"><img src="${panel}"></div></div></div></body></html>`;
}
const slides = [
  ['1-page.png', 'Ask about the page you are on', 'One click adds the page to your question. Teknik answers in a side panel, next to what you are reading.', b64('page.png')],
  ['2-explain.png', 'Explain anything in plain words', 'Ask follow-ups, rewrite, translate or explain. Answers stream in with formatting and code blocks.', b64('explain.png')],
  ['3-screenshot.png', 'Show it a screenshot', 'Send what is on screen to a vision model you choose, and ask what it sees.', b64('shot.png')],
  ['4-approval.png', 'Nothing runs without your OK', 'Connected to your Teknik Core, the AI can use tools. Anything that acts waits for Allow or Deny.', b64('approval.png')],
];
(async () => {
  const br = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', args: ['--no-sandbox'] });
  const shoot = async (html, w, h, file) => { const p = await (await br.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 })).newPage(); await p.setContent(html); await p.waitForTimeout(200); await p.screenshot({ path: path.join(OUT, file), clip: { x: 0, y: 0, width: w, height: h } }); await p.context().close(); };
  for (const [f, h, s, img] of slides) await shoot(slide(h, s, img), 1280, 800, 'screenshot-' + f);
  // 5: settings page (your Core or your own AI)
  await shoot(`<html><head><style>${CSS}</style></head><body style="width:1280px;height:800px">
  <div style="position:absolute;left:64px;top:44px;display:flex;align-items:center;gap:14px"><span class="mark" style="width:40px"></span><span style="font-weight:700;font-size:22px">Teknik for Chrome</span></div>
  <h1 style="position:absolute;left:64px;top:96px;font-size:44px">Your Core, or your own AI</h1>
  <p style="position:absolute;left:64px;top:156px;font-size:21px;max-width:1100px">Connect to a Teknik Core you run, or use your own key or local model. Settings stay in your browser.</p>
  <div class="win" style="left:256px;top:214px;width:768px;height:560px;background:#0b0e0f"><div class="bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="url">Teknik for Chrome: settings</span></div>
  <img src="${b64('options.png')}" style="position:absolute;top:38px;left:0;width:768px"></div></body></html>`, 1280, 800, 'screenshot-5-settings.png');
  // promo tile 440x280
  await shoot(`<html><head><style>${CSS}</style></head><body style="width:440px;height:280px">
  <div style="position:absolute;left:36px;top:46px"><span class="mark" style="width:66px"></span></div>
  <h1 style="position:absolute;left:36px;top:132px;font-size:34px">Teknik for Chrome</h1>
  <p style="position:absolute;left:36px;top:184px;font-size:18px;color:#a9b8ba">Your own AI in a side panel</p></body></html>`, 440, 280, 'promo-small-440x280.png');
  // marquee 1400x560
  await shoot(`<html><head><style>${CSS}</style></head><body style="width:1400px;height:560px">
  <div style="position:absolute;left:96px;top:150px"><span class="mark" style="width:84px"></span></div>
  <h1 style="position:absolute;left:96px;top:262px;font-size:62px">Teknik for Chrome</h1>
  <p style="position:absolute;left:96px;top:350px;font-size:26px;max-width:620px">Ask about any page with your own AI. Open source, no tracking.</p>
  <div class="win" style="left:820px;top:60px;width:420px;height:560px;background:#0b0e0f"><img src="${b64('page.png')}" style="width:420px"></div></body></html>`, 1400, 560, 'marquee-1400x560.png');
  await br.close();
})();
