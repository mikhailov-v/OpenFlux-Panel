import { readFileSync } from 'node:fs';

export interface PanelVersion {
  version: string;
  /** Git commit of the installed release; null when running from a checkout. */
  revision: string | null;
}

function readJson(name: string): Record<string, unknown> | null {
  try {
    // dist/server/core/version.js → the release root with package.json and BUILD.json.
    return JSON.parse(readFileSync(new URL('../../../' + name, import.meta.url), 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

let cached: PanelVersion | undefined;
export function panelVersion(): PanelVersion {
  if (!cached) {
    const version = readJson('package.json')?.version,
      revision = readJson('BUILD.json')?.revision;
    cached = {
      version: typeof version === 'string' ? version : 'unknown',
      revision: typeof revision === 'string' && /^[0-9a-f]{40}$/.test(revision) ? revision : null,
    };
  }
  return cached;
}
