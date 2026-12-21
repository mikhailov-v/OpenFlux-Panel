<script setup lang="ts">
import JobTable from '../components/JobTable.vue';
import { usePageData } from '../state';
import { useListQuery } from '../composables/use-list-query';
const { jobsTable, loading, error, refresh } = usePageData();
const { query, search, find, sortBy, options } = useListQuery('jobs');
</script>
<template>
  <section aria-label="Задания">
    <div class="d-flex align-center justify-space-between ga-3 mb-3">
      <span class="text-body-2 text-medium-emphasis"
        >Действия с любого устройства за последние 30 дней. Проверки сторожа — в журнале каждой ноды.</span
      >
      <v-btn variant="text" :disabled="loading" @click="refresh">Обновить</v-btn>
    </div>
    <v-card class="pa-4 mb-4"
      ><v-text-field
        :model-value="search"
        label="Найти задание"
        placeholder="Задание, объект или статус"
        clearable
        hide-details
        @update:model-value="find"
    /></v-card>
    <v-card>
      <JobTable
        :jobs="jobsTable?.jobs ?? []"
        time-field="created_at"
        :query="query"
        :sort-by="sortBy"
        :total="jobsTable?.total ?? 0"
        :loading="loading"
        @options="options"
      >
        <template #empty>
          <p v-if="error">Список заданий недоступен.</p>
          <p v-else-if="query.q">По этому запросу заданий нет.</p>
          <template v-else
            ><h2 class="section-title mb-1">Заданий пока нет</h2>
            <p class="text-body-2 text-medium-emphasis">
              Здесь появятся задания, которые вы запустите после входа в панель.
            </p>
          </template>
        </template>
      </JobTable>
    </v-card>
  </section>
</template>
