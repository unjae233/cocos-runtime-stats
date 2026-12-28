/*
 * cc-runtime-stats — Cocos Creator 2.4 / 3.x browser runtime inspector
 *
 * Shows:
 *   - scene nodes (total / active / inactive)
 *   - active render components
 *   - nodes actually visited by RenderFlow in the last rendered frame
 *   - DrawCall count reported by cc.renderer
 *   - searchable node tree, inline property editing and live scene picking/dragging
 *   - pick cycling through stacked nodes, drag-to-reparent, per-node DC, SpriteFrame preview
 *
 * Usage (browser preview / web-mobile / web-desktop, after cc has loaded):
 *   Paste this file in DevTools Console, or load it as a normal <script>.
 *   Console API: CCStats.show(), CCStats.hide(), CCStats.toggle(),
 *                CCStats.snapshot(), CCStats.inspect(path), CCStats.set(path, props), CCStats.destroy()
 *   Hotkey: F8 toggles visibility.
 */
(function (global) {
  'use strict';

  var VERSION = '3.6.1';
  var existing = global.__ccRuntimeStats;
  if (existing && existing.version === VERSION) {
    existing.show();
    return;
  }
  if (existing && typeof existing.destroy === 'function') {
    try { existing.destroy(); } catch (e) {}
  }

  var state = {
    visible: true,
    collapsed: false,
    intervalId: null,
    hookRetryId: null,
    lastSnapshot: null,
    currentFrame: null,
    lastFrame: null,
    patched: false,
    origRender: null,
    origPostRender: null,
    origRendererRender: null,
    dcHooks: [],
    renderHandle: null,
    host: null,
    root: null,
    el: {},
    onKeyDown: null
  };

  // Only inspect loaded modules. Never import a second engine into the game.
  var engine = null, nextProbe = 0, modern = false;
  function available(c) { return !!(c && c.director && typeof c.director.getScene === 'function'); }
  function useEngine(c) {
    engine = c;
    modern = /^3\./.test(c.ENGINE_VERSION || c.VERSION || global.CocosEngine) || !!c.UITransform || !!c.director.root;
    return c;
  }
  function cc() {
    if (engine) return engine;
    var system = global.System;
    if (system && system.get && nowMs() >= nextProbe) {
      nextProbe = nowMs() + 500;
      for (var resolve of [false, true]) {
        try {
          var mod = system.get(resolve ? system.resolve('cc') : 'cc');
          if (available(mod)) return useEngine(mod);
        } catch (ignored) {}
      }
    }
    var found = [global.cc, global.cclegacy, global.legacyCC].find(available);
    return found ? useEngine(found) : null;
  }
  function isV3() { return !!cc() && modern; }
  function getEngineInfo() {
    var c = cc(), scene = getScene();
    return { hasCC: !!c, engine: c ? c.ENGINE_VERSION || c.VERSION || global.CocosEngine || (modern ? '3.x' : '2.x') : '',
      sceneName: scene && scene.name || '' };
  }
  function bindEngine(mod) {
    if (!available(mod)) throw new TypeError('需要包含 director.getScene 的 cc 模块');
    if (cc() && engine.director !== mod.director) throw new Error('切换游戏实例前请先卸载 Inspector');
    useEngine(mod);
    installHooks();
    doRefresh();
    return getEngineInfo();
  }
  function childrenOf(node) { return node.children || node._children || []; }
  function componentsOf(node) { return node && (node.components || node._components) || []; }
  function componentOf(node, name) {
    var type = cc()[name];
    if (type && node.getComponent) return node.getComponent(type);
    return componentsOf(node).find(function (comp) { return className(comp) === name; }) || null;
  }
  function uiOf(node) { return node && isV3() ? componentOf(node, 'UITransform') : null; }
  function readField(node, key) {
    if (!isV3()) return node[key];
    switch (key) {
      case 'x': case 'y': case 'z': return node.position[key];
      case 'scaleX': return node.scale.x;
      case 'scaleY': return node.scale.y;
      case 'rotation': return -node.eulerAngles.z;
      case 'opacity': var opacity = componentOf(node, 'UIOpacity'); return opacity ? opacity.opacity : null;
      case 'width': case 'height': case 'anchorX': case 'anchorY':
        var ui = uiOf(node); return ui ? ui[key] : null;
      default: return node[key];
    }
  }
  function writeField(node, key, value) {
    if (!isV3()) { node[key] = value; return; }
    switch (key) {
      case 'x': case 'y': case 'z':
        var p = node.position;
        return node.setPosition(key === 'x' ? value : p.x, key === 'y' ? value : p.y, key === 'z' ? value : p.z);
      case 'scaleX': case 'scaleY':
        var s = node.scale;
        return node.setScale(key === 'scaleX' ? value : s.x, key === 'scaleY' ? value : s.y, s.z);
      case 'rotation': case 'angle':
        var e = node.eulerAngles;
        return node.setRotationFromEuler(e.x, e.y, key === 'rotation' ? -value : value);
      default:
        var target = key === 'opacity' ? componentOf(node, 'UIOpacity') : uiOf(node);
        if (target) target[key] = value;
    }
  }

  function nowMs() {
    return (global.performance && global.performance.now)
      ? global.performance.now()
      : Date.now();
  }

  function rendererReady() {
    return available(cc());
  }

  function className(obj) {
    return (rawClassName(obj) || 'Unknown').replace(/^cc\./, '');
  }

  /* ------------------------------------------------------------------ *
   * Engine hook: count nodes that actually enter RenderFlow._render /
   * _postRender during cc.renderer.render(). This is the authoritative
   * "rendered nodes" number; the tree walk below is an approximation
   * that helps explain where the missing nodes went.
   * ------------------------------------------------------------------ */
  function countRenderCall(node, isPost) {
    var f = state.currentFrame;
    if (!f || !node) return;
    if (isPost) f.postCalls += 1;
    else f.calls += 1;
    if (!f.nodes.has(node)) {
      f.nodes.add(node);
      var rc = node._renderComponent;
      var key = rc ? className(rc) : 'Unknown';
      f.types[key] = (f.types[key] || 0) + 1;
    }
  }

  // Follow the active RenderFlow node, not a particular assembler prototype.
  // Sample before a nested flow or flush so the previous material stays with its writer.
  function collectIndices(f) {
    var buffer = state.renderHandle && state.renderHandle._buffer;
    if (!buffer || !f.writer) return;
    var end = buffer.indiceOffset;
    var start = Math.max(buffer.indiceStart || 0, f.offsets.get(buffer) || 0);
    if (end > start) f.batchContributors.add(f.writer);
    f.offsets.set(buffer, end);
  }

  function traceFlow(flow, original, args, post) {
    var f = state.currentFrame;
    if (!f) return original.apply(flow, args);
    collectIndices(f);
    var previous = f.writer;
    f.writer = args[0];
    countRenderCall(f.writer, post);
    try { return original.apply(flow, args); }
    finally { collectIndices(f); f.writer = previous; }
  }

  function rewireFlows(origRender, origPost, renderWrapper, postWrapper) {
    var c = cc();
    if (!c || !c.RenderFlow || !c.RenderFlow.flows) return;
    var flows = c.RenderFlow.flows;
    var seen = [];
    var keys = Object.keys(flows);
    for (var i = 0; i < keys.length; i++) {
      var flow = flows[keys[i]];
      var guard = 0;
      while (flow && seen.indexOf(flow) === -1 && guard++ < 64) {
        seen.push(flow);
        if (flow._func === origRender) flow._func = renderWrapper;
        else if (flow._func === origPost) flow._func = postWrapper;
        flow = flow._next;
      }
    }
  }

  function installHooks() {
    if (state.patched) return installDcHooks();
    var c = cc();
    if (!c || isV3() || !c.RenderFlow || !c.RenderFlow.prototype || !c.renderer || typeof c.renderer.render !== 'function') return false;
    var proto = c.RenderFlow.prototype;
    var origRender = proto._render;
    var origPost = proto._postRender;
    if (typeof origRender !== 'function') return false;

    var renderWrapper = function (node) {
      return traceFlow(this, origRender, arguments, false);
    };
    var postWrapper = function (node) {
      return traceFlow(this, origPost, arguments, true);
    };
    renderWrapper.__ccRuntimeStats = true;
    renderWrapper.__ccStatsOriginal = origRender;
    postWrapper.__ccRuntimeStats = true;
    postWrapper.__ccStatsOriginal = origPost;

    proto._render = renderWrapper;
    proto._postRender = postWrapper;
    rewireFlows(origRender, origPost, renderWrapper, postWrapper);

    var renderer = c.renderer;
    var origRendererRender = renderer.render;
    var rendererWrapper = function () {
      var prev = state.currentFrame;
      state.currentFrame = {
        nodes: new Set(),
        calls: 0,
        postCalls: 0,
        types: {},
        batches: [],
        batchContributors: new Set(), offsets: new Map(), models: new Map(),
        draws: [], measured: 0, mapped: 0
      };
      try {
        return origRendererRender.apply(this, arguments);
      } finally {
        var f = state.currentFrame;
        state.currentFrame = prev;
        if (f) {
          var total = Number.isFinite(renderer.drawCalls) ? renderer.drawCalls : null;
          var measured = state.measureDraws && f.measured === total;
          var groups = measured ? f.draws : f.batches;
          var nodeDC = new Map();
          groups.forEach(function (nodes, id) {
            nodes.forEach(function (n) {
              if (!nodeDC.has(n)) nodeDC.set(n, new Set());
              nodeDC.get(n).add(id);
            });
          });
          state.lastFrame = {
            renderedNodes: f.nodes.size,
            calls: f.calls,
            postCalls: f.postCalls,
            types: f.types,
            nodeDC: nodeDC,
            nodeDCMappedNodes: nodeDC.size,
            nodeDCReady: !!(state.dcHookAvailable && (nodeDC.size || total === 0)),
            partial: measured ? f.mapped < total : f.batches.some(function (group) { return !group.size; }),
            dcSource: measured ? 'device' : 'batch',
            mappedDrawCalls: measured ? f.mapped : null,
            batches: f.batches.length,
            drawCalls: total,
            at: nowMs()
          };
        }
      }
    };
    rendererWrapper.__ccRuntimeStats = true;
    renderer.render = rendererWrapper;

    state.origRender = origRender;
    state.origPostRender = origPost;
    state.origRendererRender = origRendererRender;
    state.patched = true;
    installDcHooks();
    return true;
  }

  function installDcHooks() {
    if (state.dcHookAvailable) return true;
    var c = cc();
    if (!rendererReady()) return false;

    var renderer = c.renderer, handle = renderer && renderer._handle;
    if (!handle || !handle._batchedModels) return false;
    var hooks = state.dcHooks;
    function hookFlush(key) {
      return perfHook(hooks, handle, key, function (original) {
        return function () {
          var f = state.currentFrame;
          if (!f) return original.apply(this, arguments);
          collectIndices(f);
          var models = this._batchedModels, before = models.length;
          var result = original.apply(this, arguments);
          if (models.length > before) {
            var nodes = key === '_flush' ? f.batchContributors : new Set(f.writer ? [f.writer] : []);
            if (key === '_flush') {
              f.batchContributors = new Set();
              // A full mesh buffer may switch to a new index array after flush.
              f.offsets.delete(this._buffer);
            }
            for (var i = before; i < models.length; i++) {
              f.models.set(models[i], nodes);
              f.batches.push(nodes);
            }
          }
          return result;
        };
      });
    }
    if (!hookFlush('_flush')) return false;
    state.renderHandle = handle;
    hookFlush('_flushIA');
    hookFlush('_flushMaterial');
    var device = renderer.device;
    state.measureDraws = !!(device && typeof device.getDrawCalls === 'function' &&
      perfHook(hooks, renderer._forward, '_draw', function (original) {
        return function (item) {
          var f = state.currentFrame;
          if (!f) return original.apply(this, arguments);
          var before = device.getDrawCalls();
          var result = original.apply(this, arguments);
          var delta = device.getDrawCalls() - before;
          if (Number.isSafeInteger(delta) && delta > 0) {
            f.measured += delta;
            var nodes = item && f.models.get(item.model);
            if ((!nodes || !nodes.size) && item && item.node && item.node !== handle._dummyNode && item.node.parent) nodes = [item.node];
            if (nodes && (nodes.size || nodes.length)) {
              f.mapped += delta;
              for (var i = 0; i < delta; i++) f.draws[before + i] = nodes;
            }
          }
          return result;
        };
      }));
    state.dcHookAvailable = true;
    return true;
  }

  function removeHooks() {
    if (!state.patched) return;
    var c = cc();
    if (c && c.RenderFlow && c.RenderFlow.flows) {
      var flows = c.RenderFlow.flows;
      var seen = [];
      Object.keys(flows).forEach(function (key) {
        var flow = flows[key];
        var guard = 0;
        while (flow && seen.indexOf(flow) === -1 && guard++ < 64) {
          seen.push(flow);
          if (flow._func && flow._func.__ccRuntimeStats) {
            // Each wrapper remembers which original method it replaced.
            flow._func = flow._func.__ccStatsOriginal;
          }
          flow = flow._next;
        }
      });
    }
    if (c && c.RenderFlow && c.RenderFlow.prototype) {
      c.RenderFlow.prototype._render = state.origRender;
      c.RenderFlow.prototype._postRender = state.origPostRender;
    }
    if (c && c.renderer && state.origRendererRender) {
      c.renderer.render = state.origRendererRender;
    }
    perfRestore(state.dcHooks);
    state.measureDraws = false;
    state.displayedFrame = null;
    state.dcRows = null;
    state.renderHandle = null;
    state.dcHookAvailable = false;
    state.lastFrame = null;
    state.patched = false;
  }

  /* ------------------------------------------------------------------ *
   * Tree walk
   * ------------------------------------------------------------------ */
  function walkScene(scene) {
    var c = cc();
    var renderClasses = (isV3() ? [c.UIRenderer, c.Renderer, c.MeshRenderer, c.ModelRenderer] : [c.RenderComponent])
      .filter(function (t) { return typeof t === 'function'; });
    function isRenderer(comp) {
      return renderClasses.some(function (type) { return comp instanceof type; }) ||
        (modern && /^(Sprite|Label|Graphics|MeshRenderer|SkinnedMeshRenderer|ParticleSystem2D|ParticleSystem|Skeleton|DragonBones|UIMeshRenderer)$/.test(className(comp)));
    }
    var res = {
      totalNodes: 0,
      activeNodes: 0,
      inactiveNodes: 0,
      activeRenderNodes: 0,
      visibleRenderCandidates: 0,
      zeroOpacityRenderNodes: 0,
      activeNoRenderNodes: 0,
      disabledRenderComponents: 0,
      renderTypes: {}
    };
    if (!scene) return res;

    var stack = [{ node: scene, hidden: false }];
    while (stack.length) {
      var item = stack.pop();
      var node = item.node;
      if (!node) continue;
      res.totalNodes += 1;

      // cc.Scene intentionally does not expose activeInHierarchy as a normal node property;
      // reading it logs an engine error every tick. The root scene is always active.
      var active = node === scene ? true : !!node.activeInHierarchy;
      var hidden = !active || item.hidden || (node !== scene && readField(node, 'opacity') === 0);
      if (!active) {
        res.inactiveNodes += 1;
      } else {
        res.activeNodes += 1;
        var rc = modern ? null : node._renderComponent;
        var comps = componentsOf(node);
        for (var j = 0; j < comps.length; j++) {
          var comp = comps[j];
          if (!comp || comp === rc || !isRenderer(comp)) continue;
          if (!comp.enabledInHierarchy) res.disabledRenderComponents++;
          else if (!rc) rc = comp;
        }
        if (rc && rc.enabled !== false && rc.enabledInHierarchy) {
          res.activeRenderNodes += 1;
          if (hidden) res.zeroOpacityRenderNodes += 1;
          else res.visibleRenderCandidates += 1;
          var t = className(rc);
          res.renderTypes[t] = (res.renderTypes[t] || 0) + 1;
        } else {
          res.activeNoRenderNodes += 1;
        }
      }
      var children = childrenOf(node);
      for (var k = children.length - 1; k >= 0; k--) {
        stack.push({ node: children[k], hidden: hidden });
      }
    }
    return res;
  }

  function snapshot() {
    if (!rendererReady()) {
      return { error: 'cc is not ready', time: nowMs() };
    }
    var c = cc();
    var scene = c.director.getScene();
    var tree = walkScene(scene);
    var frame = modern ? null : state.lastFrame;
    var device = modern && (c.director.root && c.director.root.device || c.game && c.game.device);
    var rendered = frame ? frame.renderedNodes : null;
    return {
      version: VERSION,
      engine: getEngineInfo().engine,
      scene: scene ? (scene.name || '(unnamed)') : null,
      time: nowMs(),
      totalNodes: tree.totalNodes,
      activeNodes: tree.activeNodes,
      inactiveNodes: tree.inactiveNodes,
      activeRenderNodes: tree.activeRenderNodes,
      visibleRenderCandidates: tree.visibleRenderCandidates,
      zeroOpacityRenderNodes: tree.zeroOpacityRenderNodes,
      activeNoRenderNodes: tree.activeNoRenderNodes,
      disabledRenderComponents: tree.disabledRenderComponents,
      renderedNodes: rendered,
      renderCalls: frame ? frame.calls : null,
      postRenderCalls: frame ? frame.postCalls : null,
      drawCalls: frame ? frame.drawCalls : device && Number.isFinite(device.numDrawCalls) ? device.numDrawCalls : null,
      renderTypes: tree.renderTypes,
      renderedTypes: frame ? frame.types : {},
      batches: frame ? frame.batches : null,
      nodeDCSource: frame && frame.nodeDCReady ? frame.dcSource : null,
      mappedDrawCalls: frame ? frame.mappedDrawCalls : null,
      nodeDCReady: !!(frame && frame.nodeDCReady),
      nodeDCMappedNodes: frame ? (frame.nodeDCMappedNodes || 0) : 0,
      dcHookAvailable: !!state.dcHookAvailable,
      pausedByInspector: !!state.pausedByInspector
    };
  }

  // ------------------------------------------------------------------ *
  // Runtime Inspector v2
  //   - searchable hierarchical node tree
  //   - inline, form-based editing of transform + component properties
  //   - scene picking / direct node dragging from the rendered game view
  // ------------------------------------------------------------------ *
  var NODE_FIELDS = [
    { key: 'x', label: '位置 X', step: 1 },
    { key: 'y', label: '位置 Y', step: 1 },
    { key: 'width', label: '宽度 W', step: 1 },
    { key: 'height', label: '高度 H', step: 1 },
    { key: 'scaleX', label: '缩放 X', step: 0.1 },
    { key: 'scaleY', label: '缩放 Y', step: 0.1 },
    { key: 'rotation', label: '旋转', step: 1 },
    { key: 'opacity', label: '不透明度', step: 1 },
    { key: 'anchorX', label: '锚点 X', step: 0.05 },
    { key: 'anchorY', label: '锚点 Y', step: 0.05 }
  ];
  var NODE_FIELD_MAP = {};
  NODE_FIELDS.forEach(function (field) { NODE_FIELD_MAP[field.key] = field; });

  var nodeIdMap = typeof WeakMap === 'function' ? new WeakMap() : null;
  var nodeIdSeq = 0;

  state.mode = null;
  state.selected = null;
  state.showNodeDC = false;
  state.shiftGame = true;
  state.shiftX = 0;
  state.pickCycle = null;
  state.treeDrag = null;
  state.treeDrop = null;
  state.treeDropRowEl = null;
  state.spritePreview = null;
  state.treeHoverNode = null;
  state.canvasHoverNode = null;
  state.dragging = null;
  state.expanded = Object.create(null);
  state.search = '';
  state.treeModel = null;
  state.treeSig = '';
  state.lastTreeSync = 0;
  state.lastDiffSync = 0;
  state.lastPointerHit = 0;
  state.panelWidth = 620;
  state.treeWidth = 252;
  state.listeners = [];
  state.rafId = null;
  state.listenersReady = false;
  state.bannerPosTimer = null;
  state.lastBannerMode = '';
  state.savedCursor = null;
  state.statusTimer = null;
  state.noSceneLabel = '';
  state.history = [];
  state.historyIndex = 0;
  state.historySeq = 0;
  state.baseline = null;
  state.baselineAuto = false;
  state.diff = null;
  state.diffById = Object.create(null);
  state.nodeClipboard = null;
  state.pausedByInspector = false;
  state.treeRows = [];
  state.treeWinStart = -1;
  state.treeWinEnd = -1;
  state.hoverCandidates = [];
  state.pointerClient = null;
  state.overlayRefresh = 0;
  state.historyModalOpen = false;
  state.diffModalOpen = false;
  state.arrayEdit = null;
  state.dcHookAvailable = false;
  state.settings = {
    language: 'zh', dock: 'left', treeCollapsed: false, hotkeyMode: 'global', keymap: {},
    canvasContextMenu: true, reportIncludePath: true
  };
  state.workspace = {};
  state.workspaceTimer = null;
  state.workspacePendingKey = null;
  state.workspacePage = null;
  state.snapshots = [];
  state.snapshotCompare = null;
  state.snapshotsModalOpen = false;
  state.historyPreviewIndex = -1;
  state.historyJumps = [];
  state.contextMenu = null;
  state.commandIndex = 0;
  state.commandFiltered = [];
  state.planTouched = new Map();
  state.planWarnedStructural = false;
  state.onlyModified = false;
  state.detailOnlyModified = false;
  state.diffFilter = 'all';
  state.diffSearch = '';
  state.cmdOpen = false;
  state.settingsOpen = false;
  state.planModalOpen = false;
  state.pendingPlan = null;
  state.resourceCache = null;
  state.lastDiagnosis = null;
  state.assetPreview = null;
  state.toastTimer = null;
  state.langObserver = null;
  state.dockDrag = null;

  function make(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function formatNumber(value) {
    if (typeof value !== 'number' || !isFinite(value)) return '—';
    if (Math.abs(value - Math.round(value)) < 1e-8) return String(Math.round(value));
    return String(Number(value.toFixed(4)));
  }

  function fmt(value) {
    if (value == null || !isFinite(Number(value))) return '—';
    return String(value);
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function getScene() {
    var c = cc();
    return c && c.director && c.director.getScene ? c.director.getScene() : null;
  }

  function isSceneRoot(node) {
    var c = cc();
    if (!node) return false;
    try { return (c && c.Scene && node instanceof c.Scene) || node === getScene(); }
    catch (e) { return false; }
  }

  function getNodeActive(node) {
    if (!node) return false;
    if (isSceneRoot(node)) return true;
    try { return !!node.active; } catch (e) { return false; }
  }

  function getNodeActiveInHierarchy(node) {
    if (!node) return false;
    if (isSceneRoot(node)) return true;
    try { return !!node.activeInHierarchy; } catch (e) { return getNodeActive(node); }
  }

  function isNodeAlive(node) {
    if (!node) return false;
    try { if (node._destroyed) return false; } catch (e) {}
    try {
      var c = cc();
      if (c && typeof c.isValid === 'function' && !c.isValid(node)) return false;
    } catch (e) {}
    return true;
  }

  function nodeIdOf(node) {
    if (!node) return '';
    try { if (node.uuid) return node.uuid; } catch (e) {}
    if (nodeIdMap) {
      var id = nodeIdMap.get(node);
      if (!id) {
        id = '__ccInspectorNode_' + (++nodeIdSeq);
        nodeIdMap.set(node, id);
      }
      return id;
    }
    if (!node.__ccInspectorNodeId) node.__ccInspectorNodeId = '__ccInspectorNode_' + (++nodeIdSeq);
    return node.__ccInspectorNodeId;
  }

  function rawClassName(obj) {
    if (!obj) return '';
    try {
      var c = cc();
      if (c && c.js && c.js.getClassName) {
        var n = c.js.getClassName(obj);
        if (n) return n;
      }
    } catch (e) {}
    try {
      if (obj.constructor && obj.constructor.name) return obj.constructor.name;
    } catch (e) {}
    return obj.__classname__ || '';
  }

  function findNode(path) {
    var c = cc();
    var scene = c && c.director && c.director.getScene ? c.director.getScene() : null;
    if (!scene) return null;
    if (!path || path === '/' || path === scene.name) return scene;
    var parts = String(path).split('/').filter(Boolean);
    if (parts[0] === scene.name) parts.shift();
    var node = scene;
    for (var i = 0; i < parts.length; i++) {
      node = node && node.getChildByName ? node.getChildByName(parts[i]) : null;
      if (!node) return null;
    }
    return node;
  }

  function nodePath(node) {
    var parts = [];
    while (node) { parts.unshift(node.name || '(unnamed)'); node = node.parent; }
    return parts.join('/');
  }

  function glyphForNode(node) {
    var comps = componentsOf(node);
    var names = [];
    for (var i = 0; i < comps.length; i++) {
      if (!comps[i]) continue;
      names.push(rawClassName(comps[i]).replace(/^cc\./, ''));
    }
    var joined = names.join(' ').toLowerCase();
    if (/\bbutton\b/.test(joined)) return { text: 'B', cls: 'button' };
    if (/sprite/.test(joined)) return { text: 'S', cls: 'sprite' };
    if (/richtext|label/.test(joined)) return { text: 'T', cls: 'label' };
    if (/graphics/.test(joined)) return { text: 'G', cls: 'label' };
    if (/particle/.test(joined)) return { text: 'P', cls: 'sprite' };
    if (/animation|skeleton|dragonbones|tiled/.test(joined)) return { text: 'A', cls: 'button' };
    for (var j = 0; j < comps.length; j++) {
      var raw = rawClassName(comps[j]);
      if (raw && raw.indexOf('cc.') !== 0 && raw.indexOf('sp.') !== 0 && raw.indexOf('dragonBones.') !== 0) {
        return { text: 'JS', cls: 'script' };
      }
    }
    return { text: '·', cls: 'plain' };
  }

  /* ------------------------------------------------------------------ *
   * Node tree model + search
   * ------------------------------------------------------------------ */
  function buildTreeModel() {
    var scene = getScene();
    if (!scene) return null;
    function build(node) {
      var compNames = [];
      var comps = componentsOf(node);
      for (var i = 0; i < comps.length; i++) {
        if (comps[i]) compNames.push(rawClassName(comps[i]).replace(/^cc\./, ''));
      }
      var kids = childrenOf(node);
      var model = {
        node: node,
        id: nodeIdOf(node),
        name: node.name || '(unnamed)',
        compNames: compNames,
        compLower: compNames.map(function (x) { return x.toLowerCase(); }),
        nameLower: String(node.name || '').toLowerCase(),
        glyph: glyphForNode(node),
        children: []
      };
      for (var k = 0; k < kids.length; k++) {
        if (kids[k]) {
          var childModel = build(kids[k]);
          model.children.push(childModel);
        }
      }
      return model;
    }
    return build(scene);
  }

  function isExpandedModel(model, depth) {
    var val = state.expanded[model.id];
    if (val !== undefined) return !!val;
    return depth <= 1;
  }

  function markSearch(model, tokens) {
    var matched = true;
    for (var i = 0; i < tokens.length; i++) {
      var token = tokens[i];
      var hit = model.nameLower.indexOf(token) !== -1;
      if (!hit) {
        for (var k = 0; k < model.compLower.length; k++) {
          if (model.compLower[k].indexOf(token) !== -1) { hit = true; break; }
        }
      }
      if (!hit) { matched = false; break; }
    }
    if (matched && state.treeOnlyFav && !editStars.has(model.node)) matched = false;
    if (matched && state.treeOnlyLocked && !editLocks.has(model.node)) matched = false;
    if (matched && state.onlyModified && !((state.diffById && state.diffById[model.id]) || state.planTouched.has(model.node))) matched = false;
    model._selfMatch = matched;
    var has = matched;
    for (var j = 0; j < model.children.length; j++) {
      if (markSearch(model.children[j], tokens)) has = true;
    }
    model._hasMatch = has;
    return has;
  }

  function collectVisibleRows(model, tokens) {
    var rows = [];
    if (!model) return rows;
    var filtering = tokens.length > 0 || !!state.treeOnlyFav || !!state.treeOnlyLocked || !!state.onlyModified;
    if (filtering) markSearch(model, tokens);
    function visit(m, depth) {
      if (filtering) {
        if (!m._hasMatch) return;
      } else {
        m._depth = depth;
        rows.push(m);
        if (!isExpandedModel(m, depth)) return;
      }
      for (var i = 0; i < m.children.length; i++) {
        visit(m.children[i], depth + 1);
      }
      if (filtering) {
        m._depth = depth;
        // keep same pre-order as the unsearched tree
        rows.push(m);
      }
    }
    visit(model, 0);
    if (filtering) {
      // The traversal above is post-order; rebuild in pre-order through the filtered tree.
      rows = [];
      (function walk(m, depth) {
        if (!m._hasMatch) return;
        m._depth = depth;
        rows.push(m);
        for (var i = 0; i < m.children.length; i++) walk(m.children[i], depth + 1);
      })(model, 0);
    }
    return rows;
  }

  function toggleTreeFilter(kind) {
    if (kind === 'fav') state.treeOnlyFav = !state.treeOnlyFav;
    else if (kind === 'lock') state.treeOnlyLocked = !state.treeOnlyLocked;
    else if (kind === 'modified') state.onlyModified = !state.onlyModified;
    if (state.el) {
      if (state.el.favFilterBtn) { state.el.favFilterBtn.classList.toggle('on', !!state.treeOnlyFav); state.el.favFilterBtn.setAttribute('aria-pressed', String(!!state.treeOnlyFav)); }
      if (state.el.lockFilterBtn) { state.el.lockFilterBtn.classList.toggle('on', !!state.treeOnlyLocked); state.el.lockFilterBtn.setAttribute('aria-pressed', String(!!state.treeOnlyLocked)); }
      if (state.el.modifiedFilterBtn) { state.el.modifiedFilterBtn.classList.toggle('on', !!state.onlyModified); state.el.modifiedFilterBtn.setAttribute('aria-pressed', String(!!state.onlyModified)); }
    }
    state.treeSig = '';
    renderTree(true, true);
    scheduleSaveWorkspace();
  }

  function allTreeMatches(model, out) {
    if (!model) return out;
    out.push(model);
    for (var i = 0; i < model.children.length; i++) allTreeMatches(model.children[i], out);
    return out;
  }

  function revealNode(node) {
    var p = node;
    while (p) {
      state.expanded[nodeIdOf(p)] = true;
      p = p.parent;
    }
  }

  function treeSignature(rows) {
    var parts = [];
    for (var i = 0; i < rows.length; i++) {
      var m = rows[i];
      parts.push(m.id + ':' + m.name + ':' + (getNodeActiveInHierarchy(m.node) ? '1' : getNodeActive(m.node) ? 'parent' : '0') + ':' + m.compNames.length +
        (state.diffById && state.diffById[m.id] ? ':Δ' : ''));
    }
    return parts.join('|');
  }

  function clearTreeDropMarks() {
    if (state.treeDropRowEl && state.treeDropRowEl.classList) {
      state.treeDropRowEl.classList.remove('drop-before', 'drop-after', 'drop-inside');
    }
    state.treeDropRowEl = null;
    state.treeDrop = null;
  }

  function markTreeDrop(row, zone) {
    if (state.treeDropRowEl === row && state.treeDrop && state.treeDrop.zone === zone) return;
    if (state.treeDropRowEl && state.treeDropRowEl.classList) {
      state.treeDropRowEl.classList.remove('drop-before', 'drop-after', 'drop-inside');
    }
    state.treeDropRowEl = row;
    row.classList.add(zone === 'inside' ? 'drop-inside' : (zone === 'before' ? 'drop-before' : 'drop-after'));
  }

  function isDescendantOrSelf(node, ancestor) {
    var p = node;
    while (p) {
      if (p === ancestor) return true;
      p = p.parent;
    }
    return false;
  }

  function canTreeDrop(dragNode, target, zone) {
    if (isLocked(dragNode) || isLocked(target)) return false;
    if (!dragNode || !target || dragNode === target || isSceneRoot(dragNode)) return false;
    if (isDescendantOrSelf(target, dragNode)) return false;
    if (zone !== 'inside' && !target.parent) return false;
    if (!(zone === 'inside' ? target : target.parent)) return false;
    return true;
  }

  function zoneForTreeRow(row, event, target) {
    if (isSceneRoot(target)) return 'inside';
    var rect = row.getBoundingClientRect();
    var ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
    if (ratio < 0.28 && target.parent) return 'before';
    if (ratio > 0.72 && target.parent) return 'after';
    return 'inside';
  }

  function whereForNode(node, target, zone) {
    return zone === 'inside'
      ? '移入 ' + (target.name || '节点')
      : '移到 ' + (target.name || '节点') + (zone === 'before' ? ' 之前' : ' 之后');
  }

  function reorderTreeNode(node, target, zone) {
    var c = cc();
    if (!c || !canTreeDrop(node, target, zone)) return false;
    function hierarchyState() {
      var p = node.position, s = node.scale, e = modern && node.eulerAngles;
      return { parent: node.parent, index: node.getSiblingIndex(), x: p.x, y: p.y, z: p.z || 0,
        rotation: modern ? [e.x, e.y, e.z] : node.rotation,
        scale: modern ? [s.x, s.y, s.z] : [node.scaleX, node.scaleY] };
    }
    function restoreHierarchy(h) {
      if (!isNodeAlive(node) || !isNodeAlive(h.parent)) throw new Error('节点已销毁');
      node.setParent(h.parent);
      node.setSiblingIndex(h.index);
      node.setPosition(h.x, h.y, h.z);
      if (modern) node.setRotationFromEuler(...h.rotation);
      else node.rotation = h.rotation;
      node.setScale(...h.scale);
      notifyNodeChanged(node);
    }
    var before = hierarchyState();
    var newParent = zone === 'inside' ? target : target.parent;
    if (!newParent) return false;

    var wp = c.v3 ? c.v3() : { x: 0, y: 0, z: 0 };
    var ws = c.v3 ? c.v3() : { x: 1, y: 1, z: 1 };
    var wr = null;
    try {
      if (typeof node.getWorldPosition === 'function') node.getWorldPosition(wp);
      if (typeof node.getWorldScale === 'function') node.getWorldScale(ws);
      if (c.Quat && typeof node.getWorldRotation === 'function') {
        wr = new c.Quat();
        node.getWorldRotation(wr);
      }
    } catch (e) {}
    try {
      if (zone === 'inside') {
        if (node.parent !== target) node.setParent(target);
        node.setSiblingIndex(childrenOf(target).length - 1);
      } else {
        var siblings = childrenOf(newParent).slice();
        var ownIndex = siblings.indexOf(node);
        if (ownIndex >= 0) siblings.splice(ownIndex, 1);
        var targetIndex = siblings.indexOf(target);
        if (targetIndex < 0) return false;
        var insertIndex = zone === 'before' ? targetIndex : targetIndex + 1;
        if (node.parent !== newParent) node.setParent(newParent);
        node.setSiblingIndex(insertIndex);
      }
      if (typeof node.setWorldScale === 'function') node.setWorldScale(ws);
      if (wr && typeof node.setWorldRotation === 'function') node.setWorldRotation(wr);
      if (typeof node.setWorldPosition === 'function') node.setWorldPosition(wp);
    } catch (e) {
      try { restoreHierarchy(before); } catch (ignored) {}
      setStatus('调整层级失败：' + ((e && e.message) || e), 'err');
      return false;
    }

    var after = hierarchyState();
    state.selected = node;
    noteSelection(node);
    markPlanStructural();
    recordHistory({
      change: { field: 'hierarchy', before: hierarchyExport(before), after: hierarchyExport(after) },
      label: historyEntryLabel(node, whereForNode(node, target, zone)),
      target: node,
      undo: function () { restoreHierarchy(before); },
      redo: function () { restoreHierarchy(after); }
    });
    notifyNodeChanged(node);
    revealNode(node);
    state.treeSig = '';
    renderDetail(true);
    renderTree(true, true);
    var where = whereForNode(node, target, zone);
    setStatus('已调整层级：' + (node.name || '节点') + ' ' + where, 'ok');
    recomputeDiff();
    return true;
  }

  var TREE_ROW_HEIGHT = 24;

  function makeTreeRow(m, rowIndex, tokens) {
    var depth = m._depth || 0;
    var isSel = state.selected === m.node;
    var row = make('div', 'tree-row' + (isSel ? ' selected' : '') +
      (getNodeActiveInHierarchy(m.node) ? '' : ' is-inactive'));
    row.setAttribute('role', 'treeitem');
    if (isSel) row.setAttribute('aria-selected', 'true');
    row.dataset.id = m.id;
    row.dataset.index = String(rowIndex);
    row.style.paddingLeft = (4 + Math.min(depth, 30) * 12) + 'px';
    row.style.top = (rowIndex * TREE_ROW_HEIGHT) + 'px';
    var diff = state.diffById && state.diffById[m.id];
    if (diff) row.classList.add('changed');
    row.title = nodePath(m.node) + (m.compNames.length ? '\n组件: ' + m.compNames.join(', ') : '') +
      (diff ? '\n相对基准变化: ' + diff.fields.map(function (f) { return f.name; }).join(', ') : '') +
      '\n拖动可调整层级：行上/下边缘=同级排序，行中间=移入子节点';

    var hasChildren = m.children.length > 0;
    var expanded = tokens.length ? true : isExpandedModel(m, depth);
    var caret = make('button', 'caret' + (hasChildren ? (expanded ? ' expanded' : '') : ' leaf'), '▸');
    caret.type = 'button';
    caret.tabIndex = -1;
    if (hasChildren) {
      caret.title = expanded ? '折叠' : '展开';
      caret.addEventListener('click', function (ev) {
        ev.stopPropagation();
        state.expanded[m.id] = !isExpandedModel(m, depth);
        renderTree(true);
      });
    }
    row.appendChild(caret);

    var glyph = make('span', 'glyph ' + m.glyph.cls, m.glyph.text);
    glyph.title = m.compNames.join(', ');
    row.appendChild(glyph);

    var name = make('span', 'node-name', m.name);
    row.appendChild(name);
    if (row.classList.contains('is-inactive')) {
      var reason = getNodeActive(m.node) ? '父级未激活' : '节点自身未激活';
      var eye = make('span', 'inactive-eye');
      eye.title = reason;
      eye.setAttribute('role', 'img');
      eye.setAttribute('aria-label', reason);
      eye.innerHTML = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M2 2l12 12M6 4Q11 2 15 8l-2 2M3 6 1 8q4 6 10 4M6 7a2 2 0 0 0 3 3"/></svg>';
      row.title += '\n' + reason;
      row.appendChild(eye);
    }

    if (diff) {
      var dm = make('span', 'node-diff', 'Δ');
      dm.title = diff.fields.map(function (f) { return f.name + ': ' + f.before + ' → ' + f.after; }).join('\n');
      row.appendChild(dm);
    }

    if (m.compNames.length) {
      var badge = make('span', 'node-badge', String(m.compNames.length));
      badge.title = m.compNames.join(', ');
      row.appendChild(badge);
    }

    if (state.showNodeDC) {
      var dcBadge = make('span', 'node-dc');
      state.dcRows.set(m.node, dcBadge);
      updateDcBadge(dcBadge, m.node);
      row.appendChild(dcBadge);
    }

    row.addEventListener('click', function () { selectNode(m.node, true); });
    row.addEventListener('contextmenu', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (!isNodeAlive(m.node)) return;
      state.selected = m.node;
      noteSelection(m.node);
      revealNode(m.node);
      renderDetail(true);
      renderTree(true);
      recomputeDiff();
      showContextMenu(ev.clientX, ev.clientY, m.node, null);
    });
    row.addEventListener('dblclick', function () {
      if (!hasChildren) return;
      state.expanded[m.id] = !isExpandedModel(m, depth);
      renderTree(true);
    });
    row.addEventListener('mouseenter', function () {
      if (state.mode) return;
      state.treeHoverNode = m.node;
    });
    row.addEventListener('mouseleave', function () {
      if (state.treeHoverNode === m.node) state.treeHoverNode = null;
    });

    if (!isSceneRoot(m.node)) {
      row.draggable = true;
      row.addEventListener('dragstart', function (ev) {
        state.treeDrag = m.node;
        clearTreeDropMarks();
        row.classList.add('dragging');
        try {
          ev.dataTransfer.effectAllowed = 'move';
          ev.dataTransfer.setData('text/plain', m.name || '');
        } catch (e) {}
      });
      row.addEventListener('dragend', function () {
        row.classList.remove('dragging');
        state.treeDrag = null;
        clearTreeDropMarks();
      });
    }
    row.addEventListener('dragover', function (ev) {
      if (!state.treeDrag) return;
      var zone = zoneForTreeRow(row, ev, m.node);
      if (!canTreeDrop(state.treeDrag, m.node, zone)) {
        clearTreeDropMarks();
        return;
      }
      ev.preventDefault();
      try { ev.dataTransfer.dropEffect = 'move'; } catch (e) {}
      markTreeDrop(row, zone);
    });
    row.addEventListener('dragleave', function (ev) {
      if (ev.relatedTarget && row.contains(ev.relatedTarget)) return;
      if (state.treeDropRowEl === row) clearTreeDropMarks();
    });
    row.addEventListener('drop', function (ev) {
      if (!state.treeDrag) return;
      var zone = zoneForTreeRow(row, ev, m.node);
      var dragNode = state.treeDrag;
      clearTreeDropMarks();
      if (!canTreeDrop(dragNode, m.node, zone)) return;
      ev.preventDefault();
      ev.stopPropagation();
      reorderTreeNode(dragNode, m.node, zone);
    });
    decorateRow(row, m.node);
    return row;
  }

  function renderTreeWindow(force) {
    var treeEl = state.el && state.el.tree;
    var rows = state.treeRows || [];
    if (!treeEl) return;
    var inner = treeEl.querySelector('.tree-inner');
    if (!inner) return;
    if (!rows.length) return;
    var top = treeEl.scrollTop || 0;
    var viewH = treeEl.clientHeight || 500;
    var overscan = 8;
    var start = Math.max(0, Math.floor(top / TREE_ROW_HEIGHT) - overscan);
    var end = Math.min(rows.length, Math.ceil((top + viewH) / TREE_ROW_HEIGHT) + overscan);
    if (!force && start === state.treeWinStart && end === state.treeWinEnd && state.treeRowsRef === rows) return;
    state.treeWinStart = start;
    state.treeWinEnd = end;
    state.treeRowsRef = rows;
    var tokens = String(state.search || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    state.dcRows = new Map();
    inner.innerHTML = '';
    var frag = document.createDocumentFragment();
    for (var i = start; i < end; i++) frag.appendChild(makeTreeRow(rows[i], i, tokens));
    inner.appendChild(frag);
  }

  function renderTree(force, ensureVisible) {
    var treeEl = state.el && state.el.tree;
    if (!treeEl) return;
    var prevScroll = treeEl.scrollTop;
    var model = buildTreeModel();
    state.treeModel = model;
    var tokens = String(state.search || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    var rows = collectVisibleRows(model, tokens);
    var sig = state.search + '\u0001' + !!state.treeOnlyFav + ':' + !!state.treeOnlyLocked + ':' + !!state.onlyModified + '\u0001' + treeSignature(rows);
    if (!force && sig === state.treeSig) return;
    state.treeSig = sig;
    state.dcRows = new Map();
    state.treeRows = rows;
    var total = state.lastSnapshot && state.lastSnapshot.totalNodes != null ? state.lastSnapshot.totalNodes : rows.length;
    treeEl.innerHTML = '';
    state.treeWinStart = -1;
    state.treeWinEnd = -1;
    state.treeRowsRef = rows;
    if (!model) {
      treeEl.appendChild(make('div', 'tree-empty', '等待 Cocos Creator 场景加载…'));
      setText(state.el.treeCount, '等待场景');
      return;
    }
    if (!rows.length) {
      treeEl.appendChild(make('div', 'tree-empty', tokens.length ? ('没有匹配 “' + String(state.search).trim() + '” 的节点或组件') : T('当前筛选条件下没有节点', 'No nodes match the active filters')));
      setText(state.el.treeCount, '0 匹配');
      return;
    }
    var inner = make('div', 'tree-inner');
    inner.style.height = (rows.length * TREE_ROW_HEIGHT) + 'px';
    treeEl.appendChild(inner);
    treeEl.scrollTop = prevScroll;
    renderTreeWindow(true);
    if (state.el.treeCount) {
      if (tokens.length) setText(state.el.treeCount, rows.length + ' 匹配');
      else setText(state.el.treeCount, rows.length + ' / ' + total + ' 节点');
    }
    if (ensureVisible) {
      var idx = -1;
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].node === state.selected) { idx = i; break; }
      }
      if (idx >= 0) {
        var rowTop = idx * TREE_ROW_HEIGHT;
        var viewH = treeEl.clientHeight || 480;
        if (rowTop < treeEl.scrollTop + 24 || rowTop + TREE_ROW_HEIGHT > treeEl.scrollTop + viewH - 24) {
          treeEl.scrollTop = Math.max(0, rowTop - viewH / 2 + TREE_ROW_HEIGHT / 2);
        }
        renderTreeWindow(false);
      }
    }
    scheduleSaveWorkspace();
  }

  /* ------------------------------------------------------------------ *
   * Inspection / property editing
   * ------------------------------------------------------------------ */
  function componentProperties(comp) {
    var list = [];
    if (!comp) return list;
    var c = cc();
    var skip = {
      enabled: 1, node: 1, uuid: 1, name: 1, _name: 1, __prefab: 1, __scriptAsset: 1,
      _enabled: 1, _objFlags: 1, __editorExtras__: 1, hideFlags: 1, isValid: 1,
      enabledInHierarchy: 1, update: 1, lateUpdate: 1, start: 1, onLoad: 1, onEnable: 1,
      onDisable: 1, onDestroy: 1, onFocusInEditor: 1, onLostFocusInEditor: 1,
      resetInEditor: 1, onRestore: 1
    };
    function descriptorFor(obj, key) {
      var proto = obj;
      while (proto && proto !== Object.prototype) {
        var desc = Object.getOwnPropertyDescriptor(proto, key);
        if (desc) return desc;
        proto = Object.getPrototypeOf(proto);
      }
      return null;
    }
    var keys = new Set();
    for (var prop in comp) keys.add(prop);
    // Creator 3.x exposes e.g. Label.string as a non-enumerable accessor.
    if (modern) for (var proto = Object.getPrototypeOf(comp); proto && proto !== Object.prototype && proto !== (c.Component && c.Component.prototype); proto = Object.getPrototypeOf(proto)) {
      Object.getOwnPropertyNames(proto).forEach(function (name) {
        var d = Object.getOwnPropertyDescriptor(proto, name);
        if (d.get && d.set) keys.add(name);
      });
    }
    for (var key of keys) {
      if (key.charAt(0) === '_' || skip[key]) continue;
      var value;
      try { value = comp[key]; } catch (e) { continue; }
      var t = typeof value;
      if (t === 'function' || t === 'undefined') continue;
      var desc = descriptorFor(comp, key);
      var writable = true;
      if (desc) {
        if ('value' in desc) writable = !!desc.writable;
        else writable = typeof desc.set === 'function';
      }
      if (t === 'number' || t === 'string' || t === 'boolean') {
        list.push({ key: key, kind: t, value: value, editable: writable });
      } else if (value === null) {
        list.push({ key: key, kind: 'null', value: null, editable: false });
      } else if (isSpriteFrame(value)) {
        list.push({ key: key, kind: 'spriteFrame', value: value, editable: false });
      } else if (c && c.Color && value instanceof c.Color) {
        list.push({ key: key, kind: 'color', value: value, editable: writable });
      } else if (Array.isArray(value)) {
        list.push({ key: key, kind: 'array', value: value, editable: writable });
      } else {
        var sk = structuredKind(value);
        if (sk && sk !== 'color') list.push({ key: key, kind: sk, value: value, editable: writable });
        else list.push({ key: key, kind: 'object', value: value, editable: false });
      }
    }
    return list;
  }

  function describeValue(value) {
    if (value == null) return 'null';
    if (Array.isArray(value)) return '[' + value.length + ' 项]';
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return String(value);
    var sk = structuredKind(value);
    if (sk) {
      var fields = structuredFields(sk);
      var parts = [];
      for (var i = 0; i < fields.length; i++) parts.push(formatNumber(Number(value[fields[i]]) || 0));
      return rawClassName(value).replace(/^cc\./, '') + '(' + parts.join(', ') + ')';
    }
    var cn = rawClassName(value) || 'Object';
    var nm = '';
    try { nm = value.name || value._name || ''; } catch (e) {}
    return cn.replace(/^cc\./, '') + (nm ? '(' + nm + ')' : '');
  }

  function isSpriteFrame(value) {
    if (!value) return false;
    var c = cc();
    try {
      if (c && c.SpriteFrame && value instanceof c.SpriteFrame) return true;
    } catch (e) {}
    var n = rawClassName(value);
    return n === 'SpriteFrame' || n === 'cc.SpriteFrame';
  }

  function spriteFrameName(frame) {
    if (!frame) return '';
    try {
      if (frame.name) return String(frame.name);
      if (frame._name) return String(frame._name);
      if (frame.uuid) return String(frame.uuid);
    } catch (e) {}
    return '(未命名 SpriteFrame)';
  }

  function copyText(text, done) {
    function fallback() {
      var ok = false;
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta);
        ta.focus(); ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch (e) {}
      if (done) done(ok);
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { if (done) done(true); }, fallback);
        return;
      }
    } catch (e) {}
    fallback();
  }

  function drawSpriteFramePreview(frame) {
    var canvas = state.el && state.el.assetCanvas;
    if (!canvas) return '预览画布不可用';
    var ctx = canvas.getContext('2d');
    if (!ctx) return '浏览器不支持 Canvas 2D';
    var rect = null;
    try { rect = frame.getRect ? frame.getRect() : frame.rect || frame._rect; } catch (e) {}
    if (!rect) return '无法读取 SpriteFrame 的 rect';
    var W = Math.max(1, Math.round(Number(rect.width) || 0));
    var H = Math.max(1, Math.round(Number(rect.height) || 0));
    var tex = null;
    try { tex = frame.getTexture ? frame.getTexture() : frame.texture || frame._texture; } catch (e) {}
    var img = tex && (tex._image || tex.image || tex._nativeAsset);
    if (modern && img && img.data) img = img.data;
    if (!img) return '纹理图片尚未载入，无法预览';
    var tw = Number(tex.width) || Number(img.width) || 0;
    var th = Number(tex.height) || Number(img.height) || 0;
    if (!(tw > 0) || !(th > 0)) return '纹理尺寸无效，无法预览';
    try { if (typeof frame._calculateUV === 'function') frame._calculateUV(); } catch (e) {}
    var uv = frame.uv;
    if (!uv || uv.length < 8) return 'SpriteFrame 缺少 UV 数据';
    function texPoint(i) { return { x: Number(uv[i]) * tw, y: (1 - Number(uv[i + 1])) * th }; }
    var p0 = texPoint(0), p1 = texPoint(2), p2 = texPoint(4), p3 = texPoint(6);
    var minX = Math.min(p0.x, p1.x, p2.x, p3.x);
    var maxX = Math.max(p0.x, p1.x, p2.x, p3.x);
    var minY = Math.min(p0.y, p1.y, p2.y, p3.y);
    var maxY = Math.max(p0.y, p1.y, p2.y, p3.y);
    var bw = maxX - minX, bh = maxY - minY;
    if (!(bw > 0) || !(bh > 0)) return 'SpriteFrame 区域为空';
    var a00 = (p1.x - p0.x) / W, a10 = (p1.y - p0.y) / W;
    var b00 = (p2.x - p0.x) / H, b10 = (p2.y - p0.y) / H;
    var det = a00 * b10 - a10 * b00;
    if (Math.abs(det) < 1e-8) return 'SpriteFrame 变换不可用';
    var n00 = b10 / det, n01 = -b00 / det, n10 = -a10 / det, n11 = a00 / det;
    var lx = p0.x - minX, ly = p0.y - minY;
    var e = -(n00 * lx + n01 * ly);
    var f = -(n10 * lx + n11 * ly);
    var maxW = Math.min(Math.max(180, global.innerWidth - 110), 1000);
    var maxH = Math.max(160, global.innerHeight - 210);
    var scale = Math.min(maxW / W, maxH / H);
    if (scale > 4) scale = 4;
    if (!(scale > 0.05)) scale = 0.05;
    var outW = Math.max(1, Math.round(W * scale));
    var outH = Math.max(1, Math.round(H * scale));
    canvas.width = outW;
    canvas.height = outH;
    canvas.style.width = outW + 'px';
    canvas.style.height = outH + 'px';
    try {
      ctx.setTransform(scale * n00, scale * n10, scale * n01, scale * n11, scale * e, scale * f);
      ctx.drawImage(img, minX, minY, bw, bh, 0, 0, bw, bh);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    } catch (e2) {
      canvas.hidden = true;
      return '图片绘制失败：' + ((e2 && e2.message) || e2);
    }
    return null;
  }

  function closeSpritePreview() {
    state.spritePreview = null;
    if (state.el && state.el.assetModal) state.el.assetModal.hidden = true;
  }

  function openSpritePreview(frame) {
    if (!isSpriteFrame(frame) || !state.el || !state.el.assetModal) return;
    state.spritePreview = frame;
    var c = cc();
    var name = spriteFrameName(frame);
    setText(state.el.assetTitle, name);
    var meta = 'SpriteFrame';
    try {
      var r = frame.getRect ? frame.getRect() : frame.rect || frame._rect;
      if (r) meta += ' · ' + Math.round(r.width) + ' × ' + Math.round(r.height) + ' px';
      var tex = frame.getTexture ? frame.getTexture() : frame.texture;
      if (tex && tex.width && tex.height) meta += ' · 纹理 ' + tex.width + ' × ' + tex.height;
    } catch (e) {}
    setText(state.el.assetMeta, meta);
    state.el.assetModal.hidden = false;
    state.el.assetCanvas.hidden = false;
    state.el.assetFallback.hidden = true;
    var err = drawSpriteFramePreview(frame);
    if (err) {
      state.el.assetCanvas.hidden = true;
      state.el.assetFallback.hidden = false;
      setText(state.el.assetFallback, err);
    }
    try { state.el.assetCloseBtn.focus({ preventScroll: true }); } catch (e) {}
  }

  function hexFromColor(color) {
    function hx(v) { return ('0' + Math.max(0, Math.min(255, Math.round(v || 0))).toString(16)).slice(-2); }
    return '#' + hx(color.r) + hx(color.g) + hx(color.b);
  }

  function inspectNode(node) {
    if (!node) return { error: 'node not found' };
    var comps = [];
    var nodeComps = componentsOf(node);
    for (var i = 0; i < nodeComps.length; i++) {
      var comp = nodeComps[i];
      if (!comp) continue;
      var props = {};
      componentProperties(comp).forEach(function (p) {
        props[p.key] = (p.value && typeof p.value === 'object' && !Array.isArray(p.value))
          ? describeValue(p.value) : p.value;
      });
      comps.push({ type: rawClassName(comp).replace(/^cc\./, ''), enabled: comp.enabled !== false, properties: props });
    }
    return {
      id: nodeIdOf(node),
      path: nodePath(node), name: node.name, uuid: node.uuid || null,
      active: getNodeActive(node), activeInHierarchy: getNodeActiveInHierarchy(node),
      ...Object.fromEntries(NODE_FIELDS.map(function (f) { return [f.key, readField(node, f.key)]; })),
      childrenCount: childrenOf(node).length,
      children: childrenOf(node).map(function (child) {
        return { name: child.name, path: nodePath(child), active: getNodeActive(child), activeInHierarchy: getNodeActiveInHierarchy(child) };
      }),
      components: comps
    };
  }

  function inspect(path) {
    var node = findNode(path);
    if (!node) return { error: 'node not found', path: path };
    return inspectNode(node);
  }

  function setNode(path, props) {
    var node = findNode(path);
    if (isLocked(node)) return { error: 'node locked', path: path };
    if (!node) return { error: 'node not found', path: path };
    props = props || {};
    var keys = Object.keys(NODE_FIELD_MAP).filter(function (key) { return props[key] != null; });
    for (var key of keys) {
      if (!isFinite(Number(props[key])) || readField(node, key) == null) return { error: '字段不可用或数值无效：' + key };
    }
    keys.forEach(function (key) {
      markNodeFieldInitial(node, key, readField(node, key));
      writeField(node, key, Number(props[key]));
    });
    if (props.active != null && !isSceneRoot(node)) {
      markActiveInitial(node, node.active);
      node.active = !!props.active;
    }
    if (node.emit) node.emit('cc-runtime-stats-node-changed');
    return inspectNode(node);
  }

  function setProperty(path, key, value) {
    var node = findNode(path);
    if (isLocked(node)) return { error: 'node locked', path: path };
    if (!node) return { error: 'node not found', path: path };
    if (arguments.length === 3 && (key === 'active' || Object.hasOwn(NODE_FIELD_MAP, key))) return setNode(path, { [key]: value });
    var parts = arguments.length === 4 ? [key, value] : String(key || '').split('.');
    if (arguments.length === 4) value = arguments[3];
    var target = parts.length === 1 ? node : componentsOf(node).find(function (comp) { return className(comp) === parts[0]; });
    var name = parts[parts.length - 1];
    if (parts.length > 2 || !target || !name || name.charAt(0) === '_' || !['string','number','boolean'].includes(typeof target[name])) {
      return { error: 'property is not writable', path: path, property: key };
    }
    var old = target[name];
    if (typeof old === 'number' && !Number.isFinite(value = Number(value))) return { error: 'invalid number' };
    if (typeof old === 'boolean') value = !!value;
    if (typeof old === 'string') value = String(value);
    try {
      if (target === node) markNodePropInitial(node, name, old);
      else markComponentInitial(target, name, old);
      target[name] = value;
    } catch (e) { return { error: String(e && e.message || e) }; }
    return inspectNode(node);
  }

  function listNodes() {
    var scene = getScene();
    var result = [];
    if (!scene) return result;
    (function visit(node, depth) {
      result.push({ id: nodeIdOf(node), path: nodePath(node), name: node.name, active: getNodeActiveInHierarchy(node), depth: depth });
      childrenOf(node).forEach(function (child) { visit(child, depth + 1); });
    })(scene, 0);
    return result;
  }

  var DIFF_FIELDS = NODE_FIELDS.map(({ key }) => ({ key, name: key }));

  function snapshotComponentProps(node) {
    var out = Object.create(null);
    var comps = componentsOf(node);
    for (var i = 0; i < comps.length; i++) {
      var comp = comps[i];
      if (!comp) continue;
      var cname = rawClassName(comp).replace(/^cc\./, '') || ('Component' + i);
      var prefix = cname + '#' + i;
      try { out[prefix + '.enabled'] = comp.enabled !== false; } catch (e) {}
      var list;
      try { list = componentProperties(comp); } catch (e) { continue; }
      for (var p = 0; p < list.length; p++) {
        var prop = list[p];
        var k = prefix + '.' + prop.key;
        var v = prop.value;
        if (prop.kind === 'number') { if (isFinite(v)) out[k] = Number(v); }
        else if (prop.kind === 'string' || prop.kind === 'boolean') out[k] = v;
        else if (prop.kind === 'color' && v) {
          out[k + '.r'] = Number(v.r); out[k + '.g'] = Number(v.g);
          out[k + '.b'] = Number(v.b); out[k + '.a'] = Number(v.a);
        } else if (prop.kind === 'vec2' || prop.kind === 'size' || prop.kind === 'rect' || prop.kind === 'vec3') {
          var fields = structuredFields(prop.kind);
          for (var f = 0; f < fields.length; f++) out[k + '.' + fields[f]] = Number(v[fields[f]]);
        } else if (prop.kind === 'array') {
          var enc = editableJsonEncode(v);
          if (enc.ok) out[k] = JSON.stringify(enc.value);
        }
      }
    }
    return out;
  }

  function captureNodeState(node) {
    var idx = -1;
    try { idx = node.getSiblingIndex ? node.getSiblingIndex() : -1; } catch (e) {}
    var rec = {
      id: nodeIdOf(node), name: node.name || '(unnamed)', path: nodePath(node),
      parentId: node.parent ? nodeIdOf(node.parent) : '',
      parentPath: node.parent ? nodePath(node.parent) : '',
      siblingIndex: idx,
      active: getNodeActive(node),
      props: snapshotComponentProps(node)
    };
    for (var i = 0; i < DIFF_FIELDS.length; i++) {
      var k = DIFF_FIELDS[i].key;
      try { rec[k] = Number(readField(node, k)); } catch (e) { rec[k] = NaN; }
      if (!isFinite(rec[k])) rec[k] = 0;
    }
    return rec;
  }

  function captureBaseline(auto, silent) {
    var scene = getScene();
    if (!scene) return null;
    var nodes = Object.create(null);
    (function visit(node, depth) {
      if (!node) return;
      var rec = captureNodeState(node);
      rec.depth = depth;
      nodes[rec.id] = rec;
      var kids = childrenOf(node);
      for (var i = 0; i < kids.length; i++) visit(kids[i], depth + 1);
    })(scene, 0);
    state.baseline = {
      time: Date.now(),
      scene: scene.name || '(unnamed)',
      auto: !!auto,
      nodeCount: Object.keys(nodes).length,
      nodes: nodes
    };
    state.baselineAuto = !!auto;
    state.diffSig = '';
    recomputeDiff();
    state.treeSig = '';
    if (!silent) {
      renderTree(true);
      if (state.diffModalOpen) renderDiffModal();
      setStatus('已记录当前 ' + state.baseline.nodeCount + ' 个节点为对比基准', 'ok');
    }
    return state.diff;
  }

  function clearBaseline(silent) {
    var hadBaseline = !!state.baseline;
    state.baseline = null;
    state.baselineAuto = false;
    state.diff = null;
    state.diffById = Object.create(null);
    state.diffSig = '';
    state.treeSig = '';
    if (state.diffModalOpen) closeDiffModal();
    recomputeDiff();
    renderTree(true);
    if (!silent) setStatus(hadBaseline ? '已删除快照基准' : '当前没有快照基准', hadBaseline ? 'ok' : 'warn');
  }

  function recomputeDiff() {
    if (!state.baseline) {
      state.diff = null;
      state.diffById = Object.create(null);
      updateDiffUi();
      return null;
    }
    var scene = getScene();
    var base = state.baseline.nodes;
    var seen = Object.create(null);
    var changes = [];
    var byId = Object.create(null);
    var sceneName = scene ? (scene.name || '(unnamed)') : '(无场景)';
    if (scene) {
      (function visit(node) {
        if (!node) return;
        var id = nodeIdOf(node);
        seen[id] = true;
        var cur = captureNodeState(node);
        var old = base[id];
        if (!old) {
          var added = { id: id, name: cur.name, path: cur.path, status: 'added', change: '新增节点', fields: [] };
          changes.push(added); byId[id] = added;
        } else {
          var fields = [];
          for (var f = 0; f < DIFF_FIELDS.length; f++) {
            var k = DIFF_FIELDS[f].key;
            if (Math.abs(cur[k] - old[k]) > 1e-4) fields.push({ name: k, before: old[k], after: cur[k] });
          }
          var oldProps = old.props || {};
          var curProps = cur.props || {};
          var propKeysObj = Object.create(null);
          for (var pk in curProps) propKeysObj[pk] = true;
          for (var pk2 in oldProps) propKeysObj[pk2] = true;
          for (var pk3 in propKeysObj) {
            var pvOld = oldProps[pk3], pvNew = curProps[pk3];
            if (pvOld === undefined || pvNew === undefined) {
              fields.push({ name: pk3, before: pvOld === undefined ? '(无)' : pvOld, after: pvNew === undefined ? '(无)' : pvNew });
            } else if (typeof pvOld === 'number' && typeof pvNew === 'number') {
              if (Math.abs(pvOld - pvNew) > 1e-4) fields.push({ name: pk3, before: pvOld, after: pvNew });
            } else if (pvOld !== pvNew) {
              fields.push({ name: pk3, before: pvOld, after: pvNew });
            }
          }
          if (cur.active !== old.active) fields.push({ name: 'active', before: old.active, after: cur.active });
          if (cur.parentId !== old.parentId) {
            fields.push({ name: 'parent', before: old.parentPath || old.parentId, after: cur.parentPath || cur.parentId });
          }
          if (cur.siblingIndex !== old.siblingIndex) fields.push({ name: 'siblingIndex', before: old.siblingIndex, after: cur.siblingIndex });
          if (fields.length) {
            var ch = { id: id, name: cur.name, path: cur.path, status: 'changed', change: '属性变化', fields: fields };
            changes.push(ch); byId[id] = ch;
          }
        }
        var kids = childrenOf(node);
        for (var i = 0; i < kids.length; i++) visit(kids[i]);
      })(scene);
    }
    var baseIds = Object.keys(base);
    for (var b = 0; b < baseIds.length; b++) {
      var bid = baseIds[b];
      if (!seen[bid]) {
        var rem = { id: bid, name: base[bid].name, path: base[bid].path, status: 'removed', change: '节点已不存在', fields: [] };
        changes.push(rem); byId[bid] = rem;
      }
    }
    var counts = { added: 0, removed: 0, changed: 0 };
    for (var c = 0; c < changes.length; c++) counts[changes[c].status] += 1;
    var sig = changes.map(function (item) {
      return item.id + ':' + item.status + ':' + item.fields.map(function (x) { return x.name + '=' + x.before + '>' + x.after; }).join(',');
    }).join('|');
    state.diff = {
      scene: sceneName,
      baselineScene: state.baseline.scene,
      baselineTime: state.baseline.time,
      baselineAuto: state.baseline.auto,
      baselineNodeCount: state.baseline.nodeCount,
      totalChanges: changes.length,
      counts: counts,
      changes: changes
    };
    state.diffById = byId;
    if (sig !== state.diffSig) {
      state.diffSig = sig;
      state.treeSig = '';
    }
    updateDiffUi();
    if (state.diffModalOpen) renderDiffModal();
    return state.diff;
  }

  function updateDiffUi() {
    if (!state.el) return;
    var diff = state.diff;
    var total = diff ? diff.totalChanges : 0;
    if (state.el.diffBtn) {
      state.el.diffBtn.textContent = '差异 ' + (diff ? total : '—');
      state.el.diffBtn.classList.toggle('has-diff', !!total);
      state.el.diffBtn.title = diff ? (total + ' 个节点相对基准发生变化，点击查看并复制 JSON') : '尚未记录基准';
    }
    if (state.el.baselineBtn) {
      state.el.baselineBtn.classList.toggle('active', !!state.baseline);
      state.el.baselineBtn.textContent = state.baseline ? '◎ 重记基准' : '◎ 记录基准';
      state.el.baselineBtn.title = state.baseline ? '重新记录当前场景为对比基准' : '记录当前场景为对比基准';
    }
    if (state.el.clearBaselineBtn) {
      state.el.clearBaselineBtn.hidden = !state.baseline;
      state.el.clearBaselineBtn.disabled = !state.baseline;
    }
  }

  function renderDiffModal() {
    if (!state.el || !state.el.diffList) return;
    var wrap = state.el.diffList;
    wrap.innerHTML = '';
    var diff = state.diff;
    if (!diff) {
      if (state.el.diffSub) state.el.diffSub.textContent = '尚未记录基准';
      wrap.appendChild(make('div', 'empty', '尚未记录基准'));
      return;
    }
    if (state.el.diffSub) {
      var bt = new Date(diff.baselineTime);
      var bh = ('0' + bt.getHours()).slice(-2) + ':' + ('0' + bt.getMinutes()).slice(-2) + ':' + ('0' + bt.getSeconds()).slice(-2);
      state.el.diffSub.textContent = '基准 ' + bh + ' · ' +
        diff.baselineNodeCount + ' 节点 · 变化 ' + diff.totalChanges + '（改 ' + diff.counts.changed + ' / 删 ' + diff.counts.removed + ' / 增 ' + diff.counts.added + '）';
    }
    if (state.el.diffFilter) state.el.diffFilter.value = state.diffFilter || 'all';
    if (state.el.diffSearch && state.el.diffSearch.value !== (state.diffSearch || '')) state.el.diffSearch.value = state.diffSearch || '';
    if (!diff.changes.length) {
      wrap.appendChild(make('div', 'diff-empty', '当前场景与基准完全一致。\n已对比 ' + diff.baselineNodeCount + ' 个节点。'));
      return;
    }
    var query = String(state.diffSearch || '').trim().toLowerCase();
    var filter = state.diffFilter || 'all';
    var shown = diff.changes.filter(function (ch) {
      if (filter !== 'all' && ch.status !== filter) return false;
      if (!query) return true;
      if ((ch.name || '').toLowerCase().indexOf(query) !== -1 || (ch.path || '').toLowerCase().indexOf(query) !== -1) return true;
      return ch.fields.some(function (fd) { return String(fd.name).toLowerCase().indexOf(query) !== -1 || String(fd.before).toLowerCase().indexOf(query) !== -1 || String(fd.after).toLowerCase().indexOf(query) !== -1; });
    });
    if (state.el.diffSearchHint) state.el.diffSearchHint.textContent = T('显示 ', 'Showing ') + shown.length + ' / ' + diff.changes.length;
    if (!shown.length) {
      wrap.appendChild(make('div', 'diff-empty', T('没有符合筛选条件的差异。', 'No changes match the current filter.')));
      return;
    }
    shown.forEach(function (ch) {
      var card = make('div', 'diff-card ' + ch.status);
      var head = card.appendChild(make('div', 'diff-card-head'));
      head.appendChild(make('span', 'diff-status', ch.status === 'added' ? '＋ ' : (ch.status === 'removed' ? '－ ' : 'Δ ')));
      var pathEl = head.appendChild(make('span', 'diff-path', (ch.name || '(unnamed)') + '  ·  ' + ch.path));
      pathEl.title = T('点击定位节点', 'Click to locate node');
      pathEl.addEventListener('click', function () {
        var n = findNode(ch.path);
        if (!n) { setStatus(T('节点当前不存在', 'Node no longer exists'), 'warn'); return; }
        state.selected = n; revealNode(n); renderDetail(true); renderTree(true, true);
      });
      var allBtn = head.appendChild(make('button', 'ghost', T('全部还原', 'Revert all')));
      allBtn.type = 'button';
      allBtn.disabled = ch.status !== 'changed' || !ch.fields.length;
      allBtn.title = ch.status === 'changed' ? T('把该节点所有差异字段还原为基准值', 'Restore all changed fields to baseline') : T('节点新增或删除暂不支持直接还原', 'Structural changes cannot be reverted directly');
      allBtn.addEventListener('click', function (ev) { ev.stopPropagation(); restoreDiffFields(ch, ch.fields); });
      if (ch.status === 'added') head.appendChild(make('span', 'history-state', T('新增节点', 'Added node')));
      if (ch.status === 'removed') head.appendChild(make('span', 'history-state', T('节点已删除', 'Removed node')));
      if (ch.fields.length) {
        ch.fields.forEach(function (fd) {
          var line = card.appendChild(make('div', 'diff-field'));
          line.appendChild(make('span', 'df-name', fd.name));
          line.appendChild(make('span', 'df-old', String(fd.before)));
          line.appendChild(make('span', 'df-arrow', '→'));
          line.appendChild(make('span', 'df-new', String(fd.after)));
          line.appendChild(make('span', 'df-spacer'));
          var revert = line.appendChild(make('button', 'ghost', T('还原', 'Revert')));
          revert.type = 'button'; revert.title = T('还原这个字段为基准值', 'Restore this field to baseline');
          revert.addEventListener('click', function () { restoreDiffFields(ch, [fd]); });
        });
      }
      wrap.appendChild(card);
    });
  }

  function diffFieldToPlanItem(ch, fd) {
    var node = findNode(ch.path);
    if (!node) return { error: T('节点当前不存在', 'Node no longer exists') };
    if (isLocked(node)) return { error: T('节点已锁定', 'Node is locked') };
    var name = String(fd.name), raw = fd.before;
    if (name === 'active') return { item: { path: ch.path, kind: 'active', value: raw === true || raw === 'true' } };
    if (Object.hasOwn(NODE_FIELD_MAP, name)) return { item: { path: ch.path, kind: 'node', field: name, value: Number(raw) } };
    if (name === 'parent' || name === 'siblingIndex') return { error: T('结构顺序字段请通过快照恢复', 'Use snapshot restore for structural ordering') };
    var dot = name.indexOf('.');
    if (dot < 1) return { error: T('无法识别的字段：', 'Unknown field: ') + name };
    var prefix = name.slice(0, dot), rest = name.slice(dot + 1);
    var hash = prefix.lastIndexOf('#');
    var typeDisplay = hash > 0 ? prefix.slice(0, hash) : prefix;
    var compIdx = hash > 0 ? Number(prefix.slice(hash + 1)) : -1;
    var list = componentsOf(node), comp = compIdx >= 0 ? list[compIdx] : null;
    if (!comp || rawClassName(comp).replace(/^cc\./, '') !== typeDisplay) {
      comp = list.find(function (c) { return rawClassName(c).replace(/^cc\./, '') === typeDisplay; }) || null;
    }
    if (!comp) return { error: T('找不到对应组件：', 'Component not found: ') + typeDisplay };
    var ordinal = componentOrdinal(node, comp);
    if (rest === 'enabled') {
      return { item: { path: ch.path, kind: 'componentEnabled', type: rawClassName(comp), ordinal: ordinal, value: raw === true || raw === 'true' } };
    }
    var parts = rest.split('.'), propName = parts[0];
    if (!propName || propName.charAt(0) === '_' || !(propName in comp)) return { error: T('找不到对应属性：', 'Property not found: ') + rest };
    try {
      var current = comp[propName], value;
      if (parts.length > 1) {
        value = cloneEditValue(current);
        var sub = parts[1], curSub = value ? value[sub] : null;
        if (typeof curSub === 'number') value[sub] = Number(raw);
        else if (typeof curSub === 'boolean') value[sub] = raw === true || raw === 'true';
        else value[sub] = raw;
      } else if (current && typeof current === 'object') {
        value = typeof raw === 'string' ? editableJsonDecode(JSON.parse(raw)) : cloneEditValue(raw);
      } else if (typeof current === 'number') value = Number(raw);
      else if (typeof current === 'boolean') value = raw === true || raw === 'true';
      else value = raw == null ? raw : String(raw);
      var enc = editableJsonEncode(value);
      if (!enc.ok) return { error: T('该值无法编码：', 'Value cannot be encoded: ') + rest };
      return { item: { path: ch.path, kind: 'component', type: rawClassName(comp), ordinal: ordinal, field: propName, value: enc.value } };
    } catch (e) { return { error: (e && e.message) || String(e) }; }
  }

  function restoreDiffFields(ch, fields) {
    if (!ch || ch.status !== 'changed') { setStatus(T('仅支持还原发生属性变化的节点', 'Only changed node fields can be reverted'), 'warn'); return; }
    var items = [], errors = [];
    (fields || []).forEach(function (fd) {
      var mapped = diffFieldToPlanItem(ch, fd);
      if (mapped.item) items.push(mapped.item); else if (mapped.error) errors.push(fd.name + ': ' + mapped.error);
    });
    if (!items.length) { setStatus(T('没有可还原的字段：', 'Nothing to restore: ') + errors.join('；'), 'warn'); return; }
    var result = applyPlanObject({ format: 'cc-runtime-inspector-plan', version: 1, items: items });
    if (!result.applied) { setStatus(T('还原失败：', 'Restore failed: ') + ((result.errors && result.errors.join('；')) || (errors[0] || '')), 'err'); return; }
    if (errors.length) setStatus(T('已还原 ', 'Restored ') + result.applied + T(' 项，另有跳过：', ' item(s); skipped: ') + errors.join('；'), 'warn');
    else setStatus(T('已还原 ', 'Restored ') + result.applied + T(' 项到基准值', ' item(s) to baseline'), 'ok');
    if (state.diffModalOpen) renderDiffModal();
  }

  function workspacePageKey() {
    try {
      if (typeof location !== 'undefined' && location) return (location.origin || '') + (location.pathname || '');
    } catch (e) {}
    return String(safePageUrl() || 'page');
  }
  function workspaceKeyForScene(scene) {
    if (!scene) return null;
    return WORKSPACE_KEY + '::' + workspacePageKey() + '::' + (scene.uuid || scene.name || 'scene');
  }
  function workspacePaths(set) {
    var paths = [];
    set && set.forEach && set.forEach(function (node) {
      if (editLive(node)) paths.push(nodePath(node));
    });
    return paths.slice(0, 300);
  }
  function collectWorkspace() {
    var expanded = Object.create(null);
    Object.keys(state.expanded || {}).forEach(function (id) { if (state.expanded[id]) expanded[id] = true; });
    return {
      selected: state.selected && editLive(state.selected) ? nodePath(state.selected) : '',
      expanded: expanded,
      panelWidth: state.panelWidth, treeWidth: state.treeWidth,
      labPage: state.labPage || '', search: state.search || '',
      onlyFav: !!state.treeOnlyFav, onlyLocked: !!state.treeOnlyLocked, onlyModified: !!state.onlyModified,
      diffFilter: state.diffFilter || 'all', diffSearch: state.diffSearch || '',
      stars: workspacePaths(editStars), locks: workspacePaths(editLocks),
      group: workspacePaths(editGroup), recent: workspacePaths(new Set(editRecent)),
      labels: state.nodeLabels || {}, notes: state.nodeNotes || {}
    };
  }
  function saveWorkspaceNow() {
    if (state.restoringWorkspace) return;
    var scene = getScene();
    if (!scene) return;
    var key = workspaceKeyForScene(scene);
    if (!key) return;
    if (state.workspaceLoadedKey && state.workspaceLoadedKey !== key) return;
    var data = collectWorkspace();
    state.workspace[key] = data;
    writeStored(key, data);
  }
  function scheduleSaveWorkspace() {
    if (state.restoringWorkspace) return;
    if (!state.workspaceLoadedKey) return;
    if (state.workspaceTimer) clearTimeout(state.workspaceTimer);
    state.workspaceTimer = setTimeout(function () {
      state.workspaceTimer = null;
      saveWorkspaceNow();
    }, 260);
  }
  function restoreWorkspaceForCurrentScene(skipRefresh) {
    var scene = getScene();
    if (!scene) return false;
    var key = workspaceKeyForScene(scene);
    if (!key || state.workspaceLoadedKey === key) return false;
    state.workspaceLoadedKey = key;
    var data = readStored(key, null);
    if (!data || typeof data !== 'object') return false;
    state.restoringWorkspace = true;
    try {
      if (data.expanded && typeof data.expanded === 'object') {
        state.expanded = Object.create(null);
        Object.keys(data.expanded).forEach(function (id) { if (data.expanded[id]) state.expanded[id] = true; });
      }
      state.search = typeof data.search === 'string' ? data.search : '';
      if (state.el && state.el.searchInput) state.el.searchInput.value = state.search;
      state.treeOnlyFav = !!data.onlyFav; state.treeOnlyLocked = !!data.onlyLocked; state.onlyModified = !!data.onlyModified;
      if (state.el) {
        if (state.el.favFilterBtn) state.el.favFilterBtn.classList.toggle('on', state.treeOnlyFav);
        if (state.el.lockFilterBtn) state.el.lockFilterBtn.classList.toggle('on', state.treeOnlyLocked);
        if (state.el.modifiedFilterBtn) state.el.modifiedFilterBtn.classList.toggle('on', state.onlyModified);
      }
      if (data.diffFilter) state.diffFilter = data.diffFilter;
      if (typeof data.diffSearch === 'string') state.diffSearch = data.diffSearch;
      state.nodeLabels = data.labels && typeof data.labels === 'object' ? data.labels : {};
      state.nodeNotes = data.notes && typeof data.notes === 'object' ? data.notes : {};
      ['stars', 'locks', 'group'].forEach(function (name) {
        var target = name === 'stars' ? editStars : (name === 'locks' ? editLocks : editGroup);
        (Array.isArray(data[name]) ? data[name] : []).forEach(function (path) {
          var n = findNode(path);
          if (n && editLive(n) && !isSceneRoot(n) && !(name !== 'locks' && isLocked(n))) target.add(n);
        });
      });
      editRecent = [];
      (Array.isArray(data.recent) ? data.recent : []).forEach(function (path) {
        var n = findNode(path);
        if (n && editLive(n) && editRecent.indexOf(n) < 0) editRecent.push(n);
      });
      var selected = data.selected ? findNode(data.selected) : null;
      if (selected && editLive(selected)) { state.selected = selected; revealNode(selected); }
      state.treeSig = '';
      state.labPage = data.labPage || '';
      if (typeof openLab === 'function' && state.el && state.el.labContent) openLab(state.labPage);
      renderTree(true, true);
      if (state.selected) renderDetail(true);
    } finally { state.restoringWorkspace = false; }
    if (!skipRefresh) refreshEditing();
    return true;
  }
  function restoreWorkspaceNow() {
    if (state.workspaceTimer) { clearTimeout(state.workspaceTimer); state.workspaceTimer = null; }
    saveWorkspaceNow();
    state.workspaceLoadedKey = null;
    return restoreWorkspaceForCurrentScene();
  }

  function loadSnapshots() {
    var arr = readStored(SNAPSHOT_KEY, []);
    state.snapshots = Array.isArray(arr) ? arr.filter(function (s) { return s && s.nodes && typeof s.nodes === 'object'; }).slice(0, 12) : [];
  }
  function saveSnapshots() {
    if (state.snapshots.length > 12) state.snapshots.length = 12;
    var ok = writeStored(SNAPSHOT_KEY, state.snapshots);
    if (!ok) setStatus(T('保存快照失败：浏览器本地存储空间不足', 'Could not save snapshots: local storage is full'), 'err');
    return ok;
  }
  function captureSceneSnapshot(name) {
    var scene = getScene();
    if (!scene) return null;
    var nodes = Object.create(null);
    (function visit(node, depth) {
      var rec = captureNodeState(node);
      rec.depth = depth;
      nodes[rec.id] = rec;
      childrenOf(node).forEach(function (child) { visit(child, depth + 1); });
    })(scene, 0);
    return {
      id: 'snap_' + Date.now().toString(36) + '_' + Math.floor(Math.random() * 1e6).toString(36),
      name: String(name || scene.name || 'snapshot').slice(0, 80), time: Date.now(),
      scene: scene.name || '(unnamed)', page: workspacePageKey(), nodeCount: Object.keys(nodes).length, nodes: nodes
    };
  }
  function renderSnapshots() {
    if (!state.el || !state.el.snapshotsList) return;
    var wrap = state.el.snapshotsList;
    wrap.innerHTML = '';
    var compare = state.snapshotCompare;
    if (compare) {
      var cmpBox = wrap.appendChild(make('div', 'snapshot-compare'));
      var cmpHead = cmpBox.appendChild(make('div', 'snapshot-compare-head'));
      cmpHead.appendChild(make('strong', '', T('对比：', 'Compare: ') + compare.aName + T(' → ', ' → ') + compare.bName));
      cmpHead.appendChild(make('span', '', T('节点变化 ', 'Nodes: ') + (compare.added + compare.removed + compare.changed) + T('（改 ', ' (changed ') + compare.changed + T(' / 增 ', ' / added ') + compare.added + T(' / 删 ', ' / removed ') + compare.removed + T('）· 字段变化 ', ') · fields ') + compare.totalFields));
      var clear = cmpHead.appendChild(make('button', 'ghost', T('清除对比', 'Clear')));
      clear.type = 'button'; clear.addEventListener('click', function () { state.snapshotCompare = null; renderSnapshots(); });
      var list = cmpBox.appendChild(make('div', 'snapshot-compare-list'));
      if (!compare.changes.length) list.appendChild(make('div', 'empty', T('两份快照完全一致', 'Snapshots are identical')));
      compare.changes.slice(0, 250).forEach(function (ch) {
        var card = list.appendChild(make('div', 'diff-card ' + ch.status));
        var line = card.appendChild(make('div', 'diff-card-head'));
        line.appendChild(make('span', 'diff-status', ch.status === 'added' ? '＋ ' : (ch.status === 'removed' ? '－ ' : 'Δ ')));
        line.appendChild(make('span', 'diff-path', (ch.name || '(unnamed)') + '  ·  ' + ch.path));
        ch.fields.slice(0, 80).forEach(function (fd) {
          var fr = card.appendChild(make('div', 'diff-field'));
          fr.appendChild(make('span', 'df-name', fd.name));
          fr.appendChild(make('span', 'df-old', String(fd.before)));
          fr.appendChild(make('span', 'df-arrow', '→'));
          fr.appendChild(make('span', 'df-new', String(fd.after)));
        });
      });
      if (compare.changes.length > 250) cmpBox.appendChild(make('div', 'hint', T('仅显示前 250 个变化节点，共 ', 'Showing first 250 changed nodes of ') + compare.changes.length));
    }
    if (!state.snapshots.length) {
      wrap.appendChild(make('div', 'empty', T('还没有快照。点击右上角“新建快照”保存当前场景。', 'No snapshots yet. Use New snapshot to save the current scene.')));
      return;
    }
    state.snapshots.forEach(function (snap) {
      var row = wrap.appendChild(make('div', 'snapshot-row'));
      var check = row.appendChild(make('input', 'snapshot-check'));
      check.type = 'checkbox'; check.value = snap.id; check.title = T('勾选后点击“对比所选”', 'Select, then click Compare selected');
      check.checked = (state.snapshotCompare && state.snapshotCompare.ids && state.snapshotCompare.ids.indexOf(snap.id) >= 0);
      var info = row.appendChild(make('div', 'snapshot-info'));
      info.appendChild(make('div', 'snapshot-name', snap.name));
      var d = new Date(snap.time);
      var stamp = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
      info.appendChild(make('div', 'snapshot-meta', snap.scene + ' · ' + snap.nodeCount + T(' 节点 · ', ' nodes · ') + stamp));
      var actions = row.appendChild(make('div', 'snapshot-actions'));
      var cur = actions.appendChild(make('button', 'ghost', T('与当前对比', 'Compare current'))); cur.type = 'button';
      cur.addEventListener('click', function () { state.snapshotCompare = compareSnapshotData(snap, captureSceneSnapshot(T('当前场景', 'Current scene')), [snap.id]); renderSnapshots(); });
      var restore = actions.appendChild(make('button', 'ghost', T('恢复', 'Restore'))); restore.type = 'button';
      restore.addEventListener('click', function () { restoreSnapshotData(snap); });
      var rename = actions.appendChild(make('button', 'ghost', T('重命名', 'Rename'))); rename.type = 'button';
      rename.addEventListener('click', function () {
        var next = typeof global.prompt === 'function' ? global.prompt(T('快照名称', 'Snapshot name'), snap.name) : null;
        if (next === null || !String(next).trim()) return;
        snap.name = String(next).trim().slice(0, 80); saveSnapshots(); renderSnapshots();
      });
      var del = actions.appendChild(make('button', 'ghost danger', T('删除', 'Delete'))); del.type = 'button';
      del.addEventListener('click', function () {
        if (typeof global.confirm === 'function' && !global.confirm(T('删除快照“', 'Delete snapshot "') + snap.name + '"?')) return;
        state.snapshots = state.snapshots.filter(function (s) { return s !== snap; });
        saveSnapshots(); renderSnapshots();
      });
      wrap.appendChild(row);
    });
  }
  function openSnapshotsModal() {
    if (!state.el || !state.el.snapshotsModal) return;
    loadSnapshots();
    state.snapshotsModalOpen = true;
    state.el.snapshotsModal.hidden = false;
    renderSnapshots();
  }
  function closeSnapshotsModal() {
    state.snapshotsModalOpen = false;
    if (state.el && state.el.snapshotsModal) state.el.snapshotsModal.hidden = true;
  }
  function createSnapshotFromUi() {
    var scene = getScene();
    if (!scene) { setStatus(T('当前没有场景可保存', 'No scene to snapshot'), 'warn'); return; }
    var d = new Date();
    var stamp = ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    var defaultName = (scene.name || 'scene') + ' ' + stamp;
    var name = typeof global.prompt === 'function' ? global.prompt(T('快照名称', 'Snapshot name'), defaultName) : defaultName;
    if (name === null) return;
    name = String(name || '').trim() || defaultName;
    var snap = captureSceneSnapshot(name);
    if (!snap) return;
    loadSnapshots();
    state.snapshots.unshift(snap);
    if (saveSnapshots()) { renderSnapshots(); setStatus(T('已保存快照：', 'Snapshot saved: ') + snap.name, 'ok'); }
  }
  function compareSelectedSnapshots() {
    loadSnapshots();
    if (!state.el || !state.el.snapshotsList) return;
    var checked = Array.prototype.slice.call(state.el.snapshotsList.querySelectorAll('.snapshot-check:checked')).map(function (el) { return el.value; });
    if (checked.length > 2) { setStatus(T('最多勾选两个快照', 'Select at most two snapshots'), 'warn'); return; }
    if (!checked.length) { setStatus(T('请先勾选 1 个（与当前对比）或 2 个（互相对比）快照', 'Select one snapshot to compare with current, or two to compare each other'), 'warn'); return; }
    var a = state.snapshots.find(function (s) { return s.id === checked[0]; });
    if (!a) { setStatus(T('快照不存在', 'Snapshot not found'), 'warn'); return; }
    var b = checked.length === 2 ? state.snapshots.find(function (s) { return s.id === checked[1]; }) : captureSceneSnapshot(T('当前场景', 'Current scene'));
    if (!b) { setStatus(T('快照不存在', 'Snapshot not found'), 'warn'); return; }
    state.snapshotCompare = compareSnapshotData(a, b, checked.slice());
    renderSnapshots();
  }
  function compareSnapshotData(a, b, ids) {
    if (!a || !b) return null;
    var left = Object.create(null), right = Object.create(null);
    function index(snap, out) { Object.keys(snap.nodes || {}).forEach(function (id) { var rec = snap.nodes[id]; if (rec && rec.path) out[rec.path] = rec; }); }
    index(a, left); index(b, right);
    var result = { aName: a.name || 'A', bName: b.name || 'B', ids: ids || [], changes: [], added: 0, removed: 0, changed: 0, totalFields: 0 };
    Object.keys(left).forEach(function (path) {
      var l = left[path], r = right[path];
      if (!r) { result.removed++; result.changes.push({ path: path, name: l.name, status: 'removed', fields: [] }); return; }
      var fields = [];
      function field(name, lv, rv) { if (JSON.stringify(lv) !== JSON.stringify(rv)) fields.push({ name: name, before: lv, after: rv }); }
      field('active', !!l.active, !!r.active);
      DIFF_FIELDS.forEach(function (fd) { field(fd.name, l[fd.key], r[fd.key]); });
      var keys = Object.keys(l.props || {}).concat(Object.keys(r.props || {})).filter(function (k, i, arr) { return arr.indexOf(k) === i; });
      keys.forEach(function (k) { field(k, (l.props || {})[k], (r.props || {})[k]); });
      if (fields.length) { result.changed++; result.totalFields += fields.length; result.changes.push({ path: path, name: r.name, status: 'changed', fields: fields }); }
    });
    Object.keys(right).forEach(function (path) {
      if (!left[path]) { result.added++; result.changes.push({ path: path, name: right[path].name, status: 'added', fields: [] }); }
    });
    result.changes.sort(function (x, y) { return (x.status === 'added' ? 0 : 1) - (y.status === 'added' ? 0 : 1); });
    return result;
  }
  function restoreSnapshotData(snap) {
    if (!snap) return;
    if (typeof global.confirm === 'function' && !global.confirm(T('将场景恢复到快照“', 'Restore the scene to snapshot "') + snap.name + '"？\n可通过撤销或历史记录回退。')) return;
    var items = [], missing = 0, lockedSkip = 0;
    var scene = getScene();
    if (!scene) { setStatus(T('当前没有场景', 'No scene available'), 'warn'); return; }
    var currentByPath = Object.create(null);
    (function visit(n) { var p = nodePath(n); currentByPath[p] = n; childrenOf(n).forEach(visit); })(scene);
    function push(path, item) { item.path = path; items.push(item); }
    Object.keys(snap.nodes || {}).forEach(function (id) {
      var rec = snap.nodes[id];
      var node = currentByPath[rec.path] || findNode(rec.path);
      if (!node) { missing++; return; }
      if (isLocked(node)) { lockedSkip++; return; }
      var path = nodePath(node);
      if (!isSceneRoot(node) && getNodeActive(node) !== !!rec.active) push(path, { kind: 'active', value: !!rec.active });
      DIFF_FIELDS.forEach(function (fd) {
        var current = readField(node, fd.key);
        if (current == null || !isFinite(Number(current))) return;
        if (Number(current) !== Number(rec[fd.key])) push(path, { kind: 'node', field: fd.key, value: Number(rec[fd.key]) });
      });
      var comps = componentsOf(node);
      for (var i = 0; i < comps.length; i++) {
        var comp = comps[i]; if (!comp) continue;
        var rawType = rawClassName(comp);
        var cname = rawType.replace(/^cc\./, '') || ('Component' + i);
        var prefix = cname + '#' + i, props = rec.props || {};
        var ordinal = componentOrdinal(node, comp);
        if (props[prefix + '.enabled'] !== undefined && !!comp.enabled !== !!props[prefix + '.enabled']) {
          push(path, { kind: 'componentEnabled', type: rawType, ordinal: ordinal, value: !!props[prefix + '.enabled'] });
        }
        var list; try { list = componentProperties(comp); } catch (e) { continue; }
        list.forEach(function (prop) {
          var key = prefix + '.' + prop.key, value, has = false;
          try {
            if (prop.kind === 'number' || prop.kind === 'string' || prop.kind === 'boolean') {
              if (props[key] !== undefined) { value = props[key]; has = true; }
            } else if (prop.kind === 'color') {
              var keys = ['r', 'g', 'b', 'a'];
              if (keys.some(function (k) { return props[key + '.' + k] !== undefined; })) {
                value = cloneEditValue(prop.value || { r: 0, g: 0, b: 0, a: 0 });
                keys.forEach(function (k) { if (props[key + '.' + k] !== undefined) value[k] = Number(props[key + '.' + k]); });
                has = true;
              }
            } else if (prop.kind === 'vec2' || prop.kind === 'size' || prop.kind === 'rect' || prop.kind === 'vec3') {
              var sub = structuredFields(prop.kind);
              if (sub.some(function (k) { return props[key + '.' + k] !== undefined; })) {
                value = cloneEditValue(prop.value || {});
                sub.forEach(function (k) { if (props[key + '.' + k] !== undefined) value[k] = Number(props[key + '.' + k]); });
                has = true;
              }
            } else if (prop.kind === 'array' && typeof props[key] === 'string') {
              value = editableJsonDecode(JSON.parse(props[key])); has = true;
            }
            if (!has) return;
            var targetEnc = editableJsonEncode(value), curEnc = editableJsonEncode(comp[prop.key]);
            if (!targetEnc.ok) return;
            if (curEnc.ok && JSON.stringify(curEnc.value) === JSON.stringify(targetEnc.value)) return;
            push(path, { kind: 'component', type: rawType, ordinal: ordinal, field: prop.key, value: targetEnc.value });
          } catch (e) {}
        });
      }
    });
    if (!items.length) {
      setStatus(T('场景已与快照一致', 'Scene already matches the snapshot') + (missing ? T('（另有 ', ' (matched except ') + missing + T(' 个节点缺失）', ' missing nodes)') : ''), missing ? 'warn' : 'ok');
      return;
    }
    var plan = { format: 'cc-runtime-inspector-plan', version: 1, items: items, __label: T('恢复快照 · ', 'Restore snapshot · ') + snap.name };
    var result = applyPlanObject(plan);
    if (result.applied) {
      renderSnapshots();
      setStatus(T('已恢复 ', 'Restored ') + result.applied + T(' 项', ' item(s)') + (missing ? T('；快照中有 ', '; ') + missing + T(' 个节点当前不存在，未自动重建', ' snapshot nodes are missing and were not recreated') : '') + (lockedSkip ? T('；', '; ') + lockedSkip + T(' 个锁定节点已跳过', ' locked nodes skipped') : ''), missing || lockedSkip ? 'warn' : 'ok');
    } else if (result.errors && result.errors.length) setStatus(T('恢复快照失败：', 'Restore failed: ') + result.errors.join('；'), 'err');
  }

  function renderPlanPreview(plan) {
    if (!state.el || !state.el.planList) return;
    var analysis = analyzePlan(plan);
    var sum = state.el.planSummary, list = state.el.planList;
    sum.innerHTML = ''; list.innerHTML = '';
    sum.appendChild(make('div', '', T('方案场景：', 'Plan scene: ') + String(plan && plan.scene || '-') + T(' · 共 ', ' · total ') + (plan && plan.items ? plan.items.length : 0) + T(' 项', ' item(s)')));
    sum.appendChild(make('div', '', T('可应用 ', 'Ready: ') + analysis.ready + T(' · 跳过 ', ' · skipped ') + analysis.skipped));
    if (analysis.errors.length) sum.appendChild(make('div', 'plan-error', analysis.errors.join('；')));
    analysis.items.slice(0, 800).forEach(function (entry) {
      var row = list.appendChild(make('div', 'plan-row ' + entry.status));
      row.appendChild(make('span', 'plan-status', entry.status === 'ready' ? T('✓ 可应用', '✓ Ready') : T('跳过', 'Skip')));
      var it = entry.item || {};
      row.appendChild(make('span', 'plan-path', String(it.path || '') + '  ·  ' + String(it.kind || '?') + (it.field ? '.' + it.field : '') + (it.type ? ' (' + it.type + (it.ordinal != null ? '#' + it.ordinal : '') + ')' : '') + '  →  ' + String(entry.status === 'ready' ? reportValue(entry.after) : (entry.reason || '')).slice(0, 160)));
    });
    if (analysis.items.length > 800) list.appendChild(make('div', 'hint', T('仅显示前 800 项', 'Showing first 800 items')));
    if (state.el.planApplyBtn) state.el.planApplyBtn.disabled = analysis.ready === 0;
  }
  function exportPlanFromUi() {
    var plan = exportPlanObject();
    if (!plan.items.length) {
      setStatus(state.planStructural ? T('没有可导出的属性修改（结构变更不会进入修改方案）', 'No property changes to export (structural changes are excluded)') : T('还没有可导出的属性修改', 'No property changes to export yet'), 'warn');
      return;
    }
    var d = new Date();
    var stamp = d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2) + '-' + ('0' + d.getHours()).slice(-2) + ('0' + d.getMinutes()).slice(-2);
    downloadBlob('cc-inspector-plan-' + stamp + '.json', JSON.stringify(plan, null, 2), 'application/json;charset=utf-8');
    setStatus(T('已导出修改方案：', 'Plan exported: ') + plan.items.length + T(' 项', ' item(s)') + (plan.notes && plan.notes.structuralChanges ? T('；层级/增删等结构变更未包含', '; structural changes were excluded') : ''), plan.notes && plan.notes.structuralChanges ? 'warn' : 'ok');
  }
  function openPlanModal(plan) {
    state.pendingPlan = plan;
    state.planModalOpen = true;
    if (state.el && state.el.planModal) state.el.planModal.hidden = false;
    renderPlanPreview(plan);
  }
  function closePlanModal() {
    state.planModalOpen = false;
    state.pendingPlan = null;
    if (state.el && state.el.planModal) state.el.planModal.hidden = true;
  }
  function loadPlanFileFromInput(ev) {
    var input = (ev && ev.target) || (state.el && state.el.planFileInput);
    var file = input && input.files && input.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var plan;
      try { plan = JSON.parse(String(reader.result || '')); }
      catch (e) { openPlanModal({}); if (state.el && state.el.planSummary) state.el.planSummary.innerHTML = '<div class="plan-error">' + T('JSON 解析失败：', 'Invalid JSON: ') + String((e && e.message) || e).replace(/</g, '&lt;') + '</div>'; if (state.el && state.el.planApplyBtn) state.el.planApplyBtn.disabled = true; return; }
      openPlanModal(plan);
    };
    reader.onerror = function () { setStatus(T('读取方案文件失败', 'Failed to read plan file'), 'err'); };
    reader.readAsText(file);
    try { input.value = ''; } catch (e) {}
  }
  function applyPreviewedPlan() {
    if (!state.pendingPlan) { setStatus(T('请先选择方案文件', 'Choose a plan file first'), 'warn'); return; }
    var result = applyPlanObject(state.pendingPlan);
    if (result.applied > 0) {
      var skipped = result.skipped || 0;
      closePlanModal();
      if (skipped) showToast(T('已应用 ', 'Applied ') + result.applied + T(' 项，跳过 ', ' item(s), skipped ') + skipped + T(' 项（可在预览中查看原因）', ' item(s) (see preview for reasons)'), { duration: 6500 });
      else showToast(T('已应用 ', 'Applied ') + result.applied + T(' 项修改', ' change(s)'));
    }
  }

  function openDiffModal() {
    if (!state.baseline) recomputeDiff();
    if (!state.diff) {
      setStatus('尚未记录基准，请先点击“记录基准”', 'warn');
      return;
    }
    state.diffModalOpen = true;
    if (state.el && state.el.diffModal) {
      state.el.diffModal.hidden = false;
      renderDiffModal();
    }
  }

  function closeDiffModal() {
    state.diffModalOpen = false;
    if (state.el && state.el.diffModal) state.el.diffModal.hidden = true;
  }

  function getDiffSummary() {
    if (!state.diff) return null;
    return {
      totalChanges: state.diff.totalChanges,
      counts: state.diff.counts,
      baselineScene: state.diff.baselineScene,
      baselineTime: state.diff.baselineTime,
      baselineNodeCount: state.diff.baselineNodeCount,
      changes: state.diff.changes.map(function (c) {
        return { name: c.name, path: c.path, status: c.status, fields: c.fields.map(function (f) { return f.name + ': ' + f.before + ' -> ' + f.after; }) };
      })
    };
  }

  function copyDiffJson() {
    var diff = state.diff || recomputeDiff();
    if (!diff) return;
    var text = JSON.stringify(diff, null, 2);
    copyText(text, function (ok) {
      if (state.el && state.el.copyDiffBtn) {
        state.el.copyDiffBtn.textContent = ok ? '已复制' : '复制失败';
        setTimeout(function () { if (state.el && state.el.copyDiffBtn) state.el.copyDiffBtn.textContent = '复制差异 JSON'; }, 1000);
      }
      setStatus(ok ? '已复制差异 JSON（' + diff.totalChanges + ' 个节点）' : '复制失败，请检查剪贴板权限', ok ? 'ok' : 'err');
    });
  }

  function updateHistoryUi() {
    if (!state.el) return;
    var undoN = state.historyIndex;
    var redoN = state.history.length - state.historyIndex;
    if (state.el.undoBtn) { state.el.undoBtn.disabled = undoN <= 0; state.el.undoBtn.title = '撤销上一步 (Ctrl+Z) · 可撤销 ' + undoN + ' 步'; }
    if (state.el.redoBtn) { state.el.redoBtn.disabled = redoN <= 0; state.el.redoBtn.title = '重做下一步 (Ctrl+Shift+Z) · 可重做 ' + redoN + ' 步'; }
    if (state.el.historyBtn) state.el.historyBtn.textContent = '历史 ' + state.history.length;
    if (state.historyModalOpen) renderHistoryModal();
  }

  function renderHistoryModal() {
    if (!state.el || !state.el.historyList) return;
    var wrap = state.el.historyList;
    wrap.innerHTML = '';
    if (!state.history.length) {
      wrap.appendChild(make('div', 'diff-empty', '还没有修改记录。\nTransform、组件属性、结构化字段和拖动层级都会记录在这里。'));
      return;
    }
    var currentBanner = wrap.appendChild(make('div', 'history-banner'));
    currentBanner.appendChild(make('span', '', T('当前位于第 ', 'Currently after step ') + state.historyIndex + ' / ' + state.history.length + T(' 步', ' step(s)')));
    var nowBtn = currentBanner.appendChild(make('button', 'ghost', T('回到最新', 'Latest')));
    nowBtn.type = 'button'; nowBtn.disabled = state.historyIndex === state.history.length;
    nowBtn.addEventListener('click', function () { jumpToHistory(state.history.length); });
    for (var i = state.history.length - 1; i >= 0; i--) {
      (function (i) {
        var e = state.history[i];
        var applied = i < state.historyIndex;
        var row = make('div', 'history-row' + (applied ? '' : ' undone') + (i === state.historyIndex ? ' current' : ''));
        row.tabIndex = 0; row.setAttribute('role', 'button');
        row.title = (e.targetPath ? e.targetPath + '\n' : '') + T('点击把场景恢复到这一步', 'Click to restore the scene to this step');
        row.appendChild(make('span', 'h-index', '#' + (i + 1)));
        row.appendChild(make('span', 'h-label', e.label || T('修改', 'Edit')));
        row.appendChild(make('span', 'history-state', i === state.historyIndex ? T('当前', 'Current') : (applied ? T('已应用', 'Applied') : T('已撤销', 'Undone'))));
        var time = new Date(e.at || Date.now());
        var hh = ('0' + time.getHours()).slice(-2) + ':' + ('0' + time.getMinutes()).slice(-2) + ':' + ('0' + time.getSeconds()).slice(-2);
        row.appendChild(make('span', 'h-time', hh));
        var jump = function () { jumpToHistory(i + 1); };
        row.addEventListener('click', jump);
        row.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); jump(); } });
        wrap.appendChild(row);
      })(i);
    }
  }

  function openHistoryModal() {
    if (state.el && state.el.historyModal) state.el.historyModal.hidden = false;
    state.historyModalOpen = true;
    renderHistoryModal();
  }

  function closeHistoryModal() {
    state.historyModalOpen = false;
    if (state.el && state.el.historyModal) state.el.historyModal.hidden = true;
  }

  function notifyNodeChanged(node) {
    try { if (node && node.emit) node.emit('cc-runtime-stats-node-changed'); } catch (e) {}
  }

  function structuredKind(value) {
    if (value == null || typeof value !== 'object') return '';
    var c = cc();
    try { if (c && c.Size && value instanceof c.Size) return 'size'; } catch (e) {}
    try { if (c && c.Rect && value instanceof c.Rect) return 'rect'; } catch (e) {}
    try { if (c && c.Color && value instanceof c.Color) return 'color'; } catch (e) {}
    try { if (c && c.Vec3 && value instanceof c.Vec3) return 'vec3'; } catch (e) {}
    try { if (c && c.Vec2 && value instanceof c.Vec2) return 'vec2'; } catch (e) {}
    var name = rawClassName(value).replace(/^cc\./, '');
    if (name === 'Size') return 'size';
    if (name === 'Rect') return 'rect';
    if (name === 'Color') return 'color';
    if (name === 'Vec3') return 'vec3';
    if (name === 'Vec2') return 'vec2';
    return '';
  }

  function structuredFields(kind) {
    if (kind === 'size') return ['width', 'height'];
    if (kind === 'rect') return ['x', 'y', 'width', 'height'];
    if (kind === 'color') return ['r', 'g', 'b', 'a'];
    if (kind === 'vec3') return ['x', 'y', 'z'];
    if (kind === 'vec2') return ['x', 'y'];
    return [];
  }

  function constructStructured(kind, vals) {
    var c = cc();
    try {
      if (kind === 'vec2' && c.Vec2) return new c.Vec2(vals.x, vals.y);
      if (kind === 'size' && c.Size) return new c.Size(vals.width, vals.height);
      if (kind === 'rect' && c.Rect) return new c.Rect(vals.x, vals.y, vals.width, vals.height);
      if (kind === 'vec3' && c.Vec3) return new c.Vec3(vals.x, vals.y, vals.z);
      if (kind === 'color' && c.Color) return new c.Color(vals.r, vals.g, vals.b, vals.a);
    } catch (e) {}
    var out = {};
    var fields = structuredFields(kind);
    for (var i = 0; i < fields.length; i++) out[fields[i]] = vals[fields[i]];
    return out;
  }

  function cloneEditValue(value, depth) {
    if (value == null || typeof value !== 'object') return value;
    if ((depth || 0) > 12) return value;
    var c = cc();
    try { if (c && c.Color && value instanceof c.Color) return new c.Color(value.r, value.g, value.b, value.a); } catch (e) {}
    try { if (c && c.Size && value instanceof c.Size) return new c.Size(value.width, value.height); } catch (e) {}
    try { if (c && c.Rect && value instanceof c.Rect) return new c.Rect(value.x, value.y, value.width, value.height); } catch (e) {}
    try { if (c && c.Vec3 && value instanceof c.Vec3) return new c.Vec3(value.x, value.y, value.z); } catch (e) {}
    try { if (c && c.Vec2 && value instanceof c.Vec2) return new c.Vec2(value.x, value.y); } catch (e) {}
    if (Array.isArray(value)) {
      var arr = [];
      for (var i = 0; i < value.length; i++) arr.push(cloneEditValue(value[i], (depth || 0) + 1));
      return arr;
    }
    return value;
  }

  function structuredSnapshot(value) {
    var kind = structuredKind(value);
    if (!kind) return cloneEditValue(value);
    var fields = structuredFields(kind);
    var out = {};
    for (var i = 0; i < fields.length; i++) out[fields[i]] = Number(value[fields[i]]);
    return out;
  }

  function sameStructured(kind, a, b) {
    if (!a || !b) return false;
    var fields = structuredFields(kind);
    for (var i = 0; i < fields.length; i++) {
      if (Math.abs(Number(a[fields[i]]) - Number(b[fields[i]])) > 1e-9) return false;
    }
    return true;
  }

  function editableJsonEncode(value, stack) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return { ok: true, value: value };
    if (typeof value === 'number') return isFinite(value) ? { ok: true, value: value } : { ok: false };
    if (typeof value !== 'object') return { ok: false };
    var kind = structuredKind(value);
    if (kind) {
      var fields = structuredFields(kind);
      var tagged = { __ccType: kind };
      for (var i = 0; i < fields.length; i++) tagged[fields[i]] = Number(value[fields[i]]);
      return { ok: true, value: tagged };
    }
    if (isSpriteFrame(value)) return { ok: false };
    stack = stack || [];
    if (stack.indexOf(value) !== -1) return { ok: false };
    stack.push(value);
    try {
      if (Array.isArray(value)) {
        var arr = [];
        for (var k = 0; k < value.length; k++) {
          var r = editableJsonEncode(value[k], stack);
          if (!r.ok) return { ok: false };
          arr.push(r.value);
        }
        return { ok: true, value: arr };
      }
      var proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return { ok: false };
      var obj = {};
      var keys = Object.keys(value);
      for (var j = 0; j < keys.length; j++) {
        var one = editableJsonEncode(value[keys[j]], stack);
        if (!one.ok) return { ok: false };
        obj[keys[j]] = one.value;
      }
      return { ok: true, value: obj };
    } finally { stack.pop(); }
  }

  function editableJsonDecode(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'number') {
      if (!isFinite(value)) throw new Error('数字必须是有限值');
      return value;
    }
    if (Array.isArray(value)) {
      var arr = [];
      for (var i = 0; i < value.length; i++) arr.push(editableJsonDecode(value[i]));
      return arr;
    }
    if (typeof value === 'object') {
      if (value.__ccType) {
        var kind = String(value.__ccType);
        var fields = structuredFields(kind);
        if (!fields.length) throw new Error('未知的结构类型：' + kind);
        var vals = {};
        for (var k = 0; k < fields.length; k++) {
          var n = Number(value[fields[k]]);
          if (!isFinite(n)) throw new Error(kind + '.' + fields[k] + ' 必须是有效数字');
          vals[fields[k]] = n;
        }
        return constructStructured(kind, vals);
      }
      var out = {};
      var keys = Object.keys(value);
      for (var j = 0; j < keys.length; j++) {
        if (keys[j] === '__proto__' || keys[j] === 'constructor' || keys[j] === 'prototype') continue;
        out[keys[j]] = editableJsonDecode(value[keys[j]]);
      }
      return out;
    }
    throw new Error('不支持的 JSON 值');
  }

  function encodeEditableText(value) {
    var encoded = editableJsonEncode(value);
    if (!encoded.ok) return null;
    return JSON.stringify(encoded.value, null, 2);
  }

  function componentOrdinal(node, comp) {
    var name = rawClassName(comp), ordinal = 0, list = componentsOf(node);
    for (var i = 0; i < list.length; i++) {
      if (list[i] === comp) return ordinal;
      if (rawClassName(list[i]) === name) ordinal++;
    }
    return -1;
  }
  function planRecord(node, key, record) {
    if (!node || !isNodeAlive(node)) return;
    var bucket = state.planTouched.get(node);
    if (!bucket) { bucket = new Map(); state.planTouched.set(node, bucket); }
    if (!bucket.has(key)) {
      record.path = nodePath(node);
      bucket.set(key, record);
    }
  }
  function markNodeFieldInitial(node, field, initial) {
    if (field === 'active') return markActiveInitial(node, initial);
    if (!NODE_FIELD_MAP[field]) return;
    planRecord(node, 'f:' + field, { kind: 'node', field: field, initial: initial });
  }
  function markActiveInitial(node, initial) {
    if (!node || isSceneRoot(node)) return;
    planRecord(node, 'f:active', { kind: 'active', initial: !!initial });
  }
  function markNodePropInitial(node, field, initial) {
    planRecord(node, 'np:' + field, { kind: 'nodeProp', field: field, initial: cloneEditValue(initial) });
  }
  function markComponentInitial(comp, field, initial) {
    if (!comp || !comp.node) return;
    var ordinal = componentOrdinal(comp.node, comp);
    if (ordinal < 0) return;
    planRecord(comp.node, 'c:' + rawClassName(comp) + '#' + ordinal + '.' + field, {
      kind: 'component', field: field, type: rawClassName(comp), ordinal: ordinal,
      initial: cloneEditValue(initial), comp: comp
    });
  }
  function markComponentEnabledInitial(comp, initial) {
    if (!comp || !comp.node) return;
    var ordinal = componentOrdinal(comp.node, comp);
    if (ordinal < 0) return;
    planRecord(comp.node, 'e:' + rawClassName(comp) + '#' + ordinal, {
      kind: 'componentEnabled', type: rawClassName(comp), ordinal: ordinal,
      initial: !!initial, comp: comp
    });
  }
  function markPlanStructural() { state.planStructural = true; }
  function planValueEqual(a, b) {
    if (a === b) return true;
    if (a == null || b == null) return false;
    try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; }
  }
  function planRecordIsModified(node, rec) {
    if (!node || !rec) return false;
    try {
      var cur;
      if (rec.kind === 'node') cur = readField(node, rec.field);
      else if (rec.kind === 'active') cur = getNodeActive(node);
      else if (rec.kind === 'component' || rec.kind === 'componentEnabled') {
        var comp = rec.comp;
        if (!comp || !isNodeAlive(comp)) return false;
        cur = rec.kind === 'componentEnabled' ? (comp.enabled !== false) : comp[rec.field];
      } else return false;
      return !planValueEqual(cur, rec.initial);
    } catch (e) { return false; }
  }
  function isNodeFieldModified(node, field) {
    var bucket = state.planTouched.get(node);
    if (!bucket) return false;
    return planRecordIsModified(node, bucket.get('f:' + field));
  }
  function isComponentFieldModified(comp, field) {
    if (!comp || !comp.node) return false;
    var bucket = state.planTouched.get(comp.node);
    if (!bucket) return false;
    return planRecordIsModified(comp.node, bucket.get('c:' + rawClassName(comp) + '#' + componentOrdinal(comp.node, comp) + '.' + field));
  }
  function isComponentEnabledModified(comp) {
    if (!comp || !comp.node) return false;
    var bucket = state.planTouched.get(comp.node);
    if (!bucket) return false;
    return planRecordIsModified(comp.node, bucket.get('e:' + rawClassName(comp) + '#' + componentOrdinal(comp.node, comp)));
  }
  function isComponentModified(comp) {
    if (!comp || !comp.node) return false;
    if (isComponentEnabledModified(comp)) return true;
    var props = componentProperties(comp);
    for (var i = 0; i < props.length; i++) if (isComponentFieldModified(comp, props[i].key)) return true;
    return false;
  }

  function planValue(value) {
    var encoded = editableJsonEncode(value);
    return encoded.ok ? JSON.stringify(encoded.value) : null;
  }
  function findComponentByTypeOrdinal(node, typeName, ordinal) {
    var count = 0, list = componentsOf(node);
    for (var i = 0; i < list.length; i++) {
      if (rawClassName(list[i]) !== typeName) continue;
      if (count === ordinal) return list[i];
      count++;
    }
    return null;
  }
  function collectPlan() {
    var items = [], skipped = 0;
    state.planTouched.forEach(function (bucket, node) {
      if (!isNodeAlive(node)) { skipped += bucket.size; return; }
      bucket.forEach(function (rec, key) {
        var path;
        try { path = nodePath(node); } catch (e) { skipped++; return; }
        var current, item = { path: path, nodeName: node.name || '' };
        if (rec.kind === 'node') {
          current = readField(node, rec.field);
          if (current == null) { skipped++; return; }
          item.kind = 'node'; item.field = rec.field; item.value = Number(current);
        } else if (rec.kind === 'active') {
          if (isSceneRoot(node)) { skipped++; return; }
          item.kind = 'active'; item.value = !!node.active; current = item.value;
        } else if (rec.kind === 'nodeProp') {
          if (!(rec.field in node)) { skipped++; return; }
          current = node[rec.field];
          var encNode = editableJsonEncode(current);
          if (!encNode.ok) { skipped++; return; }
          item.kind = 'nodeProp'; item.field = rec.field; item.value = encNode.value;
        } else if (rec.kind === 'component' || rec.kind === 'componentEnabled') {
          var comp = rec.comp && rec.comp.node ? rec.comp : findComponentByTypeOrdinal(node, rec.type, rec.ordinal);
          if (!comp || comp.node !== node || !isNodeAlive(comp)) { skipped++; return; }
          var ord = componentOrdinal(node, comp);
          if (ord < 0) { skipped++; return; }
          item.type = rawClassName(comp); item.ordinal = ord;
          if (rec.kind === 'componentEnabled') {
            current = !!comp.enabled; item.kind = 'componentEnabled'; item.value = current;
          } else {
            current = comp[rec.field];
            var encProp = editableJsonEncode(current);
            if (!encProp.ok) { skipped++; return; }
            item.kind = 'component'; item.field = rec.field; item.value = encProp.value;
          }
        } else { skipped++; return; }
        var initialText = rec.kind === 'componentEnabled' || rec.kind === 'active'
          ? JSON.stringify(!!rec.initial) : planValue(rec.initial);
        var currentText = rec.kind === 'componentEnabled' || rec.kind === 'active'
          ? JSON.stringify(!!item.value) : JSON.stringify(item.value);
        if (initialText === null || currentText === null || initialText === currentText) return;
        items.push(item);
      });
    });
    return { items: items, skipped: skipped };
  }
  function exportPlanObject() {
    var collected = collectPlan(), scene = getScene();
    return {
      format: 'cc-runtime-inspector-plan', version: 1, inspector: VERSION, exportedAt: new Date().toISOString(),
      engine: getEngineInfo(), scene: scene ? scene.name : '-',
      items: collected.items,
      notes: { skippedCount: collected.skipped, structuralChanges: !!state.planStructural }
    };
  }
  function cloneJsonValue(value) { return JSON.parse(JSON.stringify(value)); }
  function analyzePlan(plan) {
    var result = { plan: plan, items: [], errors: [], ready: 0, skipped: 0 };
    if (!plan || typeof plan !== 'object') { result.errors.push(T('文件内容不是有效的 JSON 对象', 'File is not a valid JSON object')); return result; }
    if (plan.format !== 'cc-runtime-inspector-plan') { result.errors.push(T('不是 Runtime Inspector 修改方案（format 不匹配）', 'Not a Runtime Inspector plan (format mismatch)')); return result; }
    if (Number(plan.version) !== 1) { result.errors.push(T('不支持的方案版本：', 'Unsupported plan version: ') + plan.version); return result; }
    if (!Array.isArray(plan.items)) { result.errors.push(T('方案缺少 items 列表', 'Plan has no items list')); return result; }
    plan.items.forEach(function (raw, index) {
      var entry = { index: index, item: raw || {}, status: 'skip', reason: '', node: null, comp: null, before: null, after: null };
      try {
        var item = entry.item;
        if (!item.kind || !item.path) throw new Error(T('缺少 kind 或 path', 'Missing kind or path'));
        var node = findNode(String(item.path));
        if (!node) throw new Error(T('当前场景找不到该路径（可能已删除或改名）', 'Path not found in this scene (removed or renamed?)'));
        if (isLocked(node)) throw new Error(T('目标节点已锁定', 'Target node is locked'));
        entry.node = node;
        if (item.kind === 'node') {
          if (!Object.hasOwn(NODE_FIELD_MAP, item.field) || readField(node, item.field) == null) throw new Error(T('字段不可用：', 'Field unavailable: ') + item.field);
          if (typeof item.value !== 'number' || !isFinite(item.value)) throw new Error(T('需要有限数字：', 'Finite number required: ') + item.field);
          entry.before = readField(node, item.field); entry.after = Number(item.value);
        } else if (item.kind === 'active') {
          if (isSceneRoot(node)) throw new Error(T('场景根节点不能修改激活状态', 'Scene root active state cannot be changed'));
          if (typeof item.value !== 'boolean') throw new Error(T('active 需要 boolean', 'active requires boolean'));
          entry.before = !!node.active; entry.after = item.value;
        } else if (item.kind === 'nodeProp') {
          if (!item.field || !(item.field in node)) throw new Error(T('节点属性不可用：', 'Node property unavailable: ') + item.field);
          var decodedNode = editableJsonDecode(cloneJsonValue(item.value));
          entry.before = cloneEditValue(node[item.field]); entry.after = cloneEditValue(decodedNode);
        } else if (item.kind === 'component' || item.kind === 'componentEnabled') {
          var comp = item.type ? findComponentByTypeOrdinal(node, String(item.type), Number(item.ordinal)) : null;
          if (!comp) throw new Error(T('找不到对应组件：', 'Component not found: ') + (item.type || '?') + ' #' + item.ordinal);
          entry.comp = comp;
          if (item.kind === 'componentEnabled') {
            if (typeof item.value !== 'boolean') throw new Error(T('enabled 需要 boolean', 'enabled requires boolean'));
            entry.before = !!comp.enabled; entry.after = item.value;
          } else {
            if (!item.field || String(item.field).charAt(0) === '_' || !(item.field in comp)) throw new Error(T('属性不可写：', 'Property not writable: ') + item.field);
            entry.before = cloneEditValue(comp[item.field]);
            entry.after = cloneEditValue(editableJsonDecode(cloneJsonValue(item.value)));
          }
        } else throw new Error(T('未知的 kind：', 'Unknown kind: ') + item.kind);
        entry.status = 'ready'; result.ready++;
      } catch (e) { entry.reason = (e && e.message) || String(e); result.skipped++; }
      result.items.push(entry);
    });
    return result;
  }
  function applyResolvedValue(entry, value) {
    var item = entry.item, node = entry.node;
    if (!node || !isNodeAlive(node)) throw new Error(T('节点已销毁', 'Node was destroyed'));
    if (item.kind === 'node') writeField(node, item.field, Number(value));
    else if (item.kind === 'active') node.active = !!value;
    else if (item.kind === 'nodeProp') node[item.field] = cloneEditValue(value);
    else {
      var comp = entry.comp;
      if (!comp || comp.node !== node || !isNodeAlive(comp)) throw new Error(T('组件已不存在', 'Component no longer exists'));
      if (item.kind === 'componentEnabled') comp.enabled = !!value;
      else comp[item.field] = cloneEditValue(value);
      notifyNodeChanged(node);
      return;
    }
    notifyNodeChanged(node);
  }
  function applyPlanObject(plan) {
    var analysis = analyzePlan(plan);
    var ready = analysis.items.filter(function (entry) { return entry.status === 'ready'; });
    if (!ready.length) {
      return { applied: 0, skipped: analysis.skipped, total: plan && plan.items ? plan.items.length : 0, errors: analysis.errors, details: analysis.items };
    }
    var applied = [];
    try {
      ready.forEach(function (entry) {
        var item = entry.item, node = entry.node;
        if (item.kind === 'node') markNodeFieldInitial(node, item.field, entry.before);
        else if (item.kind === 'active') markActiveInitial(node, entry.before);
        else if (item.kind === 'nodeProp') markNodePropInitial(node, item.field, entry.before);
        else if (entry.comp) {
          if (item.kind === 'componentEnabled') markComponentEnabledInitial(entry.comp, entry.before);
          else markComponentInitial(entry.comp, item.field, entry.before);
        }
        applyResolvedValue(entry, entry.after);
        applied.push(entry);
      });
    } catch (e) {
      for (var i = applied.length - 1; i >= 0; i--) { try { applyResolvedValue(applied[i], applied[i].before); } catch (ignored) {} }
      return { applied: 0, skipped: analysis.skipped, total: plan.items.length, errors: [(e && e.message) || String(e)], details: analysis.items, rolledBack: true };
    }
    recordHistory({
      batch: true, label: (plan && plan.__label) || (T('应用修改方案 · ', 'Apply plan · ') + applied.length + T(' 项', ' items')),
      change: { component: 'plan', field: 'plan', items: applied.map(function (entry) {
        return { path: entry.item.path, field: entry.item.field || entry.item.kind, before: reportValue(entry.before), after: reportValue(entry.after) };
      }) },
      undo: function () { applied.slice().reverse().forEach(function (entry) { applyResolvedValue(entry, entry.before); }); },
      redo: function () { applied.forEach(function (entry) { applyResolvedValue(entry, entry.after); }); }
    });
    recomputeDiff();
    state.treeSig = '';
    renderTree(true, true);
    renderDetail(true);
    setStatus(T('已应用修改方案：', 'Plan applied: ') + applied.length + T(' 项', ' items') + (analysis.skipped ? T('，跳过 ', ', skipped ') + analysis.skipped + T(' 项', '') : ''), analysis.skipped ? 'warn' : 'ok');
    return { applied: applied.length, skipped: analysis.skipped, total: plan.items.length, errors: analysis.errors, details: analysis.items };
  }

  function historyEntryLabel(node, text) {
    return (node ? (node.name || '(unnamed)') : '') + (text ? ' · ' + text : '');
  }

  function recordHistory(entry) {
    if (!entry) return;
    entry.id = ++state.historySeq;
    entry.at = Date.now();
    if (!entry.target && entry.node) entry.target = entry.node;
    if (entry.target && !entry.targetPath) {
      try { entry.targetPath = nodePath(entry.target); } catch (e) {}
    }
    if (state.historyIndex < state.history.length) state.history.length = state.historyIndex;
    state.history.push(entry);
    if (state.history.length > 120) state.history.shift();
    state.historyIndex = state.history.length;
    state.treeSig = '';
    updateHistoryUi();
    if (!entry.noToast) {
      showToast(T('已修改：', 'Changed: ') + (entry.label || T('场景', 'Scene')), {
        actionLabel: T('撤销', 'Undo'),
        action: function () {
          if (state.historyIndex > 0 && state.history[state.historyIndex - 1] === entry) undoLast();
          else setStatus(T('该操作已不是最新步骤，请在历史面板中回溯', 'That change is no longer the latest step; use History to jump.'), 'warn');
        }
      });
    }
  }

  function makeCopyName(templateName, parent) {
    var base = (templateName || 'Node') + '_copy';
    var name = base;
    var n = 2;
    while (parent && typeof parent.getChildByName === 'function' && parent.getChildByName(name)) {
      name = base + '_' + n++;
    }
    return name;
  }

  function copySelectedNode() {
    var node = state.selected;
    var c = cc();
    if (!node || !isNodeAlive(node)) {
      setStatus('先在节点树中选中要复制的节点', 'warn');
      return false;
    }
    if (isSceneRoot(node)) {
      setStatus('场景根节点不能复制', 'warn');
      return false;
    }
    if (!c || typeof c.instantiate !== 'function') {
      setStatus('当前引擎不支持节点实例化', 'err');
      return false;
    }
    try {
      var template = c.instantiate(node);
      if (!template) throw new Error('instantiate 返回空');
      state.nodeClipboard = { template: template, name: node.name || 'Node' };
      setStatus('已复制节点 ' + state.nodeClipboard.name + ' · Ctrl+V 粘贴为同级，Ctrl+Shift+V 粘贴为子节点', 'ok');
      return true;
    } catch (e) {
      setStatus('复制节点失败：' + ((e && e.message) || e), 'err');
      return false;
    }
  }

  function pasteCopiedNode(asChild) {
    var clip = state.nodeClipboard;
    var c = cc();
    if (!clip || !clip.template) {
      setStatus('还没有复制节点，先选中节点按 Ctrl+C', 'warn');
      return false;
    }
    if (!c || typeof c.instantiate !== 'function') {
      setStatus('当前引擎不支持节点实例化', 'err');
      return false;
    }
    var target = state.selected;
    var scene = getScene();
    if (!target || !isNodeAlive(target)) target = scene;
    if (!target || !isNodeAlive(target)) {
      setStatus('当前场景不可用，无法粘贴', 'warn');
      return false;
    }
    var parent;
    var index;
    if (isSceneRoot(target) || !target.parent) {
      parent = target;
      index = childrenOf(target).length;
    } else if (asChild) {
      parent = target;
      index = childrenOf(target).length;
    } else {
      parent = target.parent;
      index = target.getSiblingIndex() + 1;
    }
    if (!parent) {
      setStatus('找不到可粘贴的父节点', 'warn');
      return false;
    }
    var clone = null;
    try {
      clone = c.instantiate(clip.template);
      if (!clone) throw new Error('instantiate 返回空');
      clone.name = makeCopyName(clip.name, parent);
      parent.addChild(clone);
      clone.setSiblingIndex(Math.max(0, Math.min(index, childrenOf(parent).length - 1)));
      notifyNodeChanged(clone);
    } catch (e) {
      if (clone && clone.parent) {
        try { clone.parent.removeChild(clone, false); } catch (ignored) {}
      }
      setStatus('粘贴节点失败：' + ((e && e.message) || e), 'err');
      return false;
    }

    var previousSelection = state.selected;
    var pasteParent = parent;
    var pasteIndex = clone.getSiblingIndex();
    function detachClone() {
      if (clone && clone.parent === pasteParent) {
        pasteParent.removeChild(clone, false);
        notifyNodeChanged(pasteParent);
      }
    }
    function attachClone() {
      if (!isNodeAlive(clone)) throw new Error('节点已销毁');
      if (!isNodeAlive(pasteParent)) throw new Error('父节点已销毁');
      if (clone.parent !== pasteParent) pasteParent.addChild(clone);
      clone.setSiblingIndex(Math.max(0, Math.min(pasteIndex, childrenOf(pasteParent).length - 1)));
      notifyNodeChanged(clone);
    }
    markPlanStructural();
    recordHistory({
      label: historyEntryLabel(clone, '粘贴节点'),
      change: { field: 'paste', after: nodePath(clone) },
      target: pasteParent,
      undoFocus: previousSelection,
      redoFocus: clone,
      undo: detachClone,
      redo: attachClone
    });
    invalidateDrawFrame();
    state.selected = clone;
    noteSelection(clone);
    revealNode(clone);
    state.treeSig = '';
    renderTree(true, true);
    renderDetail(true);
    recomputeDiff();
    setStatus('已粘贴节点 ' + (clone.name || '') + ' · Ctrl+Z 撤销', 'ok');
    return true;
  }

  function applyHistoryEntry(entry, redo) {
    if (!entry) return false;
    var target = entry.target;
    if (isLocked(target)) { setStatus('请先解锁目标节点', 'warn'); return false; }
    if (target && !isNodeAlive(target)) {
      setStatus('目标节点已销毁，无法' + (redo ? '重做' : '撤销'), 'warn');
      return false;
    }
    try {
      if (redo) entry.redo(); else entry.undo();
    } catch (e) {
      setStatus((redo ? '重做' : '撤销') + '失败：' + ((e && e.message) || e), 'err');
      return false;
    }
    return true;
  }

  function applyHistory(direction) {
    cancelFieldDrag(); cancelGroup();
    var redo = direction > 0;
    var idx = redo ? state.historyIndex : state.historyIndex - 1;
    if (idx < 0 || idx >= state.history.length) {
      setStatus(redo ? '没有可重做的操作' : '没有可撤销的操作', 'warn');
      return false;
    }
    var entry = state.history[idx];
    if (!applyHistoryEntry(entry, redo)) return false;
    if (entry.change && entry.change.field === 'paste') invalidateDrawFrame();
    state.historyIndex = idx + (redo ? 1 : 0);
    var focus = (redo ? entry.redoFocus : entry.undoFocus) || entry.target;
    if (focus && isNodeAlive(focus) && !isLocked(focus)) {
      state.selected = focus;
      if (!entry.batch) noteSelection(focus);
      revealNode(focus);
      renderDetail(true);
    } else if (entry.batch) renderDetail(true);
    state.treeSig = '';
    recomputeDiff();
    renderTree(true, true);
    updateHistoryUi();
    setStatus((redo ? '已重做：' : '已撤销：') + entry.label, 'ok');
    showToast((redo ? T('已重做：', 'Redone: ') : T('已撤销：', 'Undone: ')) + entry.label, {
      actionLabel: redo ? T('撤销', 'Undo') : T('重做', 'Redo'),
      action: function () { if (redo) undoLast(); else redoLast(); }
    });
    return true;
  }

  function undoLast() { return applyHistory(-1); }
  function redoLast() { return applyHistory(1); }

  function jumpToHistory(targetIndex) {
    cancelFieldDrag(); cancelGroup();
    var target = Math.max(0, Math.min(state.history.length, Math.round(Number(targetIndex) || 0)));
    if (target === state.historyIndex) {
      setStatus(T('当前已在这个历史步骤', 'Already at this history step'), 'warn');
      return true;
    }
    var from = state.historyIndex;
    var moved = 0;
    var focus = null;
    var lastWasRedo = false;
    var lastBatch = false;
    while (state.historyIndex > target) {
      var entry = state.history[state.historyIndex - 1];
      if (!applyHistoryEntry(entry, false)) break;
      if (entry.change && entry.change.field === 'paste') invalidateDrawFrame();
      state.historyIndex--;
      moved++;
      lastWasRedo = false;
      lastBatch = !!entry.batch;
      focus = entry.undoFocus || entry.target;
    }
    while (state.historyIndex < target) {
      var redoEntry = state.history[state.historyIndex];
      if (!applyHistoryEntry(redoEntry, true)) break;
      if (redoEntry.change && redoEntry.change.field === 'paste') invalidateDrawFrame();
      state.historyIndex++;
      moved++;
      lastWasRedo = true;
      lastBatch = !!redoEntry.batch;
      focus = redoEntry.redoFocus || redoEntry.target;
    }
    if (!moved) return false;
    state.historyJumps.push({ at: Date.now(), from: from, to: state.historyIndex });
    if (state.historyJumps.length > 100) state.historyJumps.shift();
    if (focus && isNodeAlive(focus)) {
      state.selected = focus;
      if (!lastBatch && !isLocked(focus)) noteSelection(focus);
      revealNode(focus);
      renderDetail(true);
    } else if (lastBatch) renderDetail(true);
    state.treeSig = '';
    recomputeDiff();
    renderTree(true, true);
    updateHistoryUi();
    if (state.diffModalOpen) renderDiffModal();
    if (state.snapshotsModalOpen) renderHistoryModal();
    setStatus((lastWasRedo ? T('已回到该步之后：', 'Restored to after step: ') : T('已回到该步之前：', 'Restored to before step: ')) + T('第 ', 'step ') + state.historyIndex + T(' 步', '') + (state.historyIndex === target ? '' : T('（部分步骤未能应用）', ' (some steps could not be applied)')), state.historyIndex === target ? 'ok' : 'warn');
    showToast(T('历史已回溯到第 ', 'History restored to step ') + state.historyIndex + T(' 步', ''), {
      actionLabel: T('回到之前', 'Back'),
      action: function () { jumpToHistory(from); }
    });
    return state.historyIndex === target;
  }

  function setStatus(message, kind) {
    var el = state.el && state.el.statusMsg;
    if (!el) return;
    el.textContent = message || '就绪';
    el.className = 'status' + (kind ? ' ' + kind : '');
    if (state.statusTimer) clearTimeout(state.statusTimer);
    state.statusTimer = setTimeout(function () {
      if (state.el && state.el.statusMsg) state.el.statusMsg.textContent = state.mode ? modeStatusText() : '就绪 · 选择左侧节点或使用拾取';
      state.statusTimer = null;
    }, 4500);
  }

  var SETTINGS_KEY = '__ccInspector.settings';
  var SNAPSHOT_KEY = '__ccInspector.snapshots';
  var WORKSPACE_KEY = '__ccInspector.workspace';

  function readStored(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch (e) { return fallback; }
  }
  function writeStored(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (e) { return false; }
  }
  function T(zh, en) { return state.settings.language === 'en' ? (en || zh) : zh; }
  function loadPreferences() {
    var saved = readStored(SETTINGS_KEY, {});
    if (!saved || typeof saved !== 'object') saved = {};
    var defaults = {
      language: 'zh', dock: 'left', treeCollapsed: false, hotkeyMode: 'global', keymap: {},
      canvasContextMenu: true, reportIncludePath: true
    };
    Object.keys(defaults).forEach(function (k) {
      if (saved[k] !== undefined && saved[k] !== null) defaults[k] = saved[k];
    });
    if (defaults.language !== 'en' && defaults.language !== 'zh') defaults.language = 'zh';
    if (defaults.dock !== 'left' && defaults.dock !== 'right') defaults.dock = 'left';
    if (defaults.hotkeyMode === 'within') defaults.hotkeyMode = 'panel';
    if (defaults.hotkeyMode !== 'global' && defaults.hotkeyMode !== 'panel') defaults.hotkeyMode = 'global';
    if (!defaults.keymap || typeof defaults.keymap !== 'object') defaults.keymap = {};
    state.settings = defaults;
  }
  function savePreferences() {
    writeStored(SETTINGS_KEY, state.settings);
  }

  function hideToast() {
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = null;
    if (state.el && state.el.toast) { state.el.toast.classList.remove('show'); state.el.toast.hidden = true; }
  }
  function showToast(message, opts) {
    opts = opts || {};
    if (!state.el || !state.el.toast || !state.el.toastText) return;
    state.el.toast.hidden = false;
    state.el.toastText.textContent = message;
    var action = state.el.toastAction;
    action.hidden = !opts.action;
    if (opts.action) {
      action.textContent = opts.actionLabel || T('撤销', 'Undo');
      action.onclick = function () {
        hideToast();
        if (opts.action) opts.action();
      };
    } else {
      action.onclick = null;
    }
    state.el.toast.classList.add('show');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(hideToast, opts.duration || 5200);
  }

  function downloadBlob(filename, content, mime) {
    var blob = new Blob([content], { type: mime || 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { try { a.remove(); } catch (e) {} URL.revokeObjectURL(url); }, 800);
  }
  function copyToClipboard(text, okMessage) {
    var fallback = function () {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand('copy');
        ta.remove();
        setStatus(ok ? (okMessage || T('已复制', 'Copied')) : T('复制失败，请手动选择文本复制', 'Copy failed; select and copy manually'), ok ? 'ok' : 'err');
      } catch (e) { setStatus(T('复制失败：', 'Copy failed: ') + (e && e.message || e), 'err'); }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { setStatus(okMessage || T('已复制', 'Copied'), 'ok'); }, fallback);
    } else fallback();
  }
  function safePageUrl() {
    try {
      if (typeof location === 'undefined' || !location) return 'unknown';
      var u = new URL(location.href);
      return state.settings.reportIncludePath ? (u.origin + u.pathname) : u.origin;
    } catch (e) { try { return String(location.href || 'unknown').split(/[?#]/)[0]; } catch (ignored) { return 'unknown'; } }
  }
  function collectEnvironment() {
    var snap = state.lastSnapshot || null;
    var info = { inspector: VERSION, time: new Date().toISOString(), url: safePageUrl(), userAgent: navigator.userAgent, platform: navigator.platform || '', language: navigator.language || '', engine: getEngineInfo(), scene: getScene() ? getScene().name : '-' };
    if (snap) {
      info.snapshot = { nodes: snap.nodes, active: snap.active, activeRenderers: snap.activeRenderers, drawCalls: snap.drawCalls, nodeDCSource: snap.nodeDCSource || null, mappedDrawCalls: snap.mappedDrawCalls };
    }
    return info;
  }
  function environmentMarkdown(env) {
    env = env || collectEnvironment();
    return [
      '# Cocos Runtime Inspector 诊断报告',
      '',
      '| 项目 | 信息 |', '| --- | --- |',
      '| Inspector 版本 | ' + env.inspector + ' |',
      '| 导出时间 | ' + env.time + ' |',
      '| 页面地址 | ' + env.url + ' |',
      '| 浏览器 / 平台 | ' + env.userAgent + ' |',
      '| 引擎 | ' + env.engine + ' |',
      '| 场景 | ' + env.scene + ' |',
      ''
    ].join('\n');
  }



  /* ------------------------------------------------------------------ *
   * Preferences, language, shortcuts and command palette
   * ------------------------------------------------------------------ */
  var DEFAULT_SETTINGS = { language: 'zh', dock: 'left', treeCollapsed: false, hotkeyMode: 'global', keymap: {}, canvasContextMenu: true, reportIncludePath: true };
  var SHORTCUT_DEFS = [
    { id: 'pick', label: '拾取', key: 'q' }, { id: 'move', label: '移动', key: 'w' },
    { id: 'rotate', label: '旋转', key: 'e' }, { id: 'scale', label: '缩放', key: 'r' },
    { id: 'rect', label: '矩形', key: 't' }, { id: 'transform', label: '变换', key: 'y' },
    { id: 'box', label: '框选', key: 'b' }, { id: 'help', label: '帮助', key: '?' },
    { id: 'hide', label: '显示/隐藏工作台', key: 'f8' }, { id: 'palette', label: '命令面板', key: 'mod+shift+p' },
    { id: 'undo', label: '撤销', key: 'mod+z' }, { id: 'redo', label: '重做', key: 'mod+shift+z' }
  ];

  function resetSettingsToDefault() {
    state.settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    savePreferences();
    applyPreferences();
  }

  function populateSettingsForm() {
    var el = state.el;
    if (!el || !el.settingLanguage) return;
    el.settingLanguage.value = state.settings.language;
    el.settingDock.value = state.settings.dock;
    el.settingHotkeyMode.value = state.settings.hotkeyMode;
    if (el.settingTreeCollapsed) el.settingTreeCollapsed.checked = !!state.settings.treeCollapsed;
    el.settingContextMenu.checked = state.settings.canvasContextMenu !== false;
    el.settingReportPath.checked = state.settings.reportIncludePath !== false;
  }

  function applySettingsForm() {
    var el = state.el;
    if (!el) return;
    state.settings.language = el.settingLanguage.value === 'en' ? 'en' : 'zh';
    state.settings.dock = el.settingDock.value === 'right' ? 'right' : 'left';
    state.settings.hotkeyMode = el.settingHotkeyMode.value === 'panel' ? 'panel' : 'global';
    if (el.settingTreeCollapsed) state.settings.treeCollapsed = !!el.settingTreeCollapsed.checked;
    state.settings.canvasContextMenu = !!el.settingContextMenu.checked;
    state.settings.reportIncludePath = !!el.settingReportPath.checked;
    savePreferences();
    applyPreferences();
    setStatus(T('设置已保存', 'Settings saved'), 'ok');
  }

  function normalizeShortcutCombo(ev) {
    var key = ev.key;
    if (!key || key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Meta' || key === 'CapsLock') return '';
    var mods = [];
    if (ev.ctrlKey || ev.metaKey) mods.push('mod');
    if (ev.altKey) mods.push('alt');
    if (ev.shiftKey && key !== '?') mods.push('shift');
    var k = key === ' ' ? 'space' : key.toLowerCase();
    mods.push(k);
    return mods.join('+');
  }

  function shortcutFor(id) {
    var def = SHORTCUT_DEFS.find(function (d) { return d.id === id; });
    var mapped = state.settings && state.settings.keymap ? state.settings.keymap[id] : '';
    return mapped || (def ? def.key : '');
  }

  function shortcutActionForEvent(ev) {
    if (!state.settings) return null;
    var combo = normalizeShortcutCombo(ev);
    if (!combo) return null;
    for (var i = 0; i < SHORTCUT_DEFS.length; i++) {
      if (shortcutFor(SHORTCUT_DEFS[i].id) === combo) return SHORTCUT_DEFS[i].id;
    }
    return null;
  }

  function renderShortcutEditor() {
    var el = state.el;
    if (!el || !el.shortcutEditor) return;
    el.shortcutEditor.innerHTML = '';
    SHORTCUT_DEFS.forEach(function (def) {
      var row = make('div', 'shortcut-row');
      var label = row.appendChild(make('span', 'shortcut-label', T(def.label, {
        '拾取': 'Pick', '移动': 'Move', '旋转': 'Rotate', '缩放': 'Scale', '矩形': 'Rect',
        '变换': 'Transform', '框选': 'Box select', '帮助': 'Help', '显示/隐藏工作台': 'Show / hide',
        '命令面板': 'Command palette'
      }[def.label] || def.label)));
      var input = row.appendChild(make('input', 'shortcut-input'));
      input.type = 'text'; input.readOnly = true; input.value = shortcutFor(def.id);
      input.setAttribute('aria-label', label.textContent + ' shortcut');
      input.addEventListener('focus', function () { state.recordingShortcut = true; input.value = T('请按键…', 'Press keys…'); });
      input.addEventListener('blur', function () { state.recordingShortcut = false; input.value = shortcutFor(def.id); });
      input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Tab') { state.recordingShortcut = false; return; }
        ev.preventDefault(); ev.stopPropagation();
        if (ev.key === 'Escape') { input.blur(); return; }
        var combo = normalizeShortcutCombo(ev);
        if (!combo) return;
        state.settings.keymap[def.id] = combo;
        savePreferences(); input.blur(); renderShortcutEditor();
        setStatus(T('快捷键已更新；如冲突，前面的操作优先', 'Shortcut updated; earlier actions win on conflicts'), 'ok');
      });
      var reset = row.appendChild(make('button', 'mini-btn', T('恢复', 'Reset')));
      reset.type = 'button'; reset.title = T('恢复默认按键', 'Reset to default');
      reset.addEventListener('click', function () {
        delete state.settings.keymap[def.id]; savePreferences(); renderShortcutEditor();
      });
      el.shortcutEditor.appendChild(row);
    });
  }

  function openModalNode(node) {
    if (!node) return;
    node.hidden = false;
    if (node.tagName === 'DIALOG' && node.showModal) { try { node.showModal(); } catch (e) {} }
  }
  function closeModalNode(node) {
    if (!node) return;
    node.hidden = true;
    if (node.tagName === 'DIALOG' && node.close) { try { node.close(); } catch (e) {} }
  }

  function openSettingsModal() {
    if (!state.el || !state.el.settingsModal) return;
    cancelPickHold();
    populateSettingsForm(); renderShortcutEditor();
    state.settingsOpen = true;
    openModalNode(state.el.settingsModal);
    state.el.settingsCloseBtn.focus();
  }
  function closeSettingsModal() {
    state.settingsOpen = false; state.recordingShortcut = false;
    closeModalNode(state.el && state.el.settingsModal);
    if (state.el && state.el.settingsBtn) state.el.settingsBtn.focus();
  }

  var UI_TEXT_EN = {
    '总节点': 'Nodes', '活跃': 'Active', '活跃渲染': 'Render active', '本帧渲染': 'Rendered', '每DC节点': 'Nodes / DC',
    '场景': 'Scene', '编辑': 'Edit', '触摸布局': 'Touch layout', '性能': 'Perf', '资源': 'Assets',
    '拾取': 'Pick', '移动': 'Move', '旋转': 'Rotate', '缩放': 'Scale', '矩形': 'Rect', '变换': 'Transform',
    '刷新': 'Refresh', '复制': 'Copy', '撤销': 'Undo', '重做': 'Redo', '记录基准': 'Set baseline',
    '差异': 'Diff', '历史': 'History', '复制差异 JSON': 'Copy diff JSON', '复制名称': 'Copy name',
    '关闭': 'Close', '取消': 'Cancel', '应用': 'Apply', '保存': 'Save', '重置': 'Reset', '更多': 'More',
    '属性': 'Properties', '组件': 'Components', '节点': 'Nodes', '节点树': 'Node tree', '操作': 'Actions',
    '收藏当前': 'Favourite', '锁定所选': 'Lock', '解锁': 'Unlock', '全部折叠': 'Collapse all', '全部展开': 'Expand all',
    '搜索节点/组件': 'Search nodes / components', '设置': 'Settings', '命令': 'Commands',
    '新建快照': 'New snapshot', '对比所选': 'Compare selected', '导出方案': 'Export plan', '导入方案': 'Import plan',
    '应用方案': 'Apply plan', '保存选择组': 'Save group', '恢复选择': 'Restore selection', '批量应用': 'Apply to group',
    '帮助': 'Help', '快捷键': 'Shortcuts', '隐藏': 'Hide', '显示': 'Show', '暂停游戏': 'Pause game', '继续游戏': 'Resume game',
    '停止': 'Stop', '方向': 'Axis', '世界': 'World', '本地': 'Local', '重记基准': 'Reset baseline', '删除基准': 'Delete baseline',
    '语言': 'Language', '界面语言': 'Interface language', '面板停靠': 'Dock panel', '左侧': 'Left', '右侧': 'Right',
    '快捷键作用域': 'Shortcut scope', '全局': 'Global', '面板内': 'In panel', '网页右键菜单': 'Web page context menu',
    '恢复默认设置': 'Reset settings', '下载 JSON': 'Download JSON', '复制兼容 JSON': 'Copy compatible JSON',
    '复制 AI 摘要': 'Copy AI summary', '筛选': 'Filter', '搜索': 'Search', '展开': 'Expand', '折叠': 'Collapse',
    '上移': 'Move up', '下移': 'Move down', '平移': 'Move', '中文': '中文', 'English': 'English', '视图': 'View',
    '基线': 'Baseline', '快照': 'Snapshots', '诊断': 'Diagnose', '更多操作': 'More actions', '就绪': 'Ready'
  };
  var UI_TEXT_REPLACEMENTS = [
    ['已应用', 'Applied '], ['已撤销', 'Undone '], ['未应用', 'Not applied '], ['未撤销', 'Not undone '],
    ['修改 ', 'Edit '], ['新增节点', 'Add node'], ['删除节点', 'Delete node'], ['节点 ', 'node '],
    ['字段', ' field'], ['属性', ' property'], ['选择', 'Select '], ['已复制', 'Copied: '],
    ['已记录基准', 'Baseline recorded'], ['暂无', 'None'], ['尚未', 'Not yet ']
  ];
  function translateUiText(src) {
    if (!src) return src;
    var lead = src.match(/^\s*/)[0], trail = src.match(/\s*$/)[0];
    var body = src.slice(lead.length, src.length - trail.length);
    if (UI_TEXT_EN[body]) return lead + UI_TEXT_EN[body] + trail;
    var out = body;
    UI_TEXT_REPLACEMENTS.forEach(function (pair) { if (out.indexOf(pair[0]) !== -1) out = out.split(pair[0]).join(pair[1]); });
    return lead + out + trail;
  }
  function translateTextNode(node) {
    var en = state.settings && state.settings.language === 'en';
    if (!en) {
      if (node.__i18nSrc != null && node.nodeValue === node.__i18nOut) { node.nodeValue = node.__i18nSrc; node.__i18nOut = null; node.__i18nSrc = null; }
      return;
    }
    if (node.__i18nOut != null && node.nodeValue === node.__i18nOut) return;
    var src = node.nodeValue;
    if (!src || !src.trim()) return;
    var out = translateUiText(src);
    if (out !== src) { node.__i18nSrc = src; node.__i18nOut = out; node.nodeValue = out; }
  }
  function translateElementAttrs(el) {
    if (!el || !el.getAttribute) return;
    ['title', 'placeholder', 'aria-label'].forEach(function (attr) {
      var val = el.getAttribute(attr);
      if (!val) return;
      if (!el.__i18nAttrs) el.__i18nAttrs = {};
      var en = state.settings && state.settings.language === 'en';
      if (en) {
        if (el.__i18nAttrs[attr] && val === el.__i18nAttrs[attr].out) return;
        var translated = translateUiText(val);
        if (translated !== val) { el.__i18nAttrs[attr] = { src: val, out: translated }; el.setAttribute(attr, translated); }
      } else if (el.__i18nAttrs[attr]) {
        el.setAttribute(attr, el.__i18nAttrs[attr].src); delete el.__i18nAttrs[attr];
      }
    });
  }
  function translateDom(root) {
    if (!root || !root.querySelectorAll || typeof document === 'undefined') return;
    try {
      translateElementAttrs(root);
      var all = root.querySelectorAll('*');
      for (var i = 0; i < all.length; i++) translateElementAttrs(all[i]);
      var walker = document.createTreeWalker(root, 4, null, false);
      var node;
      while ((node = walker.nextNode())) {
        var parent = node.parentNode;
        if (parent && parent.tagName === 'STYLE') continue;
        translateTextNode(node);
      }
    } catch (e) {}
  }
  function applyLanguage() {
    var el = state.el;
    if (!el || !el.panel || !el.panel.setAttribute) return;
    el.panel.setAttribute('lang', state.settings.language === 'en' ? 'en' : 'zh-CN');
    if (el.panel.dataset) el.panel.dataset.lang = state.settings.language;
    if (state.langObserver) { try { state.langObserver.disconnect(); } catch (e) {} state.langObserver = null; }
    translateDom(el.panel);
    if (state.settings.language === 'en' && typeof MutationObserver !== 'undefined') {
      var ui = el.panel;
      state.langObserver = new MutationObserver(function (mutations) {
        if (state.settings.language !== 'en') return;
        mutations.forEach(function (m) {
          if (m.type === 'characterData') translateTextNode(m.target);
          else if (m.type === 'attributes') translateElementAttrs(m.target);
          else { for (var i = 0; i < m.addedNodes.length; i++) { var n = m.addedNodes[i]; if (n.nodeType === 1) translateDom(n); else if (n.nodeType === 3) translateTextNode(n); } }
        });
      });
      try { state.langObserver.observe(ui, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'placeholder', 'aria-label'] }); } catch (e) {}
    }
  }
  function applyPreferences() {
    var el = state.el;
    if (!el) return;
    if (el.panel && el.panel.classList) {
      el.panel.classList.toggle('dock-right', state.settings.dock === 'right');
      el.panel.classList.toggle('dock-left', state.settings.dock !== 'right');
      el.panel.classList.toggle('tree-collapsed', !!state.settings.treeCollapsed);
    }
    if (el.favFilterBtn) { el.favFilterBtn.classList.toggle('on', state.treeOnlyFav === true); el.favFilterBtn.setAttribute('aria-pressed', String(state.treeOnlyFav === true)); }
    if (el.lockFilterBtn) { el.lockFilterBtn.classList.toggle('on', state.treeOnlyLocked === true); el.lockFilterBtn.setAttribute('aria-pressed', String(state.treeOnlyLocked === true)); }
    if (el.modifiedFilterBtn) { el.modifiedFilterBtn.classList.toggle('on', !!state.onlyModified); el.modifiedFilterBtn.setAttribute('aria-pressed', String(!!state.onlyModified)); }
    syncGameShift();
    populateSettingsForm(); renderShortcutEditor(); applyLanguage();
  }

  /* ------------------------------------------------------------------ *
   * Command palette
   * ------------------------------------------------------------------ */
  function getCommands() {
    var cmds = [
      { id: 'help', group: T('帮助', 'Help'), title: T('打开快捷键帮助', 'Open shortcuts help'), keywords: 'help keys', run: toggleHelp },
      { id: 'settings', group: T('设置', 'Settings'), title: T('打开设置', 'Open settings'), keywords: 'settings preferences language dock', run: openSettingsModal },
      { id: 'pause', group: T('游戏', 'Game'), title: T('暂停 / 继续游戏', 'Pause / resume game'), keywords: 'pause resume', run: function () { togglePauseGame(); } },
      { id: 'snapshots', group: T('快照', 'Snapshots'), title: T('打开快照列表', 'Open snapshots'), keywords: 'snapshot compare', run: openSnapshotsModal },
      { id: 'baseline', group: T('差异', 'Diff'), title: T('记录 / 重记基准', 'Record baseline'), keywords: 'baseline diff', run: captureBaseline },
      { id: 'diff', group: T('差异', 'Diff'), title: T('打开差异对比', 'Open diff'), keywords: 'diff compare', run: openDiffModal },
      { id: 'history', group: T('历史', 'History'), title: T('打开编辑历史', 'Open history'), keywords: 'history undo redo', run: openHistoryModal },
      { id: 'undo', group: T('历史', 'History'), title: T('撤销', 'Undo'), keywords: 'undo', run: undoLast },
      { id: 'redo', group: T('历史', 'History'), title: T('重做', 'Redo'), keywords: 'redo', run: redoLast },
      { id: 'exportPlan', group: T('方案', 'Plan'), title: T('导出方案 JSON', 'Export plan JSON'), keywords: 'export plan json', run: exportPlanFromUi },
      { id: 'importPlan', group: T('方案', 'Plan'), title: T('导入并预览方案 JSON', 'Import & preview plan JSON'), keywords: 'import plan json', run: function () { if (state.el && state.el.planFileInput) { state.el.planFileInput.value = ''; state.el.planFileInput.click(); } } },
      { id: 'report', group: T('诊断', 'Diagnostics'), title: T('导出诊断报告', 'Export diagnostic report'), keywords: 'report diagnostics environment', run: exportDiagnosisReport },
      { id: 'copyReport', group: T('诊断', 'Diagnostics'), title: T('复制环境摘要', 'Copy environment summary'), keywords: 'report summary copy', run: copyDiagnosisSummary },
      { id: 'expand', group: T('节点树', 'Tree'), title: T('展开全部节点', 'Expand all'), keywords: 'expand tree', run: function () { if (state.el && state.el.expandAllBtn) state.el.expandAllBtn.click(); } },
      { id: 'collapse', group: T('节点树', 'Tree'), title: T('折叠全部节点', 'Collapse all'), keywords: 'collapse tree', run: function () { if (state.el && state.el.collapseAllBtn) state.el.collapseAllBtn.click(); } },
      { id: 'clearFilters', group: T('节点树', 'Tree'), title: T('清除节点筛选', 'Clear tree filters'), keywords: 'filter clear', run: function () { state.treeOnlyFav = false; state.treeOnlyLocked = false; state.onlyModified = false; if (state.el) { if (state.el.searchInput) state.el.searchInput.value = ''; if (state.el.favFilterBtn) { state.el.favFilterBtn.classList.remove('on'); state.el.favFilterBtn.setAttribute('aria-pressed', 'false'); } if (state.el.lockFilterBtn) { state.el.lockFilterBtn.classList.remove('on'); state.el.lockFilterBtn.setAttribute('aria-pressed', 'false'); } if (state.el.modifiedFilterBtn) { state.el.modifiedFilterBtn.classList.remove('on'); state.el.modifiedFilterBtn.setAttribute('aria-pressed', 'false'); } } state.treeSig = ''; renderTree(true, true); } },
      { id: 'copySelected', group: T('编辑', 'Edit'), title: T('复制选中节点', 'Copy selected node'), keywords: 'copy clone node', run: function () { if (state.selected) copySelectedNode(state.selected); } },
      { id: 'theme', group: T('外观', 'Appearance'), title: T('打开外观设置', 'Appearance settings'), keywords: 'theme color palette', run: openSettingsModal }
    ];
    SHORTCUT_DEFS.forEach(function (def) {
      if (def.id === 'pick') cmds.push({ id: 'cmd-pick', group: T('画面操作', 'Viewport'), title: T('进入拾取模式', 'Start pick mode'), keywords: 'pick select ' + shortcutFor('pick'), run: function () { startPickHold('key'); } });
      if (def.id === 'hide') cmds.push({ id: 'cmd-hide', group: T('视图', 'View'), title: T('显示 / 隐藏工作台', 'Toggle workbench'), keywords: 'hide show ' + shortcutFor('hide'), run: toggle });
    });
    return cmds;
  }
  function openCommandPalette() {
    if (!state.el || !state.el.commandModal) return;
    cancelPickHold(); closeContextMenu();
    state.cmdOpen = true; state.commandIndex = 0;
    state.el.commandModal.hidden = false;
    state.el.commandInput.value = '';
    renderCommandPalette(); state.el.commandInput.focus();
  }
  function closeCommandPalette() {
    state.cmdOpen = false;
    if (state.el && state.el.commandModal) state.el.commandModal.hidden = true;
    if (state.el && state.el.paletteBtn) state.el.paletteBtn.focus();
  }
  function renderCommandPalette() {
    var el = state.el;
    if (!el || !el.commandList) return;
    var q = (el.commandInput.value || '').trim().toLowerCase();
    var all = getCommands();
    state.commandFiltered = all.filter(function (c) { return !q || (c.title + ' ' + c.group + ' ' + c.keywords).toLowerCase().indexOf(q) !== -1; });
    if (state.commandIndex >= state.commandFiltered.length) state.commandIndex = Math.max(0, state.commandFiltered.length - 1);
    el.commandList.innerHTML = '';
    if (!state.commandFiltered.length) {
      el.commandList.appendChild(make('div', 'cmd-empty', T('没有匹配的命令', 'No matching commands')));
      return;
    }
    state.commandFiltered.forEach(function (cmd, idx) {
      var row = make('button', 'cmd-row' + (idx === state.commandIndex ? ' active' : ''));
      row.type = 'button';
      row.appendChild(make('span', 'cmd-title', cmd.title));
      row.appendChild(make('span', 'cmd-group', cmd.group));
      row.addEventListener('mouseenter', function () { if (state.commandIndex !== idx) { state.commandIndex = idx; highlightCommandRow(); } });
      row.addEventListener('click', function () { executeCommand(cmd.id); });
      el.commandList.appendChild(row);
    });
  }
  function highlightCommandRow() {
    var el = state.el;
    if (!el || !el.commandList) return;
    var rows = el.commandList.querySelectorAll('.cmd-row');
    for (var i = 0; i < rows.length; i++) {
      rows[i].classList.toggle('active', i === state.commandIndex);
      if (i === state.commandIndex && typeof rows[i].scrollIntoView === 'function') { try { rows[i].scrollIntoView({ block: 'nearest' }); } catch (e) {} }
    }
  }
  function executeCommand(id) {
    var cmd = getCommands().find(function (c) { return c.id === id; });
    if (state.cmdOpen) closeCommandPalette();
    if (cmd && typeof cmd.run === 'function') {
      try { cmd.run(); } catch (e) { setStatus(T('命令执行失败：', 'Command failed: ') + ((e && e.message) || e), 'err'); }
    }
  }

  /* ------------------------------------------------------------------ *
   * Web page node context menu
   * ------------------------------------------------------------------ */
  function closeContextMenu() {
    if (state.el && state.el.contextMenu) state.el.contextMenu.hidden = true;
  }
  function bindContextMenuDismiss() {
    if (state.contextDismissBound) return;
    state.contextDismissBound = true;
    global.addEventListener('pointerdown', function (ev) {
      var el = state.el;
      if (!el || !el.contextMenu || el.contextMenu.hidden) return;
      var path = ev.composedPath ? ev.composedPath() : [];
      if (path.indexOf(el.contextMenu) === -1) closeContextMenu();
    }, true);
    global.addEventListener('blur', closeContextMenu);
    global.addEventListener('resize', closeContextMenu);
  }
  function contextMenuItem(parent, label, fn, disabled) {
    var btn = parent.appendChild(make('button', 'context-item', label));
    btn.type = 'button'; btn.disabled = !!disabled;
    btn.addEventListener('click', function (ev) { ev.preventDefault(); ev.stopPropagation(); closeContextMenu(); if (!btn.disabled) fn(); });
    return btn;
  }
  function showContextMenu(x, y, node, candidates) {
    var el = state.el;
    if (!el || !el.contextMenu) return;
    bindContextMenuDismiss();
    var menu = el.contextMenu;
    menu.innerHTML = '';
    menu.appendChild(make('div', 'context-title', node.name || T('未命名节点', 'Unnamed node')));
    if (candidates && candidates.length > 1) {
      contextMenuItem(menu, T('选择下一重叠节点（', 'Select next overlapping (') + candidates.length + T(' 个）', ')'), function () {
        var idx = candidates.indexOf(state.selected); var next = candidates[(idx + 1) % candidates.length];
        state.selected = next; noteSelection(next); revealNode(next); renderDetail(true); renderTree(true, true); recomputeDiff();
      });
    }
    contextMenuItem(menu, T('复制节点', 'Copy node'), function () { copySelectedNode(state.selected); });
    contextMenuItem(menu, T('粘贴为同级节点', 'Paste as sibling'), function () { pasteCopiedNode(state.selected, false); }, !hasCopiedNode());
    contextMenuItem(menu, T('粘贴为子节点', 'Paste as child'), function () { pasteCopiedNode(state.selected, true, true); }, !hasCopiedNode());
    contextMenuItem(menu, T('复制节点路径', 'Copy node path'), function () { copyText(nodePath(node), function () { setStatus(T('已复制节点路径', 'Node path copied'), 'ok'); }); });
    contextMenuItem(menu, T('复制节点名称', 'Copy node name'), function () { copyText(String(node.name || ''), function () { setStatus(T('已复制节点名称', 'Node name copied'), 'ok'); }); });
    contextMenuItem(menu, T('复制节点 UUID', 'Copy node UUID'), function () {
      var uuid = node.uuid || node._uuid || node._id || node.id || '';
      if (!uuid) return setStatus(T('该节点没有可用 UUID', 'This node has no UUID'), 'warn');
      copyText(String(uuid), function () { setStatus(T('已复制节点 UUID', 'Node UUID copied'), 'ok'); });
    });
    contextMenuItem(menu, T('复制节点信息', 'Copy node info'), function () {
      var info = CCStats.inspect(nodePath(node)); copyText(typeof info === 'string' ? info : JSON.stringify(info, null, 2), function () { setStatus(T('已复制节点信息', 'Node info copied'), 'ok'); });
    });
    contextMenuItem(menu, T('在节点树中定位', 'Locate in node tree'), function () {
      openLab(''); revealNode(node); renderTree(true, true); renderDetail(true);
    });
    contextMenuItem(menu, T('在资源中定位', 'Locate in assets'), function () { if (typeof openLab === 'function') openLab('resources'); });
    contextMenuItem(menu, T('只选同级节点', 'Select siblings only'), function () {
      if (!node.parent) return setStatus(T('场景根节点没有同级节点', 'The scene root has no siblings'), 'warn');
      selectEditSet(childrenOf(node.parent));
    }, !node.parent);
    contextMenuItem(menu, editStars.has(node) ? T('取消收藏节点', 'Remove from favourites') : T('收藏节点', 'Add to favourites'), function () {
      if (!editStars.delete(node)) editStars.add(node);
      scheduleSaveWorkspace(); renderTree(true, true); refreshEditing();
    });
    contextMenuItem(menu, getNodeActive(node) ? T('暂时隐藏节点', 'Hide node') : T('显示节点', 'Show node'), function () {
      if (isLocked(node)) return setStatus(T('节点已锁定，请先解锁', 'Node is locked; unlock it first'), 'warn');
      setNode(nodePath(node), { active: !getNodeActive(node) });
      renderTree(true, true); renderDetail(true); refreshEditing();
    }, isSceneRoot(node));
    contextMenuItem(menu, T('锁定 / 解锁节点', 'Lock / unlock node'), function () {
      if (editLocks.has(node)) editLocks.delete(node); else editLocks.add(node);
      scheduleSaveWorkspace(); renderTree(true, true); renderDetail(true); refreshEditing();
    });
    menu.hidden = false;
    var rect = menu.getBoundingClientRect ? menu.getBoundingClientRect() : { width: 220, height: 300 };
    var left = Math.max(8, Math.min(x, (global.innerWidth || 1280) - rect.width - 8));
    var top = Math.max(8, Math.min(y, (global.innerHeight || 800) - rect.height - 8));
    menu.style.left = left + 'px'; menu.style.top = top + 'px';
  }
  function handleGlobalContextMenu(ev) {
    if (!state.visible || !state.settings || state.settings.canvasContextMenu === false) return;
    var el = state.el; if (!el || !el.contextMenu) return;
    var path = ev.composedPath ? ev.composedPath() : [];
    if (path.indexOf(el.panel) !== -1) return;
    for (var i = 0; i < path.length; i++) {
      var n = path[i];
      if (n && n.tagName && (/^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName) || n.isContentEditable)) return;
    }
    if (state.cmdOpen || state.settingsOpen || state.snapshotsModalOpen || state.planModalOpen) return;
    var cands = [];
    try { cands = hitTestCandidates(ev.clientX, ev.clientY) || []; } catch (e) { return; }
    if (!cands.length) return;
    ev.preventDefault(); ev.stopPropagation();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
    var node = cands[0];
    state.selected = node; noteSelection(node);
    try { revealNode(node); } catch (e) {}
    renderDetail(true); renderTree(true, true); recomputeDiff();
    try { updateHighlight(); } catch (e) {}
    showContextMenu(ev.clientX, ev.clientY, node, cands);
  }

  function applyComponentValue(comp, key, oldValue, newValue, kind, inputEl) {
    if (comp && isLocked(comp.node)) return false;
    if (!comp || !isNodeAlive(comp.node)) return false;
    var oldSnap = cloneEditValue(oldValue);
    var newSnap = cloneEditValue(newValue);
    var compName = rawClassName(comp).replace(/^cc\./, '') || '组件';
    try {
      markComponentInitial(comp, key, oldValue);
      comp[key] = cloneEditValue(newSnap);
      notifyNodeChanged(comp.node);
      recordHistory({
        label: historyEntryLabel(comp.node, compName + '.' + key),
        change: { component: compName, field: key, before: reportValue(oldSnap), after: reportValue(newSnap) },
        target: comp.node,
        undo: function () { comp[key] = cloneEditValue(oldSnap); notifyNodeChanged(comp.node); },
        redo: function () { comp[key] = cloneEditValue(newSnap); notifyNodeChanged(comp.node); }
      });
      setStatus('已修改 ' + compName + '.' + key, 'ok');
      recomputeDiff();
      return true;
    } catch (e) {
      try { comp[key] = cloneEditValue(oldSnap); } catch (ignored) {}
      setStatus('修改失败：' + (e && e.message || e), 'err');
      if (inputEl) {
        inputEl.classList.add('invalid');
        setTimeout(function () { if (inputEl) inputEl.classList.remove('invalid'); }, 700);
      }
      return false;
    }
  }

  function applyComponentProp(comp, key, kind, rawValue, inputEl) {
    var c = cc();
    var oldValue = comp[key];
    var newValue;
    try {
      if (kind === 'boolean') {
        newValue = !!rawValue;
      } else if (kind === 'number') {
        newValue = Number(String(rawValue).trim());
        if (!isFinite(newValue)) throw new Error('请输入有效数字');
      } else if (kind === 'string') {
        newValue = String(rawValue);
      } else if (kind === 'color') {
        var hex = String(rawValue || '#000000');
        var rr = parseInt(hex.slice(1, 3), 16) || 0;
        var gg = parseInt(hex.slice(3, 5), 16) || 0;
        var bb = parseInt(hex.slice(5, 7), 16) || 0;
        newValue = new c.Color(rr, gg, bb, oldValue.a);
      } else {
        return;
      }
    } catch (e) {
      setStatus('修改失败：' + ((e && e.message) || e), 'err');
      if (inputEl) inputEl.classList.add('invalid');
      return;
    }
    applyComponentValue(comp, key, oldValue, newValue, kind, inputEl);
  }

  function applyComponentStructured(comp, key, kind, fieldsValues, inputEl) {
    var oldValue = comp[key];
    if (!oldValue) return false;
    var newValue = constructStructured(kind, fieldsValues);
    if (sameStructured(kind, oldValue, newValue)) return false;
    return applyComponentValue(comp, key, oldValue, newValue, kind, inputEl);
  }

  function applyComponentEnabled(comp, checked) {
    if (isLocked(comp.node)) return;
    var old = comp.enabled !== false;
    if (old === !!checked) return;
    markComponentEnabledInitial(comp, old);
    comp.enabled = !!checked;
    notifyNodeChanged(comp.node);
    recordHistory({
      label: historyEntryLabel(comp.node, rawClassName(comp).replace(/^cc\./, '') + (checked ? ' 启用' : ' 禁用')),
      change: { component: rawClassName(comp), field: 'enabled', before: old, after: !!checked },
      target: comp.node,
      undo: function () { comp.enabled = old; notifyNodeChanged(comp.node); },
      redo: function () { comp.enabled = !!checked; notifyNodeChanged(comp.node); }
    });
    setStatus('已' + (checked ? '启用' : '禁用') + '组件 ' + rawClassName(comp).replace(/^cc\./, ''), 'ok');
    renderTree(true);
  }

  function makeStructuredInput(comp, prop) {
    var kind = prop.kind;
    var fields = structuredFields(kind);
    var box = make('div', 'prop-ctrl struct-ctrl');
    var inputs = {};
    for (var i = 0; i < fields.length; i++) {
      (function (field) {
        var wrap = make('label', 'struct-field');
        wrap.appendChild(make('span', 'struct-label', field === 'width' ? 'w' : (field === 'height' ? 'h' : field)));
        var input = document.createElement('input');
        input.type = 'text'; input.inputMode = 'decimal'; input.autocomplete = 'off'; input.spellcheck = false;
        input.className = 'prop-input struct-input';
        input.value = formatNumber(Number(prop.value[field]) || 0);
        input.title = prop.key + '.' + field;
        input.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
          else if (ev.key === 'Escape') { ev.preventDefault(); renderDetail(true); }
        });
        input.addEventListener('change', function () {
          var current = comp[prop.key] || prop.value;
          var vals = {};
          for (var k = 0; k < fields.length; k++) {
            var n = Number(String(inputs[fields[k]].value).trim());
            if (!isFinite(n)) {
              setStatus('请输入有效数字', 'err');
              input.classList.add('invalid');
              setTimeout(function () { input.classList.remove('invalid'); }, 700);
              return;
            }
            vals[fields[k]] = n;
          }
          if (!applyComponentStructured(comp, prop.key, kind, vals, input)) {
            for (var r = 0; r < fields.length; r++) inputs[fields[r]].value = formatNumber(Number((comp[prop.key] || current)[fields[r]]) || 0);
          } else {
            var val = comp[prop.key];
            for (var q = 0; q < fields.length; q++) inputs[fields[q]].value = formatNumber(Number(val[fields[q]]) || 0);
          }
        });
        inputs[field] = input;
        wrap.appendChild(input);
        box.appendChild(wrap);
      })(fields[i]);
    }
    return box;
  }

  function openArrayEditor(comp, prop) {
    var text = encodeEditableText(prop.value);
    if (text == null) {
      setStatus('该数组包含 SpriteFrame / 类实例等不可 JSON 化的值，暂不支持编辑', 'warn');
      return;
    }
    state.arrayEdit = { comp: comp, key: prop.key, label: rawClassName(comp).replace(/^cc\./, '') + '.' + prop.key };
    if (state.el && state.el.jsonModal) {
      setText(state.el.jsonModalTitle, '编辑数组 · ' + state.arrayEdit.label + ' (' + prop.value.length + ' 项)');
      state.el.jsonModalText.value = text;
      state.el.jsonModalError.textContent = '';
      state.el.jsonModal.hidden = false;
      try { state.el.jsonModalText.focus(); state.el.jsonModalText.setSelectionRange(0, 0); } catch (e) {}
    }
  }

  function closeArrayEditor() {
    state.arrayEdit = null;
    if (state.el && state.el.jsonModal) state.el.jsonModal.hidden = true;
  }

  function applyArrayEditor() {
    var edit = state.arrayEdit;
    if (!edit || !state.el || !state.el.jsonModal) return;
    try {
      var parsed = JSON.parse(state.el.jsonModalText.value);
      if (!Array.isArray(parsed)) throw new Error('根节点必须是数组 [...]');
      var decoded = editableJsonDecode(parsed);
      var oldValue = edit.comp[edit.key];
      var oldText = JSON.stringify(editableJsonEncode(oldValue).value);
      var newText = JSON.stringify(editableJsonEncode(decoded).value);
      if (oldText === newText) { closeArrayEditor(); setStatus('数组内容没有变化', 'ok'); return; }
      if (!applyComponentValue(edit.comp, edit.key, oldValue, decoded, 'array', state.el.jsonModalText)) return;
      closeArrayEditor();
      if (state.selected) renderDetail(true);
    } catch (e) {
      state.el.jsonModalError.textContent = 'JSON 无效：' + ((e && e.message) || e);
    }
  }

  function makePropInput(comp, prop) {
    if (prop.kind === 'boolean') {
      var cb = document.createElement('input');
      cb.type = 'checkbox'; cb.className = 'prop-check'; cb.checked = !!prop.value;
      cb.title = prop.key;
      cb.addEventListener('change', function () { applyComponentProp(comp, prop.key, 'boolean', cb.checked, cb); });
      return cb;
    }
    if (prop.kind === 'color') {
      var box = make('div', 'prop-ctrl');
      var ci = document.createElement('input');
      ci.type = 'color'; ci.className = 'prop-color'; ci.value = hexFromColor(prop.value); ci.title = prop.key;
      var code = make('span', 'prop-color-code', hexFromColor(prop.value) + '/' + prop.value.a);
      ci.addEventListener('change', function () { applyComponentProp(comp, prop.key, 'color', ci.value, ci); code.textContent = ci.value + '/' + prop.value.a; });
      box.appendChild(code); box.appendChild(ci);
      return box;
    }
    if (prop.kind === 'array') {
      var abox = make('div', 'prop-ctrl');
      var abtn = make('button', 'ghost array-edit-btn', '编辑 [' + prop.value.length + ']');
      abtn.type = 'button';
      abtn.title = '以 JSON 编辑数组';
      abtn.addEventListener('click', function (ev) { ev.stopPropagation(); openArrayEditor(comp, prop); });
      abox.appendChild(abtn);
      return abox;
    }
    if (prop.kind === 'vec2' || prop.kind === 'size' || prop.kind === 'rect' || prop.kind === 'vec3') {
      return makeStructuredInput(comp, prop);
    }
    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'prop-input';
    input.title = prop.key;
    if (prop.kind === 'number') { input.inputMode = 'decimal'; input.value = formatNumber(prop.value); }
    else input.value = String(prop.value == null ? '' : prop.value);
    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
      else if (ev.key === 'Escape') {
        ev.preventDefault();
        if (prop.kind === 'number') input.value = formatNumber(Number(comp[prop.key]) || 0);
        else input.value = String(comp[prop.key] == null ? '' : comp[prop.key]);
        input.blur();
      }
    });
    input.addEventListener('change', function () {
      applyComponentProp(comp, prop.key, prop.kind, input.value, input);
    });
    return input;
  }

  function buildComponentCard(comp, index) {
    var card = make('div', 'comp-card');
    var head = make('div', 'comp-head');
    var chev = make('span', 'comp-chevron', '▾');
    var title = make('div', 'comp-title');
    var cname = rawClassName(comp).replace(/^cc\./, '') || 'Component';
    title.appendChild(make('span', '', cname));
    title.title = rawClassName(comp);
    var enabled = make('label', 'comp-enabled');
    var ecb = document.createElement('input');
    ecb.type = 'checkbox'; ecb.checked = comp.enabled !== false;
    ecb.addEventListener('click', function (ev) { ev.stopPropagation(); });
    ecb.addEventListener('change', function () { applyComponentEnabled(comp, ecb.checked); });
    enabled.appendChild(ecb); enabled.appendChild(document.createTextNode('启用'));
    head.appendChild(chev); head.appendChild(title); head.appendChild(enabled);
    card.appendChild(head);

    var body = make('div', 'comp-body');
    var props = componentProperties(comp);
    if (state.detailOnlyModified) props = props.filter(function (prop) { return isComponentFieldModified(comp, prop.key); });
    if (state.detailOnlyModified && !props.length && !isComponentEnabledModified(comp)) return null;
    if (!props.length) body.appendChild(make('div', 'prop-empty', state.detailOnlyModified ? '该组件的启用状态已修改' : '没有可显示的公开展示属性'));
    for (var i = 0; i < props.length; i++) {
      (function (prop) {
        var row = make('div', 'prop-row');
        var key = make('div', 'prop-key', prop.key);
        key.title = prop.key + ' · ' + prop.kind;
        row.appendChild(key);
        if (prop.editable) {
          row.appendChild(makePropInput(comp, prop));
        } else if (prop.kind === 'spriteFrame') {
          var sfCtrl = make('div', 'prop-ctrl sprite-frame-ctrl');
          var sfName = spriteFrameName(prop.value);
          var sfBtn = make('button', 'sprite-frame-name', sfName);
          sfBtn.type = 'button';
          sfBtn.title = '点击预览 SpriteFrame 图片\n' + sfName;
          sfBtn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            openSpritePreview(prop.value);
          });
          var sfCopy = make('button', 'sprite-copy', '⧉');
          sfCopy.type = 'button';
          sfCopy.title = '复制 SpriteFrame 名称';
          sfCopy.setAttribute('aria-label', '复制 SpriteFrame 名称');
          sfCopy.addEventListener('click', function (ev) {
            ev.stopPropagation();
            copyText(sfName, function (ok) {
              setStatus(ok ? '已复制 SpriteFrame 名称：' + sfName : '复制失败', ok ? 'ok' : 'err');
            });
          });
          sfCtrl.appendChild(sfBtn);
          sfCtrl.appendChild(sfCopy);
          row.appendChild(sfCtrl);
        } else {
          var ro = make('div', 'prop-ro', describeValue(prop.value));
          ro.title = describeValue(prop.value);
          row.appendChild(ro);
        }
        body.appendChild(row);
      })(props[i]);
    }
    card.appendChild(body);
    var isRender = false;
    try { var c = cc(); isRender = !!(c && c.RenderComponent && comp instanceof c.RenderComponent); } catch (e) {}
    if (!(isRender || index < 2)) card.classList.add('collapsed');
    head.addEventListener('click', function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest('.comp-enabled')) return;
      card.classList.toggle('collapsed');
    });
    return card;
  }

  function renderComponents(node) {
    var wrap = state.el.components;
    if (!wrap) return;
    wrap.innerHTML = '';
    var comps = componentsOf(node);
    var shown = 0;
    for (var ci = 0; ci < comps.length; ci++) {
      if (!comps[ci]) continue;
      if (state.detailOnlyModified && !isComponentModified(comps[ci])) continue;
      var card = buildComponentCard(comps[ci], ci);
      if (card) { wrap.appendChild(card); shown++; }
    }
    setText(state.el.compCount, state.detailOnlyModified ? ('已修改 ' + shown + ' / ' + comps.length + ' 个组件') : (comps.length + ' 个组件'));
    if (!comps.length) {
      wrap.appendChild(make('div', 'prop-empty', '该节点没有挂载组件'));
      return;
    }
    if (state.detailOnlyModified && !shown) wrap.appendChild(make('div', 'prop-empty', '该节点没有已修改的组件'));
  }

  // Union each draw once per ancestor, including collapsed branches. Compute only
  // for displayed frames, not on every engine render or every tree row.
  function subtreeDraws(f, node) {
    if (!f.subtrees) {
      var tree = f.subtrees = new Map();
      f.nodeDC.forEach(function (ids, child) {
        ids.forEach(function (id) {
          for (var n = child; n; n = n.parent) {
            var seen = tree.get(n);
            if (!seen) tree.set(n, seen = new Set());
            if (seen.has(id)) break;
            seen.add(id);
          }
        });
      });
    }
    return f.subtrees.get(node);
  }

  function updateDcBadge(el, node) {
    var f = state.lastFrame, ready = f && f.nodeDCReady;
    var size = ready && subtreeDraws(f, node), own = ready && f.nodeDC.get(node);
    var count = size ? size.size : 0;
    var unit = ready && f.dcSource === 'batch' ? '批次' : 'DC';
    var text = unit + ' ' + (!ready ? '—' : f.partial ? (count ? '≥' + count : '—') : count);
    var title = ready ? '子树去重' + unit + '：' + count + ' · 自身：' + (own ? own.size : 0) + ' · 共享项不可相加' : '等待渲染帧或无法归属';
    if (ready && f.partial) title = '部分绘制未归属，仅显示已知下限 · ' + title;
    if (el.title === title && el.textContent === text) return;
    setText(el, text);
    el.title = title;
    el.className = 'node-dc' + (!ready ? ' unavailable' : count ? '' : ' zero');
  }

  function syncDcSummary(node) {
    var el = state.el && state.el.dcSummary, f = state.lastFrame;
    if (!el) return;
    if (!f || !f.nodeDCReady) {
      el.classList.add('warn');
      setText(el, '节点 DC：等待渲染帧或无法归属');
      el.title = '需要 Creator 2.4 WebGL 渲染接口';
      return;
    }
    el.classList.remove('warn');
    var own = f.nodeDC.get(node), ids = Array.from(subtreeDraws(f, node) || []).sort(function (a,b) { return a-b; });
    var unit = f.dcSource === 'device' ? 'DC' : '批次（非 DC）';
    if (f.partial) unit += '（仅已归属）';
    var title = unit + ' · 自身 ' + (own ? own.size : 0) + ' · 子树 ' + ids.length + ' · 编号 ' + ids.join(', ');
    if (el.title === title) return;
    el.title = title;
    el.innerHTML = unit + ' <b>自身 ' + (own ? own.size : 0) + '</b> · 子树 <b>' + ids.length + '</b> · 编号 ' + (ids.slice(0,10).join(', ') || '—') + (ids.length > 10 ? ' …' : '');
  }

  function invalidateDrawFrame() {
    if (modern) return;
    state.displayedFrame = state.lastFrame = null;
    setText(state.el.mDC, '—');
    setText(state.el.mPer, '—');
    setText(state.el.mRendered, '—');
  }

  function refreshFrameCounters() {
    var f = state.lastFrame, el = state.el;
    if (!f || f === state.displayedFrame || !el || modern) return;
    var now = nowMs();
    if (state.displayedFrame && now - state.dcTime < 100) return;
    state.dcTime = now;
    state.displayedFrame = f;
    setText(el.mDC, fmt(f.drawCalls));
    setText(el.mRendered, fmt(f.renderedNodes));
    setText(el.mPer, f.renderedNodes && f.drawCalls ? (f.renderedNodes / f.drawCalls).toFixed(1) : '—');
    el.mDC.title = '引擎总 DC · ' + (f.mappedDrawCalls == null ? '未取得逐次绘制归属' : '已归属 ' + f.mappedDrawCalls + ' · 未归属 ' + (f.drawCalls - f.mappedDrawCalls));
    if (state.showNodeDC && state.dcRows) state.dcRows.forEach(updateDcBadge);
    if (isNodeAlive(state.selected)) syncDcSummary(state.selected);
  }

  function syncDetailValues() {
    var node = state.selected;
    if (!state.el || !state.el.detail || !isNodeAlive(node)) return;
    if (!state.el.detail.hidden) {
      setText(state.el.nodeTitle, editGroup.size > 1 ? '已选 ' + editGroup.size + ' 个节点' : node.name || '(unnamed)');
      state.el.nodeTitle.title = node.name || '';
      var active = getNodeActiveInHierarchy(node);
      state.el.nodeActiveBadge.textContent = active ? 'ACTIVE' : 'INACTIVE';
      state.el.nodeActiveBadge.className = 'node-state' + (active ? '' : ' inactive');
      var path = (editGroup.size > 1 ? '主节点 · ' : '') + nodePath(node);
      if (state.el.nodePath.textContent !== path) state.el.nodePath.textContent = path;
      var glyph = glyphForNode(node);
      state.el.detailGlyph.textContent = glyph.text;
      state.el.detailGlyph.className = 'detail-glyph glyph ' + glyph.cls;
    }
    syncGroupFields();
    syncDcSummary(node);
  }

  function applyDetailModifiedFilter(node) {
    if (!state.el || !state.el.fieldGrid) return;
    NODE_FIELDS.forEach(function (field) {
      var input = state.fields && state.fields[field.key];
      if (input && input.parentElement) input.parentElement.hidden = !!state.detailOnlyModified && !isNodeFieldModified(node, field.key);
    });
    if (state.el.detailModifiedBtn) {
      state.el.detailModifiedBtn.classList.toggle('on', !!state.detailOnlyModified);
      state.el.detailModifiedBtn.setAttribute('aria-pressed', state.detailOnlyModified ? 'true' : 'false');
      state.el.detailModifiedBtn.textContent = state.detailOnlyModified ? T('查看全部', 'Show all') : T('只看已修改', 'Modified only');
    }
  }

  function renderDetail(force) {
    var node = state.selected;
    if (!state.el) return;
    if (!isNodeAlive(node)) {
      state.selected = null;
      state.el.empty.hidden = false;
      state.el.detail.hidden = true;
      return;
    }
    state.el.empty.hidden = true;
    state.el.detail.hidden = false;
    applyDetailModifiedFilter(node);
    syncDetailValues();
    if (force) {
      var align = state.el.alignment;
      align.textContent = ''; align.hidden = editGroup.size < 2;
      if (editGroup.size > 1) {
        renderAlignment(align);
        renderMultiComponents(state.el.components, Array.from(editGroup));
      } else renderComponents(node);
    }
  }

  function selectNode(node, scrollIntoView) {
    if (isLocked(node)) return setStatus('请在编辑页解锁该节点', 'warn');
    if (!isNodeAlive(node)) { clearSelection(); return; }
    var changed = state.selected !== node;
    state.selected = node;
    noteSelection(node);
    revealNode(node);
    renderDetail(true);
    renderTree(true, scrollIntoView !== false);
    if (changed) setStatus('已选中节点：' + (node.name || '(unnamed)'), 'ok');
  }

  function clearSelection() {
    state.selected = null;
    noteSelection(null);
    state.treeHoverNode = null;
    state.canvasHoverNode = null;
    if (state.el) {
      if (state.el.empty) state.el.empty.hidden = false;
      if (state.el.detail) state.el.detail.hidden = true;
    }
    renderTree(true);
  }

  function selectParent() {
    var node = state.selected;
    if (!node || !node.parent) return;
    selectNode(node.parent, true);
  }

  /* ------------------------------------------------------------------ *
   * Screen projection / hit testing
   * ------------------------------------------------------------------ */
  function getViewInfo() {
    var c = cc();
    var canvas = (c && c.game && c.game.canvas) || document.querySelector('#GameCanvas') || document.querySelector('canvas');
    if (!canvas) return null;
    var rect = canvas.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    // Camera.worldToScreen in 3.x returns backing-store pixels, not design units.
    if (isV3()) return { canvas: canvas, rect: rect, visibleSize: { width: canvas.width || rect.width,
      height: canvas.height || rect.height }, visibleOrigin: { x: 0, y: 0 } };
    var view = c && c.view;
    var visibleSize = view && view.getVisibleSize ? view.getVisibleSize() : { width: rect.width, height: rect.height };
    var visibleOrigin = view && view.getVisibleOrigin ? view.getVisibleOrigin() : { x: 0, y: 0 };
    return { canvas: canvas, rect: rect, visibleSize: visibleSize, visibleOrigin: visibleOrigin };
  }

  function clientToLogicalScreen(clientX, clientY) {
    var info = getViewInfo();
    if (!info) return null;
    var c = cc();
    var x = info.visibleOrigin.x + (clientX - info.rect.left) * (info.visibleSize.width / info.rect.width);
    var y = info.visibleOrigin.y + (info.rect.bottom - clientY) * (info.visibleSize.height / info.rect.height);
    return isV3() ? uiVec(x, y) : c.v2(x, y);
  }

  function uiVec(x, y, z) {
    var c = cc();
    if (!isV3()) return c.v2(x, y);
    return c.v3 ? c.v3(x, y, z || 0) : new c.Vec3(x, y, z || 0);
  }

  function uiCameras() {
    var c = cc(), scene = c.director && c.director.getScene();
    if (!scene || !scene.getComponentsInChildren) return [];
    try {
      return scene.getComponentsInChildren(c.Camera || 'cc.Camera').filter(function (cam) {
        return cam && cam.enabled !== false && cam.enabledInHierarchy !== false &&
          !cam.targetTexture && typeof cam.worldToScreen === 'function';
      }).sort(function (a, b) { return (b.priority || 0) - (a.priority || 0); });
    } catch (e) { return []; }
  }

  function cameraForNode(node, cameras) {
    var c = cc();
    if (isV3()) {
      cameras = cameras || uiCameras();
      for (var i = 0; i < cameras.length; i++) {
        if (cameras[i].visibility == null || (cameras[i].visibility & node.layer)) return cameras[i];
      }
      return null;
    }
    var cams = (c.Camera && c.Camera.cameras) || [];
    try {
      if (c.Camera && typeof c.Camera.findCamera === 'function') {
        var cam = c.Camera.findCamera(node);
        if (cam) return cam;
      }
    } catch (e) {}
    try { if (c.Camera && c.Camera.main) return c.Camera.main; } catch (e) {}
    return cams[0] || null;
  }

  function localToClient(transform, camera, info, x, y) {
    var world = transform.convertToWorldSpaceAR(uiVec(x, y));
    var sp = isV3() ? camera.worldToScreen(world) : camera.getWorldToScreenPoint(uiVec(world.x, world.y));
    return {
      x: info.rect.left + (sp.x - info.visibleOrigin.x) * info.rect.width / info.visibleSize.width,
      y: info.rect.bottom - (sp.y - info.visibleOrigin.y) * info.rect.height / info.visibleSize.height
    };
  }

  function nodeScreenPolygon(node, info, cameras) {
    if (!node || !isNodeAlive(node)) return null;
    var transform = isV3() ? uiOf(node) : node;
    if (!transform) return null;
    var w = Number(transform.width) || 0, h = Number(transform.height) || 0;
    if (!(w > 0) || !(h > 0)) return null;
    info = info || getViewInfo();
    var camera = cameraForNode(node, cameras);
    if (!info || !camera) return null;
    var left = -(transform.anchorX == null ? 0.5 : transform.anchorX) * w;
    var bottom = -(transform.anchorY == null ? 0.5 : transform.anchorY) * h;
    try {
      return [localToClient(transform, camera, info, left, bottom), localToClient(transform, camera, info, left + w, bottom),
        localToClient(transform, camera, info, left + w, bottom + h), localToClient(transform, camera, info, left, bottom + h)];
    } catch (e) { return null; }
  }

  function isInteractiveComponent(name) {
    return /Button|Toggle|Slider|ScrollView|EditBox/.test(name);
  }

  function nodeHasPickableContent(node) {
    var c = cc();
    var v3 = isV3(), comps = componentsOf(node);
    for (var i = 0; i < comps.length; i++) {
      var comp = comps[i];
      if (!comp || comp.enabled === false) continue;
      try { if (comp.enabledInHierarchy === false) continue; } catch (e) {}
      var name = rawClassName(comp).replace(/^cc\./, '');
      if (/Mask|BlockInputEvents|Widget|Layout|Camera/.test(name)) continue;
      if (v3 ? ((c.UIRenderer && comp instanceof c.UIRenderer) || /^(Sprite|Label|RichText|Graphics|Skeleton|DragonBones|ArmatureDisplay|ParticleSystem2D)$/.test(name))
          : (c.RenderComponent && comp instanceof c.RenderComponent)) {
        if (v3 && comp.color && comp.color.a === 0) continue;
        if (name === 'Sprite' && !comp.spriteFrame && !comp._spriteFrame) continue;
        if (name === 'Label' && !comp.string) continue;
        if (name === 'RichText' && !comp.string) continue;
        return true;
      }
      if (isInteractiveComponent(name)) return true;
    }
    return false;
  }

  function hitTestUi(scene, x, y) {
    var info = getViewInfo(), cameras = uiCameras();
    if (!info || !cameras.length || x < info.rect.left || x > info.rect.right || y < info.rect.top || y > info.rect.bottom) return [];
    var hits = [];
    function visit(node) {
      if (node.active === false || node.activeInHierarchy === false) return;
      if (readField(node, 'opacity') === 0) return;
      var children = childrenOf(node);
      for (var i = children.length - 1; i >= 0; i--) visit(children[i]);
      if (!uiOf(node) || !nodeHasPickableContent(node)) return;
      var camera = cameraForNode(node, cameras);
      if (!camera || !pointInPolygon(x, y, nodeScreenPolygon(node, info, cameras))) return;
      hits.push({ node: node, order: hits.length, priority: camera.priority || 0 });
    }
    visit(scene);
    hits.sort(function (a, b) { return b.priority - a.priority || a.order - b.order; });
    return hits.map(function (hit) { return hit.node; });
  }

  function hitTestCandidates(clientX, clientY) {
    return screenHits(clientX, clientY).filter(function (node) { return !isLocked(node); });
  }

  function screenHits(clientX, clientY) {
    var c = cc();
    if (!c || !c.director || (!isV3() && !c.view)) return [];
    var scene = c.director.getScene();
    if (!scene) return [];
    if (isV3()) return hitTestUi(scene, clientX, clientY);
    var screenPt = clientToLogicalScreen(clientX, clientY);
    if (!screenPt) return [];
    var cameras = (c.Camera && c.Camera.cameras) || [];
    var valid = [];
    for (var i = 0; i < cameras.length; i++) {
      if (!cameras[i] || cameras[i].enabled === false) continue;
      if (cameras[i].node && cameras[i].node.name === 'Main Camera' || cameras[i].depth !== undefined) valid.push(cameras[i]);
    }
    valid.sort(function (a, b) { return (b.depth || 0) - (a.depth || 0); });
    var hits = [];
    function walk(node, camera, world, parentValidated) {
      if (!node) return;
      if (isSceneRoot(node)) {
        for (var i = childrenOf(node).length - 1; i >= 0; i--) {
          walk(childrenOf(node)[i], camera, world, parentValidated);
        }
        return;
      }
      try {
        if (node.activeInHierarchy === false || node.active === false) return;
        if (node.opacity === 0) return;
        if (node.color && node.color.a === 0) return;
        if (node.scaleX === 0 || node.scaleY === 0) return;
      } catch (e) { return; }
      var groupIndex = node.groupIndex || 0;
      var isNodeValidated = ((camera.cullingMask | 0) & (1 << groupIndex)) !== 0;
      var passCheck = isNodeValidated || (groupIndex === 0 && parentValidated);
      var children = childrenOf(node);
      for (var k = children.length - 1; k >= 0; k--) {
        walk(children[k], camera, world, passCheck);
      }
      if (!passCheck) return;
      var w = Number(node.width) || 0, h = Number(node.height) || 0;
      if (!(w > 0) || !(h > 0)) return;
      if (!nodeHasPickableContent(node)) return;
      if (typeof node.convertToNodeSpaceAR !== 'function') return;
      var local = node.convertToNodeSpaceAR(world);
      var ax = node.anchorX == null ? 0.5 : node.anchorX;
      var ay = node.anchorY == null ? 0.5 : node.anchorY;
      if (local.x >= -ax * w && local.x <= (1 - ax) * w && local.y >= -ay * h && local.y <= (1 - ay) * h) {
        if (hits.indexOf(node) === -1) hits.push(node);
      }
    }
    for (var ci = 0; ci < valid.length; ci++) {
      var camera = valid[ci];
      if (typeof camera.getScreenToWorldPoint !== 'function') continue;
      try {
        var world = camera.getScreenToWorldPoint(screenPt);
        walk(scene, camera, world, false);
      } catch (e) {}
    }
    return hits;
  }

  function hitTestScene(clientX, clientY) {
    var candidates = hitTestCandidates(clientX, clientY);
    return candidates.length ? candidates[0] : null;
  }

  /* ------------------------------------------------------------------ *
   * Canvas highlight overlay
   * ------------------------------------------------------------------ */
  function drawPolygon(ctx, pts, fill, stroke, lineWidth, dash) {
    if (!pts || !pts.length) return;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) {
      ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth || 1.5;
      if (dash && ctx.setLineDash) ctx.setLineDash(dash);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawHighlight() {
    var cv = state.el && state.el.hlCanvas;
    if (!cv) return;
    var ctx = cv.getContext('2d');
    if (!ctx) return;
    var dpr = global.devicePixelRatio || 1;
    var vw = global.innerWidth, vh = global.innerHeight;
    if (cv.width !== Math.round(vw * dpr) || cv.height !== Math.round(vh * dpr)) {
      cv.width = Math.round(vw * dpr); cv.height = Math.round(vh * dpr);
      cv.style.width = vw + 'px'; cv.style.height = vh + 'px';
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, vh);
    if (!state.visible || !rendererReady()) return;
    var info = getViewInfo();
    var cameras = null;
    function polygon(node) {
      if (isV3() && !cameras) cameras = uiCameras();
      return nodeScreenPolygon(node, info, cameras);
    }
    if (info) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(info.rect.left, info.rect.top, info.rect.width, info.rect.height);
      ctx.clip();
    }
    var groupOutline;
    if (state.mode === 'diagnose') drawDiagnosis(ctx);
    if (state.mode === 'ray') drawRay(ctx);
    else if (state.mode !== 'diagnose') groupOutline = drawGroup(ctx);
    var selected = isNodeAlive(state.selected) ? state.selected : null;
    var hover = null;
    if (state.mode) hover = isNodeAlive(state.canvasHoverNode) ? state.canvasHoverNode : null;
    else hover = isNodeAlive(state.treeHoverNode) ? state.treeHoverNode : null;

    var pickCandidates = [];
    if (state.mode === 'pick' && state.hoverCandidates && state.hoverCandidates.length) {
      for (var pc = 0; pc < state.hoverCandidates.length; pc++) {
        var cn = state.hoverCandidates[pc];
        if (isNodeAlive(cn) && pickCandidates.indexOf(cn) === -1) pickCandidates.push(cn);
      }
    }
    var usingCandidates = pickCandidates.length > 0;
    var selectedIsCandidate = usingCandidates && selected && pickCandidates.indexOf(selected) !== -1;

    if (hover && hover !== selected && !usingCandidates) {
      var hp = polygon(hover);
      drawPolygon(ctx, hp, 'rgba(255,193,116,.10)', '#ffc174', 1.5, [5, 4]);
    }

    if (usingCandidates) {
      var pickColors = [
        { stroke: '#5be7d0', fill: 'rgba(91,231,208,.09)' },
        { stroke: '#ffc174', fill: 'rgba(255,193,116,.08)' },
        { stroke: '#ff8bbd', fill: 'rgba(255,139,189,.07)' },
        { stroke: '#95b8ff', fill: 'rgba(149,184,255,.07)' },
        { stroke: '#c7ed75', fill: 'rgba(199,237,117,.065)' },
        { stroke: '#d7a3ff', fill: 'rgba(215,163,255,.065)' },
        { stroke: '#77e6ff', fill: 'rgba(119,230,255,.065)' },
        { stroke: '#ffa07a', fill: 'rgba(255,160,122,.065)' }
      ];
      var totalPick = pickCandidates.length;
      var anchor = state.pickCycle || state.pointerClient;
      var labelStartY = anchor ? anchor.y + 16 : (info ? info.rect.top + 8 : 8);
      labelStartY = Math.min(labelStartY, Math.max(4, vh - totalPick * 20 - 8));
      labelStartY = Math.max(4, labelStartY);
      var labelLeft = anchor ? anchor.x + 18 : (info ? info.rect.left + 8 : 8);
      function drawPickCandidate(idx, isSelectedCandidate) {
        var node = pickCandidates[idx];
        var pal = pickColors[idx % pickColors.length];
        var poly = polygon(node);
        drawPolygon(ctx, poly, isSelectedCandidate ? pal.fill : 'transparent', pal.stroke, isSelectedCandidate ? 2.4 : 1.25, isSelectedCandidate ? null : [4, 3]);
        if (!poly) return;
        var bx = Infinity;
        for (var ii = 0; ii < poly.length; ii++) bx = Math.min(bx, poly[ii].x);
        var label = (idx + 1) + '/' + totalPick + ' ' + (node.name || '(unnamed)');
        drawLabelTag(ctx, labelLeft, labelStartY + idx * 20, label, pal.stroke);
      }
      for (var ci = totalPick - 1; ci >= 0; ci--) {
        if (pickCandidates[ci] === selected) continue;
        drawPickCandidate(ci, false);
      }
      if (selectedIsCandidate) drawPickCandidate(pickCandidates.indexOf(selected), true);
    }

    if (selected && !selectedIsCandidate) {
      var sp = polygon(selected);
      drawPolygon(ctx, sp, 'rgba(74,218,200,.10)', '#4adac8', isTransformToolMode(state.mode) ? 2 : 1.6, null);
      if (sp && isTransformToolMode(state.mode)) drawModeGizmo(ctx, sp, state.mode);
      if (sp) {
        var minX = Infinity, minY = Infinity;
        for (var j = 0; j < sp.length; j++) { minX = Math.min(minX, sp[j].x); minY = Math.min(minY, sp[j].y); }
        drawLabelTag(ctx, minX, minY - 21, selected.name || '(unnamed)', '#4adac8');
      }
    } else if (!usingCandidates && hover) {
      var pp = polygon(hover);
      if (pp) {
        var mx = Infinity, my = Infinity;
        for (var q = 0; q < pp.length; q++) { mx = Math.min(mx, pp[q].x); my = Math.min(my, pp[q].y); }
        drawLabelTag(ctx, mx, my - 21, hover.name || '(unnamed)', '#ffc174');
      }
    }
    if (info && selected && state.mode === 'rotate' && isV3() && !uiOf(selected)) {
      var pivot = rotationPivot3D(selected);
      if (pivot) drawRotationRings(ctx, pivot);
    }
    if (info && selected && hasAxes(state.mode)) {
      var bounds = editGroup.size > 1 ? groupOutline : groupBounds(sp);
      if (bounds && editGroup.size && !isLocked(selected)) drawAxes(ctx, axisOrigin(bounds, info.rect));
    }
    if (info) ctx.restore();
  }

  // Screen-space rings stay individually pickable even when looking straight down an axis.
  var rotationRings = [ ['x',34,'#ff5858'], ['y',50,'#63ed83'], ['z',66,'#559eff'] ];
  function rotationPivot3D(node) {
    if (!node.parent || !node.worldPosition || !node.eulerAngles || !node.setRotationFromEuler || isLocked(node)) return null;
    var info = getViewInfo(), cam = cameraForNode(node);
    if (!info || !cam) return null;
    try {
      var p = cam.worldToScreen(node.worldPosition);
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
      return { x:info.rect.left + p.x * info.rect.width / info.visibleSize.width,
        y:info.rect.bottom - p.y * info.rect.height / info.visibleSize.height };
    } catch (e) { return null; }
  }
  function ringAt(center, point) {
    if (!center || !point) return null;
    var distance = Math.hypot(point.x-center.x, point.y-center.y);
    return rotationRings.find(function (r) { return Math.abs(distance-r[1]) <= 7; });
  }
  function drawRotationRings(ctx, center) {
    var hot = state.dragging ? state.dragging.ring : ringAt(center, state.pointerClient);
    ctx.save(); ctx.translate(center.x, center.y); ctx.shadowColor='#000'; ctx.shadowBlur=3;
    ctx.font='bold 12px monospace'; ctx.textAlign='center'; ctx.textBaseline='middle';
    rotationRings.forEach(function (r) {
      ctx.strokeStyle=ctx.fillStyle=hot===r?'#ffdf59':r[2]; ctx.lineWidth=hot===r?4:2;
      ctx.beginPath(); ctx.arc(0,0,r[1],.24,Math.PI*2-.24); ctx.stroke(); ctx.fillText(r[0].toUpperCase(),r[1],0);
    });
    ctx.restore();
  }
  function applyEuler(node, v) { node.setRotationFromEuler(v.x,v.y,v.z); notifyNodeChanged(node); }
  function hasAxes(mode) { return mode === 'move' || mode === 'transform'; }
  function axisOrigin(b, rect) {
    var x = (b.left + b.right) / 2, y = (b.top + b.bottom) / 2;
    return { x:x, y:y, sx:rect.right - x < 63 && x - rect.left > 63 ? -1 : 1,
      sy:y - rect.top < 63 && rect.bottom - y > 63 ? 1 : -1 };
  }
  function axisHit(o, p) {
    if (!p) return null;
    var x = (p.x-o.x)*o.sx, y = (p.y-o.y)*o.sy;
    if (x >= 9 && x <= 54 && Math.abs(y) <= 7) return 'x';
    if (y >= 9 && y <= 54 && Math.abs(x) <= 7) return 'y';
    return null;
  }
  function drawAxes(ctx, o) {
    var hot = groupDrag ? groupDrag.axis : axisHit(o, state.pointerClient);
    ctx.save();
    ctx.translate(o.x, o.y);
    ctx.shadowColor = '#000'; ctx.shadowBlur = 3;
    ctx.font = 'bold 12px monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    function arrow(axis, x, y, color) {
      ctx.fillStyle = ctx.strokeStyle = hot === axis ? '#ffdf59' : color;
      ctx.lineWidth = hot === axis ? 4 : 3;
      ctx.beginPath(); ctx.moveTo(0,0); ctx.lineTo(39*x,39*y); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(51*x,51*y); ctx.lineTo(38*x-6*y,38*y+6*x);
      ctx.lineTo(38*x+6*y,38*y-6*x); ctx.closePath(); ctx.fill();
      ctx.fillText(axis.toUpperCase(), 58*x, 58*y);
    }
    arrow('x',o.sx,0,'#ff5858'); arrow('y',0,o.sy,'#63ed83');
    ctx.fillStyle = '#fff'; ctx.fillRect(-4,-4,8,8); ctx.restore();
  }

  function drawModeGizmo(ctx, poly, mode) {
    if (!poly || poly.length !== 4) return;
    var handleColor = mode === 'transform' ? '#ffc174' : '#4adac8';
    function drawSquare(x, y, size, color) {
      ctx.fillStyle = color || handleColor;
      ctx.fillRect(x - size / 2, y - size / 2, size, size);
      ctx.strokeStyle = '#08202a';
      ctx.lineWidth = 1;
      ctx.strokeRect(x - size / 2, y - size / 2, size, size);
    }
    ctx.save();
    if (mode === 'rotate' || mode === 'transform') {
      var knob = gizmoRotateKnob(poly);
      if (knob) {
        ctx.strokeStyle = handleColor;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(knob.baseX, knob.baseY);
        ctx.lineTo(knob.x, knob.y);
        ctx.stroke();
        ctx.fillStyle = mode === 'transform' ? '#ffc174' : '#4adac8';
        ctx.beginPath();
        ctx.arc(knob.x, knob.y, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#08202a';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
    var handles = gizmoHandles(poly);
    if (mode === 'move' || mode === 'scale') {
      for (var i = 0; i < handles.length; i++) {
        if (handles[i].corner) drawSquare(handles[i].x, handles[i].y, 7, '#4adac8');
      }
    } else if (mode === 'rect' || mode === 'transform') {
      for (var k = 0; k < handles.length; k++) {
        var h = handles[k];
        if (mode === 'transform' && h.corner) drawSquare(h.x, h.y, 8, '#ffc174');
        else drawSquare(h.x, h.y, mode === 'rect' ? 7 : 6, '#4adac8');
      }
    }
    ctx.restore();
  }

  function drawLabelTag(ctx, x, y, text, color) {
    ctx.save();
    ctx.font = '11px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif';
    var tw = ctx.measureText(text).width;
    var boxW = Math.min(Math.max(tw + 14, 30), 260);
    var boxX = Math.max(4, Math.min(x, global.innerWidth - boxW - 4));
    var boxY = Math.max(4, y);
    ctx.fillStyle = 'rgba(6,19,27,.92)';
    if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(boxX, boxY, boxW, 18, 4); ctx.fill(); }
    else ctx.fillRect(boxX, boxY, boxW, 18);
    ctx.strokeStyle = color; ctx.lineWidth = 1;
    if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(boxX, boxY, boxW, 18, 4); ctx.stroke(); }
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(text.length > 32 ? text.slice(0, 31) + '…' : text, boxX + 7, boxY + 9.5, boxW - 14);
    ctx.restore();
  }

  function highlightLoop() {
    state.rafId = null;
    if (!state.visible) return;
    refreshFrameCounters();
    drawHighlight();
    state.rafId = global.requestAnimationFrame(highlightLoop);
  }

  function startHighlightLoop() {
    if (state.rafId == null) state.rafId = global.requestAnimationFrame(highlightLoop);
  }

  function stopHighlightLoop() {
    if (state.rafId != null) {
      global.cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (state.el && state.el.hlCanvas) {
      var ctx = state.el.hlCanvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, state.el.hlCanvas.width, state.el.hlCanvas.height);
    }
  }

  /* ------------------------------------------------------------------ *
   * Pointer interaction: pick / drag
   * ------------------------------------------------------------------ */
  function isUiEvent(event) {
    if (!state.host) return false;
    try {
      var path = event.composedPath ? event.composedPath() : null;
      if (path && path.indexOf(state.host) !== -1) return true;
    } catch (e) {}
    var t = event.target;
    return !!(t && (t === state.host || (state.host.contains && state.host.contains(t))));
  }

  function stopGameEvent(event) {
    try { event.preventDefault(); } catch (e) {}
    try { event.stopImmediatePropagation(); } catch (e) {}
    try { event.stopPropagation(); } catch (e) {}
  }

  function getModeHint() {
    if (state.mode === 'box') return '框选 UI · Shift 追加 · Ctrl/⌘ 切换 · W 移动';
    if (state.mode === 'diagnose') return '触摸诊断 · 点击游戏检查命中链 · Esc 退出';
    if (state.mode === 'ray') return '3D 拾取 · 点击选择模型 · Esc 退出';
    if (state.mode === 'pick') return '拾取 Q · 点击选中节点 · 同位置再点循环层级 · Esc 退出';
    if (state.mode === 'move') return '移动 W · 拖箭头限制 X / Y · Alt 暂停吸附';
    if (state.mode === 'rotate' && isV3() && state.selected && !uiOf(state.selected)) return '旋转 E · 拖动 X / Y / Z 环 · Shift 吸附 15°';
    if (state.mode === 'rotate') return '旋转 E · 按住拖动旋转所选节点 · Shift 吸附 15° · Esc 退出';
    if (state.mode === 'scale') return '缩放 R · 按住拖动等比缩放所选节点 · Esc 退出';
    if (state.mode === 'rect') return '矩形 T · 拖边/角改宽高，框内拖动改位置 · Esc 退出';
    if (state.mode === 'transform') return '综合变换 Y · 内部移动，边/角缩放或改宽高，顶部圆点旋转 · Esc 退出';
    return '';
  }

  function modeStatusText() {
    if (state.mode === 'box' || state.mode === 'diagnose' || state.mode === 'ray') return getModeHint();
    if (state.mode === 'pick') return '拾取模式 · 同位置继续点击可循环节点层级，Esc 退出';
    if (state.mode === 'move') return '移动模式 · 按住并拖动元素，Esc 结束';
    if (state.mode === 'rotate') return '旋转模式 · 拖动旋转所选节点，Shift 吸附 15°，Esc 结束';
    if (state.mode === 'scale') return '缩放模式 · 拖动等比缩放所选节点，Esc 结束';
    if (state.mode === 'rect') return '矩形模式 · 拖边/角改宽高，拖框内移动，Esc 结束';
    if (state.mode === 'transform') return '综合变换 · 内部移动 / 边角缩放 / 顶部圆点旋转，Esc 结束';
    return '就绪 · 选择左侧节点或使用拾取';
  }

  function updateModeUi() {
    if (!state.el || !state.el.modeBanner) return;
    var move = state.mode === 'move';
    state.el.pickBtn.firstChild.nodeValue = state.mode === 'ray' ? '3D ' : '拾取 ';
    var modeButtons = {
      pickBtn: state.mode === 'ray' ? 'ray' : 'pick', boxBtn: 'box', moveBtn: 'move', rotateBtn: 'rotate',
      scaleBtn: 'scale', rectBtn: 'rect', transformBtn: 'transform'
    };
    Object.keys(modeButtons).forEach(function (key) {
      if (state.el[key]) state.el[key].classList.toggle('active', state.mode === modeButtons[key]);
    });
    state.el.modeBanner.hidden = !state.mode;
    state.el.modeBanner.className = 'mode-banner' + (move ? ' move' : '');
    if (state.mode) {
      state.el.modeText.textContent = getModeHint();
      updateBannerPosition();
      setStatus(modeStatusText(), move ? 'warn' : 'ok');
    } else {
      setStatus(state.statusTimer ? state.el.statusMsg.textContent : '就绪 · 选择左侧节点或使用拾取');
    }
    updateBannerPosition();
  }

  function updateBannerPosition() {
    if (!state.el || !state.el.modeBanner || state.el.modeBanner.hidden) return;
    var panelRect = state.el.panel.getBoundingClientRect();
    var remaining = global.innerWidth - panelRect.right;
    var bw = state.el.modeBanner.offsetWidth || 330;
    state.el.modeBanner.classList.toggle('docked', remaining < bw + 24);
    if (remaining < bw + 24) {
      state.el.modeBanner.style.left = '0';
      state.el.modeBanner.style.transform = 'none';
    } else {
      state.el.modeBanner.style.left = (panelRect.right + remaining / 2) + 'px';
      state.el.modeBanner.style.transform = 'translateX(-50%)';
    }
  }

  function setPageCursor(cursor) {
    var docEl = document.documentElement;
    var canvas = cc() && cc().game ? cc().game.canvas : document.querySelector('canvas');
    if (cursor) {
      if (!state.savedCursor) state.savedCursor = { html: docEl.style.cursor, canvas: canvas ? canvas.style.cursor : null, canvasEl: canvas };
      docEl.style.cursor = cursor;
      if (canvas) canvas.style.cursor = cursor;
    } else if (state.savedCursor) {
      docEl.style.cursor = state.savedCursor.html || '';
      if (state.savedCursor.canvasEl) state.savedCursor.canvasEl.style.cursor = state.savedCursor.canvas || '';
      state.savedCursor = null;
    }
  }

  function isTransformToolMode(mode) {
    return mode === 'move' || mode === 'rotate' || mode === 'scale' || mode === 'rect' || mode === 'transform';
  }

  function setMode(next) {
    cancelPickHold(); cancelGroup(); cancelFieldDrag();
    if (state.dragging) endDrag(false);
    if (next && (state.labPage === 'resources' || state.labPage === 'perf')) openLab('');
    if (state.mode === next) next = null;
    if (next && !rendererReady()) {
      setStatus('Cocos 尚未就绪，暂时不能使用工具', 'warn');
      return;
    }
    if (state.mode === 'diagnose') resetDiagnosis();
    if (state.mode === 'ray') clearRay();
    state.mode = next;
    state.pickCycle = null;
    state.canvasHoverNode = null;
    state.hoverCandidates = [];
    state.dragging = null;
    setPageCursor(next === 'box' || next === 'pick' || next === 'rotate' || next === 'scale' || next === 'diagnose' || next === 'ray'
      ? 'crosshair' : (next === 'move' || next === 'rect' || next === 'transform' ? 'grab' : null));
    updateModeUi();
  }

  /* ---- scene transform tools: A pick · W move · E rotate · R scale · T rect · Y combined ---- */
  function captureTransform(node) {
    return {
      x: Number(readField(node, 'x')) || 0, y: Number(readField(node, 'y')) || 0, z: Number(readField(node, 'z')) || 0,
      rotation: Number(readField(node, 'rotation')) || 0,
      scaleX: Number(readField(node, 'scaleX')) || 0, scaleY: Number(readField(node, 'scaleY')) || 0,
      width: Number(readField(node, 'width')) || 0, height: Number(readField(node, 'height')) || 0
    };
  }

  function applyTransformSnapshot(node, snap) {
    if (!node || !snap || !isNodeAlive(node)) return;
    try {
      node.setPosition(snap.x, snap.y, snap.z);
      writeField(node, 'rotation', snap.rotation);
      writeField(node, 'scaleX', snap.scaleX); writeField(node, 'scaleY', snap.scaleY);
      writeField(node, 'width', snap.width); writeField(node, 'height', snap.height);
      notifyNodeChanged(node);
    } catch (e) {}
  }

  function transformSnapshotChanged(a, b) {
    if (!a || !b) return true;
    var keys = ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'width', 'height'];
    for (var i = 0; i < keys.length; i++) {
      if (Math.abs(Number(a[keys[i]]) - Number(b[keys[i]])) > 1e-6) return true;
    }
    return false;
  }

  function nodePivotClientPoint(node) {
    var info = getViewInfo();
    var camera = node && cameraForNode(node);
    if (!info || !camera) return null;
    try { return localToClient(isV3() ? uiOf(node) : node, camera, info, 0, 0); }
    catch (e) { return null; }
  }

  function worldToParent(node, world) {
    var parent = node.parent;
    if (!isV3()) return parent.convertToNodeSpaceAR(world);
    var ui = uiOf(parent);
    return ui ? ui.convertToNodeSpaceAR(world) : parent.inverseTransformPoint(uiVec(0, 0), world);
  }

  function pointerInParent(node, camera, screenPt) {
    if (!isV3()) return worldToParent(node, camera.getScreenToWorldPoint(screenPt));
    // Unproject at the UI plane's depth, preserving the node's own local Z.
    var pivot = uiOf(node).convertToWorldSpaceAR(uiVec(0, 0));
    screenPt.z = camera.worldToScreen(pivot).z;
    return worldToParent(node, camera.screenToWorld(screenPt));
  }

  function polygonMid(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }

  function gizmoHandles(poly) {
    if (!poly || poly.length !== 4) return [];
    var p0 = poly[0], p1 = poly[1], p2 = poly[2], p3 = poly[3];
    return [
      { id: 'bl', x: p0.x, y: p0.y, sx: -1, sy: -1, corner: true },
      { id: 'b', x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2, sx: 0, sy: -1, corner: false },
      { id: 'br', x: p1.x, y: p1.y, sx: 1, sy: -1, corner: true },
      { id: 'r', x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2, sx: 1, sy: 0, corner: false },
      { id: 'tr', x: p2.x, y: p2.y, sx: 1, sy: 1, corner: true },
      { id: 't', x: (p2.x + p3.x) / 2, y: (p2.y + p3.y) / 2, sx: 0, sy: 1, corner: false },
      { id: 'tl', x: p3.x, y: p3.y, sx: -1, sy: 1, corner: true },
      { id: 'l', x: (p3.x + p0.x) / 2, y: (p3.y + p0.y) / 2, sx: -1, sy: 0, corner: false }
    ];
  }

  function nearestGizmoHandle(poly, clientX, clientY, radius) {
    var handles = gizmoHandles(poly);
    var best = null, bestD = radius;
    for (var i = 0; i < handles.length; i++) {
      var h = handles[i];
      var d = Math.sqrt((h.x - clientX) * (h.x - clientX) + (h.y - clientY) * (h.y - clientY));
      if (d <= bestD) { bestD = d; best = h; }
    }
    return best;
  }

  function gizmoRotateKnob(poly) {
    if (!poly || poly.length !== 4) return null;
    var top = polygonMid(poly[2], poly[3]);
    var cx = 0, cy = 0;
    for (var i = 0; i < 4; i++) { cx += poly[i].x; cy += poly[i].y; }
    cx /= 4; cy /= 4;
    var dx = top.x - cx, dy = top.y - cy;
    var len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1e-6) { dx = 0; dy = -1; len = 1; }
    return { x: top.x + dx / len * 24, y: top.y + dy / len * 24, baseX: top.x, baseY: top.y };
  }

  function pointInPolygon(clientX, clientY, poly) {
    if (!poly || poly.length !== 4) return false;
    var inside = false;
    for (var i = 0, j = 3; i < 4; j = i++) {
      var xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
      if ((yi > clientY) !== (yj > clientY) && clientX < (xj - xi) * (clientY - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  function beginDrag(node, event, kind) {
    if (isLocked(node)) return false;
    var c = cc();
    if (kind === 'rotate' && node && isV3() && !uiOf(node)) {
      var pivot = rotationPivot3D(node), ring = ringAt(pivot, {x:event.clientX,y:event.clientY});
      if (!ring) { setStatus('请拖动模型中心的 X / Y / Z 旋转环', 'warn'); return true; }
      var v = node.eulerAngles;
      state.dragging = { kind:'rotate3D', node:node, ring:ring, center:pivot, pointerId:event.pointerId,
        before:{x:v.x,y:v.y,z:v.z}, startClientX:event.clientX, startClientY:event.clientY,
        startAngle:Math.atan2(event.clientY-pivot.y,event.clientX-pivot.x) * 180 / Math.PI };
      return true;
    }
    if (!node || !node.parent || !c || (isV3() && !uiOf(node))) return false;
    var before = captureTransform(node);
    var drag = {
      kind: kind, node: node, pointerId: event.pointerId,
      startClientX: event.clientX, startClientY: event.clientY,
      before: before, moved: false
    };
    if (kind === 'rotate') {
      var rc = nodePivotClientPoint(node);
      if (!rc) return false;
      drag.center = rc;
      drag.startAngle = Math.atan2(event.clientY - rc.y, event.clientX - rc.x) * 180 / Math.PI;
    } else if (kind === 'scale') {
      var sc = nodePivotClientPoint(node);
      if (!sc) return false;
      drag.center = sc;
      drag.startDistance = Math.sqrt((event.clientX - sc.x) * (event.clientX - sc.x) + (event.clientY - sc.y) * (event.clientY - sc.y));
    } else if (kind === 'rect') {
      var poly = nodeScreenPolygon(node);
      if (!poly) return false;
      var handle = nearestGizmoHandle(poly, event.clientX, event.clientY, 12);
      if (!handle) return false;
      drag.handle = handle;
      drag.startPoly = poly;
    } else {
      return false;
    }
    state.dragging = drag;
    return true;
  }

  function updateDrag(event) {
    var drag = state.dragging;
    if (!drag || !isNodeAlive(drag.node)) return;
    var node = drag.node;
    var before = drag.before;
    if (Math.abs(event.clientX - drag.startClientX) + Math.abs(event.clientY - drag.startClientY) > 2) drag.moved = true;
    try {
      if (drag.ring) {
        if (!drag.moved || event.pointerId !== drag.pointerId) return;
        var axis = drag.ring[0], next = Object.assign({},before);
        var degrees = drag.startAngle - Math.atan2(event.clientY-drag.center.y,event.clientX-drag.center.x)*180/Math.PI;
        next[axis] += (degrees+540)%360-180;
        if (event.shiftKey) next[axis] = Math.round(next[axis]/15)*15;
        applyEuler(node,next); drag.next = next;
        return;
      }
      if (drag.kind === 'rotate') {
        var angle = Math.atan2(event.clientY - drag.center.y, event.clientX - drag.center.x) * 180 / Math.PI;
        var delta = angle - drag.startAngle;
        while (delta > 180) delta -= 360;
        while (delta < -180) delta += 360;
        var rot = before.rotation + delta;
        if (event.shiftKey) rot = Math.round(rot / 15) * 15;
        writeField(node, 'rotation', rot);
      } else if (drag.kind === 'scale') {
        var ex = event.clientX - drag.center.x, ey = event.clientY - drag.center.y;
        var dist = Math.sqrt(ex * ex + ey * ey);
        var ratio = drag.startDistance >= 12 ? dist / drag.startDistance
          : 1 + (event.clientX - drag.startClientX) / 120;
        if (!isFinite(ratio)) ratio = 1;
        ratio = Math.max(0.05, ratio);
        writeField(node, 'scaleX', before.scaleX * ratio);
        writeField(node, 'scaleY', before.scaleY * ratio);
      } else if (drag.kind === 'rect') {
        var poly = drag.startPoly, handle = drag.handle;
        if (!poly || !handle) return;
        var dx = event.clientX - drag.startClientX, dy = event.clientY - drag.startClientY;
        // 每次 move 都从拖拽前状态计算，避免连续 pointermove 累积平移。
        writeField(node, 'width', before.width); writeField(node, 'height', before.height);
        node.setPosition(before.x, before.y, before.z);
        var rm = polygonMid(poly[1], poly[2]), lm = polygonMid(poly[0], poly[3]);
        var tm = polygonMid(poly[2], poly[3]), bm = polygonMid(poly[0], poly[1]);
        var rx = rm.x - lm.x, ry = rm.y - lm.y;
        var ux = tm.x - bm.x, uy = tm.y - bm.y;
        var rl = Math.sqrt(rx * rx + ry * ry), ul = Math.sqrt(ux * ux + uy * uy);
        var newW = before.width, newH = before.height;
        if (handle.sx && rl > 1e-6 && before.width > 0) {
          var projX = (dx * rx + dy * ry) / rl;
          newW = before.width + handle.sx * projX * before.width / rl;
        }
        if (handle.sy && ul > 1e-6 && before.height > 0) {
          var projY = (dx * ux + dy * uy) / ul;
          newH = before.height + handle.sy * projY * before.height / ul;
        }
        newW = Math.max(1, isFinite(newW) ? newW : before.width);
        newH = Math.max(1, isFinite(newH) ? newH : before.height);
        if (Math.abs(newW - before.width) > 1e-6 || Math.abs(newH - before.height) > 1e-6) {
          var transform = isV3() ? uiOf(node) : node;
          var ax = transform.anchorX == null ? 0.5 : transform.anchorX;
          var ay = transform.anchorY == null ? 0.5 : transform.anchorY;
          var fxOld = handle.sx > 0 ? -ax * before.width : (handle.sx < 0 ? (1 - ax) * before.width : 0);
          var fyOld = handle.sy > 0 ? -ay * before.height : (handle.sy < 0 ? (1 - ay) * before.height : 0);
          var fxNew = handle.sx > 0 ? -ax * newW : (handle.sx < 0 ? (1 - ax) * newW : 0);
          var fyNew = handle.sy > 0 ? -ay * newH : (handle.sy < 0 ? (1 - ay) * newH : 0);
          var anchorWorld = transform.convertToWorldSpaceAR(uiVec(0, 0));
          var fixedOld = transform.convertToWorldSpaceAR(uiVec(fxOld, fyOld));
          writeField(node, 'width', newW); writeField(node, 'height', newH);
          var fixedNew = transform.convertToWorldSpaceAR(uiVec(fxNew, fyNew));
          var shiftWorld = uiVec(anchorWorld.x - (fixedNew.x - fixedOld.x), anchorWorld.y - (fixedNew.y - fixedOld.y), anchorWorld.z);
          var shifted = worldToParent(node, shiftWorld);
          node.setPosition(shifted.x, shifted.y, before.z);
        }
      }
      notifyNodeChanged(node);
      syncDetailValues();
    } catch (e) {}
  }

  function endDrag(commit) {
    var drag = state.dragging;
    state.dragging = null;
    if (!drag) return;
    var node = drag.node;
    if (!isNodeAlive(node)) { syncDetailValues(); return; }
    var before = drag.before;
    if (drag.ring) {
      if (!drag.next) return;
      if (!commit) return applyEuler(node,before);
      var axis = drag.ring[0], next = drag.next;
      if (next[axis] === before[axis]) return;
      recordHistory({ label:historyEntryLabel(node,'旋转 '+axis.toUpperCase()+' 轴'), target:node,
        change:{field:'eulerAngles',before:before,after:next},
        undo:function () { applyEuler(node,before); }, redo:function () { applyEuler(node,next); } });
      recomputeDiff(); return;
    }
    var after = captureTransform(node);
    if (commit && drag.moved && transformSnapshotChanged(before, after)) {
      var kind = drag.kind;
      var label = '', done = '';
      if (kind === 'rotate') {
        label = '旋转 ' + formatNumber(before.rotation) + '° → ' + formatNumber(after.rotation) + '°';
        done = '已旋转 ' + (node.name || '节点') + '：' + formatNumber(before.rotation) + '° → ' + formatNumber(after.rotation) + '°';
      } else if (kind === 'scale') {
        label = '缩放 (' + formatNumber(before.scaleX) + ', ' + formatNumber(before.scaleY) + ') → (' + formatNumber(after.scaleX) + ', ' + formatNumber(after.scaleY) + ')';
        done = '已缩放 ' + (node.name || '节点') + '：X ' + formatNumber(before.scaleX) + ' → ' + formatNumber(after.scaleX) + '，Y ' + formatNumber(before.scaleY) + ' → ' + formatNumber(after.scaleY);
      } else if (kind === 'rect') {
        label = '矩形 ' + formatNumber(before.width) + ' × ' + formatNumber(before.height) + ' → ' + formatNumber(after.width) + ' × ' + formatNumber(after.height);
        done = '已调整 ' + (node.name || '节点') + '：' + formatNumber(before.width) + '×' + formatNumber(before.height) + ' → ' + formatNumber(after.width) + '×' + formatNumber(after.height);
      }
      var beforeSnap = before, afterSnap = after;
      recordHistory({
        label: historyEntryLabel(node, label), target: node,
        change: { field: kind, before: beforeSnap, after: afterSnap },
        undo: function () { applyTransformSnapshot(node, beforeSnap); },
        redo: function () { applyTransformSnapshot(node, afterSnap); }
      });
      notifyNodeChanged(node);
      recomputeDiff();
      setStatus(done, 'ok');
    } else if (!commit || !drag.moved) {
      applyTransformSnapshot(node, before);
    }
    syncDetailValues();
  }

  function selectFromCanvas(node) {
    if (!node) return;
    state.canvasHoverNode = null;
    selectNode(node, true);
  }

  function handlePointerDown(event) {
    if (!state.mode || isUiEvent(event)) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    stopGameEvent(event);
    state.pointerClient = { x: event.clientX, y: event.clientY };
    if (state.mode === 'diagnose') return diagnoseAt(event.clientX, event.clientY);
    if (groupDown(event)) return;
    if (state.mode === 'ray') return rayAt(event.clientX, event.clientY, true);
    if (state.mode === 'pick') {
      var candidates = hitTestCandidates(event.clientX, event.clientY);
      if (!candidates.length) {
        state.pickCycle = null;
        setStatus('未命中可渲染节点，请换一个位置试试', 'warn');
        return;
      }
      var cycle = state.pickCycle;
      var samePoint = !!(cycle && Math.abs(cycle.x - event.clientX) <= 4 && Math.abs(cycle.y - event.clientY) <= 4);
      var pickIndex = 0;
      if (samePoint && candidates.length > 1 && state.selected) {
        var currentIndex = candidates.indexOf(state.selected);
        if (currentIndex >= 0) pickIndex = (currentIndex + 1) % candidates.length;
      }
      var chosen = candidates[pickIndex];
      state.pickCycle = { x: event.clientX, y: event.clientY };
      state.hoverCandidates = candidates;
      selectFromCanvas(chosen);
      if (candidates.length > 1) {
        setStatus('已选中 ' + (chosen.name || '节点') + ' · 同位置继续点击循环层级（' +
          (pickIndex + 1) + '/' + candidates.length + '）· Esc 退出', 'ok');
      } else {
        setStatus('已选中 ' + (chosen.name || '节点') + ' · Esc 退出拾取', 'ok');
      }
    } else if (state.mode === 'rotate' || state.mode === 'scale') {
      var tn = isNodeAlive(state.selected) ? state.selected : hitTestScene(event.clientX, event.clientY);
      if (!tn) { setStatus('先在节点树或画面中选择一个节点', 'warn'); return; }
      if (state.selected !== tn) selectNode(tn, true);
      if (!beginDrag(tn, event, state.mode)) {
        setStatus(state.mode === 'rotate' ? '该节点无法旋转' : '该节点无法缩放', 'warn');
      }
    } else if (state.mode === 'rect') {
      var rn = isNodeAlive(state.selected) ? state.selected : null;
      var rp = rn ? nodeScreenPolygon(rn) : null;
      if (rn && rp) {
        if (nearestGizmoHandle(rp, event.clientX, event.clientY, 11)) {
          if (!beginDrag(rn, event, 'rect')) setStatus('无法拖动该尺寸手柄', 'warn');
          return;
        }
      }
    } else if (state.mode === 'transform') {
      var yn = isNodeAlive(state.selected) ? state.selected : null;
      var yp = yn ? nodeScreenPolygon(yn) : null;
      if (yn && yp) {
        var knob = gizmoRotateKnob(yp);
        if (knob && Math.abs(knob.x - event.clientX) <= 11 && Math.abs(knob.y - event.clientY) <= 11) {
          if (!beginDrag(yn, event, 'rotate')) setStatus('无法旋转该节点', 'warn');
          return;
        }
        var yh = nearestGizmoHandle(yp, event.clientX, event.clientY, 11);
        if (yh) {
          if (yh.corner) {
            if (!beginDrag(yn, event, 'scale')) setStatus('无法缩放该节点', 'warn');
          } else if (!beginDrag(yn, event, 'rect')) {
            setStatus('无法调整该节点尺寸', 'warn');
          }
          return;
        }
      }
    }
  }

  function handlePointerMove(event) {
    if (!state.mode) return;
    if (groupMove(event)) return stopGameEvent(event);
    if (state.dragging) {
      stopGameEvent(event);
      updateDrag(event);
      return;
    }
    if (isUiEvent(event)) {
      state.canvasHoverNode = null;
      state.hoverCandidates = [];
      return;
    }
    stopGameEvent(event);
    state.pointerClient = { x: event.clientX, y: event.clientY };
    var now = nowMs();
    if (now - state.lastPointerHit < 45) return;
    state.lastPointerHit = now;
    if (state.mode === 'diagnose') return;
    if (state.mode === 'box') return;
    if (state.mode === 'ray') return rayAt(event.clientX, event.clientY, false);
    try {
      if (state.mode === 'pick') {
        var candidates = hitTestCandidates(event.clientX, event.clientY);
        state.hoverCandidates = candidates;
        state.canvasHoverNode = candidates.length ? candidates[0] : null;
      } else {
        state.hoverCandidates = [];
        state.canvasHoverNode = hitTestScene(event.clientX, event.clientY);
      }
    } catch (e) {}
  }

  function handlePointerUp(event) {
    if (!state.mode) return;
    if (groupUp(event)) return stopGameEvent(event);
    if (state.dragging) {
      if (isUiEvent(event) && event.pointerId !== state.dragging.pointerId) return;
      stopGameEvent(event);
      endDrag(true);
      return;
    }
    if (!isUiEvent(event)) stopGameEvent(event);
  }

  function handleBlockedEvent(event) {
    if (!state.mode) return;
    if (isUiEvent(event)) return;
    if (state.dragging || state.mode) stopGameEvent(event);
  }

  var pickHold = null;
  function cancelPickHold() {
    if (pickHold) clearTimeout(pickHold.timer);
    pickHold = null;
  }
  function startPickHold(source) {
    if (pickHold || groupDrag || fieldDrag || state.dragging) return;
    pickHold = { source: source, timer: setTimeout(function () {
      cancelPickHold();
      if (!state.visible) return;
      if (!isV3()) {
        if (state.mode !== 'pick') setMode('pick');
        if (state.mode === 'pick') {
          setText(state.el.modeText, '2D 拾取 · 点击画面选节点 · 3D 拾取仅支持 Creator 3.x');
          updateBannerPosition();
        }
        return;
      }
      setMode(state.mode === 'ray' ? 'pick' : 'ray');
    }, 450) };
  }
  function releasePick(source) {
    if (pickHold && pickHold.source === source) setMode('pick');
  }
  function setupPickHold(btn, listen) {
    listen(global, 'keyup', function (e) {
      if (shortcutActionForEvent(e) === 'pick') releasePick('key');
    }, true);
    listen(global, 'blur', function () { cancelPickHold(); cancelGroup(); });
    btn.style.touchAction = 'none';
    btn.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      btn.setPointerCapture(e.pointerId);
      startPickHold(e.pointerId);
    });
    btn.addEventListener('pointerup', function (e) { releasePick(e.pointerId); });
    btn.addEventListener('lostpointercapture', function (e) {
      if (pickHold && pickHold.source === e.pointerId) cancelPickHold();
    });
    btn.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    btn.addEventListener('click', function (e) { if (!e.detail) setMode('pick'); });
  }

  function toggleHelp() {
    var el = state.el;
    if (el.help.open) {
      if (el.help.close) el.help.close(); else el.help.removeAttribute('open');
      return;
    }
    cancelPickHold();
    if (state.mode) setMode(null);
    if (el.help.showModal) el.help.showModal(); else el.help.setAttribute('open', '');
    el.helpClose.focus();
  }

  function handleKeyDown(event) {
    if (event.isComposing) return;
    var path = event.composedPath ? event.composedPath() : [];
    var inPanel = state.el && (path.indexOf(state.el.panel) !== -1 || path.indexOf(state.root) !== -1);
    var target = event.target;
    var editing = path.some(function (n) {
      return n && n.tagName && (/^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName) || n.isContentEditable);
    }) || !!(target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable));
    var action = shortcutActionForEvent(event);
    if (action === 'hide' && (event.key === 'F8' || !editing)) {
      event.preventDefault();
      if (!event.repeat) toggle();
      return;
    }
    if (!state.visible) return;
    // 命令面板 / 设置 / 快照 / 方案弹窗的键盘处理
    if (state.cmdOpen) {
      var cmdList = getCommands();
      if (event.key === 'Escape') { event.preventDefault(); closeCommandPalette(); return; }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (cmdList.length) state.commandIndex = (state.commandIndex + (event.key === 'ArrowDown' ? 1 : -1) + cmdList.length) % cmdList.length;
        highlightCommandRow();
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        var picked = cmdList[state.commandIndex];
        if (picked) executeCommand(picked.id);
        return;
      }
      return;
    }
    if (state.settingsOpen) {
      if (event.key === 'Escape') { event.preventDefault(); closeSettingsModal(); }
      return;
    }
    if (state.snapshotsModalOpen) {
      if (event.key === 'Escape') { event.preventDefault(); closeSnapshotsModal(); }
      return;
    }
    if (state.planModalOpen) {
      if (event.key === 'Escape') { event.preventDefault(); closePlanModal(); }
      return;
    }
    if (action === 'palette' && !event.repeat) {
      stopGameEvent(event);
      openCommandPalette();
      return;
    }
    var helpKey = event.key === '?' && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (state.el.help && state.el.help.open) {
      if (event.key === 'Escape' || helpKey) { stopGameEvent(event); if (!event.repeat) toggleHelp(); }
      return;
    }
    if (event.key === 'Escape') {
      cancelPickHold();
      if (fieldDrag) { event.preventDefault(); cancelFieldDrag(); return; }
      if (cancelGroup()) { event.preventDefault(); return; }
      if (state.arrayEdit) { event.preventDefault(); closeArrayEditor(); return; }
      if (state.diffModalOpen) { event.preventDefault(); closeDiffModal(); return; }
      if (state.historyModalOpen) { event.preventDefault(); closeHistoryModal(); return; }
      if (state.spritePreview) { event.preventDefault(); closeSpritePreview(); return; }
      if (editing) return;
      if (state.mode) { setMode(null); return; }
      if (state.selected) { clearSelection(); return; }
      return;
    }
    if (editing || state.arrayEdit || state.diffModalOpen || state.historyModalOpen || state.spritePreview) return;
    if (helpKey) { stopGameEvent(event); if (!event.repeat) toggleHelp(); return; }
    if (action !== 'pick') cancelPickHold();
    if (action === 'undo') { event.preventDefault(); undoLast(); return; }
    if (action === 'redo') { event.preventDefault(); redoLast(); return; }
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      var combo = String(event.key || '').toLowerCase();
      if (combo === 'z') { event.preventDefault(); if (event.shiftKey) redoLast(); else undoLast(); return; }
      if (combo === 'y') { event.preventDefault(); redoLast(); return; }
      if (state.visible && (combo === 'c' || combo === 'v') && !editing &&
          !state.arrayEdit && !state.diffModalOpen && !state.historyModalOpen && !state.spritePreview) {
        event.preventDefault();
        if (combo === 'c') copySelectedNode(); else pasteCopiedNode(!!event.shiftKey);
        return;
      }
    }
    if ((event.ctrlKey || event.metaKey || event.altKey) && !action) return;
    if (editGroup.size && !fieldDrag && !groupDrag && !state.dragging &&
        (state.labPage === 'edit' || state.mode === 'move' || state.mode === 'box' || (!state.labPage && inPanel)) &&
        /^Arrow(Left|Right|Up|Down)$/.test(event.key)) {
      stopGameEvent(event);
      applyEditBatch(/Left|Right/.test(event.key) ? 'x' : 'y', 'add',
        (/Left|Down/.test(event.key) ? -1 : 1) * (event.shiftKey ? 10 : 1));
      return;
    }
    if (action === 'pick') {
      event.preventDefault();
      if (!event.repeat) startPickHold('key');
    } else if (event.repeat || groupDrag || fieldDrag || state.dragging) return;
    else if (action === 'box') { event.preventDefault(); setMode('box'); }
    else if (action === 'move' || action === 'rotate' || action === 'scale' || action === 'rect' || action === 'transform') {
      if (inPanel || state.mode || state.visible) {
        event.preventDefault();
        setMode(action === 'move' ? 'move' : (action === 'rotate' ? 'rotate' : (action === 'scale' ? 'scale' : (action === 'rect' ? 'rect' : 'transform'))));
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * DOM / CSS
   * ------------------------------------------------------------------ */
  function buildOverlay() {
    var host = document.createElement('div');
    host.id = '__cc_runtime_stats_host__';
    host.style.cssText = [
      'all: initial', 'position: fixed', 'left: 0', 'top: 0', 'width: 0', 'height: 0',
      'z-index: 2147483646', 'pointer-events: none',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif'
    ].join(';');
    var parent = document.documentElement || document.body;
    parent.appendChild(host);
    var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    state.host = host;
    state.root = root;

    var css = [
      ':host { all: initial; }',
      '[hidden] { display: none !important; }',
      '*, *::before, *::after { box-sizing: border-box; }',
      '.hl { position: fixed; left: 0; top: 0; width: 100vw; height: 100vh; pointer-events: none; z-index: 0; }',
      '.panel { position: fixed; left: 0; top: 0; bottom: 0; height: 100vh; width: 620px; max-width: calc(100vw - 24px); min-width: 380px; z-index: 1; pointer-events: auto;',
      '  display: flex; flex-direction: column; overflow: hidden; color: #dbe7ef;',
      '  background: linear-gradient(180deg, #101a24 0%, #0b131b 100%);',
      '  border-right: 1px solid rgba(112,178,212,.25); box-shadow: 12px 0 40px rgba(0,0,0,.42);',
      '  font: 12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;',
      '  -webkit-font-smoothing: antialiased; user-select: none; }',
      'input, textarea, select { font-family: inherit; }',
      'button { font-family: inherit; }',
      '.topbar { height: 48px; flex: none; display: flex; align-items: center; gap: 10px; padding: 0 9px 0 12px;',
      '  border-bottom: 1px solid rgba(122,176,205,.16); background: linear-gradient(110deg, rgba(29,91,117,.32), rgba(15,28,40,.12)); }',
      '.brand { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }',
      '.logo { width: 29px; height: 29px; border-radius: 8px; display: grid; place-items: center; flex: none;',
      '  color: #b6fbf1; font: 700 10px/1 ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing: .3px;',
      '  background: linear-gradient(145deg, #154b54, #0d2836); border: 1px solid rgba(90,218,202,.42); box-shadow: 0 0 18px rgba(52,196,178,.13); }',
      '.brand-text { min-width: 0; }',
      '.brand-title { font-size: 13px; font-weight: 650; letter-spacing: .15px; color: #effaff; line-height: 1.25; white-space: nowrap; }',
      '.brand-sub { display: block; max-width: 235px; margin-top: 1px; color: #7f9daf; font: 9.5px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.top-actions { display: flex; align-items: center; gap: 2px; flex: none; }',
      '.top-actions .tool { padding: 0 8px; background: transparent; border-color: transparent; color: var(--muted); }',
      '.top-actions .tool:hover { background: var(--hover); border-color: var(--line); color: var(--strong); }',
      '.tool { height: 27px; padding: 0 7px; display: inline-flex; align-items: center; justify-content: center; gap: 4px; border: 1px solid rgba(137,190,217,.18); border-radius: 6px;',
      '  background: rgba(255,255,255,.045); color: #bdd4e2; cursor: pointer; font: 10.5px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; white-space: nowrap; transition: background .12s,border-color .12s,color .12s; }',
      '.tool:hover { background: rgba(70,174,198,.16); border-color: rgba(132,225,218,.45); color: #f0ffff; }',
      '.tool.active { color: #05232a; background: linear-gradient(180deg, #7fe8d5, #45c3b6); border-color: rgba(146,255,238,.75); box-shadow: 0 3px 14px rgba(55,200,180,.24); }',
      '.tool kbd { padding: 0 3px; border: 1px solid rgba(157,214,230,.24); border-radius: 3px; background: rgba(0,0,0,.16); color: inherit; opacity: .72; font: 8.5px/1.45 ui-monospace,monospace; }',
      '.tool.active kbd { border-color: rgba(4,35,42,.25); }',
      '.tool.square { width: 27px; padding: 0; font-size: 14px; }',
      '.tool .shift-state { min-width: 15px; padding: 0 3px; border: 1px solid rgba(157,214,230,.24); border-radius: 3px; background: rgba(0,0,0,.16); font: 8.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace; text-align: center; }',
      '.tool.active .shift-state { border-color: rgba(4,35,42,.25); }',
      '.metrics { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); flex: none; border-bottom: 1px solid rgba(122,176,205,.14); background: rgba(5,12,18,.34); }',
      '.panel.v3 .metrics { grid-template-columns:repeat(4,minmax(0,1fr)); } .panel.v3 #metricRendered,.panel.v3 #metricPer,.panel.compact .metrics,.panel.compact .statline { display:none; }',
      '.metric { min-width: 0; padding: 6px 9px 7px; border-right: 1px solid rgba(122,176,205,.10); }',
      '.metric:last-child { border-right: 0; }',
      '.metric-label { display: block; color: #6f8fa3; font-size: 9.5px; line-height: 1.2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.metric-value { display: block; margin-top: 2px; color: #e7f3fa; font: 650 16px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace; font-variant-numeric: tabular-nums; }',
      '.metric-value.accent { color: #5fe1c5; } .metric-value.warn { color: #ffc477; } .metric-value.dim { color: #a9bdcb; }',
      '.statline { display: flex; align-items: center; gap: 7px; flex: none; height: 25px; padding: 0 10px; border-bottom: 1px solid rgba(122,176,205,.14); color: #6d8b9f; font-size: 9.5px; background: rgba(255,255,255,.012); }',
      '.statline .stat-dot { width: 5px; height: 5px; border-radius: 50%; flex: none; background: #4bdcc6; box-shadow: 0 0 6px rgba(75,220,198,.6); }',
      '.statline .types { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.statline .extra { flex: none; color: #5d7a8e; white-space: nowrap; }',
      '.workspace { display: flex; flex: 1; min-height: 0; min-width: 0; position: relative; }',
      '.tree-pane { display: flex; flex-direction: column; flex: none; width: var(--tree-w, 252px); min-width: 170px; min-height: 0; background: rgba(5,12,18,.25); }',
      '.search-row { display: flex; align-items: center; gap: 4px; padding: 8px 7px 6px; flex: none; }',
      '.search-box { position: relative; flex: 1; min-width: 0; }',
      '.search-icon { position: absolute; left: 7px; top: 50%; transform: translateY(-50%); color: #618095; font-size: 13px; pointer-events: none; }',
      '#searchInput { width: 100%; height: 28px; padding: 0 24px 0 23px; border: 1px solid rgba(115,169,199,.20); border-radius: 6px; outline: none;',
      '  background: #0a131b; color: #dbeaf4; font: 10.5px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; user-select: text; }',
      '#searchInput::placeholder { color: #577285; }',
      '#searchInput:focus { border-color: rgba(91,218,203,.55); box-shadow: 0 0 0 2px rgba(73,196,183,.10); }',
      '.clear-search { position: absolute; right: 2px; top: 2px; width: 24px; height: 24px; border: 0; background: transparent; color: #7f9aac; cursor: pointer; font-size: 14px; line-height: 1; }',
      '.clear-search:hover { color: #e4fbff; }',
      '.mini-btn { flex: none; width: 24px; height: 28px; border: 1px solid transparent; border-radius: 5px; background: transparent; color: #7895a8; cursor: pointer; font-size: 15px; line-height: 1; padding: 0; }',
      '.mini-btn:hover { background: rgba(74,164,201,.12); border-color: rgba(115,169,199,.18); color: #e4f7ff; }',
      '.tree { flex: 1; min-height: 0; overflow: auto; padding: 2px 0 8px; scrollbar-width: thin; scrollbar-color: #294654 transparent; outline: none; }',
      '.tree::-webkit-scrollbar, .detail-scroll::-webkit-scrollbar { width: 8px; height: 8px; }',
      '.tree::-webkit-scrollbar-thumb, .detail-scroll::-webkit-scrollbar-thumb { background: #244050; border-radius: 4px; }',
      '.tree-inner { position: relative; width: 100%; }',
      '.tree-row { position: absolute; left: 0; right: 0; display: flex; align-items: center; gap: 4px; height: 24px; min-height: 24px; padding: 0 7px 0 4px; border-left: 2px solid transparent; color: #afc5d4;',
      '  font: 11px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace; white-space: nowrap; cursor: default; }',
      '.tree-row:hover { background: rgba(74,164,201,.10); color: #e7f5ff; }',
      '.tree-row.selected { background: linear-gradient(90deg, rgba(53,187,170,.24), rgba(53,187,170,.06)); border-left-color: #4ddbc7; color: #f2ffff; }',
      '.tree-row.is-inactive .node-name { color: #6d8596; } .tree-row.is-inactive .glyph { opacity: .55; }',
      '.caret { flex: none; width: 13px; height: 20px; padding: 0; border: 0; background: transparent; color: #637f91; cursor: pointer; font-size: 11px; line-height: 1; display: inline-flex; align-items: center; justify-content: center; transition: transform .10s; }',
      '.caret.expanded { transform: rotate(90deg); }',
      '.caret.leaf { visibility: hidden; cursor: default; }',
      '.glyph { flex: none; width: 15px; height: 15px; border-radius: 3px; display: inline-grid; place-items: center; font: 700 8px/1 ui-monospace,SFMono-Regular,Menlo,monospace;',
      '  background: rgba(126,165,187,.12); color: #8ea8b7; }',
      '.glyph.sprite { background: rgba(56,189,248,.16); color: #7dd3fc; }',
      '.glyph.label { background: rgba(234,179,8,.14); color: #f5c86a; }',
      '.glyph.button { background: rgba(192,132,252,.15); color: #d6a3ff; }',
      '.glyph.script { background: rgba(96,165,250,.15); color: #a5c8ff; font-size: 7px; }',
      '.node-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.node-badge { flex: none; min-width: 15px; height: 15px; padding: 0 3px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid rgba(122,176,204,.15); border-radius: 99px; color: #668496; font: 9px/1 ui-monospace,SFMono-Regular,Menlo,monospace; }',
      '.node-dc { flex: none; margin-left: 2px; min-width: 26px; height: 15px; padding: 0 3px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid rgba(255,195,112,.28); border-radius: 3px; color: #ffcd85; background: rgba(255,174,80,.08); font: 600 8.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace; }',
      '.node-dc.zero { color: #617d8f; border-color: rgba(122,176,204,.12); background: transparent; }',
      '.node-dc.unavailable { color: #ffb0a6; border-color: rgba(255,139,120,.32); background: rgba(255,139,120,.06); }',
      '.node-diff { flex: none; color: #ffbf77; font-size: 10px; font-weight: 700; }',
      '.tree-row.changed .node-name { color: #ffd08f; }',
      '.tree-row.dragging { opacity: .38; }',
      '.tree-row.drop-before { box-shadow: inset 0 2px 0 #5ce3cc; }',
      '.tree-row.drop-after { box-shadow: inset 0 -2px 0 #5ce3cc; }',
      '.tree-row.drop-inside { background: rgba(255,193,116,.15); outline: 1px dashed #ffc174; outline-offset: -1px; }',
      '.tree-empty { padding: 24px 14px; color: #6e899c; font: 11px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; text-align: center; white-space: normal; }',
      '.tree-footer { flex: none; height: 24px; display: flex; align-items: center; justify-content: space-between; padding: 0 9px; border-top: 1px solid rgba(122,176,205,.14); color: #617d90; font-size: 9.5px; white-space: nowrap; }',
      '.splitter { flex: 0 0 7px; cursor: col-resize; position: relative; touch-action: none; }',
      '.splitter::after { content: ""; position: absolute; left: 3px; top: 0; bottom: 0; width: 1px; background: rgba(122,176,205,.18); }',
      '.splitter:hover::after, .splitter.dragging::after { background: rgba(83,218,202,.65); width: 2px; left: 2px; }',
      '.detail-pane { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; background: rgba(12,22,31,.44); }',
      '.empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 24px 28px; text-align: center; color: #7d99ab; }',
      '.empty-icon { width: 52px; height: 52px; border-radius: 16px; display: grid; place-items: center; margin-bottom: 12px; border: 1px solid rgba(93,190,203,.25);',
      '  background: radial-gradient(circle at 50% 30%, rgba(79,209,197,.17), rgba(79,209,197,.02)); color: #66d9cc; font: 600 21px/1 ui-monospace,monospace; }',
      '.empty-title { color: #d5e6f0; font-size: 14px; font-weight: 600; margin-bottom: 6px; }',
      '.empty-text { max-width: 255px; font-size: 11px; line-height: 1.75; }',
      '.kbd { display: inline-block; padding: 0 4px; border: 1px solid #2d495c; border-radius: 3px; background: #122230; color: #a9d4e5; font: 9.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace; }',
      '.detail { display: flex; flex-direction: column; flex: 1; min-height: 0; }',
      '.node-head { flex: none; padding: 10px 12px 9px; border-bottom: 1px solid rgba(122,176,205,.14); }',
      '.node-title-row { display: flex; align-items: center; gap: 7px; min-width: 0; }',
      '.detail-glyph { width: 20px; height: 20px; font-size: 10px; border-radius: 5px; }',
      '.node-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #effaff; font-size: 14px; font-weight: 650; }',
      '.node-state { flex: none; height: 18px; padding: 0 6px; display: inline-flex; align-items: center; border: 1px solid rgba(75,207,183,.25); border-radius: 99px; background: rgba(75,207,183,.10); color: #6fe0cc; font: 8.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing: .25px; }',
      '.node-state.inactive { border-color: rgba(136,154,166,.20); background: rgba(136,154,166,.08); color: #8b9eac; }',
      '.node-path { margin-top: 4px; max-height: 31px; overflow: hidden; color: #7895a8; font: 10px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace; word-break: break-all; cursor: copy; }',
      '.node-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; margin-top: 8px; }',
      '.switch { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; color: #a9c0d0; font-size: 10.5px; }',
      '.switch input { width: 13px; height: 13px; margin: 0; accent-color: #48cdbb; }',
      '.ghost { height: 23px; padding: 0 7px; border: 1px solid rgba(116,169,198,.20); border-radius: 5px; background: rgba(255,255,255,.035); color: #9fbacb; cursor: pointer; font: 10px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; }',
      '.ghost:hover { color: #e8f8ff; border-color: rgba(116,212,218,.45); background: rgba(79,205,194,.08); }',
      '.ghost:disabled { opacity: .35; cursor: default; }',
      '.detail-scroll { flex: 1; min-height: 0; overflow: auto; padding: 10px 12px 26px; scrollbar-width: thin; scrollbar-color: #294654 transparent; }',
      '.section-title { display: flex; align-items: center; justify-content: space-between; margin: 0 0 6px; color: #7e9caf; font-size: 9.5px; font-weight: 600; letter-spacing: .08em; }',
      '.section-title span { color: #5f7c8e; font-weight: 400; letter-spacing: 0; }',
      '.field-grid { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 5px 6px; margin-bottom: 12px; }',
      '.field { display: flex; align-items: center; gap: 4px; min-width: 0; height: 28px; padding: 0 6px; border: 1px solid rgba(117,169,194,.16); border-radius: 5px; background: #0b151e; }',
      '.field:focus-within { border-color: rgba(80,214,196,.60); background: #0d1a23; box-shadow: 0 0 0 2px rgba(80,214,196,.08); }',
      '.field-label { flex: none; color: #738fa2; font: 9.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace; white-space: nowrap; }',
      '.field input { flex: 1; min-width: 0; width: 100%; padding: 0; border: 0; outline: 0; background: transparent; color: #e3f3fb; text-align: right; font: 10.5px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace; font-variant-numeric: tabular-nums; }',
      '.field input::-webkit-inner-spin-button { display: none; }',
      '.field input:focus { color: #fff; }',
      '.comp-card { margin-bottom: 6px; border: 1px solid rgba(113,166,193,.17); border-radius: 7px; background: rgba(7,15,22,.55); overflow: hidden; }',
      '.comp-card.collapsed .comp-body { display: none; } .comp-card.collapsed .comp-chevron { transform: rotate(-90deg); }',
      '.comp-head { display: flex; align-items: center; gap: 6px; min-height: 29px; padding: 3px 7px; cursor: pointer; }',
      '.comp-head:hover { background: rgba(74,164,201,.07); }',
      '.comp-chevron { flex: none; color: #6e8b9e; font-size: 10px; transition: transform .12s; }',
      '.comp-title { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 6px; overflow: hidden; color: #c6dbe8; font-size: 11px; font-weight: 600; white-space: nowrap; }',
      '.comp-class { overflow: hidden; text-overflow: ellipsis; color: #6d8a9d; font: 9px ui-monospace,SFMono-Regular,Menlo,monospace; font-weight: 400; }',
      '.comp-enabled { flex: none; display: flex; align-items: center; gap: 4px; color: #8faabd; font-size: 9.5px; white-space: nowrap; cursor: pointer; }',
      '.comp-enabled input { width: 12px; height: 12px; margin: 0; accent-color: #48cdbb; }',
      '.comp-body { padding: 6px 8px 7px; border-top: 1px solid rgba(113,166,193,.12); }',
      '.prop-row { display: grid; grid-template-columns: minmax(72px,39%) minmax(0,1fr); align-items: center; gap: 7px; min-height: 25px; padding: 2px 0; }',
      '.prop-key { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #8fa9ba; font: 10px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace; cursor: help; }',
      '.prop-ctrl { display: flex; align-items: center; justify-content: flex-end; gap: 5px; min-width: 0; }',
      '.prop-input { width: 100%; height: 23px; min-width: 0; padding: 0 5px; border: 1px solid rgba(117,169,194,.16); border-radius: 4px; outline: 0; background: #0b151e; color: #d9ebf6; font: 10px/1 ui-monospace,SFMono-Regular,Menlo,monospace; text-align: right; }',
      '.prop-input:focus { border-color: rgba(80,214,196,.6); color: #fff; }',
      '.prop-input.invalid { border-color: #ff9b8c; }',
      '.prop-check { width: 14px; height: 14px; margin: 0; accent-color: #48cdbb; }',
      '.prop-color { width: 30px; height: 21px; padding: 0; border: 1px solid rgba(117,169,194,.2); border-radius: 4px; background: transparent; cursor: pointer; }',
      '.prop-color-code { color: #6f8c9f; font: 9px ui-monospace,SFMono-Regular,Menlo,monospace; white-space: nowrap; }',
      '.prop-ro { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #708c9e; font: 10px ui-monospace,SFMono-Regular,Menlo,monospace; text-align: right; }',
      '.prop-ro, .prop-key { user-select: text; -webkit-user-select: text; }',
      '.sprite-frame-ctrl { min-width: 0; }',
      '.sprite-frame-name { flex: 1; min-width: 0; height: 22px; padding: 0 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border: 1px solid rgba(96,202,222,.25); border-radius: 4px; outline: 0; background: rgba(37,113,140,.17); color: #8ee8f6; cursor: zoom-in; font: 10px/1 ui-monospace,SFMono-Regular,Menlo,monospace; text-align: left; }',
      '.sprite-frame-name:hover { border-color: rgba(120,235,245,.7); background: rgba(53,161,185,.25); color: #e4fdff; }',
      '.sprite-copy { flex: none; width: 23px; height: 22px; padding: 0; border: 1px solid rgba(117,169,194,.18); border-radius: 4px; outline: 0; background: rgba(255,255,255,.04); color: #8eaabd; cursor: pointer; font-size: 12px; line-height: 1; }',
      '.sprite-copy:hover { color: #efffff; border-color: rgba(84,224,215,.55); background: rgba(67,190,186,.16); }',
      '.op-btn.dc-btn { display: inline-flex; align-items: center; gap: 4px; }',
      '.op-btn.dc-btn .dc-state { min-width: 15px; padding: 0 3px; border: 1px solid rgba(116,169,198,.22); border-radius: 3px; color: #66869a; font: 8.5px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace; text-align: center; }',
      '.op-btn.dc-btn.on { color: #ffd08f; border-color: rgba(255,193,116,.58); background: rgba(255,174,80,.14); box-shadow: inset 0 0 0 1px rgba(255,193,116,.08); }',
      '.op-btn.dc-btn.on .dc-state { color: #1b1206; border-color: rgba(255,208,143,.8); background: linear-gradient(180deg,#ffd08f,#f4af61); font-weight: 650; }',
      '.prop-empty { padding: 4px 2px; color: #607d8f; font-size: 10px; }',
      '.footer { flex: none; min-height: 27px; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 10px; border-top: 1px solid rgba(122,176,205,.14); background: #0b131b; color: #688597; font-size: 9.5px; }',
      '.status { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.status.ok { color: #6edbc8; } .status.warn { color: #ffbf77; } .status.err { color: #ff9b8c; }',
      '.keys { flex: none; color: #5f7b8d; white-space: nowrap; }',
      '.keys kbd { padding: 0 3px; border: 1px solid #284455; border-radius: 3px; background: #102130; color: #9fc4d6; font: 9px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace; }',
      '.mode-banner { position: fixed; top: 14px; z-index: 3; display: flex; align-items: center; gap: 7px; padding: 7px 12px; pointer-events: none;',
      '  border: 1px solid rgba(83,221,205,.55); border-radius: 999px; background: rgba(8,22,29,.93); box-shadow: 0 8px 24px rgba(0,0,0,.4); color: #dcfef9;',
      '  font: 11.5px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; white-space: nowrap; }',
      '.mode-banner.move { border-color: rgba(255,188,110,.62); color: #ffedcf; }',
      '.mode-dot { width: 6px; height: 6px; border-radius: 50%; background: #4ee2cc; box-shadow: 0 0 8px #4ee2cc; }',
      '.mode-banner.move .mode-dot { background: #ffbf77; box-shadow: 0 0 8px #ffbf77; }',
      '.mode-banner kbd { padding: 0 4px; border: 1px solid currentColor; border-radius: 3px; font: 9px/1.4 ui-monospace,monospace; opacity: .8; }',
      '.panel-resize { position: absolute; top: 0; right: 0; bottom: 0; width: 6px; z-index: 5; cursor: ew-resize; background: transparent; touch-action: none; }',
      '.panel-resize:hover { background: rgba(80,214,196,.12); }',
      '.asset-modal { position: fixed; left: 0; top: 0; right: 0; bottom: 0; z-index: 8; display: flex; align-items: center; justify-content: center; padding: 18px; pointer-events: auto; }',
      '.asset-backdrop { position: absolute; left: 0; top: 0; right: 0; bottom: 0; background: rgba(2,8,13,.76); -webkit-backdrop-filter: blur(3px); backdrop-filter: blur(3px); }',
      '.asset-dialog { position: relative; max-width: 94vw; max-height: 94vh; display: flex; flex-direction: column; overflow: hidden; border: 1px solid rgba(115,204,211,.38); border-radius: 12px; background: #0d1821; box-shadow: 0 22px 80px rgba(0,0,0,.65); }',
      '.asset-head { flex: none; display: flex; align-items: center; gap: 7px; padding: 11px 13px 10px; border-bottom: 1px solid rgba(122,176,205,.16); background: linear-gradient(100deg, rgba(15,54,68,.45), rgba(12,28,39,.2)); }',
      '.asset-head-text { flex: 1; min-width: 0; }',
      '.asset-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #effaff; font: 650 13px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace; }',
      '.asset-meta { margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #7e9fb3; font: 10px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace; }',
      '.asset-body { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: auto; padding: 20px 24px; background: #081119; }',
      '.asset-checker { flex: none; padding: 8px; border-radius: 7px; background-color: #0b141b; background-image: linear-gradient(45deg, #1b2a34 25%, transparent 25%), linear-gradient(-45deg, #1b2a34 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #1b2a34 75%), linear-gradient(-45deg, transparent 75%, #1b2a34 75%); background-size: 16px 16px; background-position: 0 0, 0 8px, 8px -8px, -8px 0; box-shadow: 0 6px 28px rgba(0,0,0,.35); }',
      '#assetCanvas { display: block; max-width: none; image-rendering: auto; }',
      '.asset-fallback { padding: 44px 50px; color: #92aec0; font-size: 12px; text-align: center; }',
      '.asset-foot { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 8px 14px; border-top: 1px solid rgba(122,176,205,.14); color: #6c8b9e; font-size: 10px; }',
      '.asset-foot kbd { padding: 0 4px; border: 1px solid #284455; border-radius: 3px; background: #102130; color: #9fc4d6; font: 9px/1.45 ui-monospace,monospace; }',
      '.opsbar { flex: none; display: flex; flex-direction: column; align-items: stretch; gap: 3px; padding: 3px 6px; border-bottom: 1px solid rgba(122,176,205,.14); background: rgba(7,18,26,.65); }',
      '.ops-row { display: flex; align-items: center; flex-wrap: wrap; gap: 3px; min-height: 23px; }',
      '.opsbar.wide { flex-direction: row; flex-wrap: wrap; align-items: center; }',
      '.opsbar.wide .ops-row { display: contents; }',
      '.op-btn { flex: none; height: 23px; padding: 0 5px; border: 1px solid rgba(137,190,217,.18); border-radius: 5px; background: rgba(255,255,255,.035); color: #a9c3d3; cursor: pointer; font: 9.5px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; white-space: nowrap; }',
      '.op-btn:hover:not(:disabled) { color: #efffff; border-color: rgba(132,225,218,.48); background: rgba(70,174,198,.14); }',
      '.op-btn:disabled { opacity: .32; cursor: default; }',
      '.op-btn.active { color: #7ff0e2; border-color: rgba(119,228,214,.45); }',
      '.op-btn kbd { margin-left: 1px; padding: 0 2px; border: 1px solid rgba(105,155,180,.25); border-radius: 3px; color: #65879b; font: 8px/1.35 ui-monospace,monospace; }',
      '.op-btn.warn { color: #04232a; background: linear-gradient(180deg,#ffd08f,#f4af61); border-color: rgba(255,208,143,.8); font-weight: 650; }',
      '.op-btn.has-diff { color: #ffd08f; border-color: rgba(255,193,116,.48); background: rgba(255,174,80,.09); }',
      '.op-sep { flex: none; width: 1px; height: 15px; margin: 0 2px; background: rgba(122,176,205,.16); }',
      '.dc-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 10px; padding: 6px 8px; margin-bottom: 9px; border: 1px solid rgba(255,193,116,.22); border-radius: 6px; background: rgba(255,174,80,.045); color: #9bb6c7; font: 10px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace; }',
      '.dc-summary b { color: #ffd08f; font-weight: 650; }',
      '.dc-summary.warn { border-color: rgba(255,139,120,.3); color: #ffb0a6; }',
      '.dc-summary span { white-space: nowrap; }',
      '.struct-ctrl { flex-wrap: wrap; gap: 3px 5px; }',
      '.struct-field { display: flex; align-items: center; gap: 3px; min-width: 0; }',
      '.struct-label { color: #67879a; font: 9px ui-monospace,Monaco,monospace; }',
      '.struct-input { width: 48px !important; min-width: 32px; text-align: right; }',
      '.array-edit-btn { height: 22px; font-size: 10px; }',
      '.diff-dialog { width: min(760px, 94vw); max-height: 88vh; }',
      '.diff-list, .history-list { flex: 1; min-height: 0; overflow: auto; padding: 10px 12px; background: #0a141d; scrollbar-width: thin; }',
      '.diff-empty { padding: 28px 24px; color: #7895a8; font-size: 12px; line-height: 1.8; text-align: center; white-space: pre-line; }',
      '.diff-item { margin-bottom: 6px; padding: 7px 9px; border-left: 2px solid #ffc174; border-radius: 4px; background: rgba(255,193,116,.055); }',
      '.diff-item.added { border-left-color: #5fe1c5; background: rgba(95,225,197,.055); }',
      '.diff-item.removed { border-left-color: #ff8b78; background: rgba(255,139,120,.055); }',
      '.diff-item-head { color: #f0faff; font-size: 11.5px; font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.diff-item-path { margin-top: 2px; color: #7290a3; font: 9.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace; word-break: break-all; user-select: text; }',
      '.diff-fields { margin-top: 4px; padding-top: 4px; border-top: 1px solid rgba(122,176,205,.1); color: #c2d8e5; font: 10px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace; user-select: text; }',
      '.diff-field { white-space: pre-wrap; word-break: break-all; }',
      '.diff-field .diff-fk { color: #ffd58f; }',
      '.diff-actions { display: flex; gap: 6px; }',
      '.history-item { display: flex; align-items: center; gap: 8px; min-height: 27px; padding: 2px 7px; border-left: 2px solid transparent; border-radius: 4px; color: #b9d1e0; font-size: 10.5px; }',
      '.history-item.current { border-left-color: #5fe1c5; background: rgba(95,225,197,.07); }',
      '.history-item.undone { opacity: .5; }',
      '.history-state { flex: none; min-width: 38px; color: #6fdcc9; font: 9px ui-monospace,monospace; }',
      '.history-item.undone .history-state { color: #ffbf77; }',
      '.history-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.history-time { flex: none; color: #5f7c8f; font: 9px ui-monospace,monospace; }',
      '.json-dialog { width: min(720px, 94vw); max-height: 90vh; }',
      '.json-body { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 10px 12px; background: #081119; }',
      '.json-textarea { width: 100%; height: min(48vh, 460px); resize: vertical; padding: 9px 10px; border: 1px solid rgba(105,183,207,.28); border-radius: 6px; outline: none; background: #0a151e; color: #d4ebf8; font: 10.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace; user-select: text; white-space: pre; }',
      '.json-textarea:focus { border-color: rgba(91,218,203,.65); }',
      '.json-error { min-height: 18px; padding-top: 6px; color: #ff9b8c; font-size: 10.5px; }',
      '.asset-modal .ghost { flex: none; }',

      // The banner and dialogs are siblings of the panel. Keep their palette in sync.
      '.inspector-ui { color-scheme: dark; --base:#0e1923; --raised:#152634; --well:#09131c; --line:#2c4353; --text:#d3e5ef; --strong:#f3faff; --muted:#92adbf;',
      '  --accent:#65e1cd; --tint:#164340; --on-accent:#062628; --hover:#203a4a; --warn:#ffca82; --danger:#ff9c90; --blue:#83d4ff; --violet:#d8adff; }',
      '.inspector-ui[data-theme="day"] { color-scheme: light; --base:#f4f7fb; --raised:#fff; --well:#eaf0f6; --line:#c6d3e1; --text:#334961; --strong:#10263e; --muted:#506680;',
      '  --accent:#075db9; --tint:#d9eaff; --on-accent:#fff; --hover:#e0eaf5; --warn:#8e4b00; --danger:#ae2a39; --blue:#00618e; --violet:#7439a7; }',
      '.inspector-ui[data-theme="dusk"] { --base:#201d30; --raised:#2a263e; --well:#171524; --line:#48415e; --text:#e3ddf6; --strong:#fff7ff; --muted:#b6adcf;',
      '  --accent:#c8a5ff; --tint:#493462; --on-accent:#241331; --hover:#393250; --warn:#ffcf83; --danger:#ff9cae; --blue:#93cffb; --violet:#f2a7e4; }',
      '.panel { container-type:inline-size; min-width:0; max-width:calc(100vw - 24px); height:100dvh; background:var(--base); color:var(--text); border-color:var(--line); }',
      '.topbar,.asset-head,.footer,.opsbar,.asset-dialog,.mode-banner { background:var(--raised); border-color:var(--line); color:var(--text); }',
      '.topbar { height:42px; gap:6px; padding:0 9px; } .brand-title,.brand-sub { overflow:hidden; text-overflow:ellipsis; }',
      '.logo,.empty-icon,.node-state,.sprite-frame-name,.op-btn.active { background:var(--tint); border-color:var(--accent); color:var(--accent); box-shadow:none; }',
      '.brand-title,.node-title,.empty-title,.metric-value,.asset-title,.diff-item-head,.comp-title,.field input,.field input:focus,.prop-input:focus { color:var(--strong); }',
      '.metric-value.dim,.tree-row,.switch,.prop-key,.prop-ro,.comp-enabled,.diff-fields,.history-item,.dc-summary,.asset-fallback { color:var(--text); }',
      '.brand-sub,.metric-label,.statline,.statline .extra,.tree-footer,.tree-empty,.tree-row.is-inactive .node-name,.caret,.node-badge,.node-dc.zero,.node-path,.empty,.node-state.inactive,.comp-chevron,.comp-class { color:var(--muted); }',
      '.section-title,.section-title span,.field-label,.struct-label,.prop-empty,.prop-color-code,.keys,.asset-meta,.asset-foot,.diff-empty,.diff-item-path,.history-time,.search-icon,#searchInput::placeholder,.clear-search,.mini-btn,.op-btn.dc-btn .dc-state { color:var(--muted); }',
      '.metrics,.tree-pane,.asset-body,.json-body,.diff-list,.history-list { background:var(--well); } .detail-pane { background:var(--base); }',
      '.metric,.metrics,.statline,.node-head,.tree-footer,.comp-body,.asset-foot,.diff-fields,.node-badge,.node-dc.zero { border-color:var(--line); }',
      '.statline .stat-dot,.mode-dot,.splitter:hover::after,.splitter.dragging::after { background:var(--accent); box-shadow:none; } .splitter::after,.op-sep { background:var(--line); }',
      '.tree,.detail-scroll,.history-list,.diff-list { scrollbar-color:var(--line) transparent; overscroll-behavior:contain; } .tree::-webkit-scrollbar-thumb,.detail-scroll::-webkit-scrollbar-thumb { background:var(--line); }',
      '.tree-row:hover,.comp-head:hover { background:var(--hover); color:var(--strong); } .tree-row.selected,.history-item.current,.diff-item.added { background:var(--tint); border-left-color:var(--accent); color:var(--strong); }',
      '.tree-row.drop-before { box-shadow:inset 0 2px var(--accent); } .tree-row.drop-after { box-shadow:inset 0 -2px var(--accent); } .tree-row.drop-inside { outline-color:var(--warn); }',
      '.glyph { color:var(--muted); } .glyph.sprite,.glyph.script { color:var(--blue); } .glyph.button { color:var(--violet); }',
      '.metric-value.accent,.status.ok,.history-state { color:var(--accent); } .metric-value.warn,.status.warn,.glyph.label,.node-dc,.node-diff,.tree-row.changed .node-name,.dc-summary b,.diff-field .diff-fk,.history-item.undone .history-state,.mode-banner.move { color:var(--warn); }',
      '.status.err,.json-error,.node-dc.unavailable,.dc-summary.warn { color:var(--danger); } .prop-input.invalid,.diff-item.removed { border-color:var(--danger); }',
      '.comp-card,.field,.prop-input,.json-textarea,#searchInput,.prop-color { background:var(--raised); color:var(--text); border-color:var(--line); }',
      '.prop-input,.json-textarea { background:var(--well); } .switch input,.comp-enabled input,.prop-check { accent-color:var(--accent); }',
      '.field:focus-within,.prop-input:focus,.json-textarea:focus,#searchInput:focus { background:var(--raised); border-color:var(--accent); box-shadow:none; }',
      '.inspector-ui button:focus-visible,.inspector-ui select:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }',
      '.op-btn,.tool,.ghost,.sprite-copy,.kbd,.keys kbd,.asset-foot kbd { background:var(--base); border-color:var(--line); color:var(--text); }',
      '.tool:hover,.op-btn:hover:not(:disabled),.ghost:hover,.mini-btn:hover,.sprite-copy:hover,.sprite-frame-name:hover,.clear-search:hover { background:var(--hover); color:var(--strong); border-color:var(--accent); }',
      '.tool.active,.ops-row-tools .op-btn.active,.ops-row-tools .op-btn.active:hover { background:var(--accent); color:var(--on-accent); border-color:var(--accent); box-shadow:none; }',
      '.op-btn.has-diff,.op-btn.dc-btn.on { color:var(--warn); border-color:var(--warn); } .op-btn.warn,.op-btn.dc-btn.on .dc-state { background:var(--warn); color:var(--base); border-color:var(--warn); }',
      '.op-btn kbd,.tool .shift-state { background:none; color:inherit; border-color:currentColor; opacity:.76; } .theme-select { padding:0 4px; }',
      '.asset-dialog { font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; } .asset-foot,.diff-actions { flex-wrap:wrap; gap:6px; }',
      '.asset-checker { background-color:var(--raised); background-image:conic-gradient(var(--line) 25%,transparent 0 50%,var(--line) 0 75%,transparent 0); background-position:0 0; }',
      '.opsbar { gap:4px; padding:5px 8px; } .op-btn { height:25px; font-size:10.5px; } .ops-row-tools .op-btn { flex:1 0 auto; }',
      '.ops-row-record,.opsbar.wide .ops-row-record > * { order:1; } .opsbar.wide .ops-row-tools .op-btn { flex:none; } .tree-footer { gap:8px; } .tree-footer span:last-child { overflow:hidden; text-overflow:ellipsis; }',
      '.mode-banner { max-width:calc(100vw - 16px); white-space:normal; } .clear-search { display:none; } #searchInput:not(:placeholder-shown) + .clear-search { display:block; }',
      '@container (max-width:575px) { .op-btn kbd,.keys,.op-sep { display:none; } .op-btn { padding:0 4px; } .metric { padding:5px; } .metric-value { font-size:13px; } }',
      '@container (max-width:455px) {',
      '  .workspace { flex-direction:column; overflow:auto; } .tree-pane { width:100%; flex:0 0 39%; min-height:115px; border-bottom:1px solid var(--line); } .splitter { display:none; }',
      '  .detail-pane { flex:1 0 185px; } .empty { padding:10px; } .empty-icon,.logo { display:none; } .brand-title { font-size:11px; }',
      '  .opsbar { padding:4px 7px; } .ops-row { gap:3px; } .op-btn { font-size:10px; } .statline .extra { max-width:50%; overflow:hidden; text-overflow:ellipsis; }',
      '  .metric { padding:5px 2px; text-align:center; } .metric-label { font-size:9px; } .metric-value { font-size:12px; overflow:hidden; text-overflow:ellipsis; }',
      '  .tree-footer { height:20px; } .node-head,.detail-scroll { padding:6px 8px; }',
      '}',
      '@media (max-width:404px) { .panel { max-width:100vw; } .panel-resize { display:none; } }',
      '@media (max-height:480px) { .panel { overflow-y:auto; } .workspace { flex:1 0 220px; } .statline,.brand-sub { display:none; } }'
    ].join('\n') + `
.inspector-ui {
  --base:#101e2a; --raised:#172b39; --well:#0a1520; --line:#304958;
  --text:#d0e2ee; --strong:#f3fbff; --muted:#9eb9ca; --accent:#62e4cb; --tint:#124440;
  --shadow:rgba(2,9,16,.34); --glow:rgba(41,214,197,.12);
}
.inspector-ui[data-theme="day"] {
  --base:#f3f6fb; --raised:#fff; --well:#e8eff7; --line:#c6d3e3;
  --text:#2e455d; --strong:#10253e; --muted:#4c637c; --accent:#074fa8; --tint:#d4e6ff;
  --shadow:rgba(21,48,83,.16); --glow:rgba(38,127,240,.11);
}
.inspector-ui[data-theme="dusk"] {
  --base:#231e34; --raised:#302942; --well:#19162a; --line:#514766;
  --text:#e6def6; --strong:#fff8ff; --muted:#c2b6da; --accent:#d6b5ff; --tint:#493461;
  --shadow:rgba(12,5,24,.38); --glow:rgba(219,144,255,.14);
}
.panel { box-shadow:8px 0 28px var(--shadow); font-variant-numeric:tabular-nums; }
.topbar,.asset-head { background:linear-gradient(105deg,var(--glow),transparent 65%),var(--raised); }
.logo { background:var(--accent); color:var(--on-accent); letter-spacing:-.5px; font-size:12px; }
.brand-sub,.statline,.field-label,.footer,.section-title span,.comp-class { font-size:10px; }
.statline .stat-dot,.mode-dot { box-shadow:0 0 0 3px var(--glow); }
.mode-banner.move .mode-dot { background:var(--warn); box-shadow:none; }
.op-btn kbd,.tool .shift-state,.op-btn.dc-btn .dc-state { border-color:var(--line); opacity:1; font-size:9px; }
.op-btn:not(.active) kbd { color:var(--muted); background:var(--well); }
.op-btn.active kbd,.tool.active .shift-state { border-color:currentColor; }
.ops-row-record .op-btn:not(.warn,.has-diff,:hover) { background:transparent; border-color:transparent; }
.op-btn:disabled,.ghost:disabled { opacity:.54; }
.inspector-ui button:active:not(:disabled) { box-shadow:inset 0 1px 4px var(--shadow); }
.inspector-ui button.active:focus-visible { outline-color:var(--on-accent); outline-offset:-4px; }
.panel-resize:hover { background:var(--glow); }
.caret:hover,.node-path:hover { color:var(--accent); }
.tree-row.selected { background:linear-gradient(100deg,var(--tint),var(--glow)); }
.tree-row.selected .node-name { font-weight:600; }
.tree-row .glyph { border-radius:4px; }
.empty { overflow:auto; justify-content:safe center; background:radial-gradient(ellipse at center,var(--glow),transparent 70%); }
.empty-icon { box-shadow:0 0 0 6px var(--glow); }
.node-head { background:var(--raised); }
.node-state { font-size:9px; font-weight:600; }
.section-title { font-size:11px; letter-spacing:.02em; color:var(--strong); }
.comp-head { background:linear-gradient(95deg,var(--glow),transparent); }
.prop-key,.prop-input,.prop-ro,.ghost,.switch { font-size:10.5px; }
.field input,.comp-title,#searchInput { font-size:11px; }
.field:focus-within,.prop-input:focus,.json-textarea:focus,#searchInput:focus { box-shadow:0 0 0 2px var(--glow); }
.field:focus-within .field-label { color:var(--accent); }
.prop-input.invalid { border-color:var(--danger); }
.detail-scroll { container-type:inline-size; }
@container (max-width:240px) {
  .field-grid { grid-template-columns:1fr; }
  .prop-row { grid-template-columns:minmax(0,36%) minmax(0,1fr); gap:4px; }
  .dc-summary span { white-space:normal; overflow-wrap:anywhere; }
}
@container (min-width:576px) {
  .metric-label { font-size:10.5px; }
  .topbar { padding-inline:12px 9px; height:46px; }
  .node-actions { gap:7px; }
}
@container (max-width:455px) {
  .topbar { padding-inline:6px; gap:4px; }
  .top-actions { gap:3px; }
  .tool:not(.square) { padding-inline:4px; }
  .ops-row-tools { display:grid; grid-template-columns:1.3fr repeat(4,1fr); }
  .ops-row-tools .op-btn { padding-inline:2px; }
  .ops-row-record .op-btn { padding-inline:3px; }
  .detail-pane { flex-basis:220px; }
}
@container (max-width:320px) {
  .topbar { flex-wrap:wrap; height:auto; padding-block:5px; }
  .brand { flex-basis:100%; }
  .brand-text,.top-actions { width:100%; display:flex; justify-content:space-between; gap:4px; }
  .brand-title { flex:none; }
  .metrics { grid-template-columns:repeat(3,minmax(0,1fr)); }
}
@media (max-height:560px) {
  .panel { overflow-y:auto; }
  .workspace { flex:1 0 245px; }
}

.lab-nav { display:flex; flex:none; gap:3px; padding:5px 7px; background:var(--well); border-bottom:1px solid var(--line); overflow-x:auto; }
.lab-nav .ghost { flex:1; height:27px; padding:0 5px; color:var(--muted); background:transparent; border-color:transparent; white-space:nowrap; font-size:11px; }
.lab-nav .ghost:hover { background:var(--hover); color:var(--strong); }
.lab-nav .ghost[aria-pressed=true] { color:var(--accent); background:var(--tint); border-color:var(--line); font-weight:650; }
.lab-body { flex:0 1 auto; min-height:90px; max-height:40%; overflow:auto; overscroll-behavior:contain; padding:8px; font-size:12px; background:var(--base); line-height:1.55; border-bottom:1px solid var(--line); overflow-wrap:anywhere; }
.lab-body.full { flex:1 0 200px; max-height:none; }
.lab-full .workspace,.lab-full .opsbar .ops-row-tools,.lab-body[hidden] { display:none; }
.lab-card { padding:10px; border:1px solid var(--line); background:var(--raised); border-radius:9px; }
.lab-card + .lab-card,.lab-row + .lab-row,.lab-note + .lab-card { margin-top:7px; }
.lab-note { color:var(--muted); font-size:11px; margin:3px 0; }
.lab-row { display:flex; flex-wrap:wrap; gap:5px; align-items:center; }
.lab-card > details { margin:7px 0; }
.lab-card > details > summary { color:var(--muted); cursor:pointer; font-size:11px; }
.lab-card > details[open] > summary { color:var(--accent); margin-bottom:5px; }
.lab-card + .field-grid { margin-top:8px; }
.lab-body input,.lab-body select,.lab-body button { max-width:100%; min-height:26px; padding:3px 7px; font-size:11px; border-radius:6px; }
.lab-body input,.lab-body select { background:var(--well); color:var(--strong); border:1px solid var(--line); }
.lab-body strong { color:var(--strong); }
.lab-body button:hover:not(:disabled) { color:var(--accent); background:var(--tint); }
.tree-row .edit-check { flex:none; width:14px; height:14px; border:1px solid var(--muted); background:var(--well); color:var(--strong); padding:0; line-height:12px; font-size:11px; border-radius:4px; cursor:pointer; }
.tree-row .edit-check[aria-pressed=true],.lab-body button[aria-pressed=true] { background:var(--accent); color:var(--on-accent); border-color:var(--accent); }
#themeEditor { flex:none; padding:10px; border:1px solid var(--line); border-radius:6px; background:var(--raised); font-size:11px; }
#themeEditor label { display:flex; align-items:center; gap:5px; padding-right:6px; }
#themeEditor input { width:32px; height:26px; border:1px solid var(--line); border-radius:6px; cursor:pointer; padding:2px; background:var(--well); }
#themeEditor button { min-height:25px; }
#themeSelect { width:160px; max-width:55%; }
.settings-form .shift-state { min-width:26px; padding:1px 6px; border:1px solid var(--line); border-radius:4px; background:var(--well); color:var(--muted); font:10px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace; text-align:center; }
.settings-form #shiftBtn { display:inline-flex; align-items:center; gap:6px; }
.settings-form #shiftBtn.active { border-color:var(--accent); color:var(--accent); background:var(--tint); }
#helpDialog { pointer-events:auto; width:min(490px,94vw); max-height:85vh; padding:0; margin:auto; background:var(--base); color:var(--text); border:1px solid var(--line); border-radius:5px; box-shadow:0 12px 46px var(--shadow); font:13px/1.6 -apple-system,"PingFang SC",sans-serif; overscroll-behavior:contain; }
#helpDialog::backdrop { background:#0007; }
#helpDialog header { position:sticky; top:0; display:flex; align-items:center; justify-content:space-between; padding:9px 15px; background:var(--raised); border-bottom:1px solid var(--line); }
#helpDialog section { padding:12px 16px; border-bottom:1px solid var(--line); }
#helpDialog strong { color:var(--accent); }
#helpDialog p { margin:5px 0; }
#helpDialog kbd { display:inline-block; min-width:105px; color:var(--blue); font:12px Menlo,monospace; }
@container (max-width:440px) { .panel .brand-sub { display:none; } .panel .brand-title { max-width:70px; } }
.inspector-ui[data-theme="code"] {
  --base:#1e1e1e; --raised:#252526; --well:#181818; --line:#383838; --text:#ccc; --strong:#f1f1f1;
  --muted:#aaa; --accent:#75beff; --on-accent:#101820; --blue:#9cdcfe; --violet:#c586c0;
  --hover:#303031; --tint:#094771; --glow:#007acc30; --warn:#e5c07b; --danger:#f48771;
  --focus:#007acc; --input:#313131; --shadow:#0004;
}
.panel button,.panel select,.panel .search-box,.panel .field,.panel .prop-input,.panel .comp-card,.panel .lab-card { border-radius:3px; }
.panel .topbar,.panel .opsbar,.panel .metrics { background:var(--raised); }
.panel .logo { background:none; color:var(--accent); border:none; }
.panel .tool,.panel .op-btn { font-size:11.5px; height:27px; }
.panel .tool:not(.active),.panel .op-btn:not(.active,.on,.warn,.has-diff) { background:transparent; border-color:transparent; color:var(--text); }
.panel .tool:not(.active):hover,.panel .op-btn:not(.active,.warn):enabled:hover { background:var(--hover); color:var(--strong); }
.panel #themeSelect { background:var(--input,var(--well)); width:160px; max-width:55%; border-color:var(--line); }
.panel .lab-nav { padding:0; gap:0; }
.panel .lab-nav .ghost { display:flex; align-items:center; justify-content:center; gap:7px; height:36px; border:0; border-right:1px solid var(--line); border-radius:0; font-size:12px; }
.panel .lab-nav .ghost[aria-pressed=true] { background:var(--base); color:var(--strong); box-shadow:inset 0 2px var(--focus,var(--accent)); font-weight:500; }
.lab-nav [aria-pressed=true] svg { color:var(--accent); }
.panel .opsbar { gap:1px; padding:3px 6px; }
.panel .ops-row { gap:2px; }
.panel .ops-row-record { border-top:1px solid var(--line); padding-top:2px; }
.panel .opsbar.wide .ops-row-record { display:flex; flex:1 0 auto; border:none; padding:0; }
.panel .ops-row-tools .op-btn { padding-inline:4px; }
.panel .op-btn kbd { border:none; font:10px Menlo,monospace; background:none; padding:0; }
.panel .op-sep { background:var(--line); }
#baselineBtn { margin-left:auto; }
.panel .tree-pane { background:var(--raised); }
.panel .tree-row { font-size:12px; }
.panel .tree-row.selected { background:var(--tint); border-color:var(--focus,var(--accent)); }
.panel .tree-row.selected .node-name { font-weight:500; }
.panel .tree-row:not(.is-inactive,.changed) .node-name { color:var(--strong); }
.panel .tree-row.is-inactive .node-name { color:var(--muted); font-style:italic; }
.inactive-eye { display:inline-flex; flex:none; color:var(--muted); }
[data-theme=code] .tree-row.is-inactive:not(.selected) .node-name { color:#919191; }
[data-theme=code] .tree-row.is-inactive.selected :is(.inactive-eye,.node-name) { color:#c1d7e6; }
.tree-row .glyph,.panel .node-badge { background:none; border:none; font-size:10px; }
.panel .node-head,.panel .empty { background:var(--base); }
.panel .section-title { padding:6px 0; margin-bottom:6px; border-bottom:1px solid var(--line); font-size:12px; }
.panel .comp-head { background:var(--raised); }
.panel .comp-head:hover { background:var(--hover); }
.panel .field,.panel .search-box,.panel .prop-input { background:var(--input,var(--well)); }
.panel .field { height:29px; padding:0; gap:0; }
.panel .field-label { padding:0 8px; height:100%; display:flex; align-items:center; font-size:11px; background:var(--raised); }
.panel .field-label:hover { color:var(--accent); background:var(--hover); }
.panel .field input { padding:0 7px; font-size:12px; }
.panel .prop-key,.panel .prop-input,.panel .prop-ro,.panel .ghost,.panel .switch,.panel #searchInput { font-size:11.5px; }
.panel .field:focus-within,.panel .search-box:focus-within,.panel .prop-input:focus { border-color:var(--focus,var(--accent)); box-shadow:none; }
[data-theme=code] .ops-row-tools .op-btn.active,[data-theme=code] .tool.active { background:#0069ad; color:white; border-color:#007acc; }
[data-theme=code] .footer { background:#006bab; border:0; min-height:23px; }
[data-theme=code] .footer :is(.status,.keys,kbd) { color:white; border:none; background:none; font-size:11px; }
[data-theme=code] .footer .err { background:#922b21; padding:3px 6px; }
.mode-banner.docked { top:auto; bottom:0; border:0; border-radius:0; padding:0 10px; height:23px; background:var(--raised); box-shadow:none; }
.mode-banner.docked #modeText { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
[data-theme=code] .mode-banner.docked { color:white; background:#006bab; }
.panel .node-state { background:none; border:none; padding:0; }
.panel .dc-summary.warn { color:var(--muted); background:none; border:0; padding:0; }
.panel .tree-footer span:last-child { display:none; }
@container (max-width:600px) { .panel .op-btn kbd { display:none; } .panel .ops-row-tools .op-btn { padding-inline:2px; } }
@container (max-width:455px) { .lab-nav svg { display:none; } .panel .op-btn { font-size:11px; } }
.ops-row-record { flex-wrap:wrap; }
@container (max-width:390px) { .lab-nav .ghost { padding:0 2px; } }
@media (max-height:640px) { .lab-body:not(.full) { flex-shrink:0; max-height:160px; } .panel { overflow-y:auto; } .workspace { flex:1 0 220px; } }
`;
    css += `
.toast { position:absolute; left:50%; bottom:40px; transform:translateX(-50%); z-index:30; display:flex; align-items:center; gap:10px; max-width:calc(100% - 30px); padding:8px 12px; border:1px solid var(--line); border-radius:7px; background:var(--raised); color:var(--strong); box-shadow:0 8px 28px var(--shadow); font-size:12px; pointer-events:auto; }
.toast button { flex:none; border:1px solid var(--accent); border-radius:4px; background:transparent; color:var(--accent); padding:3px 8px; cursor:pointer; }
.context-menu { position:fixed; z-index:40; min-width:210px; max-width:300px; max-height:70vh; overflow:auto; padding:5px; border:1px solid var(--line); border-radius:7px; background:var(--raised); color:var(--text); box-shadow:0 10px 34px var(--shadow); font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; pointer-events:auto; }
.context-menu .cm-title { padding:6px 9px; color:var(--muted); font-size:11px; border-bottom:1px solid var(--line); margin-bottom:4px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.context-menu button { display:flex; justify-content:space-between; gap:16px; width:100%; padding:6px 9px; border:0; border-radius:4px; background:none; color:var(--text); text-align:left; cursor:pointer; font:inherit; }
.context-menu button:hover:not(:disabled) { background:var(--hover); color:var(--strong); }
.context-menu button:disabled { opacity:.4; cursor:default; }
.context-menu button span { color:var(--muted); font-size:11px; }
.context-menu hr { border:0; border-top:1px solid var(--line); margin:4px 0; }
.wide-dialog { width:min(760px,94vw); }
.settings-form { padding:12px 16px; display:grid; gap:10px; overflow:auto; min-height:0; font-size:12px; }
.settings-form label { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.settings-form select, .settings-form input[type=text] { max-width:230px; height:28px; border:1px solid var(--line); border-radius:4px; background:var(--well); color:var(--text); padding:0 7px; }
.settings-form .hint { color:var(--muted); font-size:11px; line-height:1.5; }
.modal-body { flex:1; min-height:0; overflow:auto; padding:12px 16px; }
.modal-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:8px 12px; border-bottom:1px solid var(--line); background:var(--well); }
.modal-toolbar input[type=text], .modal-toolbar select { height:27px; border:1px solid var(--line); border-radius:4px; background:var(--base); color:var(--text); padding:0 7px; font-size:12px; }
.modal-toolbar .spacer { flex:1; }
.modal-toolbar .ghost, .modal-body .ghost, .resource-tools .ghost, .snapshot-row .ghost, .history-row .ghost, .diff-row .ghost, .plan-row .ghost { height:26px; padding:0 8px; border:1px solid var(--line); border-radius:4px; background:var(--base); color:var(--text); cursor:pointer; font-size:11.5px; }
.modal-toolbar .ghost:hover, .modal-body .ghost:hover, .resource-tools .ghost:hover, .snapshot-row .ghost:hover, .history-row .ghost:hover, .diff-row .ghost:hover, .plan-row .ghost:hover { border-color:var(--accent); color:var(--accent); }
.history-row { display:flex; align-items:center; gap:8px; padding:7px 8px; border-bottom:1px solid var(--line); cursor:pointer; }
.history-row:hover { background:var(--hover); }
.history-row.current { background:var(--tint); }
.history-row.undone { opacity:.55; }
.history-row .h-label { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.history-row .h-index, .history-row .h-time { color:var(--muted); font-size:11px; flex:none; }
.diff-toolbar, .resource-tools { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-bottom:8px; }
.diff-card { border:1px solid var(--line); border-radius:5px; margin-bottom:6px; overflow:hidden; }
.diff-card-head { display:flex; align-items:center; gap:6px; padding:6px 8px; background:var(--well); cursor:pointer; }
.diff-card-head .diff-path { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--strong); cursor:pointer; }
.diff-card-head .diff-path:hover { color:var(--accent); text-decoration:underline; }
.diff-field { display:flex; align-items:center; gap:8px; padding:5px 10px; border-top:1px solid var(--line); font-size:11.5px; }
.diff-field .df-name { min-width:110px; color:var(--muted); }
.diff-field .df-old { color:var(--warn); word-break:break-all; }
.diff-field .df-new { color:var(--accent); word-break:break-all; }
.diff-field .df-spacer { flex:1; }
.history-banner { margin-bottom:8px; padding:7px 9px; border:1px solid var(--accent); border-radius:5px; background:var(--tint); display:flex; align-items:center; gap:8px; }
.plan-summary { margin-bottom:8px; color:var(--muted); }
.plan-row { display:flex; align-items:center; gap:8px; padding:5px 7px; border-bottom:1px solid var(--line); font-size:11.5px; }
.plan-row.skip { opacity:.65; }
.plan-row .p-path { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.plan-row .p-reason { color:var(--danger); max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.snapshot-row { display:flex; gap:8px; align-items:center; padding:7px 4px; border-bottom:1px solid var(--line); }
.snapshot-row .snap-info { flex:1; min-width:0; }
.snapshot-row .snap-name { color:var(--strong); cursor:pointer; }
.snapshot-row .snap-meta { color:var(--muted); font-size:11px; }
.snapshot-row.checked { background:var(--tint); }
.snapshot-row input { accent-color:var(--accent); }
.resource-tools { padding:8px 10px 0; }
.resource-tools select, .resource-tools input[type=text] { height:27px; border:1px solid var(--line); border-radius:4px; background:var(--well); color:var(--text); padding:0 7px; font-size:11.5px; }
.resource-change { color:var(--muted); font-size:11px; border:1px solid var(--line); border-radius:4px; padding:1px 5px; }
.tree-filter-btn { border:1px solid transparent; border-radius:4px; background:transparent; color:var(--muted); cursor:pointer; height:24px; padding:0 4px; font-size:11px; }
.tree-filter-btn[aria-pressed=true] { color:var(--accent); border-color:var(--accent); background:var(--tint); }
.panel.dock-right { left:auto; right:0; border-right:0; border-left:1px solid var(--line); box-shadow:-12px 0 40px rgba(0,0,0,.35); }
.panel.dock-right .panel-resize { left:-3px; right:auto; }
.panel.tree-collapsed .tree-pane, .panel.tree-collapsed .splitter { display:none; }
.panel.tree-collapsed .detail-pane { flex:1 1 auto; }
.cmd-input { width:100%; height:34px; border:1px solid var(--line); border-radius:5px; background:var(--well); color:var(--strong); padding:0 10px; font-size:13px; margin-bottom:8px; }
.cmd-list { overflow:auto; min-height:60px; max-height:330px; border:1px solid var(--line); border-radius:5px; }
.cmd-row { display:flex; align-items:center; gap:10px; padding:8px 10px; cursor:pointer; border-bottom:1px solid var(--line); font-size:12px; }
.cmd-row:last-child { border-bottom:0; }
.cmd-row:hover, .cmd-row.active { background:var(--tint); }
.cmd-row .cmd-name { flex:1; color:var(--strong); }
.cmd-row .cmd-key { color:var(--muted); font-size:11px; }
.help-extra { color:var(--muted); font-size:11.5px; }
.diff-toolbar { padding:8px 12px; margin-bottom:0; border-bottom:1px solid var(--line); background:var(--well); }
.diff-toolbar select, .diff-toolbar input { height:27px; border:1px solid var(--line); border-radius:4px; background:var(--base); color:var(--text); padding:0 7px; font-size:12px; }
.diff-toolbar input { flex:1; min-width:140px; }
.diff-toolbar .hint { color:var(--muted); font-size:11px; white-space:nowrap; }
.history-banner { margin-bottom:8px; padding:7px 9px; border:1px solid var(--accent); border-radius:5px; background:var(--tint); display:flex; align-items:center; gap:8px; }
.history-banner button { margin-left:auto; }
.history-state { color:var(--muted); font-size:11px; flex:none; }
.history-row.current .history-state, .history-row .history-state { color:var(--muted); }
.snapshot-row { flex-wrap:wrap; }
.snapshot-info { flex:1; min-width:140px; }
.snapshot-name { color:var(--strong); font-weight:600; }
.snapshot-meta { color:var(--muted); font-size:11px; margin-top:2px; }
.snapshot-actions { display:flex; flex-wrap:wrap; gap:4px; margin-left:auto; }
.snapshot-row .ghost { height:26px; padding:0 8px; border:1px solid var(--line); border-radius:4px; background:var(--base); color:var(--text); cursor:pointer; font-size:11.5px; }
.snapshot-row .ghost:hover { border-color:var(--accent); color:var(--accent); }
.snapshot-compare { margin-bottom:12px; padding:8px; border:1px solid var(--accent); border-radius:6px; background:var(--well); }
.snapshot-compare-head { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:7px; font-size:12px; }
.snapshot-compare-head strong { color:var(--strong); }
.snapshot-compare-head span { color:var(--muted); }
.snapshot-compare-head button { margin-left:auto; }
.snapshot-compare-list { max-height:280px; overflow:auto; }
.plan-summary .plan-error, .plan-error { color:var(--danger); }
.plan-row .plan-status { flex:none; color:var(--accent); font-size:11px; }
.plan-row.skip .plan-status { color:var(--warn); }
.plan-row .plan-path { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.context-menu .context-title { padding:6px 9px; color:var(--muted); font-size:11px; border-bottom:1px solid var(--line); margin-bottom:4px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.context-menu .context-item { display:flex; justify-content:space-between; gap:16px; width:100%; padding:6px 9px; border:0; border-radius:4px; background:none; color:var(--text); text-align:left; cursor:pointer; font:inherit; }
.context-menu .context-item:hover { background:var(--hover); color:var(--strong); }
.context-menu .context-item:disabled { opacity:.4; cursor:default; }
.context-menu .context-key { color:var(--muted); font-size:11px; }
.cmd-row .cmd-title { flex:1; color:var(--strong); }
.cmd-row .cmd-group { color:var(--muted); font-size:11px; }
`;

    var html = [
      '<style>' + css + '</style>',
      '<div class="inspector-ui" data-theme="code">',
      '<canvas class="hl" id="hlCanvas"></canvas>',
      '<div class="panel" id="panel">',
      '  <header class="topbar">',
      '    <div class="brand"><div class="logo"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 2 22 7v10l-10 5-10-5V7zM2 7l10 5 10-5M12 12v10M7 4.5l10 5V14"/></svg></div><div class="brand-text"><div class="brand-title">Runtime Inspector</div><div class="brand-sub" id="brandSub">等待 Cocos 加载…</div></div></div>',
      '    <div class="top-actions">',
      '      <button type="button" class="tool" id="statsToggle" aria-expanded="true" title="展开或收起统计信息">统计 ▾</button>',
      '      <button type="button" class="tool" id="paletteBtn" title="搜索并执行命令 (Ctrl/⌘+Shift+P)">命令</button>',
      '      <button type="button" class="tool" id="settingsBtn" aria-haspopup="dialog" title="界面、快捷键与报告设置">设置</button>',
      '      <button type="button" class="tool" id="helpBtn" aria-haspopup="dialog" title="快捷键与使用帮助 (?)">帮助</button>',
      '      <button type="button" class="tool square" id="hideBtn" aria-label="隐藏面板" title="隐藏面板 (F8)">×</button>',
      '    </div>',
      '  </header>',
      '  <nav class="lab-nav" id="labNav" aria-label="工作区"></nav>',
      '  <section class="metrics">',
      '    <div class="metric" id="metricTotal"><span class="metric-label">总节点</span><span class="metric-value" id="mTotal">—</span></div>',
      '    <div class="metric" id="metricActive"><span class="metric-label">活跃</span><span class="metric-value" id="mActive">—</span></div>',
      '    <div class="metric" id="metricRender"><span class="metric-label">活跃渲染</span><span class="metric-value" id="mRender">—</span></div>',
      '    <div class="metric" id="metricRendered"><span class="metric-label">本帧渲染</span><span class="metric-value accent" id="mRendered">—</span></div>',
      '    <div class="metric" id="metricDC"><span class="metric-label">DrawCall</span><span class="metric-value dim" id="mDC">—</span></div>',
      '    <div class="metric" id="metricPer"><span class="metric-label">每DC节点</span><span class="metric-value dim" id="mPer">—</span></div>',
      '  </section>',
      '  <div class="statline"><span class="stat-dot"></span><span class="types" id="statSummary">等待 Cocos…</span><span class="extra" id="statExtra"></span></div>',
      '  <div class="opsbar">',
      '    <div class="ops-row ops-row-record">',
      '      <button type="button" class="op-btn" id="undoBtn" disabled title="撤销上一步 (Ctrl+Z)">↶ 撤销</button>',
      '      <button type="button" class="op-btn" id="redoBtn" disabled title="重做下一步 (Ctrl+Shift+Z)">↷ 重做</button>',
      '      <span class="op-sep"></span>',
      '      <button type="button" class="op-btn" id="pauseBtn" title="暂停或继续 Cocos director">⏸ 暂停游戏</button>',
      '      <span class="op-sep"></span>',
      '      <button type="button" class="op-btn" id="baselineBtn" title="记录当前场景为对比基准">◎ 记录基准</button>',
      '      <button type="button" class="op-btn" id="clearBaselineBtn" title="删除当前快照基准" hidden disabled>删除基准</button>',
      '      <button type="button" class="op-btn" id="diffBtn" title="查看相对基准发生变化的节点">差异 —</button>',
      '      <button type="button" class="op-btn" id="historyBtn" title="查看全局修改历史">历史 0</button>',
      '      <button type="button" class="op-btn" id="snapshotBtn" title="保存、对比或载入场景快照">快照</button>',
      '    </div>',
      '    <div class="ops-row ops-row-tools">',
      '      <button type="button" class="op-btn dc-btn" id="dcToggle" aria-pressed="false" title="点击开关节点树的子树 DrawCall 显示（已计入的后代去重）"><span>节点DC</span><span class="dc-state" id="dcToggleState">关</span></button>',
      '      <button type="button" class="op-btn" id="pickBtn" title="短按 Q 拾取 UI · 长按 Q 或此按钮 450ms 切换 3D">拾取 <kbd>Q</kbd></button>',
      '      <button type="button" class="op-btn" id="boxBtn" title="完整框选 UI · Shift 追加 · Ctrl/⌘ 切换">框选 <kbd>B</kbd></button>',
      '      <button type="button" class="op-btn" id="moveBtn" title="按住并拖动游戏元素直接修改位置 (W)">✥ 移动 <kbd>W</kbd></button>',
      '      <span class="op-sep"></span>',
      '      <button type="button" class="op-btn" id="rotateBtn" title="旋转工具 (E)：按住拖动旋转所选节点，按住 Shift 吸附 15°">↻ 旋转 <kbd>E</kbd></button>',
      '      <button type="button" class="op-btn" id="scaleBtn" title="缩放工具 (R)：按住拖动等比缩放所选节点">⤢ 缩放 <kbd>R</kbd></button>',
      '      <button type="button" class="op-btn" id="rectBtn" title="矩形工具 (T)：拖边或角调整宽高，框内拖动移动">▭ 矩形 <kbd>T</kbd></button>',
      '      <button type="button" class="op-btn" id="transformBtn" title="综合变换 (Y)：内部移动，边/角缩放或改宽高，顶部圆点旋转">✦ 变换 <kbd>Y</kbd></button>',
      '      <span class="op-sep"></span>',
      '      <button type="button" class="op-btn" id="refreshBtn" title="刷新节点树与属性">↻ 刷新</button>',
      '      <button type="button" class="op-btn" id="copyBtn" title="复制选中节点 JSON，未选择时复制统计快照">复制</button>',
      '    </div>',
      '  </div>',
      '  <section id="labBody" class="lab-body" hidden></section>',
      '  <div class="workspace" id="workspace">',
      '    <aside class="tree-pane">',
      '      <div class="search-row">',
      '        <div class="search-box"><span class="search-icon">⌕</span><input id="searchInput" type="text" autocomplete="off" spellcheck="false" aria-label="搜索节点或组件" title="空格分隔多个关键词，Esc 清空" placeholder="搜索节点 / 组件"><button type="button" class="clear-search" id="clearSearch" title="清空搜索">×</button></div>',
      '        <button type="button" class="mini-btn" id="expandAllBtn" title="展开全部">＋</button>',
      '        <button type="button" class="mini-btn" id="collapseAllBtn" title="折叠全部">－</button>',
      '        <button type="button" class="tree-filter-btn" id="favFilterBtn" aria-pressed="false" title="只看收藏的节点">★</button>',
      '        <button type="button" class="tree-filter-btn" id="lockFilterBtn" aria-pressed="false" title="只看锁定的节点">锁</button>',
      '        <button type="button" class="tree-filter-btn" id="modifiedFilterBtn" aria-pressed="false" title="只看相对基准或本次工作有修改的节点">改</button>',
      '      </div>',
      '      <div class="tree" id="tree" role="tree" tabindex="-1"></div>',
      '      <div class="tree-footer"><span id="treeCount">—</span><span>单击选择 · 拖动改层级 · Ctrl+C/V 复制粘贴</span></div>',
      '    </aside>',
      '    <div class="splitter" id="splitter" title="拖动调整节点树宽度"></div>',
      '    <main class="detail-pane">',
      '      <div class="empty" id="empty">',
      '        <div class="empty-icon">◎</div>',
      '        <div class="empty-title">选择一个节点</div>',
      '        <div class="empty-text">点击节点树中的节点，或按 <span class="kbd">Q</span> 后在游戏画面直接点击元素锁定。<br>选中后按 <span class="kbd">W</span> 移动 · <span class="kbd">E</span> 旋转 · <span class="kbd">R</span> 缩放 · <span class="kbd">T</span> 矩形 · <span class="kbd">Y</span> 综合变换。</div>',
      '      </div>',
      '      <div class="detail" id="detail" hidden>',
      '        <div class="node-head">',
      '          <div class="node-title-row"><span class="glyph detail-glyph" id="detailGlyph">·</span><span class="node-title" id="nodeTitle">—</span><span class="node-state" id="nodeActiveBadge">ACTIVE</span></div>',
      '          <div class="node-path" id="nodePath" title="点击复制路径">—</div>',
      '          <div class="node-actions">',
      '            <label class="switch"><input type="checkbox" id="activeToggle">激活</label>',
      '            <button type="button" class="ghost detail-modified-btn" id="detailModifiedBtn" title="只显示本次会话中修改过且与初始值不同的属性">只看已修改</button>',
      '            <button type="button" class="ghost" id="selectParentBtn" title="选择父节点">↑ 父节点</button>',
      '          </div>',
      '        </div>',
      '        <div class="detail-scroll" id="detailScroll">',
      '          <div class="dc-summary" id="dcSummary">节点 DC：等待渲染帧…</div>',
      '          <div class="section-title">Transform <span>实时 · 可直接编辑</span></div>',
      '          <div class="field-grid" id="fieldGrid"></div>',
      '          <div class="section-title">组件 <span id="compCount">0 个</span></div>',
      '          <div id="components"></div>',
      '        </div>',
      '      </div>',
      '    </main>',
      '  </div>',
      '  <footer class="footer"><span class="status" id="statusMsg">就绪 · 选择左侧节点或使用拾取</span><span class="keys" title="Ctrl+C/V 复制粘贴节点 · Ctrl+Z 撤销 · Ctrl+Shift+Z 重做"><kbd>Q</kbd>拾取 <kbd>W</kbd>移动 <kbd>E</kbd>旋转 <kbd>R</kbd>缩放 <kbd>T</kbd>矩形 <kbd>Y</kbd>变换 <kbd>F8</kbd>隐藏</span></footer>',
      '  <div class="panel-resize" id="panelResize"></div>',
      '</div>',
      '<div class="mode-banner" id="modeBanner" hidden><span class="mode-dot"></span><span id="modeText"></span><kbd>Esc</kbd></div>',
      '<dialog id="helpDialog" aria-labelledby="helpTitle">',
      '  <header><b id="helpTitle">使用帮助与快捷键</b><button class="tool" id="helpClose" aria-label="关闭帮助">关闭 · Esc</button></header>',
      '  <section><strong id="helpEngine">等待引擎 · 加载游戏后再拾取</strong><p id="helpPick">短按 Q 拾取 UI，长按行为取决于引擎版本。</p>',
      '  <p>按 Q 后点击游戏画面，同一位置再点可切换层级。选中后按 W 拖动，或在属性面板左右拖动字段名调值。</p></section>',
      '  <section><strong>选择与变换</strong><p><kbd>B → W</kbd>框住多个 UI，再整体拖动</p><p><kbd>Shift / Ctrl·⌘</kbd>框选时追加 / 切换选中</p><p><kbd>Alt + 拖动</kbd>移动时暂停吸附</p><p><kbd>E / R / T / Y</kbd>旋转 / 缩放 / 矩形 / 综合变换</p><p><kbd>方向键</kbd>编辑页或移动、框选模式微移，Shift ×10</p><p><kbd>Shift / Alt</kbd>拖动属性名称时加速 / 精调</p></section>',
      '  <section><strong>坐标轴</strong><p>W / Y：拖红色 X 或绿色 Y 箭头单轴移动。E：二维节点直接拖动旋转；3.x 非 UI 模型拖红 X、绿 Y、蓝 Z 环修改局部欧拉角，Shift 吸附 15°。</p><p>树中灰色斜体和划线眼睛表示未激活，悬停查看原因。</p></section>',
      '  <section><strong>编辑与工作台</strong><p><kbd>Ctrl/⌘ C / V</kbd>复制 / 粘贴节点</p><p><kbd>Ctrl/⌘ Z</kbd>撤销，按住 Shift 重做</p><p><kbd>Ctrl/⌘ Shift P</kbd>打开命令面板</p><p><kbd>右键</kbd>节点或游戏画面：复制路径、收藏、锁定、隐藏、定位</p><p><kbd>Esc</kbd>取消操作或退出工具</p><p><kbd>F8 / ?</kbd>显隐工作台 / 开关帮助</p>',
      '  <p>在「编辑」中对齐或保存选区；点不动时用「触摸布局」检查遮挡。「性能」查看帧率，「资源」追踪引用。</p><p>快捷键没反应？先退出输入框，点击游戏页面使其获得焦点。改动仅在运行时生效。</p></section>',
      '</dialog>',
      '  <div class="asset-modal" id="assetModal" hidden>',
      '    <div class="asset-backdrop" id="assetBackdrop"></div>',
      '    <div class="asset-dialog" role="dialog" aria-modal="true" aria-label="SpriteFrame 图片预览">',
      '      <div class="asset-head">',
      '        <div class="asset-head-text"><div class="asset-title" id="assetTitle">SpriteFrame</div><div class="asset-meta" id="assetMeta"></div></div>',
      '        <button type="button" class="ghost" id="assetCopyBtn">复制名称</button>',
      '        <button type="button" class="ghost" id="assetCloseBtn">关闭</button>',
      '      </div>',
      '      <div class="asset-body"><div class="asset-checker" id="assetChecker"><canvas id="assetCanvas"></canvas></div><div class="asset-fallback" id="assetFallback" hidden></div></div>',
      '      <div class="asset-foot"><span id="assetFoot">SpriteFrame 原图预览 · 点击“复制名称”复制名称</span><span><kbd>Esc</kbd> 关闭</span></div>',
      '    </div>',
      '  </div>',
      '  <div class="asset-modal" id="diffModal" hidden>',
      '    <div class="asset-backdrop" id="diffBackdrop"></div>',
      '    <div class="asset-dialog diff-dialog" role="dialog" aria-modal="true" aria-label="快照差异">',
      '      <div class="asset-head"><div class="asset-head-text"><div class="asset-title" id="diffTitle">快照差异</div><div class="asset-meta" id="diffSub"></div></div><button type="button" class="ghost" id="diffCloseBtn">关闭</button></div>',
      '      <div class="diff-toolbar"><select id="diffFilter" aria-label="差异类型"><option value="all">全部差异</option><option value="changed">仅修改</option><option value="added">仅新增</option><option value="removed">仅删除</option></select><input id="diffSearch" type="search" placeholder="搜索节点、路径、字段或值…" aria-label="搜索差异"><span id="diffSearchHint" class="hint"></span></div>',
      '      <div class="diff-list" id="diffList"></div>',
      '      <div class="asset-foot"><span>Δ 标记节点相对基准发生了变化</span><span class="diff-actions"><button type="button" class="ghost" id="diffDeleteBtn">删除基准</button><button type="button" class="ghost" id="diffResetBtn">重新记录基准</button><button type="button" class="ghost" id="copyDiffBtn">复制差异 JSON</button></span></div>',
      '    </div>',
      '  </div>',
      '  <div class="asset-modal" id="historyModal" hidden>',
      '    <div class="asset-backdrop" id="historyBackdrop"></div>',
      '    <div class="asset-dialog diff-dialog" role="dialog" aria-modal="true" aria-label="修改历史">',
      '      <div class="asset-head"><div class="asset-head-text"><div class="asset-title">修改历史</div><div class="asset-meta">最多 120 步 · 点击任意步骤即可回溯</div></div><button type="button" class="ghost" id="exportBtn">导出 JSON</button><button type="button" class="ghost" id="planExportBtn">导出方案</button><button type="button" class="ghost" id="planImportBtn">导入方案</button><button type="button" class="ghost" id="historyCloseBtn">关闭</button></div>',
      '      <div class="history-list" id="historyList"></div>',
      '      <div class="asset-foot"><span><kbd>Ctrl</kbd>+<kbd>Z</kbd> 撤销 · <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd> 重做</span><span>点击行可回溯 · 导出方案可在刷新后重放属性修改</span></div>',
      '    </div>',
      '  </div>',
      '  <div class="asset-modal" id="jsonModal" hidden>',
      '    <div class="asset-backdrop" id="jsonBackdrop"></div>',
      '    <div class="asset-dialog json-dialog" role="dialog" aria-modal="true" aria-label="编辑数组">',
      '      <div class="asset-head"><div class="asset-head-text"><div class="asset-title" id="jsonModalTitle">编辑数组</div><div class="asset-meta">结构化 JSON · 支持 Vector2 / Size / Color 的 __ccType 标记</div></div><button type="button" class="ghost" id="jsonModalCancelBtn">关闭</button></div>',
      '      <div class="json-body"><textarea class="json-textarea" id="jsonModalText" spellcheck="false"></textarea><div class="json-error" id="jsonModalError"></div></div>',
      '      <div class="asset-foot"><span>应用后会记入全局撤销历史</span><span class="diff-actions"><button type="button" class="ghost" id="jsonModalCancel2">取消</button><button type="button" class="ghost" id="jsonModalApply">应用修改</button></span></div>',
      '    </div>',
      '  </div>',
      '  <div class="asset-modal" id="commandModal" hidden>',
      '    <div class="asset-backdrop" id="commandBackdrop"></div>',
      '    <div class="asset-dialog" role="dialog" aria-modal="true" aria-label="命令面板">',
      '      <div class="asset-head"><div class="asset-head-text"><div class="asset-title">命令面板</div><div class="asset-meta">搜索功能并直接执行</div></div><button type="button" class="ghost" id="commandCloseBtn">关闭</button></div>',
      '      <div class="modal-body"><input class="cmd-input" id="commandInput" type="text" autocomplete="off" spellcheck="false" placeholder="输入命令名称，例如：导出、快照、主题…"><div class="cmd-list" id="commandList"></div></div>',
      '      <div class="asset-foot"><span><kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 执行 · <kbd>Esc</kbd> 关闭</span><span>Ctrl/⌘+Shift+P</span></div>',
      '    </div>',
      '  </div>',
      '  <div class="asset-modal" id="settingsModal" hidden>',
      '    <div class="asset-backdrop" id="settingsBackdrop"></div>',
      '    <div class="asset-dialog" role="dialog" aria-modal="true" aria-label="设置">',
      '      <div class="asset-head"><div class="asset-head-text"><div class="asset-title">设置</div><div class="asset-meta">偏好会自动保存到当前站点</div></div><button type="button" class="ghost" id="settingsCloseBtn">关闭</button></div>',
      '      <div class="modal-body"><div class="settings-form" id="settingsForm">',
      '        <label><span>界面主题<small class="hint">（内置配色或自定义）</small></span><select id="themeSelect" title="切换主题或自定义配色" aria-label="界面主题"></select></label>',
      '        <div id="themeEditor" hidden aria-label="自定义主题"></div>',
      '        <label><span>界面语言<small class="hint">（中文 / English）</small></span><select id="settingLanguage"><option value="zh">中文</option><option value="en">English</option></select></label>',
      '        <label><span>面板停靠<small class="hint">（同来源页面生效）</small></span><select id="settingDock"><option value="left">左侧</option><option value="right">右侧</option></select></label>',
      '        <label><span>游戏避让面板<small class="hint">（向面板反方向移动游戏画面，避开工作台）</small></span><button type="button" class="ghost" id="shiftBtn" aria-pressed="false" title="开启后游戏画面避开工作台，再次点击恢复">避让面板 <span class="shift-state" id="shiftState">关</span></button></label>',
      '        <label><span>收起节点树<small class="hint">（专注属性编辑时更省空间）</small></span><input type="checkbox" id="settingTreeCollapsed"></label>',
      '        <label><span>快捷键作用域<small class="hint">（全局=离开输入框也响应；面板内=仅焦点在面板时）</small></span><select id="settingHotkeyMode"><option value="global">全局</option><option value="panel">面板内</option></select></label>',
      '        <label><span>网页端右键菜单<small class="hint">（在游戏画面右键：选中、拾取、定位、隐藏等）</small></span><input type="checkbox" id="settingContextMenu"></label>',
      '        <label><span>报告包含页面路径<small class="hint">（关闭后会隐藏 URL，方便公开分享）</small></span><input type="checkbox" id="settingReportPath"></label>',
      '        <div class="hint">快捷键可在下方通过“快捷键绑定”修改；点击“录制”后按下新的组合键，Esc 取消。</div>',
      '        <div id="shortcutEditor"></div>',
      '        <div class="modal-toolbar" style="padding:8px 0;background:none;border:0">',
      '          <button type="button" class="ghost" id="exportReportBtn">导出诊断报告 Markdown</button>',
      '          <button type="button" class="ghost" id="copyReportBtn">复制诊断摘要</button>',
      '          <button type="button" class="ghost" id="resetSettingsBtn">恢复默认设置</button>',
      '        </div>',
      '      </div></div>',
      '    </div>',
      '  </div>',
      '  <div class="asset-modal" id="snapshotsModal" hidden>',
      '    <div class="asset-backdrop" id="snapshotsBackdrop"></div>',
      '    <div class="asset-dialog wide-dialog" role="dialog" aria-modal="true" aria-label="场景快照">',
      '      <div class="asset-head"><div class="asset-head-text"><div class="asset-title">场景快照</div><div class="asset-meta">命名保存节点/属性状态，支持对比与载入恢复</div></div><button type="button" class="ghost" id="newSnapshotBtn">＋ 新建快照</button><button type="button" class="ghost" id="compareSnapshotsBtn">对比所选</button><button type="button" class="ghost" id="snapshotsCloseBtn">关闭</button></div>',
      '      <div class="modal-body"><div id="snapshotsList"></div></div>',
      '      <div class="asset-foot"><span>快照保存在本地（最多 12 个）· 对比可定位差异并恢复单项</span><span>勾选两个后可对比</span></div>',
      '    </div>',
      '  </div>',
      '  <div class="asset-modal" id="planModal" hidden>',
      '    <div class="asset-backdrop" id="planBackdrop"></div>',
      '    <div class="asset-dialog wide-dialog" role="dialog" aria-modal="true" aria-label="导入修改方案">',
      '      <div class="asset-head"><div class="asset-head-text"><div class="asset-title">导入修改方案</div><div class="asset-meta">预检后会逐项显示可应用与跳过原因</div></div><button type="button" class="ghost" id="planCancelBtn">关闭</button></div>',
      '      <div class="modal-body"><div id="planSummary" class="plan-summary"></div><div id="planList"></div></div>',
      '      <div class="asset-foot"><span>应用前请确认路径、组件和值均正确</span><span class="diff-actions"><button type="button" class="ghost" id="planApplyBtn">应用可执行项</button></span></div>',
      '    </div>',
      '  </div>',
      '  <div class="toast" id="toast" hidden role="status" aria-live="polite"><span id="toastText"></span><button type="button" id="toastAction" hidden></button></div>',
      '  <div class="context-menu" id="contextMenu" hidden role="menu"></div>',
      '  <input type="file" id="planFileInput" accept=".json,application/json" hidden>',
      '</div>'
    ].join('\n');
    root.innerHTML = html;

    function q(sel) { return root.querySelector(sel); }

    var ui = q('.inspector-ui');
    var themeSelect = q('#themeSelect');
    var statsToggle = q('#statsToggle');
    function showMetrics(show) {
      q('#panel').classList.toggle('compact', !show);
      statsToggle.setAttribute('aria-expanded', String(show));
      statsToggle.textContent = show ? '统计 ▾' : '统计 ▸';
      renderTreeWindow(true);
    }
    statsToggle.addEventListener('click', function () {
      var show = statsToggle.getAttribute('aria-expanded') !== 'true';
      showMetrics(show);
      try { global.localStorage.setItem('__ccInspector.metrics.v2', show ? '1' : '0'); } catch (e) {}
    });
    try { if (global.localStorage.getItem('__ccInspector.metrics.v2') === '0') showMetrics(false); } catch (e) {}
    setupThemes(ui, themeSelect, q('#themeEditor'));

    var els = {
      panel: q('#panel'), opsbar: q('.opsbar'), hlCanvas: q('#hlCanvas'), modeBanner: q('#modeBanner'), modeText: q('#modeText'),
      brandSub: q('#brandSub'),
      help: q('#helpDialog'), helpClose: q('#helpClose'), helpEngine: q('#helpEngine'), helpPick: q('#helpPick'),
      dcToggle: q('#dcToggle'), dcToggleState: q('#dcToggleState'),
      pickBtn: q('#pickBtn'), moveBtn: q('#moveBtn'), rotateBtn: q('#rotateBtn'), scaleBtn: q('#scaleBtn'), rectBtn: q('#rectBtn'), transformBtn: q('#transformBtn'),
      refreshBtn: q('#refreshBtn'), copyBtn: q('#copyBtn'), hideBtn: q('#hideBtn'),
      shiftBtn: q('#shiftBtn'), shiftState: q('#shiftState'),
      mTotal: q('#mTotal'), mActive: q('#mActive'), mRender: q('#mRender'), mRendered: q('#mRendered'), mDC: q('#mDC'), mPer: q('#mPer'),
      statSummary: q('#statSummary'), statExtra: q('#statExtra'),
      searchInput: q('#searchInput'), clearSearch: q('#clearSearch'), expandAllBtn: q('#expandAllBtn'), collapseAllBtn: q('#collapseAllBtn'),
      tree: q('#tree'), treeCount: q('#treeCount'), splitter: q('#splitter'), workspace: q('#workspace'),
      empty: q('#empty'), detail: q('#detail'), detailGlyph: q('#detailGlyph'), nodeTitle: q('#nodeTitle'), nodePath: q('#nodePath'),
      nodeActiveBadge: q('#nodeActiveBadge'), activeToggle: q('#activeToggle'), selectParentBtn: q('#selectParentBtn'), detailModifiedBtn: q('#detailModifiedBtn'),
      detailScroll: q('#detailScroll'), fieldGrid: q('#fieldGrid'), components: q('#components'), compCount: q('#compCount'),
      statusMsg: q('#statusMsg'), panelResize: q('#panelResize'),
      assetModal: q('#assetModal'), assetBackdrop: q('#assetBackdrop'), assetTitle: q('#assetTitle'), assetMeta: q('#assetMeta'),
      assetCopyBtn: q('#assetCopyBtn'), assetCloseBtn: q('#assetCloseBtn'), assetCanvas: q('#assetCanvas'),
      assetFallback: q('#assetFallback'), assetFoot: q('#assetFoot'),
      undoBtn: q('#undoBtn'), redoBtn: q('#redoBtn'), pauseBtn: q('#pauseBtn'), baselineBtn: q('#baselineBtn'),
      diffBtn: q('#diffBtn'), historyBtn: q('#historyBtn'), dcSummary: q('#dcSummary'),
      clearBaselineBtn: q('#clearBaselineBtn'),
      diffModal: q('#diffModal'), diffBackdrop: q('#diffBackdrop'), diffCloseBtn: q('#diffCloseBtn'),
      diffTitle: q('#diffTitle'), diffSub: q('#diffSub'), diffList: q('#diffList'), diffResetBtn: q('#diffResetBtn'), diffDeleteBtn: q('#diffDeleteBtn'), copyDiffBtn: q('#copyDiffBtn'),
      diffFilter: q('#diffFilter'), diffSearch: q('#diffSearch'), diffSearchHint: q('#diffSearchHint'),
      historyModal: q('#historyModal'), historyBackdrop: q('#historyBackdrop'), historyCloseBtn: q('#historyCloseBtn'), historyList: q('#historyList'),
      jsonModal: q('#jsonModal'), jsonBackdrop: q('#jsonBackdrop'), jsonModalTitle: q('#jsonModalTitle'), jsonModalText: q('#jsonModalText'),
      jsonModalError: q('#jsonModalError'), jsonModalApply: q('#jsonModalApply'), jsonModalCancelBtn: q('#jsonModalCancelBtn'), jsonModalCancel2: q('#jsonModalCancel2'),
      paletteBtn: q('#paletteBtn'), settingsBtn: q('#settingsBtn'), snapshotBtn: q('#snapshotBtn'),
      favFilterBtn: q('#favFilterBtn'), lockFilterBtn: q('#lockFilterBtn'), modifiedFilterBtn: q('#modifiedFilterBtn'),
      toast: q('#toast'), toastText: q('#toastText'), toastAction: q('#toastAction'), contextMenu: q('#contextMenu'),
      commandModal: q('#commandModal'), commandBackdrop: q('#commandBackdrop'), commandCloseBtn: q('#commandCloseBtn'),
      commandInput: q('#commandInput'), commandList: q('#commandList'),
      settingsModal: q('#settingsModal'), settingsBackdrop: q('#settingsBackdrop'), settingsCloseBtn: q('#settingsCloseBtn'),
      settingLanguage: q('#settingLanguage'), settingDock: q('#settingDock'), settingHotkeyMode: q('#settingHotkeyMode'), settingTreeCollapsed: q('#settingTreeCollapsed'),
      settingContextMenu: q('#settingContextMenu'), settingReportPath: q('#settingReportPath'),
      shortcutEditor: q('#shortcutEditor'), exportReportBtn: q('#exportReportBtn'), copyReportBtn: q('#copyReportBtn'), resetSettingsBtn: q('#resetSettingsBtn'),
      snapshotsModal: q('#snapshotsModal'), snapshotsBackdrop: q('#snapshotsBackdrop'), snapshotsCloseBtn: q('#snapshotsCloseBtn'),
      newSnapshotBtn: q('#newSnapshotBtn'), compareSnapshotsBtn: q('#compareSnapshotsBtn'), snapshotsList: q('#snapshotsList'),
      planModal: q('#planModal'), planBackdrop: q('#planBackdrop'), planCancelBtn: q('#planCancelBtn'),
      planSummary: q('#planSummary'), planList: q('#planList'), planApplyBtn: q('#planApplyBtn'),
      planFileInput: q('#planFileInput'), planExportBtn: q('#planExportBtn'), planImportBtn: q('#planImportBtn')
    };
    els.alignment = make('div', 'lab-card');
    els.fieldGrid.before(els.alignment);
    els.boxBtn = q('#boxBtn');
    state.el = Object.assign(state.el || {}, els);
    loadPreferences();
    initLab(q);
    applyPreferences();

    state.fields = {};
    NODE_FIELDS.forEach(function (field) {
      var wrap = make('label', 'field');
      wrap.title = field.key + '（Enter 应用，Esc 取消，↑↓ 微调）';
      wrap.appendChild(make('span', 'field-label', field.label));
      var input = document.createElement('input');
      input.type = 'text'; input.inputMode = 'decimal'; input.autocomplete = 'off'; input.spellcheck = false;
      input.dataset.field = field.key;
      bindGroupField(wrap.firstChild, input, field);
      wrap.appendChild(input);
      state.fields[field.key] = input;
      els.fieldGrid.appendChild(wrap);
    });

    function listen(target, type, fn, opts) {
      target.addEventListener(type, fn, opts);
      state.listeners.push({ target: target, type: type, fn: fn, opts: opts });
    }

    els.boxBtn.addEventListener('click', function () { setMode('box'); });
    setupPickHold(els.pickBtn, listen);
    q('#helpBtn').addEventListener('click', toggleHelp);
    els.helpClose.addEventListener('click', toggleHelp);
    els.moveBtn.addEventListener('click', function () { setMode('move'); });
    els.rotateBtn.addEventListener('click', function () { setMode('rotate'); });
    els.scaleBtn.addEventListener('click', function () { setMode('scale'); });
    els.rectBtn.addEventListener('click', function () { setMode('rect'); });
    els.transformBtn.addEventListener('click', function () { setMode('transform'); });
    els.refreshBtn.addEventListener('click', function () {
      state.treeSig = '';
      renderTree(true);
      renderDetail(true);
      setStatus('已刷新节点树与属性', 'ok');
    });
    els.hideBtn.addEventListener('click', function () { hide(); });
    function updateDcToggleUi() {
      var on = !!state.showNodeDC;
      els.dcToggle.classList.toggle('on', on);
      els.dcToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
      els.dcToggleState.textContent = on ? '开' : '关';
      els.dcToggle.title = (on ? '已开启：点击关闭' : '已关闭：点击开启') + '节点树的子树 DrawCall 显示（已计入的后代去重）';
    }
    updateDcToggleUi();
    function updateShiftUi() {
      var on = !!state.shiftGame;
      els.shiftBtn.classList.toggle('active', on);
      els.shiftBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (els.shiftState) els.shiftState.textContent = on ? '开' : '关';
      els.shiftBtn.title = on ? '已开启：游戏画面避开工作台，再次点击恢复' : '开启后游戏画面避开工作台，再次点击恢复';
    }
    updateShiftUi();
    els.shiftBtn.addEventListener('click', function () {
      state.shiftGame = !state.shiftGame;
      try { global.localStorage.setItem('__ccInspector.shiftGame', state.shiftGame ? '1' : '0'); } catch (e) {}
      updateShiftUi();
      syncGameShift();
      var side = state.settings && state.settings.dock === 'right' ? '向左' : '向右';
      setStatus(state.shiftGame ? '已开启游戏避让：页面内容' + side + '移动以避开工作台' : '已关闭游戏避让，页面内容已恢复', 'ok');
    });
    els.dcToggle.addEventListener('click', function () {
      state.showNodeDC = !state.showNodeDC;
      updateDcToggleUi();
      state.treeSig = '';
      renderTree(true);
      setStatus(state.showNodeDC ? '节点树已显示子树 DrawCall（同批渲染多个节点时共享）' : '已关闭节点 DrawCall 显示', 'ok');
    });
    els.assetBackdrop.addEventListener('click', closeSpritePreview);
    els.assetCloseBtn.addEventListener('click', closeSpritePreview);
    els.assetCopyBtn.addEventListener('click', function () {
      if (!state.spritePreview) return;
      var name = spriteFrameName(state.spritePreview);
      copyText(name, function (ok) {
        els.assetCopyBtn.textContent = ok ? '已复制' : '复制失败';
        setTimeout(function () { els.assetCopyBtn.textContent = '复制名称'; }, 1000);
        setStatus(ok ? '已复制 SpriteFrame 名称：' + name : '复制失败', ok ? 'ok' : 'err');
      });
    });
    els.copyBtn.addEventListener('click', function () {
      var text = JSON.stringify(state.selected ? inspectNode(state.selected) : snapshot(), null, 2);
      copyText(text, function (ok) { setStatus(ok ? '已复制 JSON' : '复制 JSON 失败', ok ? 'ok' : 'err'); });
    });
    els.activeToggle.addEventListener('change', function () { applyEditBatch('active', 'set', els.activeToggle.checked); });
    els.selectParentBtn.addEventListener('click', selectParent);
    if (els.detailModifiedBtn) els.detailModifiedBtn.addEventListener('click', function () {
      state.detailOnlyModified = !state.detailOnlyModified;
      renderDetail(true);
      setStatus(state.detailOnlyModified ? '只显示已修改的属性' : '显示全部属性', 'ok');
    });
    els.undoBtn.addEventListener('click', undoLast);
    els.redoBtn.addEventListener('click', redoLast);
    els.pauseBtn.addEventListener('click', togglePauseGame);
    els.baselineBtn.addEventListener('click', function () { captureBaseline(false); });
    els.clearBaselineBtn.addEventListener('click', function () { clearBaseline(false); });
    els.diffBtn.addEventListener('click', openDiffModal);
    els.historyBtn.addEventListener('click', openHistoryModal);
    els.diffBackdrop.addEventListener('click', closeDiffModal);
    els.diffCloseBtn.addEventListener('click', closeDiffModal);
    els.diffResetBtn.addEventListener('click', function () { closeDiffModal(); captureBaseline(false); });
    els.diffDeleteBtn.addEventListener('click', function () { clearBaseline(false); });
    els.copyDiffBtn.addEventListener('click', copyDiffJson);
    els.historyBackdrop.addEventListener('click', closeHistoryModal);
    els.historyCloseBtn.addEventListener('click', closeHistoryModal);
    els.jsonBackdrop.addEventListener('click', closeArrayEditor);
    els.jsonModalCancelBtn.addEventListener('click', closeArrayEditor);
    els.jsonModalCancel2.addEventListener('click', closeArrayEditor);
    els.jsonModalApply.addEventListener('click', applyArrayEditor);
    els.jsonModalText.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') { ev.preventDefault(); closeArrayEditor(); }
      else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); applyArrayEditor(); }
    });
    els.paletteBtn.addEventListener('click', function () { openCommandPalette(); });
    els.commandBackdrop.addEventListener('click', closeCommandPalette);
    els.commandCloseBtn.addEventListener('click', closeCommandPalette);
    els.commandInput.addEventListener('input', function () { renderCommandPalette(); });
    els.commandInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeCommandPalette(); }
      else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (!state.commandFiltered.length) return;
        var next = (state.commandIndex + (ev.key === 'ArrowDown' ? 1 : -1) + state.commandFiltered.length) % state.commandFiltered.length;
        state.commandIndex = next; renderCommandPalette(); highlightCommandRow();
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        var cmd = state.commandFiltered[state.commandIndex];
        if (cmd) executeCommand(cmd.id);
      }
    });
    els.settingsBtn.addEventListener('click', openSettingsModal);
    els.settingsBackdrop.addEventListener('click', closeSettingsModal);
    els.settingsCloseBtn.addEventListener('click', closeSettingsModal);
    els.settingLanguage.addEventListener('change', applySettingsForm);
    els.settingDock.addEventListener('change', applySettingsForm);
    els.settingHotkeyMode.addEventListener('change', applySettingsForm);
    if (els.settingTreeCollapsed) els.settingTreeCollapsed.addEventListener('change', applySettingsForm);
    els.settingContextMenu.addEventListener('change', applySettingsForm);
    els.settingReportPath.addEventListener('change', applySettingsForm);
    els.exportReportBtn.addEventListener('click', function () { exportDiagnosisReport(); });
    els.copyReportBtn.addEventListener('click', function () { copyDiagnosisSummary(); });
    els.resetSettingsBtn.addEventListener('click', function () {
      state.settings = { language: 'zh', dock: 'left', treeCollapsed: false, hotkeyMode: 'global', keymap: {}, canvasContextMenu: true, reportIncludePath: true };
      savePreferences(); applyPreferences(); populateSettingsForm(); setStatus('已恢复默认设置', 'ok');
    });
    els.snapshotBtn.addEventListener('click', openSnapshotsModal);
    els.snapshotsBackdrop.addEventListener('click', closeSnapshotsModal);
    els.snapshotsCloseBtn.addEventListener('click', closeSnapshotsModal);
    els.newSnapshotBtn.addEventListener('click', createSnapshotFromUi);
    els.compareSnapshotsBtn.addEventListener('click', compareSelectedSnapshots);
    els.favFilterBtn.addEventListener('click', function () { toggleTreeFilter('fav'); });
    els.lockFilterBtn.addEventListener('click', function () { toggleTreeFilter('lock'); });
    els.modifiedFilterBtn.addEventListener('click', function () { toggleTreeFilter('modified'); });
    els.planExportBtn.addEventListener('click', exportPlanFromUi);
    els.planImportBtn.addEventListener('click', function () { els.planFileInput.value = ''; els.planFileInput.click(); });
    els.planFileInput.addEventListener('change', loadPlanFileFromInput);
    els.planBackdrop.addEventListener('click', closePlanModal);
    els.planCancelBtn.addEventListener('click', closePlanModal);
    els.planApplyBtn.addEventListener('click', applyPreviewedPlan);
    els.diffFilter.addEventListener('change', function () { state.diffFilter = els.diffFilter.value || 'all'; renderDiffModal(); });
    els.diffSearch.addEventListener('input', function () { state.diffSearch = els.diffSearch.value || ''; renderDiffModal(); });
    els.tree.addEventListener('scroll', function () { renderTreeWindow(false); });
    updateHistoryUi();
    updateDiffUi();
    updatePauseUi();
    els.nodePath.addEventListener('click', function () {
      copyText(els.nodePath.textContent, function (ok) { setStatus(ok ? '已复制节点路径' : '复制节点路径失败', ok ? 'ok' : 'err'); });
    });
    els.searchInput.addEventListener('input', function () {
      state.search = els.searchInput.value;
      els.tree.scrollTop = 0;
      state.treeSig = '';
      renderTree(true);
    });
    function clearSearch() {
      els.searchInput.value = ''; state.search = ''; state.treeSig = ''; renderTree(true, true); els.searchInput.focus();
    }
    els.clearSearch.addEventListener('click', clearSearch);
    els.searchInput.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape' || ev.isComposing || ev.defaultPrevented) return;
      ev.preventDefault();
      if (els.searchInput.value) clearSearch();
      else els.searchInput.blur();
    });
    els.expandAllBtn.addEventListener('click', function () {
      var all = allTreeMatches(state.treeModel, []);
      for (var i = 0; i < all.length; i++) state.expanded[all[i].id] = true;
      state.treeSig = ''; renderTree(true);
    });
    els.collapseAllBtn.addEventListener('click', function () {
      var all = allTreeMatches(state.treeModel, []);
      for (var i = 0; i < all.length; i++) state.expanded[all[i].id] = false;
      var root = state.treeModel;
      if (root) state.expanded[root.id] = true;
      state.treeSig = ''; renderTree(true);
    });

    // Panel width resize.
    var resizeDrag = null;
    els.panelResize.addEventListener('pointerdown', function (ev) {
      resizeDrag = { startX: ev.clientX, startW: els.panel.getBoundingClientRect().width, pointerId: ev.pointerId };
      try { els.panelResize.setPointerCapture(ev.pointerId); } catch (e) {}
      ev.preventDefault(); ev.stopPropagation();
    });
    els.panelResize.addEventListener('pointermove', function (ev) {
      if (!resizeDrag) return;
      var deltaX = ev.clientX - resizeDrag.startX;
      var w = clamp(resizeDrag.startW + (state.settings && state.settings.dock === 'right' ? -deltaX : deltaX), 380, global.innerWidth - 24);
      applyPanelWidth(w);
    });
    function endResize() { resizeDrag = null; renderTreeWindow(false); }
    els.panelResize.addEventListener('pointerup', function (ev) { endResize(); try { els.panelResize.releasePointerCapture(ev.pointerId); } catch (e) {} });
    els.panelResize.addEventListener('pointercancel', endResize);

    // Tree / detail column split.
    var splitDrag = null;
    els.splitter.addEventListener('pointerdown', function (ev) {
      splitDrag = { startX: ev.clientX, startW: els.workspace.querySelector('.tree-pane').getBoundingClientRect().width, pointerId: ev.pointerId };
      try { els.splitter.setPointerCapture(ev.pointerId); } catch (e) {}
      els.splitter.classList.add('dragging');
      ev.preventDefault(); ev.stopPropagation();
    });
    els.splitter.addEventListener('pointermove', function (ev) {
      if (!splitDrag) return;
      var maxW = Math.max(190, els.workspace.getBoundingClientRect().width - 280);
      var w = clamp(splitDrag.startW + ev.clientX - splitDrag.startX, 170, maxW);
      state.treeWidth = w;
      els.workspace.style.setProperty('--tree-w', w + 'px');
    });
    function endSplit(ev) {
      if (!splitDrag) return;
      splitDrag = null;
      els.splitter.classList.remove('dragging');
      try { global.localStorage.setItem('__ccInspector.treeWidth', String(Math.round(state.treeWidth))); } catch (e) {}
      try { els.splitter.releasePointerCapture(ev.pointerId); } catch (e) {}
    }
    els.splitter.addEventListener('pointerup', endSplit);
    els.splitter.addEventListener('pointercancel', endSplit);

    // Global listeners (stored so destroy can clean up).
    listen(global, 'resize', function () {
      applyPanelWidth(Math.min(state.panelWidth, global.innerWidth - 24));
      renderTreeWindow(false);
      updateBannerPosition();
    });
    listen(global, 'keydown', handleKeyDown, true);
    listen(global, 'contextmenu', handleGlobalContextMenu, true);
    listen(global, 'pointerdown', handlePointerDown, true);
    listen(global, 'pointermove', handlePointerMove, true);
    listen(global, 'pointerup', handlePointerUp, true);
    listen(global, 'pointercancel', function (ev) { if (groupDrag && groupDrag.pointerId === ev.pointerId) cancelGroup(); if (state.dragging) { stopGameEvent(ev); endDrag(false); } }, true);

    var blocked = ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'contextmenu', 'touchstart', 'touchmove', 'touchend', 'touchcancel'];
    blocked.forEach(function (type) {
      listen(global, type, handleBlockedEvent, { capture: true, passive: false });
    });

    // Restore persisted panel/tree widths when available.
    try {
      var savedW = Number(global.localStorage.getItem('__ccInspector.panelWidth'));
      if (savedW > 0) state.panelWidth = savedW;
      var savedT = Number(global.localStorage.getItem('__ccInspector.treeWidth'));
      if (savedT > 0) state.treeWidth = savedT;
      state.shiftGame = global.localStorage.getItem('__ccInspector.shiftGame') !== '0';
    } catch (e) {}
    applyPanelWidth(state.panelWidth);
    updateShiftUi();
    els.workspace.style.setProperty('--tree-w', state.treeWidth + 'px');
    state.listenersReady = true;
  }

  function applyPanelWidth(width) {
    if (!state.el || !state.el.panel) return;
    var maxW = Math.max(380, global.innerWidth - 24);
    var w = clamp(width, 380, maxW);
    state.panelWidth = w;
    state.el.panel.style.width = w + 'px';
    if (state.el.opsbar) state.el.opsbar.classList.toggle('wide', w >= 860);
    if (state.el.workspace) {
      var maxTree = Math.max(170, w - 280);
      if (state.treeWidth > maxTree) {
        state.treeWidth = maxTree;
        state.el.workspace.style.setProperty('--tree-w', state.treeWidth + 'px');
      }
    }
    try { global.localStorage.setItem('__ccInspector.panelWidth', String(Math.round(w))); } catch (e) {}
    syncGameShift();
    updateBannerPosition();
  }

  function ensureGameShiftStyle() {
    var doc = global.document;
    if (!doc) return null;
    var st = doc.getElementById('__ccInspector_shift_style');
    if (!st) {
      st = doc.createElement('style');
      st.id = '__ccInspector_shift_style';
      st.textContent = [
        'html.cc-inspector-shift-game { overflow-x: hidden !important; }',
        'html.cc-inspector-shift-game body > :not(script):not(style):not(link):not(template) {',
        '  transform: translateX(var(--cc-inspector-shift-x, 0px)) !important;',
        '}'
      ].join('\n');
      (doc.head || doc.documentElement).appendChild(st);
    }
    return st;
  }

  function syncGameShift() {
    var doc = global.document;
    if (!doc || !doc.documentElement) return;
    var root = doc.documentElement;
    if (!state.shiftGame || !state.visible) {
      root.classList.remove('cc-inspector-shift-game');
      root.style.removeProperty('--cc-inspector-shift-x');
      state.shiftX = 0;
      return;
    }
    ensureGameShiftStyle();
    var dockRight = state.settings && state.settings.dock === 'right';
    var shift = Math.max(0, Math.round(state.panelWidth / 2)) * (dockRight ? -1 : 1);
    state.shiftX = shift;
    root.style.setProperty('--cc-inspector-shift-x', shift + 'px');
    root.classList.add('cc-inspector-shift-game');
  }

  /* ------------------------------------------------------------------ *
   * Update loops / lifecycle
   * ------------------------------------------------------------------ */
  function updateOverlay(snap) {
    if (!state.el || !state.el.mTotal) return;
    if (snap && snap.error) return;
    setText(state.el.mTotal, fmt(snap.totalNodes));
    setText(state.el.mActive, fmt(snap.activeNodes));
    setText(state.el.mRender, fmt(snap.activeRenderNodes));
    setText(state.el.mRendered, fmt(snap.renderedNodes));
    setText(state.el.mDC, fmt(snap.drawCalls));
    if (snap.renderedNodes && snap.drawCalls) setText(state.el.mPer, (snap.renderedNodes / snap.drawCalls).toFixed(1));
    else setText(state.el.mPer, '—');
    var skipped = snap.renderedNodes == null ? null : Math.max(0, (snap.activeRenderNodes || 0) - snap.renderedNodes);
    if (state.el.statExtra) setText(state.el.statExtra, '未激活 ' + fmt(snap.inactiveNodes) + ' · 未渲染 ' + (skipped == null ? '—' : skipped) + ' · 无渲染组件 ' + fmt(snap.activeNoRenderNodes));
    var types = modern ? snap.renderTypes : snap.renderedTypes;
    var keys = Object.keys(types).sort(function (a, b) { return types[b] - types[a]; });
    var top = keys.slice(0, 5).map(function (k) { return k + ' ×' + types[k]; }).join('  ·  ');
    setText(state.el.statSummary, (modern ? '活跃组件  ' : '渲染类型  ') + (top || '—'));
    if (state.el.statSummary) state.el.statSummary.title = keys.map(function (k) { return k + ': ' + types[k]; }).join('\n');
    setText(state.el.mTotal.parentNode.querySelector('.metric-label'), '总节点');
    if (state.el.mTotal) state.el.mTotal.title = '含未激活节点；未激活 ' + fmt(snap.inactiveNodes);
    if (state.el.mRendered) state.el.mRendered.title = '实际进入 RenderFlow 的节点；透明度/裁剪等未渲染 ' + (skipped == null ? '—' : skipped);
    if (modern) {
      state.el.panel.classList.add('v3');
      state.el.dcToggle.disabled = true;
      state.el.dcToggleState.textContent = '—';
      state.el.dcToggle.title = state.el.mRendered.title = '3.x 不提供 2.4 RenderFlow 与逐节点批次统计';
      state.el.mDC.title = '设备上报的 DrawCall 总数；不可用时显示 —';
    }
    setText(state.el.brandSub, 'Creator ' + snap.engine + ' · scene ' + (snap.scene || '—'));
    setText(state.el.helpEngine, 'Creator ' + snap.engine + ' · 拾取');
    var pickTip = modern ? '短按 Q 开关 UI 拾取，长按 Q 或拾取按钮 450ms 切换 2D / 3D。' :
      '短按 Q 开关 2D 拾取，长按 Q 或拾取按钮 450ms 进入 2D 拾取。本插件的 3D 拾取仅支持 Creator 3.x。';
    setText(state.el.helpPick, pickTip);
    if (state.el.pickBtn.title !== pickTip) state.el.pickBtn.title = pickTip;
  }

  function setupThemes(ui, menu, editor) {
    var palettes = {
      code:['墨蓝','#1e1e1e','#252526','#cccccc','#75beff'],
      ocean:['深海','#101e2a','#172b39','#d0e2ee','#62e4cb'],
      day:['晴昼','#f3f6fb','#ffffff','#2e455d','#074fa8'],
      dusk:['暮紫','#231e34','#302942','#e6def6','#d6b5ff'],
      graphite:['石墨','#161719','#232529','#e2e4e9','#f6bd60'],
      pine:['松林','#10241f','#1a322b','#def0e2','#a6e47b'],
      rose:['玫瑰','#321d29','#452836','#ffe5ec','#ff9cb6'],
      paper:['暖纸','#f6f1e6','#fffaf1','#493e32','#9e421d'],
      mist:['薄荷','#ebf6f3','#fbfffd','#21463f','#006957']
    };
    var selected = 'code', key = '__ccInspector.theme';
    try {
      var stored = JSON.parse(global.localStorage.getItem(key + '.colors'));
      if (Array.isArray(stored) && stored.length === 4 && stored.every(function (s) { return typeof s === 'string' && /^#[0-9a-f]{6}$/i.test(s); })) palettes.custom = ['自定义'].concat(stored);
      var name = global.localStorage.getItem(key);
      if (Object.prototype.hasOwnProperty.call(palettes, name)) selected = name;
    } catch (ignored) {}
    function option(id, label) { menu.appendChild(make('option','',label)).value = id; }
    Object.keys(palettes).forEach(function (id) { option(id, palettes[id][0]); });
    option('edit', '调色…');
    function rgb(s) { return [1,3,5].map(function (i) { return parseInt(s.slice(i,i+2),16); }); }
    function lum(s) {
      var v = rgb(s).map(function (x) { x /= 255; return x <= .04045 ? x/12.92 : Math.pow((x+.055)/1.055,2.4); });
      return v[0]*.2126 + v[1]*.7152 + v[2]*.0722;
    }
    function contrast(a,b) { a=lum(a); b=lum(b); return (Math.max(a,b)+.05)/(Math.min(a,b)+.05); }
    function mix(a,b,t) {
      var other=rgb(b);
      return '#' + rgb(a).map(function (v,i) { return Math.round(v+(other[i]-v)*t).toString(16).padStart(2,'0'); }).join('');
    }
    var vars = [];
    function paint(id, colors) {
      ui.dataset.theme = id;
      vars.forEach(function (v) { ui.style.removeProperty('--'+v); });
      ui.style.removeProperty('color-scheme');
      if (['code','ocean','day','dusk'].includes(id)) return;
      var base=colors[0], raised=colors[1], text=colors[2], accent=colors[3];
      var light=lum(base)>.18, ink=light?'#000000':'#ffffff';
      var tokens = {base:base, raised:raised, text:text, accent:accent, strong:mix(text,ink,.52),
        'on-accent':lum(accent)>.18?'#000000':'#ffffff', well:mix(base,'#000000',light ? .045 : .23),
        muted:mix(base,text,.76), line:mix(base,text,.23), hover:mix(raised,text,.09), tint:mix(base,accent,.19),
        glow:'rgba('+rgb(accent).join(',')+',.12)', shadow:'rgba(0,0,0,'+(light ? .14 : .34)+')',
        warn:light?'#914600':'#ffd28d',danger:light?'#ae2540':'#ffa5a5',blue:light?'#075c96':'#97d7ff',violet:light?'#7439a7':'#dfbaff'};
      ui.style.colorScheme=light?'light':'dark';
      vars=Object.keys(tokens);
      vars.forEach(function (v) { ui.style.setProperty('--'+v,tokens[v]); });
    }
    function choose(id, save) {
      menu.value=selected=id; editor.hidden=true; editor.textContent='';
      paint(id,palettes[id].slice(1));
      if (save) try {
        if (id==='custom') global.localStorage.setItem(key+'.colors',JSON.stringify(palettes.custom.slice(1)));
        global.localStorage.setItem(key,id);
      } catch (e) { setStatus('站点存储不可用，配色仅本次生效','warn'); }
    }
    choose(selected,false);
    menu.addEventListener('change',function () {
      if (menu.value!=='edit') return choose(menu.value,true);
      editor.textContent=''; editor.hidden=false;
      var draft=palettes[selected].slice(1), row=editor.appendChild(make('div','lab-row'));
      ['背景','卡片','文字','强调'].forEach(function (label,i) {
        var input=row.appendChild(make('label','',label)).appendChild(make('input'));
        input.type='color'; input.value=draft[i];
        input.oninput=function () { draft[i]=input.value; preview(); };
      });
      var actions=editor.appendChild(make('div','lab-row'));
      var save=labButton(actions,'保存自定义',function () {
        if (!palettes.custom) { option('custom','自定义'); menu.appendChild(menu.querySelector('[value=edit]')); }
        palettes.custom=['自定义'].concat(draft); choose('custom',true);
      });
      labButton(actions,'取消',function () { choose(selected,false); });
      var hint=labLine(actions,'');
      function preview() {
        paint('custom',draft);
        save.disabled=draft.slice(0,2).some(function (bg) { return contrast(bg,draft[2])<4.5 || contrast(bg,draft[3])<3; });
        hint.textContent=save.disabled?'对比度不足，请调整文字或强调色':'实时预览 · 保存会覆盖原自定义配色';
      }
      preview();
    });
  }

  function labButton(parent, label, fn) {
    var btn = parent.appendChild(make('button', 'ghost', label));
    btn.type = 'button';
    btn.addEventListener('click', fn);
    return btn;
  }
  function labLine(parent, text) { return parent.appendChild(make('div', 'lab-note', text)); }
  function labSelect(node) {
    if (!editLive(node) || isLocked(node)) return setStatus('节点已离场或锁定', 'warn');
    if (state.labPage === 'perf' || state.labPage === 'resources') openLab('');
    selectNode(node, true);
  }
  // Scene-local references keep same-name siblings distinct without modifying game nodes.
  var editStars = new Set(), editLocks = new Set(), editGroup = new Set();
  var editRecent = [], editPanel = null, editExtending = false;
  var editDraft = { key: 'x', mode: 'set', value: '' };
  state.snapEnabled = true;
  var editStep = 10, editListOpen = false, preciseOpen = false;

  function selectEditSet(nodes) {
    var next = nodes.filter(function (n) { return editLive(n) && !isLocked(n) && !isSceneRoot(n); });
    if (!next.length) return setStatus('没有可选节点（已排除场景根和锁定项）', 'warn');
    editGroup = new Set(next);
    editFocus(editGroup.has(state.selected) ? state.selected : next[0]);
  }

  function isLocked(node) { return editLocks.has(node); }
  function editLive(node) { return isNodeAlive(node) && isDescendantOrSelf(node, getScene()); }
  function editSceneChanged() {
    cancelPickHold(); cancelGroup(); cancelFieldDrag(); resetArrange();
    editStars.clear(); editLocks.clear(); editGroup.clear(); editRecent = [];
    state.workspaceLoadedKey = null;
    restoreWorkspaceForCurrentScene(true);
    refreshEditing();
  }
  function noteSelection(node) {
    cancelFieldDrag();
    if (!editExtending) editGroup.clear();
    if (node && !isLocked(node)) {
      if (!isSceneRoot(node)) editGroup.add(node);
      editRecent = [node].concat(editRecent.filter(function (n) { return n !== node && editLive(n); })).slice(0, 10);
    }
    scheduleSaveWorkspace();
    refreshEditing();
  }
  function editFocus(node) {
    editExtending = true;
    try { if (node) selectNode(node, false); else clearSelection(); }
    finally { editExtending = false; }
  }
  function decorateRow(row, node) {
    if (editGroup.has(node)) {
      row.classList.add('selected');
      row.setAttribute('aria-selected', 'true');
    }
    if (isLocked(node)) row.draggable = false;
    var check;
    if (state.labPage === 'edit' && !isSceneRoot(node) && !isLocked(node)) {
      check = make('button', 'edit-check', editGroup.has(node) ? '✓' : '');
      check.type = 'button';
      check.setAttribute('aria-pressed', String(editGroup.has(node)));
      check.setAttribute('aria-label', '多选 ' + node.name);
      row.insertBefore(check, row.firstChild);
    }
    var marks = (editStars.has(node) ? '★' : '') + (isLocked(node) ? '锁' : '') +
      (!check && editGroup.size > 1 && editGroup.has(node) ? '✓' : '');
    if (marks) {
      var badge = make('span', 'node-badge', marks);
      badge.style.color = isLocked(node) ? 'var(--warn)' : 'var(--accent)';
      row.appendChild(badge);
    }
    row.title += isLocked(node) ? '\n已锁定，请在编辑面板解锁' : '\nShift 连选 · Ctrl / ⌘ 单击增减';
    row.addEventListener('click', function (ev) {
      if (ev.target.classList.contains('caret')) return;
      if (!isLocked(node) && ev.target !== check && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey) return;
      ev.stopImmediatePropagation();
      if (isLocked(node)) return setStatus('节点已锁定，请在编辑面板解锁', 'warn');
      if (isSceneRoot(node) || !editLive(node)) return setStatus('仅可多选当前场景内的普通节点', 'warn');
      if (ev.shiftKey && state.selected) {
        var nodes = state.treeRows.map(function (m) { return m.node; });
        var a = nodes.indexOf(state.selected), b = nodes.indexOf(node);
        if (a >= 0 && b >= 0) return selectEditSet(nodes.slice(Math.min(a,b), Math.max(a,b)+1));
      }
      if (!editGroup.delete(node)) editFocus(node);
      else if (state.selected === node) editFocus(Array.from(editGroup).pop());
      else { renderTreeWindow(true); refreshEditing(); renderDetail(true); }
    }, true);
  }

  function batchRead(node, key) {
    if (!editLive(node) || isSceneRoot(node) || isLocked(node)) throw Error('节点已离场或锁定');
    var v = key === 'active' ? node.active : readField(node, key);
    if (key === 'active' ? typeof v !== 'boolean' : !Number.isFinite(v)) {
      throw Error(nodePath(node) + ' 不支持 ' + key);
    }
    return v;
  }
  function batchWrite(node, key, value) {
    if (key === 'active') node.active = value;
    else writeField(node, key, value);
  }
  function groupValue(key, value) {
    if (key === 'active' && typeof value === 'boolean') return value;
    if (!Object.prototype.hasOwnProperty.call(NODE_FIELD_MAP, key) || !Number.isFinite(value)) throw Error('字段或数值无效：' + key);
    if (key === 'width' || key === 'height') return Math.max(0, value);
    if (key === 'opacity') return clamp(value, 0, 255);
    if (key === 'anchorX' || key === 'anchorY') return clamp(value, 0, 1);
    return value;
  }

  // Roll back the throwing setter too: it may already have mutated its target.
  function restoreGroup(changes, before, last) {
    var ok = true;
    for (var i = last; i >= 0; i--) {
      var c = changes[i];
      try {
        var value = before ? before[i] : c.old;
        groupValue(c.key, value);
        if (!isNodeAlive(c.node)) throw Error();
        batchWrite(c.node, c.key, value);
      } catch (e) { ok = false; }
    }
    return ok;
  }

  function replayBatch(changes, side, alreadyApplied) {
    var before = changes.map(function (c) { return batchRead(c.node, c.key); });
    if (!alreadyApplied) {
      var i = 0;
      try {
        for (; i < changes.length; i++) {
          var c = changes[i];
          batchWrite(c.node, c.key, c[side]);
        }
      } catch (err) {
        if (!restoreGroup(changes, before, i)) throw Error('部分节点回滚失败：' + err.message);
        throw err;
      }
    }
    new Set(changes.map(function (c) { return c.node; })).forEach(notifyNodeChanged);
    syncGroupFields();
  }

  function commitGroupChanges(label, changes, alreadyApplied) {
    var items, first, single, change;
    try {
      items = changes.map(function (c) {
        groupValue(c.key, c.old);
        var next = groupValue(c.key, c.next);
        if (alreadyApplied && batchRead(c.node, c.key) !== next) throw Error('实时修改已被覆盖');
        return { node: c.node, key: c.key, old: c.old, next: next };
      }).filter(function (c) { return c.old !== c.next; });
      if (!items.length) { setStatus('属性未变化', 'warn'); return false; }
      first = items[0];
      single = items.length === 1 && editGroup.size <= 1;
      change = single ? { field: first.key, before: first.old, after: first.next } : {
        field: items.every(function (c) { return c.key === first.key; }) ? first.key : 'transform',
        nodes: items.map(function (c) { return { path: nodePath(c.node), field: c.key, before: c.old, after: c.next }; })
      };
      items.forEach(function (c) {
        if (c.key === 'active') markActiveInitial(c.node, c.old);
        else markNodeFieldInitial(c.node, c.key, c.old);
      });
      replayBatch(items, 'next', alreadyApplied);
    } catch (e) {
      var partial = alreadyApplied && !restoreGroup(changes, null, changes.length - 1);
      syncGroupFields();
      setStatus((partial ? '部分节点回滚失败：' : '修改失败：') + e.message, 'err');
      return false;
    }
    recordHistory({
      target: single ? first.node : null, batch: !single, label: label, change: change,
      undo: function () { replayBatch(items, 'old'); },
      redo: function () { replayBatch(items, 'next'); }
    });
    recomputeDiff(); renderDetail(true); renderTree(true); setStatus(label, 'ok');
    return true;
  }

  function groupLabel(text) {
    return editGroup.size > 1 ? '批量' + text + ' · ' + editGroup.size + ' 个节点' : historyEntryLabel(state.selected, text);
  }

  function applyEditBatch(key, mode, raw) {
    if (!editGroup.size) { setStatus('请先从树中选择节点', 'warn'); return false; }
    var active = key === 'active', value = active ? raw : Number(raw);
    if (!active && (!String(raw).trim() || !Number.isFinite(value))) { setStatus('请输入有效数字', 'err'); return false; }
    try {
      var changes = Array.from(editGroup, function (node) {
        var old = batchRead(node, key);
        return { node: node, key: key, old: old, next: mode === 'add' ? old + value : value };
      });
      var text = active ? (value ? '启用' : '停用') : NODE_FIELD_MAP[key].label + (mode === 'add' ? ' 增量 ' : ' 设为 ') + value;
      return commitGroupChanges(groupLabel(text), changes, false);
    } catch (e) { setStatus('修改失败：' + e.message, 'err'); return false; }
  }

  function syncGroupFields(forceKey) {
    if (!state.fields || !state.el || !isNodeAlive(state.selected)) return;
    var nodes = editGroup.size ? Array.from(editGroup) : [state.selected];
    var readonly = !editGroup.size || nodes.some(function (n) { return !editLive(n) || isLocked(n) || isSceneRoot(n); });
    NODE_FIELDS.forEach(function (f) {
      var input = state.fields[f.key];
      if (!input || (state.root.activeElement === input && forceKey !== f.key)) return;
      var first, mixed = false, unavailable = false;
      for (var i = 0; i < nodes.length; i++) {
        var value = isNodeAlive(nodes[i]) ? readField(nodes[i], f.key) : null;
        if (!Number.isFinite(value)) { unavailable = true; break; }
        if (!i) first = value;
        else if (value !== first) mixed = true;
      }
      input.disabled = readonly || unavailable;
      input.placeholder = unavailable ? '—' : mixed ? '混合值' : '';
      var text = unavailable || mixed ? '' : formatNumber(first);
      if (input.value !== text) input.value = text;
    });
    var cb = state.el.activeToggle;
    if (cb) {
      var active = getNodeActive(nodes[0]);
      cb.disabled = readonly;
      cb.indeterminate = nodes.some(function (n) { return getNodeActive(n) !== active; });
      cb.checked = !cb.indeterminate && active;
    }
  }

  var fieldDrag = null;
  function cancelFieldDrag() { if (fieldDrag) fieldDrag.finish(false); }

  function bindGroupField(label, input, field) {
    var key = field.key, skipChange = false;
    input.addEventListener('input', function () { skipChange = false; });
    input.addEventListener('keydown', function (ev) {
      if (ev.isComposing) return;
      if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
      else if (ev.key === 'Escape') {
        ev.preventDefault(); skipChange = true; input.blur(); syncGroupFields(key);
      } else if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
        ev.preventDefault(); skipChange = true;
        var step = (ev.altKey ? 0.01 : field.step) * (ev.shiftKey ? 10 : 1) * (ev.key === 'ArrowUp' ? 1 : -1);
        if (!input.value.trim()) applyEditBatch(key, 'add', step);
        else applyEditBatch(key, 'set', Number(input.value) + step);
        syncGroupFields(key);
      }
    });
    input.addEventListener('change', function () {
      if (!skipChange) applyEditBatch(key, 'set', input.value);
      skipChange = false;
      syncGroupFields(key);
    });
    label.title = '左右拖动增减 · Shift ×10 · Alt 微调 · Esc 取消';
    label.style.cursor = 'ew-resize'; label.style.touchAction = 'none';
    label.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0 || input.disabled || fieldDrag || !editGroup.size) return;
      ev.preventDefault();
      if (state.root.activeElement && state.root.activeElement.blur) state.root.activeElement.blur();
      var changes, moved = false;
      try {
        changes = Array.from(editGroup, function (node) {
          var old = batchRead(node, key);
          return { node: node, key: key, old: old, next: old };
        });
        label.setPointerCapture(ev.pointerId);
      } catch (err) { setStatus(err.message, 'err'); return; }
      fieldDrag = { finish: finish };
      function move(e) {
        if (e.pointerId !== ev.pointerId) return;
        var dx = e.clientX - ev.clientX;
        if (!moved && Math.abs(dx) < 2) return;
        moved = true;
        var delta = dx * (e.altKey ? 0.01 : field.step) * (e.shiftKey ? 10 : 1);
        try {
          changes.forEach(function (c) {
            batchRead(c.node, key);
            batchWrite(c.node, key, groupValue(key, c.old + delta));
            c.next = batchRead(c.node, key);
          });
          syncGroupFields(key);
        } catch (err) { finish(false); setStatus('拖动失败：' + err.message, 'err'); }
      }
      function end(e) { if (e.pointerId === ev.pointerId) finish(e.type === 'pointerup'); }
      function finish(commit) {
        fieldDrag = null;
        label.removeEventListener('pointermove', move);
        label.removeEventListener('pointerup', end);
        label.removeEventListener('pointercancel', end);
        label.removeEventListener('lostpointercapture', end);
        global.removeEventListener('blur', cancelFieldDrag);
        try { label.releasePointerCapture(ev.pointerId); } catch (ignored) {}
        if (!moved) return;
        if (commit) commitGroupChanges(groupLabel('拖动' + field.label), changes, true);
        else {
          if (!restoreGroup(changes, null, changes.length - 1)) setStatus('部分节点回滚失败', 'err');
          syncGroupFields(key);
        }
      }
      label.addEventListener('pointermove', move);
      label.addEventListener('pointerup', end);
      label.addEventListener('pointercancel', end);
      label.addEventListener('lostpointercapture', end);
      global.addEventListener('blur', cancelFieldDrag);
    });
  }

  // Scene-local selection sets and a value snapshot (never a live link to the source).
  var arrangeGroups = new Map(), arrangeName = '', arrangeClip = null;
  var arrangeCategories = [
    ['位置', 'x', 'y'], ['尺寸', 'width', 'height'], ['缩放', 'scaleX', 'scaleY'],
    ['锚点', 'anchorX', 'anchorY'], ['旋转', 'rotation'], ['不透明度', 'opacity'], ['启用状态', 'active']
  ];
  function resetArrange() {
    arrangeGroups.clear(); arrangeName = ''; arrangeClip = null;
  }

  function arrangeBounds() {
    var parent, modernUI = isV3();
    if (editGroup.size < 2) throw Error('请至少选择两个节点');
    return Array.from(editGroup, function (node) {
      var x = batchRead(node, 'x'), y = batchRead(node, 'y');
      if (!node.parent || (parent && node.parent !== parent)) throw Error('所选节点必须同父');
      parent = node.parent;
      if (modernUI ? !uiOf(node) : node.is3DNode) throw Error('仅支持二维 UI 节点');
      var e = node.eulerAngles;
      if (batchRead(node, 'rotation') || (e && (e.x || e.y)) || node.skewX || node.skewY) {
        throw Error('不支持旋转或斜切的节点');
      }
      function span(pos, size, scale, anchor) {
        var len = batchRead(node, size) * batchRead(node, scale);
        var a = pos - len * batchRead(node, anchor), b = a + len;
        if (!Number.isFinite(a) || !Number.isFinite(b)) throw Error('边界超出范围');
        return { pos: pos, lo: Math.min(a, b), hi: Math.max(a, b) };
      }
      return { node: node, x: span(x, 'width', 'scaleX', 'anchorX'), y: span(y, 'height', 'scaleY', 'anchorY') };
    });
  }

  function arrangeAxis(key, mode, label) {
    try {
      var items = arrangeBounds(), low = Infinity, high = -Infinity, total = 0, changes = [];
      items.forEach(function (item) {
        var s = item[key];
        low = Math.min(low, s.lo); high = Math.max(high, s.hi); total += s.hi - s.lo;
      });
      var cursor = low, gap = 0;
      if (mode === 'gap') {
        if (items.length < 3) throw Error('等间距至少需要三个节点');
        items.sort(function (a, b) { return a[key].lo - b[key].lo; });
        gap = (high - low - total) / (items.length - 1);
        if (gap < -1e-7) throw Error('空间不足，请先拉开两端节点');
      }
      items.forEach(function (item) {
        var s = item[key], delta;
        if (mode === 'gap') {
          delta = cursor - s.lo; cursor += s.hi - s.lo + gap;
        } else if (mode === 'lo') delta = low - s.lo;
        else if (mode === 'hi') delta = high - s.hi;
        else delta = ((low - s.lo) + (high - s.hi)) / 2;
        var next = s.pos + delta;
        if (!Number.isFinite(next)) throw Error('位置超出范围');
        if (Math.abs(delta) > 1e-7) changes.push({ node: item.node, key: key, old: s.pos, next: next });
      });
      if (!changes.length) return setStatus('位置未变化', 'warn');
      commitGroupChanges(label, changes, false);
    } catch (err) { setStatus(label + '失败：' + err.message, 'warn'); }
  }

  function renderAlignment(box) {
    var reason = '';
    try { arrangeBounds(); } catch (err) { reason = err.message; }
    labLine(box, '仅同父、无旋转和斜切的二维 UI · 按父坐标系中的选区外框排列，等间距需至少 3 项且空间充足');
    if (reason) labLine(box, reason);
    [['x', '左对齐', '水平居中', '右对齐', '水平等间距'], ['y', '底对齐', '垂直居中', '顶对齐', '垂直等间距']].forEach(function (axis) {
      var row = box.appendChild(make('div', 'lab-row'));
      ['lo', 'center', 'hi', 'gap'].forEach(function (mode, i) {
        var label = axis[i + 1];
        labButton(row, label, function () { arrangeAxis(axis[0], mode, label); }).disabled = !!reason || (mode === 'gap' && editGroup.size < 3);
      });
    });
  }

  function copyArrangeFields() {
    var source = state.selected, values = {};
    if (!editGroup.has(source) || !editLive(source) || isLocked(source)) return setStatus('请先选中来源节点', 'warn');
    try {
      var categories = arrangeCategories.filter(function (category) {
        return category.slice(1).every(function (key) {
          var value = key === 'active' ? source.active : readField(source, key);
          if (key === 'active' ? typeof value !== 'boolean' : !Number.isFinite(value)) return false;
          values[key] = value;
          return true;
        });
      });
      arrangeClip = { name: nodePath(source), values: values, categories: categories, checked: new Set() };
      refreshEditing();
    } catch (err) { setStatus('复制失败：' + err.message, 'err'); }
  }

  function pasteArrangeFields() {
    if (!arrangeClip || !arrangeClip.checked.size || !editGroup.size) return setStatus('请勾选粘贴类别并选择目标', 'warn');
    var changes = [];
    try {
      editGroup.forEach(function (node) {
        arrangeClip.checked.forEach(function (category) {
          category.slice(1).forEach(function (key) {
            var old = batchRead(node, key), next = arrangeClip.values[key];
            if (old !== next) changes.push({ node: node, key: key, old: old, next: next });
          });
        });
      });
      if (!changes.length) return setStatus('属性未变化', 'warn');
      commitGroupChanges('粘贴属性 · ' + Array.from(arrangeClip.checked, function (c) { return c[0]; }).join('、'), changes, false);
    } catch (err) { setStatus('粘贴失败：' + err.message, 'err'); }
  }

  function renderArrange(box) {
    function line() { return box.appendChild(make('div', 'lab-row')); }
    var row = line();
    labButton(row, '复制当前节点属性', copyArrangeFields).disabled = !editGroup.has(state.selected);
    if (arrangeClip) {
      labLine(row, '来源：' + arrangeClip.name + ' · 仅粘贴勾选项').style.overflowWrap = 'anywhere';
      row = line();
      arrangeClip.categories.forEach(function (category) {
        var choice = labButton(row, category[0], function () {
          if (!arrangeClip.checked.delete(category)) arrangeClip.checked.add(category);
          choice.setAttribute('aria-pressed', String(arrangeClip.checked.has(category)));
          paste.disabled = !editGroup.size || !arrangeClip.checked.size;
        });
        choice.setAttribute('aria-pressed', String(arrangeClip.checked.has(category)));
        choice.title = category.slice(1).map(function (key) { return key + ': ' + arrangeClip.values[key]; }).join(' · ');
      });
      var paste = labButton(row, '粘贴到所选 (' + editGroup.size + ')', pasteArrangeFields);
      paste.disabled = !editGroup.size || !arrangeClip.checked.size;
    }
    row = line();
    var name = row.appendChild(make('input'));
    name.type = 'text'; name.placeholder = '选择组名称'; name.maxLength = 40; name.value = arrangeName;
    name.setAttribute('aria-label', name.placeholder);
    name.addEventListener('input', function () { arrangeName = name.value; });
    labButton(row, '保存选择组', function () {
      var key = name.value.trim();
      if (!key) return setStatus('请输入选择组名称', 'warn');
      if (arrangeGroups.has(key)) return setStatus('已有同名选择组，请换一个名称', 'warn');
      if (!editGroup.size) return setStatus('请先选择节点', 'warn');
      arrangeGroups.set(key, Array.from(editGroup)); arrangeName = ''; refreshEditing();
    }).disabled = !editGroup.size;
    labLine(row, '仅当前场景 · 恢复时跳过离场和锁定项');
    arrangeGroups.forEach(function (nodes, key) {
      var groupRow = line();
      nodes = nodes.filter(editLive);
      arrangeGroups.set(key, nodes);
      labLine(groupRow, key + ' (' + nodes.length + ')').style.overflowWrap = 'anywhere';
      labButton(groupRow, '恢复选择', function () { selectEditSet(nodes); }).disabled = !nodes.length;
      labButton(groupRow, '删除组', function () { arrangeGroups.delete(key); refreshEditing(); });
    });
  }


  // Match a single instance per node. Duplicate scripts have no stable correspondence.
  function multiComponentMatch(node, type, name) {
    var matches = componentsOf(node).filter(function (c) {
      return c && c.constructor === type && rawClassName(c) === name;
    });
    return matches.length === 1 ? matches[0] : null;
  }

  function multiComponentKind(target, key) {
    try {
      var desc;
      for (var p = target; p && !desc; p = Object.getPrototypeOf(p)) desc = Object.getOwnPropertyDescriptor(p, key);
      if (!desc || ('value' in desc ? !desc.writable : !desc.set || !desc.get)) return null;
      var value = target[key], type = typeof value;
      if (type === 'string' || type === 'boolean' || Number.isFinite(value)) return type;
      if (cc().Color && value instanceof cc().Color) return 'color';
    } catch (e) {}
    return null;
  }

  function sameMultiValue(a, b, kind) {
    return kind === 'color' ? a && b && a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a : a === b;
  }

  function checkMultiTarget(item, key, kind) {
    var node = item.node, comp = item.comp;
    if (!editLive(node) || isLocked(node) || comp.node !== node || comp.isValid === false || !isNodeAlive(comp) ||
        multiComponentMatch(node, item.type, item.name) !== comp || multiComponentKind(item.target, key) !== kind) {
      throw Error('节点已锁定、组件已改变或属性不可写');
    }
  }

  function replayMultiComponent(items, key, kind, side) {
    var previous = items.map(function (item) {
      checkMultiTarget(item, key, kind);
      return cloneEditValue(item.target[key]);
    });
    var attempted = 0;
    try {
      items.forEach(function (item) {
        checkMultiTarget(item, key, kind);
        attempted++;
        item.target[key] = cloneEditValue(item[side]);
      });
      items.forEach(function (item) {
        checkMultiTarget(item, key, kind);
        if (!sameMultiValue(item.target[key], item[side], kind)) throw Error(key + ' 写入未生效');
      });
    } catch (err) {
      var failed = false;
      while (attempted) {
        var i = --attempted, target = items[i].target;
        try { target[key] = cloneEditValue(previous[i]); } catch (ignored) {}
        try { if (!sameMultiValue(target[key], previous[i], kind)) failed = true; } catch (ignored) { failed = true; }
      }
      if (failed) throw Error(err.message + '，部分属性无法回滚');
      throw err;
    }
    items.forEach(function (item) { notifyNodeChanged(item.node); });
  }

  function applyMultiComponent(group, key, kind, raw, useNode) {
    try {
      if (kind === 'number') {
        if (!raw.trim() || !Number.isFinite(Number(raw))) throw Error('请输入有效数字');
        raw = Number(raw);
      }
      if (kind === 'color' && !/^#[0-9a-f]{6}$/i.test(raw)) throw Error('请输入 #RRGGBB 颜色');
      var items = group.map(function (entry) {
        var item = { node: entry.node, comp: entry.comp, type: entry.type, name: entry.name, target: useNode ? entry.node : entry.comp };
        checkMultiTarget(item, key, kind);
        item.before = cloneEditValue(item.target[key]);
        item.after = raw;
        if (kind === 'color') {
          var Color = cc().Color;
          item.after = new Color(parseInt(raw.slice(1, 3), 16), parseInt(raw.slice(3, 5), 16), parseInt(raw.slice(5), 16), item.before.a);
        }
        return item;
      }).filter(function (item) { return !sameMultiValue(item.before, item.after, kind); });
      if (!items.length) return setStatus('属性未变化', 'warn');
      var name = useNode ? 'Node' : items[0].name.replace(/^cc\./, '');
      var label = '批量修改 ' + name + '.' + key + ' · ' + items.length + ' 个节点';
      var change = { component: name, field: key, nodes: items.map(function (item) {
        return { path: nodePath(item.node), before: reportValue(item.before), after: reportValue(item.after) };
      }) };
      items.forEach(function (item) {
        if (useNode) markNodePropInitial(item.node, key, item.before);
        else markComponentInitial(item.comp, key, item.before);
      });
      replayMultiComponent(items, key, kind, 'after');
      recordHistory({ batch: true, label: label, change: change,
        undo: function () { replayMultiComponent(items, key, kind, 'before'); },
        redo: function () { replayMultiComponent(items, key, kind, 'after'); }
      });
      recomputeDiff(); renderTree(true); setStatus(label, 'ok');
    } catch (e) { setStatus('批量修改失败：' + e.message, 'err'); }
    renderDetail(true);
  }

  function renderMultiComponents(box, nodes) {
    box.innerHTML = '';
    var count = 0;
    componentsOf(nodes[0]).forEach(function (first) {
      if (!first) return;
      var name = rawClassName(first), type = first.constructor;
      if (!name || name === 'Object' || !type) return;
      var group = nodes.map(function (node) {
        return { node: node, comp: multiComponentMatch(node, type, name), name: name, type: type };
      });
      if (group.some(function (e) { return !e.comp || e.comp.node !== e.node || e.comp.isValid === false || !isNodeAlive(e.comp); })) return;
      var card = make('div', 'comp-card'), head = make('div', 'comp-head'), body = make('div', 'comp-body');
      var shortName = name.replace(/^cc\./, '');
      head.appendChild(make('span', 'comp-chevron', '▾'));
      head.appendChild(make('div', 'comp-title', shortName + ' × ' + group.length));
      head.addEventListener('click', function () { card.classList.toggle('collapsed'); });
      card.appendChild(head); card.appendChild(body);
      var keys = new Set(['enabled']);
      if (shortName === 'Label') { keys.add('string'); keys.add('fontSize'); keys.add('lineHeight'); }
      keys.add('color');
      componentProperties(first).forEach(function (prop) { if (prop.editable) keys.add(prop.key); });
      keys.forEach(function (key) {
        var useNode = key === 'color' && !isV3() && /^(Label|Sprite)$/.test(shortName) && group.every(function (e) { return !('color' in e.comp); });
        var targets = group.map(function (e) { return useNode ? e.node : e.comp; });
        var kind = multiComponentKind(targets[0], key);
        if (!kind || !targets.every(function (t) { return multiComponentKind(t, key) === kind; })) return;
        var value = targets[0][key], mixed = targets.some(function (t) { return !sameMultiValue(t[key], value, kind); });
        var row = make('div', 'prop-row'), input = make('input', 'prop-input');
        row.appendChild(make('div', 'prop-key', useNode ? 'color (节点)' : key));
        input.title = key + (mixed ? ' · 混合值' : '');
        function commit(raw) { applyMultiComponent(group, key, kind, raw, useNode); }
        if (kind === 'boolean') {
          input.type = 'checkbox'; input.className = 'prop-check'; input.indeterminate = mixed; input.checked = !mixed && value;
          input.addEventListener('change', function () { commit(input.checked); });
          row.appendChild(input);
        } else {
          input.type = 'text';
          if (kind === 'number') input.inputMode = 'decimal';
          if (mixed) input.placeholder = '混合值';
          input.value = mixed ? '' : kind === 'color' ? hexFromColor(value) : String(value);
          var original = input.value, cancelled = false;
          input.addEventListener('keydown', function (ev) {
            if (ev.isComposing) return;
            if (ev.key === 'Escape') { ev.preventDefault(); cancelled = true; input.value = original; input.blur(); cancelled = false; }
            else if (ev.key === 'Enter') {
              ev.preventDefault();
              if (mixed && kind === 'string' && !input.value) commit('');
              else input.blur();
            }
          });
          input.addEventListener('change', function () { if (!cancelled) commit(input.value); });
          if (kind === 'color') {
            var ctrl = make('div', 'prop-ctrl'), picker = make('input', 'prop-color');
            picker.type = 'color'; picker.value = hexFromColor(value); picker.title = '保留各自透明度';
            picker.addEventListener('change', function () { commit(picker.value); });
            ctrl.appendChild(input); ctrl.appendChild(picker); row.appendChild(ctrl);
          } else row.appendChild(input);
        }
        body.appendChild(row);
      });
      if (!body.firstChild) body.appendChild(make('div', 'prop-empty', '没有共有可写的基础属性'));
      box.appendChild(card); count++;
    });
    setText(state.el.compCount, count + ' 个共有组件');
    if (!count) box.appendChild(make('div', 'prop-empty', '没有可唯一匹配的共有组件'));
  }


  // Marquee and alignment are in CSS pixels. Convert the final shared delta
  // separately for each selected root (different cameras, parents and scales).
  var groupDrag = null;
  function groupBounds(poly, bounds) {
    if (!poly || !poly.every(function (p) { return Number.isFinite(p.x) && Number.isFinite(p.y); })) return bounds;
    var b = bounds || { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    poly.forEach(function (p) {
      b.left = Math.min(b.left, p.x); b.right = Math.max(b.right, p.x);
      b.top = Math.min(b.top, p.y); b.bottom = Math.max(b.bottom, p.y);
    });
    return b;
  }
  function groupContains(b, x, y) {
    return b && x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;
  }
  function groupSelection(info, cameras, ctx) {
    var bounds = null;
    editGroup.forEach(function (n) {
      if (!editLive(n) || isLocked(n)) return;
      var poly = nodeScreenPolygon(n, info, cameras);
      if (!groupBounds(poly)) return;
      bounds = groupBounds(poly, bounds);
      if (ctx && n !== state.selected) drawPolygon(ctx, poly, 'rgba(91,231,208,.06)', '#5be7d0', 1.5);
    });
    return bounds;
  }
  function groupCandidates(d, accept) {
    var r = d.info.rect;
    function visit(n) {
      if (!n || n.active === false || n.activeInHierarchy === false || readField(n, 'opacity') === 0) return;
      if (!d.box && editGroup.has(n)) return; // Never align to a moving descendant.
      if (!isSceneRoot(n) && (!d.box || !isLocked(n)) && nodeHasPickableContent(n)) {
        var poly = nodeScreenPolygon(n, d.info, d.cameras), b = groupBounds(poly);
        if (b && b.left < b.right && b.top < b.bottom && b.right >= r.left && b.bottom >= r.top &&
            b.left <= r.right && b.top <= r.bottom) accept(n, b, poly);
      }
      var children = childrenOf(n);
      for (var i = 0; i < children.length; i++) visit(children[i]);
    }
    visit(getScene());
  }
  function groupDown(event) {
    if (groupDrag || state.dragging) return true;
    var mode = state.mode, x = event.clientX, y = event.clientY;
    if (mode !== 'box' && mode !== 'rect' && !hasAxes(mode)) return false;
    var info = getViewInfo();
    if (!info || !groupContains(info.rect, x, y)) return true;
    var cameras = isV3() ? uiCameras() : null;
    var d = { box: mode === 'box', pointerId: event.pointerId, x: x, y: y, info: info, cameras: cameras,
      scene: getScene(), toggle: event.ctrlKey || event.metaKey, add: event.shiftKey, items: [] };
    if (!d.scene) return true;
    if (!d.box) {
      var primary = isNodeAlive(state.selected) ? nodeScreenPolygon(state.selected, info, cameras) : null;
      d.bounds = groupSelection(info, cameras);
      if (hasAxes(mode) && d.bounds) d.axis = axisHit(axisOrigin(d.bounds, info.rect), {x:x,y:y});
      if (!d.axis && (mode === 'rect' || mode === 'transform') && primary) {
        var knob = mode === 'transform' && gizmoRotateKnob(primary);
        if (nearestGizmoHandle(primary, x, y, 11) || (knob && Math.abs(knob.x - x) <= 11 && Math.abs(knob.y - y) <= 11)) return false;
      }
      if (!d.axis && !(editGroup.size > 1 && groupContains(d.bounds, x, y)) &&
          !(mode !== 'move' && editGroup.has(state.selected) && pointInPolygon(x, y, primary))) {
        var hit = hitTestScene(x, y);
        if (!hit) { setStatus('未命中可渲染节点', 'warn'); return true; }
        if (state.selected !== hit || editGroup.size !== 1) selectFromCanvas(hit);
        d.bounds = groupSelection(info, cameras);
      }
      try {
        editGroup.forEach(function (n) {
          if (!editLive(n) || isLocked(n) || !n.parent) throw Error('选区含离场或锁定节点');
          for (var p = n.parent; p; p = p.parent) if (editGroup.has(p)) return;
          var camera = cameraForNode(n, cameras);
          var start = pointerInParent(n, camera, clientToLogicalScreen(x, y));
          var nx = readField(n, 'x'), ny = readField(n, 'y');
          if (![start.x, start.y, nx, ny].every(Number.isFinite)) throw Error('无法换算父坐标');
          d.items.push({ node: n, parent: n.parent, camera: camera, px: start.x, py: start.y, x: nx, y: ny });
        });
        if (!d.bounds || !d.items.length) throw Error('选区缺少有效边界');
      } catch (e) { setStatus('无法移动选区：请检查 UI 节点、相机和锁定状态', 'warn'); return true; }
    }
    state.canvasHoverNode = null;
    groupDrag = d;
    return true;
  }
  function groupSnap(d, dx, dy) {
    function axes(b) {
      return [[b.left, (b.left + b.right) / 2, b.right], [b.top, (b.top + b.bottom) / 2, b.bottom]];
    }
    if (!d.targets) {
      d.targets = [axes(d.info.rect)];
      groupCandidates(d, function (n, b) { d.targets.push(axes(b)); });
    }
    var delta = [dx, dy];
    axes(d.bounds).forEach(function (edges, axis) {
      if (d.axis && d.axis !== (axis ? 'y' : 'x')) return;
      var best = Infinity, guide;
      d.targets.forEach(function (target) {
        target[axis].forEach(function (line) {
          edges.forEach(function (edge) {
            var diff = line - (edge + delta[axis]);
            if (Math.abs(diff) <= 5 && Math.abs(diff) < Math.abs(best)) { best = diff; guide = line; }
          });
        });
      });
      if (guide != null) { d.guides[axis] = guide; delta[axis] += best; }
    });
    return delta;
  }
  function groupMove(event) {
    var d = groupDrag;
    if (!d) return false;
    if (event.pointerId !== d.pointerId) return true;
    if (d.scene !== getScene()) return cancelGroup();
    var x = event.clientX, y = event.clientY, dx = x - d.x, dy = y - d.y;
    if (d.axis === 'x') dy = 0;
    if (d.axis === 'y') dx = 0;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) <= 2) return true;
    d.moved = true;
    try {
      if (d.box) {
        var r = d.info.rect;
        x = Math.max(r.left, Math.min(r.right, x)); y = Math.max(r.top, Math.min(r.bottom, y));
        d.rect = groupBounds([{ x: d.x, y: d.y }, { x: x, y: y }]);
        if (!d.pool) {
          d.pool = [];
          groupCandidates(d, function (n, b, poly) { d.pool.push({ node: n, bounds: b, poly: poly }); });
        }
        d.inside = d.pool.filter(function (entry) {
          var b = entry.bounds;
          return groupContains(d.rect, b.left, b.top) && groupContains(d.rect, b.right, b.bottom);
        });
      } else {
        d.guides = [];
        var delta = state.snapEnabled && !event.altKey ? groupSnap(d, dx, dy) : [dx, dy];
        d.items.forEach(function (a) {
          if (!editLive(a.node) || isLocked(a.node) || a.node.parent !== a.parent) throw Error('选区已变化');
          var pos = pointerInParent(a.node, a.camera, clientToLogicalScreen(d.x + delta[0], d.y + delta[1]));
          var nx = d.axis === 'y' ? a.x : a.x + (pos.x - a.px);
          var ny = d.axis === 'x' ? a.y : a.y + (pos.y - a.py);
          if (!Number.isFinite(nx) || !Number.isFinite(ny)) throw Error('坐标错误');
          a.touched = true;
          a.node.setPosition(nx, ny, readField(a.node, 'z'));
        });
      }
    } catch (e) { cancelGroup(); setStatus('选区或坐标异常，已取消操作', 'warn'); }
    return true;
  }
  function cancelGroup() {
    var d = groupDrag;
    if (!d) return false;
    groupDrag = null;
    d.items.forEach(function (a) {
      if (!a.touched || !isNodeAlive(a.node)) return;
      try { a.node.setPosition(a.x, a.y, readField(a.node, 'z')); notifyNodeChanged(a.node); }
      catch (e) { setStatus('部分节点无法还原，请检查场景', 'warn'); }
    });
    return true;
  }
  function groupUp(event) {
    var d = groupDrag;
    if (!d) return false;
    groupMove(event);
    if (event.pointerId !== d.pointerId || !groupDrag) return true;
    if (d.box) {
      groupDrag = null;
      var hits = d.moved ? d.inside.map(function (entry) { return entry.node; }) : hitTestCandidates(d.x, d.y).slice(0, 1);
      var next = new Set(d.add || d.toggle ? editGroup : []);
      hits.forEach(function (n) { if (!d.toggle || !next.delete(n)) next.add(n); });
      if (next.size) selectEditSet(Array.from(next)); else clearSelection();
      setStatus('已选 ' + editGroup.size + ' 个节点 · 切换移动工具拖动选区', 'ok');
    } else if (d.moved) {
      try {
        var changes = [];
        d.items.forEach(function (a) {
          ['x', 'y'].forEach(function (key) {
            var value = readField(a.node, key);
            if (a[key] !== value) changes.push({ node: a.node, key: key, old: a[key], next: value });
          });
        });
        if (changes.length && !commitGroupChanges('移动选区', changes, true)) return cancelGroup();
      } catch (e) { cancelGroup(); setStatus('移动未能提交，已取消操作', 'warn'); return true; }
    }
    groupDrag = null;
    return true;
  }
  function drawGroup(ctx) {
    var d = groupDrag;
    if (!d && editGroup.size < 2) return;
    var info = getViewInfo();
    if (!info) return;
    ctx.save();
    function outline(b, fill) {
      if (!b) return;
      ctx.strokeStyle = '#5be7d0'; ctx.lineWidth = 1;
      if (ctx.setLineDash) ctx.setLineDash([5, 3]);
      if (fill) { ctx.fillStyle = 'rgba(91,231,208,.11)'; ctx.fillRect(b.left, b.top, b.right - b.left, b.bottom - b.top); }
      ctx.strokeRect(b.left, b.top, b.right - b.left, b.bottom - b.top);
    }
    var bounds = editGroup.size > 1 ? groupSelection(info, isV3() ? uiCameras() : null, ctx) : null;
    if (bounds) outline(bounds, false);
    if (d && d.rect) {
      d.inside.forEach(function (entry) { drawPolygon(ctx, entry.poly, 'rgba(91,231,208,.12)', '#5be7d0', 1); });
      outline(d.rect, true);
    }
    if (d && d.guides) {
      if (ctx.setLineDash) ctx.setLineDash([]);
      ctx.strokeStyle = '#ff79be'; ctx.lineWidth = 1;
      var r = info.rect;
      d.guides.forEach(function (v, axis) {
        ctx.beginPath(); ctx.moveTo(axis ? r.left : v, axis ? v : r.top);
        ctx.lineTo(axis ? r.right : v, axis ? v : r.bottom); ctx.stroke();
      });
    }
    ctx.restore();
    return bounds;
  }


  function refreshEditing() {
    scheduleSaveWorkspace();
    if (!editPanel || !editPanel.parentNode) { editPanel = null; return; }
    [editStars, editLocks, editGroup].forEach(function (set) {
      set.forEach(function (n) { if (!editLive(n)) set.delete(n); });
    });
    editRecent = editRecent.filter(editLive);
    editPanel.textContent = '';
    var node = state.selected;
    function line() { return editPanel.appendChild(make('div', 'lab-row')); }
    function refreshMarks() { renderTreeWindow(true); refreshEditing(); }
    var row = line();
    row.appendChild(make('strong', '', '已选 ' + editGroup.size));
    labButton(row, '选同级', function () { selectEditSet(childrenOf(node.parent)); }).disabled = !node || !node.parent;
    labButton(row, '选子节点', function () { selectEditSet(childrenOf(node)); }).disabled = !node || !childrenOf(node).length;
    labButton(row, '选搜索结果', function () {
      if (!state.search.trim()) return setStatus('先在节点树搜索名称或组件', 'warn');
      renderTree(true);
      selectEditSet(state.treeRows.filter(function (m) { return m._selfMatch; }).map(function (m) { return m.node; }));
    }).title = '替换为全部直接匹配的节点，不含仅用于展示路径的父级';
    labButton(row, '清空', clearSelection).disabled = !node && !editGroup.size;
    row = line();
    labLine(row, '微移');
    [1,10,50].forEach(function (step) {
      var btn = labButton(row, step + ' px', function () { editStep = step; refreshEditing(); });
      btn.setAttribute('aria-pressed', String(step === editStep));
    });
    [['←','x',-1],['→','x',1],['↑','y',1],['↓','y',-1]].forEach(function (d) {
      var btn = labButton(row, d[0], function () { applyEditBatch(d[1], 'add', d[2]*editStep); });
      btn.disabled = !editGroup.size;
      btn.title = '局部坐标 ' + d[1].toUpperCase() + ' ' + (d[2]>0 ? '+' : '') + d[2]*editStep;
    });
    var precise = editPanel.appendChild(make('details'));
    precise.appendChild(make('summary', '', '精确设值与增量'));
    precise.open = preciseOpen;
    precise.addEventListener('toggle', function () { if (precise.isConnected) preciseOpen = precise.open; });
    row = precise.appendChild(make('div', 'lab-row'));
    function dropdown(label, options, initial, change) {
      var menu = row.appendChild(make('select'));
      menu.setAttribute('aria-label', label);
      options.forEach(function (o) { menu.appendChild(make('option', '', o.label)).value = o.key; });
      menu.value = initial;
      menu.addEventListener('change', function () { change(menu.value); });
    }
    dropdown('批量属性', NODE_FIELDS, editDraft.key, function (v) { editDraft.key = v; input.step = NODE_FIELD_MAP[v].step; input.value = editDraft.value = ''; input.focus(); });
    dropdown('修改方式', [{ key: 'set', label: '设为' }, { key: 'add', label: '增量' }], editDraft.mode, function (v) { editDraft.mode = v; input.select(); });
    var input = row.appendChild(make('input'));
    input.type = 'number'; input.step = NODE_FIELD_MAP[editDraft.key].step;
    input.placeholder = '数值 ↵'; input.style.width = '80px'; input.value = editDraft.value;
    input.addEventListener('input', function () { editDraft.value = input.value; });
    function apply() { applyEditBatch(editDraft.key, editDraft.mode, input.value); }
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.isComposing && !e.repeat) { e.preventDefault(); apply(); input.select(); }
    });
    labButton(row, '批量应用', apply).disabled = !editGroup.size;
    labButton(row, '启用', function () { applyEditBatch('active', 'set', true); }).disabled = !editGroup.size;
    labButton(row, '停用', function () { applyEditBatch('active', 'set', false); }).disabled = !editGroup.size;
    row = line();
    if (editLive(node)) {
      labButton(row, editStars.has(node) ? '取消收藏' : '★ 收藏当前', function () {
        if (!editStars.delete(node)) editStars.add(node);
        refreshMarks();
      }).title = nodePath(node);
    }
    labButton(row, '锁定所选', function () {
      editGroup.forEach(function (n) { editLocks.add(n); });
      clearSelection();
    }).disabled = !editGroup.size;
    labButton(row, (editListOpen ? '收起' : '展开') + '收藏与最近', function () { editListOpen = !editListOpen; refreshEditing(); });
    var snap = labButton(row, '移动吸附', function () {
      state.snapEnabled = !state.snapEnabled;
      snap.setAttribute('aria-pressed', String(state.snapEnabled));
    });
    snap.setAttribute('aria-pressed', String(state.snapEnabled));
    snap.title = '边缘与中心线 · Alt 暂时关闭';
    labLine(row, 'B 框选 · W 移动 · 方向键微移 · 右侧改整组');
    renderArrange(editPanel);
    function list(label, nodes, locked) {
      var r = line();
      labLine(r, label + ' ' + nodes.length);
      nodes.forEach(function (n) {
        var btn = labButton(r, (locked ? '解锁 ' : '') + (n.name || '(unnamed)'), function () {
          if (locked) { editLocks.delete(n); refreshMarks(); }
          else if (editLive(n) && !isLocked(n)) labSelect(n);
          else refreshEditing();
        });
        btn.title = nodePath(n); btn.disabled = !locked && isLocked(n);
        btn.style.cssText += ';max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      });
    }
    if (editLocks.size) list('锁定', Array.from(editLocks), true);
    if (editListOpen) { list('收藏', Array.from(editStars)); list('最近访问', editRecent); }
  }
  function renderEditing(box) {
    editPanel = box.appendChild(make('div', 'lab-card'));
    refreshEditing();
  }

  /* Read-only UI input probes. Never dispatch an event or force Widget alignment. */
  var diagnosis = { point: null, areas: [], next: 0, touch: true, widget: true };
  function resetDiagnosis() {
    diagnosis.point = null;
    diagnosis.areas = [];
    diagnosis.next = 0;
  }

  function diagnosisEnabled(comp) {
    return comp && comp.enabled !== false && comp.enabledInHierarchy !== false;
  }

  function diagnosisInput(node) {
    var proc = node._eventProcessor || node.eventProcessor;
    var listener = node._touchListener;
    var capture = (proc && proc.capturingTarget) || (proc && proc._capturingTarget) || node._capturingListeners;
    var bubble = (proc && proc.bubblingTarget) || (proc && proc._bubblingTarget) || node._bubblingListeners;
    var reasons = [], events = [], block = false, control = false, alphaZero = false;
    var paused = !!(node._eventPaused === true || node._isSystemEventPaused === true ||
      (proc && (proc.isEnabled === false || proc.enabled === false || proc._isEnabled === false)) ||
      (listener && (listener._paused === true || listener._isEnabled === false)));
    try {
      if (listener && typeof listener.isPaused === 'function' && listener.isPaused()) paused = true;
    } catch (e) {}
    function has(target, type) {
      try {
        if (!target) return false;
        if (typeof target.hasEventListener === 'function') return target.hasEventListener(type);
        if (typeof target.hasEventListenerByType === 'function') return target.hasEventListenerByType(type);
        return typeof target.has === 'function' && target.has(type);
      } catch (e) { return false; }
    }
    ['start', 'move', 'end', 'cancel'].forEach(function (part) {
      var type = 'touch-' + part, cap = has(capture, type), bub = has(bubble, type);
      if (cap || bub || has(node, type)) events.push(part + (cap ? '捕' : '') + (bub ? '冒' : ''));
    });
    if (events.length) reasons.push('触摸监听 ' + events.join('/'));
    else if (listener || (proc && proc.shouldHandleEventTouch === true)) reasons.push('触摸处理器');
    componentsOf(node).forEach(function (comp) {
      if (!comp) return;
      var name = className(comp), enabled = diagnosisEnabled(comp);
      if (enabled && /^(Sprite|Label|RichText|Graphics|Skeleton|ArmatureDisplay)$/.test(name) && comp.color && comp.color.a === 0) alphaZero = true;
      if (name !== 'BlockInputEvents' && !/^(Button|Toggle|Slider|ScrollView|PageView|EditBox|Scrollbar)$/.test(name)) return;
      reasons.push(name + (!enabled ? ' 已禁用' : comp.interactable === false ? ' 不可交互' : ''));
      if (enabled && name === 'BlockInputEvents') block = true;
      else if (enabled && comp.interactable !== false) control = true;
    });
    if (paused) reasons.push('事件暂停/处理器禁用');
    if (listener) {
      var swallow = listener.swallowTouches;
      try { if (typeof listener.isSwallowTouches === 'function') swallow = listener.isSwallowTouches(); } catch (e) {}
      if (typeof swallow === 'boolean') reasons.push(swallow ? '吞触开启' : '吞触关闭');
    }
    return { reasons: reasons, block: block, paused: paused, alphaZero: alphaZero,
      candidate: !!(block || control || listener || events.length || (proc && proc.shouldHandleEventTouch === true)) };
  }

  // Ascending camera depth is normally rendered back-to-front. The hierarchy
  // is a fallback, not a replica of the engine's private dispatcher ordering.
  function scanDiagnosis(point) {
    var root = getScene(), info = getViewInfo(), cameras = isV3() ? uiCameras() : null;
    var results = [], areas = [], missed = 0;
    function visit(node, opacity) {
      try { inspectBranch(node, opacity); } catch (e) { missed++; }
    }
    function inspectBranch(node, opacity) {
      if (!node || node.active === false || node.activeInHierarchy === false) return;
      var alpha = isV3() ? componentOf(node, 'UIOpacity') : null;
      var value = isV3() ? (diagnosisEnabled(alpha) ? alpha.opacity : null) : node.opacity;
      if (typeof value === 'number') opacity *= value / 255;
      var children = childrenOf(node);
      for (var i = children.length - 1; i >= 0; i--) visit(children[i], opacity);
      if (node === root) return;
      var input = diagnosisInput(node);
      if (!input.candidate && !point) return;
      var poly = nodeScreenPolygon(node, info, cameras);
      if (!poly) { if (input.candidate) missed++; return; }
      var transparent = opacity <= 0 || input.alphaZero || (!isV3() && node.color && node.color.a === 0);
      var color = input.paused ? '#99a6b8' : input.block ? '#ff8585' : transparent ? '#ffc174' : '#5be7d0';
      if (input.candidate) areas.push({ poly: poly, color: color, dashed: input.paused || transparent });
      if (!point || !pointInPolygon(point.x, point.y, poly)) return;
      if (!input.candidate && !input.reasons.length && !nodeHasPickableContent(node)) return;
      var cam = cameraForNode(node, cameras);
      var priority = cam && (isV3() ? cam.priority : cam.depth) || 0;
      if (!input.candidate) input.reasons.push('未检出触摸监听');
      if (opacity < 1) input.reasons.push((opacity === 0 ? '完全透明' : '累计不透明度 ' + formatNumber(opacity * 100) + '%'));
      if (transparent && opacity > 0) input.reasons.push('颜色 alpha=0');
      var clipped = false;
      for (var parent = node.parent; parent && parent !== root; parent = parent.parent) {
        var mask = componentOf(parent, 'Mask');
        if (!diagnosisEnabled(mask)) continue;
        var bounds = nodeScreenPolygon(parent, info, cameras);
        var inside = bounds && pointInPolygon(point.x, point.y, bounds);
        var types = cc().Mask && cc().Mask.Type;
        var rect = mask.type === 0 || (types && mask.type != null && (mask.type === types.RECT || mask.type === types.GRAPHICS_RECT));
        var inverted = !!mask.inverted;
        var outside = bounds && (inverted ? rect && inside : !inside);
        if (outside) clipped = true;
        input.reasons.push((inverted ? '反向 ' : '') + 'Mask ' + parent.name +
          (outside ? '（预计裁掉）' : !bounds || !rect ? '（非矩形或边界未知，需核实）' : '（预计通过）'));
      }
      results.push({ node: node, order: results.length, priority: priority, input: input, clipped: clipped });
    }
    if (root && info) visit(root, 1);
    diagnosis.areas = areas;
    diagnosis.next = nowMs() + 200;
    results.sort(function (a, b) { return b.priority - a.priority || a.order - b.order; });
    return { hits: results, missed: missed };
  }

  function diagnosisReport(scan) {
    var box = diagnosis.report, point = diagnosis.point;
    if (!box || !point) return;
    box.textContent = '';
    labLine(box, '点击快照 (' + Math.round(point.x) + ', ' + Math.round(point.y) + ') · ' + scan.hits.length + ' 个重叠区域 · 前 → 后');
    if (scan.missed) labLine(box, scan.missed + ' 个节点缺少尺寸、投影或无法读取，未计入');
    var found = false;
    scan.hits.forEach(function (hit, index) {
      var card = make('div', 'lab-card'), input = hit.input;
      box.appendChild(card);
      var label = hit.clipped ? '可能被裁剪' : input.paused ? '暂停' : !input.candidate ? '对照' :
        !found ? '首个可能接收' : '后续候选';
      if (!hit.clipped && !input.paused && input.candidate) found = true;
      labButton(card, (index + 1) + ' · ' + label + ' · ' + hit.node.name, function () {
        if (isNodeAlive(hit.node)) labSelect(hit.node);
      });
      labLine(card, nodePath(hit.node) + ' · 相机 ' + hit.priority);
      var note = labLine(card, input.reasons.join(' · '));
      if (input.block) note.style.color = 'var(--danger)';
      else if (input.paused || hit.clipped) note.style.color = 'var(--warn)';
      if (input.candidate) {
        var chain = [];
        for (var parent = hit.node.parent; parent; parent = parent.parent) {
          var ancestor = diagnosisInput(parent);
          if (ancestor.candidate) chain.unshift(parent.name + ' [' + ancestor.reasons.join(' · ') + ']');
        }
        if (chain.length) labLine(card, '传播路径（捕获顺序，冒泡反向）' + chain.join(' → ') + ' → ' + hit.node.name);
      }
    });
    if (!found) labLine(box, '此处未发现可接收触摸的候选。');
  }

  function diagnoseAt(x, y) {
    diagnosis.point = { x: x, y: y };
    diagnosisReport(scanDiagnosis(diagnosis.point));
  }

  function buildDiagnosisMarkdown() {
    var env = collectEnvironment();
    var lines = [environmentMarkdown(env)];
    lines.push('## 当前状态', '');
    lines.push('- Inspector 模式：' + (state.mode || 'none'));
    lines.push('- 当前选中：' + (state.selected && isNodeAlive(state.selected) ? nodePath(state.selected) : '无'));
    lines.push('- 节点总数：' + state.stats.total + ' · 活跃：' + state.stats.active + ' · 活跃渲染组件：' + state.stats.activeRenderers);
    lines.push('- DrawCall：' + state.stats.drawCalls + '（来源：' + (state.stats.nodeDCSource || '未知') + '）', '');
    lines.push('## 触摸布局诊断', '');
    if (!diagnosis.point) {
      lines.push('尚未在画面上采集诊断点。', '');
    } else {
      var scan = scanDiagnosis(diagnosis.point);
      var p = diagnosis.point;
      lines.push('点击坐标：(' + Math.round(p.x) + ', ' + Math.round(p.y) + ') · ' + scan.hits.length + ' 个重叠区域（按前→后顺序）', '');
      if (scan.missed) lines.push('未能投影或读取的节点：' + scan.missed + ' 个', '');
      var found = false;
      scan.hits.forEach(function (hit, index) {
        var input = hit.input;
        var label = hit.clipped ? '可能被裁剪' : input.paused ? '暂停' : !input.candidate ? '对照' : !found ? '首个可能接收' : '后续候选';
        if (!hit.clipped && !input.paused && input.candidate) found = true;
        lines.push('### ' + (index + 1) + '. ' + label + '：' + (hit.node.name || '未命名节点'));
        lines.push('- 路径：' + nodePath(hit.node));
        lines.push('- 相机优先级：' + hit.priority);
        lines.push('- 判定：' + (input.reasons && input.reasons.length ? input.reasons.join(' · ') : '—'));
        var chain = [];
        for (var parent = hit.node.parent; parent; parent = parent.parent) {
          var ancestor = diagnosisInput(parent);
          if (ancestor.candidate) chain.push(parent.name + ' [' + (ancestor.reasons || []).join(' · ') + ']');
        }
        if (chain.length) lines.push('- 传播链：' + chain.join(' → ') + ' → ' + hit.node.name);
        lines.push('');
      });
      if (!found) lines.push('此处未发现可接收触摸的候选。', '');
    }
    lines.push('> 说明：以上触摸结论按相机优先级与逆层级估算，并非事件回放；私有监听、动态停止传播等需在运行中验证。', '');
    return lines.join('\n');
  }

  function exportDiagnosisReport() {
    try {
      var md = buildDiagnosisMarkdown();
      var now = new Date();
      var stamp = now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0') + '-' + String(now.getHours()).padStart(2, '0') + String(now.getMinutes()).padStart(2, '0');
      downloadBlob('cc-inspector-report-' + stamp + '.md', md, 'text/markdown;charset=utf-8');
      setStatus(T('诊断报告已导出', 'Diagnostic report exported'), 'ok');
    } catch (e) { setStatus(T('导出诊断报告失败：', 'Failed to export report: ') + ((e && e.message) || e), 'err'); }
  }

  function copyDiagnosisSummary() {
    try {
      var env = collectEnvironment();
      var text = [T('Cocos Runtime Inspector 诊断摘要', 'Cocos Runtime Inspector diagnostic summary'),
        T('版本：', 'Version: ') + env.inspector,
        T('引擎：', 'Engine: ') + env.engine,
        T('场景：', 'Scene: ') + env.scene,
        T('页面：', 'Page: ') + env.url,
        T('节点：', 'Nodes: ') + state.stats.total + T(' · 活跃：', ' · active: ') + state.stats.active + T(' · 活跃渲染组件：', ' · active renderers: ') + state.stats.activeRenderers + T(' · DrawCall：', ' · DrawCall: ') + state.stats.drawCalls];
      if (env.snapshot) text.push(T('DrawCall 来源：', 'DrawCall source: ') + (env.snapshot.nodeDCSource || '未知') + T('，可归属绘制：', ', mapped draws: ') + env.snapshot.mappedDrawCalls);
      if (diagnosis.point) {
        var scan = scanDiagnosis(diagnosis.point);
        text.push(T('触摸诊断点：', 'Touch diagnosis point: ') + '(' + Math.round(diagnosis.point.x) + ', ' + Math.round(diagnosis.point.y) + ') · ' + scan.hits.length + T(' 个重叠区域', ' overlapping regions') + (scan.hits[0] ? T('；最前：', '; front-most: ') + nodePath(scan.hits[0].node) + '（' + (scan.hits[0].input.reasons || []).join(' · ') + '）' : ''));
      }
      copyToClipboard(text.join('\n'), T('已复制诊断摘要', 'Diagnostic summary copied'));
    } catch (e) { setStatus(T('复制诊断摘要失败：', 'Failed to copy summary: ') + ((e && e.message) || e), 'err'); }
  }

  function renderDiagnosis(box) {
    var row = make('div', 'lab-row');
    box.appendChild(row);
    labButton(row, '开启 / 退出点诊', function () { setMode('diagnose'); });
    function toggle(key, label) {
      function text() { return label + (diagnosis[key] ? ' ✓' : ' ×'); }
      var button = labButton(row, text(), function () {
        diagnosis[key] = !diagnosis[key];
        setText(button, text());
        if (state.mode !== 'diagnose') setMode('diagnose');
      });
    }
    toggle('touch', '触摸区域'); toggle('widget', '选中 Widget');
    labLine(box, '开启后点击游戏画面。青：触摸候选 · 红：BlockInputEvents · 橙：透明 · 灰：暂停。透明不等于穿透；框为裁剪前范围。');
    labLine(box, '按相机优先级与逆层级估算，并非事件回放。私有监听、暂停状态可能不可读；自定义命中、吞触和动态停止传播需实测。');
    diagnosis.widgetNote = labLine(box, '紫色标注选中节点的 Widget 对齐目标与配置值。');
    diagnosis.widgetNote.style.color = 'var(--violet)';
    diagnosis.report = make('div');
    box.appendChild(diagnosis.report);
    if (diagnosis.point) diagnosisReport(scanDiagnosis(diagnosis.point));
  }

  // Polygon corners are bottom-left, bottom-right, top-right, top-left.
  function drawDiagnosisWidget(ctx) {
    var node = state.selected, widget = isNodeAlive(node) && componentOf(node, 'Widget');
    if (!widget) { setText(diagnosis.widgetNote, '请选中带 Widget 的节点以查看约束。'); return; }
    var target = widget.target || node.parent;
    var a = nodeScreenPolygon(node), b = nodeScreenPolygon(target), color = '#d7a3ff';
    var title = 'Widget ' + node.name + ' → ' + (target ? target.name : '无目标') + (diagnosisEnabled(widget) ? '' : '（已禁用）');
    if (!a || !b) { setText(diagnosis.widgetNote, title + ' · 缺少可投影的节点或目标尺寸'); return; }
    drawPolygon(ctx, b, null, color, 1.5, [6, 4]);
    var labels = [];
    function guide(key, name, i, j, horizontal) {
      if (!widget['isAlign' + key]) return;
      var value = widget[key[0].toLowerCase() + key.slice(1)];
      var percent = widget['isAbsolute' + key] === false;
      var label = name + ' ' + formatNumber(percent ? value * 100 : value) + (percent ? '%' : '');
      labels.push(label);
      var start = polygonMid(a[i], a[j]), end = polygonMid(b[i], b[j]);
      // Project onto the matching target edge (or center line), even when rotated.
      var dx = b[horizontal ? 3 : 1].x - b[0].x, dy = b[horizontal ? 3 : 1].y - b[0].y;
      var t = ((start.x - end.x) * dx + (start.y - end.y) * dy) / (dx * dx + dy * dy || 1);
      end.x += t * dx; end.y += t * dy;
      drawPolygon(ctx, [start, end], null, color, 2);
      var mid = polygonMid(start, end);
      drawLabelTag(ctx, mid.x + 3, mid.y - (horizontal ? 20 : 0), label, color);
    }
    guide('Left', '左', 0, 3, true); guide('Right', '右', 1, 2, true);
    guide('Top', '上', 2, 3, false); guide('Bottom', '下', 0, 1, false);
    guide('HorizontalCenter', '水平中心', 0, 2, true); guide('VerticalCenter', '垂直中心', 0, 2, false);
    setText(diagnosis.widgetNote, title + ' · ' + (labels.join(' / ') || '无对齐约束') + '（配置值，非屏幕距离）');
  }

  function drawDiagnosis(ctx) {
    if (state.mode !== 'diagnose') return;
    if (diagnosis.touch) {
      if (nowMs() >= diagnosis.next) scanDiagnosis(null);
      diagnosis.areas.forEach(function (area) {
        drawPolygon(ctx, area.poly, area.color + '12', area.color, 1.5, area.dashed ? [5, 3] : null);
      });
    }
    if (diagnosis.widget) {
      try { drawDiagnosisWidget(ctx); } catch (e) { setText(diagnosis.widgetNote, '无法读取当前 Widget'); }
    }
    else setText(diagnosis.widgetNote, 'Widget 标注已关闭');
    var p = diagnosis.point;
    if (p) {
      drawPolygon(ctx, [{ x: p.x - 7, y: p.y }, { x: p.x + 7, y: p.y }], null, '#fff', 2);
      drawPolygon(ctx, [{ x: p.x, y: p.y - 7 }, { x: p.x, y: p.y + 7 }], null, '#fff', 2);
    }
  }

  // Creator 3.x model picking; independent of physics and colliders.
  var rayHover = null, raySelection = null;
  function clearRay() { rayHover = raySelection = null; }

  // Slab test: a parallel ray on a face is valid, as is an origin inside the box.
  function rayBoxDistance(ray, box, near, far) {
    var axes = ['x', 'y', 'z'];
    for (var i = 0; i < 3; i++) {
      var k = axes[i], d = ray.d[k], delta = box.center[k] - ray.o[k], h = box.halfExtents[k];
      if (Math.abs(d) < 1e-10) {
        if (Math.abs(delta) > h) return Infinity;
      } else {
        var a = (delta - h) / d, b = (delta + h) / d;
        near = Math.max(near, Math.min(a, b));
        far = Math.min(far, Math.max(a, b));
        if (far < near) return Infinity;
      }
    }
    return near;
  }

  function rayModels(scene) {
    var models = scene.renderScene && scene.renderScene.models;
    if (models && models.length) return models;
    var c = cc(), list = [];
    if (scene.getComponentsInChildren) {
      try {
        scene.getComponentsInChildren(c.MeshRenderer || 'cc.MeshRenderer').forEach(function (r) {
          if (r.enabledInHierarchy !== false && r.enabled !== false && r.model) list.push(r.model);
        });
      } catch (e) {}
    }
    return list;
  }

  function rayFineDistance(g, ray, model) {
    if (!g.intersect || !g.intersect.rayModel) return null;
    try {
      var subs = model.subModels;
      if (subs && !subs.length) return null;
      for (var i = 0; subs && i < subs.length; i++) {
        var mesh = subs[i].subMesh, data = mesh && mesh.geometricInfo;
        if (!data || !data.positions || !data.positions.length || !data.indices || !data.indices.length) return null;
      }
      var dist = g.intersect.rayModel(ray, model, {
        mode: g.ERaycastMode ? g.ERaycastMode.CLOSEST : 1, distance: Infinity, doubleSided: true
      });
      // Zero means a genuine miss, not a reason to accept the coarse hit.
      return Number.isFinite(dist) ? dist : null;
    } catch (e) { return null; }
  }

  function rayCameraHit(cam, point, size, models) {
    var rect = cam.rect, x = point.x / size.width, y = point.y / size.height;
    if (rect && (x < rect.x || y < rect.y || x > rect.x + rect.width || y > rect.y + rect.height)) return null;
    if (!cam.screenPointToRay) return null;
    var g = cc().geometry || {}, out = g.Ray ? new g.Ray() : { o: uiVec(0, 0), d: uiVec(0, 0) };
    var ray = cam.screenPointToRay(point.x, point.y, out) || out;
    var near = 0, far = Infinity, forward = cam.node && cam.node.forward, pos = cam.node && cam.node.worldPosition;
    if (forward && pos) {
      var cos = ray.d.x * forward.x + ray.d.y * forward.y + ray.d.z * forward.z;
      var offset = (ray.o.x - pos.x) * forward.x + (ray.o.y - pos.y) * forward.y + (ray.o.z - pos.z) * forward.z;
      if (cos > 0) {
        near = Math.max(0, ((cam.near || 0) - offset) / cos);
        far = ((cam.far || Infinity) - offset) / cos;
      }
    }
    var best = null;
    for (var i = 0; i < models.length; i++) {
      var m = models[i], node = m && m.node;
      if (!node || m.enabled === false || node.activeInHierarchy === false || !isNodeAlive(node) ||
          (cam.visibility != null && node.layer != null && !(cam.visibility & node.layer))) continue;
      var bounds = m.worldBounds;
      if (!bounds || !bounds.center || !bounds.halfExtents) continue;
      var d = rayBoxDistance(ray, bounds, near, far);
      if (!Number.isFinite(d) || (best && d >= best.distance) || isLocked(node)) continue;
      var exact = rayFineDistance(g, ray, m);
      if (exact != null) {
        if (exact <= 0 || exact < near || exact > far || (best && exact >= best.distance)) continue;
        d = exact;
      }
      best = { node: node, model: m, camera: cam, distance: d,
        text: node.name + ' · ' + (exact == null ? 'AABB' : '网格') + ' · 距离 ' + d.toFixed(3) +
          ' · ' + (cam.node && cam.node.name || 'Camera') };
    }
    return best;
  }

  function rayAt(x, y, commit) {
    rayHover = null;
    var scene = isV3() && getScene(), info = scene && getViewInfo();
    var msg = '未命中模型';
    if (info && x >= info.rect.left && x <= info.rect.left + info.rect.width && y >= info.rect.top && y <= info.rect.bottom) {
      var point = clientToLogicalScreen(x, y), cams = uiCameras(), models = rayModels(scene);
      if (!cams.length) msg = '没有可用的屏幕相机';
      else if (!models.length) msg = '场景中没有可拾取模型';
      for (var i = 0; i < cams.length && !rayHover; i++) {
        try { rayHover = rayCameraHit(cams[i], point, info.visibleSize, models); } catch (e) { msg = '相机或模型数据不可用'; }
      }
    }
    setText(state.el.modeText, '3D · ' + (rayHover ? rayHover.text : msg));
    updateBannerPosition();
    var node = rayHover && rayHover.node;
    if (commit && node) { raySelection = rayHover; labSelect(node); }
    return node;
  }

  function drawRay(ctx) {
    if (state.mode !== 'ray' || !isV3()) return;
    var info = getViewInfo();
    if (!info) return;
    function outline(hit, color) {
      if (!hit || !isNodeAlive(hit.node) || hit.node.activeInHierarchy === false || isLocked(hit.node)) return;
      var cam = hit.camera, model = hit.model;
      if (!isNodeAlive(cam) || cam.enabledInHierarchy === false || model.enabled === false || !model.worldBounds) return;
      var center = model.worldBounds.center, half = model.worldBounds.halfExtents, pts = [], r = info.rect;
      for (var i = 0; i < 8; i++) {
        var p = cam.worldToScreen(uiVec(center.x + (i & 1 ? half.x : -half.x),
          center.y + (i & 2 ? half.y : -half.y), center.z + (i & 4 ? half.z : -half.z)));
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
        pts.push({ x: r.left + p.x * r.width / info.visibleSize.width, y: r.bottom - p.y * r.height / info.visibleSize.height });
      }
      ctx.save();
      try {
        var v = cam.rect || { x: 0, y: 0, width: 1, height: 1 };
        ctx.beginPath();
        ctx.rect(r.left + v.x * r.width, r.bottom - (v.y + v.height) * r.height, v.width * r.width, v.height * r.height);
        ctx.clip();
        ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.beginPath();
        for (var j = 0; j < 8; j++) {
          for (var bit = 1; bit <= 4; bit *= 2) {
            if (j & bit) continue;
            ctx.moveTo(pts[j].x, pts[j].y); ctx.lineTo(pts[j | bit].x, pts[j | bit].y);
          }
        }
        ctx.stroke();
      } finally { ctx.restore(); }
    }
    try {
      if (raySelection && raySelection.node === state.selected && (!rayHover || rayHover.node !== state.selected)) outline(raySelection, '#ffc174');
      outline(rayHover, '#4adac8');
    } catch (e) { raySelection = rayHover = null; }
  }

  // Performance lab. No timers: take one Batcher2D sample per visible refresh.
  var perfView = null;
  function stopPerf() {
    var p = perfView;
    perfView = null;
    if (!p) return;
    perfRestore(p.batchHooks);
    perfRestore(p.cpuHooks);
  }

  // Shadow inherited methods on this instance only. Never replace accessors,
  // readonly methods or a newer wrapper installed by another inspector.
  function perfHook(list, obj, key, build) {
    try {
      var owner = obj, desc;
      while (owner && !(desc = Object.getOwnPropertyDescriptor(owner, key))) owner = Object.getPrototypeOf(owner);
      if (!desc || !desc.writable || typeof desc.value !== 'function') return false;
      var original = desc.value, own = owner === obj;
      var slot = { invoke: build(original) };
      function wrapped() { return (slot.invoke || original).apply(this, arguments); }
      Object.defineProperty(obj, key, own ? { value: wrapped } : { value: wrapped, configurable: true, writable: true });
      list.push(function () {
        slot.invoke = null;
        var d = Object.getOwnPropertyDescriptor(obj, key);
        if (!d || d.value !== wrapped) return;
        if (own) Object.defineProperty(obj, key, desc);
        else delete obj[key];
      });
      return true;
    } catch (ignored) { return false; }
  }
  function perfRestore(list) {
    while (list.length) { try { list.pop()(); } catch (ignored) {} }
  }

  function perfChart(card, title, color) {
    var label = card.appendChild(make('div', '', title + '  —'));
    label.style.color = 'var(--' + color + ')';
    var ns = 'http://www.w3.org/2000/svg';
    var svg = card.appendChild(document.createElementNS(ns, 'svg'));
    svg.setAttribute('viewBox', '0 0 300 50');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.style.cssText = 'display:block;width:100%;height:50px;margin:4px 0 8px;background:var(--well);border-bottom:1px solid var(--line)';
    var path = svg.appendChild(document.createElementNS(ns, 'path'));
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'var(--' + color + ')');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('stroke-linecap', 'round');
    var values = [];
    return function (value) {
      values.push(Number.isFinite(value) && value >= 0 ? value : null);
      if (values.length > 120) values.shift();
      var nums = values.filter(Number.isFinite), max = Math.max.apply(null, nums);
      var d = '';
      values.forEach(function (v, i) {
        if (v === null) return;
        d += (Number.isFinite(values[i - 1]) ? 'L' : 'M') + (298 - (values.length - i - 1) * 296 / 119).toFixed(1) + ' ' + (48 - 46 * v / (max || 1)).toFixed(1) + 'h0';
      });
      path.setAttribute('d', d);
      setText(label, title + '  ' + formatNumber(values[values.length - 1]) + (nums.length ? '     最低 ' + Math.min.apply(null, nums) + ' · 最高 ' + max : '  暂无数据'));
    };
  }

  function perfRank(box, entries, title, unit, limit) {
    if (!entries.size) return;
    box.appendChild(make('div', 'lab-note', title));
    Array.from(entries).sort(function (a, b) { return b[1] - a[1]; }).slice(0, limit || 6).forEach(function (entry, i) {
      var target = entry[0], value = entry[1];
      var text = (i + 1) + '. ' + (unit === 'ms' ? value.toFixed(2) : value) + ' ' + unit + '   ';
      if (typeof target === 'string') return box.appendChild(make('div', '', text + target));
      var path = nodePath(target);
      var btn = labButton(box, text + path, function () { if (target.isValid !== false) labSelect(target); });
      btn.title = path;
      btn.style.cssText += ';display:block;text-align:left;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    });
  }
  function perfAdd(map, key, value) { map.set(key, (map.get(key) || 0) + value); }
  function perfEachActive(fn) {
    var scene = getScene(), stack = scene ? [scene] : [];
    while (stack.length) {
      var node = stack.pop();
      if (!node || (node !== scene && !node.activeInHierarchy)) continue;
      var comps = componentsOf(node), children = childrenOf(node);
      for (var i = 0; i < comps.length; i++) {
        var comp = comps[i];
        if (comp && comp.enabledInHierarchy && comp.enabled !== false) fn(node, comp);
      }
      for (var j = 0; j < children.length; j++) stack.push(children[j]);
    }
  }
  function perfToggleCpu(p) {
    if (p !== perfView) return;
    perfRestore(p.cpuHooks);
    p.nodes.clear(); p.types.clear(); p.calls = 0;
    p.cpu = !p.cpu;
    if (p.cpu) {
      perfEachActive(function (node, comp) {
        var type = className(comp);
        ['update', 'lateUpdate'].forEach(function (method) {
          perfHook(p.cpuHooks, comp, method, function (original) {
            return function () {
              var start = nowMs();
              try { return original.apply(this, arguments); }
              finally {
                var elapsed = nowMs() - start;
                perfAdd(p.nodes, node, elapsed);
                perfAdd(p.types, type, elapsed);
                p.calls++;
              }
            };
          });
        });
      });
    }
    p.since = nowMs();
    setText(p.toggle, p.cpu ? '停止计时' : '采样脚本耗时');
    perfHotspots(p);
  }
  function perfHotspots(p) {
    var box = p.ranks;
    box.textContent = '';
    if (!p.cpu) {
      perfEachActive(function (node, comp) {
        perfAdd(p.nodes, node, 1);
        perfAdd(p.types, className(comp), 1);
      });
      setText(p.info, '结构热点 · 活跃节点直接挂载的启用组件数，不含子树，不代表耗时。开启计时会临时包装方法，可能影响帧率。');
      if (!p.nodes.size) labLine(box, '暂无启用组件');
    } else {
      var now = nowMs();
      setText(p.info, '已包装 ' + p.cpuHooks.length + ' 个方法 · 最近 ' + Math.round(now - p.since) + ' ms 内调用 ' + p.calls + ' 次。仅计开启时启用实例的 update / lateUpdate 同步累计耗时（含嵌套），不含 GPU。');
      p.since = now;
      if (!p.calls) labLine(box, '未观察到调用 · 可能暂停、调度已缓存或方法不可包装');
    }
    perfRank(box, p.nodes, '节点 · 点击定位', p.cpu ? 'ms' : '个');
    perfRank(box, p.types, '组件类型 · 同类合计', p.cpu ? 'ms' : '个');
    p.nodes.clear(); p.types.clear(); p.calls = 0;
  }

  function perfBatchLength(b) {
    try {
      var batches = b.batches || b._batches;
      if (batches && Number.isSafeInteger(batches.length) && batches.length >= 0) return batches.length;
    } catch (ignored) {}
    return null;
  }
  function perfBindBatch(p, b) {
    perfRestore(p.batchHooks);
    p.batcher = b;
    p.sample = null;
    p.methods = [];
    if (!b || !perfHook(p.batchHooks, b, 'update', function (original) {
      return function () {
        if (p.sample || this !== b) return original.apply(this, arguments);
        var start = perfBatchLength(b);
        var f = p.sample = { busy: true, counts: new Map(), submits: new Map(), leads: new Map(), added: null };
        try {
          var result = original.apply(this, arguments);
          var end = perfBatchLength(b);
          if (start !== null && end !== null && end >= start) f.added = end - start;
          f.busy = false;
          return result;
        } finally { if (f.busy) p.sample = null; }
      };
    })) return;
    ['commitComp', 'commitIA', 'commitModel', 'commitMiddleware', 'commitStaticBatch', 'autoMergeBatches'].forEach(function (name) {
      var merge = name === 'autoMergeBatches';
      if (perfHook(p.batchHooks, b, name, function (original) {
        return function (comp) {
          var f = p.sample;
          if (!f || !f.busy || this !== b) return original.apply(this, arguments);
          var start = merge && perfBatchLength(b);
          var result = original.apply(this, arguments);
          try {
            perfAdd(f.counts, name, 1);
            // A commit may flush the PREVIOUS group. Only count the explicit
            // merge argument when exactly one batch was emitted by that merge.
            var node = comp && comp.node;
            if (node && !merge) perfAdd(f.submits, node, 1);
            if (node && merge && start !== null && perfBatchLength(b) === start + 1) perfAdd(f.leads, node, 1);
          } catch (ignored) {}
          return result;
        };
      })) p.methods.push(name);
    });
  }
  function perfBatches(p, snap) {
    var box = p.batches;
    box.textContent = '';
    if (!isV3()) {
      labLine(box, '2.4 RenderFlow · 最近一帧批次 ' + (snap.dcHookAvailable ? formatNumber(snap.batches) : '—') + ' · Batcher2D 仅适用于 3.x');
      var frame = state.lastFrame;
      if (frame && frame.nodeDCReady && frame.nodeDC) {
        var nodes = new Map();
        frame.nodeDC.forEach(function (ids, node) { nodes.set(node, ids.size); });
        var unit = frame.dcSource === 'device' ? 'DC' : '批次';
        perfRank(box, nodes, '节点直接参与' + unit + '（共享项不可相加）', unit);
      }
      return;
    }
    var b = null;
    try {
      var root = cc().director.root;
      b = root && (root.batcher2D || root._batcher2D);
      if (b && b._nativeObj) b = null;
    } catch (ignored) { b = null; }
    if (p.batcher !== b) perfBindBatch(p, b);
    if (!p.batchHooks.length) return labLine(box, 'Batcher2D 不可用 · 未暴露可包装的 JS update 或使用原生批处理');
    var f = p.sample;
    if (!f || f.busy) return labLine(box, '等待下一次 Batcher2D.update · 暂无有效样本');
    p.sample = null;
    box.appendChild(make('div', '', '新增 UI 批次  ' + formatNumber(f.added) + (f.added === null ? '（批次数组不可读或已重置）' : '')));
    labLine(box, '每个采样周期取一次 update 的批次数组长度增量。调用次数、UI 批次均不等于设备 DrawCall。');
    labLine(box, p.methods.map(function (name) { return name + ' × ' + (f.counts.get(name) || 0); }).join(' · ') || '未暴露可包装的提交方法');
    perfRank(box, f.submits, '节点提交 · commit* 首参关联，含未成批调用', '次', 4);
    perfRank(box, f.leads, '合批代表节点 · 仅 autoMergeBatches 显式首参且新增一批，不代表独占', '批', 4);
    if (!f.leads.size) labLine(box, '本次未观察到可归因的合批');
  }

  function renderPerf(box) {
    stopPerf();
    var p = perfView = { batchHooks: [], cpuHooks: [], nodes: new Map(), types: new Map(), calls: 0, samples: [] };
    function card(title) {
      var el = box.appendChild(make('div', 'lab-card'));
      el.appendChild(make('strong', '', title));
      return el;
    }
    var chart = card('帧历史');
    labLine(chart, '最近 120 个采样点 · 独立纵轴，缺失留空。FPS 为引擎帧计数差 / 实际秒数，DrawCall 为采样时读数。');
    p.fps = perfChart(chart, 'FPS', 'accent');
    p.dc = perfChart(chart, 'DrawCall', 'warn');
    var reportRow = chart.appendChild(make('div', 'lab-row'));
    labButton(reportRow, '导出 JSON', function () {
      downloadBlob('cocos-perf-' + Date.now() + '.json', JSON.stringify({ generatedAt: new Date().toISOString(), engine: getEngineInfo(), info: p.info ? p.info.textContent : '', samples: p.samples }, null, 2), 'application/json;charset=utf-8');
      setStatus('已导出性能报告', 'ok');
    });
    labButton(reportRow, '导出 CSV', function () {
      var lines = ['time,fps,drawCalls,batches'];
      p.samples.forEach(function (s) { lines.push([s.time, s.fps == null ? '' : s.fps, s.drawCalls == null ? '' : s.drawCalls, s.batches == null ? '' : s.batches].join(',')); });
      downloadBlob('cocos-perf-' + Date.now() + '.csv', '\ufeff' + lines.join('\n'), 'text/csv;charset=utf-8');
      setStatus('已导出性能 CSV', 'ok');
    });
    labButton(reportRow, '复制报告', function () {
      var tail = p.samples.slice(-20);
      var text = '# Cocos Runtime Inspector 性能报告\n\n' + getEngineInfo() + '\n\n采样点：' + p.samples.length + '\n\n' + (p.info ? p.info.textContent : '') + '\n\n| 时间 | FPS | DrawCall | 渲染批次 |\n| --- | --- | --- | --- |\n' + tail.map(function (s) { return '| ' + s.time + ' | ' + (s.fps == null ? '—' : s.fps) + ' | ' + (s.drawCalls == null ? '—' : s.drawCalls) + ' | ' + (s.batches == null ? '—' : s.batches) + ' |'; }).join('\n');
      copyToClipboard(text, '已复制性能报告');
    });
    p.batches = card('渲染批次').appendChild(make('div'));
    var hot = card('性能热点 · TOP 6');
    var help = hot.appendChild(make('details'));
    help.appendChild(make('summary', '', '怎么看？组件数量和脚本耗时有什么区别？'));
    labLine(help, '界面反复开关后变慢：对比同一画面的组件数量，检查重复创建或未停用的节点。数量多不一定慢。');
    labLine(help, '动画掉帧：先打开相关界面，再采样并复现。看哪些节点在多个采样窗口内持续靠前，点击定位。ms 是窗口内累计时间，不是单帧时间。');
    labLine(help, '只有 DC 上升：看下方渲染批次。脚本采样不统计 GPU，也不能直接判断合批原因。');
    p.toggle = labButton(hot.appendChild(make('div', 'lab-row')), '采样脚本耗时', function () { perfToggleCpu(p); });
    p.info = labLine(hot, '');
    p.ranks = hot.appendChild(make('div'));
  }
  function updatePerf(snap) {
    var p = perfView;
    if (!p || !snap || snap.error) return;
    var director = cc().director, frames = null, now = nowMs();
    try { frames = director.getTotalFrames(); } catch (ignored) {}
    if (p.time != null && now - p.time < 250) return;
    var fps = Number.isFinite(frames) && Number.isFinite(p.frames) && frames >= p.frames
      ? Math.round(10000 * (frames - p.frames) / (now - p.time)) / 10 : null;
    p.frames = frames; p.time = now;
    if (p.samples) {
      var batchCount = !isV3() && snap.dcHookAvailable ? snap.batches : null;
      p.samples.push({ time: new Date(now).toISOString(), fps: fps, drawCalls: Number.isFinite(snap.drawCalls) ? snap.drawCalls : null, batches: batchCount });
      if (p.samples.length > 120) p.samples.shift();
    }
    p.fps(fps); p.dc(snap.drawCalls);
    var scene = getScene();
    if (p.scene !== scene) {
      p.sample = null;
      if (p.cpu) perfToggleCpu(p);
    }
    p.scene = scene;
    perfBatches(p, snap);
    perfHotspots(p);
  }

  // Read-only snapshot: engine reference counts and scene usage are independent.
  function resourceSizeBytes(text) {
    var m = String(text || '').match(/([\d.]+)\s*(GiB|MiB|KiB|GB|MB|KB|B)/i);
    if (!m) return 0;
    var unit = m[2].toLowerCase(), mul = unit === 'gb' || unit === 'gib' ? 1073741824 : (unit === 'mb' || unit === 'mib' ? 1048576 : (unit === 'kb' || unit === 'kib' ? 1024 : 1));
    return (Number(m[1]) || 0) * mul;
  }
  function renderResources(box) {
    function block(parent, cls) {
      var el = document.createElement('div');
      el.className = cls;
      parent.appendChild(el);
      return el;
    }
    var bar = block(box, 'lab-row'), query = document.createElement('input');
    query.type = 'search';
    query.placeholder = '名称 / UUID / 类型 / 节点路径 / 组件';
    query.style.cssText = 'flex:1;min-width:155px';
    bar.appendChild(query);
    labButton(bar, '重新扫描', scan);
    var sortSel = document.createElement('select');
    sortSel.innerHTML = '<option value="default">默认顺序</option><option value="type">按类型</option><option value="name">按名称</option><option value="size">按大小 ↓</option><option value="ref">按 refCount ↓</option><option value="direct">按直接引用 ↓</option><option value="used">按使用节点 ↓</option>';
    sortSel.title = '资源排序方式'; sortSel.style.cssText = 'max-width:120px';
    var filterSel = document.createElement('select');
    filterSel.innerHTML = '<option value="all">全部资源</option><option value="unused">仅未引用</option><option value="large">仅大资源 ≥1MB</option>';
    filterSel.title = '资源筛选'; filterSel.style.cssText = 'max-width:130px';
    bar.appendChild(sortSel); bar.appendChild(filterSel);
    var reportBar = block(box, 'lab-row');
    labButton(reportBar, '导出 JSON', function () {
      if (!ready) return setStatus('资源仍在扫描，请稍候', 'warn');
      var listRows = matches || [];
      var data = { generatedAt: new Date().toISOString(), engine: getEngineInfo(), summary: summary, keyword: keyword, filter: filterSel.value, sort: sortSel.value,
        resources: listRows.map(function (r) { return { type: r.type, name: r.name, uuid: r.uuid, size: r.size, sizeBytes: r.sizeBytes, refCount: r.ref, directRefs: r.direct, indirectRefs: r.refs.length - r.direct, references: r.refs.map(function (x) { return { path: x.text, indirect: !!x.indirect }; }) }; }) };
      downloadBlob('cocos-resources-' + Date.now() + '.json', JSON.stringify(data, null, 2), 'application/json;charset=utf-8');
      setStatus('已导出资源报告（' + listRows.length + ' 项）', 'ok');
    });
    labButton(reportBar, '导出 CSV', function () {
      if (!ready) return setStatus('资源仍在扫描，请稍候', 'warn');
      var listRows = matches || [];
      var q = function (v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; };
      var lines = ['type,name,uuid,size,sizeBytes,refCount,directRefs,indirectRefs,usedBy'];
      listRows.forEach(function (r) { lines.push([q(r.type), q(r.name), q(r.uuid), q(r.size), r.sizeBytes || 0, r.ref, r.direct, r.refs.length - r.direct, q(r.refs.slice(0, 5).map(function (x) { return x.text; }).join(' | '))].join(',')); });
      downloadBlob('cocos-resources-' + Date.now() + '.csv', '\ufeff' + lines.join('\n'), 'text/csv;charset=utf-8');
      setStatus('已导出资源 CSV（' + listRows.length + ' 项）', 'ok');
    });
    labButton(reportBar, '复制报告', function () {
      if (!ready) return setStatus('资源仍在扫描，请稍候', 'warn');
      var listRows = matches || [];
      var text = '# Cocos Runtime Inspector 资源报告\n\n' + getEngineInfo() + '\n\n' + summary + '\n匹配：' + listRows.length + '\n\n| 类型 | 名称 | UUID | 大小 | refCount | 直接引用 | 间接引用 |\n| --- | --- | --- | --- | --- | --- | --- |\n' + listRows.slice(0, 80).map(function (r) { return '| ' + r.type + ' | ' + r.name + ' | ' + r.uuid + ' | ' + r.size + ' | ' + r.ref + ' | ' + r.direct + ' | ' + (r.refs.length - r.direct) + ' |'; }).join('\n') + (listRows.length > 80 ? '\n\n仅展示前 80 项，完整内容请导出 JSON/CSV。' : '');
      copyToClipboard(text, '已复制资源报告');
    });
    var status = labLine(box, ''), list = block(box, '');
    labLine(box, 'refCount 是引擎计数，不等于场景引用。仅查组件自身数据字段和一层数组；纹理间接使用按帧关联推断。未命中不代表可释放。').className = 'lab-note';
    labLine(box, '大小仅列可读缓冲区字节或纹理 RGBA8 单层估算，不代表文件大小或实际显存。— 表示未知。').className = 'lab-note';
    box.appendChild(list);
    var timer, rows, summary, ready, page, matches, cursor, keyword;
    function live() { return box.isConnected !== false && box.contains(status); }
    function read(obj, key) { try { return obj && obj[key]; } catch (_) { return undefined; } }
    function sizeOf(asset, type) {
      var data = read(asset, '_nativeAsset') || read(asset, '_data');
      if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return data.byteLength + ' B（缓冲）';
      if (/Texture2D|RenderTexture/.test(type)) {
        var w = read(asset, 'width') || read(asset, '_width'), h = read(asset, 'height') || read(asset, '_height');
        if (w > 0 && h > 0) return w + '×' + h + ' ≈ ' + (w * h / 256).toFixed(1) + ' KiB';
      }
      return '—';
    }
    function* snapshot() {
      var c = cc(), scene = getScene(), cache = c && c.assetManager && c.assetManager.assets;
      var byAsset = new WeakMap(), skipped = 0, nodes = 0, cached = 0, links = 0, limited = false;
      function record(a, key) {
        if (!a || typeof a !== 'object') return;
        var row = byAsset.get(a);
        if (row) return row;
        if (rows.length >= 20000) { limited = true; return; }
        var type = read(a, '__classname__') || className(a), ref = read(a, 'refCount');
        if (!Number.isFinite(ref)) ref = read(a, '_ref');
        var name = read(a, 'name') || read(a, '_name') || '(未命名)';
        var uuid = read(a, '_uuid') || read(a, 'uuid') || key || '';
        var sizeText = sizeOf(a, type);
        row = { title: type + ' · ' + name, type: type, name: name, uuid: String(uuid), size: sizeText, sizeBytes: resourceSizeBytes(sizeText), asset: a,
          ref: Number.isFinite(ref) ? ref : '—', refs: [], direct: 0, frame: /SpriteFrame/.test(type) };
        row.search = (row.title + ' ' + uuid).toLowerCase();
        byAsset.set(a, row);
        rows.push(row);
        return row;
      }
      // Creator Cache uses an object or Map internally. Prefer incremental iteration.
      var store = cache && (cache._map || cache);
      if (store instanceof Map) {
        for (var pair of store) { record(pair[1], pair[0]); yield; if (limited) break; }
      } else if (store && store === cache && typeof cache.forEach === 'function') {
        var entries = [];
        cache.forEach(function (a, key) {
          if (entries.length < 20000) entries.push([a, key]);
          else limited = true;
        });
        for (var entry of entries) { record(entry[0], entry[1]); yield; }
      } else if (store) {
        for (var id in store) {
          if (Object.prototype.hasOwnProperty.call(store, id)) record(store[id], id);
          yield;
          if (limited) break;
        }
      }
      cached = rows.length;
      function link(a, node, path, indirect) {
        if (!a || typeof a !== 'object') return;
        if (!byAsset.has(a) && !(typeof c.Asset === 'function' && a instanceof c.Asset)) {
          var idField = Object.getOwnPropertyDescriptor(a, '_uuid');
          var countField = Object.getOwnPropertyDescriptor(a, '_ref') || Object.getOwnPropertyDescriptor(a, 'refCount');
          if (!idField || !idField.value || !countField || !Number.isFinite(countField.value)) return;
        }
        var row = record(a);
        if (!row) return;
        if (links >= 50000) { limited = true; return; }
        row.refs.push({ node: node, text: path, search: path.toLowerCase(), indirect: indirect });
        links++;
        if (indirect) return;
        row.direct++;
        if (row.frame) {
          var texture = read(a, '_texture') || read(a, 'texture');
          if (!texture && typeof a.getTexture === 'function') texture = a.getTexture();
          if (texture) link(texture, node, path + ' → ' + row.title, true);
        }
      }
      var stack = scene ? [{ node: scene, prefix: '' }] : [], seen = new WeakSet();
      while (stack.length) {
        yield;
        if (nodes >= 20000 || links >= 50000) { limited = true; break; }
        var item = stack.pop(), node = item.node;
        if (!isNodeAlive(node) || seen.has(node)) continue;
        seen.add(node);
        nodes++;
        var path = item.prefix + (node.name || '(未命名)'), children = childrenOf(node), comps = componentsOf(node);
        for (var j = children.length - 1; j >= 0; j--) {
          if (stack.length >= 20000) { limited = true; break; }
          stack.push({ node: children[j], prefix: path.slice(-512) + '/' });
          yield;
        }
        for (var i = 0; i < comps.length; i++) {
          yield;
          var comp = comps[i];
          if (!comp) continue;
          var label = path + ' · ' + className(comp) + '[' + i + '].';
          for (var field in comp) {
            yield;
            if (field === 'node' || field === '_node') continue;
            try {
              var desc = Object.getOwnPropertyDescriptor(comp, field);
              if (!desc || !('value' in desc)) continue;
              var value = desc.value;
              if (!Array.isArray(value)) link(value, node, label + field, false);
              else {
                if (value.length > 1024) limited = true;
                for (var k = 0; k < Math.min(1024, value.length); k++) {
                  yield;
                  var slot = Object.getOwnPropertyDescriptor(value, k);
                  if (slot) link(slot.value, node, label + field + '[' + k + ']', false);
                }
              }
            } catch (_) { skipped++; }
          }
        }
      }
      summary = (cache ? '缓存 ' + cached : '缓存不可用') + ' · ' + (scene ? nodes + ' 节点' : '无场景') + ' · 共 ' + rows.length + ' 资源' +
        (limited ? ' · 已达扫描上限，结果不完整' : '') + (skipped ? ' · 跳过 ' + skipped + ' 项' : '');
    }
    function show() {
      list.textContent = '';
      status.textContent = summary + ' · 匹配 ' + matches.length;
      var nav = block(list, 'lab-row');
      if (page) labButton(nav, '上一页', function () { page--; show(); });
      labLine(nav, (page + 1) + ' / ' + Math.max(1, Math.ceil(matches.length / 20)));
      if ((page + 1) * 20 < matches.length) labButton(nav, '下一页', function () { page++; show(); });
      matches.slice(page * 20, page * 20 + 20).forEach(function (row) {
        var card = block(list, 'lab-card');
        card.style.overflowWrap = 'anywhere';
        labLine(card, row.title);
        if (row.uuid) labLine(card, row.uuid).className = 'lab-note';
        labLine(card, '大小 ' + row.size + ' · refCount ' + row.ref + ' · 直接 ' + row.direct + ' · 推断 ' + (row.refs.length - row.direct));
        var actions = block(card, 'lab-row');
        if (row.frame && isSpriteFrame(row.asset)) labButton(actions, '预览原图', function () {
          if (!state.el || !state.el.assetModal) return setStatus('当前环境不支持图片预览', 'warn');
          openSpritePreview(row.asset);
        });
        if (row.uuid) labButton(actions, '复制 UUID', function () { copyToClipboard(row.uuid, '已复制资源 UUID'); });
        if (row.refs.length) labButton(actions, '定位首个使用节点', function () {
          var first = row.refs[0], root = first.node;
          for (var depth = 0; root && root.parent && depth < 20000; depth++) root = root.parent;
          if (root === getScene() && isNodeAlive(first.node)) labSelect(first.node);
          else setStatus('节点已失效，请重新扫描', 'warn');
        });
        if (!row.refs.length) return;
        var detail = block(card, ''), start = 0;
        function expand() {
          detail.textContent = '';
          var refs = keyword && !row.search.includes(keyword) ? row.refs.filter(function (ref) { return ref.search.includes(keyword); }) : row.refs;
          labButton(detail, '收起', collapse);
          if (start) labButton(detail, '前 10 条', function () { start -= 10; expand(); });
          if (start + 10 < refs.length) labButton(detail, '后 10 条', function () { start += 10; expand(); });
          refs.slice(start, start + 10).forEach(function (ref) {
            var line = block(detail, 'lab-row');
            labButton(line, '定位', function () {
              var root = ref.node;
              for (var depth = 0; root && root.parent && depth < 20000; depth++) root = root.parent;
              if (root === getScene() && isNodeAlive(ref.node)) labSelect(ref.node);
              else status.textContent = '节点已失效，请重新扫描';
            });
            labLine(line, (ref.indirect ? '推断 · ' : '直接 · ') + ref.text).className = 'lab-note';
          });
        }
        function collapse() { detail.textContent = ''; start = 0; labButton(detail, '查看引用', expand); }
        collapse();
      });
    }
    function filter(inputEvent) {
      if (!ready) return;
      clearTimeout(timer);
      list.textContent = '';
      keyword = query.value.trim().toLowerCase();
      var filterMode = filterSel.value;
      page = cursor = 0;
      matches = [];
      timer = setTimeout(function step() {
        if (!live()) return;
        var end = nowMs() + 4;
        while (cursor < rows.length && nowMs() < end) {
          var row = rows[cursor++];
          var hit = row.search.includes(keyword) || row.refs.some(function (r) { return r.search.includes(keyword); });
          if (filterMode === 'unused' && row.refs.length) hit = false;
          if (filterMode === 'large' && (row.sizeBytes || 0) < 1048576) hit = false;
          if (hit) matches.push(row);
        }
        if (cursor < rows.length) timer = setTimeout(step, 8);
        else { sortMatches(); show(); }
      }, inputEvent ? 100 : 0);
    }
    function sortMatches() {
      var mode = sortSel.value;
      if (mode === 'default') return;
      matches.sort(function (a, b) {
        if (mode === 'type') return String(a.type).localeCompare(String(b.type)) || String(a.name).localeCompare(String(b.name));
        if (mode === 'name') return String(a.name).localeCompare(String(b.name));
        if (mode === 'size') return (b.sizeBytes || 0) - (a.sizeBytes || 0);
        if (mode === 'ref') return (Number(b.ref) || 0) - (Number(a.ref) || 0);
        if (mode === 'direct') return (b.direct || 0) - (a.direct || 0);
        if (mode === 'used') return (b.refs.length || 0) - (a.refs.length || 0);
        return 0;
      });
    }
    function scan() {
      clearTimeout(timer);
      ready = false;
      rows = []; matches = [];
      list.textContent = '';
      var work = snapshot();
      status.textContent = '扫描中…';
      timer = setTimeout(function step() {
        if (!live()) return;
        var end = nowMs() + 4;
        try {
          do {
            if (work.next().done) {
              ready = true;
              state.resourceCache = { scene: getScene(), rows: rows, summary: summary, at: nowMs() };
              filter();
              return;
            }
          } while (nowMs() < end);
          status.textContent = '扫描中… ' + rows.length + ' 资源';
          timer = setTimeout(step, 8);
        } catch (e) { status.textContent = '扫描失败：' + e.message; }
      }, 0);
    }
    query.addEventListener('input', filter);
    sortSel.addEventListener('change', function () { filter(); });
    filterSel.addEventListener('change', function () { filter(); });
    var cachedScan = state.resourceCache && state.resourceCache.scene === getScene() && state.resourceCache.rows ? state.resourceCache : null;
    if (cachedScan) {
      rows = cachedScan.rows;
      summary = cachedScan.summary;
      ready = true;
      filter();
    } else scan();
  }

  var labPages = {
    '': ['场景'], edit: ['编辑', renderEditing], diagnose: ['触摸布局', renderDiagnosis],
    perf: ['性能', renderPerf], resources: ['资源', renderResources]
  };
  function initLab(q) {
    var el = state.el;
    el.labBody = q('#labBody'); el.labNav = q('#labNav');
    el.stepBtn = make('button', 'op-btn', '单帧');
    el.stepBtn.type = 'button'; el.stepBtn.hidden = true;
    el.stepBtn.addEventListener('click', stepFrame);
    el.pauseBtn.after(el.stepBtn);
    q('#exportBtn').addEventListener('click', downloadHistory);
    var icons = {
      '':'M2 2h4v4H2zM4 6v7h6M4 9h6M10 7h4v3h-4zM10 12h4v3h-4z',
      edit:'M2 11 11 2l3 3-9 9H2zM9 4l3 3',
      diagnose:'M2 6V2h4M10 2h4v4M2 10v4h4M6 6l8 3-3 1 3 3-1 1-3-3-1 3z',
      perf:'M1 9h3l2-6 3 10 2-6 1 2h3',
      resources:'M1 4h5l2 2h7l-1 7H1zM1 7h13'
    };
    Object.keys(labPages).forEach(function (page) {
      var btn = labButton(el.labNav, labPages[page][0], function () { openLab(page === state.labPage ? '' : page); });
      btn.insertAdjacentHTML('afterbegin','<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"><path d="'+icons[page]+'"/></svg>');
      btn.dataset.page = page;
      btn.setAttribute('aria-pressed', String(!page));
    });
    state.labPage = '';
  }
  function openLab(page) {
    var el = state.el, body = el.labBody;
    if (state.mode) setMode(null);
    if (state.labPage === 'perf') stopPerf();
    if (state.labPage === 'diagnose') { resetDiagnosis(); diagnosis.report = diagnosis.widgetNote = null; }
    editPanel = null;
    state.labPage = page;
    Array.from(el.labNav.children).forEach(function (btn) {
      btn.setAttribute('aria-pressed', String(page === btn.dataset.page));
    });
    body.textContent = ''; body.hidden = !page;
    var full = page === 'perf' || page === 'resources';
    body.classList.toggle('full', full);
    el.panel.classList.toggle('lab-full', full);
    if (page) labPages[page][1](body);
    if (page === 'perf' && rendererReady()) updatePerf(snapshot());
    if (!full) renderTreeWindow(true);
  }

  function reportValue(value, depth) {
    if (value == null || typeof value !== 'object') return value;
    if (depth > 10) return '[深度超限]';
    if (Array.isArray(value)) return value.map(function (v) { return reportValue(v, (depth || 0) + 1); });
    return structuredKind(value) ? structuredSnapshot(value) : '[对象引用]';
  }
  function hierarchyExport(h) { return Object.assign({}, h, { parent: nodePath(h.parent) }); }
  function exportHistory() {
    var report = api.getHistory();
    report.engine = getEngineInfo(); report.inspector = VERSION;
    report.entries.forEach(function (item, i) {
      item.applied = i < report.index;
      item.change = state.history[i].change;
    });
    return JSON.parse(JSON.stringify(report));
  }
  function downloadHistory() {
    try {
      var json = JSON.stringify(exportHistory(), null, 2);
      var link = make('a'); link.download = 'cocos-edits-' + Date.now() + '.json';
      link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      setTimeout(function () { URL.revokeObjectURL(link.href); }, 10000);
      link.click();
    } catch (e) { setStatus('导出失败：' + e.message, 'err'); }
  }
  function stepFrame() {
    var c = cc(), d = c && c.director, game = c && c.game;
    if (!state.pausedByInspector || !d || state.stepping) return false;
    // 2.4 resume() resets _lastUpdate to performance.now(); immediately calling
    // game.step() would give animations almost zero time to advance.
    var step = !modern && typeof d.mainLoop === 'function' ? function () {
      d.mainLoop((Number.isFinite(d._lastUpdate) ? d._lastUpdate : nowMs()) + 1000 / 60);
    } : modern && typeof d.tick === 'function' ? function () { d.tick(1 / 60); } :
      game && typeof game.step === 'function' ? function () { game.step(); } : null;
    if (!step) { setStatus('引擎未提供可用单帧接口', 'warn'); return false; }
    state.stepping = true;
    try {
      try { d.resume(); step(); } finally { if (state.pausedByInspector) d.pause(); }
      tick(); setStatus('已推进一帧', 'ok'); return true;
    } catch (e) { setStatus('单帧执行失败：' + e.message, 'err'); return false; }
    finally { state.stepping = false; }
  }

  function updatePauseUi() {
    if (!state.el || !state.el.pauseBtn) return;
    var paused = !!state.pausedByInspector;
    state.el.pauseBtn.textContent = paused ? '▶ 继续游戏' : '⏸ 暂停游戏';
    state.el.pauseBtn.classList.toggle('warn', paused);
    if (state.el.stepBtn) state.el.stepBtn.hidden = !paused;
    state.el.pauseBtn.title = paused ? 'Cocos director 已由检视器暂停，点击恢复' : '暂停 Cocos director 方便检查/修改节点';
  }

  function togglePauseGame() {
    var c = cc();
    var d = c && c.director;
    if (!d || typeof d.pause !== 'function' || typeof d.resume !== 'function') {
      setStatus('当前引擎没有 director.pause/resume', 'warn');
      return;
    }
    try {
      if (state.pausedByInspector) {
        if (typeof d.resume === 'function') d.resume();
        state.pausedByInspector = false;
        setStatus('已继续游戏', 'ok');
      } else {
        if (typeof d.isPaused === 'function' && d.isPaused()) {
          state.pausedByInspector = false;
          setStatus('游戏当前已被其它逻辑暂停，本次未接管', 'warn');
          updatePauseUi();
          return;
        }
        d.pause();
        state.pausedByInspector = true;
        setStatus('已暂停游戏，点击“继续游戏”恢复', 'ok');
      }
    } catch (e) {
      setStatus('暂停/继续失败：' + ((e && e.message) || e), 'err');
    }
    updatePauseUi();
  }

  function tick() {
    if (!state.visible) return;
    if (!rendererReady()) {
      if (state.el && state.el.brandSub) setText(state.el.brandSub, '等待引擎 · 可用 CCStats.bindEngine(cc) 绑定');
      if (state.el && state.el.tree && !state.treeModel) renderTree(false);
      return;
    }
    var scene = getScene();
    if (scene !== state.labScene) {
      state.labScene = scene;
      if (state.selected && !editLive(state.selected)) clearSelection();
      editSceneChanged();
      if (state.labPage) openLab(state.labPage);
    }
    var snap = snapshot();
    state.lastSnapshot = snap;
    updateOverlay(snap);
    if (state.labPage === 'perf') updatePerf(snap);
    if (state.selected && !isNodeAlive(state.selected)) {
      state.selected = null;
      noteSelection(null);
      if (state.mode) setMode(null);
      if (state.el) { state.el.empty.hidden = false; state.el.detail.hidden = true; }
      state.treeSig = '';
    }
    if (editGroup.size > 1 && Array.from(editGroup).some(function (n) { return !editLive(n); })) {
      var remaining = Array.from(editGroup).filter(editLive);
      if (remaining.length) selectEditSet(remaining); else clearSelection();
    }
    if (state.selected) syncDetailValues();
    var now = nowMs();
    if (now - state.lastDiffSync > 1000) {
      state.lastDiffSync = now;
      recomputeDiff();
    }
    if (!state.treeModel || now - state.lastTreeSync > 1500) {
      state.lastTreeSync = now;
      if (state.visible && !groupDrag && !state.dragging && !state.treeDrag) renderTree(false);
    }
  }

  function show() {
    state.visible = true;
    if (state.host) state.host.style.display = '';
    syncGameShift();
    startHighlightLoop();
    tick();
  }

  function hide() {
    if (state.el.help && state.el.help.open) toggleHelp();
    cancelPickHold(); cancelGroup(); cancelFieldDrag();
    if (state.labPage) openLab('');
    if (state.pausedByInspector) togglePauseGame();
    if (state.spritePreview) closeSpritePreview();
    if (state.mode) setMode(null);
    state.visible = false;
    syncGameShift();
    stopHighlightLoop();
    if (state.host) state.host.style.display = 'none';
  }

  function toggle() {
    if (state.visible) hide(); else show();
  }

  function doRefresh() {
    tick();
    state.treeSig = '';
    renderTree(true);
    renderDetail(true);
  }

  function destroy() {
    stopPerf();
    editSceneChanged();
    if (state.intervalId) clearInterval(state.intervalId);
    state.intervalId = null;
    if (state.hookRetryId) clearInterval(state.hookRetryId);
    state.hookRetryId = null;
    stopHighlightLoop();
    if (state.statusTimer) clearTimeout(state.statusTimer);
    if (state.spritePreview) closeSpritePreview();
    state.spritePreview = null;
    state.treeDrag = null;
    if (state.mode) setMode(null);
    if (state.pausedByInspector) {
      try { var d = cc() && cc().director; if (d && d.resume) d.resume(); } catch (e) {}
      state.pausedByInspector = false;
    }
    for (var i = 0; i < state.listeners.length; i++) {
      try { state.listeners[i].target.removeEventListener(state.listeners[i].type, state.listeners[i].fn, state.listeners[i].opts); } catch (e) {}
    }
    state.listeners = [];
    removeHooks();
    state.shiftGame = false;
    syncGameShift();
    var shiftStyle = global.document && global.document.getElementById('__ccInspector_shift_style');
    if (shiftStyle && shiftStyle.parentNode) shiftStyle.parentNode.removeChild(shiftStyle);
    if (state.host && state.host.parentNode) state.host.parentNode.removeChild(state.host);
    state.host = null;
    state.root = null;
    state.el = {};
    delete global.__ccRuntimeStats;
    if (global.CCStats === api) delete global.CCStats;
  }

  var api = {
    version: VERSION,
    getEngineInfo: getEngineInfo,
    bindEngine: bindEngine,
    show: show,
    hide: hide,
    toggle: toggle,
    snapshot: snapshot,
    inspect: inspect,
    set: setNode,
    setProperty: setProperty,
    listNodes: listNodes,
    select: function (path) {
      var node = findNode(path);
      if (isLocked(node)) return { error: 'node locked', path: path };
      if (!node) return { error: 'node not found', path: path };
      selectNode(node, true);
      return inspectNode(node);
    },
    pick: function () { setMode('pick'); return state.mode; },
    move: function () { setMode('move'); return state.mode; },
    copyNode: copySelectedNode,
    pasteNode: function (asChild) { return pasteCopiedNode(!!asChild); },
    hasCopiedNode: function () { return !!state.nodeClipboard; },
    cancelMode: function () { setMode(null); },
    clearSelection: clearSelection,
    hitTest: function (clientX, clientY) {
      var hit = hitTestScene(Number(clientX), Number(clientY));
      return hit ? inspectNode(hit) : null;
    },
    refresh: doRefresh,
    undo: undoLast,
    redo: redoLast,
    getHistory: function () {
      return { length: state.history.length, index: state.historyIndex,
        entries: state.history.map(function (e) { return { id: e.id, label: e.label, path: e.targetPath || '', at: e.at }; }) };
    },
    captureBaseline: function () { captureBaseline(false); return getDiffSummary(); },
    deleteBaseline: function () { clearBaseline(false); return null; },
    getDiff: function () { recomputeDiff(); return state.diff; },
    togglePause: togglePauseGame,
    stepFrame: stepFrame,
    exportHistory: exportHistory,
    jumpToHistory: jumpToHistory,
    exportPlan: exportPlanObject,
    applyPlan: function (input) {
      var plan = input;
      if (typeof input === 'string') {
        try { plan = JSON.parse(input); } catch (e) { return { applied: 0, errors: ['JSON 解析失败：' + ((e && e.message) || e)], details: [] }; }
      }
      var check = analyzePlan(plan);
      if (check.errors.length || !check.ready) {
        return { applied: 0, skipped: check.skipped, total: plan && Array.isArray(plan.items) ? plan.items.length : 0, errors: check.errors, details: check.items };
      }
      return applyPlanObject(plan);
    },
    captureSnapshot: function (name) {
      loadSnapshots();
      var snap = captureSceneSnapshot(name);
      if (!snap) return null;
      state.snapshots.unshift(snap);
      saveSnapshots();
      return snap;
    },
    getSnapshots: function () { loadSnapshots(); return state.snapshots.slice(); },
    compareSnapshots: compareSnapshotData,
    isPausedByInspector: function () { return !!state.pausedByInspector; },
    destroy: destroy
  };
  Object.defineProperty(api, 'visible', { get: function () { return state.visible; }, enumerable: true });
  Object.defineProperty(api, 'mode', { get: function () { return state.mode; }, enumerable: true });
  Object.defineProperty(api, 'selectedPath', { get: function () { return state.selected ? nodePath(state.selected) : null; }, enumerable: true });
  Object.defineProperty(api, 'selectedId', { get: function () { return state.selected ? nodeIdOf(state.selected) : null; }, enumerable: true });
  global.CCStats = api;
  global.__ccRuntimeStats = api;

  buildOverlay();
  installHooks();
  state.intervalId = setInterval(tick, 500);
  state.hookRetryId = setInterval(function () {
    if (!state.visible || modern) return;
    if (!state.patched || !state.dcHookAvailable) installHooks();
  }, 1500);
  show();

})(typeof window !== 'undefined' ? window : this);
