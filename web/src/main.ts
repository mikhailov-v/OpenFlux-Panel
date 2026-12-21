import { createApp } from 'vue';
import { createVuetify } from 'vuetify';
import 'vuetify/styles';
import { aliases, mdi } from 'vuetify/iconsets/mdi-svg';
import { ru } from 'vuetify/locale';
import App from './App.vue';
import './style.css';
import { router } from './router';

const vuetify = createVuetify({
  icons: { defaultSet: 'mdi', aliases, sets: { mdi } },
  locale: { locale: 'ru', messages: { ru } },
  theme: {
    defaultTheme: 'dark',
    themes: {
      dark: {
        colors: {
          background: '#16171A',
          surface: '#1E1F23',
          'surface-bright': '#292A2F',
          'surface-variant': '#292A2F',
          primary: '#E38A9B',
          secondary: '#ABA59E',
          info: '#C5B9AC',
          success: '#86C6A3',
          warning: '#E3B66F',
          error: '#EE8992',
          'on-background': '#E9E2D9',
          'on-surface': '#E9E2D9',
          'on-surface-variant': '#D1C9BF',
          'on-primary': '#21191C',
        },
      },
    },
  },
  // Cards also form dialog surfaces: outlined makes their background transparent.
  defaults: {
    VBtn: { rounded: 'lg', variant: 'flat', elevation: 0 },
    VCard: { rounded: 'lg', variant: 'flat', border: true },
    VTextField: { variant: 'outlined', density: 'comfortable' },
    VTextarea: { variant: 'outlined', density: 'comfortable' },
    VSelect: { variant: 'outlined', density: 'comfortable' },
    VAlert: { rounded: 'lg' },
  },
});
const app = createApp(App).use(router).use(vuetify);
void router.isReady().then(() => app.mount('#app'));
