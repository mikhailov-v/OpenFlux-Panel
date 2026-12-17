<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { useSession } from '../state';
import { ApiError } from '../api';
import BackupSettings from '../components/BackupSettings.vue';
import AboutPanel from '../components/AboutPanel.vue';

const { api, clearSession } = useSession();
const current = ref(''),
  next = ref(''),
  confirmation = ref(''),
  busy = ref(false),
  error = ref('');
const controller = new AbortController();
const valid = computed(
  () =>
    !!current.value &&
    next.value.length >= 8 &&
    next.value === confirmation.value &&
    new TextEncoder().encode(next.value).length <= 1024 &&
    !/[\r\n\0]/.test(next.value),
);
function clear() {
  current.value = '';
  next.value = '';
  confirmation.value = '';
  error.value = '';
}
onUnmounted(() => {
  controller.abort();
  clear();
});
async function submit() {
  if (!valid.value || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await api.post(
      '/api/password',
      { current_password: current.value, new_password: next.value },
      { signal: controller.signal },
    );
    // The server ended every session: sign in again with the new password.
    clear();
    clearSession();
  } catch (e) {
    if (controller.signal.aborted) return;
    if (!(e instanceof ApiError)) {
      error.value = 'Нет ответа панели. Повторите попытку.';
      return;
    }
    if (e.status === 401) {
      clear();
      return;
    }
    error.value =
      e.status === 429
        ? 'Слишком много попыток. Подождите минуту.'
        : e.status === 403 && e.code === 'invalid_password'
          ? 'Текущий пароль неверен.'
          : e.status === 400
            ? 'Проверьте новый пароль: от 8 символов до 1024 байт, без перевода строки.'
            : 'Не удалось сменить пароль. Повторите попытку.';
    current.value = '';
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <v-card tag="section" class="pa-6 mb-4" aria-labelledby="password-settings-title">
    <h2 id="password-settings-title" class="section-title mb-3">Пароль панели</h2>
    <p class="text-body-2 text-medium-emphasis mb-5">
      Укажите текущий и новый пароль. После смены все устройства выйдут из панели; для входа используйте новый пароль.
    </p>
    <form @submit.prevent="submit">
      <v-text-field
        v-model="current"
        label="Текущий пароль"
        type="password"
        autocomplete="current-password"
        maxlength="1024"
        :disabled="busy"
        required
      />
      <v-text-field
        v-model="next"
        label="Новый пароль"
        type="password"
        autocomplete="new-password"
        maxlength="1024"
        :disabled="busy"
        required
      />
      <v-text-field
        v-model="confirmation"
        label="Повторите новый пароль"
        type="password"
        autocomplete="new-password"
        maxlength="1024"
        :disabled="busy"
        required
      />
      <p v-if="next && confirmation && next !== confirmation" class="text-error mb-3">Новые пароли не совпадают.</p>
      <v-alert v-if="error" role="alert" type="error" :icon="false" variant="tonal" class="mb-4">{{ error }}</v-alert>
      <v-btn type="submit" color="primary" :loading="busy" :disabled="!valid || busy">Сменить пароль</v-btn>
    </form>
  </v-card>
  <BackupSettings />
  <AboutPanel />
</template>
