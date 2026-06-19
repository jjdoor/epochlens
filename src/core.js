'use strict';

/**
 * epochlens core — pure timestamp parsing, conversion & rendering.
 * No Date.parse, no toISOString, no clock, no IO. All of those diverge between
 * Node and Python, so every conversion here is done with our own integer math
 * (proleptic-Gregorian civil-day algorithm) and hand-rolled formatting, which
 * makes the Node and Python builds produce byte-for-byte identical output.
 *
 * "now" and the machine's local UTC offset are the only runtime-dependent
 * inputs; they're passed in from cli.js so this module stays pure & testable.
 */

// Strip exactly the ASCII whitespace set, identically in both builds. Native
// trim()/strip() disagree on exotic chars (NEL/C1/BOM), so we never use them.
function trimAscii(s) {
  return String(s).replace(/^[\t\n\v\f\r ]+/, '').replace(/[\t\n\v\f\r ]+$/, '');
}

// nanoseconds per unit (BigInt — ns values exceed Number.MAX_SAFE_INTEGER)
const NS_PER = { s: 1000000000n, ms: 1000000n, us: 1000n, ns: 1n };
const UNIT_NAME = { s: 'unix seconds', ms: 'unix milliseconds', us: 'unix microseconds', ns: 'unix nanoseconds' };
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// ---- integer helpers (parity-critical) -------------------------------------

// BigInt floor division (matches Python //). b must be > 0.
function floorDivBig(a, b) {
  let q = a / b;
  if (a % b !== 0n && a < 0n) q -= 1n;
  return q;
}

// Howard Hinnant's civil <-> days-from-1970 algorithm (proleptic Gregorian).
// Uses Math.floor everywhere == Python //, so both languages agree exactly.
function daysFromCivil(y, m, d) {
  const yy = y - (m <= 2 ? 1 : 0);
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}
function civilFromDays(z0) {
  const z = z0 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return { y: y + (m <= 2 ? 1 : 0), mo: m, d };
}

function pad(n, w) { return String(n).padStart(w, '0'); }

// Break an epoch-millisecond count (BigInt) into UTC calendar components.
// days/rem are split in BigInt so the day boundary is exact (a Number float
// division could be off by an epsilon and pick the wrong day vs Python's //).
function componentsFromMsBig(msBig) {
  const daysBig = floorDivBig(msBig, 86400000n);
  let rem = Number(msBig - daysBig * 86400000n); // 0 .. 86399999, exact in Number
  const days = Number(daysBig);
  const { y, mo, d } = civilFromDays(days);
  const h = Math.floor(rem / 3600000); rem -= h * 3600000;
  const mi = Math.floor(rem / 60000); rem -= mi * 60000;
  const s = Math.floor(rem / 1000);
  const msC = rem - s * 1000;
  return { y, mo, d, h, mi, s, ms: msC, days };
}

function dow(days) {
  // 1970-01-01 (days=0) was a Thursday (=4 with Sunday=0).
  let w = (days % 7 + 4) % 7;
  if (w < 0) w += 7;
  return w;
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
function isLeap(y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; }
function daysInMonth(y, m) { return m === 2 && isLeap(y) ? 29 : DAYS_IN_MONTH[m - 1]; }

function validateCalendar(y, mo, d, h, mi, s) {
  if (mo < 1 || mo > 12) throw new Error(`invalid month: ${mo}`);
  if (d < 1 || d > daysInMonth(y, mo)) throw new Error(`invalid day: ${d}`);
  if (h > 23) throw new Error(`invalid hour: ${h}`);
  if (mi > 59) throw new Error(`invalid minute: ${mi}`);
  if (s === 60) throw new Error('leap seconds (:60) are not representable');
  if (s > 59) throw new Error(`invalid second: ${s}`);
}

// ---- detection & parsing ---------------------------------------------------

function detectUnit(absBig) {
  if (absBig < 100000000000n) return 's';        // < 1e11
  if (absBig < 100000000000000n) return 'ms';    // < 1e14
  if (absBig < 100000000000000000n) return 'us'; // < 1e17
  return 'ns';
}

// All patterns use [0-9]/[ \t] (never \d/\s) so they match the Python build
// exactly: JS \d is ASCII-only but Python re \d also matches Unicode Nd digits,
// and JS \s differs from Python \s on NEL/C1/BOM. Explicit classes erase that.
function parseOffsetToken(tok) {
  // "+05:30" | "+0530" | "-08:00" -> seconds east of UTC
  const m = /^([+-])([0-9]{2}):?([0-9]{2})$/.exec(tok);
  if (!m) throw new Error(`invalid offset: ${tok}`);
  const hh = Number(m[2]), mm = Number(m[3]);
  if (hh > 23 || mm > 59) throw new Error(`offset out of range: ${tok}`);
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (hh * 3600 + mm * 60);
}

const ISO_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[ T]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(Z|[+-][0-9]{2}:?[0-9]{2})?)?$/;
const RFC_RE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),[ \t]*)?([0-9]{1,2})[ \t]+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[ \t]+([0-9]{4})[ \t]+([0-9]{2}):([0-9]{2})(?::([0-9]{2}))?[ \t]+([+-][0-9]{4}|GMT|UTC|UT)$/;

