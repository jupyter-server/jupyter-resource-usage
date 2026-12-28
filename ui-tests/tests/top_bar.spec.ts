import { expect, galata, test } from '@jupyterlab/galata';
import type { Page } from '@playwright/test';
import { GB, mockMetrics } from './utils';

const TOPBAR_PLUGIN_ID = '@jupyter-server/resource-usage:topbar-item';

// Galata mocks the user endpoint with the route `/.*\/api\/me.*/`, which also
// matches `/api/metrics/v1`, so the extension would get the mocked user
// instead of the metrics. These tests don't need a mocked user.
test.use({ mockUser: false });

const indicator = (page: Page, name: 'cpu' | 'memory' | 'disk') =>
  page.locator(`#jp-top-bar [data-jp-item-name="${name}"]`);

const label = (page: Page, name: 'cpu' | 'memory' | 'disk') =>
  indicator(page, name).locator('.jp-IndicatorText').first();

const value = (page: Page, name: 'cpu' | 'memory' | 'disk') =>
  indicator(page, name).locator('.jp-IndicatorText').last();

const ALL_METRICS = {
  rss: 2 * GB,
  cpu_percent: 42,
  cpu_count: 4,
  disk_used: 100 * GB,
  disk_total: 500 * GB,
  limits: { memory: { rss: 4.5 * GB, warn: false } },
};

test.describe('Top bar items', () => {
  test('should not be shown by default', async ({ page }) => {
    // The status bar item and the top bar items share one model, so once the
    // status bar item is shown, the top bar items would have been added too.
    await expect(
      page.locator('#jp-main-statusbar').getByTitle('Current resource usage')
    ).toBeVisible();

    await expect(
      page.locator('#jp-top-bar .jp-IndicatorContainer')
    ).toHaveCount(0);
  });

  test.describe('when enabled', () => {
    test.use({
      autoGoto: false,
      mockSettings: {
        ...galata.DEFAULT_SETTINGS,
        [TOPBAR_PLUGIN_ID]: { enable: true },
      },
    });

    test('should show the CPU, memory and disk usage', async ({ page }) => {
      await mockMetrics(page, ALL_METRICS);
      await page.goto();

      await expect(label(page, 'cpu')).toHaveText('CPU:');
      await expect(value(page, 'cpu')).toHaveText('42%');
      await expect(label(page, 'memory')).toHaveText('| Mem:');
      await expect(value(page, 'memory')).toHaveText('2 GB / 4.5 GB');
      await expect(label(page, 'disk')).toHaveText('| Disk:');
      await expect(value(page, 'disk')).toHaveText('100.00 / 500.00 GB');
    });

    test('should only show the metrics the server reports', async ({
      page,
    }) => {
      await mockMetrics(page, { rss: 2 * GB, limits: {} });
      await page.goto();

      await expect(value(page, 'memory')).toHaveText('2 GB');
      // JupyterLab keeps an empty placeholder for the items of the settings
      // schema that have no widget, so look for the indicator inside it
      await expect(
        indicator(page, 'cpu').locator('.jp-IndicatorContainer')
      ).toHaveCount(0);
      await expect(
        indicator(page, 'disk').locator('.jp-IndicatorContainer')
      ).toHaveCount(0);
    });
  });

  test.describe('with custom labels', () => {
    test.use({
      autoGoto: false,
      mockSettings: {
        ...galata.DEFAULT_SETTINGS,
        [TOPBAR_PLUGIN_ID]: {
          enable: true,
          cpu: { label: 'Processor:' },
          memory: { label: 'RAM:' },
          disk: { label: 'Storage:' },
        },
      },
    });

    test('should use the labels from the settings', async ({ page }) => {
      await mockMetrics(page, ALL_METRICS);
      await page.goto();

      await expect(label(page, 'cpu')).toHaveText('Processor:');
      await expect(label(page, 'memory')).toHaveText('RAM:');
      await expect(label(page, 'disk')).toHaveText('Storage:');
    });
  });
});
