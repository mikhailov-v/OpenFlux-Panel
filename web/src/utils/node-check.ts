import {
  mdiAlertCircleOutline,
  mdiCheckCircleOutline,
  mdiMinusCircleOutline,
  mdiPauseCircleOutline,
  mdiRestart,
  mdiShieldAlertOutline,
  mdiSwapVertical,
  mdiTimerSandEmpty,
  mdiWifiOff,
} from '@mdi/js';
import type { NodeCheck, NodeCheckStatus } from '../../../shared/models';

interface CheckView {
  label: string;
  icon: string;
  color: string;
}

const views: Record<NodeCheckStatus, CheckView> = {
  disabled: { label: 'проверки выключены', icon: mdiPauseCircleOutline, color: 'secondary' },
  pending: { label: 'проверка запланирована', icon: mdiTimerSandEmpty, color: 'secondary' },
  warming_up: { label: 'первая проверка через 15 минут после запуска', icon: mdiTimerSandEmpty, color: 'secondary' },
  healthy: { label: 'работает', icon: mdiCheckCircleOutline, color: 'success' },
  traffic_active: { label: 'идёт трафик, проверка отложена', icon: mdiSwapVertical, color: 'success' },
  network_unavailable: { label: 'у платы нет интернета, проверка отложена', icon: mdiWifiOff, color: 'warning' },
  probe_failed: { label: 'не ответил', icon: mdiAlertCircleOutline, color: 'error' },
  probe_blocked: {
    label: 'не проверен: клиент проверки упёрся в капчу сервиса, нода не перезапускалась',
    icon: mdiShieldAlertOutline,
    color: 'warning',
  },
  restarted: { label: 'не отвечал, нода перезапущена', icon: mdiRestart, color: 'warning' },
  interrupted: { label: 'проверка прервана перезапуском панели', icon: mdiAlertCircleOutline, color: 'warning' },
  skipped: { label: 'проверка пропущена: нода занята или выключена', icon: mdiMinusCircleOutline, color: 'secondary' },
};

/** "только что", "12 мин назад", "3 ч назад" or a date for older checks. */
export function timeAgo(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60000);
  if (minutes < 1) return 'только что';
  if (minutes < 60) return `${minutes} мин назад`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} ч назад`;
  return new Date(iso).toLocaleString('ru', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
}

/** Icon, colour and one-line description of a node's latest tunnel check, e.g. "Туннель: работает, …". */
export function describeCheck(check: NodeCheck, now = Date.now()) {
  const view = views[check.status] ?? views.pending;
  const details = ['Туннель: ' + view.label];
  if (check.checked_at && check.status !== 'warming_up') details.push('проверено ' + timeAgo(check.checked_at, now));
  if (check.failures > 1) details.push(`неудачных проверок подряд: ${check.failures}`);
  if (check.restarts) details.push(`перезапусков сторожем: ${check.restarts}`);
  return { ...view, text: details.join(', ') };
}
