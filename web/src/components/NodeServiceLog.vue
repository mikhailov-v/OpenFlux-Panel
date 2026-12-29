<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import type { NodeLogEntry } from '../../../shared/models';
import { useApi } from '../state';
import { isQuiet } from '../api';

const props = defineProps<{ nodeId: string }>();
const api = useApi();
const entries = ref<NodeLogEntry[] | null>(null),
  busy = ref(false),
  error = ref(''),
  onlyProblems = ref(false),
  list = ref<HTMLElement | null>(null);
let controller: AbortController | undefined;

const shown = computed(() => (entries.value ?? []).filter((e) => !onlyProblems.value || e.priority <= 4));
const time = (iso: string) =>
  new Date(iso).toLocaleString('ru', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
const level = (priority: number) => (priority <= 3 ? 'error' : priority === 4 ? 'warning' : '');

async function load() {
  controller?.abort();
  controller = new AbortController();
  busy.value = true;
  error.value = '';
  try {
    const log = await api.get<{ entries: NodeLogEntry[] }>('/api/nodes/' + props.nodeId + '/log', {
      signal: controller.signal,
      timeout: 20000,
    });
    entries.value = log.entries;
    await nextTick();
    // Newest lines are at the bottom, like in a terminal.
    list.value?.scrollTo({ top: list.value.scrollHeight });
  } catch (e) {
    if (!isQuiet(e)) error.value = 'Журнал службы недоступен. Повторите позже.';
  } finally {
    busy.value = false;
  }
}
onMounted(() => void load());
onUnmounted(() => controller?.abort());
</script>
<template>
  <section class="mt-4" aria-label="Журнал службы">
    <p class="text-body-2 text-medium-emphasis mb-3">
      Сообщения движка OpenFlux этой ноды за последние 7 дней, не больше 300 строк.
    </p>
    <div class="d-flex align-center ga-3 flex-wrap mb-3">
      <v-switch
        v-model="onlyProblems"
        label="Только ошибки и предупреждения"
        role="switch"
        color="primary"
        hide-details
        inset
      />
      <v-btn variant="text" :loading="busy" :disabled="busy" @click="load">Обновить</v-btn>
    </div>
    <p v-if="error" role="alert" class="text-error">{{ error }}</p>
    <p v-else-if="entries && !shown.length" role="status">
      {{ onlyProblems ? 'Ошибок и предупреждений нет.' : 'Записей нет.' }}
    </p>
    <p v-else-if="!entries" role="status">Загружаем журнал…</p>
    <ol v-else ref="list" class="service-log" tabindex="0" aria-label="Строки журнала службы">
      <li v-for="(entry, index) in shown" :key="index" :class="level(entry.priority)">
        <time :datetime="entry.time">{{ time(entry.time) }}</time> <span>{{ entry.message }}</span>
      </li>
    </ol>
  </section>
</template>
