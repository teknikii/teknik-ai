'use strict';
// Watchers: poll connected accounts for new mail and upcoming events, decide what is important,
// and wake the Crew (core/crew trigger) or, without a Crew, post into an "Inbox" conversation and push.
const db = require('../db');
const accounts = require('./index');

let crewMod; // guarded: the Crew track provides core/crew with trigger(userId, memberId, event)
function crew() {
  if (crewMod === undefined) { try { crewMod = require('../crew'); } catch { crewMod = null; } }
  return crewMod && typeof crewMod.trigger === 'function' ? crewMod : null;
}

function isImportant(m, watch) {
  const from = (m.from && m.from.address) || '';
  const vip = (watch.vip || []).some((v) => from === v || (v.startsWith('@') && from.endsWith(v)) || (!v.includes('@') && from.endsWith(`@${v}`)));
  if (vip) return { important: true, why: 'from a VIP' };
  if (m.newsletter) return { important: false, why: 'newsletter or mailing list' };
  const hay = `${m.subject || ''} ${m.snippet || ''}`.toLowerCase();
  const kw = (watch.keywords || []).find((k) => hay.includes(k));
  if (kw) return { important: true, why: `mentions "${kw}"` };
  if (!(watch.vip || []).length && !(watch.keywords || []).length) return { important: true, why: 'new mail' };
  return { important: false, why: 'not from a VIP and no keyword' };
}

async function markSeen(accountId, kind, itemId, fired) {
  const r = await db.query('INSERT INTO connector_seen (account_id, kind, item_id, fired) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [accountId, kind, String(itemId).slice(0, 500), fired]);
  return r.rowCount > 0; // false = already seen
}

async function firedLastHour(accountId) {
  const r = await db.query("SELECT count(*)::int AS n FROM connector_seen WHERE account_id = $1 AND fired AND seen_at > now() - interval '1 hour'", [accountId]);
  return r.rows[0].n;
}

// Without a Crew: one "Inbox" conversation per user collects the alerts.
async function inboxPost(userId, text) {
  let c = await db.query("SELECT id FROM conversations WHERE user_id = $1 AND source = 'connectors' ORDER BY created_at LIMIT 1", [userId]);
  if (!c.rowCount) c = await db.query("INSERT INTO conversations (user_id, title, source) VALUES ($1, 'Inbox', 'connectors') RETURNING id", [userId]);
  const id = c.rows[0].id;
  await db.query("INSERT INTO messages (conversation_id, role, content, model) VALUES ($1, 'assistant', $2, 'connectors')", [id, JSON.stringify(text)]);
  await db.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [id]);
  return id;
}

async function fire(row, ev) {
  const watch = { ...accounts.DEFAULT_WATCH, ...(row.watch || {}) };
  const c = crew();
  if (c) {
    try { await c.trigger(row.user_id, watch.crew_member_id || null, ev); return { via: 'crew' }; } catch (e) { console.error('[watchers] crew trigger', e.message); }
  }
  const convId = await inboxPost(row.user_id, ev.summary);
  try { await require('../push').notify(row.user_id, { title: ev.title || 'Teknik', body: ev.summary, url: `/c/${convId}`, tag: `${ev.type}:${row.id}` }); } catch (e) { console.error('[watchers] push', e.message); }
  return { via: 'inbox', conversation_id: convId };
}

const who = (a) => (a ? (a.name || a.address) : 'someone');

