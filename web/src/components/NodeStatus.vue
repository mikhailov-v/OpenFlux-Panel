<script setup lang="ts">
import { computed } from 'vue';
import {
  mdiAlertCircleOutline,
  mdiDeleteOutline,
  mdiProgressClock,
  mdiLockAlertOutline,
  mdiCheckCircleOutline,
  mdiHelpCircleOutline,
  mdiStopCircleOutline,
} from '@mdi/js';
import IconHint from './IconHint.vue';
import type { ManagedNode } from '../../../shared/models';
const props = defineProps<{ node: ManagedNode; compact?: boolean }>();

function nodeStatus(node: ManagedNode) {
  if (node.lifecycle === 'deleted') return 'Удалена';
  if (node.lifecycle === 'preparing') return 'Подготовка';
  if (node.blocked) return 'Нужно восстановить управление';
  if (node.lifecycle === 'error' || node.service === 'failed') return 'Ошибка';
  if (node.service === 'active') return 'Работает';
  if (node.service === 'unknown') return 'Нет данных';
  return 'Остановлена';
}

const color = computed(() =>
  props.node.lifecycle === 'deleted'
    ? 'secondary'
    : props.node.blocked || props.node.lifecycle === 'error' || props.node.service === 'failed'
      ? 'error'
      : props.node.service === 'active'
        ? 'success'
        : props.node.lifecycle === 'preparing'
          ? 'warning'
          : 'secondary',
);
const icon = computed(() => {
  const node = props.node;
  if (node.lifecycle === 'deleted') return mdiDeleteOutline;
  if (node.lifecycle === 'preparing') return mdiProgressClock;
  if (node.blocked) return mdiLockAlertOutline;
  if (node.lifecycle === 'error' || node.service === 'failed') return mdiAlertCircleOutline;
  if (node.service === 'active') return mdiCheckCircleOutline;
  if (node.service === 'unknown') return mdiHelpCircleOutline;
  return mdiStopCircleOutline;
});
</script>
<template>
  <IconHint v-if="compact" :label="nodeStatus(node)" :icon="icon" :color="color" />
  <div v-else class="node-status text-body-2" :class="'text-' + color">
    <span class="status-dot" aria-hidden="true" />{{ nodeStatus(node) }}
  </div>
</template>
