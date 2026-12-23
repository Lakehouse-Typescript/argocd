/** The view of one application and the settings in a real browser, in front of a fake API server. */
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import type { Application, ApplicationTree, AppProject } from '../../src/api/types.ts';
import type { SyncRequest } from '../../src/ui/lib/sync-options.ts';
import { type Locator, needsBrowser, type Page } from './support/browser.ts';
import { failure } from './support/fake-api.ts';
import { addressOf, appears, button, Harness, textOf, until, vanishes } from './support/harness.ts';

const GUESTBOOK = 'applications/ui-argocd/ui-guestbook';
const URL_OF_GUESTBOOK = '/v1/applications/ui-guestbook';
const TREE = `${URL_OF_GUESTBOOK}/resource-tree?appNamespace=ui-argocd`;
const WORKER = '/v1/applications/ui-worker';
const DEPLOYMENT = 'apps/Deployment/ui-guestbook/guestbook-web/0';

describe('view of an application in a browser', needsBrowser, () => {
  const harness = new Harness();
  const { api } = harness;
  before(() => harness.start());
  after(() => harness.close());
  afterEach(async () => {
    await harness.closePages();
    api.reset();
    assert.deepEqual(harness.errors.splice(0), []);
  });

  /** The box of a resource in the graph. */
  const box = (page: Page, name: string): Locator => button(page, new RegExp(`^${name}`));
  /** The parameter that opens the pod of the worker. */
  const nodeOfWorker = (): string => {
    const { nodes = [] } = api.recorded<ApplicationTree>(`${WORKER}/resource-tree?appNamespace=ui-argocd`);
    const pod = nodes.find(({ kind, name }) => kind === 'Pod' && name?.startsWith('worker'));
    return encodeURIComponent(`/Pod/ui-worker/${pod?.name}/0`);
  };
  const dialogOf = (page: Page): Locator => page.getByRole('dialog');

  describe('resources', () => {
    it('shows the tree and its changes', async () => {
      const page = await harness.open(GUESTBOOK);
      await appears(box(page, 'Deployment, guestbook-web, Healthy'));
      const tree = api.recorded<ApplicationTree>(TREE);
      const pod = tree.nodes?.find(({ kind }) => kind === 'Pod');
      assert.ok(pod);
      const added = { ...pod, uid: 'another', name: 'guestbook-web-later', health: { status: 'Degraded' } };
      await until(() => api.openStreams(/resource-tree$/) === 1, 'the tree is followed');
      api.send(`/v1/stream${URL_OF_GUESTBOOK.slice(3)}/resource-tree`, {
        ...tree,
        nodes: [...(tree.nodes ?? []), added],
      });
      await appears(box(page, 'Pod, guestbook-web-later, Degraded'));
      await page.getByRole('radio', { name: 'List' }).check();
      await appears(page.getByRole('row', { name: /guestbook-web-later/ }));
      await page.goto(page.url());
      await appears(page.getByRole('row', { name: /guestbook-web/ }));
    });

    it('starts with a tree that fits, if it stays readable', async () => {
      const page = await harness.open(GUESTBOOK);
      const measure = async (width: number): Promise<{ zoom: number; hidden: number }> => {
        await page.setViewportSize({ width, height: 850 });
        await page.goto(page.url());
        await appears(box(page, 'Pod, guestbook-web'));
        return JSON.parse(
          await page.evaluate<string>(`(() => {
            const { scrollWidth, clientWidth } = document.querySelector('.graph-scroller');
            const zoom = Number.parseInt(document.querySelector('.zoom-level').textContent, 10);
            return JSON.stringify({ zoom, hidden: scrollWidth - clientWidth });
          })()`),
        );
      };
      assert.deepEqual(await measure(1900), { zoom: 100, hidden: 0 });
      const { zoom, hidden } = await measure(1360);
      assert.ok(zoom > 75 && zoom < 100, `${zoom} %`);
      assert.ok(hidden <= 1, `${hidden} pixels are hidden`);
      assert.equal((await measure(1000)).zoom, 75);
    });

    it('opens a resource, by mouse, keyboard and address', async () => {
      const page = await harness.open(GUESTBOOK);
      await box(page, 'ConfigMap, guestbook-settings').click();
      const panel = page.getByRole('complementary', { name: 'ConfigMap guestbook-settings' });
      await appears(panel.getByRole('link', { name: 'docs.example.com/guestbook' }));
      await panel.getByRole('tab', { name: 'Summary' }).press('ArrowRight');
      await appears(panel.getByRole('tabpanel').getByText('kind: ConfigMap'));
      assert.match(
        addressOf(page),
        /node=%2FConfigMap%2Fui-guestbook%2Fguestbook-settings%2F0.*tab=manifest/,
      );
      await panel.getByRole('tab', { name: 'Diff' }).click();
      await appears(panel.getByRole('tabpanel').getByText('welcome'));
      await panel.getByRole('tab', { name: 'Diff' }).press('Escape');
      await vanishes(panel);
      const other = await harness.open(`${GUESTBOOK}?node=${encodeURIComponent(DEPLOYMENT)}&tab=events`);
      await appears(
        other.getByRole('complementary', { name: 'Deployment guestbook-web' }).getByText('ScalingReplicaSet'),
      );
    });

    it('follows logs, and stops when nobody looks', async () => {
      const page = await harness.open(`applications/ui-argocd/ui-worker?node=${nodeOfWorker()}&tab=logs`);
      await appears(textOf(page, /request 1 handled/));
      const [request] = api.seen('GET', /\/logs$/);
      assert.equal(request?.query.get('container'), 'worker');
      assert.equal(request?.query.get('follow'), 'true');
      const path = '/v1/applications/ui-worker/logs';
      api.send(path, { content: '<b>bold</b> words', timeStampStr: '2026-12-23T08:10:00Z' });
      await appears(textOf(page, '<b>bold</b> words'));
      await button(page, 'Close the panel').click();
      await until(() => api.openStreams(/\/logs$/) === 0, 'the logs are closed');
    });

    it('opens logs again when the pod has changed', async () => {
      const path = `${WORKER}/resource-tree`;
      const tree = api.recorded<ApplicationTree>(`${path}?appNamespace=ui-argocd`);
      const waiting = { content: 'container is waiting to start: ContainerCreating', last: false };
      const [logs = ''] = api.recordedPaths(/ui-worker\/logs\?.*container=worker/);
      api.change(logs, () => [{ result: waiting }, { result: { last: true } }]);
      const page = await harness.open(`applications/ui-argocd/ui-worker?node=${nodeOfWorker()}&tab=logs`);
      await appears(textOf(page, /waiting to start/));
      await appears(textOf(page, /the log has ended/));
      const nodes = tree.nodes?.map((node) => ({ ...node, resourceVersion: '999999' })) ?? [];
      await until(() => api.openStreams(/resource-tree$/) === 1, 'the tree is followed');
      api.send(`/v1/stream${path.slice(3)}`, { ...tree, nodes });
      await until(() => api.seen('GET', /\/logs$/).length === 2, 'the logs are opened again');
    });

    it('gives up requests when the view goes away', async () => {
      api.stall('GET', /managed-resources$/);
      const page = await harness.open(`${GUESTBOOK}?page=changes`);
      await until(() => api.seen('GET', /managed-resources$/).length > 0, 'the changes are asked for');
      await page.getByRole('link', { name: 'Applications', exact: true }).first().click();
      await appears(page.getByRole('heading', { name: /^Applications/ }));
      await until(
        () => api.seen('GET', /managed-resources$/).every(({ wasAborted }) => wasAborted),
        'they are aborted',
      );
      await until(() => api.openStreams(/resource-tree$/) === 0, 'the tree is closed');
      await until(() => api.openStreams(/^\/v1\/stream\/applications$/) === 1, 'the list is followed');
    });
  });

  describe('changes', () => {
    it('syncs what was chosen', async () => {
      const page = await harness.open(`${GUESTBOOK}?deploy=all`);
      const dialog = dialogOf(page);
      await dialog.getByRole('radio', { name: 'Choose' }).check();
      await button(dialog, 'None').or(button(dialog, 'Choose none')).first().click();
      await dialog.getByRole('checkbox', { name: /guestbook-settings/ }).check();
      await button(dialog, /^Sync/).click();
      await vanishes(dialog);
      const { resources } = api.lastBody<SyncRequest>('POST', /ui-guestbook\/sync$/);
      assert.deepEqual(resources, [
        { group: '', kind: 'ConfigMap', name: 'guestbook-settings', namespace: 'ui-guestbook' },
      ]);
    });

    it('takes back what the server refuses', async () => {
      let refuse = (): void => undefined;
      const refused = new Promise<void>((resolve) => {
        refuse = resolve;
      });
      api.handle('POST', /ui-worker\/sync$/, async () => {
        await refused;
        return failure(403, 7, 'permission denied: applications, sync, default/ui-worker');
      });
      const page = await harness.open('applications?search=ui-worker');
      await page.getByRole('checkbox', { name: 'Select all shown applications' }).check();
      await button(page.getByRole('region', { name: 'Selected applications' }), 'Sync').click();
      await button(dialogOf(page), /^Sync/).click();
      const table = page.getByRole('region', { name: 'Applications', exact: true });
      await appears(table.getByText('Syncing'));
      refuse();
      await appears(dialogOf(page).getByText(/permission denied/));
      await vanishes(table.getByText('Syncing'));
    });

    it('keeps what others have changed in the meantime', async () => {
      const page = await harness.open(`${GUESTBOOK}?page=configuration`);
      await page.getByRole('combobox', { name: 'Revision' }).fill('v1.0.0');
      const current = api.application('ui-guestbook');
      api.put({ ...current, metadata: { ...current.metadata, labels: { team: 'other' } } });
      await button(page, 'Save').click();
      await until(() => api.seen('PUT', /ui-guestbook$/).length === 1, 'it is saved');
      const { metadata, spec } = api.lastBody<Application>('PUT', /ui-guestbook$/);
      assert.deepEqual(metadata.labels, { team: 'other' });
      assert.deepEqual(spec, {
        ...current.spec,
        source: { ...current.spec.source, targetRevision: 'v1.0.0' },
      });
      await vanishes(button(page, 'Save'));
    });

    it('turns automated sync off before a rollback', async () => {
      const current = api.application('ui-guestbook');
      api.put({ ...current, spec: { ...current.spec, syncPolicy: { automated: { prune: true } } } });
      const page = await harness.open(`${GUESTBOOK}?page=history`);
      await button(page, /^Roll back/)
        .last()
        .click();
      await button(dialogOf(page), 'Turn off automated sync and roll back').click();
      await vanishes(dialogOf(page));
      const writes = api.requests.filter(({ verb }) => verb !== 'GET');
      assert.deepEqual(
        writes.map(({ path }) => path),
        [URL_OF_GUESTBOOK, `${URL_OF_GUESTBOOK}/rollback`],
      );
      const { spec } = api.lastBody<Application>('PUT', /ui-guestbook$/);
      assert.deepEqual(spec.syncPolicy, { automated: { prune: true, enabled: false } });
      assert.equal(typeof api.lastBody<{ id: unknown }>('POST', /rollback$/).id, 'number');
    });

    it('deletes only after the name was typed', async () => {
      const page = await harness.open(`${GUESTBOOK}?delete=true`);
      const dialog = dialogOf(page);
      await dialog.getByRole('textbox').fill('ui-guest');
      await dialog.getByRole('textbox').press('Enter');
      assert.equal(api.seen('DELETE', /./).length, 0);
      await dialog.getByRole('combobox').selectOption('background');
      await dialog.getByRole('textbox').fill('ui-guestbook');
      await button(dialog, 'Delete everything').click();
      await appears(page.getByRole('heading', { name: /^Applications/ }));
      const [{ query } = {}] = api.seen('DELETE', /ui-guestbook$/);
      assert.equal(String(query), 'appNamespace=ui-argocd&cascade=true&propagationPolicy=background');
    });
  });

  it('shows what others have written as text, and no dangerous links', async () => {
    const current = api.application('ui-guestbook');
    const attack = '<img src=x onerror="document.title=1">';
    api.put({
      ...current,
      metadata: {
        ...current.metadata,
        annotations: { 'link.argocd.argoproj.io/external-link': 'javascript:alert(1)' },
      },
      spec: { ...current.spec, info: [{ name: attack, value: 'javascript:alert(1)' }] },
      status: {
        ...current.status,
        conditions: [{ type: 'ComparisonError', message: attack }],
        summary: {
          externalURLs: [
            'javascript:alert(1)',
            'https://shop.example.com/',
            `${attack}|https://safe.example.com`,
          ],
        },
      },
    });
    api.change(`${URL_OF_GUESTBOOK}/links?namespace=ui-argocd`, () => ({
      items: [
        { title: attack, url: 'javascript:alert(1)' },
        { title: 'Dashboard', url: 'https://metrics.example.com' },
      ],
    }));
    const page = await harness.open(GUESTBOOK);
    await appears(page.getByText(attack));
    await button(page, 'More actions').click();
    await appears(page.getByRole('menuitem', { name: 'Dashboard' }));
    const addresses = await page.evaluate<string[]>(
      '[...document.links].map((link) => link.getAttribute("href"))',
    );
    assert.deepEqual(
      addresses.filter((address) => address.includes('script:')),
      [],
    );
    assert.equal(await page.locator('img[src=x]').count(), 0);
    await page.goto(`${harness.site.url}applications`);
    await appears(page.getByRole('link', { name: 'ui-guestbook', exact: true }));
    assert.equal(
      await page.evaluate('[...document.links].filter((link) => link.protocol === "javascript:").length'),
      0,
    );
  });

  describe('settings', () => {
    it('sends credentials in the body only, and forgets them', async () => {
      const page = await harness.open('settings/repos?addRepo=true');
      const dialog = dialogOf(page);
      await dialog.getByLabel('Address', { exact: true }).fill('https://git.example.com/private.git');
      await dialog.getByRole('combobox', { name: 'Argo CD logs in with' }).selectOption('password');
      await dialog.getByRole('textbox', { name: 'User name' }).fill('robot');
      await dialog.getByLabel('Password or token').fill('top secret');
      await button(dialog, 'Connect').click();
      await vanishes(dialog);
      const { repo, password } = api.lastBody<{ repo: string; password: string }>('POST', /repositories$/);
      assert.deepEqual([repo, password], ['https://git.example.com/private.git', 'top secret']);
      for (const { path, query } of api.requests) assert.doesNotMatch(`${path}?${query}`, /secret/);
      const kept = await page.evaluate<string>(
        'JSON.stringify([{ ...localStorage }, { ...sessionStorage }]) + location + document.body.innerHTML',
      );
      assert.doesNotMatch(kept, /top secret/);
    });

    it('changes a project', async () => {
      const page = await harness.open('settings/projects/storefront?tab=roles');
      await button(page, 'New role').click();
      await dialogOf(page).getByRole('textbox', { name: 'Name' }).fill('auditor');
      await button(dialogOf(page), 'Save').click();
      await appears(textOf(page, 'auditor'));
      const { project } = api.lastBody<{ project: AppProject }>('PUT', /projects\/storefront$/);
      assert.deepEqual(
        project.spec.roles?.map(({ name }) => name),
        ['deployer', 'auditor'],
      );
      assert.ok(project.metadata.resourceVersion);
    });
  });
});
