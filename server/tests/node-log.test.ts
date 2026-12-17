import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJournal } from '../core/node-log.js';

const line = (fields: Record<string, unknown>) =>
  JSON.stringify({ __CURSOR: 's=1', __REALTIME_TIMESTAMP: '1796382000123456', ...fields });

test('journal lines become entries with time, priority and a clean message', () => {
  const output = [
    line({ MESSAGE: '2026/12/04 13:17:11 [SESSION] a new client took over the session', PRIORITY: '6' }),
    line({ MESSAGE: '\x1b[31mfailed\x1b[0m to connect\x07', PRIORITY: '3' }),
    line({ MESSAGE: [208, 191, 209, 128, 208, 184, 208, 178, 208, 181, 209, 130] }),
    '',
  ].join('\n');
  assert.deepEqual(parseJournal(output), [
    { time: '2026-12-04T11:00:00.123Z', priority: 6, message: '[SESSION] a new client took over the session' },
    { time: '2026-12-04T11:00:00.123Z', priority: 3, message: 'failed to connect' },
    { time: '2026-12-04T11:00:00.123Z', priority: 6, message: 'привет' },
  ]);
});

test('malformed lines and missing fields are skipped, long messages are cut', () => {
  const output = [
    'not json',
    line({ PRIORITY: '3' }),
    JSON.stringify({ MESSAGE: 'no time' }),
    line({ MESSAGE: { nested: true } }),
    line({ MESSAGE: 'x'.repeat(5000), PRIORITY: '99' }),
  ].join('\n');
  const entries = parseJournal(output);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.message.length, 2000);
  assert.equal(entries[0]!.priority, 6);
});
