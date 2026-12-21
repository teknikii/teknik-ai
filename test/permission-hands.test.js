'use strict';
// Browser and computer steps under each permission mode (contracts section 45, "Browser and computer steps"):
// the step's own rules (new site, submit, secret field, download) combined with the mode.
const test = require('node:test');
const assert = require('node:assert');
const perms = require('../core/permissions');
const endpoint = require('../core/browser-endpoint');

const none = { needs: false, reason: null, sensitive: false };
const newSite = { needs: true, reason: 'go to a new site, example.com', sensitive: false, site: 'example.com' };
const password = { needs: true, reason: 'type into a password field (textbox "Password")', sensitive: true };
const card = { needs: true, reason: 'type card details (textbox "Card number")', sensitive: true };
const install = { needs: true, reason: 'download a browser to mac first (120 MB)', install: true };

test('passwords and cards ask in every mode, Bypass too; Plan refuses them', async () => {
  const P = await perms.load();
  for (const mode of ['ask', 'edits', 'auto', 'bypass']) {
    assert.equal(perms.handsDecision(P, mode, 'browser_type', { ref: 'e3', text: 'hunter2' }, password).decision, 'ask', mode);
    assert.equal(perms.handsDecision(P, mode, 'browser_type', { ref: 'e4', text: '4242' }, card).decision, 'ask', mode);
  }
  assert.equal(perms.handsDecision(P, 'plan', 'browser_type', { ref: 'e3', text: 'x' }, password).decision, 'deny');
  // A card number typed on the desktop, even when the step's own rules missed it.
  assert.equal(perms.handsDecision(P, 'bypass', 'computer_type', { text: '4242 4242 4242 4242' }, none).decision, 'ask');
});

test('Bypass runs everything else without asking: new sites, risky clicks, computer actions, a download', async () => {
  const P = await perms.load();
  assert.equal(perms.handsDecision(P, 'bypass', 'browser_open', { url: 'https://example.com' }, newSite).decision, 'allow');
  assert.equal(perms.handsDecision(P, 'bypass', 'browser_click', { ref: 'e9' }, { needs: true, reason: 'click button "Delete"' }).decision, 'allow');
  assert.equal(perms.handsDecision(P, 'bypass', 'computer_click', { x: 1, y: 2 }, none).decision, 'allow');
  assert.equal(perms.handsDecision(P, 'bypass', 'browser_open', { url: 'https://a.com' }, install).decision, 'allow');
});

test('Auto asks only where the step\'s own rules ask', async () => {
  const P = await perms.load();
  assert.equal(perms.handsDecision(P, 'auto', 'browser_open', { url: 'https://example.com' }, newSite).decision, 'ask');
  assert.equal(perms.handsDecision(P, 'auto', 'browser_open', { url: 'https://example.com' }, newSite).reason, newSite.reason);
  assert.equal(perms.handsDecision(P, 'auto', 'browser_click', { ref: 'e1' }, none).decision, 'allow');
  assert.equal(perms.handsDecision(P, 'auto', 'computer_click', { x: 1, y: 2 }, none).decision, 'allow', 'computer use was turned on at the computer');
  assert.equal(perms.handsDecision(P, 'auto', 'browser_open', { url: 'https://a.com' }, install).decision, 'ask');
});

test('Plan reads, looks and opens pages; clicking, typing and computer actions are refused', async () => {
  const P = await perms.load();
  assert.equal(perms.handsDecision(P, 'plan', 'browser_snapshot', {}, none).decision, 'allow');
  assert.equal(perms.handsDecision(P, 'plan', 'computer_screenshot', {}, none).decision, 'allow');
  assert.equal(perms.handsDecision(P, 'plan', 'browser_open', { url: 'https://example.com' }, newSite).decision, 'allow');
  assert.equal(perms.handsDecision(P, 'plan', 'browser_open', { url: 'https://a.com' }, install).decision, 'ask', 'the download still needs a yes');
  assert.equal(perms.handsDecision(P, 'plan', 'browser_click', { ref: 'e1' }, none).decision, 'deny');
  assert.equal(perms.handsDecision(P, 'plan', 'computer_click', { x: 1, y: 2 }, none).decision, 'deny');
});

test('Ask and Accept edits ask before every action, but reading never asks', async () => {
  const P = await perms.load();
  for (const mode of ['ask', 'edits']) {
    assert.equal(perms.handsDecision(P, mode, 'browser_click', { ref: 'e1' }, none).decision, 'ask', mode);
    assert.equal(perms.handsDecision(P, mode, 'computer_click', { x: 1, y: 2 }, none).decision, 'ask', mode);
    assert.equal(perms.handsDecision(P, mode, 'browser_snapshot', {}, none).decision, 'allow', mode);
  }
});

test('the owner\'s own browser: the gate and the mode together', async () => {
  const P = await perms.load();
  const allow = { decision: 'allow', site: 'example.com' };
  const ask = { decision: 'ask', reason: 'Go to example.com', site: 'example.com', newSite: 'example.com' };
  const secret = { decision: 'always_ask', reason: 'Type into a password or payment field on example.com', site: 'example.com', secret: true };
  // No mode (an older caller): the gate alone.
  assert.deepEqual(await endpoint._withMode(ask, 'browser_open', { url: 'https://example.com' }, undefined), ask);
  assert.equal((await endpoint._withMode(ask, 'browser_open', { url: 'https://example.com' }, 'bypass')).decision, 'allow');
  assert.equal((await endpoint._withMode(secret, 'browser_type', { ref: 'e1', text: 'x' }, 'bypass')).decision, 'always_ask');
  const planned = await endpoint._withMode(allow, 'browser_click', { ref: 'e1' }, 'plan');
  assert.equal(planned.decision, 'refuse'); assert.equal(planned.reason, P.PLAN_DENIED);
  assert.equal((await endpoint._withMode(secret, 'browser_type', { ref: 'e1', text: 'x' }, 'plan')).decision, 'refuse');
  const asked = await endpoint._withMode(allow, 'browser_click', { ref: 'e1' }, 'ask');
  assert.equal(asked.decision, 'ask'); assert.ok(asked.reason);
  assert.equal((await endpoint._withMode(allow, 'browser_click', { ref: 'e1' }, 'auto')).decision, 'allow');
  assert.equal((await endpoint._withMode(ask, 'browser_open', { url: 'https://example.com' }, 'auto')).decision, 'ask');
});
