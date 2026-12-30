/**
 * What a page reads from the API, and how often it reads it again.
 * Pure functions of the route and of what is in progress, so they are tested without a browser.
 */
import type { LocationQuery } from 'vue-router';
import { listParams, parseListQuery, type ListQuery } from '../../../shared/panel-lists';
import { nodeListParams, parseNodeListQuery } from '../../../shared/node-list';

/** Pages with a paged table read from the server. */
export type TableKind = 'accounts' | 'jobs';

export interface ReadPlan {
  /** URL of the account list, when the page shows accounts. */
  accounts?: string;
  jobs?: string;
  nodes?: string;
  /** Deleted nodes too: a node page may show one of them. */
  deleted: boolean;
  /** The paged table of the page, whose page number the server may correct. */
  table?: { kind: TableKind; query: ListQuery };
  /** The overview and node pages also show engine, L3 and account readiness. */
  setup: boolean;
}

const query = (params: Record<string, string>) => new URLSearchParams(params).toString();

/**
 * @param poll A timed re-read rather than a visit: job history is then read only while
 *   something is in progress.
 */
export function readPlan(path: string, route: LocationQuery, poll: boolean, jobsPending: boolean): ReadPlan {
  const overview = path === '/';
  const nodePage = path === '/nodes' || path.startsWith('/nodes/');
  const accountPage = path === '/accounts' || path.startsWith('/accounts/');
  const known = overview || nodePage || accountPage || path === '/device' || path === '/actions';
  const kind: TableKind | undefined = path === '/accounts' ? 'accounts' : path === '/actions' ? 'jobs' : undefined;
  const table = kind && { kind, query: parseListQuery(kind, route) };
  const tableParams = table ? '?' + query(listParams(table.query)) : '';
  return {
    accounts: accountPage ? '/api/accounts' + (kind === 'accounts' ? tableParams : '') : undefined,
    jobs:
      known && (!poll || path === '/actions' || jobsPending)
        ? '/api/jobs' + (kind === 'jobs' ? tableParams : '')
        : undefined,
    nodes:
      nodePage || overview
        ? '/api/nodes' + (path === '/nodes' ? '?' + query(nodeListParams(parseNodeListQuery(route))) : '')
        : undefined,
    deleted: path.startsWith('/nodes/'),
    table,
    setup: nodePage || overview,
  };
}

/**
 * Milliseconds until the page is read again, or null when nothing on it changes by itself.
 * The overview, node pages and the action history refresh slowly; anything in progress, quickly.
 */
export function pollDelay(path: string, busy: boolean): number | null {
  const known =
    ['/', '/nodes', '/device', '/actions', '/accounts'].includes(path) ||
    path.startsWith('/nodes/') ||
    path.startsWith('/accounts/');
  if (!known) return null;
  if (busy) return 5000;
  return ['/', '/nodes', '/actions'].includes(path) || path.startsWith('/nodes/') ? 10000 : null;
}
