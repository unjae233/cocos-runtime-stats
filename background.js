/* Cocos Runtime Inspector — auto injection, badge and right-click toggle. */
(function () {
  'use strict';

  var STORAGE_KEY = 'enabledOrigins';
  var MENU_ID = 'cc-inspector-toggle';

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

  function setBadge(tabId, visible) {
    if (tabId == null) return;
    try {
      chrome.action.setBadgeText({ tabId: tabId, text: visible ? 'ON' : '' });
      chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: '#0e7490' });
    } catch (e) {}
  }

  async function readPageState(tabId) {
    try {
      var results = await chrome.scripting.executeScript({
        target: { tabId: tabId }, world: 'MAIN',
        func: function () {
          var s = window.__ccRuntimeStats;
          return s ? { visible: !!s.visible, version: s.version || '' } : null;
        }
      });
      return results && results[0] && results[0].result || null;
    } catch (e) { return null; }
  }

  async function refreshBadge(tabId) {
    var state = await readPageState(tabId);
    setBadge(tabId, !!(state && state.visible));
  }

  async function maybeInject(tabId, tab) {
    var origin = originOfUrl(tab && tab.url);
    if (!origin) { setBadge(tabId, false); return; }
    var enabled = await readEnabledOrigins();
    if (!enabled[origin]) { setBadge(tabId, false); return; }
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tabId }, world: 'MAIN', files: ['cocos-runtime-stats.js']
      });
    } catch (e) {
      /* The tab may have navigated away, been closed, or be a non-scriptable error page. */
    }
    await refreshBadge(tabId);
  }

  chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
    if (!changeInfo || changeInfo.status !== 'complete') return;
    maybeInject(tabId, tab);
  });
  chrome.tabs.onReplaced.addListener(function (addedTabId) {
    refreshBadge(addedTabId);
  });
  chrome.tabs.onActivated.addListener(function (info) {
    refreshBadge(info.tabId);
  });

  function ensureMenu() {
    try {
      chrome.contextMenus.removeAll(function () {
        chrome.contextMenus.create({ id: MENU_ID, title: '开启 / 隐藏 Cocos Runtime Inspector', contexts: ['page'] });
      });
    } catch (e) {}
  }
  chrome.runtime.onInstalled.addListener(ensureMenu);
  chrome.runtime.onStartup.addListener(ensureMenu);
  if (chrome.contextMenus && chrome.contextMenus.onClicked) {
    chrome.contextMenus.onClicked.addListener(async function (info, tab) {
      if (!info || info.menuItemId !== MENU_ID || !tab || tab.id == null) return;
      var current = await readPageState(tab.id);
      try {
        if (!current) {
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', files: ['cocos-runtime-stats.js'] });
        } else {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id }, world: 'MAIN',
            func: function () { var s = window.__ccRuntimeStats; if (s) { if (s.visible) s.hide(); else s.show(); } }
          });
        }
      } catch (e) {}
      await refreshBadge(tab.id);
    });
  }
})();
