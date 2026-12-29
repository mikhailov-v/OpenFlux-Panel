<script setup lang="ts">
import { computed, watch } from 'vue';
import type { AccountSummary } from '../../../../shared/models';
import { maxClients, maxServers, profileTitle, type EditorKind, type MaxForm } from './node-form';

const props = defineProps<{
  /** Configured MAX profiles. */
  profiles: AccountSummary[];
  kind: EditorKind;
  /** viewerId of the server account of the node being copied. */
  sourceUid?: string;
  /** Configuring a node with hand-entered tokens: empty token fields keep them. */
  keepTokens: boolean;
  busy: boolean;
}>();
const form = defineModel<MaxForm>({ required: true });

const servers = computed(() => maxServers(props.profiles, props.kind, props.sourceUid));
const clients = computed(() =>
  maxClients(
    props.profiles,
    servers.value.find((a) => a.id === form.value.serverId),
  ),
);
watch(
  () => form.value.serverId,
  () => {
    if (!clients.value.some((a) => a.id === form.value.clientId)) form.value.clientId = '';
  },
);
</script>
<template>
  <template v-if="!form.manual">
    <v-select
      v-model="form.serverId"
      :items="servers"
      :item-title="profileTitle"
      item-value="id"
      label="Серверный аккаунт MAX"
      no-data-text="Нужен профиль MAX с токеном и viewerId"
      :disabled="busy"
    />
    <v-select
      v-model="form.clientId"
      :items="clients"
      :item-title="profileTitle"
      item-value="id"
      label="Клиентский аккаунт MAX"
      no-data-text="Нужен другой профиль MAX с токеном"
      :disabled="busy"
    />
  </template>
  <v-checkbox v-model="form.manual" label="Ввести токены вручную" :disabled="busy" hide-details class="mb-3" />
  <template v-if="form.manual">
    <p class="text-body-2 mb-4">
      Сервер и клиент используют разные аккаунты MAX. Для каждой независимой серверной ноды нужен свой аккаунт. Укажите
      viewerId именно серверного аккаунта.
    </p>
    <v-text-field
      v-model="form.serverUid"
      label="viewerId серверного аккаунта"
      inputmode="numeric"
      maxlength="19"
      :disabled="busy"
      required
    />
    <v-text-field
      v-model="form.serverToken"
      label="Токен серверного аккаунта MAX"
      type="password"
      autocomplete="new-password"
      maxlength="4000"
      :disabled="busy"
      :required="!keepTokens"
    />
    <v-text-field
      v-model="form.clientToken"
      label="Токен клиентского аккаунта MAX"
      type="password"
      autocomplete="new-password"
      maxlength="4000"
      :disabled="busy"
      :required="!keepTokens"
    />
    <p v-if="keepTokens" class="text-body-2 mb-4">
      Оставьте поле токена пустым, чтобы сохранить прежний. При смене аккаунта проверьте его viewerId.
    </p>
  </template>
</template>
