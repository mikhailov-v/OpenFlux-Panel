// Rules of the node editor: pure functions, tested without a page.
import { expect, test } from '@playwright/test';
import type { AccountSummary } from '../../shared/models';
import {
  connectionFields,
  emptyMax,
  maxClients,
  maxServers,
  nodeJob,
  providerOf,
  type ConnectionForm,
} from '../src/components/node-editor/node-form';

const form = (overrides: Partial<ConnectionForm>): ConnectionForm => ({
  transport: 'telemost',
  serviceAccount: '',
  yandex: '',
  max: emptyMax(),
  cookies: '',
  hadAccount: false,
  ...overrides,
});
const profile = (id: string, viewer_id?: string) => ({ id, name: id, viewer_id }) as AccountSummary;

test('each transport uses the account of its service', () => {
  expect(providerOf('telemost')).toBe('yandex');
  expect(providerOf('vyandex')).toBe('yandex');
  expect(providerOf('oneme')).toBe('max');
  expect(providerOf('mailru')).toBe('mailru');
  expect(providerOf('cupsonline')).toBe('cups');
});

test('a Yandex node sends its account, or unbinds it, or sends its own cookies', () => {
  expect(connectionFields(form({ yandex: 'y1' }))).toEqual({ account_id: 'y1' });
  expect(connectionFields(form({ hadAccount: true }))).toEqual({ account_id: null });
  expect(connectionFields(form({ transport: 'vyandex', cookies: 'jar' }))).toEqual({ cookies: 'jar' });
  // Cookies belong to Volga only.
  expect(connectionFields(form({ cookies: 'jar' }))).toEqual({});
});

test('Mail.ru and Cups.online nodes always send the service account', () => {
  expect(connectionFields(form({ transport: 'cupsonline', serviceAccount: 'c1', yandex: 'y1' }))).toEqual({
    account_id: 'c1',
  });
});

test('a MAX node sends a profile pair, or trimmed tokens without empty ones', () => {
  const pair = { ...emptyMax(), serverId: 's', clientId: 'c' };
  expect(connectionFields(form({ transport: 'oneme', max: pair }))).toEqual({
    max_accounts: { server: 's', client: 'c' },
  });
  const manual = { ...emptyMax(), manual: true, serverUid: ' 42 ', serverToken: ' token ' };
  expect(connectionFields(form({ transport: 'oneme', max: manual }))).toEqual({
    max: { server_uid: '42', server_token: 'token' },
  });
});

test('MAX servers need a viewerId; a copy and the client may not reuse the server account', () => {
  const profiles = [profile('a', '1'), profile('b', '2'), profile('c')];
  expect(maxServers(profiles, 'create').map((a) => a.id)).toEqual(['a', 'b']);
  expect(maxServers(profiles, 'duplicate', '1').map((a) => a.id)).toEqual(['b']);
  expect(maxClients([...profiles, profile('d', '1')], profiles[0]).map((a) => a.id)).toEqual(['b', 'c']);
});

test('the job matches the editor: MAX has no URL, a copy keeps the source mode', () => {
  const fields = { name: 'n', transport: 'oneme' as const, url: ' x ', mode: 'l4' as const, start: true };
  expect(nodeJob('create', undefined, fields, {})).toEqual({ kind: 'node.create', ...fields, url: '' });
  expect(nodeJob('duplicate', 'src', { ...fields, transport: 'telemost' }, {})).toEqual({
    kind: 'node.duplicate',
    source_id: 'src',
    name: 'n',
    url: 'x',
    start: true,
  });
  expect(nodeJob('configure', 'id', { ...fields, transport: 'boards' }, { account_id: 'y' })).toEqual({
    kind: 'node.configure',
    node_id: 'id',
    url: 'x',
    mode: 'l4',
    account_id: 'y',
  });
});
