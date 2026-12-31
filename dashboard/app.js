// Antigravity <-> Muse Bidirectional Bridge Dashboard
// Zero build step, pure vanilla ES module, XSS-safe DOM rendering.

const STORAGE_TOKEN_KEY = 'muse_bridge_token';
const MAX_LOG_ITEMS = 500;

const SELECTOR_FIELDS = [
  'input',
  'sendButton',
  'messageList',
  'messageItem',
  'stopButton',
  'sideChatTitle',
  'quickReplyContainer',
  'toolActivity',
];

const state = {
  token: sessionStorage.getItem(STORAGE_TOKEN_KEY) || '',
  status: null,
  config: null,
  selectors: null,
  sessions: [],
  reverseTasks: [],
  logs: [],
  logFilter: 'all',
  logSearch: '',
  logAutoScroll: true,
  lastForwardTaskId: '',
  lastSuggestedSelectors: null,
  eventSource: null,
  sseState: 'disconnected', // connected | reconnecting | disconnected
  sseReconnectTimer: null,
  pollTimer: null,
};

// ---------- Safe DOM Helpers ----------

function $(id) {
  return document.getElementById(id);
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(props)) {
    if (val === undefined || val === null) continue;
    if (key === 'className') {
      node.className = val;
    } else if (key === 'text') {
      node.textContent = String(val);
    } else if (key === 'dataset') {
      for (const [dk, dv] of Object.entries(val)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else {
      node.setAttribute(key, String(val));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === undefined || child === null) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtDateTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return `${d.toLocaleDateString('zh-CN')} ${d.toLocaleTimeString('zh-CN', { hour12: false })}`;
}

function fmtDuration(ms) {
  if (ms === undefined || ms === null || Number.isNaN(Number(ms))) return '-';
  const n = Number(ms);
  if (n < 1000) return `${Math.round(n)} ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)} s`;
  const mins = Math.floor(n / 60000);
  const secs = Math.round((n % 60000) / 1000);
  return `${mins}m ${secs}s`;
}

function truncateText(text, maxLen = 400) {
  if (!text) return '';
  const str = String(text);
  return str.length > maxLen ? `${str.slice(0, maxLen)}...` : str;
}

function statusBadgeClass(status) {
  const s = String(status || '').toLowerCase();
  if (['completed', 'done', 'ok', 'idle', 'closed', 'matched'].includes(s)) return 'badge-ok';
  if (['running', 'busy', 'pending', 'queued', 'active', 'forward_busy', 'reverse_busy', 'waiting'].includes(s)) return 'badge-busy';
  if (['timeout', 'aborted', 'warn', 'auth_required'].includes(s)) return 'badge-warn';
  if (['error', 'failed', 'killed'].includes(s)) return 'badge-bad';
  return '';
}

// ---------- Toast & Clipboard ----------

function showToast(message, type = 'ok', durationMs = 3600) {
  const container = $('toast-container');
  const toast = el('div', { className: `toast ${type}`, text: message });
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, durationMs);
}

async function copyText(text, label = '内容') {
  if (!text) {
    showToast(`没有可复制的${label}`, 'warn');
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast(`已复制${label}`, 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(`已复制${label}`, 'ok');
    } catch {
      showToast(`复制失败，请手动复制`, 'err');
    } finally {
      ta.remove();
    }
  }
}

// ---------- API Client ----------

async function bootstrapToken({ silent = false } = {}) {
  try {
    const res = await fetch('/api/v1/bootstrap', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data || !data.token) {
      throw new Error('响应中未包含 token');
    }
    setToken(data.token);
    if (data.port) {
      $('daemon-endpoint').textContent = `127.0.0.1:${data.port}${data.version ? ` · v${data.version}` : ''}`;
    }
    if (!silent) {
      showToast('已自动获取本地 Bridge Token', 'ok', 2200);
    }
    return data.token;
  } catch (err) {
    if (!silent) {
      showToast(`自动 Bootstrap 失败 (${err.message})，请手动输入 Token`, 'warn', 4500);
      openTokenModal();
    }
    return null;
  }
}

function setToken(token) {
  state.token = (token || '').trim();
  if (state.token) {
    sessionStorage.setItem(STORAGE_TOKEN_KEY, state.token);
  } else {
    sessionStorage.removeItem(STORAGE_TOKEN_KEY);
  }
  const input = $('modal-token-input');
  if (input && document.activeElement !== input) {
    input.value = state.token;
  }
}

async function apiFetch(path, options = {}, retryAuth = true) {
  const headers = new Headers(options.headers || {});
  if (state.token) {
    headers.set('Authorization', `Bearer ${state.token}`);
  }
  if (options.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res;
  try {
    res = await fetch(path, {
      ...options,
      headers,
      body: options.body !== undefined && typeof options.body !== 'string'
        ? JSON.stringify(options.body)
        : options.body,
    });
  } catch (networkErr) {
    throw new Error(`无法连接本地 Daemon (${networkErr.message})`);
  }

  if (res.status === 401 && retryAuth) {
    const refreshed = await bootstrapToken({ silent: true });
    if (refreshed) {
      return apiFetch(path, options, false);
    }
    openTokenModal();
    throw new Error('鉴权失败 (401)，请检查本地 Bearer Token');
  }

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!res.ok) {
    const errMsg = data?.error || data?.message || `请求失败 (${res.status})`;
    const err = new Error(errMsg);
    err.status = res.status;
    err.data = data;
    throw err;
  }

  return data;
}

// ---------- SSE Live Stream ----------

function updateSsePill(sseState) {
  state.sseState = sseState;
  const pill = $('pill-sse');
  const val = $('val-sse');
  pill.classList.remove('ok', 'warn', 'bad', 'busy');
  if (sseState === 'connected') {
    pill.classList.add('ok');
    val.textContent = '已连接';
  } else if (sseState === 'reconnecting') {
    pill.classList.add('warn');
    val.textContent = '重连中...';
  } else {
    pill.classList.add('bad');
    val.textContent = '未连接';
  }
}

function connectSSE() {
  if (state.sseReconnectTimer) {
    clearTimeout(state.sseReconnectTimer);
    state.sseReconnectTimer = null;
  }
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  if (!state.token) {
    updateSsePill('disconnected');
    return;
  }

  updateSsePill('reconnecting');
  const url = `/api/v1/events?token=${encodeURIComponent(state.token)}`;
  const es = new EventSource(url);
  state.eventSource = es;

  es.onopen = () => {
    updateSsePill('connected');
  };

  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED) {
      updateSsePill('disconnected');
      state.sseReconnectTimer = setTimeout(async () => {
        await bootstrapToken({ silent: true });
        connectSSE();
      }, 3000);
    } else {
      updateSsePill('reconnecting');
    }
  };

  es.addEventListener('status', (evt) => {
    const payload = parseEventJson(evt.data);
    if (payload) {
      applyStatus(payload);
    }
  });

  es.addEventListener('log', (evt) => {
    const payload = parseEventJson(evt.data);
    if (payload) {
      appendLogEntry(payload);
    }
  });

  es.addEventListener('forward_update', (evt) => {
    const payload = parseEventJson(evt.data);
    if (payload) {
      handleForwardSse(payload);
    }
  });

  es.addEventListener('reverse_update', (evt) => {
    const payload = parseEventJson(evt.data);
    if (payload) {
      handleReverseSse(payload);
    }
  });

  es.addEventListener('dom_snapshot', (evt) => {
    const payload = parseEventJson(evt.data);
    if (payload) {
      renderDomInspection(payload);
    }
  });

  es.onmessage = (evt) => {
    const payload = parseEventJson(evt.data);
    if (payload && payload.lockState) {
      applyStatus(payload);
    }
  };
}

