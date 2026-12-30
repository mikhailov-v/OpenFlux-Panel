<script setup lang="ts">
import { computed } from 'vue';
import type { ManagedNode } from '../../../shared/models';
import { nodeState, type NodeState } from '../../../shared/node-list';
const props = defineProps<{ nodes: ManagedNode[] | null }>();
/** Each tile opens the node list with the filter that shows exactly the nodes it counts. */
const tiles = computed(() => {
  const count = (state: NodeState) => props.nodes?.filter((node) => nodeState(node) === state).length;
  const all = [
    { status: 'all', label: 'Всего', value: props.nodes?.length, color: 'node-tile-plain' },
    { status: 'running', label: 'Работают', value: count('running'), color: 'text-success' },
    { status: 'stopped', label: 'Остановлены', value: count('stopped'), color: 'node-tile-plain' },
    { status: 'failed', label: 'С ошибкой', value: count('failed'), color: 'text-error' },
  ];
  const rare = [
    { status: 'pending', label: 'Запускаются или останавливаются', value: count('pending'), color: 'text-warning' },
    { status: 'unknown', label: 'Нет данных', value: count('unknown'), color: 'text-warning' },
  ];
  return [...all, ...rare.filter((tile) => tile.value)];
});
</script>
<template>
  <section aria-labelledby="node-summary-title" class="mb-6">
    <h2 id="node-summary-title" class="section-title mb-3">Ноды</h2>
    <div class="node-tiles">
      <v-card
        v-for="tile in tiles"
        :key="tile.status"
        :to="{ path: '/nodes', query: tile.status === 'all' ? {} : { status: tile.status } }"
        class="pa-4"
      >
        <span class="text-body-2 text-medium-emphasis">{{ tile.label }}</span>
        <span class="node-tile-value" :class="tile.value ? tile.color : 'node-tile-plain'">{{
          tile.value ?? '—'
        }}</span>
      </v-card>
    </div>
  </section>
</template>
<style scoped>
.node-tiles {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr));
  gap: 12px;
}
.node-tile-value {
  display: block;
  margin-top: 4px;
  font-size: 1.5rem;
  font-weight: 650;
}
/* The tile is a link, but its number is not coloured as one. */
.node-tile-plain {
  color: var(--panel-text);
}
</style>
