import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorKind } from '../core/log.js';

test('errorKind keeps the kind of a failure and drops its text', () => {
  const child = Object.assign(new Error('Command failed: helper\nSECRET output'), { code: 2, signal: 'SIGTERM' });
  assert.deepEqual(errorKind(child), { type: 'Error', code: 2, signal: 'SIGTERM' });
  const fetchError = new TypeError('fetch failed https://example.com/?token=SECRET', {
    cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }),
  });
  assert.deepEqual(errorKind(fetchError), { type: 'TypeError', code: 'ENOTFOUND' });
  assert.deepEqual(errorKind('SECRET'), { type: 'string' });
  assert.ok(!JSON.stringify([errorKind(child), errorKind(fetchError)]).includes('SECRET'));
});
