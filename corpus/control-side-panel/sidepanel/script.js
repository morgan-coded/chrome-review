// CLI coverage workcorpus fixture: script loaded by the side-panel HTML.
// The HTML walker picks up the <script src="./script.js"> reference
// and feeds this file through the same API-usage analyzer that
// content scripts / background service workers use.

chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
  const tab = tabs[0];
  if (tab) {
    chrome.sidePanel.open({ windowId: tab.windowId });
  }
});
