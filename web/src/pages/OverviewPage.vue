<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import type { PanelUpdateStatus } from '../../../shared/models';
import AttentionList from '../components/AttentionList.vue';
import DeviceMetrics from '../components/DeviceMetrics.vue';
import NodeSummary from '../components/NodeSummary.vue';
import { useApi, usePageData } from '../state';
import { attentionItems } from '../utils/attention';

const api = useApi();
const { allNodes, engine, l3 } = usePageData();
const watchdog = ref<boolean | null>(null),
  update = ref<PanelUpdateStatus | null>(null);
const attention = computed(() =>
  attentionItems({
    nodes: allNodes.value ?? [],
    engine: engine.value,
    l3: l3.value,
    watchdog: watchdog.value,
    update: update.value,
  }),
);

const controller = new AbortController();
/** Settings that change only by the owner's hand: read once a visit. A failed read shows no hint. */
async function loadSettings() {
  const read = <T,>(path: string) => api.get<T>(path, { signal: controller.signal }).catch(() => null);
  const [checks, version] = await Promise.all([
    read<{ enabled: boolean }>('/api/watchdog'),
    read<PanelUpdateStatus>('/api/panel/updates'),
  ]);
  if (controller.signal.aborted) return;
  watchdog.value = checks?.enabled ?? null;
  update.value = version;
}
onMounted(loadSettings);
onUnmounted(() => controller.abort());
</script>
<template>
  <AttentionList v-if="attention.length" :items="attention" />
  <NodeSummary :nodes="allNodes" />
  <DeviceMetrics />
</template>
