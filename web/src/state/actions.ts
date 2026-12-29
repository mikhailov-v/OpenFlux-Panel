import { ref } from 'vue';
import type { Router } from 'vue-router';
import type { JobInput, ManagedNode, NodeProfile } from '../../../shared/models';
import { ApiError, errorText, isQuiet } from '../api';
import { requestKey } from '../utils/request-key';
import type { Dialogs } from './dialogs';
import type { PageData } from './page-data';
import type { SessionState } from './session';

/** Jobs and node requests started from the node pages and dialogs. */
export function createActions(sessionState: SessionState, page: PageData, dialogs: Dialogs, router: Router) {
  const { api } = sessionState;
  const { error } = page;
  const actionBusy = ref(false);
  /** Idempotency keys by request body, kept until the server accepts the job: a retry repeats it. */
  const keys = new Map<string, string>();
  const current = () => sessionState.generation();

  /** Runs `request` unless another action is in progress; drops the outcome if the session ended. */
  async function run(request: () => Promise<void>, failure: (e: unknown) => string) {
    actionBusy.value = true;
    error.value = '';
    const owner = current();
    try {
      await request();
    } catch (e) {
      if (owner === current() && !isQuiet(e)) error.value = failure(e);
    } finally {
      if (owner === current()) actionBusy.value = false;
    }
  }

  async function action(input: JobInput) {
    const body = JSON.stringify(input);
    if (!keys.has(body)) keys.set(body, requestKey());
    await run(
      async () => {
        const owner = current();
        await api.post('/api/jobs', input, { key: keys.get(body) });
        if (owner !== current()) return;
        keys.delete(body);
        dialogs.purgeTarget.value = null;
        dialogs.deleteTarget.value = null;
        dialogs.renameTarget.value = null;
        await page.refresh();
      },
      (e) =>
        errorText(
          e,
          'Не удалось выполнить действие',
          'Нет ответа панели. Повторите действие, чтобы узнать его результат.',
        ),
    );
  }
  /** The client link and QR code; shown only if the owner is still on the same page. */
  async function showProfile(node: ManagedNode) {
    const route = router.currentRoute.value.fullPath;
    await run(
      async () => {
        const owner = current();
        const value = await api.post<NodeProfile>('/api/nodes/' + node.id + '/share', {});
        if (owner === current() && route === router.currentRoute.value.fullPath) dialogs.profile.value = value;
      },
      (e) => errorText(e, 'Не удалось получить профиль', 'Не удалось получить профиль.'),
    );
  }
  async function recover(node: ManagedNode) {
    await run(
      async () => {
        const owner = current();
        await api.post('/api/nodes/' + node.id + '/reconcile', { confirm: node.id });
        if (owner === current()) await page.refresh();
      },
      (e) =>
        e instanceof ApiError
          ? 'Не удалось восстановить управление. Проверьте доступность службы и повторите.'
          : 'Нет ответа панели. Повторите проверку.',
    );
  }
  /** The node editor queued its job. */
  async function submitted() {
    dialogs.editor.value = null;
    await page.refresh();
  }
  function reset() {
    actionBusy.value = false;
    keys.clear();
  }
  return { actionBusy, action, showProfile, recover, submitted, reset };
}
