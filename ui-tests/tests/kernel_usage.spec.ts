import { expect, test } from '@jupyterlab/galata';
import type { Page, Route } from '@playwright/test';
import { GB } from './utils';

// Galata mocks the user endpoint with the route `/.*\/api\/me.*/`, which also
// matches `/api/metrics/v1/kernel_usage/…`. These tests don't need a mocked user.
test.use({ mockUser: false });

const PANEL_ID = 'kernelusage-panel-id';

/**
 * The kernel usage endpoint, `/api/metrics/v1/kernel_usage/get_usage/<kernel id>`.
 */
const USAGE_ROUTE = /\/api\/metrics\/v1\/kernel_usage\/get_usage\/([^/?]+)/;

/**
 * The panel polls every 5 s, so give assertions that wait for a poll more time.
 */
const POLL_TIMEOUT = 15000;

const panel = (page: Page) => page.locator(`#${PANEL_ID}`);

const kernelIdOf = (route: Route): string =>
  USAGE_ROUTE.exec(route.request().url())?.[1] ?? '';

const sleep = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const timeoutReply = (route: Route) => ({
  content: { reason: 'timeout', timeout_ms: 10000 },
  kernel_id: kernelIdOf(route),
});

/**
 * A reply like the one of ipykernel when psutil is installed.
 */
const fullReply = (pid: number) => ({
  content: {
    hostname: 'test-host',
    pid,
    kernel_cpu: 12.5,
    kernel_memory: 1 * GB,
    host_cpu_percent: 20,
    cpu_count: 4,
    host_usage_flag: true,
    // no `wired`: it only exists on macOS
    host_virtual_memory: {
      active: 2 * GB,
      available: 6 * GB,
      free: 3 * GB,
      inactive: 1 * GB,
      percent: 25,
      total: 8 * GB,
      used: 2 * GB,
    },
  },
});

