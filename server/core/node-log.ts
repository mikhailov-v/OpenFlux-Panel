import type { NodeLogEntry } from '../../shared/models.js';
import { rootHelper } from './root-helper.js';

const MAX_MESSAGE = 2000;
// The engine prefixes its own "2026/12/04 13:17:11" time; the journal time is shown instead.
const ENGINE_TIME = /^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d(?:\.\d+)? /;
// Terminal colour sequences and other control characters except tab.
const CONTROL = /\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x08\x0b-\x1f\x7f]/g;

/** Parses `journalctl --output=json` lines; unreadable lines are skipped. */
export function parseJournal(output: string): NodeLogEntry[] {
  const entries: NodeLogEntry[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const raw = record.MESSAGE;
    // journald sends non-UTF-8 messages as an array of bytes.
    const text =
      typeof raw === 'string'
        ? raw
        : Array.isArray(raw) && raw.every((b) => typeof b === 'number')
          ? Buffer.from(raw).toString('utf8')
          : null;
    const micros = Number(record.__REALTIME_TIMESTAMP);
    if (text === null || !Number.isFinite(micros)) continue;
    const priority = Number(record.PRIORITY);
    entries.push({
      time: new Date(Math.floor(micros / 1000)).toISOString(),
      priority: Number.isInteger(priority) && priority >= 0 && priority <= 7 ? priority : 6,
      message: text.replace(CONTROL, '').replace(ENGINE_TIME, '').slice(0, MAX_MESSAGE),
    });
  }
  return entries;
}

/** Latest lines of one node's systemd service, read through the root helper. */
export async function readNodeLog(id: string): Promise<NodeLogEntry[]> {
  return parseJournal(await rootHelper(['node', 'logs', id], { timeout: 15000, limit: 4 * 1024 * 1024 }));
}
