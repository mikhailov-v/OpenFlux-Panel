import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ListedServiceStates, type NodeServices, type ServiceState } from '../core/node-services.js';

const id = 'a'.repeat(32),
  other = 'b'.repeat(32);
const stopped = { active: 'inactive', enabled: false },
  running = { active: 'active', enabled: true };
function fixture() {
  let now = 0;
  const pending: { ids: string[]; resolve: (v: Record<string, ServiceState>) => void; reject: (e: Error) => void }[] =
    [];
  const services: NodeServices = {
    control: async () => {},
    health: async () => {
      throw Error();
    },
    states: (ids) => new Promise((resolve, reject) => pending.push({ ids, resolve, reject })),
  };
  const cache = new ListedServiceStates(services, () => now);
  return {
    cache,
    pending,
    time: (value: number) => {
      now = value;
    },
  };
}
test('list readers share one initial query and one background refresh; old status is bounded', async () => {
  const f = fixture(),
    first = f.cache.read([id]),
    second = f.cache.read([id]);
  assert.equal(f.pending.length, 1);
  f.pending[0]!.resolve({ [id]: stopped });
  assert.deepEqual(await first, await second);
  f.time(1001);
  assert.deepEqual(await f.cache.read([id]), { [id]: stopped });
  assert.equal(f.pending.length, 2);
  assert.deepEqual(await f.cache.read([id]), { [id]: stopped });
  assert.equal(f.pending.length, 2);
  f.time(5001);
  let completed = false;
  const blocked = f.cache.read([id]).then((v) => {
    completed = true;
    return v;
  });
  await Promise.resolve();
  assert.equal(completed, false);
  f.pending[1]!.resolve({ [id]: running });
  assert.deepEqual(await blocked, { [id]: running });
});
test('failed refresh clears old healthy state, and retry failure is reported', async () => {
  const f = fixture(),
    first = f.cache.read([id]);
  f.pending[0]!.resolve({ [id]: running });
  await first;
  f.time(1001);
  await f.cache.read([id]);
  f.pending[1]!.reject(Error('systemd unavailable'));
  await new Promise((resolve) => setImmediate(resolve));
  const next = f.cache.read([id]);
  assert.equal(f.pending.length, 3);
  f.pending[2]!.reject(Error('still unavailable'));
  await assert.rejects(next, /still unavailable/);
});
test('control invalidation and a changed ID set cannot reuse an older in-flight snapshot', async () => {
  const f = fixture(),
    old = f.cache.read([id]);
  f.cache.invalidate();
  const next = f.cache.read([id]);
  assert.equal(f.pending.length, 2);
  f.pending[1]!.resolve({ [id]: running });
  await next;
  f.pending[0]!.resolve({ [id]: stopped });
  await old;
  assert.deepEqual(await f.cache.read([id]), { [id]: running });
  const changed = f.cache.read([other]);
  assert.equal(f.pending.length, 3);
  f.pending[2]!.resolve({ [other]: stopped });
  assert.deepEqual(await changed, { [other]: stopped });
});
