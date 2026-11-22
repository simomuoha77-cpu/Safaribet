'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
const start = html.indexOf('function fmtTime(iso)');
const end = html.indexOf('\n}', start) + 2;
assert.ok(start >= 0 && end > start, 'fmtTime function must exist in homepage');
const context = {};
vm.createContext(context);
vm.runInContext(html.slice(start, end) + '\nthis.fmtTime=fmtTime;', context);

// 20:00 UTC on 23 November is 23:00 in Nairobi (UTC+3).
assert.equal(context.fmtTime('2026-11-23T20:00:00.000Z'), 'Mon, 23 Nov 23:00');
// 16:30 UTC on 22 November is 19:30 in Nairobi.
assert.equal(context.fmtTime('2026-11-22T16:30:00.000Z'), 'Sun, 22 Nov 19:30');
assert.equal(context.fmtTime('not-a-date'), 'TBD');
console.log('3 fixture time tests passed');
