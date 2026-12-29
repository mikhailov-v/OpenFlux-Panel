<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { requestKey } from '../../utils/request-key';
import { useApi } from '../../state';
import { errorText, isQuiet } from '../../api';
import type {
  AccountProvider,
  AccountSummary,
  ExitMode,
  ManagedNode,
  NodeSettings,
  TransportType,
} from '../../../../shared/models';
import MaxAccounts from './MaxAccounts.vue';
import {
  connectionFields,
  emptyMax,
  maxClients,
  maxServers,
  modeOptions,
  nodeJob,
  profileTitle,
  providerOf,
  providerTexts,
  transportOptions,
  usesServiceAccount,
  type EditorKind,
} from './node-form';
import { ResourceCreator, ResourceFailure } from './resource';
import { versionNotes } from '../../utils/engine';

const props = defineProps<{
  kind: EditorKind;
  node?: ManagedNode;
  accounts: AccountSummary[];
  visible: boolean;
  l3Ready?: boolean;
  /** Installed engine versions, newest first. */
  versions?: string[];
}>();
const emit = defineEmits<{ close: []; submitted: []; addAccount: [provider: AccountProvider] }>();
const api = useApi();
let alive = true;
const resources = new ResourceCreator(api, () => alive);

/** A choice only when a new node could run on more than one installed version. */
const versions = computed(() => (props.kind === 'create' ? (props.versions ?? []) : []));
const version = ref(props.versions?.[0] ?? '');
const name = ref(props.kind === 'duplicate' ? (props.node?.name ?? '') + ' — копия' : '');
const transport = ref<TransportType>((props.node?.transport as TransportType) ?? 'telemost');
const url = ref(''),
  cookies = ref(''),
  mode = ref<ExitMode>('l3'),
  start = ref(true),
  busy = ref(false),
  error = ref(''),
  progress = ref('');
/** Settings of the node being configured or copied. */
const original = ref<NodeSettings | null>(null),
  loadFailed = ref(false);
const max = reactive(emptyMax());

const provider = computed(() => providerOf(transport.value));
const serviceAccount = computed(() => usesServiceAccount(provider.value));
const texts = computed(() => providerTexts[provider.value]);

/** Mail.ru or Cups.online account of the node. */
const resourceAccount = ref('');
const resourceProfiles = computed(() => props.accounts.filter((a) => a.provider === provider.value && a.configured));

const availableYandex = computed(() => props.accounts.filter((a) => a.provider === 'yandex' && a.signed_in && !a.busy));
/** With one signed-in Yandex account, a new node uses it. */
const defaultYandex = () => (availableYandex.value.length === 1 ? availableYandex.value[0]!.id : '');
const yandex = ref(props.kind === 'create' ? defaultYandex() : '');
const selectedYandex = computed(() => availableYandex.value.find((a) => a.id === yandex.value));
const yandexItems = computed(() => [
  { title: transport.value === 'vyandex' ? 'Отдельные cookies ноды' : 'Без профиля · готовая ссылка', value: '' },
  ...props.accounts
    .filter((a) => a.provider === 'yandex')
    .map((a) => ({
      title: profileTitle(a) + (a.busy ? ' · выполняется операция' : !a.signed_in ? ' · нужен вход' : ''),
      value: a.id,
      props: { disabled: !a.signed_in || !!a.busy },
    })),
]);

/** Create the meeting, board, document or room with the account instead of pasting a link. */
const automatic = ref(!!yandex.value && props.kind === 'create');
/** The link the editor created; it is cleared with the account it belongs to. */
let generatedUrl = '';

const maxProfiles = computed(() => props.accounts.filter((a) => a.provider === 'max' && a.configured));
const keepTokens = computed(() => props.kind === 'configure' && !original.value?.max_accounts);
const maxReady = computed(() => {
  const server = maxServers(maxProfiles.value, props.kind, original.value?.max_uid).find((a) => a.id === max.serverId);
  return !!server && maxClients(maxProfiles.value, server).some((a) => a.id === max.clientId);
});
const needsCookies = computed(
  () => transport.value === 'vyandex' && !yandex.value && (props.kind === 'create' || !!original.value?.account_id),
);
const canSave = computed(() => {
  if (busy.value || loadFailed.value) return false;
  if (serviceAccount.value) return resourceProfiles.value.some((a) => a.id === resourceAccount.value);
  if (provider.value === 'max' && !max.manual) return maxReady.value;
  return !yandex.value || !!selectedYandex.value;
});

