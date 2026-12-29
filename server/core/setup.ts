import { readFileSync } from 'node:fs';
import type { L3Status } from '../../shared/models.js';
import { ApiError } from './errors.js';
import { errorKind, log } from './log.js';
import { bool, obj, parseOutside, str } from './json.js';
import { rootHelper } from './root-helper.js';
export interface SetupIO {
  run(action: 'status' | 'prepare'): Promise<string>;
  boot(): string;
}
const system: SetupIO = {
  async run(action) {
    return rootHelper(['l3', action], { timeout: 45000, limit: 8192 });
  },
  boot() {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  },
};
export class Setup {
  constructor(private io: SetupIO = system) {}
  private parse(text: string): L3Status {
    const value = obj(parseOutside(text));
    const available = bool(value.available),
      cap_net_raw = bool(value.cap_net_raw),
      rule = bool(value.rule),
      persistent = bool(value.persistent),
      monitoring = bool(value.monitoring),
      egress_ip = str(value.egress_ip);
    if (
      available === undefined ||
      cap_net_raw === undefined ||
      rule === undefined ||
      persistent === undefined ||
      monitoring === undefined ||
      egress_ip === undefined ||
      !/^([0-9.]{7,15})?$/.test(egress_ip)
    )
      throw Error('Invalid setup result');
    return {
      available,
      cap_net_raw,
      rule,
      persistent,
      monitoring,
      egress_ip,
      ready: available && cap_net_raw && rule && persistent && monitoring && !!egress_ip,
      checked_at: new Date().toISOString(),
      boot_id: this.io.boot(),
    };
  }
  async status(): Promise<L3Status> {
    try {
      return this.parse(await this.io.run('status'));
    } catch {
      return {
        available: false,
        cap_net_raw: false,
        rule: false,
        persistent: false,
        monitoring: false,
        egress_ip: '',
        ready: false,
        checked_at: new Date().toISOString(),
        boot_id: '',
        error: 'Не удалось проверить L3. Обновите установку панели и повторите проверку.',
      };
    }
  }
  async prepare() {
    try {
      if (this.parse(await this.io.run('prepare')).ready) return;
    } catch (error) {
      // Fixed public error; the helper's output is never published, only the kind of failure.
      log.warn({ cause: errorKind(error) }, 'L3 preparation failed');
    }
    throw new ApiError(503, 'l3_not_ready', 'Не удалось подготовить L3. Проверьте сеть и установку панели.');
  }
  async require() {
    if (!(await this.status()).ready)
      throw new ApiError(409, 'l3_not_ready', 'Сначала подготовьте L3 в разделе «Устройство».');
  }
}
