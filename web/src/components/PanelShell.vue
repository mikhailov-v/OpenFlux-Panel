<script setup lang="ts">
import { computed, ref, watch, nextTick } from 'vue';
import { useRoute } from 'vue-router';
import { useDisplay } from 'vuetify';
import { usePageData, useSession } from '../state';
import PanelDialogs from './PanelDialogs.vue';
import {
  mdiAccountMultipleOutline,
  mdiBookOpenVariantOutline,
  mdiCogOutline,
  mdiDevices,
  mdiFormatListChecks,
  mdiLanConnect,
  mdiViewDashboardOutline,
} from '@mdi/js';
const { session, signing, logout } = useSession();
const { error, refresh } = usePageData();
const route = useRoute(),
  { mdAndUp } = useDisplay(),
  drawer = ref(false),
  heading = ref<HTMLElement | null>(null);
const title = computed(() => route.meta.title ?? 'OpenFlux Panel');
const links = [
  { path: '/', label: 'Обзор', icon: mdiViewDashboardOutline },
  { path: '/nodes', label: 'Ноды', icon: mdiLanConnect },
  { path: '/accounts', label: 'Аккаунты', icon: mdiAccountMultipleOutline },
  { path: '/device', label: 'Устройство', icon: mdiDevices },
  { path: '/actions', label: 'Задания', icon: mdiFormatListChecks },
  { path: '/settings', label: 'Настройки', icon: mdiCogOutline },
  { path: '/guide', label: 'Справка', icon: mdiBookOpenVariantOutline },
];
/** Sections with pages of their own under them: a node, an account, a guide page. */
const nested = ['/nodes', '/accounts', '/guide'];
watch(
  () => route.path,
  async () => {
    drawer.value = false;
    await nextTick();
    heading.value?.focus({ preventScroll: true });
  },
);
watch(
  title,
  (value) => {
    document.title = value + ' — OpenFlux Panel';
  },
  { immediate: true },
);
</script>
<template>
  <v-navigation-drawer
    :model-value="mdAndUp || drawer"
    :permanent="mdAndUp"
    :temporary="!mdAndUp"
    width="240"
    @update:model-value="drawer = $event"
  >
    <div class="panel-brand"><span class="panel-brand-name">OpenFlux Panel</span></div>
    <v-list nav aria-label="Разделы панели" class="panel-navigation">
      <v-list-item
        v-for="{ path, label, icon } in links"
        :key="path"
        :to="path"
        :active="route.path === path || (nested.includes(path) && route.path.startsWith(path + '/'))"
        :prepend-icon="icon"
        :title="label"
      />
    </v-list>
  </v-navigation-drawer>
  <v-app-bar flat border density="comfortable">
    <v-btn v-if="!mdAndUp" variant="text" aria-label="Открыть меню" :aria-expanded="drawer" @click="drawer = !drawer"
      >Меню</v-btn
    >
    <v-app-bar-title
      ><h1 ref="heading" tabindex="-1" class="app-page-title">{{ title }}</h1></v-app-bar-title
    >
    <v-btn variant="text" :disabled="signing" @click="logout">Выйти</v-btn>
  </v-app-bar>
  <v-main
    ><v-container class="panel-container panel-page py-6">
      <v-alert v-if="error" role="alert" type="error" :icon="false" variant="tonal" class="mb-5"
        >{{ error }} <v-btn variant="text" @click="refresh">Повторить</v-btn></v-alert
      >
      <router-view :key="route.path" />
      <PanelDialogs :key="session.csrf" /> </v-container
  ></v-main>
</template>