function parseEventJson(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ---------- Data Loading ----------

async function loadInitialData() {
  const results = await Promise.allSettled([
    refreshStatus(),
    loadConfig(),
    loadSelectors(),
    loadLogs(),
    loadForwardSessions(),
    loadReverseTasks(),
  ]);

  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length === results.length) {
    markDaemonOffline();
  }
}

function markDaemonOffline() {
  const pill = $('pill-daemon');
  pill.classList.remove('ok', 'warn', 'busy');
  pill.classList.add('bad');
  $('val-daemon').textContent = '离线 / 不可达';
}

async function refreshStatus() {
  const data = await apiFetch('/api/v1/status');
  applyStatus(data);
  return data;
}

async function loadConfig() {
  const data = await apiFetch('/api/v1/config');
  const cfg = data?.config || data;
  state.config = cfg;
  populateConfigForm(cfg);
  return cfg;
}

async function loadSelectors() {
  const data = await apiFetch('/api/v1/selectors');
  const sel = data?.selectors || data;
  state.selectors = sel;
  populateSelectorsForm(sel);
  return sel;
}

async function loadLogs() {
  const data = await apiFetch('/api/v1/logs?limit=100');
  const list = Array.isArray(data) ? data : (data?.logs || data?.entries || []);
  state.logs = list.slice(-MAX_LOG_ITEMS);
  renderLogs();
  return state.logs;
}

async function loadForwardSessions() {
  try {
    const data = await apiFetch('/api/v1/forward/sessions');
    const list = Array.isArray(data)
      ? data
      : (data?.sessions || data?.recentForwardSessions || []);
    state.sessions = list;
    renderForwardWorkspace();
  } catch {
    // Fallback to status payload if endpoint unavailable
  }
}

async function loadReverseTasks() {
  try {
    const data = await apiFetch('/api/v1/reverse/tasks');
    const list = Array.isArray(data)
      ? data
      : (data?.tasks || data?.recentReverseTasks || []);
    state.reverseTasks = list;
    renderReverseWorkspace();
  } catch {
    // Fallback to status payload if endpoint unavailable
  }
}

// ---------- State Application & Rendering ----------

function applyStatus(status) {
  if (!status || typeof status !== 'object') return;
  state.status = status;

  // Daemon pill
  const daemonPill = $('pill-daemon');
  daemonPill.classList.remove('bad', 'warn', 'busy');
  daemonPill.classList.add('ok');
  $('val-daemon').textContent = '在线';

  // Extension pill
  const ext = status.extension || {};
  const extPill = $('pill-extension');
  extPill.classList.remove('ok', 'warn', 'bad', 'busy');
  if (ext.connected) {
    extPill.classList.add(ext.busy ? 'busy' : 'ok');
    $('val-extension').textContent = ext.busy ? '已连接 (忙碌)' : '已连接';
  } else {
    extPill.classList.add('bad');
    $('val-extension').textContent = '未连接';
  }

  // SideChat pill
  const boundName = ext.sideChatName || status.config?.boundSideChat || state.config?.boundSideChat || 'AGY-Bridge';
  $('val-sidechat-name').textContent = boundName;
  const sidePill = $('pill-sidechat');
  sidePill.classList.remove('ok', 'warn', 'bad', 'busy');
  if (!ext.connected) {
    sidePill.classList.add('warn');
    $('val-sidechat').textContent = '等待扩展';
  } else if (ext.sideChatMatched) {
    sidePill.classList.add('ok');
    $('val-sidechat').textContent = ext.calibrated ? '已匹配 · 已校准' : '已匹配 · 未校准';
  } else {
    sidePill.classList.add('warn');
    $('val-sidechat').textContent = '未匹配旁聊';
  }

  // DOM badge
  const domBadge = $('badge-dom');
  if (ext.connected && !ext.calibrated) {
    domBadge.classList.remove('hidden');
  } else {
    domBadge.classList.add('hidden');
  }

  // Lock state pill
  const lock = status.lockState || 'IDLE';
  const lockPill = $('pill-lock');
  lockPill.classList.remove('ok', 'warn', 'bad', 'busy');
  $('val-lock').textContent = lock;
  if (lock === 'IDLE') lockPill.classList.add('ok');
  else if (lock === 'ABORTED') lockPill.classList.add('bad');
  else lockPill.classList.add('busy');

  // Kill switch UI
  const killActive = Boolean(status.killSwitch);
  const killBtn = $('btn-kill-switch');
  killBtn.classList.toggle('active', killActive);
  killBtn.setAttribute('aria-pressed', String(killActive));

  // Muse Memory protocol sync badge
  const syncBadge = $('protocol-sync-badge');
  const syncBtn = $('btn-sync-protocol');
  const psync = status.protocolSync || null;
  if (syncBadge && psync) {
    syncBadge.classList.remove('ok', 'warn', 'bad', 'busy');
    if (psync.inFlight) {
      syncBadge.classList.add('busy');
      syncBadge.textContent = `⏳ 正在写入 Muse 记忆 (v${psync.currentVersion})…`;
    } else if (psync.upToDate) {
      syncBadge.classList.add('ok');
      syncBadge.textContent = `✅ 已写入 Muse 记忆 (v${psync.currentVersion})`;
    } else {
      syncBadge.classList.add('warn');
      syncBadge.textContent = `⚠️ 待同步至 Muse 记忆 (v${psync.currentVersion})`;
    }
  }
  if (syncBtn && psync) {
    syncBtn.disabled = Boolean(psync.inFlight);
    syncBtn.textContent = psync.inFlight ? '⏳ 正在写入记忆…' : '🧠 一键写入/更新 Muse 记忆';
  }
  renderWebUpdateUi(status.update, status.version);
  killBtn.textContent = killActive ? '🛑 紧急停止已激活 (点击解除)' : '🛑 紧急停止 (Kill Switch)';
  $('kill-switch-banner').classList.toggle('hidden', !killActive);

  // agy.exe auth pill & banner
  const agy = status.agyHealth || null;
  const agyPill = $('pill-agy');
  const agyBanner = $('agy-auth-banner');
  agyPill.classList.remove('ok', 'warn', 'bad', 'busy');
  if (!agy) {
    agyPill.classList.add('warn');
    $('val-agy').textContent = '未知';
    agyBanner.classList.add('hidden');
  } else if (agy.authenticated) {
    agyPill.classList.add('ok');
    $('val-agy').textContent = agy.version ? `已登录 (${agy.version})` : '已登录';
    agyBanner.classList.add('hidden');
  } else if (!agy.installed) {
    agyPill.classList.add('bad');
    $('val-agy').textContent = '未安装 agy.exe';
    $('agy-auth-msg').textContent = agy.message || '未检测到 agy.exe，请检查路径配置：';
    $('agy-login-cmd').textContent = agy.agyPath || '%USERPROFILE%\\.gemini\\bin\\agy.exe';
    agyBanner.classList.remove('hidden');
  } else {
    agyPill.classList.add('warn');
    $('val-agy').textContent = '未登录 (需授权)';
    $('agy-auth-msg').textContent = agy.message || '请在终端运行以下命令完成一次性授权登录：';
    $('agy-login-cmd').textContent = agy.agyPath || '%USERPROFILE%\\.gemini\\bin\\agy.exe';
    agyBanner.classList.remove('hidden');
  }

  // Metrics
  const activeFwd = status.activeForwardSession || null;
  const maxRounds = activeFwd?.maxRounds || status.config?.forward?.maxRounds || state.config?.forward?.maxRounds || 5;
  const round = activeFwd?.round || 0;
  $('metric-forward-round').textContent = `${round} / ${maxRounds}`;
  $('metric-forward-session').textContent = activeFwd ? `Session: ${activeFwd.sessionId || activeFwd.id || '-'}` : '无活动会话';

  $('metric-ext-tab').textContent = ext.connected ? (ext.title || `Tab #${ext.tabId ?? '-'}`) : '未连接';
  $('metric-ext-seen').textContent = ext.lastSeenAt ? `最后心跳 ${fmtTime(ext.lastSeenAt)}` : (ext.url || '-');

  const stats = status.stats || {};
  const echoCount = stats.echoSuppressed ?? stats.echoHashesCount ?? stats.echoCount ?? (Array.isArray(status.echoHashes) ? status.echoHashes.length : 0);
  $('metric-echo-count').textContent = String(echoCount);
  const fwdTotal = stats.forwardTasksSent ?? stats.forwardTotal ?? stats.forwardTasks ?? (status.recentForwardSessions?.length || 0);
  const revTotal = stats.reverseTasksReceived ?? stats.reverseTotal ?? stats.reverseTasks ?? (status.recentReverseTasks?.length || 0);
  $('metric-total-stats').textContent = `${fwdTotal} / ${revTotal}`;

  // Sync sessions & tasks from status if available
  if (Array.isArray(status.recentForwardSessions)) {
    state.sessions = mergeById(state.sessions, status.recentForwardSessions, 'sessionId', 'id');
  }
  if (activeFwd) {
    state.sessions = mergeById(state.sessions, [activeFwd], 'sessionId', 'id', true);
  }
  if (Array.isArray(status.recentReverseTasks)) {
    state.reverseTasks = mergeById(state.reverseTasks, status.recentReverseTasks, 'taskId', 'id');
  }
  if (status.activeReverseTask) {
    state.reverseTasks = mergeById(state.reverseTasks, [status.activeReverseTask], 'taskId', 'id', true);
  }

  if (status.config && !state.config) {
    state.config = status.config;
    populateConfigForm(status.config);
  }

  renderForwardWorkspace();
  renderReverseWorkspace();
}

