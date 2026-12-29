<script setup lang="ts">
import { onUnmounted, ref } from 'vue';
import { useApi } from '../state';
import { ApiError, isQuiet } from '../api';

const api = useApi();
const password = ref(''),
  busy = ref(false),
  error = ref(''),
  done = ref('');
const controller = new AbortController();
onUnmounted(() => {
  controller.abort();
  password.value = '';
});

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  // The browser has started the download; the in-memory copy is no longer needed.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

async function download() {
  if (!password.value || busy.value) return;
  busy.value = true;
  error.value = '';
  done.value = '';
  try {
    const archive = api.raw(
      'POST',
      '/api/backup',
      { password: password.value },
      { signal: controller.signal, timeout: 140_000 },
    );
    password.value = '';
    const response = await archive;
    const name =
      /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ??
      'openflux-panel-backup.tar.gz';
    save(await response.blob(), name);
    done.value = `Архив ${name} сохранён в папку загрузок.`;
  } catch (e) {
    password.value = '';
    if (controller.signal.aborted || isQuiet(e)) return;
    error.value = !(e instanceof ApiError)
      ? 'Нет ответа панели. Повторите попытку.'
      : e.status === 429
        ? 'Слишком много попыток. Подождите минуту.'
        : e.code === 'invalid_password'
          ? 'Неверный пароль.'
          : e.code === 'backup_blocked' || e.code === 'backup_invalid'
            ? e.message
            : e.code === 'jobs_running'
              ? 'Сейчас выполняются задания. Дождитесь их завершения и повторите.'
              : 'Не удалось создать архив. Повторите попытку.';
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <v-card tag="section" class="pa-6 mb-4" aria-labelledby="backup-title">
    <h2 id="backup-title" class="section-title mb-3">Резервная копия</h2>
    <p class="text-body-2 mb-2">
      Архив с базой панели, аккаунтами и нодами. В нём есть ключи нод и cookies аккаунтов, поэтому храните его так же
      надёжно, как пароли, и не пересылайте.
    </p>
    <p class="text-body-2 text-medium-emphasis mb-5">
      Движки OpenFlux в архив не входят: после восстановления установите их на странице «Устройство». Восстановление
      выполняется на плате, порядок описан в документации панели («Восстановление из архива»).
    </p>
    <form @submit.prevent="download">
      <v-text-field
        v-model="password"
        label="Пароль панели"
        type="password"
        autocomplete="current-password"
        maxlength="1024"
        :disabled="busy"
        required
      />
      <v-alert v-if="error" role="alert" type="error" :icon="false" variant="tonal" class="mb-4">{{ error }}</v-alert>
      <p v-if="done" role="status" class="text-body-2 mb-4">{{ done }}</p>
      <v-btn type="submit" color="primary" :loading="busy" :disabled="!password || busy">Скачать архив</v-btn>
    </form>
  </v-card>
</template>
