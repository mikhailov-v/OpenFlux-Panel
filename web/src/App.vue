<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import { providePanel } from './state';
import LoginPanel from './components/LoginPanel.vue';
// The sign-in form loads without the code of the panel behind it.
const PanelShell = defineAsyncComponent(() => import('./components/PanelShell.vue'));
const { session, ready } = providePanel();
</script>
<template>
  <v-app
    ><PanelShell v-if="ready && session.logged_in" :key="session.csrf" /><v-main v-else
      ><v-container class="panel-container py-8"
        ><h1 class="page-title mb-6">Панель OpenFlux</h1>
        <LoginPanel /></v-container></v-main
  ></v-app>
</template>
