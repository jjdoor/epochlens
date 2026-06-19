'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../src/core.js');

const NOW = 1718750123000; // 2024-06-18T22:35:23Z
const ctx = (extra) => ({ rawInput: 'x', detected: 'd', nowMs: NOW, localOffsetSec: null, explicitOffset: null, ...extra });

test('detectUnit bands by magnitude', () => {
  assert.equal(core.detectUnit(1718750000n), 's');
  assert.equal(core.detectUnit(99999999999n), 's');       // <1e11
  assert.equal(core.detectUnit(100000000000n), 'ms');     // 1e11
  assert.equal(core.detectUnit(1718750000123n), 'ms');
  assert.equal(core.detectUnit(100000000000000n), 'us');  // 1e14
  assert.equal(core.detectUnit(100000000000000000n), 'ns'); // 1e17
});

test('civil <-> days round-trips across a wide range', () => {
  for (const days of [-719162, -100000, -1, 0, 1, 19892, 2932896]) {
    const c = core.civilFromDays(days);
    assert.equal(core.daysFromCivil(c.y, c.mo, c.d), days, `days ${days}`);
  }
  // known anchors
  assert.equal(core.daysFromCivil(1970, 1, 1), 0);
  assert.deepEqual(core.civilFromDays(0), { y: 1970, mo: 1, d: 1 });
});

test('parseInput auto-detects unit and builds exact ns (incl. BigInt range)', () => {
  assert.equal(core.parseInput('1718750000').ns, 1718750000000000000n);
  assert.equal(core.parseInput('1718750000123').ns, 1718750000123000000n);
  assert.equal(core.parseInput('1718750000123456789').ns, 1718750000123456789n);
  assert.match(core.parseInput('1718750000').detected, /unix seconds/);
  assert.match(core.parseInput('1718750000123').detected, /unix milliseconds/);
});

test('parseInput: fractional seconds, separators, sign, forced unit', () => {
  assert.equal(core.parseInput('1718750000.123').ns, 1718750000123000000n);
  assert.equal(core.parseInput('1_718_750_000').ns, 1718750000000000000n);
  assert.equal(core.parseInput('1,718,750,000').ns, 1718750000000000000n);
  assert.equal(core.parseInput('-100000000').ns, -100000000000000000n);
  assert.equal(core.parseInput('1718750000', { unit: 'ms' }).ns, 1718750000000000n);
  assert.match(core.parseInput('1718750000', { unit: 'ms' }).detected, /forced/);
});

test('parseInput: ISO 8601 date, datetime, Z, offset all land on the same instant', () => {
  const target = 1718750000000000000n;
  assert.equal(core.parseInput('2024-06-18T22:33:20Z').ns, target);
  assert.equal(core.parseInput('2024-06-18T22:33:20').ns, target);        // naive == UTC
  assert.equal(core.parseInput('2024-06-18 22:33:20').ns, target);        // space separator
  assert.equal(core.parseInput('2024-06-19T04:03:20+05:30').ns, target);  // offset applied
  assert.equal(core.parseInput('2024-06-18').ns, 1718668800000000000n);   // midnight UTC
  assert.equal(core.parseInput('2024-06-18T22:33:20.123Z').ns, 1718750000123000000n);
});

test('parseInput: RFC 2822', () => {
  assert.equal(core.parseInput('Tue, 18 Jun 2024 22:33:20 +0000').ns, 1718750000000000000n);
  assert.equal(core.parseInput('18 Jun 2024 22:33:20 GMT').ns, 1718750000000000000n);
});

test('parseInput: now', () => {
  assert.equal(core.parseInput('now', { nowMs: NOW }).ns, BigInt(NOW) * 1000000n);
});

test('parseInput rejects garbage / leap second / invalid calendar', () => {
  assert.throws(() => core.parseInput('hello'), /unrecognized/);
  assert.throws(() => core.parseInput('2016-12-31T23:59:60Z'), /leap second/);
  assert.throws(() => core.parseInput('2023-02-29T00:00:00Z'), /invalid day/);
  assert.throws(() => core.parseInput('2024-13-01'), /invalid month/);
  assert.throws(() => core.parseInput(''), /no input/);
});

