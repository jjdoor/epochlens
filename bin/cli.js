#!/usr/bin/env node
'use strict';

const core = require('../src/core.js');
const VERSION = require('../package.json').version;

process.stdout.on('error', (e) => { if (e && e.code === 'EPIPE') process.exit(0); });

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const col = (c, s) => (useColor ? `\x1b[${c}m${s}\x1b[0m` : s);
const paint = {
  red: (s) => col('31', s), green: (s) => col('32', s), yellow: (s) => col('33', s),
  dim: (s) => col('2', s), bold: (s) => col('1', s),
};

const HELP = `${paint.bold('epochlens')} — a smart, bidirectional timestamp inspector. Zero dependencies.

Paste any unix timestamp (seconds, millis, micros or nanos — auto-detected) OR a
date string (ISO 8601 / RFC 2822), and see every representation at once: all four
precisions, ISO 8601 UTC + your local time, a human relative time, and RFC 2822.

${paint.bold('Usage')}
  epochlens <timestamp|date>     e.g.  epochlens 1718750000
  epochlens now                  Inspect the current moment
  echo 1718750000 | epochlens    Reads stdin when no argument is given

${paint.bold('Options')}
  --unit s|ms|us|ns   Force the unit instead of auto-detecting
  --offset ±HH:MM     Add a row in a fixed UTC offset (e.g. --offset +05:30)
  --json              Machine-readable output (unix values are strings, for precision)
  --help | --version

${paint.bold('Notes')}
  Date strings without an offset are read as UTC. Numbers are unambiguous.
  Exit  0 ok · 2 error
`;

function die(msg) { process.stderr.write(paint.red(`epochlens: ${msg}\n`)); process.exit(2); }

function readStdin() {
  try { return require('fs').readFileSync(0, 'utf8'); } catch (e) { return ''; }
}

// machine-local UTC offset (seconds east) at a given instant; null if unknown
function localOffsetSec(ms) {
  const off = -new Date(ms).getTimezoneOffset();
  return Number.isFinite(off) ? off * 60 : null;
}

function main() {
  const argv = process.argv.slice(2);
  // Only honour -h/-v BEFORE a `--` terminator (after it they're data positionals).
  const ddIdx = argv.indexOf('--');
  const pre = ddIdx === -1 ? argv : argv.slice(0, ddIdx);
  if (pre.includes('-h') || pre.includes('--help')) { process.stdout.write(HELP); return 0; }
  if (pre.includes('-v') || pre.includes('--version')) { process.stdout.write(VERSION + '\n'); return 0; }

  let asJson = false;
  let unit = null;
  let offsetSec = null;
  const positional = [];
  let ddSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (ddSeen) { positional.push(a); continue; }
    if (a === '--') { ddSeen = true; continue; }
    if (a === '--json') { asJson = true; continue; }
    if (a === '--unit') {
      unit = argv[++i];
      if (!['s', 'ms', 'us', 'ns'].includes(unit)) die('--unit must be one of s, ms, us, ns');
      continue;
    }
    if (a.startsWith('--unit=')) {
      unit = a.slice(7);
      if (!['s', 'ms', 'us', 'ns'].includes(unit)) die('--unit must be one of s, ms, us, ns');
      continue;
    }
    if (a === '--offset') { offsetSec = parseOffsetArg(argv[++i]); continue; }
    if (a.startsWith('--offset=')) { offsetSec = parseOffsetArg(a.slice(9)); continue; }
    if (a === '-h' || a === '--help' || a === '-v' || a === '--version') continue;
    if (a.startsWith('-') && a !== '-' && !/^-\d/.test(a)) {
      die(`unknown option: ${a} (use -- to end options)`);
    }
    positional.push(a);
  }

  let raw = core.trimAscii(positional.join(' '));
  if (raw === '') raw = core.trimAscii(readStdin());
  if (raw === '') { process.stdout.write(HELP); return 0; }

  let nowMs;
  const envNow = process.env.EPOCHLENS_NOW;
  if (envNow) {
    if (!/^-?[0-9]+$/.test(envNow)) die('invalid EPOCHLENS_NOW (must be integer milliseconds)');
    nowMs = Number(envNow);
  } else {
    nowMs = Date.now();
  }

  let parsed;
  try {
    parsed = core.parseInput(raw, { unit, nowMs });
  } catch (e) { die(e.message); }

  const ms = Number(core.floorDivBig(parsed.ns, 1000000n));
  const ctx = {
    rawInput: raw,
    detected: parsed.detected,
    nowMs,
    localOffsetSec: localOffsetSec(ms),
    explicitOffset: offsetSec != null ? { sec: offsetSec } : null,
  };

  let result;
  try { result = core.compute(parsed.ns, ctx); } catch (e) { die(e.message); }

  if (asJson) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(core.formatHuman(result, paint) + '\n');
  }
  return 0;
}

function parseOffsetArg(tok) {
  if (!tok) die('--offset needs a value like +05:30');
  const m = /^([+-])([0-9]{2}):?([0-9]{2})$/.exec(tok);
  if (!m) die(`invalid --offset: ${tok} (use ±HH:MM)`);
  const hh = Number(m[2]), mm = Number(m[3]);
  if (hh > 23 || mm > 59) die(`--offset out of range: ${tok}`);
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (hh * 3600 + mm * 60);
}

process.exit(main());
