<script setup lang="ts">
import type { ListQuery, JobTarget } from '../../../shared/panel-lists';
import type { TableOptions } from '../composables/use-list-query';
import { computed } from 'vue';
import { useDisplay } from 'vuetify';
import type { JobRecord } from '../../../shared/models';
import { operations, progressMessages, states } from '../utils/job-labels';

const props = defineProps<{
  jobs: (JobRecord & { target?: JobTarget })[];
  timeField: 'created_at' | 'updated_at';
  query?: ListQuery;
  sortBy?: { key: string; order: 'asc' | 'desc' }[];
  total?: number;
  loading?: boolean;
}>();
const emit = defineEmits<{ options: [value: TableOptions] }>();
const { xs } = useDisplay();
const timeTitle = computed(() => {
  if (xs.value) return 'Время';
  return props.timeField === 'created_at' ? 'Создано' : 'Обновлено';
});
const headers = computed(() => [
  { title: timeTitle.value, key: props.timeField },
  { title: 'Операция', key: 'operation' },
  ...(props.timeField === 'created_at' && !xs.value
    ? [{ title: 'Объект', key: 'object', value: (row: { object?: { label: string } }) => row.object?.label }]
    : []),
  { title: 'Статус', key: 'status' },
]);
const rows = computed(() =>
  props.jobs.map((job) => ({
    ...job,
    operation: operations[job.kind] || 'Операция',
    status: states[job.state],
    object: job.target,
  })),
);

const date = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' });
const time = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const colors = {
  queued: 'text-medium-emphasis',
  running: 'text-primary',
  succeeded: 'text-success',
  failed: 'text-error',
  interrupted: 'text-warning',
};

function detail(job: JobRecord) {
  if (job.state === 'failed' || job.state === 'interrupted') {
    return progressMessages[job.progress] || 'Проверьте состояние объекта перед повтором.';
  }
  if (job.state === 'running' && job.progress !== 'working') return progressMessages[job.progress];
}
</script>

<template>
  <v-data-table-server
    :headers="headers"
    :items="rows"
    item-value="id"
    density="compact"
    :items-length="total ?? jobs.length"
    :page="query?.page ?? 1"
    :sort-by="sortBy"
    :items-per-page="query?.size ?? -1"
    :items-per-page-options="[10, 25, 50, 100]"
    :hide-default-footer="!query || !jobs.length"
    :loading="loading"
    :mobile="false"
    :disable-sort="!query"
    class="job-table"
    :aria-label="timeField === 'created_at' ? 'Таблица заданий' : 'Журнал ноды'"
    @update:options="query && emit('options', $event)"
  >
    <template #[`item.${timeField}`]="{ item }">
      <time v-if="item[timeField]" :datetime="item[timeField]">
        {{ time.format(new Date(item[timeField])) }}
        <small>{{ date.format(new Date(item[timeField])) }}</small> </time
      ><span v-else>—</span>
    </template>
    <template #item.operation="{ item }">
      <span>{{ item.operation }}</span>
      <small v-if="xs && item.object">
        <router-link v-if="item.object.to" :to="item.object.to">{{ item.object.label }}</router-link>
        <span v-else>{{ item.object.label }}</span>
      </small>
    </template>
    <template #item.object="{ item }">
      <router-link v-if="item.object?.to" :to="item.object.to">{{ item.object.label }}</router-link>
      <span v-else>{{ item.object?.label }}</span>
    </template>
    <template #item.status="{ item }">
      <span :class="colors[item.state]">{{ item.status }}</span>
      <small v-if="detail(item)">{{ detail(item) }}</small>
    </template>
    <template #no-data
      ><div class="pa-4" role="status"><slot name="empty">Действий пока нет.</slot></div></template
    >
  </v-data-table-server>
</template>

<style scoped>
.job-table :deep(table) {
  width: 100%;
}
.job-table :deep(tbody td) {
  padding-block: 8px;
  overflow-wrap: anywhere;
}
.job-table time {
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.job-table small {
  display: block;
  color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
}
.job-table :deep(.v-data-table-footer) {
  flex-wrap: wrap;
  gap: 8px;
  padding: 12px;
}
@media (max-width: 599px) {
  .job-table :deep(table) {
    table-layout: fixed;
  }
  .job-table :deep(th:first-child) {
    width: 5.8rem;
  }
  .job-table :deep(th:last-child) {
    width: 36%;
  }
  .job-table :deep(.v-data-table__td) {
    padding-inline: 8px;
  }
  .job-table :deep(.v-data-table-footer__items-per-page) {
    margin-inline-end: 0;
    flex-wrap: wrap;
  }
}
</style>
