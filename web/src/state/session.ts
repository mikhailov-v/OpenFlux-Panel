import { ref, type Ref } from 'vue';
import type { PanelSession } from '../../../shared/models';
import { ApiError, createApiClient, isQuiet } from '../api';

/**
 * Sign-in state of this browser tab and the API client bound to it.
 * Other parts of the state hook into the start and the end of a session.
 */
export function createSession(error: Ref<string>) {
  const session = ref<PanelSession>({ logged_in: false, password_set: true });
  const ready = ref(false),
    signing = ref(false),
    password = ref(''),
    loginError = ref('');
  /** Yandex sign-in attempts by account id: the server keeps them for this session only. */
  const loginAttempts = new Map<string, string>();
  const started: (() => Promise<void>)[] = [],
    ended: (() => void)[] = [];
  /** Changes when a session ends, so that answers for the previous one are dropped. */
  let generation = 0;
  const api = createApiClient({ csrf: () => session.value.csrf, ended: () => clearSession() });

  function clearSession() {
    generation++;
    ready.value = true;
    session.value = { logged_in: false, password_set: session.value.password_set };
    password.value = '';
    loginAttempts.clear();
    for (const hook of ended) hook();
  }
  async function initialize() {
    ready.value = false;
    loginError.value = '';
    const current = generation;
    try {
      const value = await api.get<PanelSession>('/api/session');
      if (current !== generation) return;
      session.value = value;
      if (value.logged_in) for (const hook of started) await hook();
      if (current === generation) ready.value = true;
    } catch {
      if (current === generation) loginError.value = 'Панель недоступна. Повторите попытку.';
    }
  }
  async function login() {
    signing.value = true;
    loginError.value = '';
    try {
      const attempt = api.post('/api/login', { password: password.value });
      password.value = '';
      await attempt;
      await initialize();
    } catch (e) {
      loginError.value = !(e instanceof ApiError)
        ? 'Панель недоступна. Повторите попытку.'
        : e.status === 429
          ? 'Слишком много попыток. Подождите минуту.'
          : e.status === 403
            ? 'Неверный пароль.'
            : 'Не удалось войти. Повторите попытку.';
    } finally {
      password.value = '';
      signing.value = false;
    }
  }
  async function logout() {
    signing.value = true;
    try {
      await api.post('/api/logout', {});
      clearSession();
    } catch (e) {
      // A 401 means the session is already gone, and the client has ended it.
      if (!isQuiet(e)) error.value = 'Не удалось выйти. Повторите попытку.';
    } finally {
      signing.value = false;
    }
  }
  return {
    api,
    session,
    ready,
    signing,
    password,
    loginError,
    loginAttempts,
    initialize,
    login,
    logout,
    clearSession,
    /** Identifies the current session; compare before using an answer that arrived later. */
    generation: () => generation,
    /** Runs after sign-in, before the panel is shown. */
    onStart: (hook: () => Promise<void>) => void started.push(hook),
    /** Runs when the session ends: sign-out, a 401 or unmounting. */
    onEnd: (hook: () => void) => void ended.push(hook),
  };
}
export type SessionState = ReturnType<typeof createSession>;
