import { readFileSync, statSync } from 'node:fs';
import type { PanelInstallation } from '../../shared/models.js';
import { ApiError } from './errors.js';
import { rootHelper } from './root-helper.js';

const STATE = '/run/openflux-panel-update';

/** The root-owned status survives replacement of both panel processes. */
export class PanelInstaller {
  private starting?: PanelInstallation;
  constructor(
    private path = STATE,
    private launch = (version: string) => rootHelper(['panel', 'update', version], { timeout: 10000, limit: 256 }),
  ) {}

  status(): PanelInstallation | undefined {
    if (this.starting) return this.starting;
    try {
      const match = /^(\d{1,4}\.\d{1,4}\.\d{1,4}) (downloading|installing|done|failed)$/.exec(
        readFileSync(this.path, 'utf8').trim(),
      );
      if (!match) return;
      const age = Date.now() - statSync(this.path).mtimeMs;
      if (age > 3600000) return;
      return { version: match[1]!, stage: match[2] as PanelInstallation['stage'] };
    } catch {
      return;
    }
  }

  busy() {
    const stage = this.status()?.stage;
    return stage === 'downloading' || stage === 'installing';
  }

  async start(version: string) {
    if (this.busy()) throw new ApiError(409, 'update_busy', 'Обновление уже выполняется');
    this.starting = { version, stage: 'downloading' };
    try {
      await this.launch(version);
      return this.starting;
    } catch {
      throw new ApiError(
        503,
        'update_unavailable',
        'Не удалось запустить обновление. Проверьте службу обновления на устройстве.',
      );
    } finally {
      this.starting = undefined;
    }
  }
}
