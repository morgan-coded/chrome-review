chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  if (!tab.url || !tab.url.startsWith('https://api.example.com/')) return;
  fetch('https://api.example.com/ping', { method: 'POST' }).catch(() => {});
});
