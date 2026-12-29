import type { EngineStatus } from '../../../shared/models';

/** Supported engine versions installed for this board, newest first. */
export function installedVersions(engine: EngineStatus | null | undefined): string[] {
  if (!engine) return [];
  return engine.supported
    .filter((version) => engine.installed.some((i) => i.version === version && i.architecture === engine.architecture))
    .reverse();
}

/** What the owner should know about each supported version (board check of 2026-12-07). */
export const versionNotes: Record<string, string> = {
  'v0.18.0':
    'Клиентские приложения на v0.17.1 подключаются ко всем нодам, кроме Cups: для неё нужно приложение на v0.18.0.',
};
