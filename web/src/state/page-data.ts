import { computed, ref, type Ref } from 'vue';
import type { Router } from 'vue-router';
import type { AccountsTable, JobsTable } from '../../../shared/panel-lists';
import { listParams } from '../../../shared/panel-lists';
import type { NodeListResult } from '../../../shared/node-list';
import type { AccountSummary, EngineStatus, JobRecord, L3Status, ManagedNode } from '../../../shared/models';
import { isQuiet } from '../api';
import { pollDelay, readPlan } from './reads';
import type { SessionState } from './session';
import { installedVersions } from '../utils/engine';

const READ_TIMEOUT = 8000;
const active = (job: JobRecord) => job.state === 'queued' || job.state === 'running';

/**
 * Server data of the open page: read on every visit, then polled while the page shows
 * something that changes by itself. Reads of a page that was left are cancelled.
 */
export function createPageData(sessionState: SessionState, router: Router, error: Ref<string>) {
  const { api, session } = sessionState;
  const accounts = ref<AccountSummary[]>([]),
    accountsTable = ref<AccountsTable | null>(null),
    jobs = ref<JobRecord[]>([]),
    jobsTable = ref<JobsTable | null>(null),
    nodes = ref<ManagedNode[]>([]),
    nodeTable = ref<NodeListResult | null>(null),
    /** Every node outside the trash, for the overview; `nodes` may hold a filtered page. */
    allNodes = ref<ManagedNode[] | null>(null),
    engine = ref<EngineStatus | null>(null),
    l3 = ref<L3Status | null>(null),
    loading = ref(false);
  const engineReady = computed(() => installedVersions(engine.value).length > 0);
  const path = () => router.currentRoute.value.path;
  const jobsPending = computed(() => (path() === '/actions' ? !!jobsTable.value?.busy : jobs.value.some(active)));
  const accountsBusy = computed(() =>
    path() === '/accounts'
      ? !!accountsTable.value?.busy
      : path().startsWith('/accounts/') && accounts.value.some((a) => a.busy && !a.blocked),
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Increments with every page read; an answer to an older one is dropped. */
  let generation = 0;
  let reads = new AbortController(),
    setupReads = new AbortController();
  const visible = () => document.visibilityState === 'visible';

  /** Engine, L3 and accounts: what creating a node depends on. */
  async function loadPrerequisites() {
    setupReads.abort();
    const current = (setupReads = new AbortController()),
      options = { signal: current.signal, timeout: READ_TIMEOUT },
      owner = sessionState.generation();
    try {
      const [e, l, profiles] = await Promise.all([
        api.get<EngineStatus>('/api/engines', options),
        api.get<L3Status>('/api/setup', options),
        api.get<AccountsTable>('/api/accounts', options),
      ]);
      if (owner !== sessionState.generation() || current.signal.aborted) return;
      engine.value = e;
      l3.value = l;
      accounts.value = profiles.accounts;
    } catch (e) {
      if (owner === sessionState.generation() && !current.signal.aborted && !isQuiet(e))
        error.value = 'Не удалось проверить движок, L3 и аккаунт. Повторите обновление.';
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (!session.value.logged_in || !visible()) return;
    const delay = pollDelay(path(), jobsPending.value || accountsBusy.value);
    if (delay !== null) timer = setTimeout(() => void update(true), delay);
  }

  /** Reads what the open page shows. A poll skips what a visit always reads. */
  async function update(poll: boolean) {
    clearTimeout(timer);
    if (!session.value.logged_in || !visible()) return;
    reads.abort();
    reads = new AbortController();
    const options = { signal: reads.signal, timeout: READ_TIMEOUT },
      current = ++generation,
      route = router.currentRoute.value,
      plan = readPlan(route.path, route.query, poll, jobsPending.value);
    loading.value = true;
    error.value = '';
    try {
      const [profiles, tasks, list, deleted] = await Promise.all([
        plan.accounts ? api.get<AccountsTable>(plan.accounts, options) : undefined,
        plan.jobs ? api.get<JobsTable>(plan.jobs, options) : undefined,
        plan.nodes ? api.get<NodeListResult>(plan.nodes, options) : undefined,
        plan.deleted ? api.get<{ nodes: ManagedNode[] }>('/api/nodes/deleted', options) : undefined,
      ]);
      if (current !== generation) return;
      const jobsChanged =
        !!tasks && jobs.value.map((j) => j.id + j.state).join() !== tasks.jobs.map((j) => j.id + j.state).join();
      if (profiles) {
        if (plan.table?.kind === 'accounts') accountsTable.value = profiles;
        else accounts.value = profiles.accounts;
      }
      if (tasks) {
        if (plan.table?.kind === 'jobs') jobsTable.value = tasks;
        else jobs.value = tasks.jobs;
      }
      // The server moves a page number past the end back to the last page; follow it in the URL.
      const table = plan.table?.kind === 'jobs' ? tasks : plan.table ? profiles : undefined;
      if (plan.table && table && table.query.page !== plan.table.query.page) {
        await router.replace({ path: route.path, query: listParams(table.query) });
        return;
      }
      if (list && route.path === '/') allNodes.value = list.nodes;
      else if (list) {
        nodes.value = deleted ? [...list.nodes, ...deleted.nodes] : list.nodes;
        if (route.path === '/nodes') nodeTable.value = list;
      }
      if (plan.setup && (!poll || jobsChanged || !engine.value || !l3.value)) await loadPrerequisites();
    } catch (e) {
      if (current === generation && !reads.signal.aborted && !isQuiet(e))
        error.value = 'Не удалось загрузить данные страницы. Проверьте подключение и повторите попытку.';
    } finally {
      if (current === generation) {
        loading.value = false;
        schedule();
      }
    }
  }

  /** Stops polling and drops reads in flight: the page is left or hidden. */
  function pause() {
    clearTimeout(timer);
    generation++;
    reads.abort();
    setupReads.abort();
    loading.value = false;
  }
  function reset() {
    pause();
    accounts.value = [];
    accountsTable.value = null;
    jobs.value = [];
    jobsTable.value = null;
    nodes.value = [];
    nodeTable.value = null;
    allNodes.value = null;
    engine.value = null;
    l3.value = null;
    error.value = '';
  }
  return {
    accounts,
    accountsTable,
    jobs,
    jobsTable,
    nodes,
    nodeTable,
    allNodes,
    engine,
    l3,
    engineReady,
    loading,
    /** The message shown above the page: a failed read or action. */
    error,
    refresh: () => update(false),
    update,
    loadPrerequisites,
    pause,
    reset,
  };
}
export type PageData = ReturnType<typeof createPageData>;
