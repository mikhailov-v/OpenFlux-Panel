<script setup lang="ts">
import DeviceMetrics from '../components/DeviceMetrics.vue';
import DevicePanel from '../components/DevicePanel.vue';
import SetupChecklist from '../components/SetupChecklist.vue';
import WatchdogPanel from '../components/WatchdogPanel.vue';
import { usePageData } from '../state';
import { ref } from 'vue';
import type { DeviceNode } from '../../../shared/metrics';
const { engine, l3, jobs, refresh } = usePageData();
const nodes = ref<DeviceNode[] | null>(null);
</script>
<template>
  <!-- Until the first node exists; null means the list of nodes is not known yet. -->
  <SetupChecklist v-if="engine && nodes?.length === 0" />
  <DeviceMetrics @nodes="nodes = $event" /><DevicePanel
    :jobs="jobs"
    :nodes="nodes"
    @submitted="refresh"
    @changed="
      (e, s) => {
        engine = e;
        l3 = s;
      }
    "
  /><WatchdogPanel @changed="refresh" />
</template>
