import { createConnection } from 'node:net';
import { createHash } from 'node:crypto';
import { parseOwn } from './json.js';
export const devVersion = /^dev-[a-f0-9]{12}$/;
export interface Revision {
  commit: string;
  date: string;
  passed: boolean | null;
  message: string;
}
export function devName(revision: Revision) {
  return 'dev-' + revision.commit.slice(0, 12);
}
export async function upstreamRevision(): Promise<Revision> {
  const api = async (path: string) => {
    const response = await fetch('https://api.github.com/repos/OpenFluxTeam/OpenFlux/' + path, {
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
      headers: { 'User-Agent': 'OpenFlux-panel' },
    });
    if (!response.ok) throw Error('GitHub unavailable');
    return response.text();
  };
  const [head] = parseOwn<{ sha: string; commit: { committer: { date: string }; message: string } }[]>(
    await api('commits?sha=main&per_page=1'),
  );
  if (!head || !/^[a-f0-9]{40}$/.test(head.sha)) throw Error('Invalid revision');
  let passed: boolean | null = null;
  try {
    const { workflow_runs: runs } = parseOwn<{ workflow_runs: { conclusion: string }[] }>(
      await api('actions/workflows/ci.yml/runs?head_sha=' + head.sha + '&per_page=1'),
    );
    if (runs[0]?.conclusion) passed = runs[0].conclusion === 'success';
  } catch {
    /* CI may be unavailable even when the revision exists. */
  }
  return {
    commit: head.sha,
    date: new Date(head.commit.committer.date).toISOString(),
    message: head.commit.message.split('\n')[0]!.slice(0, 200),
    passed,
  };
}
export class BuildSpaceError extends Error {}
export class BuilderUnavailableError extends Error {}
/** The socket of the service that compiles the engine. The installer of the panel sets it up. */
export const BUILDER_SOCKET = '/run/openflux-panel/engine-builder.sock';
/** Only the SHA is sent to the isolated, socket-activated compiler. */
export async function buildLocal(commit: string, progress: (phase: string) => void, path = BUILDER_SOCKET) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('Invalid revision');
  const socket = createConnection(path);
  socket.setTimeout(3700000, () => socket.destroy(Error('Build timeout')));
  try {
    socket.write(commit + '\n');
    let header = Buffer.alloc(0),
      binary: Buffer | undefined,
      offset = 0,
      hash = '';
    for await (const data of socket) {
      let chunk = data as Buffer;
      if (!binary) {
        header = Buffer.concat([header, chunk]);
        while (header.includes(10)) {
          const index = header.indexOf(10);
          const line = header.subarray(0, index).toString();
          header = header.subarray(index + 1);
          if (line === 'space') throw new BuildSpaceError();
          if (['toolchain', 'sources', 'compiling'].includes(line)) {
            progress(line);
            continue;
          }
          const match = /^binary (\d{1,9}) ([a-f0-9]{64})$/.exec(line);
          if (!match || Number(match[1]) > 128 * 1024 * 1024) throw Error('Invalid build response');
          binary = Buffer.alloc(Number(match[1]));
          hash = match[2]!;
          break;
        }
        if (!binary) {
          if (header.length > 128) throw Error('Invalid build response');
          continue;
        }
        chunk = header;
      }
      if (offset + chunk.length > binary.length) throw Error('Oversized binary');
      offset += chunk.copy(binary, offset);
    }
    if (!binary || offset !== binary.length || createHash('sha256').update(binary).digest('hex') !== hash)
      throw Error('Incomplete build');
    return binary;
  } catch (error) {
    // Nothing answered at the socket: the build has not started.
    if ((error as NodeJS.ErrnoException).syscall === 'connect') throw new BuilderUnavailableError();
    throw error;
  } finally {
    socket.destroy();
  }
}
