/// <reference types="vite/client" />

// Lets type-aware ESLint, which reads .ts files without the Vue compiler, see components
// imported into router.ts and main.ts. vue-tsc resolves the real .vue files first.
declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent;
  export default component;
}
