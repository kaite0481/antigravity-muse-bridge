'use strict';

const DEFAULT_DAEMON_URL = 'http://127.0.0.1:18790';
const WATCHDOG_ALARM = 'muse-bridge-watchdog';
const WS_ZOMBIE_TIMEOUT_MS = 60000;
const OUTBOX_TTL_MS = 120000;
const OUTBOX_MAX_ITEMS = 30;

let initPromise = null;

const state = {
  daemonUrl: DEFAULT_DAEMON_URL,
  token: '',
  ws: null,
  wsStatus: 'disconnected', // disconnected | connecting | connected | auth_error
  wsLastError: '',
  wsConnectedAt: null,
  lastWsActivityAt: 0,
  autoPairRetriedToken: '',
  reconnectAttempts: 0,
  reconnectTimer: null,
  pendingOutbox: [],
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
    }
  },
  selectors: {},
  killSwitch: false,
  recentEchoHashes: [],
  museTabId: null,
  tabState: {
    connected: false,
    extensionId: chrome.runtime.id,
    tabId: null,
    url: '',
    title: '',
    sideChatName: '',
    sideChatMatched: false,
    calibrated: false,
    busy: false,
    lastSeenAt: null
  },
  lastDomSnapshot: null
};

function makeId(prefix = 'ext') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeDaemonUrl(raw) {
  const cleaned = String(raw || DEFAULT_DAEMON_URL).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(cleaned)) {
    // Strictly allow loopback URLs only
    return DEFAULT_DAEMON_URL;
  }
  return cleaned;
}

function buildWsUrl(daemonUrl, token) {
  const base = normalizeDaemonUrl(daemonUrl).replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  return `${base}/ws/extension?token=${encodeURIComponent(token || '')}`;
}

async function loadStoredSettings() {
  const stored = await chrome.storage.local.get(['daemonUrl', 'token', 'selectors', 'config']);
  if (stored.daemonUrl) state.daemonUrl = normalizeDaemonUrl(stored.daemonUrl);
  if (typeof stored.token === 'string') state.token = stored.token.trim();
  if (stored.selectors && typeof stored.selectors === 'object') state.selectors = stored.selectors;
  if (stored.config && typeof stored.config === 'object') {
    state.config = mergeConfig(state.config, stored.config);
  }
}

async function tryLoadLocalPairFile(forceReload = false) {
  if (!forceReload && state.token) {
    return false;
  }
  try {
    const url = chrome.runtime.getURL('local-pair.json');
    const resp = await fetch(url, { cache: 'no-store' });
    if (!resp.ok) return false;
    const data = await resp.json();
    const nextToken = typeof data?.token === 'string' ? data.token.trim() : '';
    if (nextToken.length < 16) return false;
    const nextUrl = data?.daemonUrl ? normalizeDaemonUrl(data.daemonUrl) : state.daemonUrl;
    const changed = nextToken !== state.token || nextUrl !== state.daemonUrl;
    state.token = nextToken;
    state.daemonUrl = nextUrl;
    if (changed) {
      await chrome.storage.local.set({
        daemonUrl: state.daemonUrl,
        token: state.token
      });
    }
    return true;
  } catch {
    return false;
  }
}

function mergeConfig(base, incoming) {
  if (!incoming || typeof incoming !== 'object') return base;
  return {
    ...base,
    ...incoming,
    boundThreadPaths: { ...(base.boundThreadPaths || {}), ...(incoming.boundThreadPaths || {}) },
    forward: { ...(base.forward || {}), ...(incoming.forward || {}) },
    reverse: { ...(base.reverse || {}), ...(incoming.reverse || {}) }
  };
}

