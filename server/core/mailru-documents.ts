import { join } from 'node:path';
import { requireProfile, mailruConfigured } from './account-profiles.js';
import { ApiError } from './errors.js';
import { Jobs, JobFailure, type JobHandler, type StoredJob } from './jobs.js';
import { privateRead } from './node-files.js';
import type { Registry } from './registry.js';
import { num, obj, parseOutside, parseOwn, str } from './json.js';

const cloud = 'https://cloud.mail.ru';
type Stage = 'session' | 'create' | 'publish' | 'editable' | 'verify' | 'complete';
interface Operation {
  name: string;
  stage: Stage;
  filename?: string;
  url?: string;
  error?: string;
}

const messages: Record<Exclude<Stage, 'complete'>, string> = {
  session: 'Не удалось подтвердить вход в Облако. Проверьте соединение и войдите в выбранный аккаунт Mail.ru заново.',
  create: 'Облако не подтвердило создание документа.',
  publish: 'Не удалось получить публичную ссылку на документ.',
  editable: 'Облако не подтвердило доступ на редактирование по ссылке.',
  verify: 'Редактор Mail.ru не подтвердил открытие документа для редактирования.',
};

export async function openMailruSession(jar: Record<string, string>, request = fetch) {
  const cookie = Object.entries(jar)
    .map(([key, value]) => key + '=' + value)
    .join('; ');
  let token = '',
    email = '';
  async function post(version: number, method: string, body?: Record<string, unknown> | URLSearchParams) {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Cookie: cookie,
      Referer: cloud + '/home/',
      Origin: cloud,
      'X-Api-Version': String(version),
    };
    if (token) headers['X-CSRF-Token'] = token;
    if (email) headers['X-Email'] = email;
    if (body && !(body instanceof URLSearchParams)) headers['Content-Type'] = 'application/json';
    const response = await request(cloud + '/api/v' + version + '/' + method, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      ...(body ? { body: body instanceof URLSearchParams ? body : JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('Mail request failed');
    }
    if (response.status === 204) return {};
    const text = await response.text();
    const data = obj(text ? parseOutside(text) : {});
    const status = num(data.status);
    if (data.error || (status !== undefined && status >= 400)) throw Error('Mail operation failed');
    return data;
  }
  const session = await post(2, 'tokens/csrf');
  const csrf = str(obj(session.body).token);
  if (!csrf) throw Error('Mail session required');
  token = csrf;
  email = str(session.email) ?? email;
  return { email, token, post };
}

export async function createMailruDocument(
  jar: Record<string, string>,
  filename: string,
  checkpoint: (stage: Stage, url?: string) => void,
  request = fetch,
) {
  const { email, token, post } = await openMailruSession(jar, request);
  const home = '/' + filename;
  checkpoint('create');
  const created = await post(3, 'document/create', {
    home,
    platform: 'desktop_web',
    ...(email ? { 'x-email': email } : {}),
  });
  if (created.name !== filename) throw Error('Unexpected document name');
  checkpoint('publish');
  const published = await post(4, 'file/publish', { home });
  const link = str(published.body);
  if (!link || link.length > 450 || !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(link)) throw Error('Invalid public link');
  const url = cloud + '/public/' + link;
  checkpoint('editable', url);
  await post(2, 'weblinks/editable/on', new URLSearchParams({ weblink: link, token }));
  checkpoint('verify', url);
  const editor = await post(4, 'r7/edit', { 'x-email': 'anonym', public: '/' + link, platform: 'desktop_web' });
  const document = obj(editor.document),
    config = editor.editorConfig;
  if (
    !document.key ||
    obj(document.permissions).edit !== true ||
    !config ||
    (obj(config).mode !== undefined && obj(config).mode !== 'edit')
  )
    throw Error('Editor access required');
  checkpoint('complete', url);
}

export class MailruDocuments {
  constructor(
    private registry: Registry,
    private jobs: Jobs,
  ) {}

  enqueue(owner: string, key: string, id: string, name: string) {
    const request = JSON.stringify(['mailru.resource', id, name]);
    const previous = this.jobs.replay(owner, key, request);
    if (previous) return previous;
    requireProfile(this.registry, id, 'mailru');
    if (!mailruConfigured(this.registry, id))
      throw new ApiError(409, 'mailru_login_required', 'Войдите в выбранный аккаунт Mail.ru');
    const title = name.trim();
    if (!title || title.length > 120 || /[\x00-\x1f\x7f/\\]/.test(title))
      throw new ApiError(400, 'invalid_name', 'Укажите имя документа без косых черт и управляющих символов');
    return this.jobs.enqueue(owner, key, request, () => ({
      kind: 'mailru.resource',
      resource: 'account:' + id,
      payload: { name: title, stage: 'session' },
    }));
  }

  result(owner: string, id: string, jobId: string) {
    const job = this.jobs.get(owner, jobId);
    if (job.kind !== 'mailru.resource' || job.resource !== 'account:' + id)
      throw new ApiError(404, 'not_found', 'Задание Mail.ru не найдено');
    const op = parseOwn<Operation>(job.payload);
    return {
      state: job.state,
      resource: op.stage === 'complete' ? { url: op.url } : undefined,
      error: op.error ?? (job.state === 'interrupted' ? this.failure(op) : undefined),
      retryable: op.stage === 'session',
    };
  }

  private failure(op: Operation) {
    if (op.stage === 'complete') return undefined;
    return (
      messages[op.stage] +
      (op.filename && op.stage !== 'session'
        ? ' Проверьте файл «' + op.filename + '» в Облаке. Можно использовать готовую ссылку.'
        : '')
    );
  }

  handler(): JobHandler {
    // Each request owns a separate uniquely named document. Never repeat a remote write after restart.
    return {
      uncertain: false,
      run: (job) => this.execute(job),
      reconcile: async (job) => (parseOwn<Operation>(job.payload).stage === 'complete' ? true : 'safe'),
    };
  }

  private async execute(job: StoredJob) {
    const id = job.resource.slice('account:'.length);
    const op = parseOwn<Operation>(job.payload);
    const suffix = ' ' + job.id.slice(0, 16) + '.docx';
    const base = Array.from(op.name.replace(/\.docx$/i, ''));
    while (Buffer.byteLength(base.join('') + suffix) > 255) base.pop();
    op.filename = base.join('') + suffix;
    const save = () =>
      this.registry.transaction((db) =>
        db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(op), job.id),
      );
    try {
      const jar = parseOwn<Record<string, string>>(
        privateRead(join(this.registry.layout.accountDirectory(id), 'mailru.json'), 48000).toString(),
      );
      await createMailruDocument(jar, op.filename, (stage, url) => {
        op.stage = stage;
        if (url) op.url = url;
        save();
      });
    } catch {
      op.error = this.failure(op);
      save();
      if (op.stage === 'session') throw new JobFailure('resource_preflight_failed');
      throw Error('Mail.ru document incomplete');
    }
  }
}
