<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { mdiArrowRight } from '@mdi/js';
import type { AccountRecord, AccountSummary } from '../../../shared/models';
import { useDialogs, usePageData } from '../state';
import { useListQuery } from '../composables/use-list-query';
import AccountDialog from '../components/AccountDialog.vue';
import IconAction from '../components/IconAction.vue';

const router = useRouter();
const { accountsTable, loading, error, refresh } = usePageData();
const { editorAccounts } = useDialogs();
const dialog = ref<{ kind: 'create'; account?: AccountSummary } | null>(
  editorAccounts.value ? { kind: 'create' } : null,
);
const { query, search, find, sortBy, options } = useListQuery('accounts');
const headers = [
  { title: 'Название', key: 'name' },
  { title: 'Сервис', key: 'service' },
  { title: 'Логин или ID', key: 'identity' },
  { title: 'Состояние', key: 'status' },
  { title: 'Количество нод', key: 'count' },
  { title: 'Действия', key: 'actions', sortable: false, align: 'end' as const },
];
async function saved(created?: AccountRecord) {
  dialog.value = null;
  await refresh();
  if (created) await router.push('/accounts/' + created.id);
}
</script>
<template>
  <section aria-label="Список аккаунтов">
    <div class="d-flex justify-end flex-wrap ga-2 mb-4">
      <v-btn v-if="editorAccounts" variant="tonal" :to="editorAccounts.origin">Вернуться к ноде</v-btn>
      <v-btn color="primary" @click="dialog = { kind: 'create' }">Добавить аккаунт</v-btn>
      <v-btn variant="text" :disabled="loading" @click="refresh">Обновить</v-btn>
    </div>
    <v-alert v-if="accountsTable?.unreadable_nodes?.length" type="warning" class="mb-4">
      Не удалось проверить настройки у нод {{ accountsTable.unreadable_nodes.join(', ') }}. Список связей неполный.
      Удаление аккаунтов временно заблокировано.
    </v-alert>
    <v-card class="pa-4 mb-4">
      <v-text-field
        :model-value="search"
        label="Найти аккаунт"
        placeholder="Название, сервис или логин"
        clearable
        hide-details
        @update:model-value="find"
      />
    </v-card>
    <v-card class="nodes-table-card mb-4">
      <v-data-table-server
        :headers="headers"
        :items="accountsTable?.accounts ?? []"
        :items-length="accountsTable?.total ?? 0"
        :page="query.page"
        :sort-by="sortBy"
        :items-per-page="query.size"
        must-sort
        :items-per-page-options="[10, 25, 50, 100]"
        :loading="loading"
        density="compact"
        item-value="id"
        :mobile="false"
        :row-props="({ item }) => ({ 'data-account-id': item.id })"
        class="nodes-table"
        aria-label="Таблица аккаунтов"
        @update:options="options"
      >
        <template #item.name="{ item }"
          ><span class="node-table-name" :title="item.name">{{ item.name }}</span></template
        >
        <template #item.status="{ item }"
          ><span :class="item.blocked ? 'text-warning' : item.signed_in || item.configured ? 'text-success' : ''">{{
            item.status
          }}</span></template
        >
        <template #item.actions="{ item }">
          <div class="node-table-actions">
            <IconAction
              label="Открыть аккаунт"
              :icon="mdiArrowRight"
              :to="{
                path: '/accounts/' + item.id,
                query: Object.keys(router.currentRoute.value.query).length
                  ? { returnTo: router.currentRoute.value.fullPath }
                  : {},
              }"
            />
          </div>
        </template>
        <template #no-data
          ><p class="pa-4" role="status">
            {{ error ? 'Список аккаунтов недоступен.' : search ? 'Аккаунты не найдены.' : 'Пока нет аккаунтов.' }}
          </p></template
        >
      </v-data-table-server>
    </v-card>
    <AccountDialog
      v-if="dialog"
      v-bind="dialog"
      :initial-provider="editorAccounts?.provider"
      @close="dialog = null"
      @saved="saved"
    />
  </section>
</template>
