/** JSON schemas shared by the API routes. Every object rejects unknown properties. */
export const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
export const id = { type: 'string', pattern: '^[a-f0-9]{32}$', minLength: 32, maxLength: 32 };
const stableVersion = { type: 'string', pattern: '^v[0-9]{1,4}\\.[0-9]{1,4}\\.[0-9]{1,4}$', maxLength: 16 };
export const version = { anyOf: [stableVersion, { type: 'string', pattern: '^dev-[a-f0-9]{12}$', maxLength: 16 }] };
export const password = { type: 'string', minLength: 1, maxLength: 1024 };
export const nodeName = { type: 'string', minLength: 1, maxLength: 120, pattern: '^[^\\x00-\\x1f\\x7f]+$' };
export const cookies = { type: 'string', maxLength: 48000 };
/** An account ID or the built-in Yandex account. */
export const accountId = { anyOf: [id, { const: 'yandex' }] };
const nodeUrl = { type: 'string', maxLength: 500 };
const mode = { enum: ['l3', 'l4'] };
const account_id = { anyOf: [accountId, { type: 'null' }] };
const max_accounts = object({ server: id, client: id });
const max = object(
  {
    server_token: { type: 'string', minLength: 100, maxLength: 4000 },
    client_token: { type: 'string', minLength: 100, maxLength: 4000 },
    server_uid: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
  },
  [],
);

/** Every job the API accepts; the worker validates the meaning, this only the shape. */
export const jobSchema = {
  oneOf: [
    object({ kind: { const: 'system.prepare-l3' } }),
    object({ kind: { enum: ['cups.resource', 'mailru.resource'] }, account_id: id, name: nodeName }),
    object({ kind: { const: 'yandex.upload' }, cookies, account_id: accountId }, ['kind', 'cookies']),
    object({ kind: { enum: ['yandex.refresh', 'yandex.logout'] }, account_id: accountId }, ['kind']),
    object(
      {
        kind: { const: 'yandex.resource' },
        transport: { enum: ['telemost', 'boards', 'vyandex'] },
        name: { type: 'string', minLength: 1, maxLength: 100 },
        account_id: accountId,
      },
      ['kind', 'transport', 'name'],
    ),
    object(
      {
        kind: { const: 'node.create' },
        name: nodeName,
        transport: { enum: ['telemost', 'boards', 'vyandex', 'oneme', 'mailru', 'cupsonline', 'yandex'] },
        url: nodeUrl,
        mode,
        start: { type: 'boolean' },
        cookies,
        account_id,
        max,
        max_accounts,
        version,
      },
      ['kind', 'name', 'transport', 'url', 'mode', 'start'],
    ),
    object(
      {
        kind: { const: 'node.duplicate' },
        source_id: id,
        name: nodeName,
        url: nodeUrl,
        start: { type: 'boolean' },
        max,
        max_accounts,
        account_id,
        cookies,
      },
      ['kind', 'source_id', 'name', 'url', 'start'],
    ),
    object(
      { kind: { const: 'node.configure' }, node_id: id, url: nodeUrl, mode, cookies, account_id, max, max_accounts },
      ['kind', 'node_id', 'url', 'mode'],
    ),
    object({ kind: { enum: ['node.start', 'node.stop', 'node.restart', 'node.restore'] }, node_id: id }),
    object({ kind: { const: 'node.engine' }, node_id: id, version }),
    object({ kind: { const: 'node.engine-rollback' }, node_id: id }),
    object({ kind: { enum: ['node.delete', 'node.purge'] }, node_id: id, confirm: id }),
    object({ kind: { const: 'engine.install' }, version: stableVersion }),
    object({
      kind: { const: 'engine.experimental' },
      confirm: { type: 'string', pattern: '^[a-f0-9]{64}$', maxLength: 64 },
    }),
    object({ kind: { const: 'node.rename' }, node_id: id, name: nodeName }),
  ],
};
