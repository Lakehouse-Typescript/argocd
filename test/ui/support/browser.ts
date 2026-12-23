/** The parts of Playwright that the tests use. It is no dependency of this project: tests are skipped without it. */
import { createRequire } from 'node:module';

type Role =
  | 'alert'
  | 'button'
  | 'checkbox'
  | 'combobox'
  | 'dialog'
  | 'heading'
  | 'link'
  | 'listitem'
  | 'complementary'
  | 'group'
  | 'main'
  | 'menuitem'
  | 'navigation'
  | 'radio'
  | 'region'
  | 'row'
  | 'searchbox'
  | 'status'
  | 'tab'
  | 'tabpanel'
  | 'textbox';
type Name = { name?: string | RegExp; exact?: boolean };

/** Finds elements, and waits for them when they are used. */
export interface Locator {
  getByRole(role: Role, options?: Name): Locator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
  locator(selector: string): Locator;
  first(): Locator;
  last(): Locator;
  or(other: Locator): Locator;
  click(): Promise<void>;
  check(): Promise<void>;
  uncheck(): Promise<void>;
  fill(text: string): Promise<void>;
  press(key: string): Promise<void>;
  selectOption(value: string): Promise<unknown>;
  waitFor(options?: { state?: 'visible' | 'hidden'; timeout?: number }): Promise<void>;
  count(): Promise<number>;
  innerText(): Promise<string>;
  allInnerTexts(): Promise<string[]>;
  inputValue(): Promise<string>;
  getAttribute(name: string): Promise<string | null>;
  isChecked(): Promise<boolean>;
  /** Roles and names as assistive technology sees them, one element per line. */
  ariaSnapshot(): Promise<string>;
}

/** A tab of the browser. */
export interface Page extends Locator {
  goto(url: string): Promise<unknown>;
  goBack(): Promise<unknown>;
  url(): string;
  /** Runs a script in the page. It is a text, because the types of the browser are unknown here. */
  evaluate<T>(script: string): Promise<T>;
  waitForURL(url: RegExp): Promise<void>;
  screenshot(options: { path: string }): Promise<unknown>;
  emulateMedia(options: { colorScheme: 'light' | 'dark' }): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  keyboard: { press(key: string): Promise<void>; type(text: string): Promise<void> };
  on(event: 'pageerror', listener: (error: Error) => void): void;
  on(event: 'console', listener: (message: { type(): string; text(): string }) => void): void;
  close(): Promise<void>;
}

/** What a visitor has: cookies, storage and the size of the window. */
export interface BrowserContext {
  newPage(): Promise<Page>;
  setDefaultTimeout(milliseconds: number): void;
  addCookies(cookies: { name: string; value: string; url: string; httpOnly?: boolean }[]): Promise<void>;
  cookies(): Promise<{ name: string; value: string; httpOnly: boolean }[]>;
  close(): Promise<void>;
}

export interface BrowserContextOptions {
  viewport?: { width: number; height: number };
  colorScheme?: 'light' | 'dark';
  reducedMotion?: 'reduce';
  hasTouch?: boolean;
  isMobile?: boolean;
}

export interface Browser {
  newContext(options?: BrowserContextOptions): Promise<BrowserContext>;
  close(): Promise<void>;
}

interface Playwright {
  readonly chromium: { launch(): Promise<Browser> };
}

function findPlaywright(): Playwright | undefined {
  // Images for browser tests install it outside of projects.
  for (const place of [import.meta.url, '/opt/node-tools/node_modules/'])
    try {
      return createRequire(place)('playwright') as Playwright;
    } catch {
      // It may be in the next place.
    }
  return undefined;
}

const playwright = findPlaywright();

/** Passed to `describe`: skips the tests when there is no browser. */
export const needsBrowser = { skip: playwright === undefined && 'Playwright is not installed' };

/** Starts Chromium. */
export function launchBrowser(): Promise<Browser> {
  if (!playwright) throw new Error('Playwright is not installed');
  return playwright.chromium.launch();
}
