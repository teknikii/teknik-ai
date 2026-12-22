// Reads what desktop/scripts/android-smoke.sh saved and writes it as GitHub annotations (short, a few per scenario,
// so they stay under the per-step limit and are readable from the public API without signing in).
//   node android-smoke-report.mjs <out dir> <scenario> [--logs]   annotations for one scenario
//   node android-smoke-report.mjs <out dir> --assert               fails unless every scenario drew the app
//   node android-smoke-report.mjs <out dir> --check                the same, quiet (exit code only)
// A scenario passes when the app process runs, its WebView shows page content (text in the accessibility tree) and
// the screen below the status bar is not mostly pure black. core-ready (Teknik Core on the phone) also needs the
// runtime's "state: ready" and the page on Teknik Core's own address, signed in (android-smoke-page.mjs).
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const SCENARIOS = ['dark-cold', 'light-live', 'unfolded-live', 'folded-live', 'light-cold', 'unfolded-cold', 'core-ready'];
export const CORE_SCENARIO = 'core-ready';
const MIN_TEXT = 3; // a page with content shows at least this many text nodes inside the WebView
const MAX_BLACK = 0.5;

const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A');
const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');

export function shot(text) {
  const o = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) o[line.slice(0, i)] = line.slice(i + 1);
  }
  return o;
}

// The WebView in a uiautomator dump and the text its page exposes.
export function webviewText(xml) {
  const at = xml.search(/class="android\.webkit\.WebView"/);
  if (at < 0) return { webview: false, texts: [] };
  const rest = xml.slice(at);
  const texts = [];
  for (const m of rest.matchAll(/\b(?:text|content-desc)="([^"]+)"/g)) {
    const t = m[1].trim();
    if (t && !texts.includes(t)) texts.push(t);
  }
  return { webview: true, texts };
}

export function judge(dir) {
  const s = shot(read(join(dir, 'shot.txt')));
  const ui = webviewText(read(join(dir, 'ui.xml')));
  const pid = (read(join(dir, 'pid.txt')).match(/pid: (\S+)/) || [])[1] || 'none';
  const black = Number(s.black_below_status ?? 1);
  const problems = [];
  if (pid === 'none') problems.push('the app is not running');
  if (!ui.webview) problems.push('no WebView in the view tree');
  else if (ui.texts.length < MIN_TEXT) problems.push(`the WebView shows ${ui.texts.length} text nodes (want ${MIN_TEXT}+)`);
  if (!(black < MAX_BLACK)) problems.push(`${Math.round(black * 100)}% of the screen below the status bar is pure black`);
  if (dir.endsWith(CORE_SCENARIO)) problems.push(...coreProblems(dir));
  return { ok: problems.length === 0, problems, shot: s, ui, pid };
}

// Teknik Core on the phone: the runtime said ready, and the page is Teknik Core's own, signed in.
export function coreProblems(dir) {
  const problems = [];
  const st = read(join(dir, 'core-state.txt')).trim();
  if (!/^state: ready\b/.test(st)) problems.push(`Teknik Core did not get ready (${st || 'no state saved'})`);
  let page = null; try { page = JSON.parse(read(join(dir, 'page.json')) || 'null'); } catch { page = null; }
  if (!page) problems.push('the page could not be read through DevTools');
  else if (!page.ok) {
    if (page.error) problems.push(`page: ${page.error}`);
    else if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(page.url || '')) {
      problems.push(`the page is ${page.url || 'unknown'}, not Teknik Core on this phone`);
      problems.push(...appProblems(page.app));
    } else problems.push(`Teknik Core's page is not signed in (/api/me answered ${page.me})`);
  }
  return problems;
}

// Why the app's own page did not move (android-smoke-page.mjs appProbe): where opening Teknik Core stopped, and
// whether the WebView may reach the runtime's control address at all.
export function appProblems(app) {
  if (!app) return [];
  if (app.error) return [`the app's page could not be asked how far it got (${app.error})`];
  const out = [];
  const steps = Array.isArray(app.steps) ? app.steps : [];
  if (!app.channel) out.push('the app\'s page has no teknikCore channel (CoreBridge.kt did not offer it)');
  else if (!steps.length) out.push('the page never started opening Teknik Core (no steps: the smoke "hello" did not reach it)');
  else out.push(`last step: ${steps[steps.length - 1]}`);
  if (typeof app.reach === 'string') out.push(`the page cannot reach the control address: ${app.reach}`);
  else if (app.reach == null) out.push('the control address was not in the log, so the page could not be checked against it');
  return out;
}

function viewsOf(top) {
  // The app's own view tree from dumpsys activity top (it lists every visible activity): class, flags and bounds.
  const mine = top.indexOf('ACTIVITY sh.teknik.app/');
  if (mine < 0) return 'sh.teknik.app is not among the top activities';
  const part = top.slice(mine);
  const at = part.indexOf('View Hierarchy:');
  if (at < 0) return 'no view hierarchy';
  return part.slice(at).split('\n').slice(1, 30).map((l) => l.replace(/\s+$/, '').replace(/^\s{0,6}/, '')).filter(Boolean).join('\n');
}

function note(kind, title, msg) {
  console.log(`::${kind} title=${escProp(title)}::${esc(String(msg).slice(0, 3800))}`);
}

