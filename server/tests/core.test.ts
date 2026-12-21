import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  statSync,
  copyFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LEGACY_YANDEX_ACCOUNT_ID, Registry } from '../core/registry.js';
import { buildApp } from '../app.js';

function root(t: { after: (fn: () => void) => void }) {
  const path = mkdtempSync(join(tmpdir(), 'openflux-ts-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('same transport, independent rename, persistence and rollback', (t) => {
  const path = root(t);
  const registry = new Registry(path);
  try {
    const a = registry.createNode('Телемост', 'telemost');
    const b = registry.createNode('Телемост', 'telemost');
    assert.notEqual(a, b);
    registry.renameNode(a, 'Дом');
    assert.equal(registry.listNodes().find((n) => n.id === b)?.name, 'Телемост');
    assert.throws(() =>
      registry.transaction((db) => {
        db.prepare('DELETE FROM nodes WHERE id=?').run(a);
        throw new Error('interrupted');
      }),
    );
    assert.equal(registry.listNodes().length, 2);
    assert.throws(() => registry.renameNode('f'.repeat(32), 'Missing'));
  } finally {
    registry.close();
  }
  const reopened = new Registry(path);
  try {
    assert.equal(reopened.listNodes().length, 2);
  } finally {
    reopened.close();
  }
});

test('registry keeps separate Yandex and MAX profiles across restarts', (t) => {
  const path = root(t);
  const registry = new Registry(path);
  const legacyId = LEGACY_YANDEX_ACCOUNT_ID;
  try {
    const other = registry.createAccount('yandex', '  Рабочий  ');
    const max = registry.createAccount('max', 'Рабочий');
    assert.notEqual(other.id, max.id);
    assert.notEqual(other.id, legacyId);
    assert.equal(other.name, 'Рабочий');
    assert.equal(registry.layout.accountDirectory(other.id), join(path, 'data/accounts', other.id));
    registry.renameAccount(legacyId, 'Дом');
    assert.throws(() => registry.renameAccount('missing', 'Дом'));
    assert.throws(() => registry.createAccount('max', ' '));
    assert.throws(() => registry.layout.accountDirectory('../outside'));
    symlinkSync(tmpdir(), join(registry.layout.accounts, other.id));
    assert.throws(() => registry.layout.accountDirectory(other.id));
  } finally {
    registry.close();
  }
  const reopened = new Registry(path);
  try {
    assert.deepEqual(
      reopened
        .listAccounts()
        .map(({ provider, name }) => [provider, name])
        .sort(),
      [
        ['max', 'Рабочий'],
        ['yandex', 'Дом'],
        ['yandex', 'Рабочий'],
      ],
    );
  } finally {
    reopened.close();
  }
});

test('v6 account binding survives migration, restoring a backup and migrating again', (t) => {
  const path = root(t);
  const initial = new Registry(path);
  const database = initial.layout.database;
  const account = join(initial.layout.accounts, 'yandex');
  const node = initial.createNode('Доска', 'boards');
  const revision = 'a'.repeat(32);
  const revDir = join(initial.layout.nodeDirectory(node), 'revisions', revision);
  try {
    initial.transaction((db) => {
      db.exec('DROP TABLE accounts; PRAGMA user_version=6');
      db.prepare('INSERT INTO managed_nodes VALUES (?,?,?,?,?,?,?)').run(
        node,
        'v0.17.1',
        'l4',
        'ready',
        revision,
        'resource',
        null,
      );
    });
    mkdirSync(account, { mode: 0o700 });
    writeFileSync(join(account, 'cookies.txt'), 'test-cookie', { mode: 0o600 });
    mkdirSync(revDir, { recursive: true });
    writeFileSync(join(revDir, 'account-id'), 'yandex\n');
    symlinkSync('revisions/' + revision, join(initial.layout.nodeDirectory(node), 'current'));
  } finally {
    initial.close();
  }
  const backup = join(path, 'v6.sqlite3');
  copyFileSync(database, backup);
  function verifyUpgrade() {
    const registry = new Registry(path);
    try {
      assert.deepEqual(
        registry.listAccounts().map((a) => ({ ...a })),
        [{ id: 'yandex', provider: 'yandex', name: 'Основной Яндекс' }],
      );
      const bound = readFileSync(join(registry.layout.nodeDirectory(node), 'current/account-id'), 'utf8').trim();
      assert.equal(readFileSync(join(registry.layout.accountDirectory(bound), 'cookies.txt'), 'utf8'), 'test-cookie');
    } finally {
      registry.close();
    }
  }
  verifyUpgrade();
  verifyUpgrade();
  copyFileSync(backup, database);
  const restored = new DatabaseSync(database, { readOnly: true });
  try {
    assert.equal(restored.prepare('PRAGMA user_version').get()!.user_version, 6);
    assert.equal(restored.prepare("SELECT 1 FROM sqlite_master WHERE name='accounts'").get(), undefined);
  } finally {
    restored.close();
  }
  verifyUpgrade();
});

test('backup/restore with permissions and protection from overwrite', async (t) => {
  const path = root(t);
  const registry = new Registry(path);
  try {
    registry.createNode('Volga', 'vyandex');
    const snapshot = join(path, 'data/backups/snapshot.sqlite3');
    await registry.backup(snapshot);
    registry.createNode('Volga 2', 'vyandex');
    await assert.rejects(registry.backup(registry.layout.database));
    const restoredPath = join(path, 'restored');
    mkdirSync(join(restoredPath, 'data'), { recursive: true });
    copyFileSync(snapshot, join(restoredPath, 'data/panel.sqlite3'));
    const restored = new Registry(restoredPath);
    try {
      assert.equal(restored.listNodes().length, 1);
    } finally {
      restored.close();
    }
    assert.equal(statSync(snapshot).mode & 0o777, 0o600);
    assert.equal(statSync(registry.layout.data).mode & 0o777, 0o700);
  } finally {
    registry.close();
  }
});

test('future schema is rejected without rewriting database', (t) => {
  const path = root(t);
  const registry = new Registry(path);
  registry.transaction((db) => db.exec('PRAGMA user_version=999'));
  const file = registry.layout.database;
  registry.close();
  const before = readFileSync(file);
  assert.throws(() => new Registry(path), /newer/);
  assert.deepEqual(readFileSync(file), before);
});

test('invalid identifiers, names and symlink state paths rejected', (t) => {
  const path = root(t);
  const registry = new Registry(path);
  try {
    for (const id of ['../outside', '/tmp/test', 'a'.repeat(32) + '\n'])
      assert.throws(() => registry.layout.nodeDirectory(id));
    for (const name of ['', '\nsecret', 'x'.repeat(121)]) assert.throws(() => registry.createNode(name, 'boards'));
    assert.throws(() => registry.createNode('test', 'boards\n'));
    symlinkSync(tmpdir(), join(registry.layout.nodes, 'b'.repeat(32)));
    assert.throws(() => registry.layout.nodeDirectory('b'.repeat(32)));
  } finally {
    registry.close();
  }
  const alias = join(path, 'alias');
  symlinkSync(path, alias);
  assert.throws(() => new Registry(join(alias, 'child')));
});

test('unauthenticated API denies registry and rejects hostile hosts/origins', async (t) => {
  const path = root(t);
  const registry = new Registry(path);
  registry.createNode('One', 'boards');
  registry.createNode('Two', 'boards');
  registry.close();
  const app = await buildApp({ installation: path });
  try {
    const response = await app.inject({ url: '/api/nodes', headers: { host: 'localhost' } });
    assert.equal(response.statusCode, 401);
    assert.equal((await app.inject({ url: '/api/nodes', headers: { host: 'attacker.example' } })).statusCode, 403);
    assert.equal(
      (await app.inject({ url: '/api/nodes', headers: { host: 'localhost', origin: 'https://attacker.example' } }))
        .statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/nodes', headers: { host: 'localhost' }, payload: {} })).statusCode,
      403,
    );
  } finally {
    await app.close();
  }
});

test('v7 upgrade preserves account IDs and adds Mail.ru to the provider constraint', (t) => {
  const path = root(t),
    before = new Registry(path);
  const max = before.createAccount('max', 'Сервер MAX');
  const previous = before.listAccounts();
  before.transaction((db) =>
    db.exec(`ALTER TABLE accounts RENAME TO seed_accounts;
    CREATE TABLE accounts (id TEXT PRIMARY KEY,provider TEXT CHECK(provider IN ('yandex','max')),name TEXT NOT NULL);
    INSERT INTO accounts SELECT * FROM seed_accounts;
    DROP TABLE seed_accounts;
    PRAGMA user_version=7;`),
  );
  before.close();
  const after = new Registry(path);
  try {
    assert.deepEqual(after.listAccounts(), previous);
    assert.equal(after.getAccount(max.id)?.provider, 'max');
    assert.equal(after.createAccount('mailru', 'Почта').provider, 'mailru');
  } finally {
    after.close();
  }
});

test('schema 10 drops records imported from the Python panel and keeps managed nodes', (t) => {
  const path = root(t);
  const initial = new Registry(path);
  const managed = initial.createNode('Работает', 'telemost');
  const imported = initial.createNode('oneme', 'oneme');
  try {
    initial.transaction((db) => {
      db.prepare('INSERT INTO managed_nodes VALUES (?,?,?,?,?,?,?)').run(
        managed,
        'v0.17.1',
        'l3',
        'ready',
        null,
        'resource',
        null,
      );
      db.exec(`CREATE TABLE import_batches (id TEXT PRIMARY KEY, source_key TEXT NOT NULL UNIQUE,
        fingerprint TEXT NOT NULL, manifest_sha256 TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '');
      CREATE TABLE imported_nodes (node_id TEXT PRIMARY KEY REFERENCES nodes(id),
        batch_id TEXT NOT NULL REFERENCES import_batches(id), legacy_name TEXT NOT NULL,
        legacy_active TEXT NOT NULL, legacy_enabled TEXT NOT NULL, requires_review INTEGER NOT NULL);
      INSERT INTO import_batches VALUES ('batch','source','print','sum','');
      PRAGMA user_version=9;`);
      db.prepare("INSERT INTO imported_nodes VALUES (?, 'batch', 'oneme', 'inactive', 'disabled', 0)").run(imported);
      db.prepare("INSERT INTO imported_nodes VALUES (?, 'batch', 'telemost', 'inactive', 'disabled', 0)").run(managed);
    });
  } finally {
    initial.close();
  }
  const registry = new Registry(path);
  try {
    assert.deepEqual(
      registry.listNodes().map((n) => n.id),
      [managed],
    );
    const tables = registry.transaction((db) =>
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'import%'").all(),
    );
    assert.equal(tables.length, 0);
  } finally {
    registry.close();
  }
});