function fracToNs(frac) {
  // frac is the digits after the decimal point, interpreted as a fraction of a second.
  if (!frac) return 0n;
  return (BigInt(frac) * 1000000000n) / (10n ** BigInt(frac.length));
}

function dateComponentsToNs(y, mo, d, h, mi, s, frac, offsetSec) {
  validateCalendar(y, mo, d, h, mi, s);
  const days = daysFromCivil(y, mo, d);
  const totalSec = days * 86400 + h * 3600 + mi * 60 + s - offsetSec;
  return BigInt(totalSec) * 1000000000n + fracToNs(frac);
}

/**
 * Parse a raw input string into a nanosecond instant (BigInt) + a label of how
 * it was read. Handles: the word "now", a bare unix timestamp (auto-detected
 * s/ms/us/ns, overridable via opts.unit), ISO 8601, and RFC 2822.
 *
 * @param {string} raw
 * @param {{unit?:'s'|'ms'|'us'|'ns', nowMs?:number}} [opts]
 * @returns {{ns: bigint, detected: string}}
 */
function parseInput(raw, opts) {
  opts = opts || {};
  const str = trimAscii(raw);
  if (str === '') throw new Error('no input given');

  if (str.toLowerCase() === 'now') {
    if (opts.nowMs == null) throw new Error('"now" is unavailable here');
    return { ns: BigInt(opts.nowMs) * 1000000n, detected: 'current time' };
  }

  // numeric epoch (allow _ and , as visual separators)
  const numCandidate = str.replace(/[,_]/g, '');
  const nm = /^([+-]?)([0-9]+)(?:\.([0-9]+))?$/.exec(numCandidate);
  if (nm) {
    const neg = nm[1] === '-';
    const intDigits = nm[2];
    const frac = nm[3] || '';
    const unit = opts.unit || (frac ? 's' : detectUnit(BigInt(intDigits)));
    const per = NS_PER[unit];
    let ns = BigInt(intDigits) * per;
    if (frac) ns += (BigInt(frac) * per) / (10n ** BigInt(frac.length));
    if (neg) ns = -ns;
    return { ns, detected: UNIT_NAME[unit] + (opts.unit ? ' (forced)' : '') };
  }

  // ISO 8601
  const iso = ISO_RE.exec(str);
  if (iso) {
    const y = +iso[1], mo = +iso[2], d = +iso[3];
    const hasTime = iso[4] !== undefined;
    const h = hasTime ? +iso[4] : 0, mi = iso[5] !== undefined ? +iso[5] : 0, s = iso[6] !== undefined ? +iso[6] : 0;
    const frac = iso[7] || '';
    const off = iso[8];
    const offsetSec = off && off !== 'Z' ? parseOffsetToken(off) : 0;
    const ns = dateComponentsToNs(y, mo, d, h, mi, s, frac, offsetSec);
    return { ns, detected: hasTime ? 'ISO 8601 datetime' : 'ISO 8601 date' };
  }

  // RFC 2822
  const rfc = RFC_RE.exec(str);
  if (rfc) {
    const d = +rfc[1], mo = MON.indexOf(rfc[2]) + 1, y = +rfc[3];
    const h = +rfc[4], mi = +rfc[5], s = rfc[6] !== undefined ? +rfc[6] : 0;
    const z = rfc[7];
    const offsetSec = /^[+-][0-9]{4}$/.test(z) ? parseOffsetToken(z.slice(0, 3) + ':' + z.slice(3)) : 0;
    const ns = dateComponentsToNs(y, mo, d, h, mi, s, '', offsetSec);
    return { ns, detected: 'RFC 2822' };
  }

  throw new Error(
    `unrecognized input: "${str}"\n` +
    'accepted: a unix timestamp (s/ms/us/ns), ISO 8601 (e.g. 2024-06-18T22:33:20Z), or RFC 2822');
}

// ---- formatting ------------------------------------------------------------

