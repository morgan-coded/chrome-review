async function installRules() {
  await chrome.declarativeNetRequest.updateDynamicRules({
    addRules: [
      {
        id: 1,
        priority: 1,
        action: { type: 'block' },
        condition: { urlFilter: '||tracker.example.com^', resourceTypes: ['script'] },
      },
    ],
    removeRuleIds: [],
  });
}

chrome.runtime.onInstalled.addListener(installRules);
