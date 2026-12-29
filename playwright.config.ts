import { defineConfig } from '@playwright/test';
export default defineConfig({
  // `npm run guide` runs the user guide screenshot scenario instead of the tests.
  testDir: process.env.PANEL_SCREENSHOTS ? './web/screenshots' : './web/tests',
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:18083',
    viewport: { width: 360, height: 800 },
    colorScheme: 'dark',
    launchOptions: { executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] },
  },
  webServer: {
    command: 'node tools/ui-preview.mjs',
    env: { PANEL_LOG_LEVEL: 'warn' },
    url: 'http://127.0.0.1:18083/api/health',
    reuseExistingServer: false,
  },
});
