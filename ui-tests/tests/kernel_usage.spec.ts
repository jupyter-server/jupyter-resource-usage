import { expect, test } from '@jupyterlab/galata';
import type { IJupyterLabPageFixture } from '@jupyterlab/galata';
import type { NotebookPanel } from '@jupyterlab/notebook';
import type { Page, Route } from '@playwright/test';
import { GB, mockMetrics } from './utils';

// Galata mocks the user endpoint with the route `/.*\/api\/me.*/`, which also
// matches `/api/metrics/v1/kernel_usage/…`. These tests don't need a mocked user.
test.use({ mockUser: false });

const PANEL_ID = 'kernelusage-panel-id';

/**
 * The kernel usage endpoint, `/api/metrics/v1/kernel_usage/get_usage/<kernel id>`.
 */
const USAGE_ROUTE = /\/api\/metrics\/v1\/kernel_usage\/get_usage\/([^/?]+)/;

/**
 * The panel polls every 5 s.
 */
const POLL_INTERVAL = 5000;

/**
 * Give assertions that wait for a poll more time.
 */
const POLL_TIMEOUT = 15000;

const panel = (page: Page) => page.locator(`#${PANEL_ID}`);

const kernelIdOf = (route: Route): string =>
  USAGE_ROUTE.exec(route.request().url())?.[1] ?? '';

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
    // Control the polling timer.
    await page.clock.install();
    await page.reload();
    let usageRequests = 0;
    page.on('request', (request) => {
      if (USAGE_ROUTE.test(request.url())) {
        usageRequests++;
      }
    });
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ json: timeoutReply(route) })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);

    await expect(panel(page)).toContainText(
      "This kernel doesn't report resource usage.",
      { timeout: POLL_TIMEOUT }
    );
    await expect(panel(page)).toContainText(
      "Resource usage needs IPyKernel 6.9.0 or newer in the kernel's environment."
    );

    const requestsBefore = usageRequests;
    await page.clock.runFor(2 * POLL_INTERVAL);
    // The polls send their requests right away, so once this later request is
    // done, theirs have been seen.
    await page.evaluate(() => fetch('/api/status'));
    expect(usageRequests).toBe(requestsBefore);
  });

  test('should keep checking when the first timeout proves nothing', async ({
    page,
  }) => {
    await page.route(USAGE_ROUTE, async (route) => {
      // The first request is sent as soon as the new kernel is shown, before
      // its first status (`unknown`). Answer once the kernel is idle.
      await page.waitForFunction(
        () =>
          (window.jupyterapp.shell.currentWidget as NotebookPanel | null)
            ?.sessionContext.session?.kernel?.status === 'idle'
      );
      await route.fulfill({ json: timeoutReply(route) });
    });
    // open the panel first, so that it asks while the kernel starts
    await page.sidebar.openTab(PANEL_ID);
    await page.notebook.createNew();

    await expect(panel(page)).toContainText(
      'Checking whether this kernel reports usage…',
      { timeout: POLL_TIMEOUT }
    );
    // neither blamed on the kernel nor shown as busy
    const text = await panel(page).textContent();
    expect(text).not.toContain('may be busy');
    expect(text).not.toContain("This kernel doesn't report resource usage.");
    // the next request is sent while the kernel is idle, and tells
    await expect(panel(page)).toContainText(
      "This kernel doesn't report resource usage.",
      { timeout: POLL_TIMEOUT }
    );
  });

  test('should mark the last values as stale when the kernel stops answering', async ({
    page,
  }) => {
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ json: fullReply(4242) })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);
    await expect(panel(page)).toContainText('Process ID: 4242', {
      timeout: POLL_TIMEOUT,
    });

    // then the kernel is busy, e.g. in a long call that holds the GIL
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ json: timeoutReply(route) })
    );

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
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ json: fullReply(1000) })
    );

    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);
    await expect(panel(page)).toContainText('Process ID: 1000', {
      timeout: POLL_TIMEOUT,
    });

    // From now on requests get no answer, so the first kernel's values would
    // stay visible if they weren't cleared.
    await page.route(USAGE_ROUTE, () => new Promise(() => {}));
    await page.notebook.createNew();
    await expect(panel(page)).toContainText('Loading…');
    await expect(panel(page)).not.toContainText('Process ID: 1000');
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
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ json: fullReply(1234) })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);
    await expect(panel(page)).toContainText('Process ID: 1234', {
      timeout: POLL_TIMEOUT,
    });

    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ json: { content: { reason: 'something_new' } } })
    );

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
      'Not available: IPyKernel leaves it out when it reads 0%, as on its first reading.',
      { timeout: POLL_TIMEOUT }
    );
  });

  test('should keep the values when switching between a notebook and its console', async ({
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
    const notebookId = await page.evaluate(
      () => window.jupyterapp.shell.currentWidget!.id
    );

    // a console for the notebook uses the same kernel
    await page.evaluate(() =>
      window.jupyterapp.commands.execute('notebook:create-console')
    );
    await page.waitForFunction(
      (id) => window.jupyterapp.shell.currentWidget?.id !== id,
      notebookId
    );
    await expect(panel(page)).toContainText('Process ID: 1234', {
      timeout: POLL_TIMEOUT,
    });

    const nextRequest = page.waitForRequest(USAGE_ROUTE);
    // From now on requests get no answer, so a wipe would stay visible.
    await page.route(USAGE_ROUTE, () => new Promise(() => {}));
    await page.evaluate(
      (id) => window.jupyterapp.shell.activateById(id),
      notebookId
    );
    await nextRequest;

    await expect(panel(page)).toContainText('Process ID: 1234');
  });

  test('should recover when the values could not be displayed', async ({
    page,
  }) => {
    // React can't render an object as the host name
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({
        json: { content: { ...fullReply(1234).content, hostname: {} } },
      })
    );
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);
    await expect(panel(page)).toContainText(
      'Kernel usage could not be displayed.',
      { timeout: POLL_TIMEOUT }
    );

    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({ json: fullReply(1234) })
    );
    await expect(panel(page)).toContainText('Process ID: 1234', {
      timeout: POLL_TIMEOUT,
    });
    await expect(panel(page)).not.toContainText(
      'Kernel usage could not be displayed.'
    );
  });

  test.describe('restart', () => {
    // Galata's kernel tracking answers the restart call with 201 instead of
    // 200, so JupyterLab treats the restart as failed and never reconnects
    // (https://github.com/jupyterlab/jupyterlab/issues/20898). Turn it off.
    test.use({ kernels: null });

    test('should not let a late timeout replace a newer reply', async ({
      page,
    }) => {
      // The last route added handles a request first, and a `times: 1` route
      // only the first one it gets. So the first request gets 1111, the second
      // the late answer, and all later ones 2222.
      await page.route(USAGE_ROUTE, (route) =>
        route.fulfill({ json: fullReply(2222) })
      );
      let answerLate!: () => void;
      const lateAnswer = new Promise<void>((resolve) => (answerLate = resolve));
      await page.route(
        USAGE_ROUTE,
        async (route) => {
          // Sent before the restart. Answer it once the restarted kernel's
          // values are shown.
          await lateAnswer;
          await route.fulfill({ json: timeoutReply(route) });
        },
        { times: 1 }
      );
      await page.route(
        USAGE_ROUTE,
        (route) => route.fulfill({ json: fullReply(1111) }),
        { times: 1 }
      );

      await page.notebook.createNew();
      await page.sidebar.openTab(PANEL_ID);
      await expect(panel(page)).toContainText('Process ID: 1111', {
        timeout: POLL_TIMEOUT,
      });
      // the next poll sends the request that will answer late
      const lateRequest = await page.waitForRequest(USAGE_ROUTE);

      await page.evaluate(() => {
        void window.jupyterapp.commands.execute('kernelmenu:restart');
      });
      await page.locator('.jp-Dialog .jp-mod-accept').click();
      await expect(panel(page)).toContainText('Process ID: 2222', {
        timeout: POLL_TIMEOUT,
      });

      const nextRequest = page.waitForRequest(USAGE_ROUTE);
      // From now on requests get no answer, so a stale state would stay.
      await page.route(USAGE_ROUTE, () => new Promise(() => {}));
      answerLate();
      await (await lateRequest.response())?.finished();
      await nextRequest;

      await expect(panel(page).locator('.jp-KernelUsage-timedOut')).toHaveCount(
        0
      );
      await expect(panel(page)).toContainText('Process ID: 2222');
    });

    test('should clear the values and stop asking while the kernel restarts', async ({
      page,
    }) => {
      // Control the polling timer.
      await page.clock.install();
      await page.reload();
      let usageRequests = 0;
      page.on('request', (request) => {
        if (USAGE_ROUTE.test(request.url())) {
          usageRequests++;
        }
      });
      await page.notebook.createNew();
      await page.sidebar.openTab(PANEL_ID);
      const pid = panel(page).getByText(/Process ID: \d+/);
      await expect(pid).toHaveText(/Process ID: \d+/, {
        timeout: POLL_TIMEOUT,
      });
      const pidBefore = (await pid.textContent()) as string;

      // Hold the restart until the restarting state has been checked.
      let releaseRestart!: () => void;
      const restartReleased = new Promise<void>(
        (resolve) => (releaseRestart = resolve)
      );
      await page.route(/\/api\/kernels\/[^/]+\/restart/, async (route) => {
        await restartReleased;
        await route.continue();
      });
      await page.evaluate(() => {
        void window.jupyterapp.commands.execute('kernelmenu:restart');
      });
      await page.locator('.jp-Dialog .jp-mod-accept').click();

      await expect(panel(page)).toContainText('Kernel restarting…');
      await expect(panel(page)).not.toContainText(pidBefore);

      const requestsBefore = usageRequests;
      await page.clock.runFor(2 * POLL_INTERVAL);
      // The polls send their requests right away, so once this later request
      // is done, theirs have been seen.
      await page.evaluate(() => fetch('/api/status'));
      expect(usageRequests).toBe(requestsBefore);

      releaseRestart();
      await expect(pid).toHaveText(/Process ID: \d+/, {
        timeout: POLL_TIMEOUT,
      });
      await expect(pid).not.toHaveText(pidBefore);
    });

    test('should end the restart state when the restart fails', async ({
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

      // The server fails to restart the kernel, once the restarting state is
      // shown. JupyterLab then leaves the status at `restarting` and only
      // signals a change to the same kernel.
      let failRestart!: () => void;
      const restartFailed = new Promise<void>(
        (resolve) => (failRestart = resolve)
      );
      await page.route(/\/api\/kernels\/[^/]+\/restart/, async (route) => {
        await restartFailed;
        await route.fulfill({ status: 500, body: 'Internal Server Error' });
      });
      await page.evaluate(() => {
        void window.jupyterapp.commands.execute('kernelmenu:restart');
      });
      await page.locator('.jp-Dialog .jp-mod-accept').click();
      await expect(panel(page)).toContainText('Kernel restarting…');

      failRestart();
      await expect(panel(page)).not.toContainText('Kernel restarting…');
      await expect(panel(page)).toContainText('Process ID: 1234', {
        timeout: POLL_TIMEOUT,
      });
    });

    test('should say the kernel is busy when it does not answer after a restart', async ({
      page,
    }) => {
      // e.g. "Restart Kernel and Run All" with a first cell that holds the GIL
      await page.route(USAGE_ROUTE, (route) =>
        route.fulfill({ json: fullReply(1234) })
      );
      await page.notebook.createNew();
      await page.sidebar.openTab(PANEL_ID);
      await expect(panel(page)).toContainText('Process ID: 1234', {
        timeout: POLL_TIMEOUT,
      });

      // Hold the restart, so that the kernel stops answering exactly from the
      // restart on.
      let releaseRestart!: () => void;
      const restartReleased = new Promise<void>(
        (resolve) => (releaseRestart = resolve)
      );
      await page.route(/\/api\/kernels\/[^/]+\/restart/, async (route) => {
        await restartReleased;
        await route.continue();
      });
      await page.evaluate(() => {
        void window.jupyterapp.commands.execute('kernelmenu:restart');
      });
      await page.locator('.jp-Dialog .jp-mod-accept').click();
      await expect(panel(page)).toContainText('Kernel restarting…');
      await page.route(USAGE_ROUTE, (route) =>
        route.fulfill({ json: timeoutReply(route) })
      );
      releaseRestart();

      // it answered before the restart, so it reports usage
      await expect(panel(page)).toContainText(
        "The kernel didn't answer in time, it may be busy.",
        { timeout: POLL_TIMEOUT }
      );
    });
  });
});

