/** Runs before the page is drawn, so that it does not flash in the wrong theme. */
import { parsePreferences } from './lib/preferences.ts';

try {
  const { theme } = parsePreferences(window.localStorage.getItem('argocd-ui'));
  if (theme !== 'system') document.documentElement.dataset.theme = theme;
} catch {
  // Without storage there is no choice to apply.
}
