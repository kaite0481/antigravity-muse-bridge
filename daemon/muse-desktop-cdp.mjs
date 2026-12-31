import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnvelope, WS_TYPES } from '../shared/protocol.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_EXTENSION_DIR = path.resolve(__dirname, '..', 'extension');
const CDP_BINDING_NAME = '__agyMuseCdpEmit';

function defaultFetchTargets(port, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/json/list',
        timeout: timeoutMs,
        headers: { Connection: 'close' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`CDP /json/list returned HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(Array.isArray(parsed) ? parsed : []);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`CDP /json/list timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
  });
}

function isMusePageTarget(target) {
  if (!target || target.type !== 'page') return false;
  const pageUrl = String(target.url || '');
  const wsUrl = String(target.webSocketDebuggerUrl || '');
  if (!/^https:\/\/(?:www\.)?muse\.ai(?:\/|$)/i.test(pageUrl)) return false;
  if (!/^ws:\/\/(?:127\.0\.0\.1|localhost):\d+\//i.test(wsUrl)) return false;
  return true;
}

export function buildCdpInjectionBundle({
  extensionDir = DEFAULT_EXTENSION_DIR,
  bootId = crypto.randomUUID(),
  initialSeenIds = [],
  initialState = {},
} = {}) {
  const protocolSrc = fs.readFileSync(path.join(extensionDir, 'protocol-parser.js'), 'utf8');
  const domSrc = fs.readFileSync(path.join(extensionDir, 'dom-engine.js'), 'utf8');
  const cleanChatPath = path.join(extensionDir, 'clean-chat.js');
  const cleanChatSrc = fs.existsSync(cleanChatPath) ? fs.readFileSync(cleanChatPath, 'utf8') : '';
  const contentSrc = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');

  const safeSeen = Array.isArray(initialSeenIds)
    ? initialSeenIds.filter((x) => typeof x === 'string' && x).slice(-800)
    : [];
  const safeInitState = initialState && typeof initialState === 'object' ? initialState : {};

  const shim = `(function () {
  'use strict';
  if (typeof globalThis.__AGY_BRIDGE_TEARDOWN__ === 'function') {
    try { globalThis.__AGY_BRIDGE_TEARDOWN__(); } catch (_) {}
  }

  const BOOT_ID = ${JSON.stringify(String(bootId))};
  globalThis.__AGY_MUSE_CDP_BOOT_ID__ = BOOT_ID;

  const storeMap = new Map();
  storeMap.set('museBridgeSeenIds', ${JSON.stringify(safeSeen)});

  const pendingRpc = new Map();
  const listeners = [];
  let rpcSeq = 1;

  function emitToHost(obj) {
    try {
      if (typeof globalThis.${CDP_BINDING_NAME} === 'function') {
        globalThis.${CDP_BINDING_NAME}(JSON.stringify(obj));
      }
    } catch (_) {}
  }

  globalThis.__AGY_BRIDGE_STORAGE__ = {
    get(keys) {
      const out = {};
      if (Array.isArray(keys)) {
        for (const k of keys) {
          if (storeMap.has(k)) out[k] = storeMap.get(k);
        }
      } else if (typeof keys === 'string') {
        if (storeMap.has(keys)) out[keys] = storeMap.get(keys);
      } else if (keys && typeof keys === 'object') {
        for (const k of Object.keys(keys)) {
          out[k] = storeMap.has(k) ? storeMap.get(k) : keys[k];
        }
      }
      return Promise.resolve(out);
    },
    set(obj) {
      if (obj && typeof obj === 'object') {
        for (const k of Object.keys(obj)) {
          storeMap.set(k, obj[k]);
        }
      }
      return Promise.resolve();
    }
  };

  globalThis.__AGY_BRIDGE_RUNTIME__ = {
    sendMessage(msg) {
      return new Promise((resolve) => {
        const reqId = 'r' + (rpcSeq++);
        const timer = setTimeout(() => {
          pendingRpc.delete(reqId);
          resolve({ ok: false, error: 'CDP RPC reply timeout' });
        }, 10000);
        pendingRpc.set(reqId, { resolve, timer });
        emitToHost({ kind: 'rpc_req', bootId: BOOT_ID, reqId, msg });
      });
    },
    onMessage: {
      addListener(fn) {
        if (typeof fn === 'function' && !listeners.includes(fn)) {
          listeners.push(fn);
        }
      },
      removeListener(fn) {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      }
    }
  };

  globalThis.__agyMuseCdpRpcReply = function (reqId, resp) {
    const entry = pendingRpc.get(reqId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingRpc.delete(reqId);
    entry.resolve(resp);
  };

  globalThis.__agyMuseCdpDispatchCmd = function (envelopeId, cmd, args) {
    let settled = false;
    const reply = (response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      emitToHost({ kind: 'cmd_res', bootId: BOOT_ID, replyTo: envelopeId, response });
    };
    const timer = setTimeout(() => {
      reply({ ok: false, error: 'CDP command timeout inside Muse page: ' + String(cmd) });
    }, 20000);

    if (listeners.length === 0) {
      reply({ ok: false, error: 'Muse content listener not initialized yet' });
      return;
    }
    try {
      for (const fn of listeners.slice()) {
        fn({ type: 'bg.cmd', cmd, args: args || {} }, {}, reply);
      }
    } catch (err) {
      reply({ ok: false, error: err && err.message ? err.message : String(err) });
    }
  };

  globalThis.__agyMuseCdpSyncState = function (payload) {
    const merged = payload && typeof payload === 'object' ? payload : ${JSON.stringify(safeInitState)};
    for (const fn of listeners.slice()) {
      try {
        fn({ type: 'bg.sync_state', payload: merged }, {}, function () {});
      } catch (_) {}
    }
  };

  globalThis.__agyMuseCdpBridgeActivity = function (payload) {
    for (const fn of listeners.slice()) {
      try {
        fn({ type: 'bg.bridge_activity', payload: payload || {} }, {}, function () {});
      } catch (_) {}
    }
  };
})();\n`;

  return `${shim}\n${protocolSrc}\n;\n${domSrc}\n;\n${cleanChatSrc}\n;\n${contentSrc}\n`;
}

export class MuseDesktopCdpBridge extends EventEmitter {
  constructor({
    store,
    wsHub,
    stateMachine,
    echoRegistry,
    logger,
    extensionDir = DEFAULT_EXTENSION_DIR,
    cdpPort,
    pollIntervalMs,
    heartbeatIntervalMs = 20000,
    fetchTargets = defaultFetchTargets,
    webSocketFactory = (url) => new globalThis.WebSocket(url),
  }) {
    super();
    this.store = store;
    this.wsHub = wsHub;
    this.stateMachine = stateMachine;
    this.echoRegistry = echoRegistry;
    this.logger = logger;
    this.extensionDir = extensionDir;
    this.fetchTargets = fetchTargets;
    this.webSocketFactory = webSocketFactory;
    this.heartbeatIntervalMs = heartbeatIntervalMs;

    const cfg = store.getConfig().museDesktop || {};
    this.enabled = cfg.enabled !== false;
    this.cdpPort = Number.isInteger(Number(cdpPort)) ? Number(cdpPort) : (Number(cfg.cdpPort) || 9229);
    this.pollIntervalMs = Math.max(500, Number(pollIntervalMs) || Number(cfg.pollIntervalMs) || 3000);

    this.running = false;
    this.connecting = false;
    this.connected = false;
    this.ws = null;
    this.cdpSeq = 1;
    this.pendingCdp = new Map();
    this.bootId = null;
    this.newDocScriptId = null;
    this.pollTimer = null;
    this.heartbeatTimer = null;
    this.lastActivityAt = 0;

    this.targetUrl = null;
    this.targetTitle = null;
    this.lastConnectedAt = null;
    this.lastError = null;
  }

  isConnected() {
    return Boolean(this.connected && this.ws && this.ws.readyState === 1);
  }

  getStatus() {
    return {
      enabled: this.enabled,
      cdpPort: this.cdpPort,
      connected: this.isConnected(),
      targetUrl: this.targetUrl,
      title: this.targetTitle,
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    if (!this.enabled) return;
    this._schedulePoll(50);
  }

  async stop() {
    this.running = false;
    this._stopPollTimer();
    this._stopHeartbeatTimer();
    await this._disconnect('Bridge stopping', { teardownPage: true });
  }

  async reconfigure(patch = {}) {
    const prevEnabled = this.enabled;
    const prevPort = this.cdpPort;
    if (patch.enabled !== undefined) this.enabled = Boolean(patch.enabled);
    if (patch.cdpPort !== undefined) {
      const p = Number(patch.cdpPort);
      if (Number.isInteger(p) && p >= 1024 && p <= 65535) this.cdpPort = p;
    }
    if (patch.pollIntervalMs !== undefined) {
      this.pollIntervalMs = Math.max(500, Number(patch.pollIntervalMs) || 3000);
    }

    if (!this.running) return this.getStatus();

    if (!this.enabled) {
      this._stopPollTimer();
      await this._disconnect('Disabled by config', { teardownPage: true });
      return this.getStatus();
    }

    if (prevEnabled && prevPort !== this.cdpPort && this.isConnected()) {
      await this._disconnect(`CDP port changed from ${prevPort} to ${this.cdpPort}`, { teardownPage: true });
    }
    this._stopPollTimer();
    this._schedulePoll(50);
    return this.getStatus();
  }

  _schedulePoll(delayMs = this.pollIntervalMs) {
    this._stopPollTimer();
    if (!this.running || !this.enabled) return;
    this.pollTimer = setTimeout(async () => {
      this.pollTimer = null;
      if (!this.running || !this.enabled) return;
      if (!this.isConnected() && !this.connecting) {
        await this._tryConnect();
      }
      if (this.running && this.enabled && !this.isConnected()) {
        this._schedulePoll(this.pollIntervalMs);
      }
    }, Math.max(0, delayMs));
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  _stopPollTimer() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  _startHeartbeatTimer() {
    this._stopHeartbeatTimer();
    if (!this.heartbeatIntervalMs || this.heartbeatIntervalMs <= 0) return;
    const zombieMs = Math.max(60000, this.heartbeatIntervalMs * 3);
    this.heartbeatTimer = setInterval(async () => {
      if (!this.isConnected()) return;
      if (this.lastActivityAt > 0 && Date.now() - this.lastActivityAt > zombieMs) {
        this.logger?.warn('cdp', 'Muse Desktop CDP heartbeat timed out; reconnecting', {
          idleMs: Date.now() - this.lastActivityAt,
        });
        await this._disconnect('Heartbeat timeout', { teardownPage: false });
        this._schedulePoll(200);
        return;
      }
      try {
        await this._sendCdp('Runtime.evaluate', { expression: '1', returnByValue: true }, 5000);
        this.lastActivityAt = Date.now();
      } catch {
        // Socket close handler or next heartbeat will reconnect
      }
    }, this.heartbeatIntervalMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  _stopHeartbeatTimer() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _sendCdp(method, params = {}, timeoutMs = 8000) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = this.cdpSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCdp.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pendingCdp.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingCdp.delete(id);
        reject(err);
      }
    });
  }

  _rejectPendingCdp(reason) {
    for (const [id, entry] of this.pendingCdp.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pendingCdp.delete(id);
    }
  }

  async _tryConnect() {
    if (this.connecting || this.isConnected()) return;
    this.connecting = true;
    let ws = null;
    try {
      const targets = await this.fetchTargets(this.cdpPort, 2500);
      const target = targets.find(isMusePageTarget);
      if (!target) {
        this.lastError = `No https://muse.ai/ page target found on 127.0.0.1:${this.cdpPort}`;
        return;
      }

      ws = this.webSocketFactory(target.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), 5000);
        const onOpen = () => {
          clearTimeout(timer);
          cleanup();
          resolve();
        };
        const onErr = (ev) => {
          clearTimeout(timer);
          cleanup();
          reject(new Error(ev?.message || ev?.error?.message || 'CDP WebSocket connection failed'));
        };
        const cleanup = () => {
          if (typeof ws.removeEventListener === 'function') {
            ws.removeEventListener('open', onOpen);
            ws.removeEventListener('error', onErr);
          }
        };
        if (typeof ws.addEventListener === 'function') {
          ws.addEventListener('open', onOpen);
          ws.addEventListener('error', onErr);
        } else {
          ws.onopen = onOpen;
          ws.onerror = onErr;
        }
      });

      if (!this.running || !this.enabled) {
        try { ws.close(); } catch {}
        return;
      }

      this.ws = ws;
      this.bootId = crypto.randomUUID();
      this.lastActivityAt = Date.now();
      this.targetUrl = String(target.url || '').split(/[?#]/)[0];
      this.targetTitle = String(target.title || '');

      const onMessage = (ev) => this._handleCdpFrame(ev?.data !== undefined ? ev.data : ev);
      const onClose = () => {
        if (this.ws !== ws) return;
        this._handleUnexpectedClose('CDP WebSocket closed');
      };
      const onError = (ev) => {
        if (this.ws !== ws) return;
        this.lastError = ev?.message || 'CDP WebSocket error';
      };

      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('message', onMessage);
        ws.addEventListener('close', onClose);
        ws.addEventListener('error', onError);
      } else {
        ws.onmessage = onMessage;
        ws.onclose = onClose;
        ws.onerror = onError;
      }

      await this._sendCdp('Runtime.enable');
      await this._sendCdp('Page.enable');
      await this._sendCdp('Runtime.addBinding', { name: CDP_BINDING_NAME });

      const bundle = buildCdpInjectionBundle({
        extensionDir: this.extensionDir,
        bootId: this.bootId,
        initialSeenIds: this.echoRegistry ? this.echoRegistry.getSeenTriggerIds() : [],
        initialState: this._buildSyncPayload(),
      });

      const docScript = await this._sendCdp('Page.addScriptToEvaluateOnNewDocument', { source: bundle });
      this.newDocScriptId = docScript?.identifier || null;

      this.connected = true;
      this.lastConnectedAt = new Date().toISOString();
      this.lastError = null;
      this.wsHub.attachCdpTransport(this);
      this._startHeartbeatTimer();

      const evalRes = await this._sendCdp(
        'Runtime.evaluate',
        { expression: bundle, awaitPromise: false, returnByValue: false },
        10000
      );
      if (evalRes?.exceptionDetails) {
        const desc =
          evalRes.exceptionDetails.exception?.description ||
          evalRes.exceptionDetails.text ||
          'Injection runtime exception';
        throw new Error(`Muse Desktop CDP injection failed: ${desc}`);
      }

      this.logger?.info('cdp', 'Muse Desktop CDP connected and bridge injected', {
        cdpPort: this.cdpPort,
        targetUrl: this.targetUrl,
        title: this.targetTitle,
      });
      this.emit('connected', this.getStatus());
    } catch (err) {
      this.lastError = err?.message || String(err);
      if (this.ws && this.ws === ws) {
        await this._disconnect(this.lastError, { teardownPage: false });
      } else if (ws) {
        try { ws.close(); } catch {}
      }
    } finally {
      this.connecting = false;
    }
  }

  _handleUnexpectedClose(reason) {
    this._stopHeartbeatTimer();
    this.connected = false;
    this.ws = null;
    this.newDocScriptId = null;
    this.bootId = null;
    this.lastError = reason;
    this._rejectPendingCdp(reason);
    this.wsHub.detachCdpTransport(reason);
    this.emit('disconnected', { reason });
    if (this.running && this.enabled) {
      this._schedulePoll(this.pollIntervalMs);
    }
  }

  async _disconnect(reason, { teardownPage = false } = {}) {
    this._stopHeartbeatTimer();
    const ws = this.ws;
    const scriptId = this.newDocScriptId;
    this.connected = false;
    this.newDocScriptId = null;
    this.bootId = null;
    if (ws && ws.readyState === 1) {
      if (teardownPage) {
        try {
          await this._sendCdp(
            'Runtime.evaluate',
            {
              expression: 'if (typeof globalThis.__AGY_BRIDGE_TEARDOWN__ === "function") globalThis.__AGY_BRIDGE_TEARDOWN__();',
            },
            1500
          );
        } catch {}
      }
      if (scriptId) {
        try {
          await this._sendCdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }, 1500);
        } catch {}
      }
    }
    this.ws = null;
    this._rejectPendingCdp(reason || 'Disconnected');
    if (ws) {
      try { ws.close(); } catch {}
    }
    this.wsHub.detachCdpTransport(reason);
  }

  _buildSyncPayload() {
    const killSwitch = this.stateMachine
      ? Boolean(this.stateMachine.killSwitch)
      : Boolean(this.wsHub?.stateMachine?.killSwitch);
    return {
      config: this.store.getConfig(),
      selectors: this.store.getSelectors(),
      killSwitch,
      recentEchoHashes: this.echoRegistry ? this.echoRegistry.getHashes() : [],
    };
  }

  _handleCdpFrame(raw) {
    let msg;
    try {
      const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      msg = JSON.parse(text);
    } catch {
      return;
    }

    this.lastActivityAt = Date.now();

    if (msg.id && this.pendingCdp.has(msg.id)) {
      const entry = this.pendingCdp.get(msg.id);
      clearTimeout(entry.timer);
      this.pendingCdp.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'Inspector.detached') {
      this._handleUnexpectedClose(msg.params?.reason || 'Inspector detached');
      return;
    }

    if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === CDP_BINDING_NAME) {
      this._handleBindingPayload(msg.params.payload);
    }
  }

  _handleBindingPayload(rawPayload) {
    let data;
    try {
      data = JSON.parse(String(rawPayload || ''));
    } catch {
      return;
    }
    if (!data || data.bootId !== this.bootId) return;

    if (data.kind === 'cmd_res') {
      const response = data.response || {};
      const ok = Boolean(response.ok);
      this.wsHub.handleCdpEnvelope(
        createEnvelope(WS_TYPES.EXT_RESPONSE, {
          replyTo: data.replyTo,
          ok,
          data: ok ? (response.data !== undefined ? response.data : {}) : response.data,
          error: response.error,
          code: response.code,
          statusCode: response.statusCode,
        })
      );
      return;
    }

    if (data.kind !== 'rpc_req' || !data.msg || typeof data.msg !== 'object') return;
    const reqId = data.reqId;
    const message = data.msg;
    let reply = { ok: true };

    switch (message.type) {
      case 'content.ready':
        this.wsHub.handleCdpEnvelope(
          createEnvelope(WS_TYPES.EXT_HELLO, {
            extensionId: 'muse-desktop-cdp',
            tabId: 'muse-desktop',
            ...(message.tabState || {}),
          })
        );
        reply = { ok: true, state: this._buildSyncPayload() };
        break;

      case 'content.tab_state': {
        const p = message.payload || {};
        if (p.url) this.targetUrl = String(p.url).split(/[?#]/)[0];
        if (p.title !== undefined) this.targetTitle = String(p.title || '');
        this.wsHub.handleCdpEnvelope(
          createEnvelope(WS_TYPES.EXT_TAB_STATE, {
            extensionId: 'muse-desktop-cdp',
            tabId: 'muse-desktop',
            ...p,
          })
        );
        break;
      }

      case 'content.page_loaded': {
        const p = message.payload || {};
        if (p.url) this.targetUrl = String(p.url).split(/[?#]/)[0];
        if (p.title !== undefined) this.targetTitle = String(p.title || '');
        this.wsHub.handleCdpEnvelope(
          createEnvelope('ext.page_loaded', {
            extensionId: 'muse-desktop-cdp',
            tabId: 'muse-desktop',
            ...p,
          })
        );
        break;
      }

      case 'content.heartbeat': {
        const p = message.payload || {};
        if (p.url) this.targetUrl = String(p.url).split(/[?#]/)[0];
        if (p.title !== undefined) this.targetTitle = String(p.title || '');
        this.wsHub.handleCdpEnvelope(
          createEnvelope(WS_TYPES.EXT_PONG, {
            extensionId: 'muse-desktop-cdp',
            tabId: 'muse-desktop',
            ...p,
          })
        );
        break;
      }

      case 'content.task_progress':
        this.wsHub.handleCdpEnvelope(createEnvelope(WS_TYPES.EXT_TASK_PROGRESS, message.payload || {}));
        break;

      case 'content.task_complete':
        this.wsHub.handleCdpEnvelope(createEnvelope(WS_TYPES.EXT_TASK_COMPLETE, message.payload || {}));
        break;

      case 'content.reverse_trigger':
        this.wsHub.handleCdpEnvelope(createEnvelope(WS_TYPES.EXT_REVERSE_TRIGGER, message.payload || {}));
        break;

      case 'content.selectors_calibrated':
        this.wsHub.handleCdpEnvelope(
          createEnvelope(WS_TYPES.EXT_SELECTORS_CALIBRATED, message.payload || {})
        );
        break;

      case 'content.bound_thread_learned':
        this.wsHub.handleCdpEnvelope(
          createEnvelope(WS_TYPES.EXT_BOUND_THREAD_LEARNED, message.payload || {})
        );
        break;

      case 'content.abort_bridge':
        this.wsHub.handleCdpEnvelope(
          createEnvelope('ext.abort_bridge', message.payload || {})
        );
        break;

      case 'content.sync_protocol':
        this.wsHub.handleCdpEnvelope(
          createEnvelope('ext.sync_protocol', message.payload || {})
        );
        break;

      case 'content.update_ui_config':
        this.wsHub.handleCdpEnvelope(
          createEnvelope('ext.update_ui_config', message.payload || {})
        );
        break;

      default:
        reply = { ok: false, error: `Unsupported CDP content message: ${message.type}` };
        break;
    }

    this._sendCdp(
      'Runtime.evaluate',
      {
        expression: `if (typeof globalThis.__agyMuseCdpRpcReply === "function") globalThis.__agyMuseCdpRpcReply(${JSON.stringify(reqId)}, ${JSON.stringify(reply)});`,
      },
      5000
    ).catch(() => {});
  }

  sendEnvelope(envelope) {
    if (!this.isConnected() || !envelope) return false;
    const { type, id, payload } = envelope;

    if (type === WS_TYPES.DAEMON_CMD) {
      const cmd = payload?.cmd || '';
      const args = payload?.args || {};
      this._sendCdp(
        'Runtime.evaluate',
        {
          expression: `if (typeof globalThis.__agyMuseCdpDispatchCmd === "function") globalThis.__agyMuseCdpDispatchCmd(${JSON.stringify(id)}, ${JSON.stringify(cmd)}, ${JSON.stringify(args)});`,
        },
        10000
      ).catch((err) => {
        this.logger?.warn('cdp', 'Failed dispatching CDP command', { cmd, error: err.message });
      });
      return true;
    }

    if (type === WS_TYPES.DAEMON_CONFIG_UPDATE || type === WS_TYPES.DAEMON_WELCOME) {
      this._sendCdp(
        'Runtime.evaluate',
        {
          expression: `if (typeof globalThis.__agyMuseCdpSyncState === "function") globalThis.__agyMuseCdpSyncState(${JSON.stringify(payload || {})});`,
        },
        5000
      ).catch(() => {});
      return true;
    }

    if (type === WS_TYPES.DAEMON_BRIDGE_ACTIVITY) {
      this._sendCdp(
        'Runtime.evaluate',
        {
          expression: `if (typeof globalThis.__agyMuseCdpBridgeActivity === "function") globalThis.__agyMuseCdpBridgeActivity(${JSON.stringify(payload || {})});`,
        },
        5000
      ).catch(() => {});
      return true;
    }

    if (type === WS_TYPES.DAEMON_PING) {
      this._sendCdp('Runtime.evaluate', { expression: '1', returnByValue: true }, 5000).catch(() => {});
      return true;
    }

    return false;
  }
}
