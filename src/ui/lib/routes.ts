/** The addresses of the views. They are those of the original, so that links in chats and notifications keep working. */

/** The parts of the settings. */
export const SETTINGS_SECTIONS = [
  'projects',
  'repos',
  'clusters',
  'certs',
  'gpgkeys',
  'accounts',
  'appearance',
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** One view of the program. */
export type Route =
  | { readonly view: 'login' }
  | { readonly view: 'applications' }
  | { readonly view: 'application'; readonly namespace: string | undefined; readonly name: string }
  | { readonly view: 'application-sets' }
  | { readonly view: 'application-set'; readonly namespace: string | undefined; readonly name: string }
  | { readonly view: 'resources' }
  | {
      readonly view: 'settings';
      readonly section: SettingsSection | undefined;
      readonly item: string | undefined;
    }
  | { readonly view: 'user' }
  | { readonly view: 'not-found' };

const isSection = (text: string): text is SettingsSection =>
  SETTINGS_SECTIONS.some((section) => section === text);

/** The segments of a path, unescaped. Undefined when an escape is broken. */
function segmentsOf(pathname: string): string[] | undefined {
  try {
    return pathname
      .split('/')
      .filter((segment) => segment !== '')
      .map(decodeURIComponent);
  } catch {
    return undefined;
  }
}

/** Finds the view for a path below the base of the program. */
export function matchRoute(pathname: string): Route {
  const [first, second, third, ...rest] = segmentsOf(pathname) ?? ['?'];
  const tooLong = rest.length > 0;
  if (first === undefined) return { view: 'applications' };
  if ((first === 'applications' || first === 'applicationsets') && !tooLong) {
    const isSet = first === 'applicationsets';
    if (second === undefined) return { view: isSet ? 'application-sets' : 'applications' };
    const [namespace, name] = third === undefined ? [undefined, second] : [second, third];
    return { view: isSet ? 'application-set' : 'application', namespace, name };
  }
  if (first === 'settings' && !tooLong) {
    if (second === undefined) return { view: 'settings', section: undefined, item: undefined };
    if (isSection(second)) return { view: 'settings', section: second, item: third };
  }
  if (second === undefined) {
    if (first === 'login') return { view: 'login' };
    if (first === 'resources') return { view: 'resources' };
    if (first === 'user-info') return { view: 'user' };
  }
  return { view: 'not-found' };
}

const PATHS = {
  login: 'login',
  applications: 'applications',
  application: 'applications',
  'application-sets': 'applicationsets',
  'application-set': 'applicationsets',
  resources: 'resources',
  settings: 'settings',
  user: 'user-info',
  'not-found': '',
} as const;

/** The path of a view, without a slash in front, so that it is relative to the base of the document. */
export function pathOf(route: Route): string {
  const segments: (string | undefined)[] = [PATHS[route.view]];
  if (route.view === 'application' || route.view === 'application-set')
    segments.push(route.namespace, route.name);
  if (route.view === 'settings') segments.push(route.section, route.item);
  return segments
    .filter((segment) => segment !== undefined)
    .map(encodeURIComponent)
    .join('/');
}

/**
 * Where to go after a login: the path below the base. Only addresses of this program are accepted, since anyone can
 * write a link to the login page.
 */
export function returnPath(returnUrl: string | null, origin: string, base: string): string {
  const home = 'applications';
  if (!returnUrl) return home;
  let url: URL;
  try {
    url = new URL(returnUrl, `${origin}${base}`);
  } catch {
    return home;
  }
  if (url.origin !== origin || !`${url.pathname}/`.startsWith(base)) return home;
  const target = url.pathname.slice(base.length) + url.search;
  return target === '' || matchRoute(url.pathname.slice(base.length)).view === 'login' ? home : target;
}
