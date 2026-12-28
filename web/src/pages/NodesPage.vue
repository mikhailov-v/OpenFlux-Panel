<script setup lang="ts">
import { transportTitles } from '../../../shared/node-list';
import { computed, ref, watch, onUnmounted, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useDisplay } from 'vuetify';
import { nodeFilters, parseNodeListQuery, nodeListParams, type NodeListQuery } from '../../../shared/node-list';
import NodeStatus from '../components/NodeStatus.vue';
import HintButton from '../components/HintButton.vue';
import IconHint from '../components/IconHint.vue';
import IconAction from '../components/IconAction.vue';
import { mdiEyeOutline, mdiQrcode, mdiRestore, mdiPower, mdiPowerOff, mdiHelpCircleOutline } from '@mdi/js';
import type { ManagedNode } from '../../../shared/models';
import { useActions, useDialogs, usePageData } from '../state';
import { describeCheck } from '../utils/node-check';
const { nodes, jobs, nodeTable, loading, error, refresh, engine, engineReady } = usePageData();
const { createNode } = useDialogs();
const { actionBusy, action, showProfile } = useActions();
const route = useRoute(),
  router = useRouter();
const query = computed(() => parseNodeListQuery(route.query));
const search = ref(query.value.q);
let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(
  () => route.fullPath,
  () => {
    clearTimeout(searchTimer);
    search.value = query.value.q;
  },
);
onUnmounted(() => clearTimeout(searchTimer));
function update(patch: Partial<NodeListQuery>) {
  const next = { ...query.value, page: 1, ...patch };
  if (JSON.stringify(next) === JSON.stringify(query.value)) return;
  void router.push({ path: '/nodes', query: nodeListParams(next) });
}
function find(value: string | null) {
  search.value = value ?? '';
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => update({ q: search.value.trim() }), 300);
}
function reset() {
  clearTimeout(searchTimer);
  search.value = '';
  void router.push('/nodes');
}
const choices = (key: keyof typeof nodeFilters) => nodeFilters[key].map(([value, title]) => ({ value, title }));
const transports = [
  { value: 'all', title: 'Все' },
  ...Object.entries(transportTitles).map(([value, title]) => ({ value, title })),
];
const engines = computed(() =>
  [
    { value: 'all', title: 'Все' },
    ...new Set([...(nodeTable.value?.engines ?? []), ...(query.value.engine !== 'all' ? [query.value.engine] : [])]),
  ].map((value) => (typeof value === 'string' ? { value, title: value } : value)),
);
// On a phone the table keeps three columns so that state and actions stay on screen: the
// transport goes under the name, the tunnel check and autostart next to the state.
const { xs: narrow } = useDisplay();
const allHeaders = [
  { title: 'Нода', key: 'name' },
  { title: 'Транспорт', key: 'transport' },
  { title: 'Состояние', key: 'service', align: 'center' as const },
  { title: 'Туннель', key: 'check', sortable: false, align: 'center' as const },
  { title: 'Режим', key: 'mode' },
  { title: 'Движок', key: 'engine_version' },
  { title: 'Автозапуск', key: 'enabled', sortable: false, align: 'center' as const },
  { title: 'Действия', key: 'actions', sortable: false, align: 'end' as const },
];
const headers = computed(() =>
  narrow.value ? allHeaders.filter((h) => ['name', 'service', 'actions'].includes(h.key)) : allHeaders,
);
const sortBy = computed(() => [{ key: query.value.sort, order: query.value.order }]);
let scrollTable = false;
function options(value: {
  page: number;
  itemsPerPage: number;
  sortBy: { key: string; order?: boolean | 'asc' | 'desc' }[];
}) {
  scrollTable = value.page !== query.value.page;
  const sort = value.sortBy[0];
  update({
    page: value.page,
    size: value.itemsPerPage,
    sort: (sort?.key ?? 'name') as NodeListQuery['sort'],
    order: sort?.order === 'desc' ? 'desc' : 'asc',
  });
}
// The server clamps a page when the last row disappears after an action or polling.
watch(nodeTable, async (value) => {
  if (value && value.query.page !== query.value.page)
    void router.replace({ path: '/nodes', query: nodeListParams({ ...query.value, page: value.query.page }) });
  if (scrollTable) {
    scrollTable = false;
    await nextTick();
    document.getElementById('node-table')?.scrollIntoView({ block: 'start' });
  }
});
function autostart(node: ManagedNode) {
  if (node.service === 'unknown')
    return { label: 'Автозапуск: нет данных', icon: mdiHelpCircleOutline, color: 'secondary' };
  return node.enabled
    ? { label: 'Автозапуск включён', icon: mdiPower, color: 'success' }
    : { label: 'Автозапуск выключен', icon: mdiPowerOff, color: 'secondary' };
}
// Until the answer about the engine the button is disabled without a reason.
const noEngine = computed(() => !!engine.value && !engineReady.value);
// count is the number of nodes before filters; until the first answer the table stays visible.
const hasNodes = computed(() => (nodeTable.value?.count ?? 1) > 0);
const onlyDeleted = computed(() => !!nodeTable.value?.count && nodeTable.value.count === nodeTable.value.deleted);
// The option with deleted nodes alone shows how many there are.
const deletionChoices = computed(() =>
  choices('deletion').map((c) =>
    c.value === 'deleted' && nodeTable.value?.deleted ? { ...c, title: `${c.title} (${nodeTable.value.deleted})` } : c,
  ),
);
// Rarely used filters stay folded unless one of them is set, e.g. from a shared link.
const hiddenActive = computed(
  () =>
    [query.value.mode, query.value.enabled, query.value.engine, query.value.management].filter((v) => v !== 'all')
      .length + (query.value.deletion !== 'present' ? 1 : 0),
);
const showMore = ref<boolean | null>(null);
const moreFilters = computed(() => showMore.value ?? hiddenActive.value > 0);
const filtered = computed(
  () => !!query.value.q || query.value.status !== 'all' || query.value.transport !== 'all' || hiddenActive.value > 0,
);
const emptyMessage = computed(() =>
  error.value
    ? 'Список недоступен. Повторите обновление.'
    : onlyDeleted.value && !filtered.value
      ? 'Нод пока нет. Удалённые можно показать в фильтре «Удалённые ноды».'
      : 'По этим фильтрам нод нет.',
);
const busyNodes = computed(
  () => new Set(jobs.value.filter((job) => ['queued', 'running'].includes(job.state)).map((job) => job.node_id)),
);
</script>
<template>
  <section id="node-list" tabindex="-1" aria-label="Список нод">
    <div class="d-flex justify-end flex-wrap ga-3 mb-4">
      <div class="d-flex ga-2 flex-wrap">
        <HintButton
          label="Добавить ноду"
          color="primary"
          :hint="noEngine ? 'Сначала установите движок OpenFlux на странице «Устройство».' : ''"
          :disabled="!engineReady"
          @click="createNode"
        />
        <v-btn variant="text" :disabled="loading" @click="refresh">Обновить</v-btn>
      </div>
    </div>
    <v-card v-if="!hasNodes" class="pa-5" tag="section" aria-labelledby="no-nodes-title">
      <h2 id="no-nodes-title" class="section-title mb-1">Нод пока нет</h2>
      <p v-if="noEngine" class="text-body-2 text-medium-emphasis">
        Чтобы добавить ноду, сначала установите движок OpenFlux на странице
        <router-link to="/device">«Устройство»</router-link>. С чего начать, описано в
        <router-link to="/guide/first-run">справке</router-link>.
      </p>
      <p v-else class="text-body-2 text-medium-emphasis">
        Нажмите «Добавить ноду». Как её настроить, описано в
        <router-link to="/guide/create-node">справке</router-link>.
      </p>
    </v-card>
    <v-card v-if="hasNodes" class="pa-4 mb-4" aria-label="Фильтры нод">
      <v-row dense>
        <v-col cols="12" md="6"
          ><v-text-field
            :model-value="search"
            label="Найти ноду"
            placeholder="Имя, транспорт или ID"
            clearable
            hide-details
            @update:model-value="find"
        /></v-col>
        <v-col cols="12" sm="6" md="3"
          ><v-select
            :model-value="query.status"
            :items="choices('status')"
            label="Состояние"
            hide-details
            @update:model-value="update({ status: $event })"
        /></v-col>
        <v-col cols="12" sm="6" md="3"
          ><v-select
            :model-value="query.transport"
            :items="transports"
            label="Транспорт ноды"
            hide-details
            @update:model-value="update({ transport: $event })"
        /></v-col>
      </v-row>
      <v-row v-if="moreFilters" id="more-node-filters" dense class="mt-1">
        <v-col cols="12" sm="6" md="4" lg
          ><v-select
            :model-value="query.deletion"
            :items="deletionChoices"
            label="Удалённые ноды"
            hide-details
            @update:model-value="update({ deletion: $event })"
        /></v-col>
        <v-col cols="12" sm="6" md="4" lg
          ><v-select
            :model-value="query.mode"
            :items="choices('mode')"
            label="Режим"
            hide-details
            @update:model-value="update({ mode: $event })"
        /></v-col>
        <v-col cols="12" sm="6" md="4" lg
          ><v-select
            :model-value="query.enabled"
            :items="choices('enabled')"
            label="Автозапуск"
            hide-details
            @update:model-value="update({ enabled: $event })"
        /></v-col>
        <v-col cols="12" sm="6" md="4" lg
          ><v-select
            :model-value="query.engine"
            :items="engines"
            label="Версия движка"
            hide-details
            @update:model-value="update({ engine: $event })"
        /></v-col>
        <v-col cols="12" sm="6" md="4" lg
          ><v-select
            :model-value="query.management"
            :items="choices('management')"
            label="Управление"
            hide-details
            @update:model-value="update({ management: $event })"
        /></v-col>
      </v-row>
      <div class="d-flex flex-wrap ga-2 mt-3">
        <v-btn
          variant="text"
          :aria-expanded="moreFilters"
          aria-controls="more-node-filters"
          :append-icon="moreFilters ? '$collapse' : '$expand'"
          @click="showMore = !moreFilters"
          >{{ hiddenActive ? `Ещё фильтры (${hiddenActive})` : 'Ещё фильтры' }}</v-btn
        >
        <v-btn v-if="filtered" variant="text" @click="reset">Сбросить фильтры</v-btn>
      </div>
    </v-card>
    <v-card v-if="hasNodes" id="node-table" class="nodes-table-card">
      <v-data-table-server
        :headers="headers"
        :items="nodes"
        :items-length="nodeTable?.total ?? 0"
        :loading="loading"
        :page="query.page"
        :items-per-page="query.size"
        :sort-by="sortBy"
        :items-per-page-options="[10, 25, 50, 100]"
        item-value="id"
        :row-props="({ item }) => ({ 'data-node-id': item.id })"
        density="compact"
        must-sort
        :mobile="false"
        class="nodes-table"
        aria-label="Таблица нод"
        @update:options="options"
      >
        <template #item.name="{ item }"
          ><span :title="item.name" class="node-table-name">{{ item.name }}</span
          ><span v-if="narrow" class="node-table-transport">{{
            transportTitles[item.transport] || item.transport
          }}</span></template
        >
        <template #item.transport="{ item }">{{ transportTitles[item.transport] || item.transport }}</template>
        <template #item.service="{ item }"
          ><div class="node-table-state">
            <NodeStatus :node="item" compact />
            <template v-if="narrow">
              <IconHint
                v-if="item.check"
                :label="describeCheck(item.check).text"
                :icon="describeCheck(item.check).icon"
                :color="describeCheck(item.check).color"
              />
              <IconHint :label="autostart(item).label" :icon="autostart(item).icon" :color="autostart(item).color" />
            </template></div
        ></template>
        <template #item.check="{ item }"
          ><IconHint
            v-if="item.check"
            :label="describeCheck(item.check).text"
            :icon="describeCheck(item.check).icon"
            :color="describeCheck(item.check).color"
          /><span v-else aria-label="Туннель не проверяется">—</span></template
        >
        <template #item.mode="{ item }">{{ item.mode?.toUpperCase() ?? '—' }}</template>
        <template #item.engine_version="{ item }">{{ item.engine_version ?? '—' }}</template>
        <template #item.enabled="{ item }"
          ><IconHint :label="autostart(item).label" :icon="autostart(item).icon" :color="autostart(item).color"
        /></template>
        <template #item.actions="{ item }">
          <div class="node-table-actions">
            <IconAction
              v-if="item.lifecycle === 'deleted'"
              label="Восстановить"
              :icon="mdiRestore"
              :disabled="actionBusy || item.blocked"
              @click="action({ kind: 'node.restore', node_id: item.id })"
            />
            <template v-else>
              <v-switch
                :model-value="item.service === 'active'"
                :label="`Работа ноды «${item.name}»`"
                role="switch"
                color="success"
                hide-details
                density="comfortable"
                size="small"
                class="node-power-switch"
                :disabled="actionBusy || item.blocked || busyNodes.has(item.id)"
                :loading="busyNodes.has(item.id)"
                @update:model-value="action({ kind: $event ? 'node.start' : 'node.stop', node_id: item.id })"
              />
              <IconAction
                label="QR-профиль"
                :icon="mdiQrcode"
                :disabled="actionBusy || item.blocked"
                @click="showProfile(item)"
              />
            </template>
            <IconAction
              label="Просмотреть ноду"
              :icon="mdiEyeOutline"
              :to="{ path: '/nodes/' + item.id, query: { returnTo: route.fullPath } }"
            />
          </div>
        </template>
        <template #no-data
          ><p class="pa-5" role="status">{{ emptyMessage }}</p></template
        >
      </v-data-table-server>
    </v-card>
  </section>
</template>
