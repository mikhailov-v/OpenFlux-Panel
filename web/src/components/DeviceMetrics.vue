<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed } from 'vue';
import type { DeviceMetrics, DeviceNode } from '../../../shared/metrics';
import { useApi } from '../state';
import { isQuiet } from '../api';
const emit = defineEmits<{ nodes: [nodes: DeviceNode[] | null] }>();
const api = useApi();
const data = ref<DeviceMetrics | null>(null),
  error = ref(false),
  busy = ref(false),
  clock = ref(Date.now());
let alive = true,
  controller: AbortController | null = null,
  timer: ReturnType<typeof setTimeout> | undefined;
const stale = computed(
  () => data.value?.stale || (!!data.value?.measured_at && clock.value - Date.parse(data.value.measured_at) > 25000),
);
function bytes(value: number | null | undefined) {
  if (value == null) return 'Нет данных';
  const units = ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(value) + ' ' + units[unit];
}
const percent = (value: number | null | undefined) => (value == null ? 'Нет данных' : value.toFixed(1) + ' %');
const uptime = computed(() => {
  const seconds = data.value?.uptime_seconds;
  if (seconds == null) return 'Нет данных';
  const days = Math.floor(seconds / 86400),
    hours = Math.floor((seconds % 86400) / 3600),
    minutes = Math.floor((seconds % 3600) / 60);
  return `${days} д ${hours} ч ${minutes} мин`;
});
const serviceMemory = (value: number | null) =>
  value === null ? 'Нет данных' : (value / 1024 ** 2).toFixed(1) + ' МиБ';
