import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createConfigStore, validateWorkspacePath } from '../shared/config.mjs';
import {
  BRIDGE_VERSION,
  buildMuseMemoryBootstrapPrompt,
  DAEMON_CMDS,
  formatForwardPrompt,
  generateId,
  MUSE_PROTOCOL_VERSION,
  SSE_EVENTS,
} from '../shared/protocol.mjs';
import { EchoRegistry } from './echo-registry.mjs';
import { ForwardManager } from './forward-manager.mjs';
import { BridgeLogger } from './logger.mjs';
import { MuseDesktopCdpBridge } from './muse-desktop-cdp.mjs';
import { ReverseManager } from './reverse-manager.mjs';
import { BridgeError, StateMachine } from './state-machine.mjs';
import { BridgeUpdater, readCurrentAppVersion } from './updater.mjs';
import { ExtensionWsHub } from './ws-hub.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DASHBOARD_DIR = path.resolve(__dirname, '..', 'dashboard');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new BridgeError('Request body too large.', { code: 'PAYLOAD_TOO_LARGE', statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (err) {
        reject(new BridgeError(`Invalid JSON body: ${err.message}`, { code: 'INVALID_JSON', statusCode: 400 }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function isLoopbackOrigin(originValue, boundPort) {
  if (!originValue) return true;
  let parsed;
  try {
    parsed = new URL(originValue);
  } catch {
    return false;
  }
  const host = parsed.hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') return false;
  if (parsed.protocol !== 'http:') return false;
  if (boundPort && parsed.port && Number(parsed.port) !== Number(boundPort)) return false;
  return true;
}

function isBootstrapAllowed(req, boundPort) {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase().trim();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }

  const origin = req.headers.origin;
  if (origin && !isLoopbackOrigin(origin, boundPort)) {
    return false;
  }

  const referer = req.headers.referer;
  if (referer && !isLoopbackOrigin(referer, boundPort)) {
    return false;
  }

  return true;
}

function createFallbackExecutor() {
  return {
    async checkHealth() {
      return {
        ok: false,
        installed: false,
        authenticated: false,
        version: null,
        agyPath: null,
        message: 'Executor module (../executor/index.mjs) not available.',
      };
    },
    startTask({ taskId }) {
      return {
        taskId,
        abort() {},
        promise: Promise.resolve({
          ok: false,
          status: 'error',
          output: '',
          conversationId: null,
          exitCode: -1,
          durationMs: 0,
          error: 'Executor module (../executor/index.mjs) not available.',
        }),
      };
    },
    abortTask() {
      return false;
    },
    abortAll() {
      return 0;
    },
  };
}

async function resolveDefaultExecutor(config) {
  try {
    const mod = await import('../executor/index.mjs');
    if (typeof mod.createExecutor === 'function') {
      return mod.createExecutor({
        type: 'agy-cli',
        agyPath: config.reverse.agyPath,
        defaultCwd: config.reverse.defaultCwd,
        allowedWorkspaces: config.reverse.allowedWorkspaces,
        agyMode: config.reverse.agyMode,
        agySkipPermissions: Boolean(config.reverse.agySkipPermissions),
        agyModel: config.reverse.agyModel,
      });
    }
  } catch {
    // Fallback if executor module is not yet present
  }
  return createFallbackExecutor();
}

function createDesktopRelayAdapter(wsHub, logger) {
  const activeTasks = new Map(); // taskId -> { resolve, timer, onProgress, startedAt, conversationId }

  wsHub.on('relay_task_progress', (payload = {}) => {
    const taskId = payload.taskId;
    const entry = taskId ? activeTasks.get(taskId) : null;
    if (!entry) return;
    if (payload.conversationId) {
      entry.conversationId = payload.conversationId;
    }
    try {
      entry.onProgress?.({
        type: payload.type || 'status',
        summary: String(payload.summary || 'Antigravity Desktop working...'),
        conversationId: payload.conversationId || entry.conversationId || null,
        telemetry: payload.telemetry || null,
        raw: payload,
      });
    } catch {
      // ignore progress callback errors
    }
  });

  wsHub.on('relay_task_complete', (payload = {}) => {
    const taskId = payload.taskId;
    const entry = taskId ? activeTasks.get(taskId) : null;
    if (!entry) return;
    clearTimeout(entry.timer);
    activeTasks.delete(taskId);
    const durationMs =
      typeof payload.durationMs === 'number'
        ? payload.durationMs
        : Date.now() - entry.startedAt;
    const ok = Boolean(payload.ok);
    const status = payload.status || (ok ? 'completed' : 'error');
    entry.resolve({
      ok,
      status,
      output: String(payload.output ?? ''),
      conversationId: payload.conversationId || entry.conversationId || null,
      exitCode: ok ? 0 : 1,
      durationMs,
      ...(payload.runState ? { runState: payload.runState } : {}),
      ...(payload.audit ? { audit: payload.audit } : {}),
      ...(Array.isArray(payload.otherRunningConversations)
        ? { otherRunningConversations: payload.otherRunningConversations }
        : {}),
      ...(payload.conversationDeleted ? { conversationDeleted: true } : {}),
      ...(typeof payload.stopVerified === 'boolean' ? { stopVerified: payload.stopVerified } : {}),
      ...(typeof payload.steeredCount === 'number' ? { steeredCount: payload.steeredCount } : {}),
      ...(payload.error ? { error: String(payload.error) } : {}),
    });
  });

  wsHub.on('relay_disconnected', () => {
    for (const [taskId, entry] of activeTasks.entries()) {
      clearTimeout(entry.timer);
      activeTasks.delete(taskId);
      entry.resolve({
        ok: false,
        status: 'error',
        output: '',
        conversationId: entry.conversationId || null,
        exitCode: -1,
        durationMs: Date.now() - entry.startedAt,
        error: 'Antigravity Desktop Sidecar Relay disconnected while task was running.',
      });
    }
  });

  return {
    isConnected() {
      return wsHub.isDesktopRelayConnected();
    },
    startTask({ taskId, prompt, cwd, mode, model, conversationId, newConversation, timeoutMs = 600000, onProgress }) {
      const startedAt = Date.now();
      let settled = false;
      let resolvePromise;
      const promise = new Promise((res) => {
        resolvePromise = (val) => {
          if (settled) return;
          settled = true;
          res(val);
        };
      });

      const timer = setTimeout(() => {
        const entry = activeTasks.get(taskId);
        if (!entry) return;
        activeTasks.delete(taskId);
        wsHub.abortDesktopTask(taskId);
        resolvePromise({
          ok: false,
          status: 'timeout',
          output: '',
          conversationId: entry.conversationId || conversationId || null,
          exitCode: 124,
          durationMs: Date.now() - startedAt,
          error: `Desktop Sidecar Relay task timed out after ${timeoutMs}ms`,
        });
      }, Math.max(1000, Number(timeoutMs) || 600000));
      if (typeof timer.unref === 'function') timer.unref();

      activeTasks.set(taskId, {
        resolve: resolvePromise,
        timer,
        onProgress,
        startedAt,
        conversationId: conversationId || null,
      });

      try {
        wsHub.dispatchDesktopTask({
          taskId,
          prompt,
          cwd,
          mode,
          model,
          conversationId,
          newConversation: Boolean(newConversation),
          timeoutMs,
        });
        logger.info('reverse', `Dispatched task #${taskId} via Antigravity Desktop Sidecar Relay`);
      } catch (err) {
        clearTimeout(timer);
        activeTasks.delete(taskId);
        resolvePromise({
          ok: false,
          status: 'error',
          output: '',
          conversationId: conversationId || null,
          exitCode: -1,
          durationMs: Date.now() - startedAt,
          error: err.message,
        });
      }

      const abort = () => {
        const entry = activeTasks.get(taskId);
        if (!entry) return;
        clearTimeout(entry.timer);
        activeTasks.delete(taskId);
        wsHub.abortDesktopTask(taskId);
        resolvePromise({
          ok: false,
          status: 'aborted',
          output: '',
          conversationId: entry.conversationId || conversationId || null,
          exitCode: 130,
          durationMs: Date.now() - startedAt,
          error: 'Aborted by user',
        });
      };

      return { taskId, promise, abort };
    },
    abortTask(taskId) {
      const entry = activeTasks.get(taskId);
      if (!entry) return false;
      clearTimeout(entry.timer);
      activeTasks.delete(taskId);
      wsHub.abortDesktopTask(taskId);
      entry.resolve({
        ok: false,
        status: 'aborted',
        output: '',
        conversationId: entry.conversationId || null,
        exitCode: 130,
        durationMs: Date.now() - entry.startedAt,
        error: 'Aborted by user',
      });
      return true;
    },
    abortAll() {
      let count = 0;
      for (const taskId of Array.from(activeTasks.keys())) {
        if (this.abortTask(taskId)) count += 1;
      }
      return count;
    },
    async steerTask(payload = {}) {
      if (!wsHub.isDesktopRelayConnected()) {
        return { ok: false, skipped: true, reason: 'desktop_relay_offline' };
      }
      const entry = payload.taskId ? activeTasks.get(payload.taskId) : null;
      const res = await wsHub.steerDesktopTask(payload, 15000);
      if (res.ok && entry) {
        // Extend daemon-side timeout when a running task is steered mid-flight
        clearTimeout(entry.timer);
        if (res.conversationId) entry.conversationId = res.conversationId;
        const extMs = Math.max(15000, Number(payload.timeoutMs) || 600000);
        entry.timer = setTimeout(() => {
          const cur = activeTasks.get(payload.taskId);
          if (!cur) return;
          activeTasks.delete(payload.taskId);
          wsHub.abortDesktopTask(payload.taskId);
          cur.resolve({
            ok: false,
            status: 'timeout',
            output: '',
            conversationId: cur.conversationId || null,
            exitCode: 124,
            durationMs: Date.now() - cur.startedAt,
            error: `Desktop Sidecar Relay task timed out after ${extMs}ms`,
          });
        }, extMs);
        if (typeof entry.timer.unref === 'function') entry.timer.unref();
      }
      return res;
    },
    async stopDesktop(payload = {}) {
      if (!wsHub.isDesktopRelayConnected()) {
        return { ok: false, skipped: true, reason: 'desktop_relay_offline' };
      }
      return wsHub.stopDesktopConversations(payload, 22000);
    },
    async inspectDesktop(payload = {}) {
      if (!wsHub.isDesktopRelayConnected()) {
        return { ok: false, skipped: true, reason: 'desktop_relay_offline' };
      }
      return wsHub.inspectDesktopConversations(payload, 10000);
    },
  };
}

function createHybridBridgeExecutor({ desktopAdapter, cliExecutor, wsHub, store }) {
  function getActiveBackend() {
    const mode = store.getConfig().reverse?.executorBackend || 'auto';
    if (mode === 'desktop') return 'desktop';
    if (mode === 'agy-cli') return 'agy-cli';
    return wsHub.isDesktopRelayConnected() ? 'desktop' : 'agy-cli';
  }

  return {
    getActiveBackend,
    async checkHealth() {
      if (typeof cliExecutor?.checkHealth === 'function') {
        return cliExecutor.checkHealth();
      }
      return {
        ok: wsHub.isDesktopRelayConnected(),
        installed: wsHub.isDesktopRelayConnected(),
        authenticated: wsHub.isDesktopRelayConnected(),
        version: wsHub.getDesktopRelayState().version,
        agyPath: null,
        message: wsHub.isDesktopRelayConnected() ? 'Desktop Sidecar Relay connected' : 'No executor available',
      };
    },
    startTask(opts) {
      const configured = store.getConfig().reverse?.executorBackend || 'auto';
      const relayOnline = wsHub.isDesktopRelayConnected();

      if (configured === 'desktop') {
        if (!relayOnline) {
          return {
            taskId: opts.taskId,
            abort() {},
            promise: Promise.resolve({
              ok: false,
              status: 'error',
              output: '',
              conversationId: opts.conversationId || null,
              exitCode: -1,
              durationMs: 0,
              error:
                'Antigravity Desktop Sidecar Relay is offline. Enable muse-bridge/desktop_relay in [Automations](sidecar://dashboard) or switch reverse.executorBackend to "auto".',
            }),
          };
        }
        return desktopAdapter.startTask(opts);
      }

      if (configured === 'auto' && relayOnline) {
        return desktopAdapter.startTask(opts);
      }

      return cliExecutor.startTask(opts);
    },
    abortTask(taskId) {
      const a = desktopAdapter.abortTask(taskId);
      const b = typeof cliExecutor?.abortTask === 'function' ? Boolean(cliExecutor.abortTask(taskId)) : false;
      return a || b;
    },
    abortAll() {
      const a = desktopAdapter.abortAll();
      const b = typeof cliExecutor?.abortAll === 'function' ? Number(cliExecutor.abortAll()) || 0 : 0;
      return a + b;
    },
    steerTask(payload) {
      if (getActiveBackend() === 'desktop' && typeof desktopAdapter.steerTask === 'function') {
        return desktopAdapter.steerTask(payload);
      }
      return Promise.resolve({ ok: false, skipped: true, reason: 'not_desktop_backend' });
    },
    stopDesktop(payload) {
      if (wsHub.isDesktopRelayConnected() && typeof desktopAdapter.stopDesktop === 'function') {
        return desktopAdapter.stopDesktop(payload);
      }
      return Promise.resolve({ ok: false, skipped: true, reason: 'desktop_relay_offline' });
    },
    inspectDesktop(payload) {
      if (wsHub.isDesktopRelayConnected() && typeof desktopAdapter.inspectDesktop === 'function') {
        return desktopAdapter.inspectDesktop(payload);
      }
      return Promise.resolve({ ok: false, skipped: true, reason: 'desktop_relay_offline' });
    },
  };
}

function formatLocalDateKey(isoOrDate) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export async function createBridgeServer({
  homeDir,
  port,
  host,
  executor,
  agyHealthChecker,
  dashboardDir = DEFAULT_DASHBOARD_DIR,
  pingIntervalMs = 20000,
  sseKeepaliveMs = 15000,
  userMuseCooldownMs = 20000,
  enableMuseDesktopCdp = false,
  cdpPort,
  autoProtocolSyncDelayMs = 0,
  autoUpdateCheckDelayMs = 0,
  updater: injectedUpdater = null,
} = {}) {
  const store = createConfigStore(homeDir);
  const config = store.getConfig();
  const persistedState = store.getState();

  // Strictly bind ONLY to loopback 127.0.0.1
  const bindHost = '127.0.0.1';
  if (host && host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Security violation: Bridge daemon must bind only to 127.0.0.1 (got "${host}")`);
  }
  const requestedPort = port !== undefined ? Number(port) : config.port;
  let actualPort = requestedPort;

  const logger = new BridgeLogger(store.paths.logFile);
  const cliExecutor = executor || (await resolveDefaultExecutor(config));

  let forwardManager;
  let reverseManager;
  let autoSyncTimer = null;
  let autoUpdateTimer = null;
  let autoUpdateInterval = null;
  const appVersion = readCurrentAppVersion();
  const updater =
    injectedUpdater ||
    new BridgeUpdater({
      currentVersion: appVersion,
      logsDir: store.paths.logsDir,
      logger,
      onChange: () => {
        if (typeof broadcastSse === 'function') {
          broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
        }
      },
    });

  const protocolSyncState = {
    syncedVersion: String(persistedState.syncedProtocolVersion || ''),
    syncedAt: persistedState.syncedProtocolAt || null,
    syncedSideChat: String(persistedState.syncedProtocolSideChat || ''),
    inFlight: false,
    lastError: null,
    attemptedThisBoot: false,
  };

  function buildProtocolSyncPayload() {
    return {
      currentVersion: MUSE_PROTOCOL_VERSION,
      syncedVersion: protocolSyncState.syncedVersion,
      syncedAt: protocolSyncState.syncedAt,
      syncedSideChat: protocolSyncState.syncedSideChat,
      upToDate: protocolSyncState.syncedVersion === MUSE_PROTOCOL_VERSION,
      inFlight: protocolSyncState.inFlight,
      lastError: protocolSyncState.lastError,
      autoSyncEnabled: store.getConfig().reverse?.autoSyncProtocolToMuse !== false,
    };
  }

  const persistAllState = () => {
    store.saveState({
      killSwitch: stateMachine.killSwitch,
      killSwitchReason: stateMachine.killSwitchReason,
      echoHashes: echoRegistry.getHashes(),
      seenTriggerIds: echoRegistry.getSeenTriggerIds(),
      lastConversationBySideChat: reverseManager ? reverseManager.getConversationsMap() : persistedState.lastConversationBySideChat,
      recentForwardSessions: forwardManager ? forwardManager.getRecentSessions(50) : persistedState.recentForwardSessions,
      recentReverseTasks: reverseManager ? reverseManager.getRecentTasks(50) : persistedState.recentReverseTasks,
      syncedProtocolVersion: protocolSyncState.syncedVersion,
      syncedProtocolAt: protocolSyncState.syncedAt,
      syncedProtocolSideChat: protocolSyncState.syncedSideChat,
    });
  };

  const stateMachine = new StateMachine({
    initialState: persistedState,
    onPersist: persistAllState,
  });

  const echoRegistry = new EchoRegistry({
    initialHashes: persistedState.echoHashes || [],
    initialTriggerIds: persistedState.seenTriggerIds || [],
    onPersist: persistAllState,
  });

  const wsHub = new ExtensionWsHub({
    store,
    stateMachine,
    echoRegistry,
    logger,
    pingIntervalMs,
  });

  const museDesktopBridge = enableMuseDesktopCdp
    ? new MuseDesktopCdpBridge({
        store,
        wsHub,
        stateMachine,
        echoRegistry,
        logger,
        cdpPort,
      })
    : null;

  const desktopRelayAdapter = createDesktopRelayAdapter(wsHub, logger);
  const activeExecutor = createHybridBridgeExecutor({
    desktopAdapter: desktopRelayAdapter,
    cliExecutor,
    wsHub,
    store,
  });

  // Cached agy health check
  let cachedAgyHealth = {
    ok: false,
    installed: false,
    authenticated: false,
    version: null,
    agyPath: config.reverse.agyPath,
    message: 'Checking agy.exe health...',
    checkedAt: null,
  };
  let agyHealthCheckedAtMs = 0;
  let agyHealthInFlight = null;
  const AGY_HEALTH_TTL_MS = 120000;

  async function refreshAgyHealth(force = false) {
    const now = Date.now();
    if (!force && agyHealthCheckedAtMs > 0 && now - agyHealthCheckedAtMs < AGY_HEALTH_TTL_MS) {
      return cachedAgyHealth;
    }
    if (agyHealthInFlight) {
      return agyHealthInFlight;
    }
    agyHealthInFlight = (async () => {
      try {
        const res =
          typeof agyHealthChecker === 'function'
            ? await agyHealthChecker()
            : typeof activeExecutor?.checkHealth === 'function'
              ? await activeExecutor.checkHealth()
              : cachedAgyHealth;
        cachedAgyHealth = {
          ...res,
          checkedAt: new Date().toISOString(),
        };
        agyHealthCheckedAtMs = Date.now();
      } catch (err) {
        cachedAgyHealth = {
          ok: false,
          installed: false,
          authenticated: false,
          version: null,
          agyPath: store.getConfig().reverse.agyPath,
          message: err.message,
          checkedAt: new Date().toISOString(),
        };
        agyHealthCheckedAtMs = Date.now();
      } finally {
        agyHealthInFlight = null;
      }
      return cachedAgyHealth;
    })();
    return agyHealthInFlight;
  }

  async function ensureAgyHealthNonBlocking(force = false) {
    if (force) {
      return refreshAgyHealth(true);
    }
    const now = Date.now();
    if (agyHealthCheckedAtMs > 0) {
      if (now - agyHealthCheckedAtMs >= AGY_HEALTH_TTL_MS && !agyHealthInFlight) {
        refreshAgyHealth(false).catch(() => {});
      }
      return cachedAgyHealth;
    }
    // Cold start: wait briefly (up to 350ms) so fast test checkers resolve synchronously,
    // without blocking real MCP App / Dashboard polling on slow `agy.exe models` calls.
    const p = refreshAgyHealth(false);
    await Promise.race([p, new Promise((resolve) => setTimeout(resolve, 350))]);
    return cachedAgyHealth;
  }

  function buildStatusPayload() {
    const mdCfg = store.getConfig().museDesktop || {};
    return {
      version: updater.currentVersion || appVersion,
      lockState: stateMachine.lockState,
      killSwitch: stateMachine.killSwitch,
      killSwitchReason: stateMachine.killSwitchReason,
      extension: wsHub.getExtensionState(),
      museDesktop: museDesktopBridge
        ? museDesktopBridge.getStatus()
        : {
            enabled: mdCfg.enabled !== false,
            cdpPort: mdCfg.cdpPort || 9229,
            connected: false,
            targetUrl: null,
            title: null,
            lastConnectedAt: null,
            lastError: null,
          },
      activeMuseTransport: wsHub.getActiveTransport(),
      protocolSync: buildProtocolSyncPayload(),
      update: updater.getState(),
      desktopRelay: wsHub.getDesktopRelayState(),
      activeBackend: activeExecutor.getActiveBackend(),
      agyHealth: { ...cachedAgyHealth },
      activeForwardSession: forwardManager.getActiveSession(),
      activeReverseTask: reverseManager.getActiveTask(),
      recentForwardSessions: forwardManager.getRecentSessions(20),
      recentReverseTasks: reverseManager.getRecentTasks(20),
      stats: { ...stateMachine.stats },
      config: store.getConfig(),
    };
  }

  function buildTelemetryPayload() {
    const sessions = forwardManager.getRecentSessions(50);
    const reverseTasks = reverseManager.getRecentTasks(50);

    // Prepare 7-day rolling window ending today
    const dailyMap = new Map();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    for (let offset = 6; offset >= 0; offset -= 1) {
      const d = new Date(today.getTime() - offset * 86400000);
      const key = formatLocalDateKey(d);
      dailyMap.set(key, { date: key, forward: 0, reverse: 0, errors: 0 });
    }

    let totalForwardRounds = 0;
    let forwardCompleted = 0;
    let forwardFailed = 0;
    let totalReverseTasks = 0;
    let reverseCompleted = 0;
    let reverseFailed = 0;
    let latencySum = 0;
    let latencyCount = 0;
    const timeline = [];

    for (const s of sessions) {
      const history = Array.isArray(s.history) ? s.history : [];
      for (const h of history) {
        totalForwardRounds += 1;
        const isOk = h.status === 'completed';
        const isErr = h.status === 'error' || h.status === 'timeout' || h.status === 'aborted';
        if (isOk) forwardCompleted += 1;
        else if (isErr) forwardFailed += 1;

        const latencyMs = Number(h.elapsedMs || h.reply?.elapsedMs || 0);
        if (latencyMs > 0) {
          latencySum += latencyMs;
          latencyCount += 1;
        }

        const dateKey = formatLocalDateKey(h.sentAt || s.startedAt);
        if (dateKey && dailyMap.has(dateKey)) {
          const bucket = dailyMap.get(dateKey);
          bucket.forward += 1;
          if (isErr) bucket.errors += 1;
        }

        timeline.push({
          id: h.taskId,
          direction: 'forward',
          sessionId: s.sessionId,
          round: h.round,
          maxRounds: s.maxRounds,
          status: h.status || 'unknown',
          prompt: h.prompt || '',
          output: h.reply?.content || '',
          codeBlocks: h.reply?.codeBlocks || [],
          quickReplies: h.reply?.quickReplies || [],
          latencyMs,
          ts: h.sentAt || s.updatedAt || s.startedAt,
          error: h.error || h.reply?.error || null,
        });
      }
    }

    for (const t of reverseTasks) {
      totalReverseTasks += 1;
      const isOk = t.status === 'completed';
      const isErr = t.status === 'error' || t.status === 'timeout' || t.status === 'auth_required' || t.status === 'aborted';
      if (isOk) reverseCompleted += 1;
      else if (isErr) reverseFailed += 1;

      const latencyMs = Number(t.durationMs || 0);
      if (latencyMs > 0) {
        latencySum += latencyMs;
        latencyCount += 1;
      }

      const dateKey = formatLocalDateKey(t.startedAt || t.completedAt);
      if (dateKey && dailyMap.has(dateKey)) {
        const bucket = dailyMap.get(dateKey);
        bucket.reverse += 1;
        if (isErr) bucket.errors += 1;
      }

      timeline.push({
        id: t.taskId,
        direction: 'reverse',
        source: t.source || 'api',
        sideChatName: t.sideChatName || null,
        cwd: t.cwd || null,
        mode: t.mode || null,
        conversationId: t.conversationId || null,
        status: t.status || 'unknown',
        prompt: t.prompt || '',
        output: t.output || '',
        latencyMs,
        ts: t.startedAt || t.completedAt,
        error: t.error || null,
      });
    }

    timeline.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));

    const finishedTotal = forwardCompleted + forwardFailed + reverseCompleted + reverseFailed;
    const successTotal = forwardCompleted + reverseCompleted;
    const successRate = finishedTotal > 0 ? Math.round((successTotal / finishedTotal) * 1000) / 10 : 100;
    const avgLatencyMs = latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0;

    return {
      ok: true,
      kpis: {
        totalForwardRounds: Math.max(totalForwardRounds, stateMachine.stats.forwardTasksSent || 0),
        forwardCompleted: Math.max(forwardCompleted, stateMachine.stats.forwardTasksCompleted || 0),
        forwardFailed: Math.max(forwardFailed, stateMachine.stats.forwardTasksFailed || 0),
        totalReverseTasks: Math.max(totalReverseTasks, stateMachine.stats.reverseTasksReceived || 0),
        reverseCompleted: Math.max(reverseCompleted, stateMachine.stats.reverseTasksCompleted || 0),
        reverseFailed: Math.max(reverseFailed, stateMachine.stats.reverseTasksFailed || 0),
        avgLatencyMs,
        echoSuppressed: stateMachine.stats.echoSuppressed || 0,
        successRate,
      },
      daily7d: Array.from(dailyMap.values()),
      timeline: timeline.slice(0, 60),
    };
  }

  async function performControlAbort({ enableKillSwitch = false, reason = 'Manual abort' } = {}) {
    stateMachine.markAborted({ enableKillSwitch: Boolean(enableKillSwitch), reason });
    const fwdResult = await forwardManager.abortActive(reason);
    const activeRev = reverseManager ? reverseManager.getActiveTask() : null;
    let desktopStop = null;
    if (activeExecutor && typeof activeExecutor.stopDesktop === 'function' && wsHub.isDesktopRelayConnected()) {
      desktopStop = await activeExecutor
        .stopDesktop({
          taskId: activeRev?.taskId || '',
          conversationId: activeRev?.conversationId || '',
          verifyTimeoutMs: 8000,
          reason,
        })
        .catch(() => null);
    }
    const revAbortedCount = reverseManager.abortAll();
    wsHub.broadcastConfigUpdate();
    logger.warn('control', 'Control abort executed', {
      enableKillSwitch: Boolean(enableKillSwitch),
      reason,
      forwardAborted: fwdResult.aborted,
      reverseAbortedCount: revAbortedCount,
      desktopAllStopped: desktopStop?.allStopped ?? null,
    });
    broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
    return {
      ok: true,
      lockState: stateMachine.lockState,
      killSwitch: stateMachine.killSwitch,
      forwardAborted: fwdResult.aborted,
      reverseAbortedCount: revAbortedCount,
      ...(desktopStop ? { desktopStop } : {}),
    };
  }

  async function performControlReset({ keepKillSwitch = false, reason = 'Manual reset' } = {}) {
    stateMachine.reset({ keepKillSwitch: Boolean(keepKillSwitch) });
    wsHub.broadcastConfigUpdate();
    logger.info('control', 'Bridge state reset', { reason, keepKillSwitch: Boolean(keepKillSwitch) });
    broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
    return {
      ok: true,
      lockState: stateMachine.lockState,
      killSwitch: stateMachine.killSwitch,
    };
  }

  async function syncProtocolToMuse({ force = false, ensureSideChat = false, reason = 'manual' } = {}) {
    if (protocolSyncState.inFlight) {
      return {
        ok: false,
        status: 'in_flight',
        message: 'Muse 记忆协议同步正在进行中，请稍候…',
        protocolSync: buildProtocolSyncPayload(),
      };
    }
    if (!force && protocolSyncState.syncedVersion === MUSE_PROTOCOL_VERSION) {
      return {
        ok: true,
        status: 'already_synced',
        message: `Muse 记忆已同步至最新协议 v${MUSE_PROTOCOL_VERSION}`,
        protocolSync: buildProtocolSyncPayload(),
      };
    }
    if (stateMachine.killSwitch) {
      return {
        ok: false,
        status: 'kill_switch',
        error: '急停开关已开启，无法向 Muse 同步协议。',
        protocolSync: buildProtocolSyncPayload(),
      };
    }
    if (!wsHub.isConnected()) {
      return {
        ok: false,
        status: 'disconnected',
        error: '未检测到在线的 Muse 桌面端或 Edge 扩展连接。',
        protocolSync: buildProtocolSyncPayload(),
      };
    }
    if (stateMachine.lockState !== 'IDLE') {
      return {
        ok: false,
        status: 'busy',
        error: `当前桥接正忙 (${stateMachine.lockState})，请等待当前任务结束后再同步。`,
        protocolSync: buildProtocolSyncPayload(),
      };
    }

    const cfg = store.getConfig();
    const boundName = cfg.boundSideChat || 'AGY-Bridge';
    let ext = wsHub.getExtensionState();

    protocolSyncState.inFlight = true;
    protocolSyncState.lastError = null;
    broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
    pushBridgeActivity();

    try {
      const prompt = buildMuseMemoryBootstrapPrompt({
        boundSideChat: boundName,
        allowedWorkspaces: cfg.reverse?.allowedWorkspaces || [],
      });

      // If not currently in bound side chat, optionally find/switch or auto-create `AGY-Bridge`!
      if (!ext.sideChatMatched) {
        if (!ensureSideChat) {
          if (cfg.strictSideChat) {
            return {
              ok: false,
              status: 'sidechat_unmatched',
              error: `当前未处于绑定旁聊「${boundName}」，已拦截写入（严禁写入主聊天）。`,
              protocolSync: buildProtocolSyncPayload(),
            };
          }
        } else {
          const formattedBootstrap = formatForwardPrompt({
            taskId: generateId('fwd'),
            round: 1,
            maxRounds: 1,
            prompt,
            appendDoneSentinel: true,
            doneSentinel: cfg.forward?.doneSentinel || '[AGY-DONE]',
          });
          const ensured = await wsHub.sendCommand(
            DAEMON_CMDS.ENSURE_SIDE_CHAT,
            {
              target: boundName,
              bootstrapPrompt: formattedBootstrap,
              forceCreate: false,
            },
            40000
          );
          const ensuredData = ensured?.data && typeof ensured.data === 'object' ? ensured.data : ensured || {};
          if (ensuredData.created && ensuredData.bootstrapped) {
            protocolSyncState.syncedVersion = MUSE_PROTOCOL_VERSION;
            protocolSyncState.syncedAt = new Date().toISOString();
            protocolSyncState.syncedSideChat = boundName;
            protocolSyncState.lastError = null;
            persistAllState();
            logger.info('control', `Auto-created side chat "${boundName}" and synced protocol v${MUSE_PROTOCOL_VERSION} to Muse memory`, {
              reason,
              renamed: Boolean(ensuredData.renamed),
              threadPath: ensuredData.threadPath || '',
            });
            return {
              ok: true,
              status: 'created_and_synced',
              created: true,
              renamed: Boolean(ensuredData.renamed),
              threadPath: ensuredData.threadPath || '',
              version: MUSE_PROTOCOL_VERSION,
              message: `已自动创建旁聊「${boundName}」并将 Antigravity Bridge v${MUSE_PROTOCOL_VERSION} 协议写入 Muse 永久记忆（未触碰人设）。`,
              protocolSync: buildProtocolSyncPayload(),
            };
          }
          // Existing side chat was switched into; refresh ext state before sending protocol
          ext = wsHub.getExtensionState();
        }
      }

      const sideChatName = ext.sideChatName || boundName;
      logger.info('control', `Syncing Antigravity Bridge protocol v${MUSE_PROTOCOL_VERSION} to Muse memory`, {
        reason,
        force: Boolean(force),
        sideChatName,
      });

      const res = await forwardManager.send({
        prompt,
        maxRounds: 1,
        timeoutMs: 90000,
        waitForReply: true,
        appendDoneSentinel: true,
      });
      if (res?.sessionId) {
        try {
          forwardManager.closeSession(res.sessionId);
        } catch {
          // ignore already closed
        }
      }

      const succeeded = Boolean(res && (res.status === 'completed' || res.reply?.ok));
      if (!succeeded) {
        const errMsg = res?.reply?.error || res?.error || 'Muse 未返回完成确认';
        protocolSyncState.lastError = errMsg;
        logger.warn('control', `Muse memory protocol sync did not complete: ${errMsg}`, { reason });
        return {
          ok: false,
          status: 'failed',
          error: errMsg,
          reply: res?.reply || null,
          protocolSync: buildProtocolSyncPayload(),
        };
      }

      protocolSyncState.syncedVersion = MUSE_PROTOCOL_VERSION;
      protocolSyncState.syncedAt = new Date().toISOString();
      protocolSyncState.syncedSideChat = sideChatName;
      protocolSyncState.lastError = null;
      persistAllState();
      logger.info('control', `Muse memory synced to protocol v${MUSE_PROTOCOL_VERSION}`, {
        reason,
        sideChatName,
      });
      return {
        ok: true,
        status: 'synced',
        version: MUSE_PROTOCOL_VERSION,
        reply: res.reply || null,
        message: `已将 Antigravity Bridge v${MUSE_PROTOCOL_VERSION} 协议写入 Muse 永久记忆（未触碰人设）。`,
        protocolSync: buildProtocolSyncPayload(),
      };
    } catch (err) {
      protocolSyncState.lastError = err.message;
      logger.warn('control', `Muse memory protocol sync error: ${err.message}`, { reason });
      return {
        ok: false,
        status: 'error',
        error: err.message,
        protocolSync: buildProtocolSyncPayload(),
      };
    } finally {
      protocolSyncState.inFlight = false;
      broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
      pushBridgeActivity();
    }
  }

  function scheduleAutoProtocolSync() {
    if (!autoProtocolSyncDelayMs || autoProtocolSyncDelayMs <= 0) return;
    if (protocolSyncState.attemptedThisBoot || protocolSyncState.inFlight) return;
    if (protocolSyncState.syncedVersion === MUSE_PROTOCOL_VERSION) return;
    const cfg = store.getConfig();
    if (cfg.reverse?.autoSyncProtocolToMuse === false) return;
    if (stateMachine.killSwitch || stateMachine.lockState !== 'IDLE') return;
    const ext = wsHub.getExtensionState();
    if (!ext.connected || ext.busy) return;

    const boundKey = String(cfg.boundSideChat || 'AGY-Bridge').trim().toLowerCase();
    const hasSavedBoundPath = Boolean(cfg.boundThreadPaths && cfg.boundThreadPaths[boundKey]);
    const shouldAutoCreateBrandNew =
      !ext.sideChatMatched &&
      !ext.hasBoundSideChatInSidebar &&
      Boolean(ext.canCreateSideChat) &&
      !hasSavedBoundPath &&
      !protocolSyncState.syncedVersion &&
      cfg.reverse?.autoCreateSideChat !== false;

    if (!ext.sideChatMatched && !shouldAutoCreateBrandNew) return;
    if (autoSyncTimer) return;

    autoSyncTimer = setTimeout(() => {
      autoSyncTimer = null;
      if (protocolSyncState.attemptedThisBoot || protocolSyncState.inFlight) return;
      if (protocolSyncState.syncedVersion === MUSE_PROTOCOL_VERSION) return;
      const curCfg = store.getConfig();
      if (curCfg.reverse?.autoSyncProtocolToMuse === false) return;
      const curExt = wsHub.getExtensionState();
      if (!curExt.connected || curExt.busy) return;
      if (stateMachine.killSwitch || stateMachine.lockState !== 'IDLE') return;

      const curBoundKey = String(curCfg.boundSideChat || 'AGY-Bridge').trim().toLowerCase();
      const curHasSaved = Boolean(curCfg.boundThreadPaths && curCfg.boundThreadPaths[curBoundKey]);
      const needsAutoCreate =
        !curExt.sideChatMatched &&
        !curExt.hasBoundSideChatInSidebar &&
        Boolean(curExt.canCreateSideChat) &&
        !curHasSaved &&
        !protocolSyncState.syncedVersion &&
        curCfg.reverse?.autoCreateSideChat !== false;
      if (!curExt.sideChatMatched && !needsAutoCreate) return;

      protocolSyncState.attemptedThisBoot = true;
      syncProtocolToMuse({
        force: false,
        ensureSideChat: needsAutoCreate,
        reason: needsAutoCreate ? 'auto_create_first_run' : 'auto_bootstrap',
      }).catch(() => {});
    }, autoProtocolSyncDelayMs);
    if (typeof autoSyncTimer.unref === 'function') autoSyncTimer.unref();
  }

  forwardManager = new ForwardManager({
    store,
    stateMachine,
    echoRegistry,
    wsHub,
    logger,
    initialSessions: persistedState.recentForwardSessions || [],
    onPersist: persistAllState,
  });

  reverseManager = new ReverseManager({
    store,
    stateMachine,
    echoRegistry,
    wsHub,
    executor: activeExecutor,
    logger,
    initialTasks: persistedState.recentReverseTasks || [],
    initialConversations: persistedState.lastConversationBySideChat || {},
    onControlAbort: performControlAbort,
    onControlReset: performControlReset,
    onSyncProtocol: syncProtocolToMuse,
    onStopForward: (reason) => forwardManager.abortActive(reason),
    getStatusSummary: async () => {
      await ensureAgyHealthNonBlocking(false);
      return buildStatusPayload();
    },
    onPersist: persistAllState,
    userMuseCooldownMs,
  });

  // SSE client management
  const sseClients = new Set();
  function broadcastSse(eventName, data) {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const sseKeepaliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, sseKeepaliveMs);
  if (typeof sseKeepaliveTimer.unref === 'function') sseKeepaliveTimer.unref();

  function buildBridgeActivityPayload() {
    const revActive = reverseManager ? reverseManager.getActiveTask() : null;
    const revRecent = reverseManager ? reverseManager.getRecentTasks(8) : [];
    const fwdActive = forwardManager ? forwardManager.getActiveSession() : null;

    let activeTask = null;
    if (revActive) {
      const log = Array.isArray(revActive.progressLog) ? revActive.progressLog : [];
      const last = log[log.length - 1];
      activeTask = {
        direction: 'reverse',
        taskId: revActive.taskId,
        status: revActive.status || 'running',
        prompt: String(revActive.prompt || '').slice(0, 300),
        cwd: revActive.cwd || '',
        mode: revActive.mode || '',
        conversationId: revActive.conversationId || null,
        runState: revActive.runState || 'RUN_STATE_RUNNING',
        telemetry: revActive.telemetry || null,
        steeredCount: Array.isArray(revActive.steers) ? revActive.steers.length : 0,
        summary: last?.summary || '正在唤醒 Antigravity…',
        steps: log.slice(-12).map((item) => ({ ts: item.ts, summary: String(item.summary || '') })),
        startedAt: revActive.startedAt || null,
        durationMs: revActive.startedAt ? Math.max(0, Date.now() - Date.parse(revActive.startedAt)) : 0,
      };
    } else if (fwdActive) {
      const turns = Array.isArray(fwdActive.history) ? fwdActive.history : [];
      const curTurn = turns[turns.length - 1];
      activeTask = {
        direction: 'forward',
        taskId: curTurn?.taskId || fwdActive.sessionId,
        status: fwdActive.status || 'running',
        prompt: String(curTurn?.prompt || '').slice(0, 300),
        cwd: '',
        mode: `R${fwdActive.round || 1}/${fwdActive.maxRounds || 5}`,
        summary: `正在等待 Muse 第 ${fwdActive.round || 1} 轮回复…`,
        steps: [],
        startedAt: curTurn?.sentAt || fwdActive.startedAt || null,
        durationMs: fwdActive.startedAt ? Math.max(0, Date.now() - Date.parse(fwdActive.startedAt)) : 0,
      };
    }

    const revItems = (Array.isArray(revRecent) ? revRecent : [])
      .slice(0, 8)
      .map((t) => ({
        direction: 'reverse',
        taskId: t.taskId || '',
        status: t.status || 'completed',
        prompt: String(t.prompt || '').slice(0, 400),
        cwd: t.cwd || '',
        mode: t.mode || '',
        startedAt: t.startedAt || null,
        completedAt: t.completedAt || null,
        durationMs: Number(t.durationMs || 0),
        steps: (Array.isArray(t.progressLog) ? t.progressLog : []).slice(-12).map((p) => String(p.summary || '')),
        output: String(t.output || '').slice(0, 12000),
        error: t.error ? String(t.error).slice(0, 2000) : null,
      }));

    const recentTasks = revItems.sort((a, b) =>
      String(b.completedAt || b.startedAt || '').localeCompare(String(a.completedAt || a.startedAt || ''))
    ).slice(0, 8);

    return {
      lockState: stateMachine.lockState,
      killSwitch: Boolean(stateMachine.killSwitch),
      activeBackend: activeExecutor && typeof activeExecutor.getActiveBackend === 'function' ? activeExecutor.getActiveBackend() : 'agy-cli',
      protocolSync: buildProtocolSyncPayload(),
      activeTask,
      recentTasks,
      ts: new Date().toISOString(),
    };
  }

  function pushBridgeActivity() {
    try {
      wsHub.broadcastBridgeActivity(buildBridgeActivityPayload());
    } catch {
      // non-fatal
    }
  }

  // Wire live SSE broadcasts & Muse floating pill activity push
  stateMachine.on('change', () => {
    broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
    pushBridgeActivity();
  });
  wsHub.on('status_change', () => {
    broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
    if (wsHub.isConnected()) pushBridgeActivity();
    scheduleAutoProtocolSync();
  });
  wsHub.on('sync_protocol', (info) => {
    syncProtocolToMuse({ force: info?.force !== false, reason: info?.reason || 'capsule_button' }).catch(() => {});
  });
  wsHub.on('abort_bridge', (info) => {
    if (reverseManager && stateMachine.lockState === 'REVERSE_BUSY') {
      reverseManager
        .stopActiveWithVerification({ reason: info?.reason || 'Floating pill stop', injectReply: true })
        .catch(() => {});
    } else {
      performControlAbort({ enableKillSwitch: false, reason: info?.reason || 'Floating pill stop' }).catch(() => {});
    }
  });
  wsHub.on('page_loaded', () => {
    // STRICT STICKY CONVERSATION (v3.3.0): NEVER wipe bound Antigravity conversation on Muse page reload/switch!
    // Users only start a new Antigravity conversation when they explicitly ask (`/agy new` or `newConversation: true`).
    logger.info('reverse', 'Muse page reloaded; preserving bound Antigravity conversation slot');
  });
  logger.on('log', (entry) => broadcastSse(SSE_EVENTS.LOG, entry));
  forwardManager.on('update', (payload) => {
    broadcastSse(SSE_EVENTS.FORWARD_UPDATE, payload);
    broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
    pushBridgeActivity();
  });
  forwardManager.on('dom_snapshot', (payload) => broadcastSse(SSE_EVENTS.DOM_SNAPSHOT, payload));
  reverseManager.on('update', (payload) => {
    broadcastSse(SSE_EVENTS.REVERSE_UPDATE, payload);
    broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
    pushBridgeActivity();
  });

  function extractBearerToken(req, urlObj, allowQueryToken = false) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      return authHeader.slice('Bearer '.length).trim();
    }
    if (allowQueryToken) {
      return urlObj.searchParams.get('token') || '';
    }
    return '';
  }

  function serveStatic(req, res, pathname) {
    const resolvedRoot = path.resolve(dashboardDir);
    let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');

    // Reject path traversal & null bytes
    let decoded;
    try {
      decoded = decodeURIComponent(relPath);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed path' });
      return true;
    }
    if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('..')) {
      sendJson(res, 403, { ok: false, error: 'Forbidden path' });
      return true;
    }

    const fullPath = path.resolve(resolvedRoot, decoded);
    const relativeCheck = path.relative(resolvedRoot, fullPath);
    if (relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden path' });
      return true;
    }

    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      return false;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const content = fs.readFileSync(fullPath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    res.end(content);
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${bindHost}:${actualPort || 18790}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid request URL' });
      return;
    }
    const pathname = urlObj.pathname;

    try {
      // Static Dashboard routes (GET only, non-/api paths)
      const rawPathname = String(req.url || '/').split('?')[0];
      if (method === 'GET' && !pathname.startsWith('/api/') && !pathname.startsWith('/ws/')) {
        if (serveStatic(req, res, rawPathname)) return;
        sendJson(res, 404, { ok: false, error: 'Not found' });
        return;
      }

      // Public Health endpoint (no auth)
      if (method === 'GET' && pathname === '/api/v1/health') {
        sendJson(res, 200, {
          ok: true,
          version: BRIDGE_VERSION,
          port: actualPort,
        });
        return;
      }

      // Same-origin loopback Bootstrap endpoint (CSRF / Origin protected)
      if (method === 'GET' && pathname === '/api/v1/bootstrap') {
        if (!isBootstrapAllowed(req, actualPort)) {
          logger.warn('http', 'Rejected cross-site /api/v1/bootstrap attempt', {
            origin: req.headers.origin || null,
            secFetchSite: req.headers['sec-fetch-site'] || null,
          });
          sendJson(res, 403, { ok: false, error: 'Cross-site bootstrap request rejected' });
          return;
        }
        sendJson(res, 200, {
          token: store.getToken(),
          port: actualPort,
          version: BRIDGE_VERSION,
        });
        return;
      }

      // All remaining /api/v1/* endpoints require Bearer token (or ?token= for SSE)
      if (pathname.startsWith('/api/v1/')) {
        const isSse = method === 'GET' && pathname === '/api/v1/events';
        const providedToken = extractBearerToken(req, urlObj, isSse);
        if (!safeTokenEqual(providedToken, store.getToken())) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing bearer token' });
          return;
        }

        // SSE stream
        if (isSse) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          sseClients.add(res);
          res.write(`event: ${SSE_EVENTS.STATUS}\ndata: ${JSON.stringify(buildStatusPayload())}\n\n`);
          req.on('close', () => {
            sseClients.delete(res);
          });
          return;
        }

        // Status
        if (method === 'GET' && pathname === '/api/v1/status') {
          const forceRefresh = urlObj.searchParams.get('refresh') === '1';
          await ensureAgyHealthNonBlocking(forceRefresh);
          sendJson(res, 200, buildStatusPayload());
          return;
        }

        // Telemetry (v2.0)
        if (method === 'GET' && pathname === '/api/v1/telemetry') {
          sendJson(res, 200, buildTelemetryPayload());
          return;
        }

        // Config
        if (method === 'GET' && pathname === '/api/v1/config') {
          sendJson(res, 200, store.getConfig());
          return;
        }
        if (method === 'PUT' && pathname === '/api/v1/config') {
          const patch = await readJsonBody(req);
          const updated = store.updateConfig(patch);
          if (cliExecutor && typeof cliExecutor === 'object' && updated.reverse) {
            if ('agyPath' in cliExecutor && updated.reverse.agyPath !== undefined) {
              cliExecutor.agyPath = updated.reverse.agyPath;
            }
            if ('defaultCwd' in cliExecutor && updated.reverse.defaultCwd !== undefined) {
              cliExecutor.defaultCwd = updated.reverse.defaultCwd;
            }
            if ('allowedWorkspaces' in cliExecutor && Array.isArray(updated.reverse.allowedWorkspaces)) {
              cliExecutor.allowedWorkspaces = [...updated.reverse.allowedWorkspaces];
            }
            if ('agyMode' in cliExecutor && updated.reverse.agyMode !== undefined) {
              cliExecutor.agyMode = updated.reverse.agyMode;
            }
            if ('agySkipPermissions' in cliExecutor && updated.reverse.agySkipPermissions !== undefined) {
              cliExecutor.agySkipPermissions = Boolean(updated.reverse.agySkipPermissions);
            }
            if ('agyModel' in cliExecutor && updated.reverse.agyModel !== undefined) {
              cliExecutor.agyModel = updated.reverse.agyModel;
            }
            if ('executorBackend' in cliExecutor && updated.reverse.executorBackend !== undefined) {
              cliExecutor.executorBackend = updated.reverse.executorBackend;
            }
            if ('allowMuseModeOverride' in cliExecutor && updated.reverse.allowMuseModeOverride !== undefined) {
              cliExecutor.allowMuseModeOverride = Boolean(updated.reverse.allowMuseModeOverride);
            }
          }
          if (museDesktopBridge && patch && typeof patch === 'object' && patch.museDesktop) {
            await museDesktopBridge.reconfigure(updated.museDesktop);
          }
          wsHub.broadcastConfigUpdate();
          logger.info('system', 'Updated bridge config');
          broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
          sendJson(res, 200, { ok: true, config: updated });
          return;
        }

        // Selectors
        if (method === 'GET' && pathname === '/api/v1/selectors') {
          sendJson(res, 200, store.getSelectors());
          return;
        }
        if (method === 'PUT' && pathname === '/api/v1/selectors') {
          const patch = await readJsonBody(req);
          const updated = store.updateSelectors({ ...patch, source: patch.source || 'manual' });
          wsHub.broadcastConfigUpdate();
          if (wsHub.isConnected()) {
            wsHub.sendCommand('update_selectors', { selectors: updated }, 5000).catch(() => {});
          }
          logger.info('system', 'Updated Muse DOM selectors', { source: updated.source });
          sendJson(res, 200, { ok: true, selectors: updated });
          return;
        }

        // Logs
        if (method === 'GET' && pathname === '/api/v1/logs') {
          const limit = Number(urlObj.searchParams.get('limit')) || 100;
          const category = urlObj.searchParams.get('category') || undefined;
          const level = urlObj.searchParams.get('level') || undefined;
          const logs = logger.getRecent(limit, { category, level });
          sendJson(res, 200, { ok: true, logs });
          return;
        }

        // Forward (Goal 1)
        if (method === 'POST' && pathname === '/api/v1/forward/send') {
          const body = await readJsonBody(req);
          const result = await forwardManager.send(body);
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && pathname === '/api/v1/forward/wait') {
          const body = await readJsonBody(req);
          const result = await forwardManager.wait(body);
          sendJson(res, 200, result);
          return;
        }
        if (method === 'GET' && pathname === '/api/v1/forward/history') {
          const limit = Number(urlObj.searchParams.get('limit')) || 20;
          const result = await forwardManager.getHistory(limit);
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && pathname === '/api/v1/forward/inspect-dom') {
          const result = await forwardManager.inspectDom();
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && (pathname === '/api/v1/forward/start-picker' || pathname === '/api/v1/selectors/picker')) {
          const result = await forwardManager.startPicker();
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && (pathname === '/api/v1/forward/switch-sidechat' || pathname === '/api/v1/muse/switch-sidechat')) {
          const body = await readJsonBody(req);
          const target = body?.target || store.getConfig().boundSideChat || 'AGY-Bridge';
          const result = await wsHub.sendCommand('switch_side_chat', { target }, 8000);
          broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (method === 'GET' && pathname === '/api/v1/forward/sessions') {
          sendJson(res, 200, {
            ok: true,
            activeForwardSession: forwardManager.getActiveSession(),
            sessions: forwardManager.getRecentSessions(50),
          });
          return;
        }
        const closeSessionMatch = pathname.match(/^\/api\/v1\/forward\/sessions\/([^/]+)\/close$/);
        if (method === 'POST' && closeSessionMatch) {
          const sessionId = decodeURIComponent(closeSessionMatch[1]);
          const result = forwardManager.closeSession(sessionId);
          sendJson(res, 200, result);
          return;
        }

        // Reverse (Goal 2)
        if (method === 'GET' && pathname === '/api/v1/reverse/inspect') {
          const limit = Number(urlObj.searchParams.get('limit')) || 6;
          const sideChatName = urlObj.searchParams.get('sideChatName') || null;
          const result = await reverseManager.inspectGroundTruth({ sideChatName, limit });
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && pathname === '/api/v1/reverse/dispatch') {
          const body = await readJsonBody(req);
          const result = await reverseManager.dispatch(body);
          sendJson(res, 200, result);
          return;
        }
        if (method === 'GET' && pathname === '/api/v1/reverse/tasks') {
          sendJson(res, 200, {
            ok: true,
            activeReverseTask: reverseManager.getActiveTask(),
            tasks: reverseManager.getRecentTasks(50),
          });
          return;
        }
        const reverseAbortMatch = pathname.match(/^\/api\/v1\/reverse\/tasks\/([^/]+)\/abort$/);
        if (method === 'POST' && reverseAbortMatch) {
          const taskId = decodeURIComponent(reverseAbortMatch[1]);
          const result = reverseManager.abortTask(taskId);
          sendJson(res, 200, result);
          return;
        }
        const reverseTaskMatch = pathname.match(/^\/api\/v1\/reverse\/tasks\/([^/]+)$/);
        if (method === 'GET' && reverseTaskMatch) {
          const taskId = decodeURIComponent(reverseTaskMatch[1]);
          const task = reverseManager.getTask(taskId);
          if (!task) {
            sendJson(res, 404, { ok: false, error: `Reverse task "${taskId}" not found` });
            return;
          }
          sendJson(res, 200, { ok: true, ...task, task });
          return;
        }

        // Control
        if (method === 'POST' && pathname === '/api/v1/control/abort') {
          const body = await readJsonBody(req);
          const result = await performControlAbort({
            enableKillSwitch: Boolean(body.enableKillSwitch),
            reason: body.reason || 'Manual abort',
          });
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && pathname === '/api/v1/control/kill-switch') {
          const body = await readJsonBody(req);
          if (typeof body.enabled !== 'boolean') {
            throw new BridgeError('Boolean "enabled" field is required.', {
              code: 'INVALID_BODY',
              statusCode: 400,
            });
          }
          stateMachine.setKillSwitch(body.enabled, body.reason || '');
          if (body.enabled) {
            await forwardManager.abortActive(body.reason || 'Kill switch enabled');
            reverseManager.abortAll();
          }
          wsHub.broadcastConfigUpdate();
          logger.warn('control', `Kill switch set to ${body.enabled ? 'ON' : 'OFF'}`, {
            reason: body.reason || '',
          });
          broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
          sendJson(res, 200, {
            ok: true,
            killSwitch: stateMachine.killSwitch,
            lockState: stateMachine.lockState,
          });
          return;
        }
        if (method === 'POST' && pathname === '/api/v1/control/reset') {
          const body = await readJsonBody(req);
          const result = await performControlReset({
            keepKillSwitch: Boolean(body.keepKillSwitch),
            reason: body.reason || 'Manual reset',
          });
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && pathname === '/api/v1/control/sync-protocol') {
          const body = await readJsonBody(req);
          const result = await syncProtocolToMuse({
            force: body.force !== false,
            ensureSideChat: body.ensureSideChat !== false,
            reason: body.reason || 'api_sync',
          });
          sendJson(res, result.ok ? 200 : 409, result);
          return;
        }
        if (method === 'POST' && pathname === '/api/v1/control/check-update') {
          const body = await readJsonBody(req);
          const update = await updater.checkForUpdates({ force: body.force !== false });
          broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
          sendJson(res, 200, {
            ok: update.status !== 'error',
            update,
            message: update.message,
            ...(update.error ? { error: update.error } : {}),
          });
          return;
        }
        if (method === 'POST' && pathname === '/api/v1/control/apply-update') {
          const body = await readJsonBody(req);
          if (
            !body.force &&
            (stateMachine.lockState === 'FORWARD_BUSY' || stateMachine.lockState === 'REVERSE_BUSY')
          ) {
            sendJson(res, 409, {
              ok: false,
              code: 'BRIDGE_BUSY',
              error: '当前有任务正在执行，请等待完成或先点击「急停 / 中止」后再升级。',
              update: updater.getState(),
            });
            return;
          }
          const result = await updater.applyUpdate({
            restartAntigravity: body.restartAntigravity !== false,
            force: Boolean(body.force),
          });
          broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
          sendJson(res, result.ok ? 200 : 409, result);
          return;
        }
        if (method === 'POST' && pathname === '/api/v1/control/clear-context') {
          reverseManager.clearConversations();
          const closedForward = forwardManager.closeActiveSessions();
          logger.info('control', 'Cleared conversation context (forward + reverse)', { closedForward });
          broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
          sendJson(res, 200, {
            ok: true,
            closedForward,
            message: '已清除会话上下文，下一条指令将不携带旧上下文污染',
          });
          return;
        }
        if (method === 'POST' && pathname === '/api/v1/control/new-conversation') {
          const body = await readJsonBody(req);
          const cfg = store.getConfig();
          const cwd = body.cwd || cfg.reverse.defaultCwd;
          const wsCheck = validateWorkspacePath(cwd, cfg.reverse.allowedWorkspaces);
          if (!wsCheck.ok) {
            throw new BridgeError(wsCheck.error, {
              code: 'WORKSPACE_FORBIDDEN',
              statusCode: 403,
              details: { cwd, allowedWorkspaces: cfg.reverse.allowedWorkspaces },
            });
          }
          reverseManager.clearConversations();
          const closedForward = forwardManager.closeActiveSessions();
          if (stateMachine.lockState === 'ABORTED' && !stateMachine.killSwitch) {
            stateMachine.reset({ keepKillSwitch: true });
          }
          let desktopConv = null;
          if (wsHub.isDesktopRelayConnected() && cfg.reverse.executorBackend !== 'agy-cli') {
            const created = await wsHub.createDesktopConversation({
              cwd,
              title: body.title || '',
              model: body.model || cfg.reverse.agyModel || '',
            });
            if (created.ok && created.conversationId) {
              const sideChatKey =
                wsHub.getExtensionState().sideChatName || cfg.boundSideChat || 'AGY-Bridge';
              reverseManager.setConversationForSideChat(sideChatKey, {
                id: created.conversationId,
                mode: cfg.reverse.agyMode,
                cwd,
              });
              desktopConv = created;
            }
          }
          logger.info('control', 'Started fresh conversation slot', {
            closedForward,
            conversationId: desktopConv?.conversationId || null,
          });
          broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
          sendJson(res, 200, {
            ok: true,
            closedForward,
            conversationId: desktopConv?.conversationId || null,
            title: desktopConv?.title || null,
            message: desktopConv?.conversationId
              ? `已在反重力桌面版新建空白对话 (${desktopConv.title || desktopConv.conversationId.slice(0, 8)})，下条指令将直接进入该对话`
              : '已清空旧上下文，下一条指令将自动另开全新对话',
          });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof BridgeError) {
        sendJson(res, err.statusCode || 400, {
          ok: false,
          code: err.code,
          error: err.message,
          ...(err.details ? { details: err.details } : {}),
        });
        return;
      }
      logger.error('http', `Unhandled HTTP error on ${method} ${pathname}`, { error: err.message });
      sendJson(res, 500, { ok: false, error: err.message || 'Internal server error' });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    wsHub.handleUpgrade(req, socket, head);
  });

  async function start() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, bindHost, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          actualPort = addr.port;
        }
        resolve();
      });
    });

    // Kick off non-blocking initial agy health check
    refreshAgyHealth(true).then(() => {
      broadcastSse(SSE_EVENTS.STATUS, buildStatusPayload());
    }).catch(() => {});

    if (museDesktopBridge) {
      museDesktopBridge.start();
    }

    if (autoUpdateCheckDelayMs > 0 && store.getConfig().updates?.autoCheck !== false) {
      autoUpdateTimer = setTimeout(() => {
        autoUpdateTimer = null;
        if (store.getConfig().updates?.autoCheck === false) return;
        updater.checkForUpdates({ force: false }).catch(() => {});
      }, autoUpdateCheckDelayMs);
      if (typeof autoUpdateTimer.unref === 'function') autoUpdateTimer.unref();

      const intervalMs = Math.max(1, Number(store.getConfig().updates?.checkIntervalHours || 6)) * 3600 * 1000;
      autoUpdateInterval = setInterval(() => {
        if (store.getConfig().updates?.autoCheck === false) return;
        updater.checkForUpdates({ force: false }).catch(() => {});
      }, intervalMs);
      if (typeof autoUpdateInterval.unref === 'function') autoUpdateInterval.unref();
    }

    logger.info('system', `Bridge daemon listening on http://${bindHost}:${actualPort}`);
    return {
      host: bindHost,
      port: actualPort,
      url: `http://${bindHost}:${actualPort}`,
    };
  }

  async function stop() {
    clearInterval(sseKeepaliveTimer);
    if (autoSyncTimer) {
      clearTimeout(autoSyncTimer);
      autoSyncTimer = null;
    }
    if (autoUpdateTimer) {
      clearTimeout(autoUpdateTimer);
      autoUpdateTimer = null;
    }
    if (autoUpdateInterval) {
      clearInterval(autoUpdateInterval);
      autoUpdateInterval = null;
    }
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    reverseManager.abortAll();
    if (museDesktopBridge) {
      await museDesktopBridge.stop();
    }
    wsHub.close();
    persistAllState();
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
    logger.info('system', 'Bridge daemon stopped');
  }

  return {
    server,
    get host() {
      return bindHost;
    },
    get port() {
      return actualPort;
    },
    get url() {
      return `http://${bindHost}:${actualPort}`;
    },
    token: store.getToken(),
    store,
    stateMachine,
    echoRegistry,
    wsHub,
    museDesktopBridge,
    forwardManager,
    reverseManager,
    logger,
    start,
    stop,
    refreshAgyHealth,
    syncProtocolToMuse,
    updater,
  };
}

// Direct entrypoint execution (`node daemon/server.mjs`) — UTF-8 & Windows drive-case safe
const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase();

if (isMainModule) {
  const portEnv = process.env.MUSE_BRIDGE_PORT ? Number(process.env.MUSE_BRIDGE_PORT) : undefined;
  const instance = await createBridgeServer({
    port: portEnv,
    enableMuseDesktopCdp: true,
    autoProtocolSyncDelayMs: 5000,
    autoUpdateCheckDelayMs: 4000,
  });
  const info = await instance.start();
  console.log(`[antigravity-muse-bridge] Daemon running at ${info.url}`);
  console.log(`[antigravity-muse-bridge] Data dir: ${instance.store.paths.root}`);
  console.log(`[antigravity-muse-bridge] Token file: ${instance.store.paths.tokenFile}`);

  const shutdown = async (signal) => {
    console.log(`[antigravity-muse-bridge] Received ${signal}, shutting down...`);
    await instance.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
