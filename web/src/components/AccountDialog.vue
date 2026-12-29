<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import type { AccountProvider, AccountRecord, AccountSummary } from '../../../shared/models';
import { useApi } from '../state';
import { ApiError, errorText, isQuiet } from '../api';
import LoginBrowser from './LoginBrowser.vue';

const props = defineProps<{
  kind: 'create' | 'rename' | 'max' | 'mailru' | 'cups' | 'logout' | 'delete';
  account?: AccountSummary;
  initialProvider?: AccountProvider;
}>();
const emit = defineEmits<{ close: []; saved: [created?: AccountRecord] }>();
const api = useApi();
const name = ref(props.account?.name ?? ''),
  provider = ref<AccountProvider>(props.initialProvider ?? 'yandex');
const token = ref(''),
  phone = ref(''),
  sms = ref(''),
  maxAttempt = ref(''),
  maxStage = ref<'phone' | 'code' | 'web'>('phone'),
  webAttempt = ref(''),
  webWidth = ref(760),
  webHeight = ref(750),
  createdMax = ref<AccountRecord | null>(null),
  error = ref(''),
  saving = ref(false);
const logoutUnconfirmed = ref(false);
const mailruManual = ref(false);
const mailruPassword = ref('');
const insecure = !window.isSecureContext;
const mailruExport = ref(false);
const sdcs = ref(''),
  email = ref('');
