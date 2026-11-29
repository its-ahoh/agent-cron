// Time maths: durations ("30m"), clock times ("09:00"), and 5-field cron, in local time or a named time zone.

const UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

export function parseDuration(text) {
  const s = String(text).trim().toLowerCase();
  if (!/^(\d+(\.\d+)?[smhdw])+$/.test(s)) {
    throw new Error(`bad duration "${text}" (use e.g. 90s, 30m, 2h, 1d, 1h30m)`);
  }
  let ms = 0;
  for (const [, n, unit] of s.matchAll(/(\d+(?:\.\d+)?)([smhdw])/g)) ms += Number(n) * UNITS[unit];
  return Math.round(ms);
}

export function formatDuration(ms) {
  for (const [unit, size] of [['d', UNITS.d], ['h', UNITS.h], ['m', UNITS.m]]) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${Math.round(ms / 1000)}s`;
}

// A zone turns an instant into "wall clock" time and back. Wall time is held as if it were UTC, so
// the UTC getters of a Date read the clock on the wall in that zone. No zone name = this machine's zone.
const zoneFormats = new Map();

export function checkZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new Error(`unknown time zone "${tz}" (use a name like Asia/Shanghai or America/New_York)`);
  }
  return tz;
}

function zone(tz) {
  if (!tz) {
    return {
      toWall(ms) {
        const d = new Date(ms);
        return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());
      },
      fromWall(wall) {
        const w = new Date(wall);
        return new Date(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate(), w.getUTCHours(), w.getUTCMinutes(), w.getUTCSeconds()).getTime();
      },
    };
  }
  let format = zoneFormats.get(tz);
  if (!format) {
    checkZone(tz);
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    zoneFormats.set(tz, format);
  }
  const toWall = (ms) => {
    const p = {};
    for (const { type, value } of format.formatToParts(new Date(ms))) p[type] = Number(value);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };
  return {
    toWall,
    // Guess with the offset at the wall time, then correct once: enough for any real zone.
    fromWall(wall) {
      const guess = wall - (toWall(wall) - wall);
      const at = wall - (toWall(guess) - guess);
      // A wall time skipped by a clock change exists at neither; take the later one, which is the
      // same moment the old clock would have shown it (02:30 becomes 03:30 on the new clock).
      return toWall(at) === wall ? at : Math.max(at, guess);
    },
  };
}

// "HH:MM" means the next time the clock shows that (in `tz`, or here); anything else is parsed as a date.
export function parseAt(text, now = Date.now(), tz = null) {
  const clock = /^(\d{1,2}):(\d{2})$/.exec(String(text).trim());
  if (clock) {
    const [h, m] = [Number(clock[1]), Number(clock[2])];
    if (h > 23 || m > 59) throw new Error(`bad time "${text}"`);
    const z = zone(tz);
    const wall = new Date(z.toWall(now));
    wall.setUTCHours(h, m, 0, 0);
    let at = z.fromWall(wall.getTime());
    if (at <= now) {
      wall.setUTCDate(wall.getUTCDate() + 1);
      at = z.fromWall(wall.getTime());
    }
    return at;
  }
  if (tz) throw new Error('with --tz, give --at as HH:MM');
  const t = new Date(text).getTime();
  if (Number.isNaN(t)) throw new Error(`bad time "${text}" (use HH:MM or 2026-11-23T09:00)`);
  return t;
}

const CRON_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function parseField(text, lo, hi) {
  const set = new Set();
  for (const part of text.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`bad cron field "${text}"`);
    let [a, b] = m[1] === '*' ? [lo, hi] : m[1].split('-').map(Number);
    if (b === undefined) b = m[2] ? hi : a;
    const step = m[2] ? Number(m[2]) : 1;
    if (a < lo || b > hi || a > b || step < 1) throw new Error(`bad cron field "${text}"`);
    for (let v = a; v <= b; v += step) set.add(v);
  }
  return set;
}

export function parseCron(expr) {
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`bad cron "${expr}" (need 5 fields: min hour day month weekday)`);
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, ...CRON_RANGES[i]));
  if (dow.delete(7)) dow.add(0);
  return { minute, hour, dom, month, dow, domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}

// `d` holds wall time, so read it with the UTC getters.
function dayMatches(c, d) {
  const domOk = c.dom.has(d.getUTCDate());
  const dowOk = c.dow.has(d.getUTCDay());
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk; // classic cron: both restricted means either
}

// First matching minute strictly after `after`, read on the clock of `tz` (or of this machine).
export function nextCron(expr, after = Date.now(), tz = null) {
  const c = parseCron(expr);
  const z = zone(tz);
  const d = new Date(z.toWall(after));
  d.setUTCSeconds(0, 0);
  d.setUTCMinutes(d.getUTCMinutes() + 1);
  for (let days = 0; days < 366 * 5; days++) {
    if (!c.month.has(d.getUTCMonth() + 1) || !dayMatches(c, d)) {
      d.setUTCDate(d.getUTCDate() + 1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const day = d.getUTCDate();
    while (d.getUTCDate() === day) {
      if (c.hour.has(d.getUTCHours()) && c.minute.has(d.getUTCMinutes())) {
        // When clocks go back, a wall time happens twice and the first one may already be past.
        const at = z.fromWall(d.getTime());
        if (at > after) return at;
      }
      d.setUTCMinutes(d.getUTCMinutes() + 1);
    }
  }
  throw new Error(`cron "${expr}" never fires`);
}

// Next due time of a recurring timer after `now`. Missed occurrences are skipped, not replayed.
export function nextOccurrence(timer, now = Date.now()) {
  if (timer.kind === 'cron') return nextCron(timer.spec, now, timer.tz);
  if (timer.kind === 'every') {
    const step = Number(timer.spec);
    const base = timer.next_due_at ?? now;
    if (base > now) return base;
    return base + (Math.floor((now - base) / step) + 1) * step;
  }
  return null;
}

export function describeSchedule(timer) {
  if (timer.kind === 'every') return `every ${formatDuration(Number(timer.spec))}`;
  if (timer.kind === 'cron') return `cron ${timer.spec}${timer.tz ? ` (${timer.tz})` : ''}`;
  return timer.check_cmd ? 'once (when check passes)' : 'once';
}

export function formatTime(ms) {
  if (ms == null) return '-';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
