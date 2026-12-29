import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNodeListQuery, selectNodeList, nodeListParams } from '../../shared/node-list.js';
import type { ManagedNode } from '../../shared/models.js';
const nodes: ManagedNode[] = Array.from({ length: 36 }, (_, i) => ({
  id: i.toString(16).padStart(32, '0'),
  name: 'Нода ' + (i + 1),
  transport: i % 2 ? 'boards' : 'telemost',
  service: i === 34 ? 'unknown' : i === 33 ? 'failed' : i % 3 ? 'active' : 'inactive',
  enabled: i !== 34,
  mode: i % 2 ? 'l3' : 'l4',
  engine_version: i % 2 ? 'v0.17.1' : 'v0.17.0',
  lifecycle: i > 30 && i < 33 ? 'deleted' : 'ready',
  blocked: i === 30,
  last_error: null,
  desired_state: 'stopped',
  created_at: '2026-11-01',
  updated_at: '2026-11-01',
}));
test('default list shows every nondeleted node in any state; running only and deleted are explicit', () => {
  const result = selectNodeList(nodes, parseNodeListQuery({ size: '100' }));
  assert.ok(result.nodes.every((n) => n.lifecycle !== 'deleted'));
  for (const service of ['active', 'inactive', 'failed', 'unknown'])
    assert.ok(
      result.nodes.some((n) => n.service === service),
      'stopped and failed nodes stay visible: ' + service,
    );
  assert.ok(
    selectNodeList(nodes, parseNodeListQuery({ status: 'running' })).nodes.every((n) => n.service === 'active'),
  );
  assert.equal(selectNodeList(nodes, parseNodeListQuery({ deletion: 'all' })).total, 36);
  assert.equal(selectNodeList(nodes, parseNodeListQuery({ deletion: 'deleted' })).total, 2);
});
test('combined filters, search, natural sorting and pagination run before the result is sliced', () => {
  const query = parseNodeListQuery({
    status: 'all',
    transport: 'boards',
    mode: 'l3',
    engine: 'v0.17.1',
    enabled: 'yes',
    q: 'Нода',
    size: '10',
    page: '2',
    sort: 'name',
    order: 'desc',
  });
  const result = selectNodeList(nodes, query);
  assert.equal(result.total, 17);
  assert.equal(result.nodes.length, 7);
  assert.equal(result.nodes[0]?.name, 'Нода 14');
  assert.ok(
    result.nodes.every(
      (n) => n.transport === 'boards' && n.mode === 'l3' && n.engine_version === 'v0.17.1' && n.enabled,
    ),
  );
  assert.equal(
    selectNodeList(nodes, parseNodeListQuery({ status: 'all', q: nodes[29]!.id })).nodes[0]?.id,
    nodes[29]?.id,
  );
  assert.equal(selectNodeList(nodes, parseNodeListQuery({ status: 'unknown', enabled: 'no' })).total, 0);
  assert.equal(selectNodeList(nodes, parseNodeListQuery({ status: 'all', management: 'blocked' })).total, 1);
});
test('query roundtrip, invalid input and disappearing last pages produce bounded stable results', () => {
  const query = parseNodeListQuery({
    q: ' MAX ',
    deletion: 'deleted',
    sort: 'created_at',
    order: 'desc',
    page: '12',
    size: '50',
  });
  assert.deepEqual(parseNodeListQuery(nodeListParams(query)), query);
  assert.deepEqual(
    parseNodeListQuery({ page: '-2', size: '-1', sort: '__proto__', status: ['all'], q: { bad: 1 } }),
    parseNodeListQuery({}),
  );
  const result = selectNodeList(nodes, parseNodeListQuery({ deletion: 'all', size: '10', page: '9999999' }));
  assert.equal(result.query.page, 4);
  assert.equal(result.nodes.length, 6);
  assert.equal(selectNodeList([], query).query.page, 1);
});
