// Turns the Chrome MV3 manifest into a Firefox MV3 manifest. Prints the result.
//   node bin/firefox-manifest.mjs extension/manifest.json
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const m = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const out = { ...m };
out.name = 'Teknik for Firefox';
out.description = m.description;
delete out.minimum_chrome_version;
// Firefox runs MV3 background code as event pages, not service workers: no importScripts there, so the libraries the
// service worker imports (BG_LIBS in background.js) are listed first, in the same order.
const bg = readFileSync(join(dirname(process.argv[2]), m.background.service_worker), 'utf8');
const libs = bg.match(/const BG_LIBS = \[([^\]]*)\]/);
out.background = { scripts: [...(libs ? [...libs[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : []), m.background.service_worker] };
// No sidePanel API: the same page becomes the Firefox sidebar.
delete out.side_panel;
out.sidebar_action = {
  default_panel: m.side_panel.default_path,
  default_title: 'Teknik',
  default_icon: m.action.default_icon,
  open_at_install: false,
};
// No sidePanel, no chrome.debugger (lib/driver-page.js drives pages instead) and no tab groups API to rely on.
const CHROME_ONLY = ['sidePanel', 'debugger', 'tabGroups'];
out.permissions = m.permissions.filter((p) => !CHROME_ONLY.includes(p));
out.browser_specific_settings = {
  gecko: {
    id: 'teknik@teknik.sh',
    // 128 ESR: MV3 sidebar_action, scripting, storage.session and promise-based chrome.* all present.
    strict_min_version: '128.0',
    // Nothing is sent to Teknik: page text and screenshots go only to the AI server the user configures.
    data_collection_permissions: { required: ['none'] },
  },
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