function mergeById(existing, incoming, keyA, keyB, prepend = false) {
  const map = new Map();
  const getKey = (item) => item?.[keyA] || item?.[keyB];
  const base = prepend ? [...incoming, ...existing] : [...existing, ...incoming];
  for (const item of base) {
    const k = getKey(item);
    if (!k) continue;
    const prev = map.get(k);
    map.set(k, prev ? { ...prev, ...item } : item);
  }
  return Array.from(map.values()).sort((a, b) => {
    const ta = new Date(a.updatedAt || a.createdAt || a.startedAt || 0).getTime();
    const tb = new Date(b.updatedAt || b.createdAt || b.startedAt || 0).getTime();
    return tb - ta;
  });
}

function handleForwardSse(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (!state.status) state.status = {};

  if ('activeForwardSession' in payload) {
    state.status.activeForwardSession = payload.activeForwardSession || null;
    if (payload.activeForwardSession) {
      state.sessions = mergeById(state.sessions, [payload.activeForwardSession], 'sessionId', 'id', true);
    }
  }
  if (Array.isArray(payload.recentForwardSessions)) {
    state.sessions = mergeById(state.sessions, payload.recentForwardSessions, 'sessionId', 'id');
  }

  // Support direct { session } or raw session object (only if NOT an eventType wrapper)
  const rawSession = payload.session || (!payload.eventType && (payload.sessionId || payload.id) && payload.status ? payload : null);
  if (rawSession) {
    state.sessions = mergeById(state.sessions, [rawSession], 'sessionId', 'id', true);
    const isActive = ['active', 'running', 'waiting', 'busy'].includes(String(rawSession.status || '').toLowerCase());
    if (isActive) {
      state.status.activeForwardSession = rawSession;
    } else if (
      state.status.activeForwardSession &&
      (state.status.activeForwardSession.sessionId === rawSession.sessionId ||
        state.status.activeForwardSession.id === rawSession.id)
    ) {
      state.status.activeForwardSession = null;
    }
  }

  if (payload.eventType === 'task_progress' && payload.progress && state.status.activeForwardSession) {
    state.status.activeForwardSession.lastProgress = payload.progress;
  }

  renderForwardWorkspace();
}

function handleReverseSse(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (!state.status) state.status = {};

  if ('activeReverseTask' in payload) {
    state.status.activeReverseTask = payload.activeReverseTask || null;
    if (payload.activeReverseTask) {
      state.reverseTasks = mergeById(state.reverseTasks, [payload.activeReverseTask], 'taskId', 'id', true);
    }
  }
  if (Array.isArray(payload.recentReverseTasks)) {
    state.reverseTasks = mergeById(state.reverseTasks, payload.recentReverseTasks, 'taskId', 'id');
  }

  // Support direct { task } or raw task object (only if NOT an eventType wrapper)
  const rawTask = payload.task || (!payload.eventType && (payload.taskId || payload.id) && payload.status ? payload : null);
  if (rawTask) {
    state.reverseTasks = mergeById(state.reverseTasks, [rawTask], 'taskId', 'id', true);
    const isRunning = ['running', 'queued', 'pending'].includes(String(rawTask.status || '').toLowerCase());
    if (isRunning) {
      state.status.activeReverseTask = rawTask;
    } else if (
      state.status.activeReverseTask &&
      (state.status.activeReverseTask.taskId === rawTask.taskId ||
        state.status.activeReverseTask.id === rawTask.id)
    ) {
      state.status.activeReverseTask = null;
    }
  }

  renderReverseWorkspace();
}

// ---------- Forward Workspace Rendering ----------

