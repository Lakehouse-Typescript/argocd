/** The files for Git and GnuPG that come from ConfigMaps. */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { SettingsFiles } from '../../src/install/settings-files.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { until } from '../rpc/support.ts';
import { configMapOf, FakeSource, objectsOf } from '../settings/fake-source.ts';

test('files follow the ConfigMaps', async (t) => {
  const hosts = 'argocd-ssh-known-hosts-cm';
  const certificates = 'argocd-tls-certs-cm';
  const source = new FakeSource(
    objectsOf({
      ConfigMaps: { [hosts]: { ssh_known_hosts: 'one' }, [certificates]: { 'a.example.com': 'A' } },
    }),
  );
  const settings = await SettingsManager.open(source);
  t.after(() => settings.close());
  const files = await SettingsFiles.open(settings.store);
  const { tlsDirectory, knownHostsFile } = files.trust;
  const root = dirname(tlsDirectory);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(readFileSync(knownHostsFile, 'utf8'), 'one');
  assert.deepEqual(readdirSync(tlsDirectory), ['a.example.com']);
  assert.deepEqual(readdirSync(files.gpg.home), []);

  source.put(configMapOf(hosts, { ssh_known_hosts: 'two' }));
  source.put(configMapOf(certificates, { 'b.example.com': 'B', '..': 'no', '../x': 'no' }));
  await until(() => readFileSync(knownHostsFile, 'utf8') === 'two', 'the known hosts are new');
  await until(() => readdirSync(tlsDirectory).join() === 'b.example.com', 'the certificates are new');
  assert.equal(readFileSync(join(tlsDirectory, 'b.example.com'), 'utf8'), 'B');
  assert.ok(!existsSync(join(root, 'x')));

  await files[Symbol.asyncDispose]();
  assert.ok(!existsSync(root));
});
