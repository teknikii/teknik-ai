'use strict';
// "Teknik for Chrome" or "Teknik for Firefox": whatever this build's manifest says.
try {
  const name = chrome.runtime.getManifest().name;
  document.getElementById('ext-name').textContent = name;
  document.title = `${name} settings`;
} catch { /* not running as an extension (tests) */ }
renderSetup(document.getElementById('setup'));
renderBrowserSetup(document.getElementById('browser-setup'));