function updateActionBadge() {
  try {
    if (!chrome.action) return;
    const boundName = state.config?.boundSideChat || 'AGY-Bridge';
    let text = '...';
    let color = '#64748b';
    let title = 'Antigravity ↔ Muse Bridge';

    if (state.killSwitch) {
      text = 'STOP';
      color = '#dc2626';
      title = 'Antigravity ↔ Muse Bridge: 紧急停止已开启 (Kill Switch)';
    } else if (state.wsStatus !== 'connected') {
      text = 'OFF';
      color = '#dc2626';
      title = `Antigravity ↔ Muse Bridge: 本地 Daemon 未连接 (${state.wsLastError || state.wsStatus})`;
    } else if (state.tabState?.connected && state.tabState?.sideChatMatched) {
      text = 'ON';
      color = '#059669';
      title = `Antigravity ↔ Muse Bridge: 已连接并匹配旁聊「${state.tabState.sideChatName || boundName}」`;
    } else if (state.tabState?.connected && !state.tabState?.sideChatMatched) {
      text = '!';
      color = '#d97706';
      title = `Antigravity ↔ Muse Bridge: 当前会话「${state.tabState.sideChatName || '未知'}」未匹配目标旁聊「${boundName}」`;
    } else {
      text = '...';
      color = '#64748b';
      title = 'Antigravity ↔ Muse Bridge: Daemon 已连接，等待打开 muse.ai 标签页';
    }

    chrome.action.setBadgeText?.({ text })?.catch?.(() => {});
    chrome.action.setBadgeBackgroundColor?.({ color })?.catch?.(() => {});
    chrome.action.setTitle?.({ title })?.catch?.(() => {});
  } catch {
    // Ignore badge API errors
  }
}

function prunePendingOutbox(now = Date.now()) {
  state.pendingOutbox = state.pendingOutbox.filter(
    (item) => now - item.enqueuedAt <= OUTBOX_TTL_MS
  );
  if (state.pendingOutbox.length > OUTBOX_MAX_ITEMS) {
    state.pendingOutbox = state.pendingOutbox.slice(-OUTBOX_MAX_ITEMS);
  }
}

function sendWsEnvelope(type, payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  const envelope = {
    id: makeId('msg'),
    type,
    ts: new Date().toISOString(),
    payload
  };
  try {
    state.ws.send(JSON.stringify(envelope));
    return true;
  } catch {
    return false;
  }
}

function sendOrQueueWsEnvelope(type, payload, dedupKey = '') {
  if (sendWsEnvelope(type, payload)) {
    return { delivered: true, queued: false };
  }
  const now = Date.now();
  prunePendingOutbox(now);
  if (dedupKey) {
    const idx = state.pendingOutbox.findIndex(
      (item) => item.type === type && item.dedupKey === dedupKey
    );
    if (idx !== -1) {
      state.pendingOutbox[idx] = { type, payload, dedupKey, enqueuedAt: now };
    } else {
      state.pendingOutbox.push({ type, payload, dedupKey, enqueuedAt: now });
    }
  } else {
    state.pendingOutbox.push({ type, payload, dedupKey: '', enqueuedAt: now });
  }
  prunePendingOutbox(now);
  if (state.token) {
    connectWebSocket();
  }
  return { delivered: false, queued: true };
}

function flushPendingOutbox() {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  prunePendingOutbox(Date.now());
  while (state.pendingOutbox.length > 0 && state.ws && state.ws.readyState === WebSocket.OPEN) {
    const next = state.pendingOutbox[0];
    if (sendWsEnvelope(next.type, next.payload)) {
      state.pendingOutbox.shift();
    } else {
      break;
    }
  }
}

async function findMuseTab() {
  const tabs = await chrome.tabs.query({ url: 'https://muse.ai/*' });
  if (!tabs || tabs.length === 0) {
    state.museTabId = null;
    state.tabState = {
      ...state.tabState,
      connected: false,
      tabId: null
    };
    return null;
  }

  // Prefer pinned or active Muse tab
  const chosen =
    tabs.find((t) => t.id === state.museTabId) ||
    tabs.find((t) => t.pinned && t.active) ||
    tabs.find((t) => t.pinned) ||
    tabs.find((t) => t.active) ||
    tabs[0];

  state.museTabId = chosen.id;

  // Prevent Edge Sleeping Tabs / automatic discarding of the active Muse tab
  try {
    if (chosen.autoDiscardable !== false) {
      await chrome.tabs.update(chosen.id, { autoDiscardable: false });
    }
  } catch {
    // Non-fatal on browsers/policies that disallow modifying autoDiscardable
  }

  return chosen;
}

async function sendToMuseTab(message) {
  const tab = await findMuseTab();
  if (!tab || !tab.id) {
    return { ok: false, error: '未找到已打开的 https://muse.ai 标签页，请在 Edge 中保持 Muse 页面打开。' };
  }

  try {
    const res = await chrome.tabs.sendMessage(tab.id, message);
    return res || { ok: false, error: 'Muse 页面未响应，请刷新 muse.ai 标签页后重试。' };
  } catch (err) {
    return {
      ok: false,
      error: `无法通信到 Muse 页面 (${err?.message || 'content script 未就绪'})，请刷新 muse.ai 标签页。`
    };
  }
}