/**
 * The stdin box of a cell waiting in `input()`.
 */
const ACTIVE_INPUT =
  '.jp-OutputArea-stdin-item:not(.jp-OutputArea-stdin-hiding) .jp-Stdin-input';

const runningCard = (page: Page) =>
  panel(page).locator('.jp-KernelUsage-running');

const headroom = (page: Page) =>
  runningCard(page).locator('.jp-KernelUsage-running-headroom');

/**
 * A reply with the given kernel memory.
 */
const memoryReply = (kernelMemory: number) => ({
  content: { ...fullReply(1234).content, kernel_memory: kernelMemory },
});

/**
 * Run the selected cells of the current notebook, without waiting for them.
 */
const runSelectedCells = (page: Page) =>
  page.evaluate(() => {
    void window.jupyterapp.commands.execute('notebook:run-cell');
  });

/**
 * Answer the `input()` the kernel is waiting in, which ends its cell.
 */
const answerInput = async (page: Page, value: string) => {
  const input = page.locator(ACTIVE_INPUT);
  await input.fill(value);
  await input.press('Enter');
};

/**
 * Hold every kernel usage request until the test answers it. The panel only
 * sends a request once the previous one is answered, so the test also decides
 * when each one is sent.
 */
const holdUsageRequests = async (page: Page) => {
  const held: Route[] = [];
  await page.route(USAGE_ROUTE, (route) => {
    held.push(route);
  });
  return {
    next: async (): Promise<Route> => {
      await expect
        .poll(() => held.length, { timeout: POLL_TIMEOUT })
        .toBeGreaterThan(0);
      return held.shift() as Route;
    },
  };
};

