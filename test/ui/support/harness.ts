/** Opens the built user interface in a browser, in front of an API server. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildUi } from '../../../scripts/build-ui.ts';
import {
  type Browser,
  type BrowserContextOptions,
  type Locator,
  launchBrowser,
  type Page,
} from './browser.ts';
import { FakeApi } from './fake-api.ts';
import { type Site, startSite } from './site.ts';

/** How a page is opened. */
export interface OpenOptions extends BrowserContextOptions {
  /** Whether nobody is logged in. */
  isStranger?: boolean;
  isPhone?: boolean;
}

/** A browser with the user interface. */
export class Harness {
  readonly api = new FakeApi();
  /** Errors of scripts in the pages that were opened. Tests expect none. */
  readonly errors: string[] = [];
  readonly #directory = mkdtempSync(join(tmpdir(), 'argocd-ui-'));
  readonly #base: string;
  #site: Site | undefined;
  #browser: Browser | undefined;
  #closers: (() => Promise<void>)[] = [];

  constructor(base = '/') {
    this.#base = base;
  }

  get site(): Site {
    if (!this.#site) throw new Error('the harness was not started');
    return this.#site;
  }

  /** Starts everything. The fake API server is used unless the address of another one is given. */
  async start(backend?: string): Promise<void> {
    await Promise.all([this.api.start(), buildUi(this.#directory)]);
    this.#site = await startSite(this.#directory, backend ?? this.api.url, this.#base);
    this.#browser = await launchBrowser();
  }

  async close(): Promise<void> {
    await this.closePages();
    await this.#browser?.close();
    await this.#site?.close();
    await this.api.close();
    rmSync(this.#directory, { recursive: true, force: true });
  }

  async closePages(): Promise<void> {
    await Promise.all(this.#closers.splice(0).map((close) => close()));
  }

  /** Opens a path in a new browser session. */
  async open(
    path: string,
    { isStranger = false, isPhone = false, ...options }: OpenOptions = {},
  ): Promise<Page> {
    if (!this.#browser) throw new Error('the harness was not started');
    const context = await this.#browser.newContext({
      viewport: isPhone ? { width: 390, height: 800 } : { width: 1360, height: 850 },
      reducedMotion: 'reduce',
      ...(isPhone ? { isMobile: true, hasTouch: true } : {}),
      ...options,
    });
    this.#closers.push(() => context.close());
    if (!isStranger)
      await context.addCookies([
        { name: 'argocd.token', value: this.api.session, url: this.site.url, httpOnly: true },
      ]);
    context.setDefaultTimeout(5000);
    const page = await context.newPage();
    page.on('pageerror', (error) => this.errors.push(error.message));
    page.on('console', (message) => {
      // The browser reports refused requests itself. Tests that cause them check what the page says.
      if (message.type() === 'error' && !message.text().startsWith('Failed to load resource'))
        this.errors.push(message.text());
    });
    await page.goto(this.site.url + path);
    return page;
  }
}

/** A button by its whole name, or by a part of it when the name is an expression. */
export const button = (place: Locator, name: string | RegExp): Locator =>
  place.getByRole('button', { name, exact: typeof name === 'string' });

/** The first place that shows a text. */
export const textOf = (place: Locator, content: string | RegExp): Locator => place.getByText(content).first();

export const appears = (locator: Locator): Promise<void> => locator.first().waitFor({ timeout: 5000 });
export const vanishes = (locator: Locator): Promise<void> =>
  locator.first().waitFor({ state: 'hidden', timeout: 5000 });

/** Path and parameters that the page shows. */
export function addressOf(page: Page): string {
  const { pathname, search } = new URL(page.url());
  return pathname + search;
}

/** Waits until something is true, for what is not visible in the page. */
export async function until(is: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await is()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`waited in vain until ${what}`);
}
