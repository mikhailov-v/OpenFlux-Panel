/**
 * State of the panel app, in four parts with one provider:
 * - useSession: sign-in and the API client;
 * - usePageData: server data of the open page, its polling and the page message;
 * - useDialogs: the node editor, confirmations and profiles;
 * - useActions: jobs and node requests started from the pages.
 */
import { inject, onMounted, onUnmounted, provide, ref, watch, type InjectionKey } from 'vue';
import { useRouter } from 'vue-router';
import { createActions } from './actions';
import { createDialogs, type Dialogs } from './dialogs';
import { createPageData, type PageData } from './page-data';
import { createSession, type SessionState } from './session';

type Actions = ReturnType<typeof createActions>;
const sessionKey: InjectionKey<SessionState> = Symbol('session'),
  pageKey: InjectionKey<PageData> = Symbol('page data'),
  dialogsKey: InjectionKey<Dialogs> = Symbol('dialogs'),
  actionsKey: InjectionKey<Actions> = Symbol('actions');

/** Creates the state for the app root and ties it to the route and the tab's visibility. */
export function providePanel() {
  const router = useRouter();
  const error = ref('');
  const session = createSession(error);
  const page = createPageData(session, router, error);
  const dialogs = createDialogs(router, page.engineReady);
  const actions = createActions(session, page, dialogs, router);
  session.onStart(page.refresh);
  session.onEnd(() => {
    page.reset();
    dialogs.reset();
    actions.reset();
  });

  watch(
    () => router.currentRoute.value.fullPath,
    (to, from) => {
      page.pause();
      dialogs.routeChanged(to, from);
      // Changing only the query (a filter, a page of a table) keeps the poll rhythm.
      if (session.session.value.logged_in) void page.update(from.split('?')[0] === router.currentRoute.value.path);
    },
  );
  function visibilityChanged() {
    if (document.visibilityState !== 'visible') page.pause();
    else if (session.session.value.logged_in) void page.refresh();
  }
  onMounted(async () => {
    document.addEventListener('visibilitychange', visibilityChanged);
    await session.initialize();
  });
  onUnmounted(() => {
    document.removeEventListener('visibilitychange', visibilityChanged);
    session.clearSession();
  });

  provide(sessionKey, session);
  provide(pageKey, page);
  provide(dialogsKey, dialogs);
  provide(actionsKey, actions);
  return session;
}

function use<T>(key: InjectionKey<T>): T {
  const value = inject(key);
  if (!value) throw Error('providePanel() missing above this component');
  return value;
}
export const useSession = () => use(sessionKey);
export const usePageData = () => use(pageKey);
export const useDialogs = () => use(dialogsKey);
export const useActions = () => use(actionsKey);
/** The API client of the current session. */
export const useApi = () => use(sessionKey).api;
