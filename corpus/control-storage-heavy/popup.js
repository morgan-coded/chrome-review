async function getAll() {
  return await chrome.storage.local.get(null);
}

async function setKey(k, v) {
  await chrome.storage.local.set({ [k]: v });
}

async function removeKey(k) {
  await chrome.storage.local.remove(k);
}

async function clearAll() {
  await chrome.storage.local.clear();
}

chrome.storage.onChanged.addListener((changes, area) => {
  console.log('change', area, changes);
});

document.querySelector('#save').addEventListener('click', async () => {
  await setKey('last-click', Date.now());
  const all = await getAll();
  console.log(all);
});

// Exports silenced to show dead paths also get detected.
export { getAll, setKey, removeKey, clearAll };
