chrome.alarms.create('heartbeat', { periodInMinutes: 5 });

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'heartbeat') return;
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  chrome.runtime.sendMessage({ type: 'heartbeat', tabs: tabs.map((t) => t.id) });
});

chrome.runtime.onInstalled.addListener(() => {
  console.log('installed');
});
