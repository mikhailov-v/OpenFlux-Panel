<script setup lang="ts">
import DevicePanel from '../components/DevicePanel.vue';
import WatchdogPanel from '../components/WatchdogPanel.vue';
import { usePageData } from '../state';
const { engine, l3, jobs, refresh } = usePageData();
</script>
<template>
  <DevicePanel
    :jobs="jobs"
    @submitted="refresh"
    @changed="
      (e, s) => {
        engine = e;
        l3 = s;
      }
    "
  /><WatchdogPanel @changed="refresh" />
</template>
