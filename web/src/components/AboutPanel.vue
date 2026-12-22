<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import type { PanelUpdateStatus } from '../../../shared/models';
import { useApi } from '../state';
import { errorText, isQuiet } from '../api';

const api = useApi();

const version = ref<{ version: string; revision: string | null } | null>(null),
  failed = ref(false),
  update = ref<PanelUpdateStatus | null>(null),
  updateBusy = ref(false),
  updateError = ref('');
const controller = new AbortController();
let alive = true;
onMounted(async () => {
  const options = { signal: controller.signal };
  await Promise.all([
    api.get<{ version: string; revision: string | null }>('/api/version', options).then(
      (v) => (version.value = v),
      () => {
        if (!controller.signal.aborted) failed.value = true;
      },
    ),
    api.get<PanelUpdateStatus>('/api/panel/updates', options).then(
      (u) => (update.value = u),
      (e) => {
        if (alive && !isQuiet(e)) updateError.value = 'Не удалось узнать, есть ли новая версия';
      },
    ),
  ]);
});
onUnmounted(() => {
  alive = false;
  controller.abort();
});
/** Turns the daily check on or off (`enabled`), or asks now (no argument). */
async function changeUpdates(enabled?: boolean) {
  updateBusy.value = true;
  updateError.value = '';
  try {
    const options = { signal: controller.signal };
    const next =
      enabled === undefined
        ? await api.post<PanelUpdateStatus>('/api/panel/updates/check', {}, options)
        : await api.post<PanelUpdateStatus>('/api/panel/updates', { enabled }, options);
    if (alive) update.value = next;
  } catch (e) {
    if (alive && !isQuiet(e))
      updateError.value =
        enabled === undefined
          ? errorText(e, 'Не удалось проверить', 'Нет ответа панели')
          : errorText(e, 'Не удалось сохранить', 'Нет ответа панели');
  } finally {
    if (alive) updateBusy.value = false;
  }
}
const text = computed(() =>
  version.value
    ? `Версия ${version.value.version}` +
      (version.value.revision ? `, сборка ${version.value.revision.slice(0, 7)}.` : '.')
    : '',
);
const day = (date: string) => new Date(date + 'T00:00:00').toLocaleDateString('ru-RU');
</script>
<template>
  <v-card tag="section" class="pa-6 mb-4" aria-labelledby="about-title">
    <h2 id="about-title" class="section-title mb-3">О панели</h2>
    <p v-if="version" class="text-body-2 mb-2" data-testid="panel-version">{{ text }}</p>
    <p v-else-if="failed" class="text-body-2 mb-2">Версию узнать не удалось.</p>
    <v-alert
      v-if="update?.available && update.latest"
      type="info"
      variant="tonal"
      class="my-3"
      :title="`Доступна версия ${update.latest.version}`"
    >
      <p v-if="update.latest.date" class="text-body-2">Выпущена {{ day(update.latest.date) }}.</p>
      <p v-if="update.latest.notes" class="text-body-2 notes mt-2">{{ update.latest.notes }}</p>
    </v-alert>
    <p class="text-body-2 text-medium-emphasis">
      Панель обновляется на плате из терминала: новой сборке нужны права root, а ошибка при обновлении из браузера могла
      бы закрыть доступ к самой панели. Порядок описан в документации («Обновление панели»).
    </p>
    <template v-if="update">
      <v-switch
        :model-value="update.enabled"
        label="Раз в сутки проверять, вышла ли новая версия панели"
        role="switch"
        color="success"
        class="mt-3"
        hide-details
        inset
        :disabled="updateBusy"
        @update:model-value="changeUpdates(!!$event)"
      />
      <div class="d-flex flex-wrap align-center ga-2 mt-1">
        <p class="text-body-2 text-medium-emphasis">
          <template v-if="!update.enabled">Ежедневная проверка выключена. </template>
          <template v-if="update.checked_at">
            Проверено {{ new Date(update.checked_at).toLocaleString('ru-RU')
            }}<template v-if="update.latest && !update.available">: установлена последняя версия</template>.
          </template>
          <template v-else-if="update.enabled">Проверка ещё не выполнялась.</template>
        </p>
        <v-btn variant="text" size="small" :loading="updateBusy" :disabled="updateBusy" @click="changeUpdates()"
          >Проверить сейчас</v-btn
        >
      </div>
      <p v-if="update.failed" class="text-body-2 text-warning">
        Последняя проверка не удалась, подробности в журнале панели.
      </p>
    </template>
    <div class="mt-4 text-body-2">
      <p>OpenFlux Panel — независимый проект. Движок OpenFlux устанавливается отдельно.</p>
      <div class="d-flex flex-wrap ga-3 mt-2">
        <a class="text-primary" href="/LICENSE.txt" target="_blank" rel="noopener">Панель (MIT)</a>
        <a class="text-primary" href="/THIRD_PARTY_NOTICES.txt" target="_blank" rel="noopener"
          >OpenFlux (GPL-3.0) и другие лицензии</a
        >
      </div>
    </div>
    <p v-if="updateError" role="alert" class="text-error">{{ updateError }}</p>
  </v-card>
</template>
<style scoped>
.notes {
  white-space: pre-line;
}
</style>
