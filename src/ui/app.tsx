/** The frame around all views: session, navigation, banner and the choice of the view. */
import { Fragment } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { errorMessage, isArgoError } from '../errors.ts';
import type { GetUserInfoResponse, Settings, VersionMessage } from '../rpc/messages.ts';
import {
  api,
  base,
  goToLogin,
  location,
  lostStreams,
  navigate,
  preferences,
  session,
  setPreferences,
} from './browser.tsx';
import { serverPath, useStore } from './hooks.tsx';
import { lazy } from './lazy.tsx';
import { safeUrl } from './lib/links.ts';
import type { Theme } from './lib/preferences.ts';
import { pathOf, type Route } from './lib/routes.ts';
import { Button, ExternalLink, IconButton, Link, Menu, type MenuItem } from './parts/controls.tsx';
import { Empty, LoadError, Loading, Toasts } from './parts/feedback.tsx';
import { Icon, type IconName } from './parts/icon.tsx';
import { ApplicationsView } from './views/applications.tsx';
import { LoginView } from './views/login.tsx';

/** Loads what every view needs. Rejects when the server cannot be reached. */
async function openSession(): Promise<void> {
  const [settings, user, version] = await Promise.all([
    api.get<Settings>('/v1/settings'),
    api.get<GetUserInfoResponse>('/v1/session/userinfo').catch((error: unknown): GetUserInfoResponse => {
      if (isArgoError(error, 'UNAUTHENTICATED')) return { loggedIn: false };
      throw error;
    }),
    api.get<VersionMessage>('/version'),
  ]);
  // Servers without authentication know no user, but tell everybody the versions of their tools.
  const isOpen = Boolean(version.KustomizeVersion || version.HelmVersion);
  // First the address and then the session, so that no view asks for data that it will not get.
  if (!user.loggedIn && !isOpen) goToLogin();
  session.set({ settings, user, version });
}

const ApplicationView = lazy(() =>
  import('./views/application.tsx').then((module) => module.ApplicationView),
);
const ApplicationSetsView = lazy(() =>
  import('./views/application-sets.tsx').then((module) => module.ApplicationSetsView),
);
const ApplicationSetView = lazy(() =>
  import('./views/application-sets.tsx').then((module) => module.ApplicationSetView),
);
const ResourcesView = lazy(() => import('./views/resources.tsx').then((module) => module.ResourcesView));
const SettingsView = lazy(() => import('./views/settings/index.tsx').then((module) => module.SettingsView));
const UserView = lazy(() => import('./views/user.tsx').then((module) => module.UserView));

function View({ route }: { route: Route }) {
  switch (route.view) {
    case 'login':
      return <LoginView />;
    case 'applications':
      return <ApplicationsView />;
    case 'application':
      return <ApplicationView key={pathOf(route)} name={route.name} namespace={route.namespace} />;
    case 'application-sets':
      return <ApplicationSetsView />;
    case 'application-set':
      return <ApplicationSetView key={pathOf(route)} name={route.name} namespace={route.namespace} />;
    case 'resources':
      return <ResourcesView />;
    case 'settings':
      return <SettingsView section={route.section} item={route.item} />;
    case 'user':
      return <UserView />;
    case 'not-found':
      return (
        <Empty
          isPage
          icon="search"
          title="There is nothing at this address"
          actions={
            <Link class="button button-normal" to="applications">
              Go to the applications
            </Link>
          }
        />
      );
  }
}

