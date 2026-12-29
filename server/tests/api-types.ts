// Response shapes the HTTP tests read; the rest comes from the shared types the interface uses.
export type { JobRecord, PanelSession } from '../../shared/models.js';
export type { NodeListResult } from '../../shared/node-list.js';
export type { AccountsTable, JobsTable } from '../../shared/panel-lists.js';
export type { YandexAccountStatus } from '../../shared/yandex.js';
export type { DeviceMetrics } from '../../shared/metrics.js';

/** Body of every rejected request (server/http/security.ts). */
export interface ApiErrorBody {
  error: string;
  code: string;
}
/** A created object: account, job. */
export interface Created {
  id: string;
}
export interface AdapterCatalog {
  adapters: { type: string; profile: string; automatic_resource: boolean }[];
}
