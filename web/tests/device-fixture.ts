import type { Page } from '@playwright/test';
export const readyEngine = {
  installed: [{ version: 'v0.18.0', architecture: 'amd64' }],
  supported: ['v0.18.0'],
  sources: { 'v0.18.0': 'OpenFluxTeam/OpenFlux' },
  architecture: 'amd64',
  can_build: true,
};
export const readyL3 = {
  available: true,
  cap_net_raw: true,
  rule: true,
  persistent: true,
  monitoring: true,
  ready: true,
  egress_ip: '192.168.0.50',
  checked_at: '2026-11-18T10:00:00Z',
  boot_id: 'test-boot',
};
export async function mockDevice(page: Page) {
  await page.route('**/api/accounts', (r) => r.fulfill({ json: { accounts: [] } }));
  await page.route('**/api/nodes/deleted', (r) => r.fulfill({ json: { nodes: [] } }));
  await page.route('**/api/metrics', (r) => r.fulfill({ json: readyMetrics }));
  await page.route('**/api/engines', (r) => r.fulfill({ json: readyEngine }));
  await page.route('**/api/setup', (r) => r.fulfill({ json: readyL3 }));
  await page.route('**/api/panel/updates', (r) => r.fulfill({ json: currentPanel }));
}

/** The daily check found nothing newer. */
export const currentPanel = {
  enabled: true,
  current: '0.3.0',
  checked_at: null,
  latest: null,
  available: false,
  failed: false,
};
export const readyMetrics = {
  measured_at: new Date().toISOString(),
  stale: false,
  errors: [],
  system: { name: 'Debian GNU/Linux 13', architecture: 'arm64', kernel: '6.12', cpu_count: 4 },
  uptime_seconds: 86400,
  cpu_percent: 12.5,
  load_average: [0.2, 0.1, 0.3],
  memory: { total: 1073741824, used: 536870912, available: 536870912 },
  swap: { total: 0, used: 0, available: 0 },
  disk: { total: 10 * 1073741824, used: 1073741824, available: 9 * 1073741824 },
  temperature_c: null,
  services: [{ node_id: null, memory_bytes: 104857600, cpu_percent: 1.5 }],
  nodes: [],
};
