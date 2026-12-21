<script setup lang="ts">
import { useSession } from '../state';
const { session, ready, signing, password, loginError, initialize, login } = useSession();
</script>
<template>
  <div v-if="!ready" role="status">
    <p>{{ loginError || 'Подключаемся к панели…' }}</p>
    <v-btn v-if="loginError" class="mt-4" @click="initialize">Повторить</v-btn>
  </div>
  <v-card v-else-if="!session.logged_in" class="pa-6 login-card">
    <h2 class="section-title mb-4">Вход в панель</h2>
    <p v-if="!session.password_set">
      Пароль ещё не задан. Настройте пароль на устройстве по инструкции установки панели.
    </p>
    <form v-else @submit.prevent="login">
      <v-text-field
        v-model="password"
        label="Пароль панели"
        type="password"
        autocomplete="current-password"
        :disabled="signing"
        maxlength="1024"
        required
      />
      <p v-if="loginError" role="alert" class="text-error mb-4">{{ loginError }}</p>
      <v-btn type="submit" color="primary" :disabled="signing || !password" :loading="signing">Войти</v-btn>
    </form>
  </v-card>
</template>
