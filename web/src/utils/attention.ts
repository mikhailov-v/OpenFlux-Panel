import type { EngineStatus, L3Status, ManagedNode, PanelUpdateStatus } from '../../../shared/models';
import { installedVersions } from './engine';

export interface AttentionItem {
  key: string;
  level: 'error' | 'warning' | 'info';
  text: string;
  /** The page where the owner can fix it, and the text of the link there. */
  to: string;
  action: string;
}
export interface PanelState {
  nodes: ManagedNode[];
  /** null: not known yet or could not be read. The overview never reports a guess as a problem. */
  engine: EngineStatus | null;
  l3: L3Status | null;
  watchdog: boolean | null;
  update: PanelUpdateStatus | null;
}

/** More broken nodes than this are summed up in one line. */
const NODE_LIMIT = 5;

function nodeProblem(node: ManagedNode): string | undefined {
  if (node.blocked) return 'нужно восстановить управление';
  if (node.lifecycle === 'error' || node.service === 'failed') return 'ошибка';
  if (node.check?.status === 'probe_failed') return 'туннель не отвечает';
  return undefined;
}

function nodeItems(nodes: ManagedNode[]): AttentionItem[] {
  const items = nodes.flatMap<AttentionItem>((node) => {
    const problem = nodeProblem(node);
    if (!problem) return [];
    const to = '/nodes/' + node.id;
    return [{ key: node.id, level: 'error', text: `Нода «${node.name}»: ${problem}.`, to, action: 'Открыть ноду' }];
  });
  if (items.length <= NODE_LIMIT) return items;
  const rest = `Ещё нод с проблемами: ${items.length - NODE_LIMIT}.`;
  return [
    ...items.slice(0, NODE_LIMIT),
    { key: 'more-nodes', level: 'error', text: rest, to: '/nodes', action: 'Открыть список нод' },
  ];
}

/** What the owner should look at, the most serious first. Empty when the panel needs nothing. */
export function attentionItems({ nodes, engine, l3, watchdog, update }: PanelState): AttentionItem[] {
  const items = nodeItems(nodes);
  const device = { to: '/device', action: 'Открыть «Устройство»' };
  for (const { version } of engine?.damaged ?? [])
    items.push({ key: 'damaged-' + version, level: 'error', text: `Повреждён движок OpenFlux ${version}.`, ...device });
  if (engine && !installedVersions(engine).length)
    items.push({ key: 'engine', level: 'error', text: 'Движок OpenFlux не установлен.', ...device });
  // The rest matters only to nodes that exist: L3, for one, is optional.
  if (nodes.length) {
    if (l3 && !l3.ready && nodes.some((node) => node.mode === 'l3'))
      items.push({
        key: 'l3',
        level: 'warning',
        text: 'Устройство не готово к работе нод в режиме L3.',
        ...device,
      });
    if (nodes.some((node) => node.check?.status === 'network_unavailable'))
      items.push({
        key: 'network',
        level: 'warning',
        text: 'У устройства не было интернета, проверка туннелей отложена.',
        to: '/nodes',
        action: 'Открыть список нод',
      });
    if (watchdog === false)
      items.push({
        key: 'watchdog',
        level: 'warning',
        text: 'Автоматическая проверка туннелей выключена: зависшие ноды не перезапустятся сами.',
        ...device,
      });
  }
  if (update?.available && update.latest)
    items.push({
      key: 'update',
      level: 'info',
      text: `Доступна версия панели ${update.latest.version}.`,
      to: '/settings',
      action: 'Открыть «Настройки»',
    });
  return items;
}
