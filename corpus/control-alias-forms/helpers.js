// Helper module — cross-module re-export of chrome.tabs.
// Imported as `tabsFromHelpers` in bg.js to exercise
// ApiUsageDerivation='cross_module'.

export const { tabs: tabsFromHelpers } = chrome;
