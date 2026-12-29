<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { useApi } from '../state';
import { errorText, isQuiet } from '../api';

const props = defineProps<{
  provider: 'mailru' | 'max';
  accountId: string;
  attempt: string;
  width: number;
  height: number;
}>();
const service = props.provider === 'mailru' ? 'Mail.ru' : 'MAX';
const emit = defineEmits<{ done: []; error: [message: string] }>();
const api = useApi();
const image = ref('');
const delayed = ref(false);
const viewer = ref<HTMLElement | null>(null);
const inputText = ref('');
let stopped = false;
let timer: ReturnType<typeof setTimeout> | undefined;
// One frame request at a time: each is a screenshot on a small board.
let polling = false;
let again = false;
let pointerStart: { x: number; y: number } | null = null;

const base = () => `/api/accounts/${props.accountId}/${props.provider}/web/`;
/** The next frame soon after `ms`, or right after the one on its way. */
function schedule(ms: number) {
  if (polling) {
    again ||= ms < 1200;
    return;
  }
  clearTimeout(timer);
  timer = setTimeout(() => void poll(), ms);
}
async function poll() {
  if (stopped || polling) return;
  polling = true;
  again = false;
  try {
    const result = await api.post<{ stage: 'loading' } | { stage: 'waiting'; image: string } | { stage: 'done' }>(
      base() + 'frame',
      { attempt: props.attempt },
      { timeout: 20000 },
    );
    if (stopped) return;
    if (result.stage === 'done') {
      stopped = true;
      emit('done');
      return;
    }
    delayed.value = result.stage === 'loading' && !!image.value;
    if (result.stage === 'waiting') image.value = result.image;
    polling = false;
    schedule(again ? 100 : 1200);
  } catch (e) {
    if (!stopped && !isQuiet(e))
      emit('error', errorText(e, 'Не удалось получить изображение ' + service + '.', 'Нет ответа панели'));
  } finally {
    polling = false;
  }
}
// Keep keystrokes in order even when requests take different amounts of time.
let pending = Promise.resolve();
function input(action: Record<string, unknown>) {
  pending = pending.then(() => sendInput(action));
  return pending;
}
async function sendInput(action: Record<string, unknown>) {
  if (stopped) return;
  try {
    await api.post(base() + 'input', { attempt: props.attempt, action }, { timeout: 15000 });
    // Show the result of the action without waiting for the regular frame.
    if (!stopped) schedule(100);
  } catch (e) {
    if (!stopped && !isQuiet(e))
      emit('error', errorText(e, 'Не удалось передать действие в ' + service + '.', 'Нет ответа панели'));
  }
}
function coordinates(event: PointerEvent) {
  const rect =
    viewer.value?.querySelector('img')?.getBoundingClientRect() ??
    (event.currentTarget as HTMLElement).getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(props.width, Math.round(((event.clientX - rect.left) / rect.width) * props.width))),
    y: Math.max(0, Math.min(props.height, Math.round(((event.clientY - rect.top) / rect.height) * props.height))),
  };
}
function pointerDown(event: PointerEvent) {
  viewer.value?.focus();
  pointerStart = coordinates(event);
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}
function pointerUp(event: PointerEvent) {
  const start = pointerStart;
  pointerStart = null;
  if (!start) return;
  const end = coordinates(event);
  if (Math.abs(end.x - start.x) + Math.abs(end.y - start.y) < 6) void input({ kind: 'click', ...end });
  else void input({ kind: 'drag', ...start, to_x: end.x, to_y: end.y });
}
function keyDown(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key.length === 1) {
    event.preventDefault();
    void input({ kind: 'text', value: event.key });
  } else if (
    ['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(
      event.key,
    )
  ) {
    event.preventDefault();
    void input({ kind: 'key', value: event.key });
  }
}
function paste(event: ClipboardEvent) {
  const value = event.clipboardData?.getData('text')?.slice(0, 100);
  if (value) {
    event.preventDefault();
    void input({ kind: 'text', value });
  }
}
function sendText() {
  if (!inputText.value) return;
  void input({ kind: 'text', value: inputText.value.slice(0, 100) });
  inputText.value = '';
  viewer.value?.focus();
}
function wheel(event: WheelEvent) {
  const element = viewer.value;
  if (
    element &&
    ((event.deltaY > 0 && element.scrollTop + element.clientHeight < element.scrollHeight - 2) ||
      (event.deltaY < 0 && element.scrollTop > 2))
  )
    return;
  event.preventDefault();
  void input({ kind: 'scroll', delta_y: Math.max(-1500, Math.min(1500, Math.round(event.deltaY))) });
}
onMounted(() => void poll());
onUnmounted(() => {
  stopped = true;
  clearTimeout(timer);
  void api.post(base() + 'cancel', { attempt: props.attempt }).catch(() => undefined);
});
</script>

<template>
  <div>
    <p v-if="provider === 'mailru'" class="mb-3 text-body-2">
      Завершите вход в Mail.ru через VK ID в окне ниже. Если потребуется, введите код или пройдите CAPTCHA. Панель
      проверит и сохранит сессию автоматически.
    </p>
    <p v-else class="mb-3 text-body-2">
      Это браузер MAX на сервере. Нажмите на поле номера в изображении и вводите текст с клавиатуры. CAPTCHA можно
      решать мышью. После входа данные сохранятся автоматически.
    </p>
    <div
      ref="viewer"
      class="login-browser-viewer"
      tabindex="0"
      role="application"
      :aria-label="'Браузер ' + service + ' на сервере'"
      @pointerdown.prevent="pointerDown"
      @pointerup.prevent="pointerUp"
      @keydown="keyDown"
      @paste="paste"
      @wheel="wheel"
    >
      <img
        v-if="image"
        :src="image"
        :width="width"
        :height="height"
        :alt="'Сайт ' + service + ' в браузере сервера'"
        draggable="false"
      />
      <div v-else class="pa-6 text-center">Открываем {{ service }}…</div>
    </div>
    <p v-if="delayed" class="mt-2 text-body-2">{{ service }} обрабатывает запрос. Ждём обновления изображения…</p>
    <div class="d-flex ga-2 align-center mt-3">
      <v-text-field
        v-model="inputText"
        :type="provider === 'mailru' ? 'password' : 'text'"
        label="Текст для выбранного поля"
        hide-details
        density="compact"
        autocomplete="off"
        @keydown.enter.prevent="sendText"
      />
      <v-btn type="button" variant="tonal" :disabled="!inputText" @click="sendText">Ввести</v-btn>
    </div>
  </div>
</template>

<style scoped>
.login-browser-viewer {
  width: 100%;
  max-height: 65vh;
  overflow: auto;
  outline: 1px solid rgb(var(--v-theme-outline));
  cursor: pointer;
  touch-action: pan-y;
}
.login-browser-viewer:focus {
  outline: 2px solid rgb(var(--v-theme-primary));
}
.login-browser-viewer img {
  display: block;
  width: 100%;
  height: auto;
  user-select: none;
}
</style>
