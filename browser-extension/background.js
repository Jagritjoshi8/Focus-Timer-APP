// Reports the active tab of the last focused window to the Focus Timer activity tracker.
// Sends on tab switch, page load/title change, window focus change, and every 30 s.
const TRACKER_URL = "http://127.0.0.1:4001/browser";

async function report() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await fetch(TRACKER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: tab?.url || "", title: tab?.title || "" }),
    });
  } catch {
    // Tracker is not running; the next event or heartbeat will try again.
  }
}

chrome.tabs.onActivated.addListener(report);
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (tab.active && (change.url || change.title || change.status === "complete")) report();
});
chrome.windows.onFocusChanged.addListener(report);
chrome.runtime.onStartup.addListener(report);
chrome.runtime.onInstalled.addListener(report);

chrome.alarms.create("heartbeat", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "heartbeat") report();
});
