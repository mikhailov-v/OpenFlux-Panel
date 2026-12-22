import type { Route } from '@playwright/test';
import type { ManagedNode } from '../../shared/models';
import { parseNodeListQuery, selectNodeList } from '../../shared/node-list';
export const nodeListUrl = /\/api\/nodes(?:\?.*)?$/;
export function nodeListReply(route: Route, nodes: Partial<ManagedNode>[]) {
  const url = new URL(route.request().url());
  return route.fulfill({
    json: url.search
      ? selectNodeList(nodes as ManagedNode[], parseNodeListQuery(Object.fromEntries(url.searchParams)))
      : { nodes },
  });
}