test.describe('Kernel Usage panel', () => {
  test('should open from its tab in the right sidebar', async ({ page }) => {
    await page.sidebar.openTab(PANEL_ID);

    await expect(panel(page)).toBeVisible();
    await expect(panel(page)).toContainText(
      'Switch to a notebook or console to see kernel usage details.'
    );
  });

  test('should show the usage reported by the kernel', async ({ page }) => {
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);

    await expect(panel(page)).toContainText(/Process ID: \d+/, {
      timeout: POLL_TIMEOUT,
    });
    await expect(panel(page)).toContainText(/Memory: \d+\.\d{2} [KMGT]?B/);
  });

  test('should show "Not available" for values the kernel does not report', async ({
    page,
  }) => {
    // ipykernel without psutil only reports these
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({
        json: {
          content: {
            hostname: 'test-host',
            pid: 4242,
            cpu_count: 4,
            host_usage_flag: true,
          },
        },
      })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);

    await expect(panel(page)).toContainText('Process ID: 4242', {
      timeout: POLL_TIMEOUT,
    });
    await expect(panel(page)).toContainText('Kernel Host: test-host');
    await expect(panel(page)).toContainText('CPU: Not available');
    await expect(panel(page)).toContainText('Memory: Not available');
    await expect(panel(page)).toContainText(
      "psutil isn't installed in the kernel's environment"
    );
    await expect(panel(page)).toContainText('Host Virtual Memory');
    await expect(panel(page)).not.toContainText('0.00 B');
  });

  test('should show "Not available" for a single missing value', async ({
    page,
  }) => {
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ json: fullReply(4242) })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);

    await expect(panel(page)).toContainText('Memory: 1.00 GB', {
      timeout: POLL_TIMEOUT,
    });
    await expect(panel(page)).toContainText('20.0% used on 4 CPUs');
    await expect(panel(page)).toContainText('Total: 8.00 GB');
    await expect(panel(page)).toContainText('Wired: Not available');
  });

  test('should say when the server does not ask the kernel', async ({
    page,
  }) => {
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({
        json: { content: { reason: 'not_supported', kernel_version: null } },
      })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);

    // the server is the cause, so the kernel is not blamed
    await expect(panel(page)).toContainText(
      "The Jupyter server doesn't request kernel usage.",
      { timeout: POLL_TIMEOUT }
    );
    await expect(panel(page)).toContainText(
      "It needs IPyKernel 6.9.0 or newer in the Jupyter server's environment."
    );
    await expect(panel(page)).toContainText(
      "No IPyKernel found in the Jupyter server's environment."
    );
    await expect(panel(page)).not.toContainText(
      "This kernel doesn't report resource usage."
    );
  });

  test('should detect a kernel that does not answer and stop asking it', async ({
    page,
  }) => {
    let requests = 0;
    await page.route(USAGE_ROUTE, (route) => {
      requests++;
      return route.fulfill({ json: timeoutReply(route) });
    });
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);

    await expect(panel(page)).toContainText(
      "This kernel doesn't report resource usage.",
      { timeout: POLL_TIMEOUT }
    );
    await expect(panel(page)).toContainText(
      "Resource usage needs IPyKernel 6.9.0 or newer in the kernel's environment."
    );

    const requestsWhenDetected = requests;
    // longer than the polling interval
    await sleep(6000);
    expect(requests).toBe(requestsWhenDetected);
  });

  test('should keep checking when the first timeout proves nothing', async ({
    page,
  }) => {
    let requests = 0;
    let firstAnsweredAt = 0;
    let secondSentAt = 0;
    await page.route(USAGE_ROUTE, async (route) => {
      requests++;
      if (requests === 1) {
        // sent while the new kernel is starting, answered once it is idle
        await sleep(3000);
        await route.fulfill({ json: timeoutReply(route) });
        firstAnsweredAt = Date.now();
        return;
      }
      if (requests === 2) {
        secondSentAt = Date.now();
      }
      await sleep(2000);
      await route.fulfill({ json: timeoutReply(route) });
    });
    // open the panel first, so that it asks while the kernel starts
    await page.sidebar.openTab(PANEL_ID);
    await page.notebook.createNew();

    await expect(panel(page)).toContainText(
      'Checking whether this kernel reports usage…',
      { timeout: POLL_TIMEOUT }
    );
    await expect(panel(page)).not.toContainText('may be busy');
    await expect(panel(page)).toContainText(
      "This kernel doesn't report resource usage.",
      { timeout: POLL_TIMEOUT }
    );
    // asked again right away, not at the next poll
    expect(secondSentAt - firstAnsweredAt).toBeLessThan(1000);
  });

  test('should mark the last values as stale when the kernel stops answering', async ({
    page,
  }) => {
    // the first request is answered, then the kernel is busy, e.g. in a long
    // call that holds the GIL
    let requests = 0;
    await page.route(USAGE_ROUTE, (route) => {
      requests++;
      return route.fulfill({
        json: requests === 1 ? fullReply(4242) : timeoutReply(route),
      });
    });
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);

    await expect(panel(page)).toContainText(
      /The kernel didn't answer in time, it may be busy\. Last values updated \d+ seconds? ago\./,
      { timeout: POLL_TIMEOUT }
    );
    await expect(panel(page)).toContainText('Process ID: 4242');
    await expect(panel(page)).toContainText('Memory: 1.00 GB');
    await expect(panel(page).locator('.jp-KernelUsage-timedOut')).toHaveCount(
      1
    );
  });

  test("should never show the previous kernel's values after switching notebooks", async ({
    page,
  }) => {
    // the first kernel answers, the second one doesn't
    let firstKernel: string | undefined;
    let secondKernel: string | undefined;
    await page.route(USAGE_ROUTE, (route) => {
      const kernelId = kernelIdOf(route);
      firstKernel = firstKernel ?? kernelId;
      if (kernelId === firstKernel) {
        return route.fulfill({ json: fullReply(1000) });
      }
      secondKernel = kernelId;
      return route.fulfill({ json: timeoutReply(route) });
    });

    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);
    await expect(panel(page)).toContainText('Process ID: 1000', {
      timeout: POLL_TIMEOUT,
    });

    await page.notebook.createNew();
    await expect
      .poll(() => secondKernel, { timeout: POLL_TIMEOUT })
      .toBeTruthy();
    await expect(panel(page)).toContainText(`Kernel ID: ${secondKernel}`);
    // let the panel handle the second kernel's answer
    await sleep(1000);
    await expect(panel(page)).not.toContainText('Process ID: 1000');
    await expect(panel(page)).not.toContainText('Memory: 1.00 GB');
  });
  test('should show "Not available" when host usage is turned off', async ({
    page,
  }) => {
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({
        json: {
          content: {
            hostname: 'test-host',
            pid: 4242,
            cpu_count: 4,
            host_usage_flag: false,
          },
        },
      })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);

    await expect(panel(page)).toContainText('Process ID: 4242', {
      timeout: POLL_TIMEOUT,
    });
    await expect(panel(page)).toContainText('CPU: Not available');
    await expect(panel(page)).toContainText('Memory: Not available');
    await expect(panel(page)).not.toContainText('0.00 B');
    await expect(panel(page)).not.toContainText('Host Virtual Memory');
  });

  test('should say when the server fails to answer', async ({ page }) => {
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ status: 500, body: 'Internal Server Error' })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);

    await expect(panel(page)).toContainText(
      "Couldn't get kernel usage from the server.",
      { timeout: POLL_TIMEOUT }
    );
  });

  test('should grey out the last values when the server sends an unknown reason', async ({
    page,
  }) => {
    let requests = 0;
    await page.route(USAGE_ROUTE, (route) => {
      requests++;
      return route.fulfill({
        json:
          requests === 1
            ? fullReply(1234)
            : { content: { reason: 'something_new' } },
      });
    });
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);
    await expect(panel(page)).toContainText('Process ID: 1234', {
      timeout: POLL_TIMEOUT,
    });

    await expect(panel(page)).toContainText(
      /No kernel usage in the last answer \(reason: something_new\)\. Last values updated/,
      { timeout: POLL_TIMEOUT }
    );
    await expect(panel(page).locator('.jp-KernelUsage-timedOut')).toHaveCount(
      1
    );
    await expect(panel(page)).toContainText('Process ID: 1234');
  });

  test('should explain the missing host CPU in the first answer of IPyKernel', async ({
    page,
  }) => {
    // IPyKernel leaves `host_cpu_percent` out when psutil reads 0.0, which it
    // does on the first reading.
    const { host_cpu_percent, ...content } = fullReply(1234).content;
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ json: { content } })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);

    await expect(panel(page)).toContainText(
      'Not available yet: it is measured between two updates.',
      { timeout: POLL_TIMEOUT }
    );
  });

  test('should keep the values when JupyterLab signals the same kernel again', async ({
    page,
  }) => {
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ json: fullReply(1234) })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);
    await expect(panel(page)).toContainText('Process ID: 1234', {
      timeout: POLL_TIMEOUT,
    });

    // Record whether the values disappear, even for a moment.
    await page.evaluate((id) => {
      const node = document.getElementById(id) as HTMLElement;
      const w = window as any;
      w.kernelUsageWiped = false;
      new MutationObserver(() => {
        if (!node.textContent?.includes('Process ID: 1234')) {
          w.kernelUsageWiped = true;
        }
      }).observe(node, { subtree: true, childList: true, characterData: true });
    }, PANEL_ID);

    // JupyterLab emits this at the end of every restart
    // (`SessionContext.restartKernel`), with the same kernel as old and new value.
    await page.evaluate(() => {
      const context = (window as any).jupyterapp.shell.currentWidget
        .sessionContext;
      const kernel = context.session.kernel;
      context._kernelChanged.emit({
        name: 'kernel',
        oldValue: kernel,
        newValue: kernel,
      });
    });

    await sleep(1000);
    expect(await page.evaluate(() => (window as any).kernelUsageWiped)).toBe(
      false
    );
    await expect(panel(page)).toContainText('Process ID: 1234');
  });

  test.describe('restart', () => {
    // Galata's kernel tracking answers the restart call with 201 instead of
    // 200, so JupyterLab treats the restart as failed and never reconnects
    // (https://github.com/jupyterlab/jupyterlab/issues/20898). Turn it off.
    test.use({ kernels: null });

    test('should not let a late timeout replace a newer reply', async ({
      page,
    }) => {
      let requests = 0;
      let restarted = false;
      let lateAnswerSent = false;
      await page.route(USAGE_ROUTE, async (route) => {
        requests++;
        if (restarted) {
          return route.fulfill({ json: fullReply(2222) });
        }
        if (requests === 1) {
          return route.fulfill({ json: fullReply(1111) });
        }
        // sent before the restart, answered after the restarted kernel
        await sleep(8000);
        await route.fulfill({ json: timeoutReply(route) });
        lateAnswerSent = true;
      });

      await page.notebook.createNew();
      await page.sidebar.openTab(PANEL_ID);
      await expect(panel(page)).toContainText('Process ID: 1111', {
        timeout: POLL_TIMEOUT,
      });
      // wait for the request that will answer late
      await expect.poll(() => requests, { timeout: POLL_TIMEOUT }).toBe(2);

      restarted = true;
      await page.evaluate(() => {
        void (window as any).jupyterapp.commands.execute('kernelmenu:restart');
      });
      await page.locator('.jp-Dialog .jp-mod-accept').click();
      await expect(panel(page)).toContainText('Process ID: 2222', {
        timeout: POLL_TIMEOUT,
      });

      await expect
        .poll(() => lateAnswerSent, { timeout: 15000, intervals: [100] })
        .toBe(true);
      // The late answer must never show up, not even until the next poll.
      const stale = panel(page).locator('.jp-KernelUsage-timedOut');
      for (let i = 0; i < 30; i++) {
        expect(await stale.count()).toBe(0);
        await sleep(100);
      }
      await expect(panel(page)).toContainText('Process ID: 2222');
    });

    test('should clear the values while the kernel restarts', async ({
      page,
    }) => {
      await page.notebook.createNew();
      await page.sidebar.openTab(PANEL_ID);
      const pid = panel(page).getByText(/Process ID: \d+/);
      await expect(pid).toBeVisible({ timeout: POLL_TIMEOUT });
      const pidBefore = (await pid.textContent()) as string;

      // hold the restart, so that the restarting state can be checked
      await page.route(/\/api\/kernels\/[^/]+\/restart/, async (route) => {
        await sleep(7000);
        await route.continue();
      });
      let requests = 0;
      page.on('request', (request) => {
        if (USAGE_ROUTE.test(request.url())) {
          requests++;
        }
      });
      await page.evaluate(() => {
        void (window as any).jupyterapp.commands.execute('kernelmenu:restart');
      });
      await page.locator('.jp-Dialog .jp-mod-accept').click();

      await expect(panel(page)).toContainText('Kernel restarting…');
      await expect(panel(page)).not.toContainText(pidBefore);
      // no requests while the kernel restarts (longer than one 5 s poll)
      const requestsBefore = requests;
      await sleep(5500);
      expect(requests).toBe(requestsBefore);
      await expect(panel(page)).toContainText('Kernel restarting…');

      await expect(pid).toBeVisible({ timeout: POLL_TIMEOUT });
      await expect(pid).not.toHaveText(pidBefore);
    });
  });
});
