import { defineConfig } from '@playwright/test';

const projects = [
  { name: 'chrome', use: { browserName: 'chromium', channel: 'chrome' } },
  // macOS Firefox exposes navigator.gpu headlessly but cannot supply an adapter.
  {
    name: 'firefox',
    // Concurrent headed Firefox instances on macOS can stall native RAF.
    workers: process.platform === 'darwin' ? 1 : undefined,
    use: {
      browserName: 'firefox',
      headless: process.platform !== 'darwin',
      launchOptions: {
        firefoxUserPrefs: {
          'layout.testing.top-level-always-active': true,
        },
      },
    },
  },
  { name: 'webkit', use: { browserName: 'webkit' }, grepInvert: /\bwebgpu\b/i },
];

const requestedProject = process.env.EMAP_BROWSER_PROJECT;
const activeProjects = projects.filter(
  ({ name }) => !requestedProject || name === requestedProject,
);
if (activeProjects.length === 0) throw new Error(`Unknown browser project: ${requestedProject}`);

export default defineConfig({
  testDir: './test/browser',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    headless: true,
    viewport: { width: 1280, height: 800 },
  },
  projects: activeProjects,
  webServer: {
    command: 'pnpm --filter @mapseekai/emap-examples preview --port 4173',
    url: 'http://127.0.0.1:4173/mapseekai/emap/examples/',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
