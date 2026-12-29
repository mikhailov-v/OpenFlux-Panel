import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMailruDocument, MailruDocuments } from '../core/mailru-documents.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Registry } from '../core/registry.js';
import { Jobs } from '../core/jobs.js';
import { saveMailruProfile } from '../core/account-profiles.js';
import { parseOwn } from '../core/json.js';

test('Mail.ru creates, shares and checks the editable document with the selected session', async () => {
  const requests: string[] = [];
  const file = 'Тест.docx',
    link = 'Abc/Def';
  const server: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    assert.equal(url.origin, 'https://cloud.mail.ru');
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('cookie'), 'Mpop=test-session');
    if (url.pathname.endsWith('tokens/csrf'))
      return Response.json({ body: { token: 'test-token' }, email: 'test@example.invalid' });
    assert.equal(headers.get('x-csrf-token'), 'test-token');
    if (url.pathname === '/api/v2/weblinks/editable/on') {
      const req = new Request(input, init);
      assert.match(req.headers.get('content-type') ?? '', /^application\/x-www-form-urlencoded/);
      assert.deepEqual(Object.fromEntries(await req.formData()), { weblink: link, token: 'test-token' });
      return Response.json({ status: 200, body: {} });
    }
    const body = parseOwn<{ home?: string; public?: string }>(String(init?.body));
    switch (url.pathname) {
      case '/api/v3/document/create':
        assert.equal(body.home, '/' + file);
        return Response.json({ name: file });
      case '/api/v4/file/publish':
        assert.equal(body.home, '/' + file);
        return Response.json({ body: link });
      case '/api/v4/r7/edit':
        assert.equal(body.public, '/' + link);
        return Response.json({ document: { key: 'key', permissions: { edit: true } }, editorConfig: { mode: 'edit' } });
      default:
        throw Error('Unexpected request');
    }
  };
  let result = '';
  await createMailruDocument(
    { Mpop: 'test-session' },
    file,
    (stage, url) => {
      if (stage === 'complete') result = url!;
    },
    server,
  );
  assert.equal(requests.length, 5);
  assert.equal(result, 'https://cloud.mail.ru/public/Abc/Def');
  const stages: string[] = [];
  await assert.rejects(
    createMailruDocument(
      { Mpop: 'test-session' },
      file,
      (stage) => stages.push(stage),
      (input, init) =>
        String(input).endsWith('editable/on') ? Promise.resolve(Response.json({ status: 403 })) : server(input, init),
    ),
  );
  assert.deepEqual(stages, ['create', 'publish', 'editable']);
  let completed = false;
  await assert.rejects(
    createMailruDocument(
      { Mpop: 'test-session' },
      file,
      (stage) => {
        if (stage === 'complete') completed = true;
      },
      (input, init) =>
        String(input).endsWith('r7/edit')
          ? Promise.resolve(
              Response.json({ document: { key: 'key', permissions: { edit: false } }, editorConfig: { mode: 'view' } }),
            )
          : server(input, init),
    ),
  );
  assert.equal(completed, false);
});

test('Mail.ru retries use the original job and results are scoped to session and profile', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-mail-test-'));
  const registry = new Registry(root);
  t.after(() => {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  const jobs = new Jobs(registry),
    docs = new MailruDocuments(registry, jobs);
  const account = registry.createAccount('mailru', 'Почта');
  assert.throws(() => docs.enqueue('owner', 'key', account.id, 'Тест'), /Войдите в выбранный аккаунт Mail.ru/);
  saveMailruProfile(
    registry,
    account.id,
    ['cloud.mail.ru', 'FALSE', '/', 'TRUE', '0', 'Mpop', 'test-session'].join('\t'),
  );
  const job = docs.enqueue('owner', 'key', account.id, 'Тест');
  assert.equal(docs.enqueue('owner', 'key', account.id, 'Тест').id, job.id);
  assert.throws(() => docs.result('other', account.id, job.id));
  assert.throws(() => docs.result('owner', 'yandex', job.id));
  assert.throws(() => docs.enqueue('owner', 'key', account.id, 'Другой'), /ключ/);
  assert.equal(await docs.handler().reconcile(job), 'safe');
  assert.equal(docs.result('owner', account.id, job.id).resource, undefined);
});
