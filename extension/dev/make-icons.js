// Renders dev/icon.svg to icons/icon{16,32,48,128}.png with headless Chromium.
// node extension/dev/make-icons.js   (needs puppeteer-core; uses /usr/lib/chromium/chromium)
'use strict';
const fs = require('fs');
const path = require('path');
const puppeteer = require(process.env.PUPPETEER_CORE || '/srv/apps/luna/node_modules/puppeteer-core');
(async () => {
  const svg = fs.readFileSync(path.join(__dirname, 'icon.svg'), 'utf8');
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/usr/lib/chromium/chromium', headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  for (const size of [16, 32, 48, 128]) {
    await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
    await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
    await page.screenshot({ path: path.join(__dirname, '..', 'icons', `icon${size}.png`), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  }
  await browser.close();
  console.log('icons written');
})().catch((e) => { console.error(e); process.exit(1); });