test('compute: structure, ISO fractional only when ms != 0, unix strings', () => {
  const r = core.compute(1718750000000000000n, ctx());
  assert.equal(r.iso_utc, '2024-06-18T22:33:20Z');
  assert.equal(r.unix.s, '1718750000');
  assert.equal(r.unix.ns, '1718750000000000000');
  assert.equal(r.iso_local, null);
  const r2 = core.compute(1718750000123000000n, ctx());
  assert.equal(r2.iso_utc, '2024-06-18T22:33:20.123Z');
});

test('compute: local + explicit offset rows', () => {
  const r = core.compute(1718750000000000000n, ctx({ localOffsetSec: 8 * 3600, explicitOffset: { sec: 5 * 3600 + 30 * 60 } }));
  assert.equal(r.iso_local, '2024-06-19T06:33:20+08:00');
  assert.equal(r.iso_offset, '2024-06-19T04:03:20+05:30');
});

test('compute: epoch 0 and negative/pre-1970', () => {
  assert.equal(core.compute(0n, ctx()).iso_utc, '1970-01-01T00:00:00Z');
  assert.equal(core.compute(0n, ctx()).rfc2822, 'Thu, 01 Jan 1970 00:00:00 +0000');
  const neg = core.compute(-100000000000000000n, ctx());
  assert.equal(neg.iso_utc, '1966-10-31T14:13:20Z');
  assert.equal(neg.rfc2822, 'Mon, 31 Oct 1966 14:13:20 +0000');
});

test('compute: rejects year out of 0001..9999', () => {
  // 999999999999 s -> year ~33658
  assert.throws(() => core.compute(999999999999n * 1000000000n, ctx()), /out of displayable range/);
});

test('relative: full ladder, plural, future, just now', () => {
  const I = 1000000000000; // instant ms
  const r = (deltaSec) => core.relative(deltaSec * 1000);
  assert.equal(r(0), 'just now');
  assert.equal(r(1), '1 second ago');
  assert.equal(r(2), '2 seconds ago');
  assert.equal(r(60), '1 minute ago');
  assert.equal(r(3600), '1 hour ago');
  assert.equal(r(86400), '1 day ago');
  assert.equal(r(2592000), '1 month ago');
  assert.equal(r(31536000), '1 year ago');
  assert.equal(r(-1), 'in 1 second');
  assert.equal(r(-7200), 'in 2 hours');
  void I;
});

test('iso fractional formatting from components', () => {
  assert.equal(core.isoFromComponents({ y: 1, mo: 1, d: 1, h: 0, mi: 0, s: 0, ms: 0 }), '0001-01-01T00:00:00');
  assert.equal(core.offsetLabel(0), '+00:00');
  assert.equal(core.offsetLabel(-4 * 3600), '-04:00');
  assert.equal(core.offsetLabel(5 * 3600 + 30 * 60), '+05:30');
});

test('ASCII-only parsing rejects unicode digits + exotic whitespace (Python parity)', () => {
  assert.throws(() => core.parseInput('٤٢'), /unrecognized/);       // Arabic-Indic digits
  assert.throws(() => core.parseInput('１２３'), /unrecognized/);    // fullwidth digits
  assert.throws(() => core.parseInput('2024-06-18T２２:33:20Z'), /unrecognized/);
  assert.throws(() => core.parseInput('1718750000'), /unrecognized/); // NEL not trimmed
  assert.throws(() => core.parseInput('1718750000﻿'), /unrecognized/); // BOM not trimmed
});

test('trimAscii strips only the ASCII whitespace set', () => {
  assert.equal(core.trimAscii('  1718750000\t\n'), '1718750000');
  assert.equal(core.trimAscii('1718750000'), '1718750000'); // NEL kept
  assert.equal(core.trimAscii('﻿1718750000'), '﻿1718750000'); // BOM kept
});

test('offset range is validated', () => {
  assert.throws(() => core.parseInput('2024-06-18T00:00:00+25:00'), /out of range/);
  assert.throws(() => core.parseInput('2024-06-18T00:00:00+05:99'), /out of range/);
});
