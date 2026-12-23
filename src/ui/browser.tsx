/**
 * What all views share: the address, the session, preferences, notices and the client for the API.
 *
 * Files that use the document or the window end in `.tsx`, those in `lib` end in `.ts` and run in Node as well.
 */

import { errorMessage } from '../errors.ts';
import type { GetUserInfoResponse, Settings, VersionMessage } from '../rpc/messages.ts';
import type { PageState } from './lib/follow.ts';
import { DEFAULT_PREFERENCES, type Preferences, parsePreferences } from './lib/preferences.ts';
import { ApiClient, isAborted } from './lib/request.ts';
import { matchRoute, pathOf, type Route } from './lib/routes.ts';
import { Store } from './lib/store.ts';

/** The path below which the server serves this program, with slashes at both ends. The server writes it into the page. */
export const base = new URL(document.baseURI).pathname.replace(/[^/]*$/, '');

/** The current address. */
export interface Location {
  readonly route: Route;
  readonly search: URLSearchParams;
}

function readLocation(): Location {
  const { pathname, search } = window.location;
  const isInside = pathname.startsWith(base);
  return {
    route: isInside ? matchRoute(pathname.slice(base.length)) : { view: 'applications' },
    search: new URLSearchParams(search),
  };
}

export const location = new Store<Location>(readLocation());
window.addEventListener('popstate', () => location.set(readLocation()));

/** Goes to a path below the base, such as `applications?sync=OutOfSync`. */
export function navigate(path: string, { replace = false } = {}): void {
  const url = base + path;
  if (replace) window.history.replaceState(null, '', url);
  else window.history.pushState(null, '', url);
  location.set(readLocation());
}

/** Changes parameters of the current address. Undefined removes one. */
export function setParameters(
  changes: Readonly<Record<string, string | undefined>>,
  options: { replace?: boolean } = {},
): void {
  const search = new URLSearchParams(location.value.search);
  for (const [name, value] of Object.entries(changes))
    if (value === undefined) search.delete(name);
    else search.set(name, value);
  replaceSearch(search, options);
}

/** Replaces all parameters of the current address. */
export function replaceSearch(search: URLSearchParams, options: { replace?: boolean } = {}): void {
  const text = search.toString();
  navigate(window.location.pathname.slice(base.length) + (text === '' ? '' : `?${text}`), options);
}

const STORAGE_KEY = 'argocd-ui';

/** Storage can be forbidden; then choices last until the page is closed. */
function readStorage(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export const preferences = new Store<Preferences>(parsePreferences(readStorage()));

export function setPreferences(changes: Partial<Preferences>): void {
  preferences.update((current) => ({ ...current, ...changes }));
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences.value));
  } catch {
    // Nothing to do: see readStorage.
  }
}

/** Shows the theme that was chosen. The system decides when there is no choice. */
export function applyTheme(): void {
  const { theme } = preferences.value;
  if (theme === DEFAULT_PREFERENCES.theme) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

/** What is known about the server and the person. */
export interface Session {
  readonly settings: Settings;
  readonly user: GetUserInfoResponse;
  readonly version: VersionMessage;
}

export const session = new Store<Session | undefined>(undefined);

/** The settings of the server. Views only exist after they were loaded. */
export const settings = (): Settings => session.value?.settings ?? {};

/** The streams that were lost and try to come back, with the reasons. */
export const lostStreams = new Store<ReadonlyMap<symbol, unknown>>(new Map());

/** A message at the edge of the page. */
export interface Toast {
  readonly id: number;
  readonly type: 'success' | 'error';
  readonly title: string;
  readonly detail: string | undefined;
}

export const toasts = new Store<readonly Toast[]>([]);
let lastToast = 0;

const MAX_TOASTS = 4;
const TOAST_TIME = 5000;

export function closeToast(id: number): void {
  toasts.update((current) => current.filter((toast) => toast.id !== id));
}

/** Tells the person that something has worked. */
export function notify(title: string, detail?: string): void {
  const id = ++lastToast;
  toasts.update((current) =>
    [...current, { id, type: 'success' as const, title, detail }].slice(-MAX_TOASTS),
  );
  setTimeout(() => closeToast(id), TOAST_TIME);
}

/** Tells the person that something has failed. The message stays until it is closed. */
export function notifyError(title: string, error: unknown): void {
  if (isAborted(error)) return;
  const id = ++lastToast;
  toasts.update((current) =>
    [...current, { id, type: 'error' as const, title, detail: errorMessage(error) }].slice(-MAX_TOASTS),
  );
}

let isLeaving = false;

/** Whether people log in at an identity provider. */
export const hasSso = ({ dexConfig, oidcConfig }: Settings): boolean =>
  (dexConfig?.connectors?.length ?? 0) > 0 || oidcConfig !== undefined;

/** The address that starts a login at the identity provider and comes back to the current page. */
export const ssoUrl = (returnTo: string): string =>
  `${base}auth/login?return_url=${encodeURIComponent(returnTo)}`;

/** Sends the person to the login and brings them back afterwards. */
export function goToLogin(): void {
  // Several streams notice the end of a session at the same time.
  if (isLeaving || location.value.route.view === 'login') return;
  const here = window.location.href;
  const wasSso =
    session.value !== undefined && hasSso(session.value.settings) && isSsoUser(session.value.user);
  if (wasSso) {
    isLeaving = true;
    window.location.assign(ssoUrl(here));
  } else navigate(`login?return_url=${encodeURIComponent(here)}`, { replace: true });
}

const isSsoUser = ({ iss }: GetUserInfoResponse): boolean => iss !== undefined && iss !== 'argocd';

export const api = new ApiClient({ base, onUnauthenticated: goToLogin });

/** Watches whether anybody looks at the page. */
const HIDDEN_AFTER = 30_000;
let hidden = new AbortController();
let hideTimer: ReturnType<typeof setTimeout> | undefined;
document.addEventListener('visibilitychange', () => {
  clearTimeout(hideTimer);
  if (document.hidden) hideTimer = setTimeout(() => hidden.abort(), HIDDEN_AFTER);
  else if (hidden.signal.aborted) hidden = new AbortController();
});

export const page: PageState = {
  hiddenSignal: () => hidden.signal,
  untilVisible: (signal) =>
    new Promise((resolve) => {
      const check = (): void => {
        if (document.hidden && !signal.aborted) return;
        document.removeEventListener('visibilitychange', check);
        signal.removeEventListener('abort', check);
        resolve();
      };
      document.addEventListener('visibilitychange', check);
      signal.addEventListener('abort', check);
      check();
    }),
};

/** The address of a view with some parameters, relative to the base. */
export function linkTo(route: Route, parameters: Readonly<Record<string, string>> = {}): string {
  const search = new URLSearchParams(parameters).toString();
  return pathOf(route) + (search === '' ? '' : `?${search}`);
}

/** The address of an application. */
export const applicationLink = (
  { name = '', namespace }: { name?: string; namespace?: string },
  parameters?: Readonly<Record<string, string>>,
): string => linkTo({ view: 'application', namespace, name }, parameters);