/** The whole program. */
export function App() {
  const { route } = useStore(location);
  const current = useStore(session);
  const [error, setError] = useState<unknown>();
  const start = (): void => {
    setError(undefined);
    openSession().catch(setError);
  };
  useEffect(start, []);
  useCustomStyles(current?.settings.uiCssURL);
  useFocusOnChange(route.view);
  const isLogin = route.view === 'login';
  let content = <Loading label="Connecting" />;
  if (error !== undefined)
    content = <LoadError error={error} title="Argo CD cannot be reached" onRetry={start} />;
  else if (current)
    content = (
      <Fragment key={current.user.username ?? ''}>
        <View route={route} />
      </Fragment>
    );
  return (
    <>
      {current && <Banner settings={current.settings} position="top" />}
      {isLogin || !current ? (
        <main class="page page-bare">
          {!isLogin && <h1 class="hidden">Argo CD</h1>}
          {content}
        </main>
      ) : (
        <div class="shell">
          <button type="button" class="skip-link" onClick={skipToContent}>
            Skip to the content
          </button>
          <Navigation
            route={route}
            settings={current.settings}
            user={current.user}
            version={current.version}
          />
          <main class="page" id="content" tabIndex={-1}>
            <ConnectionNotice />
            {content}
          </main>
        </div>
      )}
      {current && <Banner settings={current.settings} position="bottom" />}
      <Toasts />
    </>
  );
}

const skipToContent = (): void => document.getElementById('content')?.focus();

/** The style sheet that an administrator has added. */
function useCustomStyles(url: string | undefined): void {
  useEffect(() => {
    if (!url) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = url;
    document.head.append(link);
    return () => link.remove();
  }, [url]);
}

/** Moves the focus to the heading of a new view, so that people who do not see the change hear it. */
function useFocusOnChange(view: string): void {
  const previous = useRef(view);
  useEffect(() => {
    if (previous.current === view) return;
    previous.current = view;
    window.scrollTo(0, 0);
    const heading = document.querySelector<HTMLElement>('main h1');
    (heading ?? document.getElementById('content'))?.focus({ preventScroll: true });
  }, [view]);
}

interface Destination {
  readonly route: Route;
  readonly label: string;
  readonly icon: IconName;
  readonly views: readonly Route['view'][];
}

const DESTINATIONS: readonly Destination[] = [
  {
    route: { view: 'applications' },
    label: 'Applications',
    icon: 'application',
    views: ['applications', 'application'],
  },
  {
    route: { view: 'application-sets' },
    label: 'ApplicationSets',
    icon: 'applicationSet',
    views: ['application-sets', 'application-set'],
  },
  { route: { view: 'resources' }, label: 'Resources', icon: 'resources', views: ['resources'] },
  {
    route: { view: 'settings', section: undefined, item: undefined },
    label: 'Settings',
    icon: 'settings',
    views: ['settings'],
  },
];

const THEME_NAMES: Readonly<Record<Theme, { label: string; icon: IconName }>> = {
  system: { label: 'Theme of the system', icon: 'system' },
  light: { label: 'Light theme', icon: 'sun' },
  dark: { label: 'Dark theme', icon: 'moon' },
};