async function syncStateToMuseTab() {
  const tab = await findMuseTab();
  if (!tab || !tab.id) return;
  try {
    const res = await chrome.tabs.sendMessage(tab.id, {
      type: 'bg.sync_state',
      payload: {
        config: state.config,
        selectors: state.selectors,
        killSwitch: state.killSwitch,
        recentEchoHashes: state.recentEchoHashes
      }
    });
    if (res && res.ok && res.tabState) {
      updateTabState(tab, res.tabState);
    }
  } catch {
    // Content script may still be loading
  }
}

function updateTabState(tab, partial) {
  state.tabState = {
    ...state.tabState,
    ...(partial || {}),
    connected: true,
    extensionId: chrome.runtime.id,
    tabId: tab?.id ?? partial?.tabId ?? state.museTabId,
    url: tab?.url ?? partial?.url ?? state.tabState.url,
    title: tab?.title ?? partial?.title ?? state.tabState.title,
    lastSeenAt: new Date().toISOString()
  };
  sendWsEnvelope('ext.tab_state', state.tabState);
  updateActionBadge();
}

function scheduleReconnect() {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (!state.token) return;
  const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(state.reconnectAttempts, 5)));
  state.reconnectAttempts++;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

function disconnectWebSocket() {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.ws) {
    try {
      state.ws.onopen = null;
      state.ws.onclose = null;
      state.ws.onerror = null;
      state.ws.onmessage = null;
      state.ws.close();
    } catch {
      // ignore
    }
    state.ws = null;
  }
  state.wsStatus = 'disconnected';
  state.lastWsActivityAt = 0;
  updateActionBadge();
}

function ensureWsAlive() {
  if (!state.token) {
    updateActionBadge();
    return;
  }
  if (
    state.ws &&
    state.ws.readyState === WebSocket.OPEN &&
    state.lastWsActivityAt > 0 &&
    Date.now() - state.lastWsActivityAt > WS_ZOMBIE_TIMEOUT_MS
  ) {
    state.wsLastError = '心跳超时，正在重建连接…';
    disconnectWebSocket();
    state.reconnectAttempts = 0;
    connectWebSocket();
    return;
  }
  if (!state.ws || state.ws.readyState === WebSocket.CLOSED) {
    connectWebSocket();
  }
}

async function connectWebSocket() {
  if (!state.token) {
    state.wsStatus = 'disconnected';
    state.wsLastError = '尚未配置本地 Daemon Token';
    updateActionBadge();
    return;
  }
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  state.wsStatus = 'connecting';
  state.wsLastError = '';
  updateActionBadge();
  const url = buildWsUrl(state.daemonUrl, state.token);

  let ws;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    state.wsStatus = 'disconnected';
    state.wsLastError = err?.message || 'WebSocket 创建失败';
    updateActionBadge();
    scheduleReconnect();
    return;
  }

  state.ws = ws;

  ws.onopen = async () => {
    state.wsStatus = 'connected';
    state.wsLastError = '';
    state.wsConnectedAt = new Date().toISOString();
    state.lastWsActivityAt = Date.now();
    state.autoPairRetriedToken = '';
    state.reconnectAttempts = 0;

    await findMuseTab();
    await syncStateToMuseTab();

    const manifest = chrome.runtime.getManifest();
    sendWsEnvelope('ext.hello', {
      ...state.tabState,
      extensionId: chrome.runtime.id,
      version: manifest.version,
      tabState: state.tabState
    });
    flushPendingOutbox();
    updateActionBadge();
  };

  ws.onmessage = (event) => {
    state.lastWsActivityAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(String(event.data || ''));
    } catch {
      return;
    }
    handleDaemonMessage(msg).catch(() => {});
  };

  ws.onerror = () => {
    state.wsLastError = '无法连接到本地 Bridge Daemon (127.0.0.1)';
  };

  ws.onclose = (ev) => {
    if (state.ws === ws) {
      state.ws = null;
    }
    state.lastWsActivityAt = 0;
    if (ev && (ev.code === 1008 || ev.code === 4003)) {
      state.wsStatus = 'auth_error';
      state.wsLastError = 'Token 认证失败，请检查本地 Bearer Token';
      const failedToken = state.token;
      if (failedToken !== state.autoPairRetriedToken) {
        state.autoPairRetriedToken = failedToken;
        tryLoadLocalPairFile(true).then((loaded) => {
          if (loaded && state.token && state.token !== failedToken) {
            state.reconnectAttempts = 0;
            state.wsLastError = '';
            connectWebSocket();
          }
        }).catch(() => {});
      }
    } else if (ev && ev.code === 4001) {
      state.wsStatus = 'disconnected';
      state.wsLastError = '旧连接已被新连接替换 (code=4001)';
    } else {
      state.wsStatus = 'disconnected';
      if (!state.wsLastError) {
        state.wsLastError = `连接已断开 (code=${ev?.code ?? 'unknown'})`;
      }
    }
    updateActionBadge();
    scheduleReconnect();
  };
}

