// The API client runs without a page: these tests call it with a recorded fetch.
import { expect, test } from '@playwright/test';
import { ApiError, createApiClient, errorText, isQuiet } from '../src/api';

interface Sent {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  signal: AbortSignal | undefined;
}

function setup(reply: (sent: Sent) => Response | Promise<Response>, csrf: { value?: string } = { value: 'token' }) {
  const sent: Sent[] = [];
  let ended = 0;
  const api = createApiClient(
    { csrf: () => csrf.value, ended: () => void ended++ },
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request: Sent = {
        // The client always requests a path string.
        path: input as string,
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body as string | undefined,
        signal: init?.signal ?? undefined,
      };
      sent.push(request);
      return reply(request);
    },
  );
  return { api, sent, csrf, ended: () => ended };
}
const json = (value: unknown, status = 200) => Response.json(value, { status });

test('reads send no write headers and return the parsed body', async () => {
  const { api, sent } = setup(() => json({ enabled: true }));
  expect(await api.get<{ enabled: boolean }>('/api/watchdog')).toEqual({ enabled: true });
  expect(sent[0]).toMatchObject({ path: '/api/watchdog', method: 'GET', headers: {}, body: undefined });
});

test('writes carry the panel header, the CSRF token and the job key', async () => {
  const { api, sent } = setup(() => json({ id: 'job' }));
  await api.post('/api/jobs', { kind: 'node.start', node_id: 'n1' }, { key: 'k1' });
  expect(sent[0]!.headers).toEqual({
    'Content-Type': 'application/json',
    'X-Panel': '1',
    'X-CSRF-Token': 'token',
    'Idempotency-Key': 'k1',
  });
  expect(JSON.parse(sent[0]!.body!)).toEqual({ kind: 'node.start', node_id: 'n1' });
});

test('a write before sign-in has no CSRF header', async () => {
  const { api, sent } = setup(() => json({ ok: true }), {});
  await api.post('/api/login', { password: 'secret' });
  expect(sent[0]!.headers['X-CSRF-Token']).toBeUndefined();
});

test('a rejection becomes an ApiError with the server text and code', async () => {
  const { api } = setup(() => json({ error: 'Неверный пароль', code: 'invalid_password' }, 403));
  const error = await api.post('/api/backup', { password: 'x' }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ status: 403, code: 'invalid_password', message: 'Неверный пароль' });
  expect(errorText(error, 'запасной')).toBe('Неверный пароль');
  expect(isQuiet(error)).toBe(false);
});

test('a rejection without a JSON body falls back to the caller text', async () => {
  const { api } = setup(() => new Response('Bad gateway', { status: 502 }));
  const error = await api.get('/api/metrics').catch((e: unknown) => e);
  expect(error).toMatchObject({ status: 502, code: undefined, message: '' });
  expect(errorText(error, 'Не удалось загрузить')).toBe('Не удалось загрузить');
});

test('401 ends the current session once and is quiet', async () => {
  const { api, ended } = setup(() => json({ error: 'Требуется вход', code: 'unauthorized' }, 401));
  const error = await api.get('/api/nodes').catch((e: unknown) => e);
  expect(ended()).toBe(1);
  expect(isQuiet(error)).toBe(true);
});

test('401 for a request of an earlier session does not end the new one', async () => {
  let answer!: (response: Response) => void;
  const { api, csrf, ended } = setup(() => new Promise<Response>((resolve) => (answer = resolve)));
  const request = api.get('/api/nodes').catch((e: unknown) => e);
  csrf.value = 'new-session';
  answer(json({ error: 'Требуется вход' }, 401));
  expect(isQuiet(await request)).toBe(true);
  expect(ended()).toBe(0);
});

test('no answer is reported as offline; a timeout is not quiet, a cancel is', async () => {
  const offline = setup(() => Promise.reject(new TypeError('Failed to fetch')));
  const failure = await offline.api.get('/api/nodes').catch((e: unknown) => e);
  expect(errorText(failure, 'отказ', 'нет ответа')).toBe('нет ответа');

  // Like fetch, the double never answers and rejects with the reason its signal was aborted for.
  const hanging = () =>
    setup(
      (sent) =>
        new Promise<Response>((_resolve, reject) =>
          sent.signal?.addEventListener('abort', () => reject(sent.signal!.reason as Error)),
        ),
    );
  const timeout = await hanging()
    .api.get('/api/nodes', { timeout: 10 })
    .catch((e: unknown) => e);
  expect(timeout).toMatchObject({ name: 'TimeoutError' });
  expect(isQuiet(timeout)).toBe(false);

  const controller = new AbortController();
  const cancelled = hanging()
    .api.get('/api/nodes', { signal: controller.signal, timeout: 5000 })
    .catch((e: unknown) => e);
  controller.abort();
  expect(isQuiet(await cancelled)).toBe(true);
});
