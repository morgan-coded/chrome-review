export async function loadPrefs() {
  return await chrome.storage.local.get(['theme', 'lang']);
}

export async function savePrefs(prefs) {
  await chrome.storage.local.set(prefs);
}

export function log(...args) {
  chrome.runtime.sendMessage({ type: 'log', args });
}
