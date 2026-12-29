<script setup lang="ts">
import { useYandex } from '../composables/use-yandex';
const props = defineProps<{ id: string; name: string }>();
const {
  reconcile,
  account,
  attempt,
  attemptId,
  expected,
  error,
  busy,
  upload,
  showUpload,
  logoutConfirm,
  results,
  begin,
  loginAction,
  enqueue,
  acknowledge,
} = useYandex(props.id);
</script>
<template>
  <section class="mt-5" aria-label="Управление входом в Яндекс">
    <h3 class="text-subtitle-1 mb-2">Вход в Яндекс</h3>
    <p class="text-body-2">
      {{
        account?.signed_in
          ? `Выполнен вход: ${account.user?.login}`
          : 'Войдите один раз для автоматического создания ресурсов'
      }}
    </p>
    <p v-if="error" role="alert" class="text-error mt-3">{{ error }}</p>

    <p class="text-body-2 my-4">
      Откройте ссылку в браузере, где выполнен вход в Яндекс. Пароль аккаунта в панель вводить не нужно. Cookies
      сохранятся автоматически после подтверждения аккаунта.
    </p>
    <v-text-field
      v-model="expected"
      label="Ожидаемый логин Яндекса"
      hint="Необязательно"
      persistent-hint
      maxlength="254"
      :disabled="busy || account?.busy || !!attemptId"
    />
    <div class="d-flex ga-2 flex-wrap mb-4">
      <v-btn color="primary" :disabled="busy || account?.busy || !!attemptId" @click="begin">Войти в Яндекс</v-btn>
      <v-btn
        v-if="account?.signed_in"
        variant="tonal"
        :disabled="busy || account.busy || !!attemptId"
        @click="enqueue({ kind: 'yandex.refresh' })"
        >Проверить и обновить вход</v-btn
      >
      <v-btn
        v-if="account?.signed_in"
        variant="text"
        color="error"
        :disabled="busy || account.busy || !!attemptId"
        @click="logoutConfirm = true"
        >Выйти из Яндекса</v-btn
      >
    </div>
    <v-alert v-if="account?.busy" type="info" variant="tonal" :icon="false" class="mb-4">{{
      account.blocked
        ? 'Прерванная операция требует проверки результата ниже.'
        : 'Выполняется операция аккаунта. Дождитесь завершения задания.'
    }}</v-alert>
    <div v-if="attempt" role="status" class="mb-4">
      <p v-if="attempt.state === 'starting'">Получаем ссылку входа…</p>
      <template v-if="attempt.state === 'waiting'"
        ><a :href="attempt.link" target="_blank" rel="noopener noreferrer">Открыть подтверждение в Яндексе</a
        ><img :src="attempt.qr" alt="QR входа в Яндекс" class="profile-qr mt-4" />
        <p>Ожидаем подтверждение. Ссылка действует несколько минут.</p></template
      >
      <template v-if="attempt.state === 'confirmed'"
        ><p class="mb-3">
          Подтверждён аккаунт: <strong>{{ attempt.user?.login }}</strong> ({{ attempt.user?.name }}). Сохранить этот
          вход?
        </p>
        <v-btn color="primary" :disabled="busy" @click="loginAction('accept')">Да, сохранить вход</v-btn></template
      >
      <p v-if="['expired', 'cancelled', 'error'].includes(attempt.state)">
        {{ attempt.error || 'Попытка входа завершена. Можно начать новую.' }}
      </p>
      <v-btn class="mt-2" variant="text" :disabled="busy" @click="loginAction('cancel')">{{
        ['expired', 'cancelled', 'error'].includes(attempt.state) ? 'Закрыть попытку' : 'Отменить вход'
      }}</v-btn>
    </div>
    <v-btn v-if="account?.blocked" variant="tonal" class="mb-4" :disabled="busy" @click="reconcile"
      >Проверил кабинет Яндекса — восстановить управление</v-btn
    >
    <p v-if="account?.remote_logout" class="text-body-2 mb-4">
      {{
        account.remote_logout === 'revoked'
          ? 'Текущая сессия Яндекса отозвана и проверена.'
          : account.remote_logout === 'pending'
            ? 'Cookies удалены. Проверяем отзыв текущей сессии…'
            : 'Отзыв сессии не подтверждён. Проверьте Яндекс ID → Безопасность → Устройства и сессии.'
      }}
    </p>
    <v-btn variant="text" :disabled="busy || account?.busy || !!attemptId" @click="showUpload = !showUpload"
      >Загрузить cookies вручную</v-btn
    >
    <form v-if="showUpload" class="mt-3" @submit.prevent="enqueue({ kind: 'yandex.upload', cookies: upload })">
      <v-textarea
        v-model="upload"
        label="Cookies аккаунта в формате Netscape"
        autocomplete="off"
        spellcheck="false"
        maxlength="48000"
        required
      /><v-btn type="submit" :disabled="busy || account?.busy">Проверить и сохранить cookies</v-btn>
    </form>
    <section v-if="Object.keys(results).length" class="mt-5" aria-label="Результаты Яндекса">
      <h3 class="text-subtitle-1">Созданные ресурсы и прерванные операции</h3>
      <div v-for="(result, jobId) in results" :key="jobId" class="mt-4">
        <p>
          {{ result.name || 'Операция аккаунта' }} —
          {{
            result.state === 'succeeded'
              ? 'Готово'
              : result.state === 'interrupted'
                ? 'Требуется проверка'
                : result.state === 'failed'
                  ? 'Ошибка'
                  : 'Выполняется'
          }}
        </p>
        <p v-if="result.error" class="text-error text-body-2">{{ result.error }}</p>
        <a
          v-if="result.resource?.url"
          :href="result.resource.url"
          target="_blank"
          rel="noopener noreferrer"
          class="resource-link"
          >{{ result.resource.url }}</a
        >
        <p v-if="result.resource?.path" class="resource-link">{{ result.resource.path }}</p>
        <template v-if="result.state === 'interrupted' && !result.reviewed"
          ><p class="text-body-2">
            Проверьте кабинет Яндекса: ресурс мог создаться. Повтор автоматически не выполняется.
          </p>
          <v-btn variant="tonal" class="mt-2" :disabled="busy" @click="acknowledge(String(jobId))"
            >Результат проверен</v-btn
          ></template
        >
      </div>
    </section>
    <v-dialog v-model="logoutConfirm" max-width="480"
      ><v-card class="pa-6"
        ><h2 class="section-title mb-4">Выйти из Яндекса?</h2>
        <p class="mb-4">
          Связанные с профилем «{{ name }}» ноды будут остановлены. Cookies профиля будут удалены, текущая сессия
          Яндекса — отозвана. Встречи, доски и документы останутся в аккаунте.
        </p>
        <v-btn color="error" :disabled="busy" @click="enqueue({ kind: 'yandex.logout' })"
          >Подтвердить выход из Яндекса</v-btn
        ><v-btn variant="text" :disabled="busy" @click="logoutConfirm = false">Отмена</v-btn></v-card
      ></v-dialog
    >
  </section>
</template>
<style scoped>
.resource-link {
  overflow-wrap: anywhere;
}
</style>
