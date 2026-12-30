<script setup lang="ts">
import { mdiAlertCircleOutline, mdiAlertOutline, mdiInformationOutline } from '@mdi/js';
import type { AttentionItem } from '../utils/attention';
defineProps<{ items: AttentionItem[] }>();
const icons = { error: mdiAlertCircleOutline, warning: mdiAlertOutline, info: mdiInformationOutline };
</script>
<template>
  <v-card tag="section" class="pa-5 mb-6" aria-labelledby="attention-title">
    <h2 id="attention-title" class="section-title mb-2">Требует внимания</h2>
    <ul class="attention-list">
      <li v-for="item in items" :key="item.key">
        <v-icon :icon="icons[item.level]" :color="item.level" size="20" aria-hidden="true" />
        <span>{{ item.text }}</span>
        <router-link :to="item.to" class="text-body-2">{{ item.action }}</router-link>
      </li>
    </ul>
  </v-card>
</template>
<style scoped>
.attention-list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.attention-list > li {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 4px 12px;
  padding-block: 12px;
}
.attention-list > li + li {
  border-top: 1px solid var(--panel-border);
}
/* On a phone the link goes under the text. */
@media (max-width: 599px) {
  .attention-list a {
    grid-column: 2;
    justify-self: start;
  }
}
</style>
