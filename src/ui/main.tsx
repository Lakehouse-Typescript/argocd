/** Starts the user interface. */
import { render } from 'preact';
import { App } from './app.tsx';
import { applyTheme, preferences } from './browser.tsx';

applyTheme();
preferences.subscribe(applyTheme);
const root = document.getElementById('app');
if (root) render(<App />, root);
