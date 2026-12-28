<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { AccountSummary } from '../../../shared/models';
import { useDialogs, usePageData, useSession } from '../state';
import AccountDialog from '../components/AccountDialog.vue';
import HintButton from '../components/HintButton.vue';
import YandexPanel from '../components/YandexPanel.vue';

const route = useRoute(),
  router = useRouter();
const listUrl = computed(() =>
  typeof route.query.returnTo === 'string' && /^\/accounts(?:\?|$)/.test(route.query.returnTo)
    ? route.query.returnTo
    : '/accounts',
);
const { loginAttempts } = useSession();
const { accounts, loading, error, refresh } = usePageData();
const { editorAccounts } = useDialogs();
const account = computed(() => accounts.value.find((a) => a.id === route.params.id));
const activeNodes = computed(() => account.value?.linked_nodes.filter((n) => !n.deleted) ?? []);
const deletedNodes = computed(() => account.value?.linked_nodes.filter((n) => n.deleted) ?? []);
function actionHint(action: 'выйти' | 'удалить аккаунт') {
  if (account.value?.linked_nodes.length) {
    return activeNodes.value.length
      ? `Аккаунт привязан к нодам. Чтобы ${action}, переключите их на другой аккаунт или удалите окончательно.`
      : `Удалённые ноды сохраняют привязку. Чтобы ${action}, удалите их окончательно или восстановите и смените аккаунт.`;
  }
  return account.value?.busy ? `Чтобы ${action}, дождитесь завершения операции.` : '';
}
const service = computed(
  () =>
    account.value && { cups: 'Cups.online', max: 'MAX', mailru: 'Mail.ru', yandex: 'Яндекс' }[account.value.provider],
);
const dialog = ref<{
  kind: 'rename' | 'max' | 'mailru' | 'cups' | 'logout' | 'delete';
  account: AccountSummary;
} | null>(null);
async function saved() {
  const removed = dialog.value?.kind === 'delete';
  if (removed && account.value) loginAttempts.delete(account.value.id);
  dialog.value = null;
  if (removed) {
    await router.push(listUrl.value);
    await refresh();
  } else await refresh();
}
</script>
<template>
  <section aria-label="Страница аккаунта">
    <div class="d-flex ga-2 flex-wrap mb-4">
      <v-btn :to="listUrl" variant="text">К списку аккаунтов</v-btn>
      <v-btn v-if="editorAccounts" variant="tonal" :to="editorAccounts.origin">Вернуться к ноде</v-btn>
      <v-btn variant="text" :disabled="loading" @click="refresh">Обновить</v-btn>
    </div>
    <p v-if="loading && !account" role="status">Загружаем аккаунт…</p>
    <v-card v-else-if="!account && !error" class="pa-5"
      ><h2 class="section-title mb-3">Аккаунт не найден</h2>
      <p>Возможно, он был удалён. Проверьте список аккаунтов.</p></v-card
    >
    <template v-if="account">
      <v-card class="pa-5 mb-5">
        <p class="text-body-2 text-medium-emphasis mb-2">{{ service }}</p>
        <h2 class="section-title">{{ account.name }}</h2>
        <p v-if="account.provider === 'cups'" class="text-body-2 mt-2">
          {{ account.configured ? 'Вход сохранён' : 'Нужен вход' }}
        </p>
        <p v-if="account.provider === 'max' && account.viewer_id" class="text-body-2 mt-2">
          viewerId: {{ account.viewer_id }}
        </p>
        <p v-if="account.provider === 'mailru'" class="text-body-2 mt-2">
          {{ account.configured ? 'Cookies сохранены' : 'Нужны cookies' }}
        </p>
        <p v-if="account.provider === 'max'" class="text-body-2 mt-2">
          {{ account.configured ? 'Вход сохранён' : 'Нужен вход по номеру телефона' }}
        </p>
        <div class="d-flex ga-2 flex-wrap mt-4">
          <v-btn
            v-if="account.provider !== 'yandex'"
            color="primary"
            :disabled="account.provider === 'max' && account.linked_nodes.length > 0"
            @click="dialog = { kind: account.provider, account }"
            >Настроить {{ service }}</v-btn
          >
          <HintButton
            v-if="account.provider !== 'yandex' && account.configured"
            variant="text"
            color="error"
            :label="'Выйти из ' + service"
            :hint="actionHint('выйти')"
            @click="dialog = { kind: 'logout', account }"
          />
          <v-btn variant="tonal" @click="dialog = { kind: 'rename', account }">Переименовать</v-btn>
          <HintButton
            variant="text"
            color="error"
            label="Удалить аккаунт"
            :hint="actionHint('удалить аккаунт')"
            @click="dialog = { kind: 'delete', account }"
          />
        </div>
        <p v-if="account.linked_nodes.length" class="text-body-2 text-medium-emphasis mt-3">
          Чтобы
          {{ account.provider !== 'yandex' && account.configured ? 'выйти или удалить аккаунт' : 'удалить аккаунт' }},
          сначала удалите привязанные ноды окончательно или переключите их на другой аккаунт. Удалённые ноды тоже
          сохраняют привязку.
        </p>
        <template v-if="account.provider === 'yandex'">
          <v-divider class="mt-5" />
          <YandexPanel :id="account.id" :key="account.id" :name="account.name" />
        </template>
      </v-card>
      <v-card class="pa-5 mb-5">
        <h3 class="section-title mb-3">Ноды, использующие аккаунт ({{ activeNodes.length }})</h3>
        <p v-if="!activeNodes.length" class="text-body-2">Действующих нод нет.</p>
        <v-list v-else density="compact" class="pa-0">
          <v-list-item v-for="node in activeNodes" :key="node.id" :to="'/nodes/' + node.id" :title="node.name" />
        </v-list>
      </v-card>
      <v-card v-if="deletedNodes.length" class="pa-5 mb-5">
        <h3 class="section-title mb-3">Удалённые ноды ({{ deletedNodes.length }})</h3>
        <v-list density="compact" class="pa-0">
          <v-list-item v-for="node in deletedNodes" :key="node.id" :to="'/nodes/' + node.id" :title="node.name" />
        </v-list>
      </v-card>
    </template>
    <AccountDialog v-if="dialog" :key="dialog.kind" v-bind="dialog" @close="dialog = null" @saved="saved" />
  </section>
</template>
