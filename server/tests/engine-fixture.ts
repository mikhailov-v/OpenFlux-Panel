import { createHash } from 'node:crypto';
import type { EngineRepository, PinnedRelease } from '../core/engine.js';

/** Pinned releases whose binary is the given fake, for every version the tests install. */
export function trusting(
  binary: Buffer,
  versions = ['v0.17.0', 'v0.17.1', 'v0.17.2'],
  repository: EngineRepository = 'p1neappleXpress/OpenFlux',
): Record<string, PinnedRelease> {
  const sum = createHash('sha256').update(binary).digest('hex');
  return Object.fromEntries(
    versions.map((v) => [v, { repository, commit: 'a'.repeat(40), sha256: { arm64: sum, amd64: sum } }]),
  );
}
