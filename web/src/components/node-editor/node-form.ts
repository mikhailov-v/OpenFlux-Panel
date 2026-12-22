/**
 * The node editor's rules without the component: which account a transport uses, what the
 * form sends, and the texts that differ by provider. Pure functions, tested without a page.
 */
import type {
  AccountProvider,
  AccountSummary,
  ExitMode,
  JobInput,
  MaxAccountPair,
  MaxCredentials,
  TransportType,
} from '../../../../shared/models';

export type EditorKind = 'create' | 'configure' | 'duplicate';

export const transportOptions: { title: string; value: TransportType }[] = [
  { title: 'Яндекс Телемост', value: 'telemost' },
  { title: 'Яндекс Доска', value: 'boards' },
  { title: 'Яндекс Документы (Volga)', value: 'vyandex' },
  { title: 'MAX', value: 'oneme' },
  { title: 'Mail.ru Docs', value: 'mailru' },
  { title: 'Cups.online', value: 'cupsonline' },
];
export const modeOptions: { title: string; value: ExitMode }[] = [
  { title: 'L3 — основной режим для Linux', value: 'l3' },
  { title: 'L4 — альтернативный режим', value: 'l4' },
];

export function providerOf(transport: TransportType): AccountProvider {
  if (transport === 'cupsonline') return 'cups';
  if (transport === 'mailru') return 'mailru';
  if (transport === 'oneme') return 'max';
  return 'yandex';
}
/** Mail.ru and Cups.online nodes always work through a configured account of the service. */
export const usesServiceAccount = (provider: AccountProvider) => provider === 'cups' || provider === 'mailru';

/** Texts of the editor that depend on where the node's resource lives. */
export const providerTexts: Record<
  AccountProvider,
  { account: string; automatic: string; url: string; progress: string; unconfirmed: string }
> = {
  yandex: {
    account: 'Яндекса',
    automatic: 'Создать ресурс автоматически',
    url: 'Ссылка на встречу, доску или документ',
    progress: 'Создаём ресурс в Яндексе…',
    unconfirmed: 'Создание требует проверки. Результат сохранён в разделе аккаунта Яндекса.',
  },
  mailru: {
    account: 'Mail.ru',
    automatic: 'Создать документ автоматически',
    url: 'Публичная ссылка на документ Mail.ru',
    progress: 'Создаём документ в Облаке Mail.ru…',
    unconfirmed: 'Создание документа ещё не подтверждено. Проверьте результат повторно.',
  },
  cups: {
    account: 'Cups.online',
    automatic: 'Создать комнату автоматически',
    url: 'Ссылка на комнату Cups.online',
    progress: 'Создаём комнату Cups.online…',
    unconfirmed: 'Проверьте результат создания комнаты в Cups.online.',
  },
  max: { account: 'MAX', automatic: '', url: '', progress: '', unconfirmed: '' },
};

export const profileTitle = (a: AccountSummary) =>
  a.name + (a.user?.login ? ' · ' + a.user.login : a.viewer_id ? ' · ' + a.viewer_id : '');

/** MAX accounts of a node: chosen from saved profiles, or entered by hand. */
export interface MaxForm {
  manual: boolean;
  serverId: string;
  clientId: string;
  serverUid: string;
  serverToken: string;
  clientToken: string;
}
export const emptyMax = (): MaxForm => ({
  manual: false,
  serverId: '',
  clientId: '',
  serverUid: '',
  serverToken: '',
  clientToken: '',
});

/**
 * Profiles that can serve: the server side needs a viewerId, and a copy must not reuse
 * the server account of the node it copies.
 */
export function maxServers(profiles: AccountSummary[], kind: EditorKind, sourceUid?: string) {
  return profiles.filter((a) => a.viewer_id && (kind !== 'duplicate' || a.viewer_id !== sourceUid));
}
/** The client is a different account than the server, also by viewerId. */
export function maxClients(profiles: AccountSummary[], server: AccountSummary | undefined) {
  return profiles.filter((a) => a.id !== server?.id && (!a.viewer_id || a.viewer_id !== server?.viewer_id));
}

/** The account part of a node request. */
export interface ConnectionForm {
  transport: TransportType;
  /** Mail.ru or Cups.online account. */
  serviceAccount: string;
  yandex: string;
  max: MaxForm;
  cookies: string;
  /** The saved node is bound to an account; choosing none unbinds it. */
  hadAccount: boolean;
}
type Connection = {
  account_id?: string | null;
  cookies?: string;
  max_accounts?: MaxAccountPair;
  max?: Partial<MaxCredentials>;
};

export function connectionFields(form: ConnectionForm): Connection {
  const provider = providerOf(form.transport);
  if (usesServiceAccount(provider)) return { account_id: form.serviceAccount };
  if (provider === 'max') {
    const { max } = form;
    if (!max.manual) return { max_accounts: { server: max.serverId, client: max.clientId } };
    return {
      max: {
        server_uid: max.serverUid.trim(),
        ...(max.serverToken ? { server_token: max.serverToken.trim() } : {}),
        ...(max.clientToken ? { client_token: max.clientToken.trim() } : {}),
      },
    };
  }
  if (form.yandex) return { account_id: form.yandex };
  return {
    ...(form.hadAccount ? { account_id: null } : {}),
    ...(form.transport === 'vyandex' && form.cookies ? { cookies: form.cookies } : {}),
  };
}

export interface NodeFields {
  name: string;
  transport: TransportType;
  url: string;
  mode: ExitMode;
  start: boolean;
}
/** The job the editor queues. MAX nodes have no URL: the accounts are the address. */
export function nodeJob(
  kind: EditorKind,
  nodeId: string | undefined,
  fields: NodeFields,
  connection: Connection,
  /** The engine of a new node; left out, the panel takes the newest installed. */
  version?: string,
): JobInput {
  const url = fields.transport === 'oneme' ? '' : fields.url.trim();
  if (kind === 'create') return { kind: 'node.create', ...fields, url, ...connection, ...(version ? { version } : {}) };
  if (kind === 'duplicate')
    return {
      kind: 'node.duplicate',
      source_id: nodeId!,
      name: fields.name,
      url,
      start: fields.start,
      ...connection,
    };
  return { kind: 'node.configure', node_id: nodeId!, url, mode: fields.mode, ...connection };
}