function renderForwardWorkspace() {
  const active = state.status?.activeForwardSession || state.sessions.find((s) => ['active', 'running', 'waiting'].includes(String(s.status || '').toLowerCase()));
  const activeContainer = $('active-forward-container');
  const closeBtn = $('btn-close-active-session');
  const fwdBadge = $('badge-forward');

  clearNode(activeContainer);
  if (active) {
    fwdBadge.textContent = `${active.round || 0}/${active.maxRounds || 5}`;
    fwdBadge.classList.remove('hidden');
    closeBtn.classList.remove('hidden');
    closeBtn.dataset.sessionId = active.sessionId || active.id || '';

    const round = Number(active.round || 0);
    const maxRounds = Math.max(1, Number(active.maxRounds || 5));
    const pct = Math.min(100, Math.round((round / maxRounds) * 100));

    const headerRow = el('div', { className: 'item-top' }, [
      el('div', { className: 'item-meta' }, [
        el('span', { className: 'badge badge-busy', text: active.status || 'active' }),
        el('span', { className: 'mono', text: active.sessionId || active.id || '-' }),
      ]),
      el('span', { className: 'mono', text: `Round ${round} / ${maxRounds}` }),
    ]);

    const progress = el('div', { className: 'progress-wrap' }, [
      el('div', { className: 'progress-bar', style: `width: ${pct}%` }),
    ]);

    const activeTurns = Array.isArray(active.history)
      ? active.history
      : (Array.isArray(active.turns) ? active.turns : []);
    const lastTurn = activeTurns.length > 0 ? activeTurns[activeTurns.length - 1] : null;
    const promptPreview = active.lastPrompt || lastTurn?.prompt || '';
    const replyPreview = active.lastReply || lastTurn?.reply?.content || (typeof lastTurn?.reply === 'string' ? lastTurn.reply : '') || active.lastProgress || '';

    activeContainer.appendChild(
      el('div', { className: 'item-card' }, [
        headerRow,
        progress,
        promptPreview ? el('div', {}, [
          el('span', { className: 'sub-heading', text: '最近派发任务' }),
          el('pre', { className: 'item-pre', text: truncateText(promptPreview, 600) }),
        ]) : null,
        replyPreview ? el('div', {}, [
          el('span', { className: 'sub-heading', text: '最近 Muse 回复' }),
          el('pre', { className: 'item-pre', text: truncateText(replyPreview, 1000) }),
        ]) : null,
      ])
    );
  } else {
    fwdBadge.classList.add('hidden');
    closeBtn.classList.add('hidden');
    activeContainer.appendChild(el('div', { className: 'empty-state', text: '当前没有正在运行的正向会话 (IDLE)' }));
  }

  // Recent sessions list
  const listContainer = $('recent-forward-list');
  clearNode(listContainer);
  const sessions = state.sessions.slice(0, 15);
  if (sessions.length === 0) {
    listContainer.appendChild(el('div', { className: 'empty-state', text: '暂无正向会话记录' }));
    return;
  }

  for (const s of sessions) {
    const sid = s.sessionId || s.id || '-';
    const turns = Array.isArray(s.history) ? s.history : (Array.isArray(s.turns) ? s.turns : []);
    const lastTurn = turns[turns.length - 1];
    const replyText = s.lastReply || lastTurn?.reply?.content || (typeof lastTurn?.reply === 'string' ? lastTurn.reply : '');
    const promptText = s.lastPrompt || lastTurn?.prompt || '';

    const card = el('div', { className: 'item-card' }, [
      el('div', { className: 'item-top' }, [
        el('div', { className: 'item-meta' }, [
          el('span', { className: `badge ${statusBadgeClass(s.status)}`, text: s.status || 'unknown' }),
          el('span', { className: 'mono', text: sid }),
          el('span', { className: 'badge', text: `轮次 ${s.round ?? turns.length}/${s.maxRounds ?? 5}` }),
        ]),
        el('div', { className: 'btn-group' }, [
          el('span', { className: 'item-meta', text: fmtTime(s.updatedAt || s.createdAt) }),
          el('button', {
            type: 'button',
            className: 'btn btn-sm btn-ghost',
            text: '复用 Session',
            onClick: () => {
              $('fwd-session-id').value = sid;
              showToast(`已填入 Session ID: ${sid}`, 'ok', 2000);
            },
          }),
        ]),
      ]),
      promptText ? el('p', { className: 'item-text', text: `📤 ${truncateText(promptText, 240)}` }) : null,
      replyText ? el('pre', { className: 'item-pre', text: `📥 ${truncateText(replyText, 700)}` }) : null,
    ]);
    listContainer.appendChild(card);
  }
}

function renderMuseHistory(messages) {
  const container = $('muse-history-list');
  clearNode(container);
  if (!Array.isArray(messages) || messages.length === 0) {
    container.appendChild(el('div', { className: 'empty-state', text: '旁聊内暂无消息或未连接到 Muse 标签页' }));
    return;
  }

  for (const m of messages) {
    const role = m.role || m.sender || 'unknown';
    const text = m.text || m.content || '';
    const isAssist = String(role).toLowerCase().includes('assistant') || String(role).toLowerCase().includes('muse');
    const card = el('div', { className: 'item-card' }, [
      el('div', { className: 'item-top' }, [
        el('div', { className: 'item-meta' }, [
          el('span', { className: `badge ${isAssist ? 'badge-busy' : 'badge-ok'}`, text: role }),
          m.messageId || m.id ? el('span', { className: 'mono', text: m.messageId || m.id }) : null,
        ]),
        el('span', { className: 'item-meta', text: fmtTime(m.ts || m.timestamp) }),
      ]),
      el('pre', { className: 'item-pre', text: truncateText(text, 1000) }),
    ]);
    container.appendChild(card);
  }
}

// ---------- Reverse Workspace Rendering ----------

function renderReverseWorkspace() {
  const container = $('reverse-tasks-list');
  const badge = $('badge-reverse');
  clearNode(container);

  const tasks = state.reverseTasks.slice(0, 20);
  const runningCount = tasks.filter((t) => ['running', 'queued', 'pending'].includes(String(t.status || '').toLowerCase())).length;
  if (runningCount > 0) {
    badge.textContent = String(runningCount);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  if (tasks.length === 0) {
    container.appendChild(el('div', { className: 'empty-state', text: '暂无反向控制任务' }));
    return;
  }

  for (const t of tasks) {
    const tid = t.taskId || t.id || '-';
    const st = String(t.status || 'unknown');
    const isRunning = ['running', 'queued', 'pending'].includes(st.toLowerCase());

    const actions = [];
    if (isRunning) {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-danger',
          text: '⏹ 中止此任务',
          onClick: () => abortReverseTask(tid),
        })
      );
    }

    const metaChildren = [
      el('span', { className: `badge ${statusBadgeClass(st)}`, text: st }),
      el('span', { className: 'badge', text: t.source || 'api' }),
      t.mode ? el('span', { className: 'badge', text: t.mode }) : null,
      el('span', { className: 'mono', text: tid }),
    ];

    const subMeta = [
      t.cwd ? `📁 ${t.cwd}` : null,
      t.durationMs !== undefined ? `⏱ ${fmtDuration(t.durationMs)}` : null,
      t.createdAt || t.startedAt ? `🕒 ${fmtTime(t.startedAt || t.createdAt)}` : null,
      t.conversationId ? `💬 ${t.conversationId}` : null,
    ].filter(Boolean).join('  ·  ');

    const outputPreview = t.output || t.lastProgress || t.error || '';

    const card = el('div', { className: 'item-card' }, [
      el('div', { className: 'item-top' }, [
        el('div', { className: 'item-meta' }, metaChildren),
        el('div', { className: 'btn-group' }, actions),
      ]),
      subMeta ? el('div', { className: 'item-meta mono', text: subMeta }) : null,
      t.prompt ? el('p', { className: 'item-text', text: `📝 ${truncateText(t.prompt, 320)}` }) : null,
      outputPreview ? el('pre', { className: 'item-pre', text: truncateText(outputPreview, 1200) }) : null,
    ]);
    container.appendChild(card);
  }
}

// ---------- DOM Calibration Rendering ----------

function populateSelectorsForm(sel) {
  if (!sel || typeof sel !== 'object') return;
  for (const field of SELECTOR_FIELDS) {
    const input = $(`sel-${field}`);
    if (input) {
      input.value = sel[field] || '';
    }
  }
  $('sel-updated-at').textContent = sel.updatedAt ? fmtDateTime(sel.updatedAt) : '-';
  $('sel-source').textContent = sel.source || '-';
}

