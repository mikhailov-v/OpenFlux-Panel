import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Setup } from '../core/setup.js';
const good = {
  available: true,
  cap_net_raw: true,
  rule: true,
  persistent: true,
  monitoring: true,
  egress_ip: '192.168.0.50',
};
test('L3 requires effective rule, capabilities and persistent monitoring, checked on the current boot', async () => {
  let state = { ...good },
    boot = 'first';
  const setup = new Setup({ run: async () => JSON.stringify(state), boot: () => boot });
  assert.equal((await setup.status()).ready, true);
  await setup.require();
  await setup.prepare();
  for (const field of ['available', 'cap_net_raw', 'rule', 'persistent', 'monitoring'] as const) {
    state = { ...good, [field]: false };
    assert.equal((await setup.status()).ready, false);
    await assert.rejects(setup.require(), /подготовьте L3/);
    await assert.rejects(setup.prepare(), /Не удалось/);
  }
  state = { ...good };
  boot = 'second';
  assert.equal((await setup.status()).boot_id, 'second');
});
test('unavailable or malformed privileged helper never leaks its output or treats unknown state as ready', async () => {
  for (const value of [
    'SECRET',
    JSON.stringify({ ...good, rule: 'true' }),
    JSON.stringify({ ...good, egress_ip: 'SECRET' }),
  ]) {
    const setup = new Setup({ run: async () => value, boot: () => '' });
    const result = await setup.status();
    assert.equal(result.ready, false);
    assert.ok(!JSON.stringify(result).includes('SECRET'));
    await assert.rejects(setup.prepare(), /Не удалось/);
  }
});