function Navigation({
  route,
  settings,
  user,
  version,
}: {
  route: Route;
  settings: Settings;
  user: GetUserInfoResponse;
  version: VersionMessage;
}) {
  const { theme, isNavigationNarrow } = useStore(preferences);
  const [isOpen, setOpen] = useState(false);
  // On phones the list covers the page and closes with the choice of a view.
  useEffect(() => setOpen(false), [route]);
  const people: MenuItem[] = user.loggedIn
    ? [
        { label: 'Your account', icon: 'user', onSelect: () => navigateTo({ view: 'user' }) },
        {
          label: 'Log out',
          icon: 'logout',
          onSelect: () => window.location.assign(serverPath('auth/logout')),
        },
      ]
    : [{ label: 'Log in', icon: 'key', onSelect: () => navigateTo({ view: 'login' }) }];
  const themes = (Object.keys(THEME_NAMES) as Theme[]).map(
    (name): MenuItem => ({
      ...THEME_NAMES[name],
      isChecked: name === theme,
      onSelect: () => setPreferences({ theme: name }),
    }),
  );
  const release = (version.Version ?? '').replace(/\+.*$/, '');
  return (
    <header class={`navigation${isNavigationNarrow ? ' is-narrow' : ''}${isOpen ? ' is-open' : ''}`}>
      <div class="brand">
        <Link to="applications" aria-label="Argo CD, start page">
          <img src={`${base}icon.svg`} width={26} height={26} alt="" />
          <span class="nav-text">Argo CD</span>
        </Link>
        <span class="phone-only">
          <IconButton
            label={isOpen ? 'Close the menu' : 'Open the menu'}
            icon={isOpen ? 'close' : 'menu'}
            aria-expanded={isOpen}
            onClick={() => setOpen(!isOpen)}
          />
        </span>
      </div>
      <nav aria-label="Main">
        <ul>
          {DESTINATIONS.filter(
            ({ route: { view } }) => view !== 'resources' || settings.resourceViewEnabled,
          ).map(({ route: target, label, icon, views }) => (
            <li key={label}>
              <Link
                to={pathOf(target)}
                aria-current={views.includes(route.view) ? 'page' : undefined}
                title={isNavigationNarrow ? label : undefined}
              >
                <Icon name={icon} size={18} />
                <span class="nav-text">{label}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <div class="navigation-foot">
        <HelpLinks settings={settings} />
        <Menu
          label={`User: ${user.username || 'anonymous'}`}
          look="quiet"
          icon="user"
          text={<span class="nav-text user-name">{user.username || 'anonymous'}</span>}
          items={people}
        />
        <div class="navigation-tools">
          <Menu label="Theme" look="quiet" icon={THEME_NAMES[theme].icon} items={themes} />
          <span class="wide-only">
            <IconButton
              label={isNavigationNarrow ? 'Widen the navigation' : 'Narrow the navigation'}
              icon="narrow"
              onClick={() => setPreferences({ isNavigationNarrow: !isNavigationNarrow })}
            />
          </span>
          <span class="nav-text version" title={version.Version}>
            {release}
          </span>
        </div>
      </div>
    </header>
  );
}

const navigateTo = (route: Route): void => navigate(pathOf(route));

function HelpLinks({ settings }: { settings: Settings }) {
  const chat = safeUrl(settings.help?.chatUrl);
  if (!chat) return null;
  return (
    <ExternalLink url={chat} class="help-link">
      <span class="nav-text">{settings.help?.chatText || 'Ask for help'}</span>
    </ExternalLink>
  );
}

/** Says that what is shown may be old. */
function ConnectionNotice() {
  const failure = useStore(lostStreams, (streams) => [...streams.values()][0]);
  return (
    <div role="status">
      {failure !== undefined && (
        <p class="connection-notice">
          <Icon name="alert" />{' '}
          <span class="long-text">
            {isArgoError(failure, 'UNAVAILABLE')
              ? 'The connection to the server is lost.'
              : `The server reports: ${errorMessage(failure)}.`}{' '}
            What you see may be out of date. Trying again…
          </span>
        </p>
      )}
    </div>
  );
}

/** The message that an administrator has set. */
function Banner({ settings, position }: { settings: Settings; position: 'top' | 'bottom' }) {
  const [isClosed, setClosed] = useState(false);
  const closedBanner = useStore(preferences, (value) => value.closedBanner);
  const { uiBannerContent: text, uiBannerURL, uiBannerPermanent, uiBannerPosition = 'top' } = settings;
  if (!text || (uiBannerPosition !== 'both' && (uiBannerPosition === 'bottom') !== (position === 'bottom')))
    return null;
  if (!uiBannerPermanent && (isClosed || closedBanner === text)) return null;
  const url = safeUrl(uiBannerURL);
  return (
    <aside class={`banner banner-${position}`} aria-label="Announcement">
      <p>{url ? <ExternalLink url={url}>{text}</ExternalLink> : text}</p>
      {!uiBannerPermanent && (
        <span class="banner-actions">
          <Button onClick={() => setClosed(true)}>Hide for now</Button>
          <Button onClick={() => setPreferences({ closedBanner: text })}>Do not show again</Button>
        </span>
      )}
    </aside>
  );
}