function forgetResource() {
  if (generatedUrl && url.value === generatedUrl) url.value = '';
  generatedUrl = '';
  resources.forget();
}
function chooseProfile(id: string) {
  const profile = serviceAccount.value ? resourceAccount : yandex;
  if (id === profile.value) return;
  profile.value = id;
  forgetResource();
  automatic.value = !!id && !url.value;
  cookies.value = '';
}
watch(transport, (next, old) => {
  url.value = '';
  cookies.value = '';
  generatedUrl = '';
  resources.forget();
  resourceAccount.value =
    serviceAccount.value && resourceProfiles.value.length === 1 ? resourceProfiles.value[0]!.id : '';
  if (next === 'oneme' || serviceAccount.value) yandex.value = '';
  else if (old === 'oneme' || old === 'mailru' || old === 'cupsonline') yandex.value = defaultYandex();
  Object.assign(max, emptyMax());
  automatic.value = serviceAccount.value ? !!resourceAccount.value : !!selectedYandex.value;
});

onUnmounted(() => {
  alive = false;
  cookies.value = '';
  max.serverToken = '';
  max.clientToken = '';
});
/** Configuring and copying start from the node's saved settings. */
onMounted(async () => {
  if (props.kind === 'create') return;
  busy.value = true;
  try {
    const { settings } = await api.get<{ settings: NodeSettings }>('/api/nodes/' + props.node!.id);
    if (!alive) return;
    original.value = settings;
    if (props.kind === 'configure') url.value = settings.url;
    mode.value = settings.mode;
    if (serviceAccount.value) resourceAccount.value = settings.account_id ?? '';
    else yandex.value = settings.account_id ?? '';
    automatic.value =
      props.kind === 'duplicate' && (serviceAccount.value ? !!resourceAccount.value : !!selectedYandex.value);
    if (provider.value === 'max') {
      max.serverUid = props.kind === 'configure' ? (settings.max_uid ?? '') : '';
      max.manual = props.kind === 'configure' && !settings.max_accounts;
      max.serverId = props.kind === 'configure' ? (settings.max_accounts?.server ?? '') : '';
      max.clientId = settings.max_accounts?.client ?? '';
    }
  } catch (e) {
    if (alive && !isQuiet(e)) {
      loadFailed.value = true;
      error.value = 'Не удалось прочитать настройки. Закройте окно и повторите попытку.';
    }
  } finally {
    if (alive) busy.value = false;
  }
});

/** The account job that creates the resource; undefined when the owner pasted a link. */
function resourceJob() {
  const account = serviceAccount.value ? resourceAccount.value : selectedYandex.value?.id;
  if (!automatic.value || !account) return undefined;
  const title = name.value || props.node?.name || 'OpenFlux';
  if (provider.value === 'cups') return { kind: 'cups.resource' as const, account_id: account, name: title };
  if (provider.value === 'mailru') return { kind: 'mailru.resource' as const, account_id: account, name: title };
  const kind = transport.value as 'telemost' | 'boards' | 'vyandex';
  return { kind: 'yandex.resource' as const, account_id: account, transport: kind, name: title };
}

let lastBody = '',
  key = '';
