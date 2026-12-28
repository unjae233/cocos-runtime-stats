(function () {
  'use strict';

  var CURRENT_VERSION = chrome.runtime.getManifest().version;
  var STORAGE_KEY = 'enabledOrigins';
  var tabId = null;
  var tabOrigin = null;
  var tabUrl = '';
  var pageState = null;
  var autoEnabled = false;
  var enabledOrigins = {};
  var els = {
    dot: document.getElementById('statusDot'),
    engine: document.getElementById('engineLabel'),
    scene: document.getElementById('sceneName'),
    hint: document.getElementById('pageHint'),
    retry: document.getElementById('retryBtn'),
    showBtn: document.getElementById('showBtn'),
    hideBtn: document.getElementById('hideBtn'),
    message: document.getElementById('message'),
    autoLabel: document.getElementById('autoLabel'),
    autoToggle: document.getElementById('autoToggle'),
    diagList: document.getElementById('diagList'),
    diagSummary: document.getElementById('diagSummary'),
    copyDiagBtn: document.getElementById('copyDiagBtn'),
    bindBtn: document.getElementById('bindBtn'),
    allowList: document.getElementById('allowList'),
    allowCount: document.getElementById('allowCount')
  };

  function setMessage(text, cls) {
    els.message.textContent = text || '';
    els.message.className = 'message' + (cls ? ' ' + cls : '');
  }

  function copyText(text, okText) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { setMessage(okText, 'ok'); })
        .catch(function () { fallbackCopy(text, okText); });
    }
    fallbackCopy(text, okText);
  }
  function fallbackCopy(text, okText) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
      setMessage(okText, 'ok');
    } catch (e) { setMessage('复制失败，请手动选择文本复制。', 'err'); }
  }

  // Chrome serializes this function into the page's MAIN world. No popup closures here.
  function getPageStateInPage() {
    var stats = window.__ccRuntimeStats;
    var info;
    try {
      if (stats && stats.getEngineInfo) info = stats.getEngineInfo();
    } catch (e) { /* An older inspector may not expose engine information. */ }

    function probe(cc) {
      if (!cc || !cc.director || typeof cc.director.getScene !== 'function') return;
      var version = cc.ENGINE_VERSION || cc.VERSION || window.CocosEngine;
      info = { hasCC: true, engine: version || (cc.UITransform || cc.director.root ? '3.x' : '2.x') };
      var scene = cc.director.getScene();
      if (scene) info.sceneName = scene.name || '未命名场景';
    }

    // Look up already loaded modules only; never import or start the engine.
    if (!info) {
      var sources = [
        function () { return window.System && window.System.get('cc'); },
        function () { return window.System && window.System.get(window.System.resolve('cc')); },
        function () { return window.cc; },
        function () { return window.cclegacy; },
        function () { return window.legacyCC; }
      ];
      for (var i = 0; i < sources.length; i++) {
        try {
          probe(sources[i]());
        } catch (e) { /* Optional globals and incomplete SystemJS registrations. */ }
        if (info && info.hasCC) break;
      }
    }
    return {
      hasCC: !!(info && info.hasCC),
      sceneName: info && info.sceneName || null,
      engine: info && info.engine || null,
      injected: !!(stats && stats.version),
      visible: !!(stats && stats.visible),
      version: stats && stats.version || null
    };
  }

  async function runInPage(func) {
    var results = await chrome.scripting.executeScript({
      target: { tabId: tabId }, world: 'MAIN', func: func
    });
    return results && results[0] && results[0].result;
  }

  async function refreshState() {
    pageState = await runInPage(getPageStateInPage);
    if (!pageState) throw new Error('未收到页面状态，请重新检测。');
  }

  function originOfUrl(url) {
    try {
      var u = new URL(url);
      if (u.protocol === 'file:') return 'file://';
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    } catch (e) { /* Not a scriptable URL. */ }
    return null;
  }

  async function readEnabledOrigins() {
    var stored = await chrome.storage.local.get(STORAGE_KEY);
    return stored[STORAGE_KEY] || {};
  }

  async function setAutoEnabled(wanted) {
    var enabled = await readEnabledOrigins();
    if (wanted) enabled[tabOrigin] = true;
    else delete enabled[tabOrigin];
    await chrome.storage.local.set({ enabledOrigins: enabled });
    autoEnabled = wanted;
    enabledOrigins = enabled;
  }

  function begin(text) {
    els.retry.disabled = els.showBtn.disabled = els.hideBtn.disabled = els.autoToggle.disabled = true;
    setMessage(text);
  }

  function render() {
    var s = pageState;
    els.retry.disabled = false;
    els.autoToggle.checked = autoEnabled;
    els.autoToggle.disabled = !tabOrigin;
    els.autoLabel.textContent = tabOrigin === 'file://' ? '所有本地文件页面自动开启' : '刷新或再次访问同源页面时自动开启';
    els.autoLabel.title = tabOrigin || '';
    els.engine.textContent = s && s.engine ? 'Creator ' + s.engine : '当前标签页';
    els.hint.className = 'hint';
    els.scene.title = s && s.sceneName || '';
    if (!s) {
      els.dot.className = 'dot error';
      els.scene.textContent = '无法访问当前标签页';
      els.hint.textContent = '请打开游戏预览或 Web 构建页面';
      els.showBtn.disabled = els.hideBtn.disabled = els.autoToggle.disabled = true;
      renderDiagnostics();
      renderAllowList();
      try { if (tabId != null) chrome.action.setBadgeText({ tabId: tabId, text: '' }); } catch (e) {}
      return;
    }
    var outdated = s.injected && s.version !== CURRENT_VERSION;
    els.scene.textContent = s.sceneName ? '场景 · ' + s.sceneName : (s.hasCC ? '引擎已加载，等待场景' : '尚未检测到 Cocos 引擎');
    els.dot.className = 'dot' + (s.visible ? ' active' : (s.hasCC ? ' ready' : ''));
    els.showBtn.disabled = s.visible && !outdated;
    els.hideBtn.disabled = !s.visible;
    if (outdated) {
      els.hint.textContent = '工作台 v' + s.version + '，可更新至 v' + CURRENT_VERSION;
      els.showBtn.textContent = '更新并开启';
    } else if (s.visible) {
      els.hint.textContent = s.hasCC ? '工作台已开启' : '工作台正在等待引擎，加载后可重新检测';
      els.hint.className = 'hint ok';
      els.showBtn.textContent = s.hasCC ? '已开启' : '等待引擎';
    } else if (s.injected) {
      els.hint.textContent = '工作台已隐藏，按 F8 也可恢复';
      els.showBtn.textContent = '显示工作台';
    } else {
      els.hint.textContent = s.hasCC ? '可开启工作台查看节点与属性' : '可提前开启工作台，等待游戏加载';
      els.showBtn.textContent = s.hasCC ? '开启工作台' : '提前开启工作台';
    }
    renderDiagnostics();
    renderAllowList();
    try {
      if (tabId != null) {
        chrome.action.setBadgeText({ tabId: tabId, text: s && s.visible ? 'ON' : '' });
        chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: '#0e7490' });
      }
    } catch (e) {}
  }

  function diagnosticItems() {
    var s = pageState, items = [];
    var page = tabUrl || '';
    try { var u = new URL(tabUrl); page = u.protocol === 'file:' ? '本地文件' : u.host + u.pathname; } catch (e) {}
    if (page) items.push({ status: 'ok', text: '当前页面：' + page });
    if (!s) { items.push({ status: 'err', text: '无法读取当前页面，请确认页面允许扩展注入。' }); return items; }
    if (s.hasCC) items.push({ status: 'ok', text: '已检测到 Cocos 引擎：Creator ' + (s.engine || '未知版本') });
    else items.push({ status: 'warn', text: '尚未检测到 Cocos 引擎：请等游戏加载完成，或确认 3.x 已绑定 cc 模块。' });
    if (s.sceneName) items.push({ status: 'ok', text: '场景：' + s.sceneName });
    if (!s.injected) items.push({ status: 'muted', text: '工作台尚未注入，可点击“开启工作台”。' });
    else if (s.version !== CURRENT_VERSION) items.push({ status: 'warn', text: '工作台 v' + s.version + ' 较旧，点击“更新并开启”。' });
    else items.push({ status: 'ok', text: '工作台 v' + s.version + ' 已注入' + (s.visible ? '并显示' : '，当前已隐藏') });
    if (s.hasCC && s.injected && s.version === CURRENT_VERSION && !s.visible) items.push({ status: 'muted', text: '可点“显示工作台”，或在游戏页按 F8。' });
    if (!s.hasCC && s.injected) items.push({ status: 'warn', text: '若 3.x 项目未暴露引擎，请复制下方绑定代码到游戏代码中。' });
    if (tabOrigin === 'file://') items.push({ status: 'muted', text: '本地文件页需在扩展详情中开启“允许访问文件网址”。' });
    return items;
  }
  function diagnosticText() {
    return diagnosticItems().map(function (it) {
      return (it.status === 'ok' ? '[正常] ' : it.status === 'warn' ? '[注意] ' : it.status === 'err' ? '[错误] ' : '[提示] ') + it.text;
    }).join('\n');
  }
  function renderDiagnostics() {
    if (!els.diagList) return;
    els.diagList.textContent = '';
    var items = diagnosticItems(), marks = { ok: '✓', warn: '!', err: '✕', muted: '·' }, okCount = 0;
    items.forEach(function (it) {
      if (it.status === 'ok') okCount++;
      var line = document.createElement('div');
      line.className = 'diag-line ' + it.status;
      var mark = document.createElement('span'); mark.className = 'diag-mark'; mark.textContent = marks[it.status] || '·';
      var text = document.createElement('span'); text.textContent = it.text;
      line.appendChild(mark); line.appendChild(text); els.diagList.appendChild(line);
    });
    els.diagSummary.textContent = okCount + ' / ' + items.length + ' 项正常';
  }

  function renderAllowList() {
    if (!els.allowList) return;
    els.allowList.textContent = '';
    var origins = Object.keys(enabledOrigins).filter(function (o) { return !!enabledOrigins[o]; }).sort();
    els.allowCount.textContent = origins.length ? origins.length + ' 个' : '空';
    if (!origins.length) {
      var empty = document.createElement('div'); empty.className = 'allow-empty';
      empty.textContent = '暂无。开启工作台并勾选自动开启后，会记住当前页面来源。';
      els.allowList.appendChild(empty);
      return;
    }
    origins.forEach(function (origin) {
      var item = document.createElement('div'); item.className = 'allow-item';
      var label = document.createElement('span'); label.className = 'allow-origin'; label.textContent = origin; label.title = origin;
      var del = document.createElement('button'); del.type = 'button'; del.textContent = '移除';
      del.title = '取消该来源的自动开启';
      del.addEventListener('click', async function () {
        var next = Object.assign({}, enabledOrigins); delete next[origin];
        await chrome.storage.local.set({ enabledOrigins: next });
        enabledOrigins = next;
        if (origin === tabOrigin) autoEnabled = false;
        if (els.autoToggle) els.autoToggle.checked = autoEnabled;
        setMessage('已移除自动开启来源：' + origin, 'ok');
        renderAllowList();
      });
      item.appendChild(label); item.appendChild(del); els.allowList.appendChild(item);
    });
    var clear = document.createElement('button'); clear.type = 'button'; clear.className = 'mini'; clear.textContent = '清空全部';
    clear.addEventListener('click', async function () {
      await chrome.storage.local.set({ enabledOrigins: {} });
      enabledOrigins = {}; autoEnabled = false;
      if (els.autoToggle) els.autoToggle.checked = false;
      setMessage('已清空自动开启白名单。', 'ok');
      renderAllowList();
    });
    els.allowList.appendChild(clear);
  }

  function showError(e) {
    var raw = e && e.message ? e.message : String(e);
    if (/Cannot access|cannot be scripted|Missing host permission|chrome:\/\/|extensions gallery/i.test(raw)) {
      setMessage(tabOrigin === 'file://' ? '请在扩展详情中允许访问文件网址。' : '浏览器限制了此页面的脚本访问，请检查网站权限。', 'err');
    } else {
      setMessage('操作失败：' + raw, 'err');
    }
  }

  function bindingHint() {
    return '若 3.x 项目未暴露引擎，请在游戏代码中用已导入的 cc 模块调用 window.CCStats.bindEngine(ccModule)，再重新检测。';
  }

  async function changeOverlay(wanted, autoOnly) {
    begin(autoOnly ? '正在保存设置…' : (wanted ? '正在开启工作台…' : '正在隐藏工作台…'));
    try {
      if (!autoOnly) {
        if (wanted && pageState.version !== CURRENT_VERSION) {
          await chrome.scripting.executeScript({
            target: { tabId: tabId }, world: 'MAIN', files: ['cocos-runtime-stats.js']
          });
        } else {
          await runInPage(wanted ? function () { window.__ccRuntimeStats.show(); }
            : function () { window.__ccRuntimeStats.hide(); });
        }
        await refreshState();
        if (wanted !== pageState.visible || (wanted && pageState.version !== CURRENT_VERSION)) {
          throw new Error('工作台状态未更新，请重新检测或刷新游戏页面。');
        }
      }
      try {
        await setAutoEnabled(wanted);
      } catch (e) {
        setMessage('无法保存自动开启设置，请重新检测后重试。', 'err');
        return;
      }
      if (wanted && !pageState.hasCC) setMessage(bindingHint());
      else if (autoOnly) setMessage(wanted ? '已启用自动开启。' : '已取消自动开启，当前页面保持不变。', 'ok');
      else setMessage(wanted ? '工作台已开启，下次访问会自动开启。' : '工作台已隐藏，已取消自动开启。', 'ok');
    } catch (e) {
      showError(e);
    } finally {
      render();
    }
  }

  async function init() {
    begin('正在检测当前页面…');
    pageState = null;
    autoEnabled = false;
    try {
      var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tabs || !tabs[0] || typeof tabs[0].id !== 'number') throw new Error('没有找到当前标签页');
      tabId = tabs[0].id;
      tabUrl = tabs[0].url || '';
      tabOrigin = originOfUrl(tabs[0].url);
      if (!tabOrigin) throw new Error('浏览器内部页面不支持注入。');
      await refreshState();
      setMessage(pageState.visible && !pageState.hasCC && pageState.version === CURRENT_VERSION ? bindingHint() : '');
      try {
        enabledOrigins = await readEnabledOrigins();
        autoEnabled = !!enabledOrigins[tabOrigin];
      } catch (e) {
        setMessage('读取自动开启设置失败，仍可手动开启。', 'err');
      }
      render();
    } catch (e) {
      render();
      showError(e);
    }
  }

  els.autoToggle.addEventListener('change', function () {
    var wanted = els.autoToggle.checked;
    changeOverlay(wanted, !wanted || (pageState.visible && pageState.version === CURRENT_VERSION));
  });
  els.showBtn.addEventListener('click', function () { changeOverlay(true, false); });
  els.hideBtn.addEventListener('click', function () { changeOverlay(false, false); });
  els.retry.addEventListener('click', init);
  els.copyDiagBtn.addEventListener('click', function () { copyText(diagnosticText(), '已复制自检信息'); });
  els.bindBtn.addEventListener('click', function () { copyText('window.CCStats.bindEngine(cc);', '已复制 3.x 绑定代码'); });
  init();
})();
