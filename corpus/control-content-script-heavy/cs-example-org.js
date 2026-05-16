import { savePrefs, log } from './common.js';

log('example.org content script loaded');
savePrefs({ theme: 'dark' });
