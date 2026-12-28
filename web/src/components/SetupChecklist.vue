<script setup lang="ts">
import { computed, nextTick } from 'vue';
import { useRouter } from 'vue-router';
import { mdiCheckCircle, mdiCircleOutline } from '@mdi/js';
import { useDialogs, usePageData } from '../state';
import { installedVersions } from '../utils/engine';

const { engine, engineReady, l3, accounts } = usePageData();
const { createNode } = useDialogs();
const router = useRouter();

/** The controls of the first two steps are further down this page. */
function show(id: string) {
  const heading = document.getElementById(id);
  heading?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  heading?.focus({ preventScroll: true });
}
/** The editor opens over the node list, where the new node will appear. */
async function addNode() {
  await router.push('/nodes');
  // Navigation closes open dialogs: let that happen first.
  await nextTick();
  createNode();
}

interface Step {
  title: string;
  done: boolean;
  description: string;
  action: { label: string; to?: string; run?: () => void; primary?: boolean; disabled?: boolean };
  /** Shown next to the title of a step that is not required. */
  note?: string;
}

const steps = computed<Step[]>(() => [
  {
    title: 'Установите движок OpenFlux',
    done: engineReady.value,
    description: engineReady.value
      ? `Установлено: OpenFlux ${installedVersions(engine.value).join(', ')}.`
      : 'Программа, на которой работают ноды. Без неё создать ноду нельзя.',
    action: { label: 'Перейти к движку', run: () => show('device-engine') },
  },
  {
    title: 'Подготовьте L3',
    done: !!l3.value?.ready,
    description: l3.value?.ready
      ? 'Ноды могут работать в основном режиме L3.'
      : 'L3 — основной режим: весь трафик телефона идёт через плату. Без него ноды работают только в режиме L4.',
    action: { label: 'Перейти к L3', run: () => show('device-l3') },
    note: 'рекомендуется',
  },
  {
    title: 'Подключите аккаунт',
    done: accounts.value.some((a) => a.signed_in || a.configured),
    description:
      'Для Cups.online, Mail.ru и MAX аккаунт обязателен. Для сервисов Яндекса он нужен, чтобы панель сама создавала встречу или документ; можно обойтись своей ссылкой.',
    action: { label: 'Открыть «Аккаунты»', to: '/accounts' },
    note: 'по желанию',
  },
  {
    title: 'Добавьте первую ноду',
    done: false,
    description: engineReady.value
      ? 'Выберите сервис, режим и ссылку. После создания на странице ноды будет QR-профиль для телефона.'
      : 'Станет доступно после установки движка.',
    action: { label: 'Добавить ноду', run: () => void addNode(), primary: true, disabled: !engineReady.value },
  },
]);
</script>
<template>
  <v-card tag="section" class="pa-5 mb-4" aria-labelledby="setup-title">
    <h2 id="setup-title" class="section-title">Первый запуск</h2>
    <p class="text-body-2 text-medium-emphasis mt-1 mb-4">
      Четыре шага до подключения телефона. Подробно, с картинками, — в
      <router-link to="/guide/first-run">справке</router-link>.
    </p>
    <ol class="setup-steps">
      <li v-for="(step, index) in steps" :key="step.title" :class="{ done: step.done }">
        <v-icon
          :icon="step.done ? mdiCheckCircle : mdiCircleOutline"
          :color="step.done ? 'success' : 'secondary'"
          size="24"
          aria-hidden="true"
        />
        <div class="setup-step-body">
          <h3 class="setup-step-title">
            {{ index + 1 }}. {{ step.title }}
            <span v-if="step.done" class="d-sr-only">— выполнено</span>
            <span v-else-if="step.note" class="text-medium-emphasis font-weight-regular">— {{ step.note }}</span>
          </h3>
          <p class="text-body-2 mt-1">{{ step.description }}</p>
          <v-btn
            v-if="!step.done"
            class="mt-2"
            :variant="step.action.primary ? 'flat' : 'tonal'"
            :color="step.action.primary ? 'primary' : undefined"
            :to="step.action.to"
            :disabled="step.action.disabled"
            @click="step.action.run?.()"
            >{{ step.action.label }}</v-btn
          >
        </div>
      </li>
    </ol>
  </v-card>
</template>