async function handleDaemonMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const type = msg.type;
  const payload = msg.payload || {};

  if (type === 'daemon.ping') {
    sendWsEnvelope('ext.pong', { replyTo: msg.id, ts: Date.now() });
    return;
  }

  if (type === 'daemon.bridge_activity') {
    await sendToMuseTab({ type: 'bg.bridge_activity', payload });
    return;
  }

  if (type === 'daemon.welcome' || type === 'daemon.config_update') {
    if (payload.config) {
      state.config = mergeConfig(state.config, payload.config);
    }
    if (payload.selectors && typeof payload.selectors === 'object') {
      state.selectors = { ...state.selectors, ...payload.selectors };
      await chrome.storage.local.set({ selectors: state.selectors });
    }
    if (typeof payload.killSwitch === 'boolean') {
      state.killSwitch = payload.killSwitch;
    }
    if (Array.isArray(payload.recentEchoHashes)) {
      state.recentEchoHashes = payload.recentEchoHashes.slice(-500);
    }
    await chrome.storage.local.set({ config: state.config });
    await syncStateToMuseTab();
    updateActionBadge();
    return;
  }

  if (type === 'daemon.cmd') {
    const cmd = payload.cmd || msg.cmd;
    const args = payload.args || {};

    if (cmd === 'update_selectors') {
      const nextSelectors = args.selectors && typeof args.selectors === 'object' ? args.selectors : args;
      state.selectors = { ...state.selectors, ...nextSelectors };
      await chrome.storage.local.set({ selectors: state.selectors });
      await syncStateToMuseTab();
      sendWsEnvelope('ext.response', {
        replyTo: msg.id,
        ok: true,
        data: { selectors: state.selectors }
      });
      return;
    }

    const res = await sendToMuseTab({
      type: 'bg.cmd',
      cmd,
      args,
      requestId: msg.id
    });

    if (cmd === 'inspect_dom' && res?.ok && res?.data?.snapshot) {
      state.lastDomSnapshot = res.data;
    }

    sendWsEnvelope('ext.response', {
      replyTo: msg.id,
      ok: Boolean(res?.ok),
      data: res?.ok ? res.data : undefined,
      error: res?.ok ? undefined : (res?.error || 'Extension command failed')
    });
  }
}

async function daemonFetch(path, options = {}) {
  const url = `${normalizeDaemonUrl(state.daemonUrl)}${path}`;
  const headers = { ...(options.headers || {}) };
  if (state.token && !options.noAuth) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, data: json };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleRuntimeMessage(message, sender)
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});

