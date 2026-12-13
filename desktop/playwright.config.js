import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    browserName: 'chromium',
    channel: 'msedge',
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'npm run frontend:build && npx vite preview --host 127.0.0.1 --port 4173',
      url: 'http://127.0.0.1:4173/main.html',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      command: 'node ../app/server.mjs',
      url: 'http://127.0.0.1:4180/',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  ],
});