test.describe('Running now card', () => {
  test('should show the running cell and the memory sampled since it started', async ({
    page,
  }) => {
    const requests = await holdUsageRequests(page);
    await page.notebook.createNew();
    await page.notebook.setCell(0, 'code', 'x = input()');
    await page.sidebar.openTab(PANEL_ID);

    // answered before the cell starts
    await (await requests.next()).fulfill({ json: memoryReply(8 * GB) });
    await expect(panel(page)).toContainText('Memory: 8.00 GB');
    // the next poll, sent before the cell starts and answered after
    const sentBeforeStart = await requests.next();

    await runSelectedCells(page);
    await expect(runningCard(page)).toBeVisible();
    await expect(runningCard(page).locator('code')).toHaveText('x = input()');
    await expect(runningCard(page)).toContainText('[1]');
    await expect(runningCard(page)).toContainText(
      'Waiting for the first memory sample…'
    );

    // measured before the cell started, so not a sample of it
    await sentBeforeStart.fulfill({ json: memoryReply(9 * GB) });
    await expect(panel(page)).toContainText('Memory: 9.00 GB');
    await expect(runningCard(page)).toContainText(
      'Waiting for the first memory sample…'
    );

    const samples = [
      { memory: 1, now: '1.00', peak: '1.00', start: '1.00' },
      { memory: 3, now: '3.00', peak: '3.00', start: '1.00' },
      { memory: 2, now: '2.00', peak: '3.00', start: '1.00' },
    ];
    for (const { memory, now, peak, start } of samples) {
      await (await requests.next()).fulfill({ json: memoryReply(memory * GB) });
      await expect(runningCard(page)).toContainText(`Now: ${now} GB`);
      await expect(runningCard(page)).toContainText(`Peak so far: ${peak} GB`);
      await expect(runningCard(page)).toContainText(`Started at: ${start} GB`);
    }
    await expect(runningCard(page)).toContainText(
      'Kernel-wide memory, sampled every 5 s while this panel is open. Peak and start are the highest and first samples.'
    );

    await answerInput(page, 'done');
    await expect(runningCard(page)).toHaveCount(0);
  });

  test('should say when the kernel does not report its memory', async ({
    page,
  }) => {
    // ipykernel without psutil doesn't send `kernel_memory`
    await page.route(USAGE_ROUTE, (route) =>
      route.fulfill({
        json: { content: { hostname: 'test-host', pid: 4242, cpu_count: 4 } },
      })
    );
    await page.notebook.createNew();
    await page.notebook.setCell(0, 'code', 'x = input()');
    await page.sidebar.openTab(PANEL_ID);
    await expect(panel(page)).toContainText('Process ID: 4242', {
      timeout: POLL_TIMEOUT,
    });
    await runSelectedCells(page);

    await expect(runningCard(page)).toContainText('Memory: Not available');
    await expect(runningCard(page)).not.toContainText('Waiting');
  });

  test('should show how long the cell has been running', async ({ page }) => {
    // Never answered, so that no reply re-renders the panel: only its own
    // timer can update the elapsed time.
    await holdUsageRequests(page);
    // Control the clock.
    await page.clock.install();
    await page.reload();
    await page.notebook.createNew();
    await page.notebook.setCell(0, 'code', 'x = input()');
    await page.sidebar.openTab(PANEL_ID);
    await runSelectedCells(page);
    await expect(runningCard(page)).toContainText(/Running now · \d+ s/);

    await page.clock.runFor(2 * 60 * 1000);
    await expect(runningCard(page)).toContainText(/Running now · 2 min \d+ s/);
  });

  test('should not show a sample taken long after the start as the memory at the start', async ({
    page,
  }) => {
    // Control the clock.
    await page.clock.install();
    await page.reload();
    await page.notebook.createNew();
    await page.notebook.setCell(0, 'code', 'x = input()');
    // the panel is closed, so nothing is sampled while the cell runs
    await runSelectedCells(page);
    // the kernel started the cell
    await page.waitForFunction(
      () =>
        (window.jupyterapp.shell.currentWidget as NotebookPanel).sessionContext
          .session?.kernel?.status === 'busy'
    );
    await page.clock.runFor(60 * 1000);

    await page.sidebar.openTab(PANEL_ID);
    await page.clock.runFor(POLL_INTERVAL);
    await expect(runningCard(page)).toContainText(
      /First sample, 1 min \d+ s after start: \d+\.\d{2} [KMGT]?B/,
      { timeout: POLL_TIMEOUT }
    );
    await expect(runningCard(page)).not.toContainText('Started at:');
  });

  test('should follow the queued cells of "Run All" as the kernel starts them', async ({
    page,
  }) => {
    await page.notebook.createNew();
    await page.notebook.setCell(0, 'code', "a = input('first')");
    await page.notebook.addCell('code', "b = input('second')");
    await page.sidebar.openTab(PANEL_ID);

    // both cells are sent to the kernel at once, and run one after the other
    await page.evaluate(() => {
      void window.jupyterapp.commands.execute('notebook:run-all-cells');
    });
    const code = runningCard(page).locator('code');
    await expect(code).toHaveText("a = input('first')");
    await expect(runningCard(page)).toContainText('[1]');

    await answerInput(page, 'one');
    await expect(code).toHaveText("b = input('second')");
    await expect(runningCard(page)).toContainText('[2]');

    await answerInput(page, 'two');
    await expect(runningCard(page)).toHaveCount(0);
  });

  test('should keep the running cell of a notebook while another one is shown', async ({
    page,
  }) => {
    await page.notebook.createNew();
    await page.notebook.setCell(0, 'code', 'x = input()');
    await page.sidebar.openTab(PANEL_ID);
    await runSelectedCells(page);
    await expect(runningCard(page)).toBeVisible();
    const firstId = await page.evaluate(
      () => window.jupyterapp.shell.currentWidget!.id
    );

    // another notebook, with its own kernel, runs nothing
    await page.notebook.createNew();
    await page.waitForFunction(
      (id) => window.jupyterapp.shell.currentWidget?.id !== id,
      firstId
    );
    await expect(panel(page)).toContainText(/Process ID: \d+/, {
      timeout: POLL_TIMEOUT,
    });
    await expect(runningCard(page)).toHaveCount(0);

    await page.evaluate(
      (id) => window.jupyterapp.shell.activateById(id),
      firstId
    );
    await expect(runningCard(page).locator('code')).toHaveText('x = input()');
  });

  test('should show the cell of a console, and not in the notebook sharing its kernel', async ({
    page,
  }) => {
    await page.notebook.createNew();
    await page.sidebar.openTab(PANEL_ID);
    await expect(panel(page)).toContainText(/Process ID: \d+/, {
      timeout: POLL_TIMEOUT,
    });
    const notebook = await page.evaluate(() => {
      const widget = window.jupyterapp.shell.currentWidget as NotebookPanel;
      return { id: widget.id, path: widget.context.path };
    });

    // a console with its own connection to the notebook's kernel
    await page.evaluate(async () => {
      await window.jupyterapp.commands.execute('notebook:create-console');
    });
    await page.waitForFunction(
      (id) => window.jupyterapp.shell.currentWidget?.id !== id,
      notebook.id
    );
    await page.evaluate(async () => {
      const console = (window.jupyterapp.shell.currentWidget as any).console;
      await console.sessionContext.ready;
      console.promptCell.model.sharedModel.setSource('x = input()');
      void window.jupyterapp.commands.execute('console:run-forced');
    });
    await expect(runningCard(page).locator('code')).toHaveText('x = input()');

    // the notebook and the card are updated together when it is shown
    await page.evaluate(
      (id) => window.jupyterapp.shell.activateById(id),
      notebook.id
    );
    await expect(panel(page)).toContainText(`Notebook: ${notebook.path}`);
    await expect(runningCard(page)).toHaveCount(0);
  });

  test.describe('memory limit', () => {
    test.use({ autoGoto: false });

    const runCell = async (page: IJupyterLabPageFixture) => {
      await page.notebook.createNew();
      await page.notebook.setCell(0, 'code', 'x = input()');
      await page.sidebar.openTab(PANEL_ID);
      await runSelectedCells(page);
      await expect(runningCard(page)).toBeVisible();
    };

    test('should show the headroom left before the memory limit', async ({
      page,
    }) => {
      await mockMetrics(page, {
        rss: 3 * GB,
        limits: { memory: { rss: 4 * GB, warn: false } },
      });
      await page.goto();
      await runCell(page);

      await expect(headroom(page)).toHaveText(
        '⚠ 1.00 GB left before the server memory limit'
      );
      await expect(headroom(page)).toHaveAttribute(
        'title',
        'Memory limit of the server and all its kernels: 4.00 GB'
      );
    });

    test('should say when the memory limit is exceeded', async ({ page }) => {
      await mockMetrics(page, {
        rss: 5 * GB,
        limits: { memory: { rss: 4 * GB, warn: true } },
      });
      await page.goto();
      await runCell(page);

      await expect(headroom(page)).toHaveText(
        '⚠ 1.00 GB over the server memory limit'
      );
      await expect(headroom(page)).toHaveAttribute(
        'title',
        'Memory limit of the server and all its kernels: 4.00 GB'
      );
    });

    test('should not show a headroom without a memory limit', async ({
      page,
    }) => {
      await mockMetrics(page, { rss: 3 * GB, limits: {} });
      await page.goto();
      await runCell(page);

      await expect(runningCard(page)).toContainText('Interrupt');
      await expect(headroom(page)).toHaveCount(0);
    });
  });

  test.describe('kernel actions', () => {
    // Galata's kernel tracking fails on the server's replies to a restart (see
    // the restart tests of the Kernel Usage panel) and to an interrupt, whose
    // empty body it parses as JSON. Turn it off.
    test.use({ kernels: null });

    test('should interrupt the kernel', async ({ page }) => {
      await page.notebook.createNew();
      await page.notebook.setCell(0, 'code', 'import time\ntime.sleep(600)');
      await page.sidebar.openTab(PANEL_ID);
      await runSelectedCells(page);
      await expect(runningCard(page)).toBeVisible();

      await runningCard(page)
        .getByRole('button', { name: 'Interrupt' })
        .click();

      await expect(runningCard(page)).toHaveCount(0);
      await expect(
        page.locator('.jp-Cell .jp-OutputArea-output').first()
      ).toContainText('KeyboardInterrupt');
    });

    test('should interrupt the kernel of the notebook shown', async ({
      page,
    }) => {
      await page.notebook.createNew();
      await page.notebook.setCell(0, 'code', 'import time\ntime.sleep(600)');
      await page.sidebar.openTab(PANEL_ID);
      await runSelectedCells(page);
      await expect(runningCard(page)).toBeVisible();
      const firstId = await page.evaluate(
        () => window.jupyterapp.shell.currentWidget!.id
      );

      await page.notebook.createNew();
      await page.waitForFunction(
        (id) => window.jupyterapp.shell.currentWidget?.id !== id,
        firstId
      );
      await page.notebook.setCell(0, 'code', 'import time as t\nt.sleep(600)');
      await runSelectedCells(page);
      await expect(runningCard(page).locator('code')).toHaveText(
        'import time as t'
      );

      await runningCard(page)
        .getByRole('button', { name: 'Interrupt' })
        .click();
      await expect(runningCard(page)).toHaveCount(0);
      await expect(
        page.locator('.jp-NotebookPanel:visible .jp-OutputArea-output').first()
      ).toContainText('KeyboardInterrupt');

      // the other notebook's cell is still running
      await page.evaluate(
        (id) => window.jupyterapp.shell.activateById(id),
        firstId
      );
      await expect(runningCard(page).locator('code')).toHaveText('import time');
    });

    test('should follow a new kernel after one of two views of a notebook is closed', async ({
      page,
    }) => {
      await page.notebook.createNew();
      await page.notebook.setCell(0, 'code', 'x = input()');
      await page.sidebar.openTab(PANEL_ID);
      const firstId = await page.evaluate(
        () => window.jupyterapp.shell.currentWidget!.id
      );
      // a second view shares the notebook's session context
      await page.evaluate(async () => {
        await window.jupyterapp.commands.execute('docmanager:clone');
      });
      await page.waitForFunction(
        (id) => window.jupyterapp.shell.currentWidget?.id !== id,
        firstId
      );
      await page.evaluate((id) => {
        for (const widget of window.jupyterapp.shell.widgets('main')) {
          if (widget.id === id) {
            widget.close();
          }
        }
      }, firstId);
      await page.waitForFunction((id) => !document.getElementById(id), firstId);

      // a new kernel connection for the remaining view
      await page.evaluate(async () => {
        const widget = window.jupyterapp.shell.currentWidget as NotebookPanel;
        await widget.sessionContext.changeKernel({ name: 'python3' });
      });
      await runSelectedCells(page);
      await expect(runningCard(page).locator('code')).toHaveText('x = input()');
    });

    test('should not show the cell of a kernel that died', async ({ page }) => {
      await page.notebook.createNew();
      // The kernel kills itself once the test answers the input.
      await page.notebook.setCell(
        0,
        'code',
        'x = input()\nimport os, signal\nos.kill(os.getpid(), signal.SIGKILL)'
      );
      await page.sidebar.openTab(PANEL_ID);
      const pid = panel(page).getByText(/Process ID: \d+/);
      await expect(pid).toHaveText(/Process ID: \d+/, {
        timeout: POLL_TIMEOUT,
      });
      const pidBefore = (await pid.textContent()) as string;
      await runSelectedCells(page);
      await expect(runningCard(page)).toBeVisible();

      // The server restarts a kernel that died, and the kernel connection
      // stays the same.
      await answerInput(page, 'done');

      await expect(pid).not.toHaveText(pidBefore, { timeout: 30000 });
      await expect(pid).toHaveText(/Process ID: \d+/);
      await expect(runningCard(page)).toHaveCount(0);
    });
  });
});