async function handleRuntimeMessage(message, sender) {
  if (!message || typeof message !== 'object') {
    return { ok: false, error: 'Invalid message' };
  }

  await ensureInitialized();

  // Messages from content.js
  if (message.type === 'content.ready') {
    if (sender?.tab?.id) {
      state.museTabId = sender.tab.id;
      try {
        await chrome.tabs.update(sender.tab.id, { autoDiscardable: false });
      } catch {
        // ignore
      }
    }
    if (message.tabState) {
      updateTabState(sender?.tab, message.tabState);
    }
    ensureWsAlive();
    return {
      ok: true,
      state: {
        config: state.config,
        selectors: state.selectors,
        killSwitch: state.killSwitch,
        recentEchoHashes: state.recentEchoHashes
      }
    };
  }

  if (message.type === 'content.tab_state') {
    updateTabState(sender?.tab, message.payload);
    return { ok: true };
  }

  if (message.type === 'content.heartbeat') {
    if (sender?.tab?.id) {
      state.museTabId = sender.tab.id;
    }
    if (message.payload) {
      state.tabState = {
        ...state.tabState,
        ...message.payload,
        connected: true,
        extensionId: chrome.runtime.id,
        tabId: sender?.tab?.id ?? message.payload.tabId ?? state.museTabId,
        url: sender?.tab?.url ?? message.payload.url ?? state.tabState.url,
        title: sender?.tab?.title ?? message.payload.title ?? state.tabState.title,
        lastSeenAt: new Date().toISOString()
      };
    }
    ensureWsAlive();
    updateActionBadge();
    return { ok: true, wsStatus: state.wsStatus };
  }

  if (message.type === 'content.page_loaded') {
    updateTabState(sender?.tab, message.payload);
    sendOrQueueWsEnvelope('ext.page_loaded', state.tabState, 'page_loaded');
    return { ok: true };
  }

  if (message.type === 'content.task_progress') {
    sendWsEnvelope('ext.task_progress', message.payload);
    return { ok: true };
  }

  if (message.type === 'content.abort_bridge') {
    sendWsEnvelope('ext.abort_bridge', message.payload || {});
    return { ok: true };
  }

  if (message.type === 'content.sync_protocol') {
    sendWsEnvelope('ext.sync_protocol', message.payload || {});
    return { ok: true };
  }

  if (message.type === 'content.update_ui_config') {
    const p = message.payload || {};
    state.config = mergeConfig(state.config, { ui: p });
    await chrome.storage.local.set({ config: state.config });
    sendWsEnvelope('ext.update_ui_config', p);
    return { ok: true };
  }

  if (message.type === 'content.task_complete') {
    if (!state.token) {
      return { ok: false, error: 'Missing token', retryable: true };
    }
    const dedupKey = message.payload?.taskId || '';
    const res = sendOrQueueWsEnvelope('ext.task_complete', message.payload, dedupKey);
    return { ok: true, ...res };
  }

  if (message.type === 'content.reverse_trigger') {
    if (!state.token) {
      return { ok: false, error: 'Missing token', retryable: true };
    }
    const dedupKey = message.payload?.triggerMessageId || '';
    const res = sendOrQueueWsEnvelope('ext.reverse_trigger', message.payload, dedupKey);
    return { ok: true, ...res };
  }

  if (message.type === 'content.bound_thread_learned') {
    const boundName = String(message.payload?.boundSideChat || state.config.boundSideChat || 'AGY-Bridge').trim();
    const key = boundName.toLowerCase();
    const cleanPath = String(message.payload?.threadPath || '').trim().replace(/\/+$/, '');
    if (key && /^\/(?:thread|chat)\/[^/\s?#]+$/i.test(cleanPath)) {
      if (state.config.boundThreadPaths?.[key] !== cleanPath) {
        state.config.boundThreadPaths = {
          ...(state.config.boundThreadPaths || {}),
          [key]: cleanPath
        };
        await chrome.storage.local.set({ config: state.config });
      }
      if (state.token) {
        sendOrQueueWsEnvelope(
          'ext.bound_thread_learned',
          { boundSideChat: boundName, threadPath: cleanPath },
          `${key}:${cleanPath}`
        );
      }
    }
    return { ok: true };
  }

  if (message.type === 'content.selectors_calibrated') {
    const selectors = message.payload?.selectors || {};
    state.selectors = { ...state.selectors, ...selectors };
    await chrome.storage.local.set({ selectors: state.selectors });
    sendOrQueueWsEnvelope('ext.selectors_calibrated', { selectors: state.selectors }, 'selectors');
    return { ok: true };
  }

  // Messages from popup.js
  if (message.type === 'popup.get_state') {
    await findMuseTab();
    await syncStateToMuseTab();
    return {
      ok: true,
      state: {
        daemonUrl: state.daemonUrl,
        hasToken: Boolean(state.token),
        token: state.token,
        wsStatus: state.wsStatus,
        wsLastError: state.wsLastError,
        wsConnectedAt: state.wsConnectedAt,
        killSwitch: state.killSwitch,
        config: state.config,
        selectors: state.selectors,
        tabState: state.tabState,
        lastDomSnapshot: state.lastDomSnapshot
      }
    };
  }

  if (message.type === 'popup.save_settings') {
    state.daemonUrl = normalizeDaemonUrl(message.daemonUrl);
    if (typeof message.token === 'string') {
      state.token = message.token.trim();
    }
    if (typeof message.boundSideChat === 'string' && message.boundSideChat.trim()) {
      state.config.boundSideChat = message.boundSideChat.trim();
    }
    if (typeof message.strictSideChat === 'boolean') {
      state.config.strictSideChat = message.strictSideChat;
    }
    if (typeof message.cleanChatMode === 'boolean') {
      state.config.ui = { ...(state.config.ui || {}), cleanChatMode: message.cleanChatMode };
    }
    await chrome.storage.local.set({
      daemonUrl: state.daemonUrl,
      token: state.token,
      config: state.config
    });
    if (state.token) {
      try {
        await daemonFetch('/api/v1/config', {
          method: 'PUT',
          body: {
            boundSideChat: state.config.boundSideChat,
            strictSideChat: state.config.strictSideChat,
            ...(typeof message.cleanChatMode === 'boolean' ? { ui: { cleanChatMode: message.cleanChatMode } } : {})
          }
        });
      } catch {
        // Ignore if daemon is currently offline
      }
    }
    disconnectWebSocket();
    state.reconnectAttempts = 0;
    await connectWebSocket();
    await syncStateToMuseTab();
    updateActionBadge();
    return { ok: true, wsStatus: state.wsStatus };
  }

  if (message.type === 'popup.bind_current_thread') {
    const tab = await findMuseTab();
    if (!tab || !tab.url) {
      return { ok: false, error: '未找到已打开的 https://muse.ai 标签页，请先打开 Muse 旁聊。' };
    }
    let pathname = '';
    try {
      pathname = new URL(tab.url).pathname.replace(/\/+$/, '');
    } catch {
      pathname = '';
    }
    if (!/^\/(?:thread|chat)\/[^/\s?#]+$/i.test(pathname)) {
      return {
        ok: false,
        error: `当前页面路径 (${pathname || '/'}) 不是旁聊线程页，请先进入某个 /thread/... 旁聊后再绑定。`
      };
    }
    const boundName = String(state.config.boundSideChat || 'AGY-Bridge').trim() || 'AGY-Bridge';
    const key = boundName.toLowerCase();
    state.config.boundThreadPaths = {
      ...(state.config.boundThreadPaths || {}),
      [key]: pathname
    };
    await chrome.storage.local.set({ config: state.config });

    let syncedToDaemon = false;
    if (state.token) {
      try {
        const putRes = await daemonFetch('/api/v1/config', {
          method: 'PUT',
          body: {
            boundThreadPaths: state.config.boundThreadPaths
          }
        });
        syncedToDaemon = Boolean(putRes.ok);
      } catch {
        // Fallback via WS outbox
      }
      if (!syncedToDaemon) {
        sendOrQueueWsEnvelope(
          'ext.bound_thread_learned',
          { boundSideChat: boundName, threadPath: pathname },
          `${key}:${pathname}`
        );
      }
    }
    await syncStateToMuseTab();
    updateActionBadge();
    return { ok: true, boundSideChat: boundName, threadPath: pathname, syncedToDaemon };
  }

  if (message.type === 'popup.test_connection') {
    try {
      const health = await daemonFetch('/api/v1/health', { noAuth: true });
      if (!health.ok) {
        return { ok: false, error: `Daemon /api/v1/health 返回 HTTP ${health.status}` };
      }
      if (!state.token) {
        return { ok: false, error: 'Daemon 在线，但尚未填写 Bearer Token。' };
      }
      const status = await daemonFetch('/api/v1/status');
      if (!status.ok) {
        return { ok: false, error: `Token 校验失败 (HTTP ${status.status})，请重新从控制台复制 Token。` };
      }
      state.killSwitch = Boolean(status.data?.killSwitch);
      if (status.data?.config) {
        state.config = mergeConfig(state.config, status.data.config);
      }
      if (state.wsStatus !== 'connected') {
        connectWebSocket();
      }
      return { ok: true, status: status.data };
    } catch (err) {
      return { ok: false, error: `无法访问 ${state.daemonUrl}：请确认 Bridge Daemon 已启动 (${err?.message || 'network error'})` };
    }
  }

  if (message.type === 'popup.bootstrap_token') {
    try {
      const loadedPair = await tryLoadLocalPairFile(true);
      if (loadedPair && state.token) {
        disconnectWebSocket();
        state.reconnectAttempts = 0;
        await connectWebSocket();
        updateActionBadge();
        return { ok: true, token: state.token, source: 'local-pair' };
      }
      const res = await daemonFetch('/api/v1/bootstrap', { noAuth: true });
      if (res.ok && res.data && typeof res.data.token === 'string' && res.data.token.length >= 16) {
        state.token = res.data.token.trim();
        await chrome.storage.local.set({ token: state.token });
        disconnectWebSocket();
        state.reconnectAttempts = 0;
        await connectWebSocket();
        return { ok: true, token: state.token };
      }
      return {
        ok: false,
        error: '出于安全策略，本地服务拒绝跨源自动读取 Token。请打开控制台 Dashboard 点击「复制 Token」，或运行 doctor.ps1 / muse-ctl.mjs token 后粘贴到此处。'
      };
    } catch (err) {
      return {
        ok: false,
        error: `无法连接本地服务 (${err?.message || 'offline'})，请先运行 scripts/start-daemon.ps1。`
      };
    }
  }

  if (message.type === 'popup.toggle_kill_switch') {
    const enable = Boolean(message.enabled);
    state.killSwitch = enable;
    if (enable) {
      // Abort generation locally in Muse tab immediately too
      await sendToMuseTab({ type: 'bg.cmd', cmd: 'abort_generation', args: { reason: 'kill_switch' } });
    }
    await syncStateToMuseTab();
    updateActionBadge();
    if (state.token) {
      try {
        if (enable) {
          await daemonFetch('/api/v1/control/abort', {
            method: 'POST',
            body: { enableKillSwitch: true, reason: 'Popup Kill Switch' }
          });
        } else {
          await daemonFetch('/api/v1/control/kill-switch', {
            method: 'POST',
            body: { enabled: false, reason: 'Popup Resume' }
          });
        }
      } catch {
        // Still keep local killSwitch state active
      }
    }
    return { ok: true, killSwitch: state.killSwitch };
  }

  if (message.type === 'popup.start_picker') {
    const tab = await findMuseTab();
    if (!tab) {
      return { ok: false, error: '未找到 https://muse.ai 标签页，请先打开 Muse。' };
    }
    try {
      await chrome.tabs.update(tab.id, { active: true });
    } catch {
      // ignore
    }
    return await sendToMuseTab({ type: 'bg.cmd', cmd: 'start_picker', args: {} });
  }

  if (message.type === 'popup.inspect_dom') {
    const res = await sendToMuseTab({ type: 'bg.cmd', cmd: 'inspect_dom', args: {} });
    if (res?.ok && res?.data) {
      state.lastDomSnapshot = res.data;
    }
    return res;
  }

  if (message.type === 'popup.focus_muse_tab') {
    const tab = await findMuseTab();
    if (!tab) {
      await chrome.tabs.create({ url: 'https://muse.ai/' });
      return { ok: true, created: true };
    }
    await chrome.tabs.update(tab.id, { active: true });
    return { ok: true, tabId: tab.id };
  }

  if (message.type === 'popup.open_dashboard') {
    await chrome.tabs.create({ url: `${normalizeDaemonUrl(state.daemonUrl)}/` });
    return { ok: true };
  }

  return { ok: false, error: `Unknown message type: ${message.type}` };
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== WATCHDOG_ALARM) return;
  await ensureInitialized();
  await loadStoredSettings();
  await findMuseTab();
  ensureWsAlive();
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendWsEnvelope('ext.tab_state', state.tabState);
    flushPendingOutbox();
  }
  updateActionBadge();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === state.museTabId) {
    state.museTabId = null;
    state.tabState = {
      ...state.tabState,
      connected: false,
      tabId: null,
      lastSeenAt: new Date().toISOString()
    };
    sendWsEnvelope('ext.tab_state', state.tabState);
    updateActionBadge();
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (tab?.url && tab.url.startsWith('https://muse.ai/') && changeInfo.status === 'complete') {
    state.museTabId = tabId;
    try {
      await chrome.tabs.update(tabId, { autoDiscardable: false });
    } catch {
      // ignore
    }
    await syncStateToMuseTab();
    updateActionBadge();
  }
});

async function bootstrapServiceWorker() {
  await loadStoredSettings();
  if (!state.token) {
    await tryLoadLocalPairFile(false);
  }
  try {
    await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
  } catch {
    try {
      await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
    } catch {
      // ignore
    }
  }
  await findMuseTab();
  updateActionBadge();
  if (state.token) {
    await connectWebSocket();
  }
}

function ensureInitialized() {
  if (!initPromise) {
    initPromise = bootstrapServiceWorker().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  ensureInitialized().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensureInitialized().catch(() => {});
});

ensureInitialized().catch(() => {});
