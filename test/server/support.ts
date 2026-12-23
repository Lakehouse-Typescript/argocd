/** What the tests of the API server share. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { HttpHandler } from '../../src/rpc/index.ts';
import { SettingsManager } from '../../src/settings/index.ts';
import { FakeSource, objectsOf, type World } from '../settings/fake-source.ts';

/** Settings in memory, and the objects that they come from. */
export async function openSettings(
  t: TestContext,
  { Secret, ...world }: World,
): Promise<{ settings: SettingsManager; source: FakeSource }> {
  const secret = { 'admin.password': 'test', 'server.secretkey': 'test', ...Secret };
  const source = new FakeSource(objectsOf({ ...world, Secret: secret }));
  const settings = await SettingsManager.open(source);
  t.after(() => settings.close());
  return { settings, source };
}

/** Serves a handler on a free port until the test ends. Returns the URL without a slash at the end. */
export async function serve(t: TestContext, handler: HttpHandler): Promise<string> {
  const server = createServer((request, response) => void handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