function renderDomInspection(data) {
  if (!data) return;
  const suggested = data.suggestedSelectors || data.selectors || null;
  const snapshot = data.snapshot || data;

  if (suggested && typeof suggested === 'object') {
    state.lastSuggestedSelectors = suggested;
    $('dom-suggested-view').textContent = JSON.stringify(suggested, null, 2);
    $('btn-apply-suggested').classList.remove('hidden');
  } else {
    $('dom-suggested-view').textContent = '未返回建议选择器';
  }

  $('dom-snapshot-view').textContent = JSON.stringify(snapshot, null, 2);
}

// ---------- Config Form ----------

function populateConfigForm(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  $('cfg-boundSideChat').value = cfg.boundSideChat ?? 'AGY-Bridge';
  $('cfg-strictSideChat').checked = cfg.strictSideChat !== false;

  const fwd = cfg.forward || {};
  $('cfg-fwd-maxRounds').value = fwd.maxRounds ?? 5;
  $('cfg-fwd-doneSentinel').value = fwd.doneSentinel ?? '[AGY-DONE]';
  $('cfg-fwd-perTurnTimeoutMs').value = fwd.perTurnTimeoutMs ?? 300000;
  $('cfg-fwd-totalSessionTimeoutMs').value = fwd.totalSessionTimeoutMs ?? 1800000;
  $('cfg-fwd-quiescenceMs').value = fwd.quiescenceMs ?? 4000;
  $('cfg-fwd-toolQuiescenceMs').value = fwd.toolQuiescenceMs ?? 8000;

  const rev = cfg.reverse || {};
  $('cfg-rev-enabled').checked = rev.enabled !== false;
  $('cfg-rev-allowUserSlash').checked = rev.allowUserSlashCommand !== false;
  $('cfg-rev-allowMuseDelegated').checked = rev.allowMuseDelegated !== false;
  if ($('cfg-rev-silentStatusPush')) $('cfg-rev-silentStatusPush').checked = rev.silentStatusPush !== false;
  if ($('cfg-ui-cleanChatMode')) $('cfg-ui-cleanChatMode').checked = (cfg.ui?.cleanChatMode !== false);
  $('cfg-rev-agyMode').value = rev.agyMode || 'accept-edits';
  $('cfg-rev-slashPrefix').value = rev.slashPrefix || '/agy';
  $('cfg-rev-timeoutMs').value = rev.timeoutMs ?? 600000;
  $('cfg-rev-defaultCwd').value = rev.defaultCwd || '';
  $('cfg-rev-allowedWorkspaces').value = Array.isArray(rev.allowedWorkspaces)
    ? rev.allowedWorkspaces.join('\n')
    : '';

  if (!$('rev-cwd').value && rev.defaultCwd) {
    $('rev-cwd').placeholder = `默认: ${rev.defaultCwd}`;
  }
}

function collectConfigPayload() {
  const workspacesRaw = $('cfg-rev-allowedWorkspaces').value || '';
  const allowedWorkspaces = workspacesRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  return {
    boundSideChat: $('cfg-boundSideChat').value.trim() || 'AGY-Bridge',
    strictSideChat: $('cfg-strictSideChat').checked,
    forward: {
      maxRounds: Number($('cfg-fwd-maxRounds').value) || 5,
      doneSentinel: $('cfg-fwd-doneSentinel').value.trim() || '[AGY-DONE]',
      perTurnTimeoutMs: Number($('cfg-fwd-perTurnTimeoutMs').value) || 300000,
      totalSessionTimeoutMs: Number($('cfg-fwd-totalSessionTimeoutMs').value) || 1800000,
      quiescenceMs: Number($('cfg-fwd-quiescenceMs').value) || 4000,
      toolQuiescenceMs: Number($('cfg-fwd-toolQuiescenceMs').value) || 8000,
    },
    reverse: {
      enabled: $('cfg-rev-enabled').checked,
      allowUserSlashCommand: $('cfg-rev-allowUserSlash').checked,
      allowMuseDelegated: $('cfg-rev-allowMuseDelegated').checked,
      silentStatusPush: $('cfg-rev-silentStatusPush') ? $('cfg-rev-silentStatusPush').checked : true,
      agyMode: $('cfg-rev-agyMode').value,
      slashPrefix: $('cfg-rev-slashPrefix').value.trim() || '/agy',
      timeoutMs: Number($('cfg-rev-timeoutMs').value) || 600000,
      defaultCwd: $('cfg-rev-defaultCwd').value.trim(),
      allowedWorkspaces,
    },
    ui: {
      cleanChatMode: $('cfg-ui-cleanChatMode') ? $('cfg-ui-cleanChatMode').checked : true,
    },
  };
}

// ---------- Logs Rendering ----------

function appendLogEntry(entry) {
  if (!entry || typeof entry !== 'object') return;
  const sig = `${entry.ts || entry.timestamp || ''}|${entry.category || entry.scope || ''}|${entry.message || entry.msg || ''}`;
  const last = state.logs[state.logs.length - 1];
  if (last && `${last.ts || last.timestamp || ''}|${last.category || last.scope || ''}|${last.message || last.msg || ''}` === sig && entry.id && last.id === entry.id) {
    return;
  }
  state.logs.push(entry);
  if (state.logs.length > MAX_LOG_ITEMS) {
    state.logs.splice(0, state.logs.length - MAX_LOG_ITEMS);
  }
  renderLogs();
}

