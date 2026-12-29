import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qrDataUrl } from '../core/qr.js';

test('a QR code is an SVG data URL with a two-module margin', async () => {
  const url = await qrDataUrl('openflux://v1/test');
  assert.match(url, /^data:image\/svg\+xml;base64,/);
  const svg = Buffer.from(url.split(',')[1]!, 'base64').toString();
  // 25 modules of a version 2 code at level L, plus the margin on both sides.
  assert.match(svg, /^<svg [^>]*viewBox="0 0 29 29"/);
});
test('a value too long for a QR code rejects', async () => {
  await assert.rejects(qrDataUrl('x'.repeat(8000)));
});
