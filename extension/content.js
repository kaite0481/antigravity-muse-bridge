(function () {
  'use strict';

  if (typeof globalThis.__AGY_BRIDGE_TEARDOWN__ === 'function') {
    try {
      globalThis.__AGY_BRIDGE_TEARDOWN__();
    } catch {
      // ignore teardown errors from previous injection
    }
  }

  const P = globalThis.MuseBridgeProtocol;
  const D = globalThis.MuseBridgeDom;
  const C = globalThis.MuseBridgeCleanChat || null;
  if (!P || !D) return;

  const BRIDGE_RUNTIME =
    globalThis.__AGY_BRIDGE_RUNTIME__ ||
    (typeof chrome !== 'undefined' && chrome.runtime ? chrome.runtime : null);
  const BRIDGE_STORAGE =
    globalThis.__AGY_BRIDGE_STORAGE__ ||
    (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local ? chrome.storage.local : null);

  const echoGuard = new P.EchoGuard({ maxHashes: 500 });

  const localState = {
    config: {
      boundSideChat: 'AGY-Bridge',
      strictSideChat: true,
      boundThreadPaths: {},
      forward: {
        quiescenceMs: 4000,
        toolQuiescenceMs: 8000,
        doneSentinel: '[AGY-DONE]'
      },
      reverse: {
        enabled: true,
        allowUserSlashCommand: true,
        allowMuseDelegated: true,
        slashPrefix: '/agy'
      },
      ui: {
        cleanChatMode: true,
        showFloatingPill: true,
        hideResultMessages: true
      }
    },
    bridgeActivity: null,
    selectors: { ...D.DEFAULT_SELECTORS },
    killSwitch: false,
    lastUrl: location.href,
    lastPathname: location.pathname,
    lastSideChatKey: '',
    activeWatcher: null, // { taskId, machine, lastProgressAt }
    lastReportedTabStateJson: '',
    lastForcedTabReportAt: 0,
    lastHeartbeatAt: 0,
    awaitingInitialHydration: true,
    hydrationStartedAt: Date.now(),
    hydrationLastCount: 0,
    hydrationStableSince: 0,
    hydratedItemCount: 0,
    userInteractedSinceLoad: false,
    persistedSeenIds: [],
    persistedSeenSet: new Set(),
    triggerRetryCounts: new Map(),
    pendingTriggerIds: new Set(),
    contextInvalidated: false,
    observer: null,
    tickTimer: null,
    pickerActive: false,
    pickerCleanup: null
  };

  const PERSISTED_SEEN_KEY = 'museBridgeSeenIds';
  const MAX_PERSISTED_SEEN = 800;

  function handleRuntimeError(err) {
    const msg = err?.message || String(err || '');
    if (msg.includes('Extension context invalidated')) {
      localState.contextInvalidated = true;
      stopObservers();
    }
    return msg;
  }

  function safeRuntimeSendMessage(message) {
    if (localState.contextInvalidated || !BRIDGE_RUNTIME || typeof BRIDGE_RUNTIME.sendMessage !== 'function') {
      return Promise.resolve({ ok: false, error: 'Extension context invalidated', fatal: true });
    }
    try {
      return Promise.resolve(BRIDGE_RUNTIME.sendMessage(message)).then(
        (res) => res || { ok: true },
        (err) => {
          const errMsg = handleRuntimeError(err);
          return { ok: false, error: errMsg, fatal: localState.contextInvalidated };
        }
      );
    } catch (err) {
      const errMsg = handleRuntimeError(err);
      return Promise.resolve({ ok: false, error: errMsg, fatal: localState.contextInvalidated });
    }
  }

  function reapplyPersistedSeenIds() {
    for (const id of localState.persistedSeenIds) {
      echoGuard.seenFingerprints.add(`id:${id}`);
    }
  }

  async function loadPersistedSeenIds() {
    if (!BRIDGE_STORAGE || typeof BRIDGE_STORAGE.get !== 'function') return;
    try {
      const res = await BRIDGE_STORAGE.get([PERSISTED_SEEN_KEY]);
      const list = Array.isArray(res?.[PERSISTED_SEEN_KEY]) ? res[PERSISTED_SEEN_KEY] : [];
      for (const id of list) {
        if (typeof id === 'string' && id) {
          localState.persistedSeenIds.push(id);
          localState.persistedSeenSet.add(id);
          echoGuard.seenFingerprints.add(`id:${id}`);
        }
      }
    } catch {
      // ignore storage errors
    }
  }

  function rememberRealDomIds(items) {
    let added = false;
    for (const m of items || []) {
      const rawId = m?.id ? String(m.id).trim() : '';
      if (!rawId || !P.isRealDomId(rawId)) continue;
      if (!localState.persistedSeenSet.has(rawId)) {
        localState.persistedSeenIds.push(rawId);
        localState.persistedSeenSet.add(rawId);
        added = true;
      }
    }
    if (added) {
      while (localState.persistedSeenIds.length > MAX_PERSISTED_SEEN) {
        const old = localState.persistedSeenIds.shift();
        localState.persistedSeenSet.delete(old);
      }
      if (BRIDGE_STORAGE && typeof BRIDGE_STORAGE.set === 'function') {
        Promise.resolve(BRIDGE_STORAGE.set({ [PERSISTED_SEEN_KEY]: localState.persistedSeenIds })).catch(() => {});
      }
    }
  }

  function isCalibrated() {
    if (localState.selectors.input && localState.selectors.messageList) return true;
    try {
      const comp = D.findComposerElements(document, localState.selectors);
      const msg = D.findMessageListAndItems(document, localState.selectors);
      return Boolean(comp.input && (msg.list || msg.items.length > 0));
    } catch {
      return false;
    }
  }

  function buildTabState() {
    const side = D.detectSideChatState(document, location, localState.config, localState.selectors);
    const busyState = D.detectBusyState(document, localState.selectors);
    const boundName = String(localState.config.boundSideChat || 'AGY-Bridge').trim() || 'AGY-Bridge';
    return {
      connected: true,
      url: location.href,
      title: document.title,
      sideChatName: side.sideChatName,
      sideChatMatched: side.sideChatMatched,
      hasBoundSideChatInSidebar: typeof D.hasSideChatInSidebar === 'function'
        ? Boolean(D.hasSideChatInSidebar(document, boundName))
        : false,
      canCreateSideChat: typeof D.findNewSideChatButton === 'function'
        ? Boolean(D.findNewSideChatButton(document))
        : false,
      isMainChat: side.isMainChat,
      threadPath: side.threadPath || '',
      sideSource: side.source || 'none',
      calibrated: isCalibrated(),
      busy: Boolean(busyState.busy || busyState.toolActivity || localState.activeWatcher),
      lastSeenAt: new Date().toISOString()
    };
  }

  function maybeLearnBoundThread(side) {
    if (!side || !side.sideChatMatched || !side.threadPath || side.source === 'bound_thread_url') {
      return;
    }
    const boundName = (side.boundSideChat || localState.config.boundSideChat || 'AGY-Bridge').trim();
    const key = boundName.toLowerCase();
    if (!key) return;
    const existingMap = localState.config.boundThreadPaths && typeof localState.config.boundThreadPaths === 'object'
      ? localState.config.boundThreadPaths
      : {};
    if (existingMap[key] === side.threadPath) return;

    localState.config.boundThreadPaths = {
      ...existingMap,
      [key]: side.threadPath
    };
    safeRuntimeSendMessage({
      type: 'content.bound_thread_learned',
      payload: {
        boundSideChat: boundName,
        threadPath: side.threadPath
      }
    });
  }

  function reportTabStateIfChanged(force = false) {
    const tabState = buildTabState();
    if (tabState.sideChatMatched) {
      maybeLearnBoundThread({
        sideChatMatched: tabState.sideChatMatched,
        boundSideChat: localState.config.boundSideChat,
        threadPath: tabState.threadPath,
        source: tabState.sideSource
      });
    }
    const keyObj = {
      url: tabState.url,
      title: tabState.title,
      sideChatName: tabState.sideChatName,
      sideChatMatched: tabState.sideChatMatched,
      hasBoundSideChatInSidebar: tabState.hasBoundSideChatInSidebar,
      canCreateSideChat: tabState.canCreateSideChat,
      calibrated: tabState.calibrated,
      busy: tabState.busy
    };
    const serialized = JSON.stringify(keyObj);
    if (!force && serialized === localState.lastReportedTabStateJson) {
      return tabState;
    }
    localState.lastReportedTabStateJson = serialized;
    safeRuntimeSendMessage({ type: 'content.tab_state', payload: tabState });
    return tabState;
  }

  function getThreadIdentityKey(loc, side) {
    const pathname = String(loc?.pathname || '').trim().replace(/\/+$/, '');
    if (/^\/(?:thread|chat)\/[^/\s?#]+$/i.test(pathname)) {
      return pathname.toLowerCase();
    }
    return `${pathname}|${side?.sideChatName || ''}`;
  }

  function seedWatermarkForCurrentThread() {
    const { items } = D.findMessageListAndItems(document, localState.selectors);
    echoGuard.seedWatermark(items);
    reapplyPersistedSeenIds();
    rememberRealDomIds(items);
    const side = D.detectSideChatState(document, location, localState.config, localState.selectors);
    localState.lastUrl = location.href;
    localState.lastPathname = location.pathname;
    localState.lastSideChatKey = getThreadIdentityKey(location, side);
    // Strict quiescent hydration barrier: never fire triggers for existing history loaded after
    // page open/refresh (even if slow proxy takes 5-15s!). Only arm after DOM stabilizes for 2.5s.
    localState.awaitingInitialHydration = true;
    localState.hydrationStartedAt = Date.now();
    localState.hydrationLastCount = items.length;
    localState.hydrationStableSince = items.length > 0 ? Date.now() : 0;
    localState.hydratedItemCount = items.length;
  }

  function checkThreadSwitchAndWatermark() {
    const side = D.detectSideChatState(document, location, localState.config, localState.selectors);
    const key = getThreadIdentityKey(location, side);
    if (!echoGuard.watermarkSeeded || key !== localState.lastSideChatKey) {
      seedWatermarkForCurrentThread();
      reportTabStateIfChanged(true);
      return true;
    }
    return false;
  }

  function getLastAssistantSnapshot(items) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].role === 'assistant' && !items[i].isBridgeMessage) {
        return {
          id: P.computeMessageFingerprint(items[i]),
          hash: P.sha256Hex(P.normalizeText(items[i].content || ''))
        };
      }
    }
    return { id: null, hash: null };
  }

  function verifySideChatGuard(overrideStrict, overrideBound) {
    const strict = overrideStrict !== undefined ? Boolean(overrideStrict) : (localState.config.strictSideChat !== false);
    const bound = overrideBound || localState.config.boundSideChat || 'AGY-Bridge';
    const side = D.detectSideChatState(document, location, { ...localState.config, boundSideChat: bound }, localState.selectors);
    if (strict && !side.sideChatMatched) {
      return {
        ok: false,
        side,
        error: `当前 Muse 会话为「${side.sideChatName}」，未匹配绑定旁聊「${bound}」。为保护主聊天，已拒绝操作（请切换到旁聊「${bound}」或关闭 strictSideChat）。`
      };
    }
    return { ok: true, side };
  }

  async function handleSwitchSideChat(args = {}) {
    const target = String(args.target || args.boundSideChat || localState.config.boundSideChat || 'AGY-Bridge').trim();
    if (!target) {
      return { ok: false, error: '未指定目标旁聊名称。' };
    }
    const cfgForTarget = { ...localState.config, boundSideChat: target };
    const before = D.detectSideChatState(document, location, cfgForTarget, localState.selectors);
    if (before.sideChatMatched && !before.isMainChat) {
      return { ok: true, data: { ...buildTabState(), switched: false } };
    }
    if (typeof D.switchToSideChat !== 'function') {
      return { ok: false, error: '当前环境不支持自动切换旁聊。' };
    }
    const clicked = D.switchToSideChat(document, target);
    if (!clicked.ok) {
      return clicked;
    }

    let matched = false;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const cur = D.detectSideChatState(document, location, cfgForTarget, localState.selectors);
      if (cur.sideChatMatched && !cur.isMainChat) {
        matched = true;
        break;
      }
    }

    await new Promise((r) => setTimeout(r, 350));
    seedWatermarkForCurrentThread();
    const stateAfter = reportTabStateIfChanged(true);
    return {
      ok: matched,
      data: { ...stateAfter, switched: true },
      error: matched ? undefined : '点击旁聊后未能确认切换成功'
    };
  }

  async function renameActiveSideChatRow(targetName) {
    const cleanTarget = String(targetName || '').trim();
    if (!cleanTarget || typeof D.findActiveSideChatRow !== 'function') {
      return { ok: false, reason: 'unsupported' };
    }
    const row = D.findActiveSideChatRow(document);
    if (!row) return { ok: false, reason: 'no_active_row' };

    const curLabel = D.cleanSideChatName(row.textContent || '');
    if (curLabel.toLowerCase() === cleanTarget.toLowerCase()) {
      return { ok: true, renamed: false, alreadyNamed: true };
    }

    // Hover row first so hover-revealed menu button mounts/becomes interactive; ONLY query inside THIS row!
    try {
      row.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 120));

    const menuBtn = row.querySelector?.(
      'button[aria-haspopup="menu"], button[aria-label*="更多"], button[aria-label*="More"]'
    );
    if (!menuBtn) return { ok: false, reason: 'no_menu_button' };

    const rect = typeof menuBtn.getBoundingClientRect === 'function' ? menuBtn.getBoundingClientRect() : { left: 0, top: 0 };
    try {
      menuBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: rect.left + 4, clientY: rect.top + 4 }));
    } catch {
      // ignore environments without PointerEvent
    }
    try {
      menuBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    } catch {
      // ignore
    }
    if (typeof menuBtn.click === 'function') menuBtn.click();

    let renameItem = null;
    for (let i = 0; i < 8; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menu"] button'));
      renameItem = items.find((m) => /^(?:重命名|编辑名称|rename)$/i.test((m.textContent || '').trim())) || null;
      if (renameItem) break;
    }
    if (!renameItem) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { ok: false, reason: 'no_rename_menuitem' };
    }
    renameItem.click();

    let renameInput = null;
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      const directNamed = Array.from(
        document.querySelectorAll('input[aria-label="聊天名称"], input[aria-label*="Chat name"], input[aria-label*="Rename"]')
      ).filter((el) => !el.closest?.('[data-agy-ui="1"]') && el.type !== 'file');
      const rowInputs = Array.from(document.querySelectorAll('[data-testid="hatch-thread-row"] input')).filter(
        (el) => !el.closest?.('[data-agy-ui="1"]') && el.type !== 'file'
      );
      const dialogInputs = Array.from(document.querySelectorAll('[role="dialog"] input, dialog input')).filter(
        (el) => !el.closest?.('[data-agy-ui="1"]') && el.type !== 'file' && el.type !== 'search'
      );
      renameInput = directNamed[0] || rowInputs[0] || dialogInputs[0] || null;
      if (renameInput) break;
    }
    if (!renameInput) {
      return { ok: false, reason: 'no_rename_input' };
    }

    D.setInputValueReactSafe(renameInput, cleanTarget);
    await new Promise((r) => setTimeout(r, 150));

    const container = renameInput.closest?.('[data-testid="hatch-thread-row"], [role="dialog"], dialog') || renameInput.parentElement;
    const confirmBtn = container
      ? Array.from(container.querySelectorAll('button')).find((b) => {
          if (b.disabled) return false;
          const lbl = `${b.getAttribute?.('aria-label') || ''} ${b.textContent || ''}`.trim();
          return /(?:保存这个聊天的新名称|保存|确定|确认|完成|save|ok|confirm|done)/i.test(lbl) && !/取消|cancel/i.test(lbl);
        })
      : null;
    if (confirmBtn) {
      confirmBtn.click();
    } else {
      renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      renameInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    }

    for (let i = 0; i < 10; i += 1) {
      await new Promise((r) => setTimeout(r, 180));
      if (D.findSideChatRow(document, cleanTarget)) {
        return { ok: true, renamed: true };
      }
    }
    return { ok: false, reason: 'rename_unconfirmed' };
  }

  async function handleEnsureSideChat(args = {}) {
    const target = String(args.target || args.boundSideChat || localState.config.boundSideChat || 'AGY-Bridge').trim() || 'AGY-Bridge';
    const cfgForTarget = { ...localState.config, boundSideChat: target };

    const before = D.detectSideChatState(document, location, cfgForTarget, localState.selectors);
    if (before.sideChatMatched && !before.isMainChat) {
      return { ok: true, data: { ...buildTabState(), status: 'already_matched', created: false } };
    }

    if (typeof D.findSideChatRow === 'function' && D.findSideChatRow(document, target)) {
      const sw = await handleSwitchSideChat({ target });
      return {
        ok: sw.ok,
        data: { ...(sw.data || buildTabState()), status: 'switched_existing', created: false },
        error: sw.error
      };
    }

    const savedPaths = localState.config.boundThreadPaths && typeof localState.config.boundThreadPaths === 'object'
      ? localState.config.boundThreadPaths
      : {};
    if (!args.forceCreate && savedPaths[target.toLowerCase()]) {
      return { ok: false, error: `配置中已有「${target}」历史旁聊路径，请展开左侧边栏或手动切入，未重复创建。` };
    }

    const composeBtn = typeof D.findNewSideChatButton === 'function' ? D.findNewSideChatButton(document) : null;
    if (!composeBtn) {
      return { ok: false, error: '未在侧边栏找到「新旁聊 (+)」按钮，请先展开 Muse 左侧边栏。' };
    }
    composeBtn.click();

    let readyComposer = null;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      const comp = D.findComposerElements(document, localState.selectors);
      if (comp.input && /\/(?:thread|chat)\/new/i.test(location.pathname || '')) {
        readyComposer = comp.input;
        break;
      }
      if (comp.input && i >= 6) {
        readyComposer = comp.input;
        break;
      }
    }
    if (!readyComposer) {
      return { ok: false, error: '点击「新旁聊」后未检测到新旁聊输入框。' };
    }

    const firstMsg = String(args.bootstrapPrompt || '').trim() || `[AGY-STATUS] 初始化 ${target} 旁聊完成。`;
    const injected = await injectTextIntoMuse(firstMsg, args.echoHash || null);
    if (!injected.ok) {
      return { ok: false, error: injected.error || '向新旁聊发送初始化消息失败。' };
    }

    let threadPath = '';
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      const p = String(location.pathname || '').trim().replace(/\/+$/, '');
      if (/^\/(?:thread|chat)\/(?!new$)[^/\s?#]+$/i.test(p)) {
        threadPath = p;
        break;
      }
    }

    if (threadPath) {
      localState.config.boundThreadPaths = {
        ...savedPaths,
        [target.toLowerCase()]: threadPath
      };
      safeRuntimeSendMessage({
        type: 'content.bound_thread_learned',
        payload: {
          boundSideChat: target,
          threadPath
        }
      });
    }

    // Wait until Muse finishes generating the bootstrap reply (and async auto-title!) before renaming
    const replyDeadline = Date.now() + 20000;
    let sawAssistantReply = false;
    while (Date.now() < replyDeadline) {
      await new Promise((r) => setTimeout(r, 500));
      const { items } = D.findMessageListAndItems(document, localState.selectors);
      const hasAssistant = items.some((m) => m.role === 'assistant' && String(m.content || '').trim().length > 0);
      const busy = D.detectBusyState(document, localState.selectors);
      if (hasAssistant && !busy.busy && !busy.toolActivity) {
        sawAssistantReply = true;
        break;
      }
    }
    // Wait briefly for the new active sidebar row to settle after title generation
    for (let i = 0; i < 12; i += 1) {
      if (typeof D.findActiveSideChatRow === 'function' && D.findActiveSideChatRow(document)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, sawAssistantReply ? 500 : 1200));

    let renameRes = await renameActiveSideChatRow(target);
    if (renameRes.ok) {
      // Guard against late async auto-title overwriting our rename
      await new Promise((r) => setTimeout(r, 1500));
      if (!D.findSideChatRow(document, target)) {
        renameRes = await renameActiveSideChatRow(target);
      }
    }

    seedWatermarkForCurrentThread();
    localState.awaitingInitialHydration = false;
    const stateAfter = reportTabStateIfChanged(true);

    return {
      ok: true,
      data: {
        ...stateAfter,
        status: 'created',
        created: true,
        renamed: Boolean(renameRes.ok),
        renameReason: renameRes.reason || null,
        threadPath,
        sideChatName: target,
        bootstrapped: Boolean(args.bootstrapPrompt),
        assistantReplied: sawAssistantReply
      }
    };
  }

  async function injectTextIntoMuse(text, explicitEchoHash, options = {}) {
    const { input, sendButton } = D.findComposerElements(document, localState.selectors);
    if (!input) {
      return { ok: false, error: '未找到 Muse 消息输入框，请在插件弹窗点击「开始点选 DOM 校准」。' };
    }

    // Record ONLY bridge-injected outbound messages in EchoGuard BEFORE DOM injection!
    // Manual user messages typed directly in Edge or the inline custom option input are NEVER added here.
    const recordEcho = options.recordEcho !== false;
    const messageHash = recordEcho ? echoGuard.recordOutbound(text, explicitEchoHash) : null;

    const okSet = D.setInputValueReactSafe(input, text);
    if (!okSet) {
      return { ok: false, error: '写入 Muse 输入框失败，请重新校准输入框选择器。' };
    }

    // Poll briefly so React swaps the mic icon into the Send button and enables it
    // (especially when Muse Desktop Electron window is minimized/hidden and timers/transitions throttle).
    const readComposerLen = (el) => {
      if (!el) return 0;
      const tag = (el.tagName || '').toUpperCase();
      return (tag === 'TEXTAREA' || tag === 'INPUT' ? String(el.value || '') : String(el.textContent || '')).trim().length;
    };
    const findDirectSendBtn = () => {
      const candidates = Array.from(
        document.querySelectorAll('button[aria-label="发送"], button[aria-label="Send"], button[aria-label="提交"]')
      );
      return (
        candidates.find((b) => !b.disabled && b.getAttribute?.('aria-disabled') !== 'true') ||
        null
      );
    };

    let sendMethod = 'none';
    let activeInput = input;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise((r) => setTimeout(r, attempt === 0 ? 150 : 200));
      const refreshed = D.findComposerElements(document, localState.selectors);
      activeInput = refreshed.input || input;
      if (readComposerLen(activeInput) === 0) {
        break;
      }
      const btn = refreshed.sendButton || findDirectSendBtn() || sendButton;
      if (btn && !btn.disabled && btn.getAttribute?.('aria-disabled') !== 'true') {
        btn.click();
        sendMethod = attempt === 0 ? 'button_click' : 'button_click_retry';
      } else if (attempt >= 4) {
        sendMethod = D.triggerSendAction(activeInput, null);
      }
      await new Promise((r) => setTimeout(r, 140));
      if (readComposerLen(activeInput) === 0) {
        break;
      }
    }

    if (readComposerLen(activeInput) > 0) {
      sendMethod = D.triggerSendAction(activeInput, null);
    }

    return { ok: true, messageHash, sendMethod };
  }

  async function handleSendTask(args) {
    if (localState.killSwitch) {
      return { ok: false, error: '紧急停止 (Kill Switch) 已开启，已拦截发送任务。' };
    }

    let guard = verifySideChatGuard(args.strictSideChat, args.boundSideChat);
    if (!guard.ok && (args.autoSwitchSideChat || localState.config.museDesktop?.autoSwitchSideChat)) {
      const bound = args.boundSideChat || localState.config.boundSideChat || 'AGY-Bridge';
      await handleSwitchSideChat({ target: bound });
      guard = verifySideChatGuard(args.strictSideChat, args.boundSideChat);
    }
    if (!guard.ok) {
      return { ok: false, error: guard.error };
    }

    const text = String(args.text ?? args.prompt ?? '').trim();
    if (!text) {
      return { ok: false, error: '任务内容为空。' };
    }

    const taskId = args.taskId || `fwd-${Date.now()}`;
    const { items } = D.findMessageListAndItems(document, localState.selectors);
    if (!echoGuard.watermarkSeeded) {
      echoGuard.seedWatermark(items);
      reapplyPersistedSeenIds();
    }
    localState.awaitingInitialHydration = false;
    const lastAssistant = getLastAssistantSnapshot(items);

    const injected = await injectTextIntoMuse(text, args.echoHash || args.contentHash);
    if (!injected.ok) {
      return injected;
    }

    const fwdCfg = localState.config.forward || {};
    const machine = new P.CompletionStateMachine({
      taskId,
      baselineCount: items.length,
      baselineLastAssistantId: lastAssistant.id,
      baselineLastAssistantHash: lastAssistant.hash,
      startedAt: Date.now(),
      timeoutMs: Number(args.timeoutMs || fwdCfg.perTurnTimeoutMs || 300000),
      quiescenceMs: Number(args.quiescenceMs || fwdCfg.quiescenceMs || 4000),
      toolQuiescenceMs: Number(args.toolQuiescenceMs || fwdCfg.toolQuiescenceMs || 8000),
      doneSentinel: args.doneSentinel ?? fwdCfg.doneSentinel ?? P.DEFAULT_DONE_SENTINEL
    });

    localState.activeWatcher = {
      taskId,
      machine,
      lastProgressAt: 0
    };
    reportTabStateIfChanged(true);

    return {
      ok: true,
      data: {
        taskId,
        sent: true,
        messageHash: injected.messageHash,
        sendMethod: injected.sendMethod,
        baselineCount: items.length,
        sideChatName: guard.side.sideChatName
      }
    };
  }

  async function handleInjectMessage(args) {
    let guard = verifySideChatGuard(args.strictSideChat, args.boundSideChat);
    if (!guard.ok && (args.autoSwitchSideChat || localState.config.museDesktop?.autoSwitchSideChat)) {
      const bound = args.boundSideChat || localState.config.boundSideChat || 'AGY-Bridge';
      await handleSwitchSideChat({ target: bound });
      guard = verifySideChatGuard(args.strictSideChat, args.boundSideChat);
    }
    if (!guard.ok) {
      return { ok: false, error: guard.error };
    }
    const text = String(args.text ?? args.message ?? '').trim();
    if (!text) {
      return { ok: false, error: '消息内容为空。' };
    }
    const injected = await injectTextIntoMuse(text, args.echoHash || args.contentHash);
    if (!injected.ok) {
      return injected;
    }
    return {
      ok: true,
      data: {
        injected: true,
        messageHash: injected.messageHash,
        sendMethod: injected.sendMethod
      }
    };
  }

  function handleGetHistory(args) {
    const limit = Math.max(1, Math.min(100, Number(args?.limit || 20)));
    const { items } = D.findMessageListAndItems(document, localState.selectors);
    const side = D.detectSideChatState(document, location, localState.config, localState.selectors);
    const slice = items.slice(-limit).map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      codeBlocks: m.codeBlocks,
      quickReplies: m.quickReplies,
      isBridgeMessage: m.isBridgeMessage
    }));
    return {
      ok: true,
      data: {
        messages: slice,
        totalCount: items.length,
        sideChatName: side.sideChatName,
        sideChatMatched: side.sideChatMatched
      }
    };
  }

  function handleInspectDom() {
    const { snapshot, suggestedSelectors } = D.inspectDomStructure(
      document,
      location,
      localState.config,
      localState.selectors
    );
    const tabState = reportTabStateIfChanged(true);
    return {
      ok: true,
      data: {
        snapshot,
        suggestedSelectors,
        tabState
      }
    };
  }

  function handleAbortGeneration(args) {
    let clickedStop = false;
    const { stopButton } = D.findComposerElements(document, localState.selectors);
    if (stopButton) {
      try {
        stopButton.click();
        clickedStop = true;
      } catch {
        clickedStop = false;
      }
    }

    if (localState.activeWatcher) {
      const w = localState.activeWatcher;
      localState.activeWatcher = null;
      const result = w.machine.abort(args?.reason || 'aborted', Date.now());
      safeRuntimeSendMessage({ type: 'content.task_complete', payload: result });
    }

    reportTabStateIfChanged(true);
    return {
      ok: true,
      data: {
        aborted: true,
        clickedStop
      }
    };
  }

  function rollbackFailedTrigger(items, trigger) {
    if (!trigger) return;
    if (trigger.triggerMessageId) {
      echoGuard.processedTriggers.delete(trigger.triggerMessageId);
    }
    const expectedMsgId =
      trigger.source === 'extension_user' && trigger.triggerMessageId?.startsWith('user:')
        ? trigger.triggerMessageId.slice('user:'.length)
        : null;

    for (let i = items.length - 1; i >= 0; i--) {
      const m = items[i];
      const fp = P.computeMessageFingerprint(m);
      const matchesUser = expectedMsgId && fp === expectedMsgId;
      const matchesMuse =
        trigger.source === 'extension_muse' &&
        m.role === 'assistant' &&
        (trigger.triggerMessageId?.startsWith(`muse:${fp}:`) ||
          P.normalizeText(m.content || m.text || '') === P.normalizeText(trigger.rawText || ''));
      if (matchesUser || matchesMuse) {
        if (P.isRealDomId(m.id)) {
          echoGuard.seenFingerprints.delete(`id:${m.id.trim()}`);
        } else {
          echoGuard.seenFingerprints.delete(fp);
          const contentHash = P.sha256Hex(P.normalizeText(m.content || m.text || ''));
          echoGuard.seenFingerprints.delete(`h:${m.role || 'u'}:${contentHash}`);
        }
        break;
      }
    }
  }

  function dispatchReverseTrigger(trigger, items) {
    const tid = trigger?.triggerMessageId || '';
    if (tid && localState.pendingTriggerIds.has(tid)) {
      return;
    }
    if (tid) {
      localState.pendingTriggerIds.add(tid);
    }

    safeRuntimeSendMessage({
      type: 'content.reverse_trigger',
      payload: trigger
    }).then((resp) => {
      if (tid) localState.pendingTriggerIds.delete(tid);
      if (resp && resp.ok) {
        if (tid) localState.triggerRetryCounts.delete(tid);
        rememberRealDomIds(items);
        return;
      }
      if (resp?.fatal) {
        return;
      }
      const attempts = tid ? (localState.triggerRetryCounts.get(tid) || 0) + 1 : 1;
      if (attempts <= 5) {
        if (tid) localState.triggerRetryCounts.set(tid, attempts);
        rollbackFailedTrigger(items, trigger);
      }
    });
  }

  function evaluateTick() {
    if (localState.contextInvalidated) return;
    if (checkThreadSwitchAndWatermark()) {
      return;
    }

    const { list: listEl, items } = D.findMessageListAndItems(document, localState.selectors);
    const busyState = D.detectBusyState(document, localState.selectors);
    const side = D.detectSideChatState(document, location, localState.config, localState.selectors);
    const now = Date.now();

    if (C) {
      try {
        const uiCfg = localState.config.ui || {};
        const sendCustomReply = async (customText) => {
          const cleanText = String(customText || '').trim();
          if (!cleanText) return { ok: false };
          return injectTextIntoMuse(cleanText, null, { recordEcho: false });
        };
        const cleanPass = C.applyCleanChatPass(document, items, {
          enabled: uiCfg.cleanChatMode !== false,
          hideResultMessages: uiCfg.hideResultMessages !== false,
          sideChatMatched: side.sideChatMatched,
          isMainChat: side.isMainChat,
          onSendCustomReply: sendCustomReply
        });
        C.mountOrUpdateUi(document, {
          activity: localState.bridgeActivity,
          localArchivedItems: cleanPass.localArchivedItems,
          hiddenCount: cleanPass.hiddenCount,
          cleanEnabled: uiCfg.cleanChatMode !== false,
          showFloatingPill: uiCfg.showFloatingPill !== false,
          isMainChat: side.isMainChat,
          callbacks: {
            onSendCustomReply: sendCustomReply,
            onToggleCleanMode(nextClean) {
              localState.config = {
                ...localState.config,
                ui: { ...(localState.config.ui || {}), cleanChatMode: Boolean(nextClean) }
              };
              safeRuntimeSendMessage({
                type: 'content.update_ui_config',
                payload: { cleanChatMode: Boolean(nextClean) }
              });
              evaluateTick();
            },
            onAbort() {
              safeRuntimeSendMessage({
                type: 'content.abort_bridge',
                payload: { reason: 'Floating pill stop' }
              });
            },
            onSyncProtocol() {
              safeRuntimeSendMessage({
                type: 'content.sync_protocol',
                payload: { force: true, reason: 'Floating capsule sync' }
              });
            }
          }
        });
      } catch {
        // never let UI overlay interrupt core bridge loop
      }
    }

    maybeLearnBoundThread(side);

    // Strict Quiescent Hydration Barrier: NEVER replay historical messages on page open/refresh!
    if (localState.awaitingInitialHydration) {
      if (items.length > 0) {
        echoGuard.seedWatermark(items);
        reapplyPersistedSeenIds();
        rememberRealDomIds(items);
        if (items.length !== localState.hydrationLastCount) {
          localState.hydrationLastCount = items.length;
          localState.hydrationStableSince = now;
        } else if (localState.hydrationStableSince === 0) {
          localState.hydrationStableSince = now;
        } else if (now - localState.hydrationStableSince >= 2500) {
          // Historical thread has been completely stable for 2.5s -> now arm for brand-new messages only!
          localState.awaitingInitialHydration = false;
          localState.hydratedItemCount = items.length;
          reportTabStateIfChanged(true);
        }
        return;
      }
      // Still 0 items: stay in hydration guard while SPA mounts. If the message list container IS mounted
      // and stays completely empty for >= 8s (genuinely brand-new 0-message side chat), arm cleanly so
      // even the very first phone message works (bulk history jumps are still blocked below!).
      const genuinelyEmptyReady = Boolean(listEl) && now - localState.hydrationStartedAt >= 8000;
      if (!localState.userInteractedSinceLoad && !genuinelyEmptyReady) {
        reportTabStateIfChanged(false);
        return;
      }
      localState.awaitingInitialHydration = false;
      localState.hydratedItemCount = 0;
    }

    // Scrollback prepend guard: only mark unseen history BEFORE the last seen message,
    // without wiping tail new messages or blocking forward/reverse evaluation.
    let lastSeenIdx = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      if (echoGuard.isSeen(items[i])) {
        lastSeenIdx = i;
        break;
      }
    }
    if (!localState.activeWatcher && lastSeenIdx > 0) {
      let hasPrependedUnseen = false;
      for (let i = 0; i < lastSeenIdx; i++) {
        if (!echoGuard.isSeen(items[i])) {
          echoGuard.markSeen(items[i]);
          hasPrependedUnseen = true;
        }
      }
      if (hasPrependedUnseen) {
        rememberRealDomIds(items.slice(0, lastSeenIdx + 1));
      }
    }

    // Bulk jump guard (after scrollback prepends are marked):
    // - When starting from 0 items, >= 3 unseen messages at once indicates delayed history load.
    // - Once hydrated, allow up to 11 unseen messages at once (covers throttled background tabs
    //   receiving multiple mobile turns before waking) and only watermark >= 12.
    let unseenCount = 0;
    for (const m of items) {
      if (!echoGuard.isSeen(m)) unseenCount += 1;
    }
    const isBulkHistoryJump =
      unseenCount >= 12 || (localState.hydratedItemCount === 0 && unseenCount >= 3);
    if (!localState.activeWatcher && isBulkHistoryJump) {
      echoGuard.seedWatermark(items);
      reapplyPersistedSeenIds();
      rememberRealDomIds(items);
      localState.hydratedItemCount = items.length;
      reportTabStateIfChanged(false);
      return;
    }
    localState.hydratedItemCount = items.length;

    // 1. Forward completion state machine
    if (localState.activeWatcher) {
      const w = localState.activeWatcher;
      const outcome = w.machine.evaluate(
        {
          messages: items,
          busy: busyState.busy,
          toolActivity: busyState.toolActivity
        },
        now
      );

      if (outcome.state === 'complete') {
        localState.activeWatcher = null;
        // Mark the finished assistant message seen so reverse watcher never re-scans a forward response
        if (items.length > 0) {
          echoGuard.markSeen(items[items.length - 1]);
        }
        safeRuntimeSendMessage({
          type: 'content.task_complete',
          payload: outcome.result
        });
        reportTabStateIfChanged(true);
      } else if (outcome.state === 'pending' && now - w.lastProgressAt >= 2000) {
        w.lastProgressAt = now;
        safeRuntimeSendMessage({
          type: 'content.task_progress',
          payload: outcome.progress
        });
      }
    }

    // 2. Reverse trigger watcher (works identically for Mobile Muse sync AND manual PC Edge typing!
    // Never filters by local vs synced origin.)
    if (!localState.activeWatcher) {
      const triggers = P.detectReverseTriggers(items, {
        echoGuard,
        config: localState.config,
        sideChatMatched: side.sideChatMatched,
        sideChatName: side.sideChatName,
        isBusy: Boolean(busyState.busy || busyState.toolActivity)
      });

      for (const trigger of triggers) {
        // Always allow control commands (especially `/agy stop`, `status`, `inspect`, `reset`) even if killSwitch is enabled
        if (
          localState.killSwitch &&
          trigger.controlAction !== 'stop' &&
          trigger.controlAction !== 'status' &&
          trigger.controlAction !== 'inspect' &&
          trigger.controlAction !== 'reset'
        ) {
          continue;
        }
        dispatchReverseTrigger(trigger, items);
      }
    } else {
      // Even during an active forward loop, allow emergency `/agy stop`, `status`, or `inspect` typed by the user!
      const triggers = P.detectReverseTriggers(items, {
        echoGuard,
        config: {
          ...localState.config,
          reverse: { ...(localState.config.reverse || {}), allowMuseDelegated: false }
        },
        sideChatMatched: side.sideChatMatched,
        sideChatName: side.sideChatName,
        isBusy: Boolean(busyState.busy)
      });
      for (const trigger of triggers) {
        if (trigger.controlAction === 'stop' || trigger.controlAction === 'status' || trigger.controlAction === 'inspect') {
          dispatchReverseTrigger(trigger, items);
        }
      }
    }

    if (now - localState.lastHeartbeatAt >= 20000) {
      localState.lastHeartbeatAt = now;
      safeRuntimeSendMessage({
        type: 'content.heartbeat',
        payload: buildTabState()
      });
    }

    const forcePeriodicReport = now - localState.lastForcedTabReportAt >= 15000;
    if (forcePeriodicReport) {
      localState.lastForcedTabReportAt = now;
    }
    reportTabStateIfChanged(forcePeriodicReport);
  }

  // Tier 3: Interactive Chinese Click-to-Pick DOM Calibrator Overlay
  function startInteractivePicker() {
    if (localState.pickerActive && typeof localState.pickerCleanup === 'function') {
      localState.pickerCleanup();
    }

    const steps = [
      { key: 'input', label: '1/4 请点击【消息输入框】', skippable: false },
      { key: 'sendButton', label: '2/4 请点击【发送按钮】(如当前为麦克风图标可点击跳过)', skippable: true },
      { key: 'messageList', label: '3/4 请点击【消息列表容器】(聊天记录滚动区域)', skippable: false },
      { key: 'stopButton', label: '4/4 请点击【停止生成按钮】(可选，可点击跳过)', skippable: true }
    ];

    let stepIdx = 0;
    const picked = { ...localState.selectors };

    const overlay = document.createElement('div');
    overlay.id = 'agy-muse-picker-overlay';
    overlay.style.cssText = [
      'position:fixed', 'top:14px', 'left:50%', 'transform:translateX(-50%)',
      'z-index:2147483647', 'background:rgba(15,23,42,0.96)', 'color:#e2e8f0',
      'border:1px solid #38bdf8', 'border-radius:12px', 'padding:12px 16px',
      'box-shadow:0 12px 32px rgba(0,0,0,0.45)', 'font-family:system-ui,sans-serif',
      'font-size:13px', 'display:flex', 'flex-direction:column', 'gap:8px',
      'min-width:340px', 'max-width:520px'
    ].join(';');

    const titleEl = document.createElement('div');
    titleEl.style.cssText = 'font-weight:700;color:#38bdf8;font-size:14px;';
    const previewEl = document.createElement('div');
    previewEl.style.cssText = 'font-family:monospace;font-size:11px;color:#94a3b8;min-height:16px;word-break:break-all;';
    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';

    const skipBtn = document.createElement('button');
    skipBtn.textContent = '跳过此项';
    skipBtn.style.cssText = 'background:#334155;color:#f8fafc;border:none;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:12px;';

    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = '取消 (ESC)';
    cancelBtn.style.cssText = 'background:#7f1d1d;color:#fecaca;border:none;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:12px;';

    btnRow.appendChild(skipBtn);
    btnRow.appendChild(cancelBtn);
    overlay.appendChild(titleEl);
    overlay.appendChild(previewEl);
    overlay.appendChild(btnRow);

    const highlightBox = document.createElement('div');
    highlightBox.id = 'agy-muse-picker-highlight';
    highlightBox.style.cssText = [
      'position:fixed', 'pointer-events:none', 'z-index:2147483646',
      'border:2px solid #38bdf8', 'background:rgba(56,189,248,0.14)',
      'border-radius:6px', 'display:none'
    ].join(';');

    document.body.appendChild(highlightBox);
    document.body.appendChild(overlay);

    function renderStep() {
      const step = steps[stepIdx];
      titleEl.textContent = `Antigravity DOM 校准 · ${step.label}`;
      previewEl.textContent = '移动鼠标高亮目标区域后单击确认…';
      skipBtn.style.display = step.skippable ? 'inline-block' : 'none';
    }

    function finish(saved) {
      document.removeEventListener('mousemove', onMouseMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
      overlay.remove();
      highlightBox.remove();
      localState.pickerActive = false;
      localState.pickerCleanup = null;

      if (saved) {
        picked.updatedAt = new Date().toISOString();
        picked.source = 'picker';
        localState.selectors = picked;
        safeRuntimeSendMessage({
          type: 'content.selectors_calibrated',
          payload: { selectors: picked }
        });
        reportTabStateIfChanged(true);
      }
    }

    function advance() {
      stepIdx++;
      if (stepIdx >= steps.length) {
        finish(true);
      } else {
        renderStep();
      }
    }

    function onMouseMove(e) {
      const target = e.target;
      if (!target || overlay.contains(target)) {
        highlightBox.style.display = 'none';
        return;
      }
      const rect = target.getBoundingClientRect();
      highlightBox.style.display = 'block';
      highlightBox.style.left = `${rect.left}px`;
      highlightBox.style.top = `${rect.top}px`;
      highlightBox.style.width = `${rect.width}px`;
      highlightBox.style.height = `${rect.height}px`;
      previewEl.textContent = D.buildStableSelector(target) || target.tagName.toLowerCase();
    }

    function onClick(e) {
      const target = e.target;
      if (!target || overlay.contains(target)) return;
      e.preventDefault();
      e.stopPropagation();
      const selector = D.buildStableSelector(target);
      const step = steps[stepIdx];
      if (selector) {
        picked[step.key] = selector;
      }
      advance();
    }

    function onKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    }

    skipBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      advance();
    });
    cancelBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    });

    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);

    localState.pickerActive = true;
    localState.pickerCleanup = () => finish(false);
    renderStep();

    return { ok: true, data: { started: true } };
  }

  if (BRIDGE_RUNTIME && BRIDGE_RUNTIME.onMessage && typeof BRIDGE_RUNTIME.onMessage.addListener === 'function') {
    BRIDGE_RUNTIME.onMessage.addListener((message, _sender, sendResponse) => {
      handleBackgroundMessage(message)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    });
  }

  async function handleBackgroundMessage(message) {
    if (!message || typeof message !== 'object') return { ok: false, error: 'Invalid message' };

    if (message.type === 'bg.sync_state') {
      const p = message.payload || {};
      if (p.config) localState.config = { ...localState.config, ...p.config };
      if (p.selectors) localState.selectors = { ...D.DEFAULT_SELECTORS, ...p.selectors };
      if (typeof p.killSwitch === 'boolean') localState.killSwitch = p.killSwitch;
      if (Array.isArray(p.recentEchoHashes)) echoGuard.addHashes(p.recentEchoHashes);
      scheduleEvaluate();
      return { ok: true, tabState: buildTabState() };
    }

    if (message.type === 'bg.bridge_activity') {
      localState.bridgeActivity = message.payload || null;
      if (C) {
        try {
          const uiCfg = localState.config.ui || {};
          const side = D.detectSideChatState(document, location, localState.config, localState.selectors);
          C.mountOrUpdateUi(document, {
            activity: localState.bridgeActivity,
            cleanEnabled: uiCfg.cleanChatMode !== false,
            showFloatingPill: uiCfg.showFloatingPill !== false,
            isMainChat: side.isMainChat
          });
        } catch {
          // ignore
        }
      }
      return { ok: true };
    }

    if (message.type === 'bg.cmd') {
      const cmd = message.cmd;
      const args = message.args || {};
      switch (cmd) {
        case 'send_task':
          return await handleSendTask(args);
        case 'inject_message':
          return await handleInjectMessage(args);
        case 'get_history':
          return handleGetHistory(args);
        case 'inspect_dom':
          return handleInspectDom();
        case 'abort_generation':
          return handleAbortGeneration(args);
        case 'switch_side_chat':
          return await handleSwitchSideChat(args);
        case 'ensure_side_chat':
          return await handleEnsureSideChat(args);
        case 'start_picker':
          return startInteractivePicker();
        case 'update_selectors':
          localState.selectors = { ...D.DEFAULT_SELECTORS, ...(args.selectors || args) };
          reportTabStateIfChanged(true);
          return { ok: true, data: { selectors: localState.selectors } };
        default:
          return { ok: false, error: `Unsupported command: ${cmd}` };
      }
    }

    return { ok: false, error: `Unknown message type: ${message.type}` };
  }

  // Initialize MutationObserver + resilient timer fallback
  let mutationDebounce = null;
  function scheduleEvaluate() {
    if (mutationDebounce) return;
    mutationDebounce = setTimeout(() => {
      mutationDebounce = null;
      evaluateTick();
    }, 250);
  }

  function stopObservers() {
    if (mutationDebounce) {
      clearTimeout(mutationDebounce);
      mutationDebounce = null;
    }
    if (localState.tickTimer) {
      clearInterval(localState.tickTimer);
      localState.tickTimer = null;
    }
    if (localState.observer) {
      try {
        localState.observer.disconnect();
      } catch {
        // ignore
      }
      localState.observer = null;
    }
  }

  function startObservers() {
    stopObservers();
    seedWatermarkForCurrentThread();

    const observer = new MutationObserver(() => {
      scheduleEvaluate();
    });
    localState.observer = observer;
    if (document.body) {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }

    // Periodic fallback for quiescence settlement & SPA route changes
    localState.tickTimer = setInterval(() => {
      evaluateTick();
    }, 1000);
  }

  globalThis.__AGY_BRIDGE_TEARDOWN__ = () => {
    localState.contextInvalidated = true;
    stopObservers();
    if (C && typeof C.teardown === 'function') {
      try { C.teardown(document); } catch { /* ignore */ }
    }
  };

  async function init() {
    await loadPersistedSeenIds();
    // Track genuine user composer interaction so brand-new empty side chats still respond immediately
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.isTrusted && (e.key === 'Enter' || e.target?.tagName === 'TEXTAREA' || e.target?.isContentEditable)) {
          localState.userInteractedSinceLoad = true;
        }
      },
      true
    );
    try {
      const resp = await safeRuntimeSendMessage({
        type: 'content.ready',
        tabState: buildTabState()
      });
      if (resp && resp.ok && resp.state) {
        if (resp.state.config) localState.config = { ...localState.config, ...resp.state.config };
        if (resp.state.selectors) localState.selectors = { ...D.DEFAULT_SELECTORS, ...resp.state.selectors };
        if (typeof resp.state.killSwitch === 'boolean') localState.killSwitch = resp.state.killSwitch;
        if (Array.isArray(resp.state.recentEchoHashes)) echoGuard.addHashes(resp.state.recentEchoHashes);
      }
      // Notify daemon of fresh page open/reload so next command starts cleanly without old context
      safeRuntimeSendMessage({
        type: 'content.page_loaded',
        payload: buildTabState()
      });
    } catch {
      // Service worker may wake on next tick
    }
    startObservers();
    reportTabStateIfChanged(true);
  }

  init();
})();
