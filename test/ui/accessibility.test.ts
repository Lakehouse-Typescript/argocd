/** Looks at every view for problems that keep people from using it: names, structure, contrast, sizes and focus. */
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { needsBrowser, type Page } from './support/browser.ts';
import { appears, button, Harness, textOf } from './support/harness.ts';

const GUESTBOOK = 'applications/ui-argocd/ui-guestbook';
const CONFIG = encodeURIComponent('/ConfigMap/ui-guestbook/guestbook-settings/0');

/** Addresses of all views, and a text that is there when they are complete. */
const VIEWS: Readonly<Record<string, string | RegExp>> = {
  applications: 'ui-worker',
  'applications?search=nothing-like-this': 'Nothing fits these filters',
  'applications?new=true': 'Automated sync',
  [GUESTBOOK]: 'guestbook-web',
  [`${GUESTBOOK}?deploy=all`]: 'Prune',
  [`${GUESTBOOK}?operation=true`]: 'Started by',
  [`${GUESTBOOK}?delete=true`]: 'Delete everything',
  [`${GUESTBOOK}?node=${CONFIG}`]: 'docs.example.com',
  [`${GUESTBOOK}?node=${CONFIG}&tab=manifest`]: 'kind: ConfigMap',
  [`${GUESTBOOK}?node=${CONFIG}&tab=diff`]: 'welcome',
  [`${GUESTBOOK}?page=changes`]: 'welcome',
  [`${GUESTBOOK}?page=history`]: /^Roll back/,
  [`${GUESTBOOK}?page=events`]: 'OperationCompleted',
  [`${GUESTBOOK}?page=configuration`]: 'Repository',
  'applications/ui-argocd/ui-broken': 'broken',
  'applications/ui-argocd/nobody': 'There is no application nobody here',
  applicationsets: 'regions',
  'applicationsets/ui-argocd/regions': 'ui-region-north',
  settings: 'Projects',
  'settings/projects': 'storefront',
  'settings/projects/storefront': 'Repositories',
  'settings/projects/storefront?tab=roles': 'deployer',
  'settings/projects/storefront?tab=windows': 'New sync window',
  'settings/repos': 'git.example.com',
  'settings/clusters': 'k3s',
  'settings/certs': 'git.example.com',
  'settings/gpgkeys': 'GnuPG',
  'settings/accounts': 'alice',
  'settings/accounts/alice': 'pipeline',
  'settings/appearance': 'Theme',
  'user-info': 'admin',
  'nothing/here': 'There is nothing at this address',
};

/** Elements that must have a name. Their lines end after the role when they have none. */
const NAMELESS =
  /^\s*- '?(?:button|link|checkbox|radio|textbox|searchbox|combobox|spinbutton|tab|menuitem|dialog|complementary|navigation|img|table)(?: \[[^\]]*\])*:?(?: |$)(?!")/;

