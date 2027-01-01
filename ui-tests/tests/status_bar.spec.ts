import { expect, test } from '@jupyterlab/galata';
import type { Page } from '@playwright/test';
import { failMetrics, GB, mockMetrics } from './utils';

// Galata mocks the user endpoint with the route `/.*\/api\/me.*/`, which also
// matches `/api/metrics/v1`, so the extension would get the mocked user
// instead of the metrics. These tests don't need a mocked user.
test.use({ mockUser: false });

const statusItem = (page: Page) =>
  page.locator('#jp-main-statusbar').getByTitle('Current resource usage');

test.describe('Status bar item', () => {
  test('should show the usage reported by the server', async ({ page }) => {
    // the test server tracks CPU and disk usage (jupyter_server_test_config.py)
    await expect(statusItem(page)).toHaveText(
      /^Disk:\s+\d+\.\d{2} \/ \d+\.\d{2} \w+ \| CPU:\s+\d+\.\d{2} % \| Mem:\s+\d+\.\d{2} \w+$/
    );
  });

  test.describe('with mocked metrics', () => {
    test.use({ autoGoto: false });

    test('should show the memory usage', async ({ page }) => {
      await mockMetrics(page, { rss: 1.5 * GB, limits: {} });
      await page.goto();

      await expect(statusItem(page)).toHaveText('Mem:  1.50 GB');
    });

    test('should show the memory limit', async ({ page }) => {
      await mockMetrics(page, {
        rss: 1.5 * GB,
        limits: { memory: { rss: 4 * GB, warn: false } },
      });
      await page.goto();

      await expect(statusItem(page)).toHaveText('Mem:  1.50 GB / 4.00 GB');
    });

    test('should show the CPU and disk usage', async ({ page }) => {
      await mockMetrics(page, {
        rss: 1.5 * GB,
        cpu_percent: 42.5,
        cpu_count: 4,
        disk_used: 100 * GB,
        disk_total: 500 * GB,
        limits: {},
      });
      await page.goto();

      await expect(statusItem(page)).toHaveText(
        'Disk:  100.00 / 500.00 GB | CPU:  42.50 % | Mem:  1.50 GB'
      );
    });

    test('should be highlighted when a limit is close', async ({ page }) => {
      await mockMetrics(page, {
        rss: 3.8 * GB,
        limits: { memory: { rss: 4 * GB, warn: true } },
      });
      await page.goto();

      await expect(statusItem(page)).toHaveCSS(
        'background-color',
        'rgb(255, 210, 210)'
      );
    });

    test('should be hidden when the metrics are not available', async ({
      page,
    }) => {
      await failMetrics(page);
      await page.goto();

      await expect(statusItem(page)).toBeHidden();
    });
  });
});
