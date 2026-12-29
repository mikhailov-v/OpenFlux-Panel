import type { Route } from '@playwright/test';
import type { AccountSummary, JobRecord } from '../../shared/models';
import { parseListQuery, selectAccounts, selectJobs } from '../../shared/panel-lists';
export const accountsUrl = /\/api\/accounts(?:\?.*)?$/;
export const jobsUrl = /\/api\/jobs(?:\?.*)?$/;
export function accountReply(route: Route, accounts: AccountSummary[]) {
  const url = new URL(route.request().url());
  return route.fulfill({
    json: url.search
      ? selectAccounts(accounts, parseListQuery('accounts', Object.fromEntries(url.searchParams)))
      : { accounts },
  });
}
export function jobReply(route: Route, jobs: Partial<JobRecord>[]) {
  const url = new URL(route.request().url());
  const nodes = [
    { id: 'a'.repeat(32), name: 'Дом' },
    { id: 'b'.repeat(32), name: 'Архивная нода' },
  ];
  return route.fulfill({
    json: url.search
      ? selectJobs(jobs as JobRecord[], parseListQuery('jobs', Object.fromEntries(url.searchParams)), nodes, [
          { id: 'yandex', name: 'Основной Яндекс' },
        ])
      : { jobs },
  });
}
