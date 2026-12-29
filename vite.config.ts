import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import vuetify from 'vite-plugin-vuetify';
export default defineConfig({
  root: 'web',
  plugins: [vue(), vuetify({ autoImport: true })],
  build: { outDir: '../dist/web', emptyOutDir: true, license: { fileName: 'component-licenses.json' } },
});
