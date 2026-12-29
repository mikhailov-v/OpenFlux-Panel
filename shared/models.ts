export type AccountProvider = 'yandex' | 'max' | 'mailru' | 'cups';
export interface AccountRecord {
  id: string;
  provider: AccountProvider;
  name: string;
}

export interface AccountSummary extends AccountRecord {
  nodes: string[];
  linked_nodes: { id: string; name: string; deleted: boolean }[];
  user?: { login: string; uid: string; name: string };
  signed_in?: boolean;
  expected_login?: string;
  busy?: boolean;
  blocked?: boolean;
  configured?: boolean;
  viewer_id?: string;
}

export interface NodeRecord {
  id: string;
  name: string;
  transport: string;
  desired_state: 'stopped' | 'running';
  created_at: string;
  updated_at: string;
}

export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted';
export type YandexJobInput = { account_id?: string } & (
  | { kind: 'yandex.upload'; cookies: string }
  | { kind: 'yandex.refresh' | 'yandex.logout' }
  | { kind: 'yandex.resource'; transport: 'telemost' | 'boards' | 'vyandex'; name: string }
);
export interface MaxAccountPair {
  server: string;
  client: string;
}
export type JobInput =
  | { kind: 'system.prepare-l3' }
  | { kind: 'cups.resource'; account_id: string; name: string }
  | { kind: 'mailru.resource'; account_id: string; name: string }
  | YandexJobInput
  | { kind: 'engine.experimental'; confirm: string }
  | { kind: 'engine.install'; version: string }
  | { kind: 'node.engine'; node_id: string; version: string }
  | { kind: 'node.engine-rollback'; node_id: string }
  | { kind: 'node.rename'; node_id: string; name: string }
  | {
      kind: 'node.create';
      name: string;
      transport: TransportType;
      url: string;
      mode: ExitMode;
      start: boolean;
      cookies?: string;
      account_id?: string | null;
      max_accounts?: MaxAccountPair;
      max?: Partial<MaxCredentials>;
      /** Engine the node runs on; the newest installed supported version if left out. */
      version?: string;
    }
  | {
      kind: 'node.duplicate';
      source_id: string;
      account_id?: string | null;
      cookies?: string;
      name: string;
      url: string;
      start: boolean;
      max_accounts?: MaxAccountPair;
      max?: Partial<MaxCredentials>;
    }
  | {
      kind: 'node.configure';
      node_id: string;
      url: string;
      mode: ExitMode;
      cookies?: string;
      account_id?: string | null;
      max_accounts?: MaxAccountPair;
      max?: Partial<MaxCredentials>;
    }
  | { kind: 'node.start' | 'node.stop' | 'node.restart' | 'node.restore'; node_id: string }
  | { kind: 'node.delete' | 'node.purge'; node_id: string; confirm: string };
export interface JobRecord {
  account_id?: string;
  node_id?: string;
  id: string;
  kind: string;
  state: JobState;
  progress: string;
  created_at: string;
  updated_at: string;
  /** Submitted by the current session; only then its result can be read. */
  own?: boolean;
}
export interface PanelSession {
  logged_in: boolean;
  password_set: boolean;
  csrf?: string;
}

export type TransportType = 'telemost' | 'boards' | 'vyandex' | 'oneme' | 'mailru' | 'cupsonline';
export interface MaxCredentials {
  server_token: string;
  client_token: string;
  server_uid: string;
}
export type NodeProfile =
  | { kind?: 'link'; link: string; qr: string }
  | {
      kind: 'max';
      uid: string;
      uid_qr: string;
      client_token: string;
      key: string;
      token_qr: string | null;
      key_qr: string;
    };
export type ExitMode = 'l3' | 'l4';
/** Outcome of the watchdog's latest tunnel check; `disabled` when checks are turned off. */
export type NodeCheckStatus =
  | 'disabled'
  | 'pending'
  | 'warming_up'
  | 'healthy'
  | 'traffic_active'
  | 'network_unavailable'
  | 'probe_failed'
  | 'probe_blocked'
  | 'restarted'
  | 'interrupted'
  | 'skipped';
export interface NodeCheck {
  status: NodeCheckStatus;
  /** ISO time of the latest check, null before the first one. */
  checked_at: string | null;
  /** ISO time of the next scheduled check, null when checks are off. */
  next_at: string | null;
  /** Consecutive failed checks. */
  failures: number;
  /** Restarts by the watchdog since the node was first checked. */
  restarts: number;
}
export interface ManagedNode extends NodeRecord {
  engine_version: string;
  previous_engine?: string;
  mode: ExitMode;
  lifecycle: 'preparing' | 'ready' | 'error' | 'deleted';
  /** systemd ActiveState of the node's service, or `unknown` when it could not be read. */
  service: string;
  enabled: boolean;
  /** An interrupted job still holds the node: the owner has to recover control first. */
  blocked: boolean;
  last_error: string | null;
  /** Present for nodes the watchdog monitors: managed, ready and meant to run. */
  check?: NodeCheck;
}
/** One line of a node's systemd service journal. */
export interface NodeLogEntry {
  time: string;
  /** syslog priority: 0–3 errors, 4 warnings, 5–7 information. */
  priority: number;
  message: string;
}
export interface NodeSettings {
  account_id?: string;
  max_accounts?: MaxAccountPair;
  transport: TransportType;
  url: string;
  mode: ExitMode;
  max_uid?: string;
}

export interface L3Status {
  available: boolean;
  cap_net_raw: boolean;
  rule: boolean;
  persistent: boolean;
  monitoring: boolean;
  egress_ip: string;
  ready: boolean;
  checked_at: string;
  boot_id: string;
  error?: string;
}
export interface ExperimentalPreview {
  version: string;
  commit: string;
  date: string;
  passed: boolean | null;
  message: string;
  previous: string | null;
  nodes: { id: string; name: string; lifecycle: string }[];
  confirm: string;
}
export interface EngineStatus {
  damaged?: { version: string; architecture: string }[];
  experimental?: ExperimentalPreview | null;
  /** Whether the service that compiles the experimental engine is on this device. */
  can_build: boolean;
  installed: {
    version: string;
    architecture: string;
    sha256: string;
    source_commit: string;
    /** Absent for packages installed before the panel recorded it: the original project. */
    repository?: string;
  }[];
  supported: string[];
  /** The repository each supported version is installed from, `owner/name` on GitHub. */
  sources: Record<string, string>;
  architecture: string;
}
export interface PanelInstallation {
  version: string;
  stage: 'downloading' | 'installing' | 'done' | 'failed';
}
/** The daily look for a newer panel version. */
export interface PanelUpdateStatus {
  can_install?: boolean;
  installation?: PanelInstallation;
  enabled: boolean;
  /** The running panel's version. */
  current: string;
  /** Last answer; null before the first one. */
  checked_at: string | null;
  /** The announced latest version: `date` is YYYY-MM-DD, `notes` plain text. */
  latest: { version: string; date: string | null; notes: string } | null;
  /** The announced version is newer than the running one. */
  available: boolean;
  /** The last request got no usable answer; `latest` is from an earlier one. */
  failed: boolean;
}