async function load() {
  clearTimeout(timer);
  if (!alive || document.visibilityState !== 'visible' || busy.value) return;
  busy.value = true;
  controller = new AbortController();
  try {
    const result = await api.get<DeviceMetrics>('/api/metrics', { signal: controller.signal, timeout: 5000 });
    if (alive) {
      data.value = result;
      emit('nodes', result.nodes ?? null);
      error.value = false;
    }
  } catch (e) {
    if (alive && document.visibilityState === 'visible' && !isQuiet(e)) error.value = true;
  } finally {
    busy.value = false;
    clock.value = Date.now();
    if (alive && document.visibilityState === 'visible')
      timer = setTimeout(load, !error.value && !data.value?.measured_at ? 1000 : 10000);
  }
}
function visibility() {
  clearTimeout(timer);
  if (document.visibilityState === 'visible') void load();
  else controller?.abort();
}
onMounted(() => {
  document.addEventListener('visibilitychange', visibility);
  void load();
});
onUnmounted(() => {
  alive = false;
  clearTimeout(timer);
  controller?.abort();
  document.removeEventListener('visibilitychange', visibility);
});
</script>
<template>
  <section aria-label="Показатели устройства" class="mb-6">
    <div class="d-flex ga-2 align-center justify-space-between flex-wrap mb-3">
      <h2 class="section-title">Показатели устройства</h2>
      <v-btn variant="text" :loading="busy" @click="load">Обновить показатели</v-btn>
    </div>
    <p v-if="error" role="alert" class="text-error mb-3">
      Нет ответа устройства. {{ data?.measured_at ? 'Показаны последние полученные данные.' : 'Повторите обновление.' }}
    </p>
    <p v-if="data?.measured_at" class="text-body-2 text-medium-emphasis mb-3">
      {{ data.system.name }} · {{ data.system.architecture }} · {{ data.system.cpu_count }} CPU · ядро
      {{ data.system.kernel }}<br />Измерено: {{ new Date(data.measured_at).toLocaleTimeString('ru-RU')
      }}<span v-if="stale"> · Данные устарели</span>
    </p>
    <p v-else-if="!error" role="status" class="mb-3">Собираем показатели устройства…</p>
    <v-alert v-if="data?.errors.length" :icon="false" type="warning" variant="tonal" class="mb-3"
      >Часть показателей недоступна. Отсутствующие значения обозначены «Нет данных».</v-alert
    >
    <div class="metrics-grid">
      <v-card class="pa-4"
        ><h3 class="text-body-2 text-medium-emphasis">Загрузка CPU</h3>
        <p class="metric-value">{{ percent(data?.cpu_percent) }}</p>
        <p v-if="data?.cpu_percent == null" class="text-body-2">Нужны два последовательных измерения.</p>
        <p class="text-body-2 text-medium-emphasis">Доля общей мощности процессора</p></v-card
      >
      <v-card class="pa-4"
        ><h3 class="text-body-2 text-medium-emphasis">Load average · 1 / 5 / 15 мин</h3>
        <p class="metric-value">{{ data?.load_average?.map((v) => v.toFixed(2)).join(' / ') ?? 'Нет данных' }}</p>
        <p class="text-body-2 text-medium-emphasis">Среднее число выполняемых и ожидающих задач, не проценты</p></v-card
      >
      <v-card class="pa-4"
        ><h3 class="text-body-2 text-medium-emphasis">Оперативная память</h3>
        <p class="metric-value">{{ bytes(data?.memory?.used) }}</p>
        <p class="text-body-2">
          Доступно {{ bytes(data?.memory?.available) }} / всего {{ bytes(data?.memory?.total) }}
        </p></v-card
      >
      <v-card class="pa-4"
        ><h3 class="text-body-2 text-medium-emphasis">Swap</h3>
        <p class="metric-value">{{ data?.swap?.total === 0 ? 'Не используется' : bytes(data?.swap?.used) }}</p>
        <p v-if="data?.swap?.total !== 0" class="text-body-2">
          Доступно {{ bytes(data?.swap?.available) }} / всего {{ bytes(data?.swap?.total) }}
        </p></v-card
      >
      <v-card class="pa-4"
        ><h3 class="text-body-2 text-medium-emphasis">Диск панели</h3>
        <p class="metric-value">{{ bytes(data?.disk?.used) }}</p>
        <p class="text-body-2">Доступно {{ bytes(data?.disk?.available) }} / всего {{ bytes(data?.disk?.total) }}</p>
        <p class="text-body-2 text-medium-emphasis">Файловая система каталога установки</p></v-card
      >
      <v-card class="pa-4"
        ><h3 class="text-body-2 text-medium-emphasis">Температура CPU</h3>
        <p class="metric-value">
          {{ data?.temperature_c == null ? 'Нет данных' : data.temperature_c.toFixed(1) + ' °C' }}
        </p>
        <p class="text-body-2 text-medium-emphasis">Время работы: {{ uptime }}</p></v-card
      >
    </div>
    <v-card class="pa-4 mt-4"
      ><h3 class="section-title mb-2">Службы панели и нод</h3>
      <p class="text-body-2 text-medium-emphasis mb-3">
        Память каждой службы с дочерними процессами. CPU — доля общей мощности устройства. Эти значения не равны памяти
        всей системы.
      </p>
      <p v-if="!data?.services.length" class="text-body-2">Нет данных</p>
      <div v-for="service in data?.services" :key="service.node_id ?? 'panel'" class="service-metric">
        <span class="node-name">{{
          service.node_id
            ? (data?.nodes?.find((n) => n.id === service.node_id)?.name ?? 'Нода ' + service.node_id.slice(0, 8))
            : 'Панель OpenFlux'
        }}</span><span>Память: {{ serviceMemory(service.memory_bytes) }}</span
        ><span>CPU: {{ percent(service.cpu_percent) }}</span>
      </div>
    </v-card>
  </section>
</template>
<style scoped>
.metrics-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  gap: 12px;
}
.metric-value {
  font-size: 1.25rem;
  font-weight: 650;
  margin-block: 8px;
}
.service-metric {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
  padding-block: 12px;
  border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.service-metric > span:first-child {
  flex: 1 1 200px;
}
</style>