function isoFromComponents(c) {
  let s = `${pad(c.y, 4)}-${pad(c.mo, 2)}-${pad(c.d, 2)}T${pad(c.h, 2)}:${pad(c.mi, 2)}:${pad(c.s, 2)}`;
  if (c.ms) s += '.' + pad(c.ms, 3);
  return s;
}

function offsetLabel(sec) {
  const sign = sec < 0 ? '-' : '+';
  const a = Math.abs(sec);
  return sign + pad(Math.floor(a / 3600), 2) + ':' + pad(Math.floor((a % 3600) / 60), 2);
}

function isoWithOffset(msBig, offsetSec) {
  // Quantize to whole minutes: the label only shows ±HH:MM, and the OS APIs
  // disagree on sub-minute precision (Node getTimezoneOffset is minute-resolution,
  // Python tm_gmtoff is seconds — they differ for pre-1900 LMT zones). Dropping
  // the sub-minute part in both keeps the wall-clock byte-identical.
  const q = Math.trunc(offsetSec / 60) * 60;
  const shifted = msBig + BigInt(q) * 1000n;
  return isoFromComponents(componentsFromMsBig(shifted)) + offsetLabel(q);
}

function rfc2822(c) {
  return `${DOW[dow(c.days)]}, ${pad(c.d, 2)} ${MON[c.mo - 1]} ${pad(c.y, 4)} ` +
    `${pad(c.h, 2)}:${pad(c.mi, 2)}:${pad(c.s, 2)} +0000`;
}

const REL_UNITS = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];

// deltaMs = now - instant; positive => instant is in the past.
function relative(deltaMs) {
  const past = deltaMs >= 0;
  const secs = Math.floor(Math.abs(deltaMs) / 1000);
  if (secs < 1) return 'just now';
  for (const [name, size] of REL_UNITS) {
    if (secs >= size) {
      const v = Math.floor(secs / size);
      const label = `${v} ${name}${v !== 1 ? 's' : ''}`;
      return past ? `${label} ago` : `in ${label}`;
    }
  }
  return 'just now';
}

/**
 * Turn a nanosecond instant into the full structured result. Pure: `nowMs`,
 * `localOffsetSec` and any explicit offset are passed in.
 *
 * @param {bigint} ns
 * @param {{rawInput:string, detected:string, nowMs:number,
 *          localOffsetSec:number|null, explicitOffset?:{sec:number}|null}} ctx
 */
function compute(ns, ctx) {
  const msBig = floorDivBig(ns, 1000000n);
  const c = componentsFromMsBig(msBig);
  if (c.y < 1 || c.y > 9999) {
    throw new Error('out of displayable range (year must be between 0001 and 9999)');
  }
  const ms = Number(msBig); // safe: within year 0001..9999
  return {
    input: ctx.rawInput,
    detected: ctx.detected,
    unix: {
      s: String(floorDivBig(ns, 1000000000n)),
      ms: String(floorDivBig(ns, 1000000n)),
      us: String(floorDivBig(ns, 1000n)),
      ns: String(ns),
    },
    iso_utc: isoFromComponents(c) + 'Z',
    iso_local: ctx.localOffsetSec != null ? isoWithOffset(msBig, ctx.localOffsetSec) : null,
    iso_offset: ctx.explicitOffset ? isoWithOffset(msBig, ctx.explicitOffset.sec) : null,
    relative: relative(ctx.nowMs - ms),
    rfc2822: rfc2822(c),
  };
}

function formatHuman(r, paint) {
  const p = paint || PLAIN;
  const row = (label, value) => `  ${p.dim(label.padEnd(9))} ${value}`;
  const lines = [];
  lines.push(`  ${p.dim('input'.padEnd(9))} ${p.bold(r.input)}  ${p.dim('(' + r.detected + ')')}`);
  lines.push('');
  lines.push(row('unix s', p.green(r.unix.s)));
  lines.push(row('unix ms', r.unix.ms));
  lines.push(row('unix µs', r.unix.us));
  lines.push(row('unix ns', r.unix.ns));
  lines.push(row('iso utc', p.green(r.iso_utc)));
  if (r.iso_local) lines.push(row('iso local', r.iso_local));
  if (r.iso_offset) lines.push(row('iso off', r.iso_offset));
  lines.push(row('relative', r.relative));
  lines.push(row('rfc 2822', r.rfc2822));
  return lines.join('\n');
}

const PLAIN = { red: (s) => s, green: (s) => s, yellow: (s) => s, dim: (s) => s, bold: (s) => s };

module.exports = {
  parseInput, compute, formatHuman, PLAIN, trimAscii,
  // exported for tests
  daysFromCivil, civilFromDays, componentsFromMsBig, detectUnit, relative,
  isoFromComponents, offsetLabel, floorDivBig,
};
