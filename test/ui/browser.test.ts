/** The user interface in a real browser, in front of a fake API server that answers like the original. */
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import type { Application } from '../../src/api/types.ts';
import type { SyncRequest } from '../../src/ui/lib/sync-options.ts';
import { type Locator, needsBrowser, type Page } from './support/browser.ts';
import { failure, PASSWORD } from './support/fake-api.ts';
import { addressOf, appears, button, Harness, textOf, until, vanishes } from './support/harness.ts';
import { manyApplications } from './support/samples.ts';

const nameLink = (page: Page, name: string): Locator => page.getByRole('link', { name, exact: true });

/** Fills in the login. */
async function logIn(page: Page, password: string): Promise<void> {
  await page.getByLabel('User name').fill('admin');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.keyboard.press('Enter');
}

describe('user interface in a browser', needsBrowser, () => {
  const harness = new Harness('/tools/argocd/');
  const { api } = harness;
  const root = '/tools/argocd';
  before(() => harness.start());
  after(() => harness.close());
  afterEach(async () => {
    await harness.closePages();
    api.reset();
    assert.deepEqual(harness.errors.splice(0), []);
  });

  describe('session', () => {
    it('asks for a login and returns to the page that was wanted', async () => {
      const page = await harness.open('applications/ui-argocd/ui-guestbook?view=list', { isStranger: true });
      await page.waitForURL(/\/login\?return_url=/);
      await logIn(page, 'wrong');
      await appears(page.getByText('The user name or the password is wrong.'));
      await logIn(page, PASSWORD);
      await appears(page.getByRole('heading', { name: 'ui-guestbook' }));
      assert.equal(addressOf(page), `${root}/applications/ui-argocd/ui-guestbook?view=list`);
      const kept = await page.evaluate<string>(
        'JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie])',
      );
      assert.doesNotMatch(kept, /correct horse|session-1/);
      for (const { query } of api.requests) assert.doesNotMatch(String(query), /correct|session-1/);
    });

    it('does not follow return addresses of other sites', async () => {
      const page = await harness.open('login?return_url=https%3A%2F%2Fevil.example.com%2F', {
        isStranger: true,
      });
      await logIn(page, PASSWORD);
      await appears(page.getByRole('heading', { name: 'Applications' }));
      assert.ok(page.url().startsWith(harness.site.url));
    });

    it('leads to the identity provider', async () => {
      api.change<object>('/v1/settings', (settings) => ({
        ...settings,
        oidcConfig: { name: 'Example', issuer: 'https://login.example.com', clientID: 'argo-cd' },
        userLoginsDisabled: true,
      }));
      const page = await harness.open('applications?sync=OutOfSync', { isStranger: true });
      const link = page.getByRole('link', { name: 'Continue with Example' });
      const wanted = encodeURIComponent(`${harness.site.url}applications?sync=OutOfSync`);
      assert.equal(await link.getAttribute('href'), `${root}/auth/login?return_url=${wanted}`);
      assert.equal(await page.getByLabel('User name').count(), 0);
    });

    it('asks again when the session has ended', async () => {
      const page = await harness.open('settings/projects');
      await appears(page.getByRole('link', { name: 'storefront' }));
      api.session = 'session-2';
      await page.getByRole('link', { name: 'storefront' }).click();
      await page.waitForURL(/\/login\?return_url=.*settings%2Fprojects%2Fstorefront/);
      await logIn(page, PASSWORD);
      await appears(page.getByRole('heading', { name: 'storefront' }));
    });

    it('logs out through the server', async () => {
      const page = await harness.open('applications');
      await button(page, /^User: admin/).click();
      await page.getByRole('menuitem', { name: 'Log out' }).click();
      await until(() => api.seen('GET', /^\/auth\/logout$/).length === 1, 'the server has logged out');
    });
  });

  describe('frame', () => {
    it('tells when the connection is lost, and catches up', async () => {
      const page = await harness.open('applications');
      await appears(nameLink(page, 'ui-worker'));
      harness.site.isOnline = false;
      api.breakStreams();
      await appears(textOf(page, /connection to the server is lost/));
      await appears(nameLink(page, 'ui-worker'));
      const worker = api.application('ui-worker');
      api.put({ ...worker, metadata: { ...worker.metadata, name: 'ui-newcomer' } });
      harness.site.isOnline = true;
      await appears(nameLink(page, 'ui-newcomer'));
      await vanishes(textOf(page, /connection to the server is lost/));
    });

    it('tells why the server refuses a list, and tries again', async () => {
      api.handle('GET', /^\/v1\/applications$/, () => failure(500, 13, 'the cache has not synced yet'));
      const page = await harness.open('applications');
      await appears(textOf(page, /The server reports: the cache has not synced yet/));
      assert.equal(await textOf(page, /connection to the server is lost/).count(), 0);
      api.reset();
      await appears(nameLink(page, 'ui-worker'));
    });

    it('offers another attempt when the server does not answer at first', async () => {
      harness.site.isOnline = false;
      const page = await harness.open('applications');
      await appears(textOf(page, 'Argo CD cannot be reached'));
      harness.site.isOnline = true;
      await button(page, 'Try again').click();
      await appears(nameLink(page, 'ui-worker'));
    });

    it('shows the banner and loads the styles of the administrator', async () => {
      api.change<object>('/v1/settings', (settings) => ({
        ...settings,
        uiBannerContent: '<b>Maintenance</b> on Sunday',
        uiBannerURL: 'javascript:alert(1)',
        uiCssURL: './custom/company.css',
      }));
      const page = await harness.open('applications');
      const banner = page.locator('aside.banner');
      await appears(banner.getByText('<b>Maintenance</b> on Sunday'));
      assert.equal(await banner.getByRole('link').count(), 0);
      const styles = 'link[href="./custom/company.css"]';
      assert.equal(await page.locator(styles).count(), 1);
      await button(banner, 'Do not show again').click();
      await page.goto(page.url());
      await appears(nameLink(page, 'ui-worker'));
      assert.equal(await banner.count(), 0);
    });

    it('switches between light and dark', async () => {
      const page = await harness.open('applications', { colorScheme: 'light' });
      const background = (): Promise<string> =>
        page.evaluate('getComputedStyle(document.documentElement).backgroundColor');
      const light = await background();
      await button(page, 'Theme').click();
      await page
        .getByRole('menuitem', { name: 'Dark theme' })
        .or(page.locator('[role=menuitemradio]').getByText('Dark theme'))
        .first()
        .click();
      const dark = await background();
      assert.notEqual(dark, light);
      await page.goto(page.url());
      assert.equal(await background(), dark);
    });
  });

  describe('applications', () => {
    it('shows changes as they happen', async () => {
      const page = await harness.open('applications');
      const row = page.getByRole('row').getByText('ui-worker');
      await appears(row);
      await until(() => api.openStreams(/^\/v1\/stream\/applications$/) === 1, 'the list is followed');
      const worker = api.application('ui-worker');
      api.update({ ...worker, status: { ...worker.status, health: { status: 'Degraded' } } });
      await appears(
        page.locator('[role=row]:has-text("ui-worker"), tr:has-text("ui-worker")').getByText('Degraded'),
      );
      api.update({ ...worker, metadata: { ...worker.metadata, name: 'ui-second' } }, 'ADDED');
      await appears(nameLink(page, 'ui-second'));
      api.update(worker, 'DELETED');
      await vanishes(nameLink(page, 'ui-worker'));
      assert.equal(api.seen('GET', /^\/v1\/applications$/).length, 1);
    });

    it('keeps search and filters in the address', async () => {
      const page = await harness.open('applications?labels=team%3Djobs');
      await appears(nameLink(page, 'ui-worker'));
      assert.equal(await nameLink(page, 'ui-guestbook').count(), 0);
      await page.keyboard.press('/');
      await page.keyboard.type('worker');
      await page.waitForURL(/labels=team%3Djobs&search=worker|search=worker&labels=team%3Djobs/);
      await vanishes(nameLink(page, 'ui-broken'));
      await nameLink(page, 'ui-worker').click();
      await appears(page.getByRole('heading', { name: 'ui-worker' }));
      await page.goBack();
      await appears(nameLink(page, 'ui-worker'));
      assert.equal(await nameLink(page, 'ui-broken').count(), 0);
      assert.equal(await page.getByRole('searchbox', { name: 'Search applications' }).inputValue(), 'worker');
    });

    it('copes with 5,000 applications', async () => {
      api.applications.clear();
      for (const application of manyApplications(5000)) api.put(application);
      const page = await harness.open('applications');
      await appears(page.getByRole('heading').getByText('5000'));
      assert.ok((await page.evaluate<number>('document.querySelectorAll("*").length')) < 3000);
      const [first] = api.applications.values();
      assert.ok(first);
      const name = first.metadata.name ?? '';
      const started = performance.now();
      await page.getByRole('searchbox', { name: 'Search applications' }).fill(name);
      await appears(page.getByRole('heading').getByText('1 of 5000'));
      // Generous, because the machine may be busy. It takes about 200 ms, of which 120 are the pause after typing.
      assert.ok(performance.now() - started < 3000);
      const longest = await page.evaluate<number>(`new Promise((resolve) => {
        let longest = 0, last = performance.now(), frames = 0;
        const field = document.querySelector('.results');
        const step = (now) => {
          longest = Math.max(longest, now - last); last = now;
          window.scrollBy(0, 900);
          if (++frames < 40) requestAnimationFrame(step); else resolve(longest);
        };
        requestAnimationFrame(step);
      })`);
      assert.ok(longest < 1000, `a frame took ${longest} ms`);
    });

    it('starts a sync of several applications and says what went wrong', async () => {
      const page = await harness.open('applications?search=ui-region');
      await page.getByRole('checkbox', { name: 'Select all shown applications' }).check();
      await button(page.getByRole('region', { name: 'Selected applications' }), 'Sync').click();
      const dialog = page.getByRole('dialog');
      await dialog
        .getByRole('checkbox', { name: /^Prune/ })
        .first()
        .check();
      api.handle('POST', /ui-region-south\/sync$/, () =>
        failure(400, 9, 'another operation is already in progress'),
      );
      await button(dialog, /^Sync/).click();
      await appears(dialog.getByText('another operation is already in progress'));
      const requests = api.seen('POST', /\/sync$/);
      assert.deepEqual(requests.map(({ path }) => path).sort(), [
        '/v1/applications/ui-region-north/sync',
        '/v1/applications/ui-region-south/sync',
        '/v1/applications/ui-region-west/sync',
      ]);
      const { prune, appNamespace } = api.lastBody<SyncRequest>('POST', /\/sync$/);
      assert.deepEqual([prune, appNamespace], [true, 'ui-argocd']);
    });

    it('creates an application by form and by YAML', async () => {
      const page = await harness.open('applications?new=true');
      const dialog = page.getByRole('dialog');
      const field = (name: string): Locator =>
        dialog
          .getByRole('combobox', { name, exact: true })
          .or(dialog.getByRole('textbox', { name, exact: true }))
          .first();
      await button(dialog, 'Create').click();
      assert.equal(api.seen('POST', /applications/).length, 0);
      await field('Name').fill('ui-fresh');
      await field('Project').fill('default');
      await field('Repository').fill('https://git.example.com/apps.git');
      await field('Path').fill('guestbook');
      await field('Namespace').fill('ui-fresh');
      await dialog.getByRole('radio', { name: 'YAML' }).check();
      const editor = dialog.getByRole('textbox').first();
      const written = await editor.inputValue();
      assert.match(written, /name: ui-fresh/);
      await editor.fill(written.replace('path: guestbook', 'path: worker'));
      await button(dialog, 'Create').click();
      await appears(page.getByRole('heading', { name: 'ui-fresh' }));
      const { metadata, spec } = api.lastBody<Application>('POST', /^\/v1\/applications$/);
      assert.equal(metadata.name, 'ui-fresh');
      assert.equal(spec.source?.path, 'worker');
      assert.equal(spec.destination.namespace, 'ui-fresh');
    });
  });
});
