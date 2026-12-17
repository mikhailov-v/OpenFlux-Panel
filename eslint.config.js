// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import vue from 'eslint-plugin-vue';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: ['dist/', 'release/', 'artifacts/', 'test-results/', 'playwright-report/', 'panel/', 'node_modules/'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  ...vue.configs['flat/recommended'],
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['vite.config.ts', 'playwright.config.ts'],
        },
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: ['.vue'],
      },
    },
  },
  {
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: { parser: tseslint.parser },
      globals: globals.browser,
    },
  },
  {
    files: ['server/**/*.ts', 'shared/**/*.ts', 'tools/**/*.{js,mjs,cjs}', '*.js', '*.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    // Operator checks pass callbacks to page.evaluate(), which run in the browser.
    files: ['tools/verify-clean-*.mjs'],
    languageOptions: { globals: globals.browser },
  },
  {
    rules: {
      // `void promise` marks deliberate fire-and-forget calls.
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: true }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
      // Job handlers and test doubles implement async interfaces without awaiting anything.
      '@typescript-eslint/require-await': 'off',
      // Validators deliberately reject control characters in names, URLs and cookies.
      'no-control-regex': 'off',
      // Vuetify data-table slots are named like `item.name`.
      'vue/valid-v-slot': ['error', { allowModifiers: true }],
    },
  },
  // No `any` anywhere, tests included: the server reads outside JSON as `unknown` (server/core/json.ts)
  // and SQLite rows through sql.ts, the web app reads the API through web/src/api.ts, and tests read
  // responses with the shared types (server/tests/api-types.ts, web/tests/requests.ts).
  {
    files: ['server/tests/**/*.ts'],
    rules: {
      // node:test registers tests through promises it awaits itself.
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          ignoreVoid: true,
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'suite'] },
          ],
        },
      ],
      // Fetch doubles stringify RequestInfo inputs on purpose.
      '@typescript-eslint/no-base-to-string': 'off',
    },
  },
  {
    // Plain JavaScript tools and configs are not part of a TypeScript project.
    files: ['**/*.mjs', '**/*.js', '**/*.cjs'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  prettier,
);