function matchesLogFilter(entry) {
  const filter = state.logFilter;
  const cat = String(entry.category || entry.scope || entry.source || 'system').toLowerCase();
  const level = String(entry.level || 'info').toLowerCase();
  const msg = String(entry.message || entry.msg || entry.event || '');
  const detail = entry.data || entry.meta || entry.details || null;

  if (filter !== 'all') {
    if (filter === 'error') {
      if (level !== 'error' && level !== 'fatal' && !cat.includes('error')) return false;
    } else if (!cat.includes(filter) && !msg.toLowerCase().includes(filter)) {
      return false;
    }
  }

  if (state.logSearch) {
    const q = state.logSearch.toLowerCase();
    const hay = `${cat} ${level} ${msg} ${detail ? JSON.stringify(detail) : ''}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }

  return true;
}

function renderLogs() {
  const container = $('logs-stream');
  const filtered = state.logs.filter(matchesLogFilter);
  $('badge-logs').textContent = String(state.logs.length);

  clearNode(container);
  if (filtered.length === 0) {
    container.appendChild(el('div', { className: 'empty-state', text: '暂无符合过滤条件的日志' }));
    return;
  }

  const frag = document.createDocumentFragment();
  for (const entry of filtered) {
    const level = String(entry.level || 'info').toLowerCase();
    const cat = entry.category || entry.scope || entry.source || 'bridge';
    const msg = entry.message || entry.msg || entry.event || JSON.stringify(entry);
    const detailObj = entry.data || entry.meta || entry.details || null;

    const row = el('div', { className: `log-row level-${level}` }, [
      el('span', { className: 'log-time', text: fmtTime(entry.ts || entry.timestamp) }),
      el('span', { className: 'log-cat', text: `[${cat}]` }),
      el('span', { className: 'log-msg', text: msg }),
      detailObj ? el('div', { className: 'log-detail', text: typeof detailObj === 'string' ? detailObj : JSON.stringify(detailObj) }) : null,
    ]);
    frag.appendChild(row);
  }
  container.appendChild(frag);

  if (state.logAutoScroll) {
    container.scrollTop = container.scrollHeight;
  }
}

// ---------- Actions ----------

async function toggleKillSwitch() {
  const current = Boolean(state.status?.killSwitch);
  const next = !current;
  try {
    const res = await apiFetch('/api/v1/control/kill-switch', {
      method: 'POST',
      body: { enabled: next, reason: next ? 'Dashboard manual kill switch' : 'Dashboard released kill switch' },
    });
    showToast(next ? '🛑 紧急停止 (Kill Switch) 已激活' : '✅ 紧急停止已解除', next ? 'warn' : 'ok');
    if (res?.status) applyStatus(res.status);
    else await refreshStatus();
  } catch (err) {
    showToast(`操作 Kill Switch 失败: ${err.message}`, 'err');
  }
}

async function abortCurrentTask() {
  try {
    await apiFetch('/api/v1/control/abort', {
      method: 'POST',
      body: { enableKillSwitch: false, reason: 'Dashboard manual abort' },
    });
    showToast('⏹ 已发送中断指令', 'warn');
    await refreshStatus();
  } catch (err) {
    showToast(`中断失败: ${err.message}`, 'err');
  }
}

async function resetLockState() {
  try {
    await apiFetch('/api/v1/control/reset', { method: 'POST', body: {} });
    showToast('🔄 锁状态已复位为 IDLE', 'ok');
    await refreshStatus();
  } catch (err) {
    showToast(`复位失败: ${err.message}`, 'err');
  }
}

async function abortReverseTask(taskId) {
  try {
    await apiFetch(`/api/v1/reverse/tasks/${encodeURIComponent(taskId)}/abort`, { method: 'POST', body: {} });
    showToast(`已请求中止任务 ${taskId}`, 'warn');
    await loadReverseTasks();
  } catch (err) {
    showToast(`中止任务失败: ${err.message}`, 'err');
  }
}

async function handleForwardSendSubmit(e) {
  e.preventDefault();
  const btn = $('btn-fwd-submit');
  const prompt = $('fwd-prompt').value.trim();
  if (!prompt) return;

  const sessionId = $('fwd-session-id').value.trim() || undefined;
  const maxRoundsRaw = $('fwd-max-rounds').value.trim();
  const maxRounds = maxRoundsRaw ? Number(maxRoundsRaw) : undefined;
  const appendDoneSentinel = $('fwd-append-sentinel').checked;
  const waitForReply = $('fwd-wait-reply').checked;

  btn.disabled = true;
  btn.textContent = waitForReply ? '⏳ 发送并等待 Muse 回复中...' : '🚀 发送中...';

  try {
    const res = await apiFetch('/api/v1/forward/send', {
      method: 'POST',
      body: { sessionId, prompt, maxRounds, appendDoneSentinel, waitForReply },
    });
    if (res.sessionId) {
      $('fwd-session-id').value = res.sessionId;
    }
    if (res.taskId) {
      state.lastForwardTaskId = res.taskId;
      $('btn-fwd-wait-last').classList.toggle('hidden', Boolean(waitForReply && res.reply));
    }
    renderForwardTestResult(res);
    showToast(waitForReply ? '正向测试完成并收到回复' : `任务已发送 (${res.taskId || 'ok'})`, 'ok');
    await refreshStatus();
  } catch (err) {
    renderForwardTestError(err.message);
    showToast(`正向派活失败: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '🚀 发送测试任务到 Muse';
  }
}

