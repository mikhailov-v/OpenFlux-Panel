import { createRouter, createWebHistory } from 'vue-router';
declare module 'vue-router' {
  interface RouteMeta {
    /** Page heading and document title. */
    title?: string;
  }
}

/**
 * Pages load on first visit: the overview, which opens first, does not wait for the code
 * of the account, device and settings pages.
 */
export const router = createRouter({
  history: createWebHistory(),
  scrollBehavior: (_to, _from, saved) => saved ?? { top: 0 },
  routes: [
    { path: '/', component: () => import('./pages/OverviewPage.vue'), meta: { title: 'Обзор' } },
    { path: '/nodes', component: () => import('./pages/NodesPage.vue'), meta: { title: 'Ноды' } },
    { path: '/nodes/:id', component: () => import('./pages/NodePage.vue'), meta: { title: 'Нода' } },
    { path: '/accounts', component: () => import('./pages/AccountsPage.vue'), meta: { title: 'Аккаунты' } },
    { path: '/accounts/:id', component: () => import('./pages/AccountPage.vue'), meta: { title: 'Аккаунт' } },
    { path: '/device', component: () => import('./pages/DevicePage.vue'), meta: { title: 'Устройство' } },
    { path: '/actions', component: () => import('./pages/ActionsPage.vue'), meta: { title: 'Задания' } },
    { path: '/settings', component: () => import('./pages/SettingsPage.vue'), meta: { title: 'Настройки' } },
    {
      path: '/guide/:page(reference/[^/]+|[^/]+)?',
      component: () => import('./pages/GuidePage.vue'),
      meta: { title: 'Справка' },
    },
    { path: '/setup', redirect: '/' },
    {
      path: '/:pathMatch(.*)*',
      component: () => import('./pages/NotFoundPage.vue'),
      meta: { title: 'Страница не найдена' },
    },
  ],
});

/**
 * A tab opened before a panel update asks for page code of the old build, which the server no
 * longer has. Load the new build at the page the owner was going to.
 */
router.onError((error, to) => {
  const stale =
    error instanceof TypeError && /dynamically imported module|Importing a module script failed/i.test(error.message);
  if (stale && sessionStorage.getItem('openflux-reload') !== to.fullPath) {
    // Once per target: if the new build fails too, show the error instead of reloading forever.
    sessionStorage.setItem('openflux-reload', to.fullPath);
    window.location.assign(to.fullPath);
  }
});
router.afterEach(() => sessionStorage.removeItem('openflux-reload'));
