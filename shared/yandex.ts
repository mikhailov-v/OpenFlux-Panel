/** Responses of the Yandex account API (`/api/yandex`, `/api/accounts/:id/yandex`), shared by the server and the web app. */
import type { JobState } from './models.js';

export type YandexTransport = 'telemost' | 'boards' | 'vyandex';

export interface YandexIdentity {
  uid: string;
  login: string;
  name: string;
}

/** A Telemost meeting, a Boards board or a Disk file the account created for a node. */
export interface YandexResource {
  url: string;
  path?: string;
  api_expiration_at?: number | null;
}

export type YandexRemoteLogout = 'pending' | 'revoked' | 'unconfirmed';

export interface YandexAccountStatus {
  id: string;
  signed_in: boolean;
  user: (YandexIdentity & { checked_at?: number }) | undefined;
  expected_login: string;
  busy: boolean;
  blocked: boolean;
  remote_logout: string | null;
  nodes: string[];
}

export type YandexLoginState = 'starting' | 'waiting' | 'confirmed' | 'done' | 'cancelled' | 'expired' | 'error';

export interface YandexLoginStart {
  attempt_id: string;
  state: YandexLoginState;
  expires_at: number;
}

export interface YandexLoginStatus {
  state: YandexLoginState;
  expires_at: number;
  link?: string;
  qr?: string;
  user?: YandexIdentity;
  error?: string;
}

export interface YandexJobResult {
  state: JobState;
  /** The owner has seen an interrupted result, and it no longer blocks the account. */
  reviewed: boolean;
  step: string | undefined;
  error: string | undefined;
  resource: Partial<YandexResource> | undefined;
  transport: YandexTransport | undefined;
  name: string | undefined;
  remote_logout: YandexRemoteLogout | undefined;
}