async function save() {
  if (!canSave.value) return;
  error.value = '';
  busy.value = true;
  try {
    const job = resourceJob();
    if (job) {
      progress.value = texts.value.progress;
      const created = await resources.create(provider.value, job);
      if (!created) return;
      url.value = generatedUrl = created;
      automatic.value = false;
      progress.value = 'Ресурс готов. Создаём ноду…';
    }
    const input = nodeJob(
      props.kind,
      props.node?.id,
      { name: name.value, transport: transport.value, url: url.value, mode: mode.value, start: start.value },
      connectionFields({
        transport: transport.value,
        serviceAccount: resourceAccount.value,
        yandex: yandex.value,
        max,
        cookies: cookies.value,
        hadAccount: !!original.value?.account_id,
      }),
      versions.value.length > 1 || version.value?.startsWith('dev-') ? version.value : undefined,
    );
    // Saving the same node again repeats the same job.
    const body = JSON.stringify(input);
    if (body !== lastBody) {
      lastBody = body;
      key = requestKey();
    }
    await api.post('/api/jobs', input, { key });
    if (alive) {
      cookies.value = '';
      emit('submitted');
    }
  } catch (e) {
    if (alive && !isQuiet(e))
      error.value =
        e instanceof ResourceFailure
          ? e.message
          : errorText(e, 'Не удалось сохранить ноду', 'Нет ответа панели. Можно повторить тот же запрос.');
  } finally {
    if (alive) {
      busy.value = false;
      progress.value = '';
    }
  }
}
</script>
<template>
  <v-dialog
    :model-value="visible"
    max-width="620"
    :persistent="busy"
    @update:model-value="!$event && visible && emit('close')"
  >
    <v-card class="pa-5 pa-sm-6">
      <h2 class="section-title mb-5">
        {{ kind === 'create' ? 'Добавить ноду' : kind === 'duplicate' ? 'Создать копию' : 'Настройки ноды' }}
      </h2>
      <form @submit.prevent="save">
        <v-text-field
          v-if="kind !== 'configure'"
          v-model="name"
          label="Имя ноды"
          maxlength="120"
          :disabled="busy"
          required
        />
        <v-select
          v-if="kind === 'create'"
          v-model="transport"
          :items="transportOptions"
          label="Транспорт"
          :disabled="busy"
        />
        <v-alert v-if="transport === 'cupsonline'" type="info" variant="tonal" class="mb-4"
          >Комнаты создаются в аккаунте All Cups. Туннель через Cups медленный (около 20 КБ/с) и работает только с
          клиентом на ядре v0.18.0.</v-alert
        >
        <v-alert v-if="kind === 'duplicate'" type="info" :icon="false" variant="tonal" class="mb-4"
          >{{
            transport === 'oneme'
              ? 'Для копии нужен другой серверный аккаунт MAX и его данные.'
              : 'Для копии нужен отдельный ресурс.'
          }}
          Новый ключ подключения будет создан автоматически.</v-alert
        >
        <v-select
          v-if="provider === 'yandex'"
          :model-value="yandex"
          :items="yandexItems"
          label="Аккаунт Яндекса"
          :disabled="busy"
          @update:model-value="chooseProfile"
        />
        <v-select
          v-if="serviceAccount"
          :model-value="resourceAccount"
          :items="resourceProfiles"
          item-title="name"
          item-value="id"
          :label="'Аккаунт ' + texts.account"
          :no-data-text="'Добавьте профиль ' + texts.account + ' и выполните вход'"
          :disabled="busy"
          @update:model-value="chooseProfile"
        />
        <v-btn variant="text" class="mb-3" :disabled="busy" @click="emit('addAccount', provider)"
          >Добавить аккаунт {{ texts.account }}</v-btn
        >
        <v-checkbox
          v-if="(selectedYandex && provider === 'yandex') || (resourceAccount && serviceAccount)"
          v-model="automatic"
          :label="texts.automatic"
          :disabled="busy"
          hide-details
          class="mb-4"
        />
        <v-text-field
          v-if="transport !== 'oneme' && !automatic"
          v-model="url"
          :label="texts.url"
          type="url"
          maxlength="500"
          :disabled="busy"
          required
        />
        <MaxAccounts
          v-if="transport === 'oneme'"
          v-model="max"
          :profiles="maxProfiles"
          :kind="kind"
          :source-uid="original?.max_uid"
          :keep-tokens="keepTokens"
          :busy="busy"
        />
        <v-select
          v-if="kind !== 'duplicate'"
          v-model="mode"
          :items="modeOptions"
          label="Режим выхода"
          :disabled="busy"
        />
        <template v-if="versions.length > 1 || version?.startsWith('dev-')">
          <v-select v-model="version" :items="versions" label="Версия OpenFlux" :disabled="busy" hide-details />
          <v-alert v-if="version?.startsWith('dev-')" type="warning" class="mt-2"
            >При следующей замене экспериментального ядра эта нода будет удалена безвозвратно.</v-alert
          >
          <p class="text-body-2 text-medium-emphasis mt-1 mb-4">
            {{ versionNotes[version] }} Версию можно сменить позже на странице ноды.
          </p>
        </template>
        <v-alert v-if="mode === 'l3' && l3Ready === false" type="warning" :icon="false" variant="tonal" class="mb-4"
          >Перед запуском подготовьте L3 в разделе «Устройство». Можно сохранить ноду выключенной.</v-alert
        >
        <v-textarea
          v-if="transport === 'vyandex' && !yandex"
          v-model="cookies"
          :label="needsCookies ? 'Cookies Яндекса в формате Netscape' : 'Новые cookies Яндекса (необязательно)'"
          :disabled="busy"
          maxlength="48000"
          rows="4"
          autocomplete="off"
          spellcheck="false"
          :required="needsCookies"
        />
        <p v-if="transport === 'vyandex' && !yandex" class="text-body-2 text-medium-emphasis mb-4">
          Эта нода использует отдельные cookies.
        </p>
        <v-checkbox
          v-if="kind !== 'configure'"
          v-model="start"
          label="Запустить после создания"
          :disabled="busy"
          hide-details
          class="mb-4"
        />
        <p v-if="progress" role="status" class="mb-4">{{ progress }}</p>
        <p v-if="error" role="alert" class="text-error mb-4">{{ error }}</p>
        <div class="d-flex ga-2 flex-wrap">
          <v-btn type="submit" color="primary" :loading="busy" :disabled="!canSave">{{
            kind === 'configure' ? 'Сохранить' : 'Создать ноду'
          }}</v-btn>
          <v-btn variant="text" :disabled="busy" @click="emit('close')">Отмена</v-btn>
        </div>
      </form>
    </v-card>
  </v-dialog>
</template>
