'use strict';
// Plain English (or raw cron) to a 5-field cron, and next run times in the owner's time zone.
const cron = require('../cron');

const DAYS = { sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3, thursday: 4, thu: 4, thur: 4, thurs: 4, friday: 5, fri: 5, saturday: 6, sat: 6 };

function parseTime(s) {
  if (!s) return null;
  s = s.trim().toLowerCase();
  if (s === 'noon') return { h: 12, m: 0 };
  if (s === 'midnight') return { h: 0, m: 0 };
  const m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/);
  if (!m) return null;
  let h = Number(m[1]); const min = Number(m[2] || 0);
  const ap = m[3] ? m[3][0] : null;
  if (ap === 'p' && h < 12) h += 12;
  if (ap === 'a' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return { h, m: min };
}

// Returns {cron, text} or throws with a friendly message.
function toCron(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('say when, for example "every day at 8am"');
  if (/^[\d*,/-]+(\s+[\d*,/-]+){4}$/.test(raw)) { cron.parse(raw); return { cron: raw, text: raw }; }
  const t = raw.toLowerCase().replace(/\s+/g, ' ').replace(/[.]$/, '');
  let m;
  if ((m = t.match(/^every (\d{1,2}) minutes?$/))) { const n = Number(m[1]); if (n < 1 || n > 59) throw new Error('minutes must be 1 to 59'); return { cron: `*/${n} * * * *`, text: raw }; }
  if (/^(every hour|hourly)$/.test(t)) return { cron: '0 * * * *', text: raw };
  if ((m = t.match(/^every (\d{1,2}) hours?$/))) { const n = Number(m[1]); if (n < 1 || n > 23) throw new Error('hours must be 1 to 23'); return { cron: `0 */${n} * * *`, text: raw }; }
  // "<days> at <time>" in either order
  let dayPart = t; let time = null;
  if ((m = t.match(/^at (.+?) (every .+|on .+|weekdays|weekends|daily)$/))) { time = parseTime(m[1]); dayPart = m[2]; if (!time) throw new Error(`could not read the time "${m[1]}"`); }
  else if ((m = t.match(/^(.*?)\s*at (.+)$/))) { dayPart = m[1].trim(); time = parseTime(m[2]); if (!time) throw new Error(`could not read the time "${m[2]}"`); }
  const defaults = { 'every morning': 8, 'every evening': 18, 'every night': 21, 'every afternoon': 14 };
  if (defaults[dayPart] !== undefined) { time = time || { h: defaults[dayPart], m: 0 }; dayPart = 'every day'; }
  time = time || { h: 9, m: 0 };
  let dow = '*';
  if (/^(every day|daily|each day|everyday|)$/.test(dayPart)) dow = '*';
  else if (/^(every )?weekdays?$|^every weekday$|^on weekdays$/.test(dayPart)) dow = '1-5';
  else if (/^(every )?weekends?$|^on weekends$/.test(dayPart)) dow = '0,6';
  else {
    const names = dayPart.replace(/^(every|on)\s+/, '').split(/\s*(?:,|and|&)\s*/).map((x) => x.trim().replace(/s$/, '')).filter(Boolean);
    const nums = names.map((n) => DAYS[n] ?? DAYS[n + 's'] ?? null);
    if (!names.length || nums.some((n) => n === null)) throw new Error(`could not read "${raw}". Try "every day at 8am", "weekdays at 9:30" or "every monday and thursday at 6pm"`);
    dow = [...new Set(nums)].sort((a, b) => a - b).join(',');
  }
  return { cron: `${time.m} ${time.h} * * ${dow}`, text: raw };
}

function validTz(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } }

// Wall-clock parts of a real instant in a time zone, as a fake UTC date.
function wall(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(date).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  return new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second));
}

// Next real instant after `from` when cron (read in tz wall time) matches.
function nextRun(expr, tz = 'UTC', from = new Date()) {
  if (!validTz(tz)) tz = 'UTC';
  const w = cron.next(expr, wall(from, tz));
  if (!w) return null;
  // wall -> real: subtract the zone offset at that moment (two passes settle DST edges)
  let guess = new Date(w.getTime() - (wall(w, tz).getTime() - w.getTime()));
  guess = new Date(w.getTime() - (wall(guess, tz).getTime() - guess.getTime()));
  return guess <= from ? new Date(from.getTime() + 60000) : guess;
}

module.exports = { toCron, nextRun, parseTime, validTz };
