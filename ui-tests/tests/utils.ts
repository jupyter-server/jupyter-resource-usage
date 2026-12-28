import type { IJupyterLabPageFixture } from '@jupyterlab/galata';

export const GB = 1024 ** 3;

/**
 * The route of the metrics endpoint, `/api/metrics/v1?<cache buster>`,
 * leaving out the kernel usage endpoint, `/api/metrics/v1/kernel_usage/…`.
 */
const METRICS_ROUTE = /\/api\/metrics\/v1(\?.*)?$/;

/**
 * Answer the requests to the metrics endpoint with the given metrics.
 *
 * Call it before `page.goto()`, so the first request is answered too.
 */
export async function mockMetrics(
  page: IJupyterLabPageFixture,
  metrics: Record<string, unknown>
): Promise<void> {
  await page.route(METRICS_ROUTE, (route) => route.fulfill({ json: metrics }));
}

/**
 * Answer the requests to the metrics endpoint with a server error.
 */
export async function failMetrics(page: IJupyterLabPageFixture): Promise<void> {
  await page.route(METRICS_ROUTE, (route) =>
    route.fulfill({ status: 500, body: 'Internal Server Error' })
  );
}
