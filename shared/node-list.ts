import type { ManagedNode } from './models.js';

export const transportTitles: Record<string, string> = {
  cupsonline: 'Cups.online',
  telemost: 'Яндекс Телемост',
  boards: 'Яндекс Доска',
  vyandex: 'Яндекс Документы',
  oneme: 'MAX',
  mailru: 'Mail.ru Docs',
};
export const nodeFilters = {
  deletion: [
    ['present', 'Скрыть'],
    ['deleted', 'Только удалённые'],
    ['all', 'Показать вместе с остальными'],
  ],
  status: [
    ['all', 'Любое'],
    ['running', 'Работают'],
    ['stopped', 'Остановлены'],
    ['failed', 'С ошибкой'],
    ['pending', 'Запускаются или останавливаются'],
    ['unknown', 'Нет данных'],
  ],
  management: [
    ['all', 'Все'],
    ['blocked', 'Нужно восстановить управление'],
  ],
  mode: [
    ['all', 'Все'],
    ['l3', 'L3'],
    ['l4', 'L4'],
  ],
  enabled: [
    ['all', 'Любой'],
    ['yes', 'Включён'],
    ['no', 'Выключен'],
  ],
} as const;
/** The state the list filters by: what systemd reports about the node's service. */
export type NodeState = 'running' | 'stopped' | 'failed' | 'pending' | 'unknown';
export function nodeState({ service }: Pick<ManagedNode, 'service'>): NodeState {
  if (service === 'active') return 'running';
  if (service === 'inactive') return 'stopped';
  if (service === 'failed') return 'failed';
  return ['activating', 'deactivating', 'reloading'].includes(service) ? 'pending' : 'unknown';
}
export interface NodeListQuery {
  q: string;
  deletion: 'present' | 'deleted' | 'all';
  status: NodeState | 'all';
  transport: string;
  management: 'all' | 'blocked';
  mode: 'all' | 'l3' | 'l4';
  enabled: 'all' | 'yes' | 'no';
  engine: string;
  page: number;
  size: number;
  sort: 'name' | 'transport' | 'service' | 'mode' | 'engine_version' | 'created_at';
  order: 'asc' | 'desc';
}
export interface NodeListResult {
  nodes: ManagedNode[];
  /** Nodes matching the filters. */
  total: number;
  /** All nodes, deleted included, before any filter. */
  count: number;
  /** Deleted nodes before any filter. */
  deleted: number;
  query: NodeListQuery;
  engines: string[];
}
export function parseNodeListQuery(raw: Record<string, unknown>): NodeListQuery {
  const str = (key: string) => (typeof raw[key] === 'string' ? raw[key] : '');
  const choice = <T extends string>(key: string, values: readonly T[], fallback: T): T =>
    values.includes(str(key) as T) ? (str(key) as T) : fallback;
  const deletion = choice(
    'deletion',
    nodeFilters.deletion.map((v) => v[0]),
    'present',
  );
  return {
    q: str('q').trim().slice(0, 120),
    deletion,
    status: choice(
      'status',
      nodeFilters.status.map((v) => v[0]),
      'all',
    ),
    transport: choice('transport', ['all', ...Object.keys(transportTitles)], 'all'),
    management: choice(
      'management',
      nodeFilters.management.map((v) => v[0]),
      'all',
    ),
    mode: choice(
      'mode',
      nodeFilters.mode.map((v) => v[0]),
      'all',
    ),
    enabled: choice(
      'enabled',
      nodeFilters.enabled.map((v) => v[0]),
      'all',
    ),
    engine: /^(?:v\d{1,4}\.\d{1,4}\.\d{1,4}|dev-[a-f0-9]{12})$/.test(str('engine')) ? str('engine') : 'all',
    page: /^[1-9]\d{0,6}$/.test(str('page')) ? Number(str('page')) : 1,
    size: [10, 25, 50, 100].includes(Number(str('size'))) ? Number(str('size')) : 25,
    sort: choice('sort', ['name', 'transport', 'service', 'mode', 'engine_version', 'created_at'], 'name'),
    order: choice('order', ['asc', 'desc'], 'asc'),
  };
}
export function nodeListParams(query: NodeListQuery): Record<string, string> {
  return Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)]));
}
export function selectNodeList(all: ManagedNode[], query: NodeListQuery): NodeListResult {
  const term = query.q.toLocaleLowerCase('ru');
  const filtered = all.filter((n) => {
    if (query.deletion !== 'all' && (n.lifecycle === 'deleted') !== (query.deletion === 'deleted')) return false;
    if (query.status !== 'all' && nodeState(n) !== query.status) return false;
    return (
      (!term ||
        [n.name, n.id, n.transport, transportTitles[n.transport] ?? '']
          .join(' ')
          .toLocaleLowerCase('ru')
          .includes(term)) &&
      (query.transport === 'all' || n.transport === query.transport) &&
      (query.management === 'all' || n.blocked) &&
      (query.mode === 'all' || n.mode === query.mode) &&
      (query.engine === 'all' || n.engine_version === query.engine) &&
      (query.enabled === 'all' ||
        (typeof n.enabled === 'boolean' && n.service !== 'unknown' && n.enabled === (query.enabled === 'yes')))
    );
  });
  const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });
  filtered.sort((a, b) => {
    const value = (n: ManagedNode) =>
      query.sort === 'transport' ? (transportTitles[n.transport] ?? n.transport) : String(n[query.sort] ?? '');
    return (collator.compare(value(a), value(b)) || a.id.localeCompare(b.id)) * (query.order === 'desc' ? -1 : 1);
  });
  const page = Math.min(query.page, Math.max(1, Math.ceil(filtered.length / query.size)));
  return {
    nodes: filtered.slice((page - 1) * query.size, page * query.size),
    total: filtered.length,
    count: all.length,
    deleted: all.filter((n) => n.lifecycle === 'deleted').length,
    query: { ...query, page },
    engines: [...new Set(all.flatMap((n) => (n.engine_version ? [n.engine_version] : [])))].sort(collator.compare),
  };
}
