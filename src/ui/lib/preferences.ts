/** What a person has chosen for this browser. Nothing secret is ever stored. */
import { isObject, own } from '../../json/index.ts';

export const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

/** Choices that outlive a visit. */
export interface Preferences {
  theme: Theme;
  /** Whether the navigation shows only icons. */
  isNavigationNarrow: boolean;
  applicationView: 'table' | 'tiles';
  /** `auto` is a tree where there is room for one, and a list on phones. */
  resourceView: 'auto' | 'tree' | 'list';
  diffLayout: 'inline' | 'split';
  /** Whether a diff leaves out what has not changed. */
  isDiffCompact: boolean;
  hasManagedFields: boolean;
  areLogsWrapped: boolean;
  hasLogTimes: boolean;
  /** Applications that the person has marked, as `namespace/name`. */
  favorites: readonly string[];
  /** The text of the last banner that was closed for good. */
  closedBanner: string;
}

export const DEFAULT_PREFERENCES: Preferences = {
  theme: 'system',
  isNavigationNarrow: false,
  applicationView: 'table',
  resourceView: 'auto',
  diffLayout: 'inline',
  isDiffCompact: true,
  hasManagedFields: false,
  areLogsWrapped: true,
  hasLogTimes: false,
  favorites: [],
  closedBanner: '',
};

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.find((item) => item === value) ?? fallback;

/** Reads stored choices. Whatever is missing or broken gets its default. */
export function parsePreferences(text: string | null): Preferences {
  let stored: unknown;
  try {
    stored = JSON.parse(text ?? '');
  } catch {
    return DEFAULT_PREFERENCES;
  }
  if (!isObject(stored)) return DEFAULT_PREFERENCES;
  const defaults = DEFAULT_PREFERENCES;
  const flag = (key: keyof Preferences, fallback: boolean): boolean => {
    const value = own(stored, key);
    return typeof value === 'boolean' ? value : fallback;
  };
  const favorites = own(stored, 'favorites');
  const banner = own(stored, 'closedBanner');
  return {
    theme: oneOf(own(stored, 'theme'), THEMES, defaults.theme),
    isNavigationNarrow: flag('isNavigationNarrow', defaults.isNavigationNarrow),
    applicationView: oneOf(own(stored, 'applicationView'), ['table', 'tiles'], defaults.applicationView),
    resourceView: oneOf(own(stored, 'resourceView'), ['auto', 'tree', 'list'], defaults.resourceView),
    diffLayout: oneOf(own(stored, 'diffLayout'), ['inline', 'split'], defaults.diffLayout),
    isDiffCompact: flag('isDiffCompact', defaults.isDiffCompact),
    hasManagedFields: flag('hasManagedFields', defaults.hasManagedFields),
    areLogsWrapped: flag('areLogsWrapped', defaults.areLogsWrapped),
    hasLogTimes: flag('hasLogTimes', defaults.hasLogTimes),
    favorites: Array.isArray(favorites) ? favorites.filter((item) => typeof item === 'string') : [],
    closedBanner: typeof banner === 'string' ? banner : '',
  };
}
