<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue';
import { useApi } from '../state';
import { isQuiet } from '../api';
const emit = defineEmits<{ changed: [] }>();
const api = useApi();
const enabled = ref<boolean | null>(null),
  error = ref(''),
  busy = ref(false);
const controller = new AbortController();
let alive = true;
async function request(next?: boolean) {
  busy.value = true;
  error.value = '';
  try {
    const options = { signal: controller.signal };
    const data =
      next === undefined
        ? await api.get<{ enabled: boolean }>('/api/watchdog', options)
        : await api.post<{ enabled: boolean }>('/api/watchdog', { enabled: next }, options);
    if (!alive) return;
    enabled.value = data.enabled;
    if (next !== undefined) emit('changed');
  } catch (e) {
    if (alive && !isQuiet(e))
      error.value = next === undefined ? 'Не удалось загрузить настройку проверок' : 'Не удалось сохранить';
  } finally {
    if (alive) busy.value = false;
  }
}
onMounted(() => void request());
onUnmounted(() => {
  alive = false;
  controller.abort();
});
</script>
<template>
  <v-card class="pa-5 mb-6" variant="flat">
    <h2 class="section-title">Автоматическая проверка туннелей</h2>
    <p class="my-3 text-body-2">
      Раз в 15 минут сторож по очереди проверяет включённые ноды: подключается к туннелю как клиент. После двух
      неудачных проверок подряд он перезапускает только эту ноду. Если по ноде идёт трафик или у платы нет интернета,
      проверка откладывается. Результат виден в списке нод и на странице каждой ноды.
    </p>
    <v-switch
      :model-value="enabled ?? false"
      label="Проверять и перезапускать ноды"
      role="switch"
      color="success"
      hide-details
      inset
      :disabled="enabled === null || busy"
      :loading="busy"
      @update:model-value="request(!!$event)"
    />
    <p v-if="error" role="alert" class="text-error">{{ error }}</p>
  </v-card>
</template>
