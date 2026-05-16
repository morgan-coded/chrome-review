// regression coverage:
// The extension declares <all_urls> host_permissions but the only real
// execution surface is executeScript into tabs matching
// https://example.com/*. The parser must recognize the tabs.query URL
// filter as the injection scope and feed it to host-scope.

chrome.action.onClicked.addListener(function () {
  chrome.tabs.query({ url: 'https://example.com/*' }, function (tabs) {
    if (!tabs || tabs.length === 0) return;
    chrome.scripting.executeScript({
      target: { tabId: tabs[0].id },
      files: ['content.js'],
    });
  });
});
