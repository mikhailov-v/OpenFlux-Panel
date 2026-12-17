<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import type { ManagedNode } from '../../../shared/models';
import { listParams, parseListQuery, type JournalTable } from '../../../shared/panel-lists';
import { states } from '../utils/job-labels';
import { useApi, usePageData } from '../state';
import { isQuiet } from '../api';
import type { TableOptions } from '../composables/use-list-query';
import JobTable from './JobTable.vue';

const props = defineProps<{ node: ManagedNode }>();
const api = useApi();
const { jobs } = usePageData();
const query = ref(parseListQuery('journal', {})),
  search = ref(''),
  state = ref('');
const table = ref<JournalTable>(),
  busy = ref(false),
  error = ref(false),
  revision = ref(0);
const statuses = [
  { title: 'Все статусы', value: '' },
  ...Object.entries(states).map(([value, title]) => ({ value, title })),
];
const sortBy = computed(() => [{ key: query.value.sort, order: query.value.order }]);
let timer: ReturnType<typeof setTimeout>;
function find(value: string | null) {
  search.value = value ?? '';
  clearTimeout(timer);
  timer = setTimeout(() => {
    query.value = { ...query.value, q: search.value.trim().slice(0, 120), page: 1 };
  }, 300);
}
onUnmounted(() => clearTimeout(timer));
function options({ page, itemsPerPage, sortBy }: TableOptions) {
  const sort = sortBy[0]?.key ?? 'updated_at',
    order = sortBy[0]?.order === 'asc' ? 'asc' : 'desc';
  const current = query.value;
  if (sort !== current.sort || order !== current.order || itemsPerPage !== current.size) page = 1;
  if (sort !== current.sort || order !== current.order || itemsPerPage !== current.size || page !== current.page)
    query.value = { ...current, page, size: itemsPerPage, sort, order };
}
const jobUpdates = computed(() =>
  jobs.value
    .filter((job) => job.node_id === props.node.id)
    .map((job) => job.id + job.state + job.updated_at)
    .join(),
);
watch(
  [query, state, revision, jobUpdates],
  async (_next, _prev, onCleanup) => {
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    busy.value = true;
    error.value = false;
    try {
      const params = new URLSearchParams({ ...listParams(query.value), state: state.value });
      const result = await api.get<JournalTable>('/api/nodes/' + props.node.id + '/events?' + params.toString(), {
        signal: controller.signal,
        timeout: 8000,
      });
      if (controller.signal.aborted) return;
      table.value = result;
      if (query.value.page !== result.query.page) query.value = { ...query.value, page: result.query.page };
    } catch (e) {
      if (!controller.signal.aborted && !isQuiet(e)) error.value = true;
    } finally {
      if (!controller.signal.aborted) busy.value = false;
    }
  },
  { immediate: true },
);
</script>
<template>
  <section class="mt-4" aria-label="Журнал ноды">
    <v-row dense align="center" class="mb-3">
      <v-col cols="12" sm
        ><v-text-field
          :model-value="search"
          label="Найти запись"
          placeholder="Задание, статус или дата"
          clearable
          hide-details
          @update:model-value="find"
      /></v-col>
      <v-col cols="12" sm
        ><v-select
          :model-value="state"
          :items="statuses"
          label="Статус"
          hide-details
          @update:model-value="
            state = $event;
            query = { ...query, page: 1 };
          "
      /></v-col>
      <v-col cols="auto"><v-btn variant="text" :disabled="busy" @click="revision++">Обновить журнал</v-btn></v-col>
    </v-row>
    <p v-if="error" role="alert" class="text-error">Журнал недоступен. Повторите проверку.</p>
    <JobTable
      v-else
      :jobs="table?.events ?? []"
      time-field="updated_at"
      :query="query"
      :sort-by="sortBy"
      :total="table?.total ?? 0"
      :loading="busy"
      @options="options"
    >
      <template #empty>{{ query.q || state ? 'По этим фильтрам записей нет.' : 'Действий пока нет.' }}</template>
    </JobTable>
  </section>
</template>
