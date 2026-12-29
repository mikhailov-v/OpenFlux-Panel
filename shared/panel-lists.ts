import type { AccountSummary, JobRecord } from './models.js';
import { operations, states } from './job-labels.js';

export type ListKind = 'accounts' | 'jobs' | 'journal';
export interface ListQuery {
  q: string;
  sort: string;
  order: 'asc' | 'desc';
  page: number;
  size: number;
}
const sortKeys = {
  journal: ['updated_at', 'operation', 'status'],
  accounts: ['name', 'service', 'identity', 'status', 'count'],
  jobs: ['priority', 'created_at', 'operation', 'object', 'status'],
};
export function parseListQuery(kind: ListKind, raw: Record<string, unknown>): ListQuery {
  const sort = typeof raw.sort === 'string' && sortKeys[kind].includes(raw.sort) ? raw.sort : sortKeys[kind][0]!;
  return {
    q: typeof raw.q === 'string' ? raw.q.trim().slice(0, 120) : '',
    sort,
    order: raw.order === 'desc' || (raw.order !== 'asc' && kind !== 'accounts') ? 'desc' : 'asc',
    page: typeof raw.page === 'string' && /^[1-9]\d{0,6}$/.test(raw.page) ? Number(raw.page) : 1,
    size: typeof raw.size === 'string' && [10, 25, 50, 100].includes(Number(raw.size)) ? Number(raw.size) : 25,
  };
}
export function listParams(query: ListQuery) {
  return { ...query, page: String(query.page), size: String(query.size) };
}
const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });
function selectPage<T extends { id: string }>(
  all: T[],
  query: ListQuery,
  fields: (row: T) => Record<string, string | number>,
  priority?: (row: T) => number,
) {
  const term = query.q.toLocaleLowerCase('ru');
  const matches = all
    .map((row) => ({ row, values: fields(row) }))
    .filter(
      ({ values }) =>
        !term || Object.values(values).some((value) => String(value).toLocaleLowerCase('ru').includes(term)),
    );
  matches.sort((a, b) => {
    const rank = query.sort === 'priority' && priority ? priority(b.row) - priority(a.row) : 0;
    const key = query.sort === 'priority' ? 'created_at' : query.sort;
    return (
      rank ||
      (collator.compare(String(a.values[key] ?? ''), String(b.values[key] ?? '')) || a.row.id.localeCompare(b.row.id)) *
        (query.order === 'desc' ? -1 : 1)
    );
  });
  const total = matches.length,
    page = Math.min(query.page, Math.max(1, Math.ceil(total / query.size)));
  return {
    items: matches.slice((page - 1) * query.size, page * query.size).map(({ row }) => row),
    total,
    query: { ...query, page },
  };
}
function accountStatus(a: AccountSummary) {
  if (a.blocked) return 'Требуется проверка';
  if (a.busy) return 'Выполняется операция';
  if (a.provider === 'cups') return a.configured ? 'Вход сохранён' : 'Нужен вход';
  if (a.provider === 'mailru') return a.configured ? 'Cookies сохранены' : 'Нужен вход';
  if (a.provider === 'max') return a.configured ? 'Токен сохранён' : 'Нужен токен';
  return a.signed_in ? 'Вход выполнен' : 'Нужен вход';
}
export function selectAccounts(all: AccountSummary[], query: ListQuery) {
  const rows = all.map((a) => ({
    ...a,
    service: { cups: 'Cups.online', max: 'MAX', mailru: 'Mail.ru', yandex: 'Яндекс' }[a.provider],
    identity: (a.provider === 'max' ? a.viewer_id : a.user?.login || a.expected_login) || '—',
    status: accountStatus(a),
    count: a.linked_nodes.filter((n) => !n.deleted).length,
  }));
  const { items, ...meta } = selectPage(rows, query, ({ name, service, identity, status, count }) => ({
    name,
    service,
    identity,
    status,
    count,
  }));
  return { accounts: items, ...meta, busy: all.some((a) => a.busy && !a.blocked) };
}
type Named = { id: string; name: string };
export type JobTarget = { label: string; to?: string };
export function selectJobs(all: JobRecord[], query: ListQuery, nodes: Named[], accounts: Named[]) {
  const names = new Map([
    ...nodes.map((n) => ['/nodes/' + n.id, n.name] as const),
    ...accounts.map((a) => ['/accounts/' + a.id, a.name] as const),
  ]);
  function target(job: JobRecord): JobTarget {
    const id = job.node_id || job.account_id;
    if (!id) return { label: 'Устройство', to: '/device' };
    const to = (job.node_id ? '/nodes/' : '/accounts/') + id,
      name = names.get(to);
    return name ? { label: name, to } : { label: (job.node_id ? 'Нода' : 'Аккаунт') + ' · ' + id.slice(0, 8) };
  }
  const active = (job: JobRecord) => job.state === 'running' || job.state === 'queued';
  const rows = all.map((job) => ({ ...job, target: target(job) }));
  const { items, ...meta } = selectPage(
    rows,
    query,
    (job) => ({
      created_at: job.created_at,
      operation: operations[job.kind] || 'Операция',
      object: job.target.label,
      status: states[job.state]!,
    }),
    (job) => Number(active(job)),
  );
  return { jobs: items, ...meta, busy: all.some(active) };
}
export type AccountsTable = ReturnType<typeof selectAccounts> & { unreadable_nodes?: string[] };
export type JobsTable = ReturnType<typeof selectJobs>;

export function selectNodeEvents(events: JobRecord[], query: ListQuery) {
  const { items, ...meta } = selectPage(events, query, (job) => ({
    updated_at: job.updated_at,
    operation: operations[job.kind] || 'Операция',
    status: states[job.state]!,
  }));
  return { events: items, ...meta };
}
export type JournalTable = ReturnType<typeof selectNodeEvents>;
