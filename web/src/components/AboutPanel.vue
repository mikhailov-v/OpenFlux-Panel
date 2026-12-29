<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import type { PanelInstallation, PanelUpdateStatus } from '../../../shared/models';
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
const confirming = ref(false),
  password = ref(''),
  waiting = ref(false);
const progress = computed(() => update.value?.installation);
const running = computed(() => progress.value?.stage === 'downloading' || progress.value?.stage === 'installing');
const locked = computed(() => updateBusy.value || running.value || confirming.value);
let timer: ReturnType<typeof setTimeout>;
watch(running, (active) => {
  if (active) timer = setTimeout(poll, 2000);
});

async function poll() {
  try {
    const next = await api.get<PanelUpdateStatus>('/api/panel/updates', { signal: controller.signal, timeout: 5000 });
    if (!alive) return;
    waiting.value = false;
    const target = progress.value?.version;
    update.value = next;
    if (next.current === target && next.installation?.stage === 'done') {
      window.location.reload();
      return;
    }
    if (!next.installation) updateError.value = 'Не удалось подтвердить результат. Проверьте установленную версию.';
  } catch (e) {
    if (isQuiet(e)) return;
    waiting.value = true;
  }
  if (alive && running.value) timer = setTimeout(poll, 2000);
}

async function install() {
  if (!password.value || !update.value?.latest || updateBusy.value || running.value) return;
  updateBusy.value = true;
  updateError.value = '';
  try {
    const request = api.post<PanelInstallation>(
      '/api/panel/updates/install',
      { password: password.value, version: update.value.latest.version },
      { signal: controller.signal, timeout: 15000 },
    );
    password.value = '';
    const result = await request;
    if (alive) {
      update.value.installation = result;
      confirming.value = false;
    }
  } catch (e) {
    if (alive && !isQuiet(e))
      updateError.value = errorText(
        e,
        'Не удалось начать обновление',
        'Нет ответа панели. Обновите страницу, чтобы проверить состояние.',
      );
  } finally {
    updateBusy.value = false;
  }
}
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
  clearTimeout(timer);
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
    <div v-if="running" role="status" class="my-3">
      <v-progress-linear indeterminate color="primary" class="mb-2" />
      <p v-if="waiting">Ждём подключения к панели после перезапуска…</p>
      <p v-else-if="progress?.stage === 'downloading'">Скачиваем и проверяем версию {{ progress.version }}…</p>
      <p v-else>Устанавливаем версию {{ progress?.version }}. Панель ненадолго отключится.</p>
    </div>
    <template v-else-if="update">
      <v-alert
        v-if="progress?.stage === 'failed' || (progress?.stage === 'done' && progress.version !== update.current)"
        type="error"
        variant="tonal"
        class="my-3"
      >
        Не удалось обновить панель до версии {{ progress.version }}. Работает версия {{ update.current }}. Проверьте
        журнал openflux-panel-update на устройстве.
      </v-alert>
      <v-alert v-else-if="progress?.stage === 'done'" type="success" variant="tonal" class="my-3">
        Панель обновлена до версии {{ update.current }}.
      </v-alert>
      <template v-if="update.available && update.latest">
        <p v-if="!update.can_install" class="text-body-2">
          Для этой установки обновление доступно через терминал. См. раздел «Обновление панели» в документации.
        </p>
        <v-btn
          v-else-if="!confirming"
          color="primary"
          :disabled="updateBusy"
          @click="
            confirming = true;
            updateError = '';
          "
          >Обновить панель</v-btn
        >
        <form v-else @submit.prevent="install">
          <p class="text-body-2 mb-3">
            Перед установкой версии {{ update.latest.version }} панель сохранит резервную копию на устройстве и
            перезапустится. Дождитесь завершения обновления.
          </p>
          <v-text-field
            v-model="password"
            label="Пароль панели"
            type="password"
            autocomplete="current-password"
            maxlength="1024"
            :disabled="updateBusy"
            required
          />
          <div class="d-flex flex-wrap ga-2">
            <v-btn type="submit" color="primary" :loading="updateBusy" :disabled="!password || updateBusy"
              >Установить {{ update.latest.version }}</v-btn
            >
            <v-btn
              variant="text"
              :disabled="updateBusy"
              @click="
                confirming = false;
                password = '';
                updateError = '';
              "
              >Отмена</v-btn
            >
          </div>
        </form>
      </template>
    </template>
    <p v-if="updateError" role="alert" class="text-error mt-2">{{ updateError }}</p>
    <template v-if="update">
      <v-switch
        :model-value="update.enabled"
        label="Раз в сутки проверять, вышла ли новая версия панели"
        role="switch"
        color="success"
        class="mt-3"
        hide-details
        inset
        :disabled="locked"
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
        <v-btn
          variant="text"
          size="small"
          :loading="updateBusy && !confirming"
          :disabled="locked"
          @click="changeUpdates()"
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
  </v-card>
</template>
<style scoped>
.notes {
  white-space: pre-line;
}
</style>
