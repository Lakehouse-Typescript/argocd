/**
 * The user interface against the API servers of the original and of this project, on a real cluster.
 *
 * Runs when `KUBECONFIG_TEST` names a cluster. It takes about a minute, most of it for starting Argo CD twice.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { type BuiltFile, buildUi } from '../../scripts/build-ui.ts';
import { getString } from '../../src/json/index.ts';
import { needsCluster } from '../cluster/support/k3s.ts';
import { type Locator, needsBrowser, type Page } from './support/browser.ts';
import { addressOf, appears, button, Harness, textOf, vanishes } from './support/harness.ts';
import { type Live, NAMESPACE, PASSWORD, startLive, TYPES } from './support/live.ts';

const SLOW = { timeout: 40_000 };
const NAME = 'ui-fresh';

const needs = needsCluster.skip ? needsCluster : needsBrowser;
for (const server of ['original', 'ours'] as const)
  describe(`user interface with the API server: ${server}`, needs, () => {
    const directory = mkdtempSync(join(tmpdir(), 'argocd-ui-live-'));
    const harness = new Harness('/argo/');
    const assets = join(directory, 'assets');
    let files: BuiltFile[] = [];
    let live: Live;
    before(async () => {
      files = await buildUi(assets);
      live = await startLive({ directory, server, assets });
      await harness.start(live.url);
    });
    after(async () => {
      await harness.close();
      await live.close();
      rmSync(directory, { recursive: true, force: true });
    });
    afterEach(async () => {
      await harness.closePages();
      assert.deepEqual(harness.errors.splice(0), []);
    });

    /** Opens a path and logs in, as a person does. */
    async function visit(path: string): Promise<Page> {
      const page = await harness.open(path, { isStranger: true });
      await page.getByLabel('User name').fill('admin');
      await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
      await page.keyboard.press('Enter');
      await page.getByRole('heading', { name: 'Log in to Argo CD' }).waitFor({ state: 'hidden' });
      return page;
    }
    const strip = (page: Page): Locator => page.locator('.status-strip');
    const stored = async (...path: string[]): Promise<string> =>
      getString(await live.client.get(TYPES.applications, NAME, { namespace: NAMESPACE }), ...path);

    it('creates, syncs, inspects, changes and deletes an application', async () => {
      const page = await visit('applications?new=true');
      const dialog = page.getByRole('dialog');
      const field = (name: string): Locator =>
        dialog
          .getByRole('combobox', { name, exact: true })
          .or(dialog.getByRole('textbox', { name, exact: true }))
          .first();
      await field('Name').fill(NAME);
      await field('Project').fill('default');
      await field('Repository').fill(live.repository.url);
      await field('Revision').fill('main');
      await field('Path').fill('guestbook');
      await dialog.getByRole('radio', { name: 'Name', exact: true }).check();
      await field('Cluster').fill('k3s');
      await field('Namespace').fill(NAME);
      await dialog.getByLabel('Create the namespace when it is missing').check();
      await button(dialog, 'Create').click();
      await appears(page.getByRole('heading', { name: NAME }));
      assert.equal(await stored('spec', 'destination', 'namespace'), NAME);

      await strip(page).getByText('OutOfSync').first().waitFor(SLOW);
      await button(page, 'Sync').first().click();
      await button(dialog, /^Sync/).click();
      await vanishes(dialog);
      await strip(page).getByText('Synced').first().waitFor(SLOW);
      await strip(page).getByText('Healthy').first().waitFor(SLOW);

      await button(page, /^Pod, guestbook-web/)
        .first()
        .click();
      const panel = page.getByRole('complementary', { name: /^Pod guestbook-web/ });
      await panel.getByRole('tab', { name: 'Logs' }).click();
      await textOf(panel, /start worker process|ready for start up/).waitFor(SLOW);
      await panel.getByRole('tab', { name: 'Terminal' }).click();
      await textOf(panel, /[$#]\s*$/).waitFor(SLOW);
      await panel.locator('.terminal-screen').click();
      await page.keyboard.type('echo answer-$((40 + 2))');
      await page.keyboard.press('Enter');
      await textOf(panel, /^answer-42/).waitFor(SLOW);
      await button(panel, 'Close the panel').click();

      await page.getByRole('link', { name: 'Configuration' }).click();
      await page.getByRole('combobox', { name: 'Revision' }).fill('v1.0.0');
      await button(page, 'Save').click();
      await appears(textOf(page, `Saved ${NAME}`));
      assert.equal(await stored('spec', 'source', 'targetRevision'), 'v1.0.0');

      await button(page, 'More actions').click();
      await page.getByRole('menuitem', { name: 'Delete…' }).click();
      await dialog.getByRole('textbox').fill(NAME);
      await button(dialog, 'Delete everything').click();
      await appears(page.getByRole('heading', { name: /^Applications/ }));
      await page.getByRole('link', { name: NAME, exact: true }).waitFor({ state: 'hidden', ...SLOW });
    });

    it('finds the files served in a way that lets browsers keep them', async () => {
      for (const { name, size } of files) {
        const response = await fetch(`${live.url}/${name}`);
        assert.equal((await response.arrayBuffer()).byteLength, size);
        const isScript = name.endsWith('.js');
        assert.match(response.headers.get('content-type') ?? '', isScript ? /javascript/ : /text\/css/);
        if (isScript) assert.match(response.headers.get('cache-control') ?? '', /max-age=31536000/);
      }
    });

    it('opens every view without an error', async () => {
      const page = await visit('applications');
      const guestbook = `applications/${NAMESPACE}/ui-guestbook`;
      const paths = [
        'applications',
        guestbook,
        ...['changes', 'history', 'events', 'configuration'].map((name) => `${guestbook}?page=${name}`),
        'applicationsets',
        `applicationsets/${NAMESPACE}/regions`,
        'resources',
        'settings',
        ...[
          'projects',
          'projects/storefront',
          'repos',
          'clusters',
          'certs',
          'gpgkeys',
          'accounts',
          'accounts/alice',
        ].map((name) => `settings/${name}`),
        'user-info',
      ];
      for (const path of paths) {
        await page.goto(harness.site.url + path);
        await appears(page.getByRole('heading').first());
        await page.locator('.loading').first().waitFor({ state: 'hidden' });
        assert.equal(addressOf(page), `/argo/${path}`);
        assert.deepEqual(await page.locator('.notice-error:not(.conditions *)').allInnerTexts(), [], path);
      }
    });
  });
