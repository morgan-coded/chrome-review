import { loadPrefs, log } from './common.js';

(async () => {
  const prefs = await loadPrefs();
  log('example.com content script loaded', prefs);
})();