// One check of one account. Returns a short report (also used by "Check now").
async function checkAccount(row) {
  const watch = { ...accounts.DEFAULT_WATCH, ...(row.watch || {}) };
  const caps = accounts.capabilities(row);
  const d = accounts.driver(row);
  const report = { mail_new: 0, mail_fired: 0, events_fired: 0, skipped_rate: 0, baseline: false };
  let state = { ...(row.state || {}) };
  let budget = Math.max(0, watch.max_per_hour - await firedLastHour(row.id));

  if (caps.includes('mail')) {
    let items = []; let baseline = false;
    if (row.provider === 'imap') {
      const r = await d.mail.newSince(row, state.mail || {});
      items = r.items; baseline = !!r.baseline; state = { ...state, mail: r.state };
    } else {
      items = await d.mail.recent(row, 15);
      if (!state.mail_baseline) { baseline = true; state = { ...state, mail_baseline: new Date().toISOString() }; }
    }
    report.baseline = baseline;
    for (const m of items.slice().reverse()) {
      const key = m.message_id || m.id;
      if (baseline) { await markSeen(row.id, 'mail', key, false); continue; }
      const imp = isImportant(m, watch);
      const want = watch.notify === 'all' || (watch.notify === 'important' && imp.important);
      const fresh = await markSeen(row.id, 'mail', key, false);
      if (!fresh) continue;
      report.mail_new++;
      if (!want) continue;
      if (budget <= 0) { report.skipped_rate++; continue; }
      budget--;
      await db.query('UPDATE connector_seen SET fired = true WHERE account_id = $1 AND kind = $2 AND item_id = $3', [row.id, 'mail', String(key).slice(0, 500)]);
      await fire(row, {
        type: 'mail.new', title: `New email for ${row.email}`,
        summary: `New email from ${who(m.from)}: "${m.subject || '(no subject)'}" (${imp.why}).`,
        data: { account_id: Number(row.id), account: row.email, id: m.id, from: m.from, subject: m.subject, date: m.date, snippet: m.snippet, why: imp.why },
      });
      report.mail_fired++;
    }
  }

  if (caps.includes('calendar') && watch.events_ahead_min > 0) {
    const now = new Date();
    const until = new Date(now.getTime() + watch.events_ahead_min * 60000);
    const evs = await d.cal.list(row, now, until);
    for (const e of evs) {
      // some servers ignore the time range, so check it here too
      if (e.all_day || !e.start || new Date(e.start) < now || new Date(e.start) > until) continue;
      const fresh = await markSeen(row.id, 'event', `${e.id}@${e.start}`, false);
      if (!fresh) continue;
      if (watch.notify === 'none') continue;
      if (budget <= 0) { report.skipped_rate++; continue; }
      budget--;
      await db.query('UPDATE connector_seen SET fired = true WHERE account_id = $1 AND kind = $2 AND item_id = $3', [row.id, 'event', `${e.id}@${e.start}`]);
      const mins = Math.max(0, Math.round((new Date(e.start) - now) / 60000));
      await fire(row, {
        type: 'event.soon', title: `Starting in ${mins} min`,
        summary: `"${e.title}" starts in ${mins} minutes${e.location ? ` at ${e.location}` : ''}.`,
        data: { account_id: Number(row.id), account: row.email, id: e.id, title: e.title, start: e.start, end: e.end, location: e.location, attendees: (e.attendees || []).length },
      });
      report.events_fired++;
    }
  }
  return { report, state };
}

// Run a check and record status / backoff on the row.
async function runCheck(row) {
  const watch = { ...accounts.DEFAULT_WATCH, ...(row.watch || {}) };
  try {
    const { report, state } = await checkAccount(row);
    await db.query(
      `UPDATE connector_accounts SET state = $2, status = 'ok', last_error = NULL, fail_count = 0, last_checked_at = now(),
         next_check_at = now() + make_interval(mins => $3) WHERE id = $1`, [row.id, state, watch.interval_min]);
    return { ok: true, ...report };
  } catch (e) {
    const fails = (row.fail_count || 0) + 1;
    const backoff = Math.min(watch.interval_min * 2 ** Math.min(fails, 6), 60); // up to an hour
    await db.query(
      `UPDATE connector_accounts SET status = $2, last_error = $3, fail_count = $4, last_checked_at = now(),
         next_check_at = now() + make_interval(mins => $5) WHERE id = $1`,
      [row.id, e.reconnect ? 'reconnect' : 'error', String(e.message).slice(0, 500), fails, backoff]);
    return { ok: false, error: e.message };
  }
}

const running = new Set();
async function tick() {
  const due = await db.query(
    "SELECT * FROM connector_accounts WHERE (watch->>'enabled')::boolean IS TRUE AND (next_check_at IS NULL OR next_check_at <= now()) ORDER BY next_check_at NULLS FIRST LIMIT 20");
  for (const row of due.rows) {
    if (running.has(row.id)) continue;
    running.add(row.id);
    runCheck(row).catch((e) => console.error('[watchers]', e.message)).finally(() => running.delete(row.id));
  }
}

let timer = null;
function start() { if (timer) return; timer = setInterval(() => tick().catch((e) => console.error('[watchers] tick', e.message)), 60000); timer.unref(); setTimeout(() => tick().catch(() => {}), 5000).unref(); }
function stop() { clearInterval(timer); timer = null; }

module.exports = { start, stop, tick, runCheck, checkAccount, isImportant, inboxPost, _setCrew: (m) => { crewMod = m; } }; // tests: object = fake Crew, null = no Crew, undefined = load core/crew again