describe('accessibility', needsBrowser, () => {
  const harness = new Harness();
  let checks = '';
  before(async () => {
    await harness.start();
    const { outputFiles } = await build({
      entryPoints: [fileURLToPath(new URL('support/page-checks.tsx', import.meta.url))],
      bundle: true,
      format: 'iife',
      write: false,
    });
    checks = outputFiles[0]?.text ?? '';
  });
  after(() => harness.close());
  afterEach(() => harness.closePages());

  const run = (page: Page, ...names: string[]): Promise<string[]> =>
    page.evaluate(`[${names.map((name) => `pageChecks.${name}()`).join(', ')}].flat()`);
  const nameless = async (page: Page): Promise<string[]> =>
    (await page.locator('body').ariaSnapshot())
      .split('\n')
      .filter((line) => NAMELESS.test(line))
      .map((line) => `no name: ${line.trim()}`);

  for (const [path, content] of Object.entries(VIEWS))
    it(`finds nothing wrong in ${path}`, async () => {
      const page = await harness.open(path, { colorScheme: 'light' });
      await appears(textOf(page, content));
      await page.evaluate(checks);
      const problems: Record<string, string[]> = {
        desktop: [...(await nameless(page)), ...(await run(page, 'structure', 'contrast', 'sizes', 'width'))],
      };
      await page.emulateMedia({ colorScheme: 'dark' });
      problems.dark = await run(page, 'contrast');
      await page.setViewportSize({ width: 360, height: 740 });
      await page.evaluate('new Promise((resolve) => setTimeout(resolve, 50))');
      problems.phone = [
        ...(await nameless(page)),
        ...(await run(page, 'structure', 'contrast', 'sizes', 'width')),
      ];
      assert.deepEqual(problems, { desktop: [], dark: [], phone: [] });
    });

  it('keeps long names inside of the page', async () => {
    const long = 'a-long-name-that-somebody-has-generated-from-a-branch-and-a-region'.repeat(3);
    const current = harness.api.application('ui-guestbook');
    harness.api.put({
      ...current,
      metadata: { ...current.metadata, name: long, labels: { [long]: long } },
      spec: {
        ...current.spec,
        project: long,
        source: { repoURL: `https://git.example.com/${long}`, path: long },
      },
      status: { ...current.status, conditions: [{ type: 'ComparisonError', message: long }] },
    });
    for (const path of ['applications?search=generated', `applications/ui-argocd/${long}`]) {
      const page = await harness.open(path, { isPhone: true });
      await appears(page.getByRole('link', { name: long }).or(page.getByRole('heading', { name: long })));
      await page.evaluate(checks);
      assert.deepEqual(await run(page, 'width'), []);
    }
    harness.api.reset();
  });

  it('finds nothing wrong in the login', async () => {
    const page = await harness.open('login', { isStranger: true, colorScheme: 'light' });
    await button(page, 'Log in').click();
    await page.evaluate(checks);
    assert.deepEqual(
      [...(await nameless(page)), ...(await run(page, 'structure', 'contrast', 'sizes', 'width'))],
      [],
    );
  });

  it('leads the keyboard through a page', async () => {
    const page = await harness.open(GUESTBOOK);
    await appears(button(page, /^Deployment, guestbook-web/));
    await page.evaluate(checks);
    const stops: string[] = [];
    const problems: string[] = [];
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      stops.push(await page.evaluate<string>('pageChecks.focused()'));
      problems.push(...(await run(page, 'focus')));
    }
    assert.deepEqual(problems, []);
    const positions = ['Skip to the content', 'Applications', 'admin', 'Sync', 'Changes', 'Kind'].map(
      (name) => stops.findIndex((stop) => stop.endsWith(`"${name}"`) || stop.includes(`"${name}`)),
    );
    assert.deepEqual(
      positions,
      positions.toSorted((a, b) => a - b),
    );
    assert.equal(positions[0], 0);
  });

  it('keeps the focus in a dialog and gives it back', async () => {
    const page = await harness.open(GUESTBOOK);
    await button(page, 'Sync').first().press('Enter');
    await appears(page.getByRole('dialog'));
    await page.evaluate(checks);
    const inside =
      'document.activeElement === document.body || document.activeElement.closest("dialog") !== null';
    for (let i = 0; i < 30; i++) {
      assert.ok(await page.evaluate<boolean>(inside));
      await page.keyboard.press('Tab');
      assert.deepEqual(await run(page, 'focus'), []);
    }
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.match(await page.evaluate<string>('pageChecks.focused()'), /"Sync"/);
  });

  it('gives the focus back when a panel closes', async () => {
    for (const isPhone of [false, true]) {
      const page = await harness.open(GUESTBOOK, { isPhone });
      await page.getByRole('radio', { name: 'List' }).check();
      const link = page
        .getByRole('link', { name: 'guestbook-settings' })
        .or(button(page, 'guestbook-settings'))
        .first();
      await link.press('Enter');
      const panel = page.getByRole('complementary', { name: 'ConfigMap guestbook-settings' });
      await panel.getByRole('tab', { name: 'Manifest' }).click();
      await page.evaluate(checks);
      if (isPhone)
        for (let i = 0; i < 25; i++) {
          await page.keyboard.press('Tab');
          assert.deepEqual(await run(page, 'focus'), []);
          assert.ok(
            await page.evaluate<boolean>(
              'document.activeElement === document.body || document.activeElement.closest(".panel") !== null',
            ),
          );
        }
      await button(panel, 'Close the panel').press('Enter');
      await page.evaluate('new Promise((resolve) => setTimeout(resolve, 100))');
      assert.match(await page.evaluate<string>('pageChecks.focused()'), /guestbook-settings/);
    }
  });

  it('opens and leaves menus with the keyboard', async () => {
    const page = await harness.open(GUESTBOOK);
    await button(page, 'More actions').press('ArrowDown');
    await appears(page.getByRole('menuitem', { name: 'Edit configuration' }));
    await page.evaluate(checks);
    await page.keyboard.press('ArrowUp');
    assert.match(await page.evaluate<string>('pageChecks.focused()'), /Delete/);
    assert.deepEqual(await run(page, 'focus', 'contrast'), []);
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('menuitem').count(), 0);
  });
});
