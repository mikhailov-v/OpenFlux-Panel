import { onMounted, onUnmounted, ref, watch } from 'vue';
import type { YandexJobInput } from '../../../shared/models';
import type { YandexAccountStatus, YandexJobResult, YandexLoginStart, YandexLoginStatus } from '../../../shared/yandex';
import { usePageData, useSession } from '../state';
import { requestKey } from '../utils/request-key';
import { ApiError, errorText, isQuiet } from '../api';
export function useYandex(id: string) {
  const session = useSession();
  const page = usePageData();
  const base = id === 'yandex' ? '/api/yandex' : '/api/accounts/' + id + '/yandex';
  const account = ref<YandexAccountStatus | null>(null),
    attempt = ref<YandexLoginStatus | null>(null),
    attemptId = ref(session.loginAttempts.get(id) ?? ''),
    expected = ref(''),
    error = ref(''),
    busy = ref(false),
    upload = ref(''),
    showUpload = ref(false),
    logoutConfirm = ref(false);
  const results = ref<Record<string, YandexJobResult>>({});
  let alive = true,
    timer: ReturnType<typeof setInterval>,
    lastBody = '',
    key = '',
    polling = false,
    expectedLoaded = false;
  const controller = new AbortController();
  let readController = new AbortController();
  /** A read when `body` is absent; a write otherwise, as a job with an idempotency key when `job` is set. */
  async function request<T>(path: string, body?: unknown, job = false): Promise<T> {
    const text = body === undefined ? undefined : JSON.stringify(body);
    if (job && text !== lastBody) {
      lastBody = text!;
      key = requestKey();
    }
    const signal = body === undefined ? readController.signal : controller.signal;
    const data =
      body === undefined
        ? await session.api.get<T>(path, { signal })
        : await session.api.post<T>(path, body, { signal, key: job ? key : undefined });
    // The page closed or a newer read replaced this one: its answer is no longer wanted.
    if (!alive || signal.aborted) throw new DOMException('Superseded', 'AbortError');
    return data;
  }
  /** The login attempt, or null once the server has forgotten it. */
  async function loginStatus(attempt: string) {
    try {
      return await request<YandexLoginStatus>(base + '/login/' + attempt);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }
  async function refresh(replace = false) {
    if (!alive || (polling && !replace)) return;
    if (replace) {
      readController.abort();
      readController = new AbortController();
    }
    polling = true;
    const current = readController;
    try {
      const status = await request<YandexAccountStatus>(base);
      account.value = status;
      if (!expectedLoaded) {
        expected.value = status.expected_login ?? '';
        expectedLoaded = true;
      }
      if (attemptId.value) {
        const pending = attemptId.value;
        const login = await loginStatus(pending);
        if (pending === attemptId.value) {
          attempt.value = login;
          if (!login) {
            session.loginAttempts.delete(id);
            attemptId.value = '';
          }
        }
      }
      for (const job of page.jobs.value
        .filter(
          (j) =>
            // Results of jobs started on another device belong to that session.
            j.own !== false &&
            (j.account_id ?? 'yandex') === id &&
            (j.kind === 'yandex.resource' || (j.kind.startsWith('yandex.') && j.state === 'interrupted')),
        )
        .slice(0, 8)) {
        if (
          !results.value[job.id] ||
          ['queued', 'running'].includes(results.value[job.id]!.state) ||
          results.value[job.id]!.state !== job.state
        )
          results.value[job.id] = await request<YandexJobResult>(base + '/results/' + job.id);
      }
    } catch (e) {
      if (alive && !current.signal.aborted && !isQuiet(e))
        error.value = errorText(e, 'Не удалось загрузить состояние аккаунта', 'Нет ответа панели');
    } finally {
      if (current === readController) polling = false;
    }
  }
  async function action(fn: () => Promise<void>) {
    busy.value = true;
    error.value = '';
    try {
      await fn();
      await refresh(true);
    } catch (e) {
      if (alive && !isQuiet(e)) error.value = errorText(e, 'Не удалось выполнить действие', 'Нет ответа панели');
    } finally {
      if (alive) busy.value = false;
    }
  }
  async function begin() {
    await action(async () => {
      await request(base + '/settings', { expected_login: expected.value.trim() });
      const a = await request<YandexLoginStart>(base + '/login', {});
      attemptId.value = a.attempt_id;
      attempt.value = { state: a.state, expires_at: a.expires_at };
      session.loginAttempts.set(id, a.attempt_id);
    });
  }
  async function loginAction(which: 'accept' | 'cancel') {
    await action(async () => {
      await request(base + '/login/' + attemptId.value + '/' + which, {});
      session.loginAttempts.delete(id);
      attemptId.value = '';
      attempt.value = null;
      if (which === 'accept') void page.refresh();
    });
  }
  async function enqueue(body: YandexJobInput) {
    await action(async () => {
      await request('/api/jobs', { ...body, account_id: id }, true);
      lastBody = '';
      key = '';
      upload.value = '';
      showUpload.value = false;
      logoutConfirm.value = false;
      void page.refresh();
    });
  }
  async function reconcile() {
    await action(async () => {
      await request(base + '/reconcile', { confirm: id });
      void page.refresh();
    });
  }
  async function acknowledge(id: string) {
    await action(async () => {
      await request(base + '/results/' + id + '/acknowledge', { confirm: id });
      delete results.value[id];
      void page.refresh();
    });
  }
  watch(
    () => page.jobs.value.map((j) => j.id + ':' + j.state).join(','),
    () => void refresh(),
  );
  onMounted(async () => {
    await refresh();
    if (!alive) return;
    timer = setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        ((account.value?.busy && !account.value.blocked) || attemptId.value)
      )
        void refresh();
    }, 3000);
  });
  onUnmounted(() => {
    alive = false;
    clearInterval(timer);
    controller.abort();
    readController.abort();
    attempt.value = null;
    upload.value = '';
    results.value = {};
  });

  return {
    reconcile,
    account,
    attempt,
    attemptId,
    expected,
    error,
    busy,
    upload,
    showUpload,
    logoutConfirm,
    results,
    begin,
    loginAction,
    enqueue,
    acknowledge,
  };
}