async function handleWaitLastForwardTask() {
  if (!state.lastForwardTaskId) return;
  const btn = $('btn-fwd-wait-last');
  btn.disabled = true;
  btn.textContent = '⏳ 等待回复中...';
  try {
    const res = await apiFetch('/api/v1/forward/wait', {
      method: 'POST',
      body: { taskId: state.lastForwardTaskId },
    });
    renderForwardTestResult({ taskId: state.lastForwardTaskId, reply: res });
    showToast('已获取 Muse 回复', 'ok');
    btn.classList.add('hidden');
  } catch (err) {
    renderForwardTestError(err.message);
    showToast(`等待回复失败: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '⏳ 等待当前任务回复';
  }
}

function renderForwardTestResult(res) {
  const box = $('fwd-test-result');
  clearNode(box);
  box.classList.remove('hidden');

  const reply = res.reply || res;
  const content = reply?.content || res.message || '';
  const codeBlocks = Array.isArray(reply?.codeBlocks) ? reply.codeBlocks : [];
  const quickReplies = Array.isArray(reply?.quickReplies) ? reply.quickReplies : [];

  box.appendChild(
    el('div', { className: 'item-top' }, [
      el('div', { className: 'item-meta' }, [
        el('span', { className: 'badge badge-ok', text: res.status || (reply?.done ? 'done' : 'sent') }),
        res.sessionId ? el('span', { className: 'mono', text: `session: ${res.sessionId}` }) : null,
        res.taskId ? el('span', { className: 'mono', text: `task: ${res.taskId}` }) : null,
      ]),
      reply?.elapsedMs !== undefined ? el('span', { className: 'item-meta mono', text: fmtDuration(reply.elapsedMs) }) : null,
    ])
  );

  if (reply?.reason) {
    box.appendChild(el('div', { className: 'item-meta', text: `完成判定原因: ${reply.reason}` }));
  }
  if (content) {
    box.appendChild(el('pre', { className: 'item-pre', text: content }));
  }
  if (codeBlocks.length > 0) {
    box.appendChild(el('div', { className: 'sub-heading', text: `提取代码块 (${codeBlocks.length})` }));
    for (const block of codeBlocks) {
      const codeStr = typeof block === 'string' ? block : (block.code || block.content || JSON.stringify(block));
      box.appendChild(el('pre', { className: 'item-pre', text: codeStr }));
    }
  }
  if (quickReplies.length > 0) {
    box.appendChild(el('div', { className: 'item-meta', text: `快捷按钮选项: ${quickReplies.join(' | ')}` }));
  }
}

function renderForwardTestError(msg) {
  const box = $('fwd-test-result');
  clearNode(box);
  box.classList.remove('hidden');
  box.appendChild(el('div', { className: 'badge badge-bad', text: `错误: ${msg}` }));
}

async function handleReverseDispatchSubmit(e) {
  e.preventDefault();
  const btn = $('btn-rev-submit');
  const prompt = $('rev-prompt').value.trim();
  if (!prompt) return;

  const payload = {
    source: 'api',
    prompt,
    cwd: $('rev-cwd').value.trim() || undefined,
    mode: $('rev-mode').value || undefined,
    model: $('rev-model').value.trim() || undefined,
    conversationId: $('rev-conv-id').value.trim() || undefined,
    newConversation: $('rev-new-conv').checked,
  };

  btn.disabled = true;
  btn.textContent = '⏳ 派发中...';
  try {
    const res = await apiFetch('/api/v1/reverse/dispatch', {
      method: 'POST',
      body: payload,
    });
    showToast(`反向任务已派发: ${res.taskId || 'ok'} (${res.status || 'running'})`, 'ok');
    await loadReverseTasks();
    await refreshStatus();
  } catch (err) {
    showToast(`反向派活失败: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '⚡ 派发到本机 agy.exe';
  }
}

async function handleInspectDom() {
  const btn = $('btn-inspect-dom');
  btn.disabled = true;
  btn.textContent = '⏳ 探测中...';
  try {
    const res = await apiFetch('/api/v1/forward/inspect-dom', { method: 'POST', body: {} });
    renderDomInspection(res);
    showToast('DOM 结构探测完成', 'ok');
  } catch (err) {
    showToast(`DOM 探测失败: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '🔍 探测 Muse DOM';
  }
}

async function handleStartPicker() {
  const btn = $('btn-start-picker');
  btn.disabled = true;
  try {
    await apiFetch('/api/v1/forward/start-picker', { method: 'POST', body: {} });
    showToast('已向 Edge 扩展发送点选校准指令，请切换到 Muse 标签页点击目标元素', 'ok', 4500);
  } catch (err) {
    if (err.status === 404) {
      showToast('请点击 Edge 浏览器右上角「Muse Bridge」扩展图标，使用「点选校准 (Re-calibrate)」按钮进行交互拾取', 'warn', 5500);
    } else {
      showToast(`启动点选校准失败: ${err.message}`, 'err');
    }
  } finally {
    btn.disabled = false;
  }
}

async function handleSaveSelectors(e) {
  e.preventDefault();
  const payload = { source: 'dashboard-manual' };
  for (const field of SELECTOR_FIELDS) {
    payload[field] = $(`sel-${field}`).value.trim();
  }
  try {
    const res = await apiFetch('/api/v1/selectors', { method: 'PUT', body: payload });
    populateSelectorsForm(res?.selectors || res);
    showToast('选择器已保存并下发至 Edge 扩展', 'ok');
  } catch (err) {
    showToast(`保存选择器失败: ${err.message}`, 'err');
  }
}

async function handleSaveConfig(e) {
  e.preventDefault();
  const payload = collectConfigPayload();
  try {
    const res = await apiFetch('/api/v1/config', { method: 'PUT', body: payload });
    const cfg = res?.config || res;
    state.config = cfg;
    populateConfigForm(cfg);
    showToast('配置已保存并生效', 'ok');
    await refreshStatus();
  } catch (err) {
    showToast(`保存配置失败: ${err.message}`, 'err');
  }
}

// ---------- Modal & Tabs ----------

function openTokenModal() {
  $('modal-token-input').value = state.token;
  $('token-modal').classList.remove('hidden');
}

function closeTokenModal() {
  $('token-modal').classList.add('hidden');
}

function switchTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
}

// ---------- Event Binding ----------

function bindEvents() {
  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Topbar controls
  const updBtn = $('btn-check-update');
  const updDlg = $('update-dialog');
  if (updDlg) {
    updDlg.addEventListener('close', () => {
      updDlg.returnValue = '';
    });
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const outside = (e) => {
        const r = updDlg.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      updDlg.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
      updDlg.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e)) updDlg.close(); });
    }
  }
  if (updBtn) {
    updBtn.addEventListener('click', async () => {
      const upd = state.status?.update;
      if (upd?.hasUpdate || ['downloading', 'verifying', 'installing'].includes(upd?.status)) {
        openWebUpdateDialog();
        return;
      }
      await runWebUpdateCheck();
    });
  }
  const webUpdRecheck = $('btn-web-upd-recheck');
  if (webUpdRecheck) {
    webUpdRecheck.addEventListener('click', async () => {
      await runWebUpdateCheck();
    });
  }
  const webUpdApply = $('btn-web-upd-apply');
  if (webUpdApply) {
    webUpdApply.addEventListener('click', async () => {
      webUpdApply.disabled = true;
      try {
        const restartChk = $('web-upd-restart-chk');
        const restartAntigravity = restartChk ? Boolean(restartChk.checked) : true;
        const res = await apiFetch('/api/v1/control/apply-update', {
          method: 'POST',
          body: { restartAntigravity },
        });
        if (res?.ok) {
          showToast(res.message || '校验通过，正在后台安装升级…', 'ok', 5000);
        } else {
          showToast(res?.error || '升级失败', 'err', 5000);
        }
        await refreshStatus();
      } catch (err) {
        showToast(`升级失败: ${err.message}`, 'err', 5000);
      } finally {
        webUpdApply.disabled = false;
      }
    });
  }

  $('btn-kill-switch').addEventListener('click', toggleKillSwitch);
  $('btn-abort-current').addEventListener('click', abortCurrentTask);
  $('btn-reset-lock').addEventListener('click', resetLockState);
  $('btn-refresh-all').addEventListener('click', async () => {
    await loadInitialData();
    showToast('状态已刷新', 'ok', 1800);
  });
  $('btn-copy-agy-cmd').addEventListener('click', () => {
    copyText($('agy-login-cmd').textContent.trim(), 'agy.exe 登录命令');
  });

  // Token modal
  $('btn-token-modal').addEventListener('click', openTokenModal);
  $('btn-close-token-modal').addEventListener('click', closeTokenModal);
  $('token-modal').addEventListener('click', (e) => {
    if (e.target === $('token-modal')) closeTokenModal();
  });
  $('btn-copy-token').addEventListener('click', () => {
    copyText($('modal-token-input').value.trim() || state.token, 'Bearer Token');
  });
  $('btn-save-manual-token').addEventListener('click', async () => {
    const val = $('modal-token-input').value.trim();
    if (!val) {
      showToast('请输入有效的 Token', 'warn');
      return;
    }
    setToken(val);
    closeTokenModal();
    connectSSE();
    await loadInitialData();
  });
  $('btn-retry-bootstrap').addEventListener('click', async () => {
    const tok = await bootstrapToken({ silent: false });
    if (tok) {
      closeTokenModal();
      connectSSE();
      await loadInitialData();
    }
  });

  // Forward workspace
  $('form-forward-send').addEventListener('submit', handleForwardSendSubmit);
  $('btn-fwd-wait-last').addEventListener('click', handleWaitLastForwardTask);
  $('btn-refresh-forward').addEventListener('click', loadForwardSessions);
  $('btn-close-active-session').addEventListener('click', async (e) => {
    const sid = e.currentTarget.dataset.sessionId;
    if (!sid) return;
    try {
      await apiFetch(`/api/v1/forward/sessions/${encodeURIComponent(sid)}/close`, { method: 'POST', body: {} });
      showToast(`会话 ${sid} 已关闭`, 'ok');
      await refreshStatus();
      await loadForwardSessions();
    } catch (err) {
      showToast(`关闭会话失败: ${err.message}`, 'err');
    }
  });
  $('btn-load-muse-history').addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/v1/forward/history?limit=20');
      renderMuseHistory(res?.messages || []);
      showToast('已拉取旁聊最新消息', 'ok', 1800);
    } catch (err) {
      showToast(`拉取旁聊消息失败: ${err.message}`, 'err');
    }
  });

  // Reverse workspace
  $('form-reverse-dispatch').addEventListener('submit', handleReverseDispatchSubmit);
  $('btn-refresh-reverse').addEventListener('click', loadReverseTasks);
  document.querySelectorAll('.copy-template-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.target);
      if (target) copyText(target.textContent, '提示词模板');
    });
  });
  const syncProtocolBtn = $('btn-sync-protocol');
  if (syncProtocolBtn) {
    syncProtocolBtn.addEventListener('click', async () => {
      syncProtocolBtn.disabled = true;
      syncProtocolBtn.textContent = '⏳ 正在写入记忆…';
      try {
        const res = await apiFetch('/api/v1/control/sync-protocol', {
          method: 'POST',
          body: JSON.stringify({ force: true, reason: 'dashboard_button' }),
        });
        if (res?.ok) {
          showToast(res.message || '已将最新协议写入 Muse 永久记忆', 'ok', 3500);
        } else {
          showToast(res?.error || res?.message || '同步协议失败', 'err', 4000);
        }
        await refreshStatus();
      } catch (err) {
        showToast(`写入 Muse 记忆失败: ${err.message}`, 'err', 4000);
      } finally {
        syncProtocolBtn.disabled = false;
      }
    });
  }

  // DOM Calibration
  $('btn-inspect-dom').addEventListener('click', handleInspectDom);
  $('btn-start-picker').addEventListener('click', handleStartPicker);
  $('btn-apply-suggested').addEventListener('click', () => {
    if (!state.lastSuggestedSelectors) return;
    populateSelectorsForm({
      ...state.selectors,
      ...state.lastSuggestedSelectors,
      source: 'suggested-applied',
    });
    showToast('已填入建议选择器，请点击「保存选择器」生效', 'ok');
  });
  $('form-selectors').addEventListener('submit', handleSaveSelectors);
  $('btn-reload-selectors').addEventListener('click', async () => {
    await loadSelectors();
    showToast('选择器已重新加载', 'ok', 1800);
  });

  // Config
  $('form-config').addEventListener('submit', handleSaveConfig);
  $('btn-reload-config').addEventListener('click', async () => {
    await loadConfig();
    showToast('配置已重新加载', 'ok', 1800);
  });

  // Logs
  document.querySelectorAll('.filter-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('.filter-pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      state.logFilter = pill.dataset.filter || 'all';
      renderLogs();
    });
  });
  $('log-search').addEventListener('input', (e) => {
    state.logSearch = e.target.value.trim();
    renderLogs();
  });
  $('btn-log-autoscroll').addEventListener('click', (e) => {
    state.logAutoScroll = !state.logAutoScroll;
    e.currentTarget.setAttribute('aria-pressed', String(state.logAutoScroll));
    e.currentTarget.textContent = state.logAutoScroll ? '⬇ 自动滚动: 开' : '⬇ 自动滚动: 关';
  });
  $('btn-log-refresh').addEventListener('click', loadLogs);
  $('btn-log-clear').addEventListener('click', () => {
    state.logs = [];
    renderLogs();
  });
}

// ---------- Auto-Update UI (Web Dashboard) ----------

function renderWebUpdateUi(upd, daemonVersion) {
  const btn = $('btn-check-update');
  const curVer = upd?.currentVersion || daemonVersion || '3.3.2';
  const st = upd?.status || 'idle';
  const hasUpdate = Boolean(upd?.hasUpdate && upd?.latestVersion);
  if (btn) {
    btn.classList.remove('btn-update-available', 'btn-update-busy');
    if (st === 'checking') {
      btn.textContent = '↻ 检查更新…';
    } else if (st === 'downloading') {
      btn.classList.add('btn-update-busy');
      btn.textContent = `⬇ 下载中 ${Math.round(upd?.progress || 0)}%`;
    } else if (st === 'verifying') {
      btn.classList.add('btn-update-busy');
      btn.textContent = '🔒 SHA-256 校验中…';
    } else if (st === 'installing') {
      btn.classList.add('btn-update-busy');
      btn.textContent = '⚙ 正在升级…';
    } else if (hasUpdate) {
      btn.classList.add('btn-update-available');
      btn.textContent = `● 新版 v${upd.latestVersion} · 升级`;
    } else {
      btn.textContent = `⬆ v${curVer} · 最新`;
    }
    btn.title = upd?.message || '检查 GitHub 最新版本并一键升级';
  }
  const dlg = $('update-dialog');
  if (dlg && dlg.open) {
    renderWebUpdateDialogContent(upd, curVer);
  }
}

function renderWebUpdateDialogContent(upd, fallbackVer = '3.3.2') {
  const curVer = upd?.currentVersion || fallbackVer;
  const st = upd?.status || 'idle';
  const hasUpdate = Boolean(upd?.hasUpdate && upd?.latestVersion);
  const busy = ['downloading', 'verifying', 'installing'].includes(st);
  const titleEl = $('web-upd-title');
  if (titleEl) {
    titleEl.textContent = hasUpdate ? `⬆ 发现新版本 v${upd.latestVersion}` : `⬆ 当前版本 v${curVer}`;
  }
  const body = $('web-upd-body');
  if (body) {
    clearNode(body);
    body.appendChild(
      el('div', {
        text: hasUpdate
          ? `当前版本 v${curVer} → 最新版本 v${upd.latestVersion}${upd.publishedAt ? ` (${upd.publishedAt.slice(0, 10)})` : ''}`
          : `当前已是最新版本 v${curVer}。`,
      })
    );
    if (upd?.error) {
      body.appendChild(el('div', { className: 'badge-bad', text: upd.error }));
    }
    if (busy) {
      body.appendChild(el('div', { text: upd?.message || '正在后台升级…' }));
    }
    if (hasUpdate) {
      body.appendChild(
        el('pre', {
          className: 'upd-dialog-notes',
          text: upd.releaseNotes || '请前往 GitHub Release 查看更新内容。',
        })
      );
      const chk = el('input', { type: 'checkbox', id: 'web-upd-restart-chk' });
      chk.checked = true;
      chk.disabled = busy;
      body.appendChild(
        el('label', { style: 'display:flex;align-items:center;gap:8px;cursor:pointer;' }, [
          chk,
          '升级完成后自动重启 Antigravity 桌面端刷新插件（推荐）',
        ])
      );
      body.appendChild(
        el('div', {
          style: 'font-size:12px;color:var(--text-muted);',
          text: '🔒 下载后自动执行 SHA-256 完整性校验，不匹配绝不运行。',
        })
      );
    }
  }
  const applyBtn = $('btn-web-upd-apply');
  if (applyBtn) {
    applyBtn.classList.toggle('hidden', !hasUpdate);
    applyBtn.disabled = busy || !upd?.installerAsset;
  }
}

function openWebUpdateDialog() {
  const dlg = $('update-dialog');
  if (!dlg) return;
  renderWebUpdateDialogContent(state.status?.update, state.status?.version || '3.3.2');
  if (!dlg.open) dlg.showModal();
}

async function runWebUpdateCheck() {
  const btn = $('btn-check-update');
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/v1/control/check-update', {
      method: 'POST',
      body: { force: true },
    });
    await refreshStatus();
    const upd = res?.update || state.status?.update;
    if (upd?.hasUpdate) {
      openWebUpdateDialog();
    } else if (res?.ok === false || upd?.status === 'error') {
      showToast(`检查更新失败: ${upd?.error || res?.error || '网络异常'}`, 'err', 4000);
    } else {
      showToast(`当前已是最新版本 v${upd?.currentVersion || state.status?.version || '3.3.2'}`, 'ok', 2800);
    }
  } catch (err) {
    showToast(`检查更新失败: ${err.message}`, 'err', 4000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------- Boot ----------

async function init() {
  bindEvents();

  // Always prefer fresh same-origin bootstrap on page load, falling back to sessionStorage
  const bootstrapped = await bootstrapToken({ silent: Boolean(state.token) });
  if (!bootstrapped && !state.token) {
    openTokenModal();
  }

  if (state.token) {
    connectSSE();
    await loadInitialData();
  }

  // Gentle fallback status refresh every 15s in case SSE missed anything
  state.pollTimer = setInterval(() => {
    if (state.token) {
      refreshStatus().catch(() => markDaemonOffline());
    }
  }, 15000);
}

init();
