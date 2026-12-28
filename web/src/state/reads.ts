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
  /** Node pages also show engine, L3 and account readiness. */
  setup: boolean;
}

const query = (params: Record<string, string>) => new URLSearchParams(params).toString();

/**
 * @param poll A timed re-read rather than a visit: job history is then read only while
 *   something is in progress.
 */
export function readPlan(path: string, route: LocationQuery, poll: boolean, jobsPending: boolean): ReadPlan {
  const nodePage = path === '/nodes' || path.startsWith('/nodes/');
  const accountPage = path === '/accounts' || path.startsWith('/accounts/');
  const devicePage = path === '/device';
  const known = nodePage || accountPage || devicePage || path === '/actions';
  const kind: TableKind | undefined = path === '/accounts' ? 'accounts' : path === '/actions' ? 'jobs' : undefined;
  const table = kind && { kind, query: parseListQuery(kind, route) };
  const tableParams = table ? '?' + query(listParams(table.query)) : '';
  return {
    // The first-run checklist on the device page shows whether there is an account.
    accounts:
      accountPage || (devicePage && !poll) ? '/api/accounts' + (kind === 'accounts' ? tableParams : '') : undefined,
    jobs:
      known && (!poll || path === '/actions' || jobsPending)
        ? '/api/jobs' + (kind === 'jobs' ? tableParams : '')
        : undefined,
    nodes: nodePage
      ? '/api/nodes' + (path === '/nodes' ? '?' + query(nodeListParams(parseNodeListQuery(route))) : '')
      : undefined,
    deleted: path.startsWith('/nodes/'),
    table,
    setup: nodePage,
  };
}

/**
 * Milliseconds until the page is read again, or null when nothing on it changes by itself.
 * Node pages and the action history refresh slowly; anything in progress, quickly.
 */
export function pollDelay(path: string, busy: boolean): number | null {
  const known =
    ['/nodes', '/device', '/actions', '/accounts'].includes(path) ||
    path.startsWith('/nodes/') ||
    path.startsWith('/accounts/');
  if (!known) return null;
  if (busy) return 5000;
  return path === '/nodes' || path.startsWith('/nodes/') || path === '/actions' ? 10000 : null;
}
