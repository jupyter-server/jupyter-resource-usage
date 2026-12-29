import { expect, test } from '@jupyterlab/galata';

// The content of the panel is going to change with the per-cell usage work
// (#267, #285, #286), so this test only checks that the panel opens.

test.describe('Kernel Usage panel', () => {
  test('should open from its tab in the right sidebar', async ({ page }) => {
    await page.sidebar.openTab('kernelusage-panel-id');

    await expect(page.locator('#kernelusage-panel-id')).toBeVisible();
  });
});