function cookieValueRule(value: string) {
  return (
    (/^[\x21-\x7e]+$/.test(value) && !/[;"\\]/.test(value) && !/^(Mpop|sdcs)=/i.test(value)) ||
    'Скопируйте только содержимое ячейки Value, без имени cookie и пробелов.'
  );
}
const sdcsRule = (value: string) => !value || cookieValueRule(value);
function mailruCookies() {
  if (mailruExport.value) return token.value;
  const rows = [['.mail.ru', 'TRUE', '/', 'TRUE', '0', 'Mpop', token.value]];
  if (sdcs.value) rows.push(['.cloud.mail.ru', 'TRUE', '/', 'TRUE', '0', 'sdcs', sdcs.value]);
  return rows.map((row) => row.join('\t')).join('\n');
}
function resetMailru(manual: boolean, message = '') {
  webAttempt.value = '';
  mailruManual.value = manual;
  mailruExport.value = false;
  clearCookies();
  error.value = message;
}
function clearCookies() {
  mailruPassword.value = '';
  token.value = '';
  sdcs.value = '';
}
const controller = new AbortController();
onUnmounted(() => {
  controller.abort();
  clearCookies();
});
const services = [
  { title: 'Яндекс', value: 'yandex' },
  { title: 'MAX', value: 'max' },
  { title: 'Mail.ru', value: 'mailru' },
  { title: 'Cups.online', value: 'cups' },
];
const title = computed(
  () =>
    ({
      create: 'Добавить аккаунт',
      rename: 'Переименовать аккаунт',
      cups: 'Войти в Cups.online',
      max: 'Настроить MAX',
      mailru: 'Настроить Mail.ru',
      logout: 'Выйти из аккаунта?',
      delete: 'Удалить аккаунт?',
    })[props.kind],
);
const phoneRule = (value: string) =>
  /^\+[1-9]\d{9,14}$/.test(value.replace(/[\s()-]/g, '')) || 'Укажите номер с кодом страны, например +79991234567.';
const smsRule = (value: string) => /^\d{4,8}$/.test(value.trim()) || 'Укажите код из сообщения MAX.';
const valid = computed(() => {
  if (props.kind === 'mailru' && !mailruManual.value)
    return !webAttempt.value && !!email.value.trim() && !!mailruPassword.value;
  if (props.kind === 'cups') return !!email.value.trim() && !!token.value;
  if (props.kind === 'mailru')
    return mailruExport.value
      ? !!token.value.trim()
      : cookieValueRule(token.value) === true && sdcsRule(sdcs.value) === true && mailruCookies().length <= 48000;
  if (props.kind === 'max' || (props.kind === 'create' && provider.value === 'max'))
    return maxStage.value === 'code'
      ? smsRule(sms.value) === true
      : maxStage.value === 'phone' && phoneRule(phone.value) === true;
  return props.kind === 'delete' || !!name.value.trim();
});
function resetMax() {
  webAttempt.value = '';
  maxStage.value = 'phone';
  maxAttempt.value = '';
  sms.value = '';
  error.value = '';
}
async function ensureMaxAccount(suffix: string) {
  const generatedName = 'MAX · ' + suffix;
  if (!props.account && !createdMax.value)
    createdMax.value = await api.post<AccountRecord>(
      '/api/accounts',
      { name: generatedName, provider: 'max' },
      { signal: controller.signal },
    );
  if (createdMax.value && createdMax.value.name !== generatedName) {
    await api.send(
      'PATCH',
      '/api/accounts/' + createdMax.value.id,
      { name: generatedName },
      { signal: controller.signal },
    );
    createdMax.value = { ...createdMax.value, name: generatedName };
  }
  return props.account?.id ?? createdMax.value?.id;
}
async function openMailruWeb(withPassword: boolean) {
  if (saving.value || !props.account || webAttempt.value || (withPassword && !valid.value)) return;
  saving.value = true;
  error.value = '';
  try {
    const result = await api.post<{ attempt: string; width: number; height: number }>(
      '/api/accounts/' + props.account.id + '/mailru/web/start',
      withPassword ? { credentials: { email: email.value.trim(), password: mailruPassword.value } } : {},
      { signal: controller.signal, timeout: 15000 },
    );
    if (!controller.signal.aborted) {
      webAttempt.value = result.attempt;
      webWidth.value = result.width;
      webHeight.value = result.height;
    }
  } catch (e) {
    if (!controller.signal.aborted && !isQuiet(e)) error.value = errorText(e, 'Не удалось открыть Mail.ru на сервере.');
  } finally {
    mailruPassword.value = '';
    saving.value = false;
  }
}
async function openMaxWeb() {
  if (saving.value || phoneRule(phone.value) !== true) {
    error.value = 'Сначала укажите номер телефона MAX.';
    return;
  }
  saving.value = true;
  error.value = '';
  try {
    const accountId = await ensureMaxAccount(phone.value.replace(/\D/g, '').slice(-4));
    if (!accountId || controller.signal.aborted) return;
    const result = await api.post<{ attempt: string; width: number; height: number }>(
      '/api/accounts/' + accountId + '/max/web/start',
      { phone: phone.value.trim() },
      { signal: controller.signal, timeout: 45000 },
    );
    if (!controller.signal.aborted) {
      webAttempt.value = result.attempt;
      webWidth.value = result.width;
      webHeight.value = result.height;
      maxStage.value = 'web';
    }
  } catch (e) {
    if (!controller.signal.aborted && !isQuiet(e))
      error.value = errorText(e, 'Не удалось открыть MAX на сервере.', 'Нет ответа панели');
  } finally {
    saving.value = false;
  }
}
async function submitMax() {
  if (saving.value || !valid.value) return;
  saving.value = true;
  error.value = '';
  try {
    const accountId = await ensureMaxAccount(phone.value.replace(/\D/g, '').slice(-4));
    if (!accountId || controller.signal.aborted) return;
    const base = '/api/accounts/' + accountId + '/max/login/';
    if (maxStage.value === 'phone') {
      const result = await api.post<{ stage: 'code'; attempt: string } | { stage: 'captcha_required' }>(
        base + 'start',
        { phone: phone.value.trim() },
        { signal: controller.signal, timeout: 25000 },
      );
      if (!controller.signal.aborted) {
        if (result.stage === 'captcha_required') {
          saving.value = false;
          await openMaxWeb();
        } else {
          maxAttempt.value = result.attempt;
          maxStage.value = 'code';
        }
      }
    } else {
      await api.post(
        base + 'confirm',
        { attempt: maxAttempt.value, code: sms.value.trim() },
        { signal: controller.signal, timeout: 35000 },
      );
      if (!controller.signal.aborted) emit('saved', createdMax.value ?? undefined);
    }
  } catch (e) {
    if (!controller.signal.aborted && !isQuiet(e))
      error.value = errorText(e, 'Не удалось войти в MAX.', 'Нет ответа панели');
  } finally {
    saving.value = false;
  }
}
async function submit(localOnly = false) {
  if (props.kind === 'mailru' && !mailruManual.value) return openMailruWeb(true);
  if (props.kind === 'max' || (props.kind === 'create' && provider.value === 'max')) {
    if (maxStage.value === 'web') return;
    return submitMax();
  }
  if (saving.value || !valid.value) return;
  saving.value = true;
  error.value = '';
  const id = props.account?.id;
  const endpoint =
    props.kind === 'create'
      ? '/api/accounts'
      : '/api/accounts/' + id + (['max', 'mailru', 'cups', 'logout'].includes(props.kind) ? '/' + props.kind : '');
  const method = (
    {
      create: 'POST',
      rename: 'PATCH',
      max: 'PUT',
      cups: 'PUT',
      mailru: 'PUT',
      logout: 'POST',
      delete: 'DELETE',
    } as const
  )[props.kind];
  const body =
    props.kind === 'create'
      ? { name: name.value.trim(), provider: provider.value }
      : props.kind === 'rename'
        ? { name: name.value.trim() }
        : props.kind === 'delete' || props.kind === 'logout'
          ? { confirm: id, ...(localOnly ? { local_only: true } : {}) }
          : props.kind === 'cups'
            ? { email: email.value.trim(), password: token.value }
            : props.kind === 'mailru'
              ? { cookies: mailruCookies() }
              : {};
  try {
    const result = await api.send<AccountRecord>(method, endpoint, body, { signal: controller.signal });
    if (!controller.signal.aborted) {
      clearCookies();
      emit('saved', props.kind === 'create' ? result : undefined);
    }
  } catch (e) {
    logoutUnconfirmed.value = props.kind === 'logout' && e instanceof ApiError && e.code === 'max_logout_unconfirmed';
    if (!controller.signal.aborted && !isQuiet(e))
      error.value = errorText(e, 'Не удалось сохранить изменения.', 'Нет ответа панели');
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <v-dialog
    :model-value="true"
    :persistent="saving"
    :max-width="webAttempt ? 840 : 480"
    aria-labelledby="account-dialog-title"
    @update:model-value="!$event && emit('close')"
  >
    <v-card class="pa-6"
      ><form @submit.prevent="submit()">
        <h2 id="account-dialog-title" class="section-title mb-4">{{ title }}</h2>
        <v-alert v-if="error" role="alert" type="error" variant="tonal" :icon="false" class="mb-3">{{ error }}</v-alert>
        <v-select
          v-if="kind === 'create'"
          v-model="provider"
          :items="services"
          label="Сервис"
          :disabled="saving || !!initialProvider || !!createdMax"
        />
        <v-text-field
          v-if="kind === 'rename' || (kind === 'create' && provider !== 'max')"
          v-model="name"
          label="Название аккаунта"
          maxlength="120"
          required
          :disabled="saving || !!createdMax"
          autofocus
        />
        <template v-if="kind === 'cups'">
          <v-text-field
            v-model="email"
            label="Email All Cups"
            type="email"
            autocomplete="username"
            required
            :disabled="saving"
          />
          <v-text-field
            v-model="token"
            label="Пароль All Cups"
            type="password"
            autocomplete="current-password"
            required
            :disabled="saving"
          />
        </template>
        <template v-if="kind === 'mailru'">
          <p class="mb-4">{{ account?.name }}</p>
          <template v-if="webAttempt && account">
            <LoginBrowser
              provider="mailru"
              :account-id="account.id"
              :attempt="webAttempt"
              :width="webWidth"
              :height="webHeight"
              @done="emit('saved')"
              @error="resetMailru(false, $event)"
            />
            <v-btn class="mt-3" type="button" variant="text" @click="resetMailru(false)">Вернуться к входу</v-btn>
          </template>
          <template v-else-if="!mailruManual">
            <p class="mb-3 text-body-2">
              Панель откроет Mail.ru на сервере и заполнит форму входа. Пароль не сохраняется.
            </p>
            <v-alert v-if="insecure" variant="tonal" type="warning" :icon="false" class="mb-4 text-body-2">
              Соединение с панелью по HTTP не зашифровано. Для ввода пароля используйте HTTPS.
            </v-alert>
            <v-text-field
              v-model="email"
              label="Почта Mail.ru"
              type="email"
              autocomplete="username"
              maxlength="254"
              placeholder="name@mail.ru"
              :disabled="saving"
              required
            />
            <v-text-field
              v-model="mailruPassword"
              label="Пароль Mail.ru"
              type="password"
              autocomplete="current-password"
              maxlength="1024"
              :disabled="saving"
              required
            />
            <div class="d-flex flex-column align-start ga-1">
              <v-btn type="button" variant="text" :disabled="saving" @click="openMailruWeb(false)"
                >Открыть сайт Mail.ru</v-btn
              >
              <v-btn type="button" variant="text" :disabled="saving" @click="resetMailru(true)"
                >Загрузить cookies вручную</v-btn
              >
            </div>
          </template>
          <template v-else>
            <v-btn type="button" variant="text" class="mb-2" :disabled="saving" @click="resetMailru(false)"
              >Войти по паролю</v-btn
            >
            <v-checkbox
              v-model="mailruExport"
              label="У меня есть файл cookies.txt (Netscape)"
              hide-details
              density="compact"
              class="mb-3"
              :disabled="saving"
              @update:model-value="
                clearCookies();
                error = '';
              "
            />
            <template v-if="!mailruExport">
              <h3 class="text-subtitle-1">Где найти Mpop и sdcs</h3>
              <ol class="pl-6 mb-3 text-body-2">
                <li>
                  Откройте
                  <a href="https://cloud.mail.ru/" target="_blank" rel="noopener noreferrer">Облако Mail.ru</a> и
                  войдите в аккаунт, который хотите добавить.
                </li>
                <li>
                  На вкладке Облака нажмите <kbd>F12</kbd>. В Chrome или Edge откройте
                  <b>Application (Приложение) → Storage (Хранилище) → Cookies</b>. В Firefox откройте
                  <b>Storage (Хранилище) → Cookies</b>.
                </li>
                <li>
                  Выберите <b>https://cloud.mail.ru</b>. Найдите строку <b>Mpop</b> для <b>.mail.ru</b> и скопируйте её
                  <b>Value (Значение)</b> в первое поле.
                </li>
                <li>
                  Если есть строка <b>sdcs</b> для <b>.cloud.mail.ru</b>, скопируйте её значение во второе поле. Нажмите
                  <b>Сохранить</b>.
                </li>
              </ol>
              <v-text-field
                v-model="token"
                type="password"
                label="Значение Mpop"
                autocomplete="off"
                spellcheck="false"
                maxlength="47000"
                :rules="[cookieValueRule]"
                validate-on="blur"
                required
                :disabled="saving"
              />
              <v-text-field
                v-model="sdcs"
                :error-messages="
                  mailruCookies().length > 48000 ? 'Общий размер cookies превышает лимит 48 000 символов.' : []
                "
                type="password"
                label="Значение sdcs (если есть)"
                autocomplete="off"
                spellcheck="false"
                maxlength="47000"
                :rules="[sdcsRule]"
                validate-on="blur"
                :disabled="saving"
              />
            </template>
            <template v-else>
              <p class="mb-3 text-body-2">
                Откройте cookies.txt в текстовом редакторе и вставьте строки Mpop и sdcs из экспорта Облака, сохранив
                табуляцию между столбцами.
              </p>
              <v-textarea
                v-model="token"
                label="Cookies Mail.ru в формате Netscape"
                autocomplete="off"
                spellcheck="false"
                maxlength="48000"
                rows="4"
                required
                :disabled="saving"
              />
            </template>
            <p class="text-body-2">Эти cookies дают доступ к вашей сессии Mail.ru. Вводите их только в своей панели.</p>
          </template>
          <p v-if="account?.nodes.length" class="text-body-2">
            Связанные ноды применят обновлённую сессию при следующем запуске.
          </p>
        </template>
        <template v-if="kind === 'max' || (kind === 'create' && provider === 'max')">
          <p v-if="account" class="mb-4">{{ account.name }}</p>
          <p class="mb-4 text-body-2">
            Введите номер телефона аккаунта MAX. Если потребуется CAPTCHA, сайт MAX откроется прямо в панели через
            браузер на сервере. После входа панель сама сохранит данные аккаунта.
          </p>
          <v-text-field
            v-model="phone"
            label="Номер телефона"
            type="tel"
            autocomplete="tel"
            inputmode="tel"
            :rules="[phoneRule]"
            validate-on="blur"
            maxlength="30"
            required
            :disabled="saving || maxStage !== 'phone'"
          />
          <div v-if="maxStage === 'web'" class="mb-3">
            <LoginBrowser
              v-if="webAttempt && (account?.id || createdMax?.id)"
              provider="max"
              :account-id="(account?.id || createdMax?.id)!"
              :attempt="webAttempt"
              :width="webWidth"
              :height="webHeight"
              @done="emit('saved', createdMax ?? undefined)"
              @error="error = $event"
            />
          </div>
          <v-btn v-if="maxStage === 'phone'" type="button" variant="text" :disabled="saving" @click="openMaxWeb">
            Открыть MAX в браузере панели
          </v-btn>
          <v-text-field
            v-if="maxStage === 'code'"
            v-model="sms"
            label="Код из СМС или сообщения MAX"
            autocomplete="one-time-code"
            :rules="[smsRule]"
            validate-on="blur"
            inputmode="numeric"
            maxlength="8"
            required
            :disabled="saving"
          />
          <v-btn v-if="maxStage !== 'phone'" type="button" variant="text" :disabled="saving" @click="resetMax">
            Изменить номер или запросить код повторно
          </v-btn>
        </template>
        <p v-if="kind === 'logout' && account?.provider === 'max'" class="mb-4">
          Панель запросит завершение своей сессии MAX для «{{ account.name }}». После подтверждения от MAX панель удалит
          данные входа и сохранит профиль. Другие сессии останутся активными.
        </p>
        <p v-else-if="kind === 'logout'" class="mb-4">
          Панель удалит данные входа для «{{ account?.name }}». Профиль останется, и вы сможете войти снова. Сессии на
          других устройствах сохранятся.
        </p>
        <p v-if="kind === 'delete'" class="mb-4">
          Удалить профиль «{{ account?.name }}» и сохранённые в панели данные входа?
        </p>
        <div class="d-flex flex-wrap justify-end ga-2 mt-4">
          <v-btn variant="text" :disabled="saving" @click="emit('close')">Отмена</v-btn>
          <v-btn
            v-if="logoutUnconfirmed"
            type="button"
            variant="text"
            color="error"
            :disabled="saving"
            @click="submit(true)"
            >Удалить только из панели</v-btn
          >
          <v-btn
            v-if="!webAttempt"
            type="submit"
            :color="kind === 'delete' || kind === 'logout' ? 'error' : 'primary'"
            :loading="saving"
            :disabled="!valid || saving"
            >{{
              kind === 'max' || (kind === 'create' && provider === 'max')
                ? maxStage === 'code'
                  ? 'Подтвердить'
                  : 'Получить код'
                : kind === 'create'
                  ? 'Создать аккаунт'
                  : kind === 'delete'
                    ? 'Удалить'
                    : kind === 'logout'
                      ? logoutUnconfirmed
                        ? 'Повторить'
                        : 'Выйти'
                      : kind === 'mailru' && !mailruManual
                        ? 'Войти в Mail.ru'
                        : 'Сохранить'
            }}</v-btn
          >
        </div>
      </form></v-card
    >
  </v-dialog>
</template>
