/* Cocos 2.4 Runtime Inspector — keep enabled origins injected after navigation/reload. */
(function () {
  'use strict';

  var STORAGE_KEY = 'enabledOrigins';

  function originOfUrl(url) {
    if (!url) return null;
    try {
      var u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:') return null;
      return u.protocol === 'file:' ? 'file://' : u.origin;
    } catch (e) { return null; }
  }

  async function readEnabledOrigins() {
    try {
      var stored = await chrome.storage.local.get(STORAGE_KEY);
      return (stored && stored[STORAGE_KEY]) || {};
    } catch (e) { return {}; }
  }

  async function maybeInject(tabId, tab) {
    var origin = originOfUrl(tab && tab.url);
    if (!origin) return;
    var enabled = await readEnabledOrigins();
    if (!enabled[origin]) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tabId },
        world: 'MAIN',
        files: ['cocos-runtime-stats.js']
      });
    } catch (e) {
      /* The tab may have navigated away, been closed, or be a non-scriptable error page. */
    }
  }

  chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
    if (!changeInfo || changeInfo.status !== 'complete') return;
    maybeInject(tabId, tab);
  });

  chrome.tabs.onReplaced.addListener(function (addedTabId, removedTabId) {
    chrome.tabs.get(addedTabId).then(function (tab) {
      maybeInject(addedTabId, tab);
    }).catch(function () {});
  });
})();