const [outDir, which, flag] = process.argv.slice(2);
if (outDir && which === '--check') {
  // Quiet: exit 0 when every scenario drew the app, else 1 (the workflow decides on a second pass with it).
  process.exit(SCENARIOS.every((sc) => judge(join(outDir, sc)).ok) ? 0 : 1);
} else if (outDir && which === '--assert') {
  const failed = [];
  for (const sc of SCENARIOS) {
    const r = judge(join(outDir, sc));
    console.log(`${sc}: ${r.ok ? 'ok' : r.problems.join('; ')}`);
    if (!r.ok) failed.push(sc);
  }
  if (failed.length) {
    note('error', 'Android smoke test', `the app did not draw in: ${failed.join(', ')}`);
    process.exit(1);
  }
  note('notice', 'Android smoke test', `the app drew its page in every scenario: ${SCENARIOS.join(', ')}`);
} else if (outDir && which) {
  const dir = join(outDir, which);
  if (!existsSync(dir)) { note('error', `smoke ${which}`, 'no evidence saved'); process.exit(0); }
  const r = judge(dir);
  const s = r.shot;
  note(r.ok ? 'notice' : 'error', `smoke ${which}: ${r.ok ? 'draws' : 'BROKEN'}`,
    `${r.problems.join('; ') || 'ok'}\npid ${r.pid}; screen ${s.size}; black ${s.black} (below status bar ${s.black_below_status}); app dark bg ${s.app_dark_bg}; app light bg ${s.app_light_bg}; ${s.distinct_colours} colours; top ${s.top}${s.error ? '; ' + s.error : ''}; display ${s.display}; screens: ${s.screens}\nuiautomator: ${read(join(dir, 'ui-dump.txt')).trim().slice(0, 300)}\nWebView: ${r.ui.webview}; texts (${r.ui.texts.length}): ${r.ui.texts.slice(0, 15).join(' | ')}`);
  note('notice', `smoke ${which}: views`, viewsOf(read(join(dir, 'top.txt'))));
  if (which === CORE_SCENARIO) {
    note('notice', 'smoke core-ready: Teknik Core', [read(join(dir, 'core-state.txt')).trim(), `page: ${read(join(dir, 'page.json')).trim()}`,
      `processes:\n${read(join(dir, 'core-processes.txt')).trim()}`, `service:\n${read(join(dir, 'service.txt')).trim()}`].join('\n'));
    const core = read(join(dir, 'core-log.txt')).split('\n').filter(Boolean).slice(-60).join('\n');
    if (core) note(r.ok ? 'notice' : 'warning', 'smoke core-ready: Teknik Core log', core.slice(-3500));
    if (!r.ok) {
      // The page's own steps (CoreBridge.kt "page: ..."), the runtime's errors (main.js "teknik: ..." on a phone)
      // and the WebView's console: each failure path names itself here.
      let page = null; try { page = JSON.parse(read(join(dir, 'page.json')) || 'null'); } catch { page = null; }
      const steps = page && page.app && Array.isArray(page.app.steps) ? page.app.steps : [];
      if (steps.length) note('error', 'smoke core-ready: page steps', steps.join('\n'));
      const runtime = core.split('\n').filter((l) => /teknik: (error|.*failed|.*could not|.*not started)/i.test(l));
      if (runtime.length) note('error', 'smoke core-ready: runtime errors', runtime.slice(-20).join('\n'));
      const consoleLines = read(join(dir, 'console.txt')).split('\n').filter(Boolean);
      if (consoleLines.length) note('warning', 'smoke core-ready: page console', consoleLines.slice(-30).join('\n').slice(-3500));
    }
  }
  const exit = read(join(dir, 'exit.txt')).trim();
  if (!r.ok && exit) note('warning', `smoke ${which}: how the app last ended`, exit.slice(0, 3000));
  const anr = read(join(dir, 'anr.txt')).trim();
  if (anr) note('warning', `smoke ${which}: slow start`, `the log has an "isn't responding" report for the app (common on a slow emulator; check on a phone if it repeats): ${anr.slice(0, 600)}`);
  if (flag === '--logs') {
    const log = read(join(dir, 'log.txt')).split('\n').filter(Boolean);
    const seen = new Set();
    const lines = log.filter((l) => { const k = l.replace(/^\S+\(\s*\d+\)/, ''); if (seen.has(k)) return false; seen.add(k); return true; });
    const important = lines.filter((l) => /^[EF]\/|AndroidRuntime|FATAL|panick|Console|Uncaught|Error|error/.test(l));
    const rest = lines.filter((l) => !important.includes(l));
    const ordered = [...important, ...rest];
    for (let i = 0, n = 0; i < ordered.length && n < 6; n++) {
      let chunk = '';
      while (i < ordered.length && chunk.length + ordered[i].length < 3500) chunk += ordered[i++].slice(0, 400) + '\n';
      if (!chunk) chunk = ordered[i++].slice(0, 3500);
      note(n === 0 && important.length ? 'warning' : 'notice', `smoke ${which}: log ${n + 1} (${lines.length} lines, ${important.length} errors first)`, chunk);
    }
  }
  if (which === SCENARIOS[0]) {
    const info = read(join(outDir, 'android.txt'));
    if (info) note('notice', 'emulator', info);
    const files = existsSync(outDir) ? readdirSync(outDir).filter((f) => f.startsWith('start-')) : [];
    note('notice', 'am start', files.map((f) => `${f}: ${read(join(outDir, f)).trim()}`).join('\n'));
  }
}
