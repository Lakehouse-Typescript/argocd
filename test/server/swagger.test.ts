/** The description of the REST API, and the page that shows it. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import type { JsonObject } from '../../src/json/index.ts';
import { serviceTypes } from '../../src/rpc/schema.ts';
import { launchBrowser, needsBrowser } from '../ui/support/browser.ts';
import { compareScene, send, serveScene } from './scene.ts';

/** `HEAD` keeps the long text out of the fixture. The type is `text/plain` in the original, which has none for JSON. */
test('answers like the original', async (t) => {
  const steps = [{ path: '/swagger.json', method: 'HEAD' }];
  await compareScene(t, 'swagger', { steps }, ({ status, headers: { 'content-type': _, ...headers } }) => ({
    status,
    headers,
    body: '',
  }));
});

test('describes every route', async (t) => {
  const { url } = await serveScene(t, { options: { rootPath: '/argo' } });
  const path = '/argo/swagger.json';
  const { status, headers, body } = await send(url, { path });
  assert.deepEqual([status, headers['content-type']], [200, 'application/json']);
  const packed = await send(url, { path, headers: { 'accept-encoding': 'gzip' } });
  assert.equal(packed.headers['content-encoding'], 'gzip');
  assert.ok(gunzipSync(packed.body).equals(body));

  const { paths } = JSON.parse(body.toString()) as { paths: Record<string, JsonObject> };
  const described = Object.entries(paths).flatMap(([path, methods]) =>
    Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
  );
  const served = serviceTypes().flatMap(({ methods }) =>
    // The description leaves out that a part of the path may contain slashes.
    methods.flatMap(({ routes }) => routes.map(({ verb, path }) => `${verb} ${path.replace('=**}', '}')}`)),
  );
  assert.deepEqual(new Set(described), new Set(served));
});

test('is shown by a page', needsBrowser, async (t) => {
  const { url } = await serveScene(t, { options: { rootPath: '/argo' } });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await (await browser.newContext()).newPage();
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  await page.goto(`${url}/argo/swagger-ui`);
  const operation = page.getByText('GET /api/v1/projects/{name}', { exact: true });
  await operation.waitFor();
  await operation.click();
  await page.getByRole('link', { name: 'v1alpha1AppProject', exact: true }).first().click();
  await page
    .getByText('AppProject provides a logical grouping of applications', { exact: false })
    .first()
    .waitFor();
  assert.deepEqual(problems, []);
});

test('can be switched off', async (t) => {
  const { url } = await serveScene(t, { options: { swaggerUi: false } });
  for (const path of ['/swagger.json', '/swagger-ui']) assert.equal((await send(url, { path })).status, 404);
});
