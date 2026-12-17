import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { BRIDGE_VERSION, createEnvelope, parseEnvelope, WS_TYPES } from '../shared/protocol.mjs';
import { BridgeError } from './state-machine.mjs';

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isAllowedWsOrigin(origin, allowedOrigins = []) {
  // Non-browser clients (Node tests, CLI tools) may omit Origin
  if (!origin) return true;
  const trimmed = String(origin).trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('chrome-extension://') || trimmed.startsWith('extension://')) {
    return true;
  }
  if (Array.isArray(allowedOrigins) && allowedOrigins.includes(trimmed)) {
    return true;
  }
  return false;
}

export function isAllowedDesktopRelayOrigin(origin) {
  // Node sidecar client omits Origin; reject non-loopback browser origins
  if (!origin) return true;
  const trimmed = String(origin).trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  } catch {
    return false;
  }
}

export class ExtensionWsHub extends EventEmitter {
  constructor({ store, stateMachine, echoRegistry, logger, pingIntervalMs = 20000 }) {
    super();
    this.store = store;
    this.stateMachine = stateMachine;
    this.echoRegistry = echoRegistry;
    this.logger = logger;
    this.pingIntervalMs = pingIntervalMs;

    this.wss = new WebSocketServer({ noServer: true });
    this.socket = null;
    this.pingTimer = null;
    this.lastExtActivityAt = 0;
    this.pendingRpc = new Map();

    this.desktopRelaySocket = null;
    this.desktopRelayPingTimer = null;
    this.lastRelayActivityAt = 0;

    this.extensionState = this._emptyExtensionState();
    this.desktopRelayState = this._emptyDesktopRelayState();
  }

  _emptyExtensionState() {
    return {
      connected: false,
      extensionId: null,
      tabId: null,
      url: null,
      title: null,
      sideChatName: null,
      sideChatMatched: false,
      calibrated: false,
      busy: false,
      lastSeenAt: null,
    };
  }

  _emptyDesktopRelayState() {
    return {
      connected: false,
      version: null,
      pid: null,
      lsAddress: null,
      projectId: null,
      hasAgentApi: false,
      lastSeenAt: null,
    };
  }

  getExtensionState() {
    return { ...this.extensionState };
  }

  isConnected() {
    return Boolean(this.socket && this.socket.readyState === WebSocket.OPEN);
  }

  getDesktopRelayState() {
    return { ...this.desktopRelayState };
  }

  isDesktopRelayConnected() {
    return Boolean(this.desktopRelaySocket && this.desktopRelaySocket.readyState === WebSocket.OPEN);
  }

  handleUpgrade(req, socket, head) {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const isExt = urlObj.pathname === '/ws/extension';
    const isRelay = urlObj.pathname === '/ws/desktop-relay';
    if (!isExt && !isRelay) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const token = urlObj.searchParams.get('token') || '';
    if (!safeTokenEqual(token, this.store.getToken())) {
      this.logger.warn('ws', `Rejected ${urlObj.pathname} connection with invalid token`);
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (isExt) {
      const config = this.store.getConfig();
      if (!isAllowedWsOrigin(origin, config.extension?.allowedOrigins)) {
        this.logger.warn('ws', 'Rejected WS connection with disallowed Origin', { origin });
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this._attachSocket(ws, origin);
      });
      return;
    }

    // Desktop Sidecar Relay (/ws/desktop-relay)
    if (!isAllowedDesktopRelayOrigin(origin)) {
      this.logger.warn('ws', 'Rejected desktop-relay WS with disallowed Origin', { origin });
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this._attachDesktopRelaySocket(ws);
    });
  }

  _attachSocket(ws, origin) {
    if (this.socket && this.socket !== ws) {
      try {
        this.socket.close(4001, 'Replaced by new extension connection');
      } catch {
        // ignore
      }
      this._rejectAllPending('Extension connection replaced');
    }

    this.socket = ws;
    this.lastExtActivityAt = Date.now();
    this.stateMachine.bumpStat('wsConnections');
    const now = new Date().toISOString();
    this.extensionState = {
      ...this._emptyExtensionState(),
      connected: true,
      lastSeenAt: now,
    };

    this.logger.info('ws', 'Edge extension connected', { origin: origin || '(none)' });
    this._startPingLoop();

    // Send daemon.welcome immediately
    this.sendEnvelope(
      createEnvelope(WS_TYPES.DAEMON_WELCOME, {
        config: this.store.getConfig(),
        selectors: this.store.getSelectors(),
        killSwitch: this.stateMachine.killSwitch,
        recentEchoHashes: this.echoRegistry.getHashes(),
      })
    );

    this.emit('status_change', this.getExtensionState());

    ws.on('message', (raw) => {
      this._handleMessage(raw);
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.socket !== ws) return;
      const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
      this.logger.info('ws', 'Edge extension disconnected', { code, reason });
      this._stopPingLoop();
      this.socket = null;
      this.lastExtActivityAt = 0;
      this.extensionState = {
        ...this.extensionState,
        connected: false,
        busy: false,
      };
      this._rejectAllPending('Extension disconnected');
      this.emit('disconnected', { code, reason });
      this.emit('status_change', this.getExtensionState());
    });

    ws.on('error', (err) => {
      this.logger.error('ws', 'Extension WS error', { error: err.message });
    });
  }

  _startPingLoop() {
    this._stopPingLoop();
    if (!this.pingIntervalMs || this.pingIntervalMs <= 0) return;
    const zombieTimeoutMs = this.pingIntervalMs >= 1000 ? Math.max(60000, this.pingIntervalMs * 3) : 0;
    this.pingTimer = setInterval(() => {
      if (!this.isConnected()) return;
      if (zombieTimeoutMs > 0 && this.lastExtActivityAt > 0 && Date.now() - this.lastExtActivityAt > zombieTimeoutMs) {
        this.logger.warn('ws', 'Extension WS heartbeat timed out; terminating stale socket', {
          idleMs: Date.now() - this.lastExtActivityAt,
        });
        try {
          this.socket.terminate();
        } catch {
          // ignore
        }
        return;
      }
      this.sendEnvelope(createEnvelope(WS_TYPES.DAEMON_PING, { ts: new Date().toISOString() }));
    }, this.pingIntervalMs);
    if (typeof this.pingTimer.unref === 'function') {
      this.pingTimer.unref();
    }
  }

  _stopPingLoop() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _rejectAllPending(reason) {
    for (const [id, entry] of this.pendingRpc.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new BridgeError(reason, { code: 'EXTENSION_DISCONNECTED', statusCode: 503 }));
      this.pendingRpc.delete(id);
    }
  }

  _updateTabFields(payload = {}) {
    const prevMatched = Boolean(this.extensionState.sideChatMatched);
    const next = { ...this.extensionState, connected: true, lastSeenAt: new Date().toISOString() };
    if (payload.extensionId !== undefined) next.extensionId = payload.extensionId;
    if (payload.tabId !== undefined) next.tabId = payload.tabId;
    if (payload.url !== undefined) next.url = payload.url;
    if (payload.title !== undefined) next.title = payload.title;
    if (payload.sideChatName !== undefined) next.sideChatName = payload.sideChatName;
    if (payload.sideChatMatched !== undefined) next.sideChatMatched = Boolean(payload.sideChatMatched);
    if (payload.calibrated !== undefined) next.calibrated = Boolean(payload.calibrated);
    if (payload.busy !== undefined) next.busy = Boolean(payload.busy);
    this.extensionState = next;

    if (payload.sideChatMatched !== undefined && prevMatched !== next.sideChatMatched) {
      if (next.sideChatMatched) {
        this.logger.info('ws', 'SideChat matched', {
          sideChatName: next.sideChatName,
          url: next.url,
          sideChatMatched: true,
        });
      } else {
        this.logger.warn('ws', 'SideChat match lost', {
          sideChatName: next.sideChatName,
          url: next.url,
          sideChatMatched: false,
        });
      }
    }
  }

  _handleMessage(raw) {
    const parsed = parseEnvelope(raw);
    if (!parsed.ok) {
      this.logger.warn('ws', 'Ignored malformed WS message', { error: parsed.error });
      return;
    }
    const { envelope } = parsed;
    const { type, payload } = envelope;
    this.lastExtActivityAt = Date.now();
    this.extensionState.lastSeenAt = new Date().toISOString();

    switch (type) {
      case WS_TYPES.EXT_HELLO:
        if (payload?.tabState && typeof payload.tabState === 'object') {
          this._updateTabFields(payload.tabState);
        }
        this._updateTabFields(payload);
        this.logger.info('ws', 'Received ext.hello', {
          extensionId: this.extensionState.extensionId,
          tabId: this.extensionState.tabId,
          sideChatName: this.extensionState.sideChatName,
          sideChatMatched: this.extensionState.sideChatMatched,
        });
        this.emit('status_change', this.getExtensionState());
        break;

      case WS_TYPES.EXT_PONG:
        if (payload && Object.keys(payload).length > 0) {
          this._updateTabFields(payload);
        }
        break;

      case WS_TYPES.EXT_TAB_STATE:
        this._updateTabFields(payload);
        this.emit('status_change', this.getExtensionState());
        break;

      case 'ext.page_loaded':
        if (payload && typeof payload === 'object') {
          this._updateTabFields(payload);
        }
        this.logger.info('ws', 'Muse page opened/reloaded; starting clean session baseline', {
          sideChatName: this.extensionState.sideChatName,
          url: this.extensionState.url,
        });
        this.emit('page_loaded', payload || {});
        this.emit('status_change', this.getExtensionState());
        break;

      case WS_TYPES.EXT_RESPONSE: {
        const replyTo = payload.replyTo;
        const pending = this.pendingRpc.get(replyTo);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRpc.delete(replyTo);
          if (payload.ok) {
            pending.resolve(payload.data ?? {});
          } else {
            pending.reject(
              new BridgeError(payload.error || 'Extension command failed', {
                code: payload.code || 'EXTENSION_CMD_ERROR',
                statusCode: payload.statusCode || 502,
                details: payload.data,
              })
            );
          }
        }
        break;
      }

      case WS_TYPES.EXT_TASK_PROGRESS:
        this.emit('task_progress', payload);
        break;

      case WS_TYPES.EXT_TASK_COMPLETE:
        this.emit('task_complete', payload);
        break;

      case WS_TYPES.EXT_REVERSE_TRIGGER:
        this.emit('reverse_trigger', payload);
        break;

      case WS_TYPES.EXT_SELECTORS_CALIBRATED: {
        const selectorsPatch = payload.selectors && typeof payload.selectors === 'object'
          ? { ...payload.selectors, source: payload.source || 'picker' }
          : { ...payload, source: payload.source || 'picker' };
        const updated = this.store.updateSelectors(selectorsPatch);
        this.extensionState.calibrated = true;
        this.logger.info('ws', 'Selectors calibrated by extension', { source: updated.source });
        this.broadcastConfigUpdate();
        this.emit('selectors_calibrated', updated);
        this.emit('status_change', this.getExtensionState());
        break;
      }

      case WS_TYPES.EXT_BOUND_THREAD_LEARNED: {
        const current = this.store.getConfig();
        const boundName = String(payload?.boundSideChat || current.boundSideChat || '').trim();
        const key = boundName.toLowerCase();
        const cleanPath = String(payload?.threadPath || '').trim().replace(/\/+$/, '');
        if (key && /^\/(?:thread|chat)\/[^/\s?#]+/i.test(cleanPath)) {
          if (current.boundThreadPaths?.[key] !== cleanPath) {
            this.store.updateConfig({
              boundThreadPaths: {
                ...(current.boundThreadPaths || {}),
                [key]: cleanPath,
              },
            });
            this.logger.info('ws', 'Learned bound sideChat thread URL', {
              boundSideChat: boundName,
              threadPath: cleanPath,
            });
            this.broadcastConfigUpdate();
            this.emit('status_change', this.getExtensionState());
          }
        }
        break;
      }

      default:
        this.logger.warn('ws', `Unknown WS message type: ${type}`);
        break;
    }
  }

  sendEnvelope(envelope) {
    if (!this.isConnected()) return false;
    try {
      this.socket.send(JSON.stringify(envelope));
      return true;
    } catch (err) {
      this.logger.error('ws', 'Failed sending WS envelope', { type: envelope.type, error: err.message });
      return false;
    }
  }

  broadcastConfigUpdate() {
    return this.sendEnvelope(
      createEnvelope(WS_TYPES.DAEMON_CONFIG_UPDATE, {
        config: this.store.getConfig(),
        selectors: this.store.getSelectors(),
        killSwitch: this.stateMachine.killSwitch,
        recentEchoHashes: this.echoRegistry.getHashes(),
      })
    );
  }

  sendCommand(cmd, args = {}, timeoutMs = 15000) {
    if (!this.isConnected()) {
      return Promise.reject(
        new BridgeError('Edge extension is not connected to daemon.', {
          code: 'EXTENSION_DISCONNECTED',
          statusCode: 503,
        })
      );
    }

    const envelope = createEnvelope(WS_TYPES.DAEMON_CMD, { cmd, args });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(envelope.id);
        reject(
          new BridgeError(`Timed out waiting for extension response to "${cmd}"`, {
            code: 'EXTENSION_CMD_TIMEOUT',
            statusCode: 504,
          })
        );
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.pendingRpc.set(envelope.id, { resolve, reject, timer, cmd });
      const sent = this.sendEnvelope(envelope);
      if (!sent) {
        clearTimeout(timer);
        this.pendingRpc.delete(envelope.id);
        reject(
          new BridgeError('Failed to send command to Edge extension.', {
            code: 'EXTENSION_SEND_FAILED',
            statusCode: 503,
          })
        );
      }
    });
  }

  _attachDesktopRelaySocket(ws) {
    if (this.desktopRelaySocket && this.desktopRelaySocket !== ws) {
      try {
        this.desktopRelaySocket.close(4001, 'Replaced by new desktop relay connection');
      } catch {
        // ignore
      }
    }

    this.desktopRelaySocket = ws;
    this.lastRelayActivityAt = Date.now();
    const now = new Date().toISOString();
    this.desktopRelayState = {
      ...this._emptyDesktopRelayState(),
      connected: true,
      lastSeenAt: now,
    };

    this.logger.info('ws', 'Antigravity Desktop Sidecar Relay connected');
    this._startDesktopRelayPingLoop();

    this.sendDesktopRelayEnvelope(
      createEnvelope(WS_TYPES.DAEMON_WELCOME, {
        version: BRIDGE_VERSION,
      })
    );

    this.emit('relay_connected', this.getDesktopRelayState());
    this.emit('status_change', this.getExtensionState());

    ws.on('message', (raw) => {
      this._handleDesktopRelayMessage(raw);
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.desktopRelaySocket !== ws) return;
      const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
      this.logger.info('ws', 'Antigravity Desktop Sidecar Relay disconnected', { code, reason });
      this._stopDesktopRelayPingLoop();
      this.desktopRelaySocket = null;
      this.lastRelayActivityAt = 0;
      this.desktopRelayState = {
        ...this.desktopRelayState,
        connected: false,
      };
      this.emit('relay_disconnected', { code, reason });
      this.emit('status_change', this.getExtensionState());
    });

    ws.on('error', (err) => {
      this.logger.error('ws', 'Desktop Sidecar Relay WS error', { error: err.message });
    });
  }

  _startDesktopRelayPingLoop() {
    this._stopDesktopRelayPingLoop();
    if (!this.pingIntervalMs || this.pingIntervalMs <= 0) return;
    const zombieTimeoutMs = this.pingIntervalMs >= 1000 ? Math.max(60000, this.pingIntervalMs * 3) : 0;
    this.desktopRelayPingTimer = setInterval(() => {
      if (!this.isDesktopRelayConnected()) return;
      if (zombieTimeoutMs > 0 && this.lastRelayActivityAt > 0 && Date.now() - this.lastRelayActivityAt > zombieTimeoutMs) {
        this.logger.warn('ws', 'Desktop Sidecar Relay heartbeat timed out; terminating stale socket', {
          idleMs: Date.now() - this.lastRelayActivityAt,
        });
        try {
          this.desktopRelaySocket.terminate();
        } catch {
          // ignore
        }
        return;
      }
      this.sendDesktopRelayEnvelope(createEnvelope(WS_TYPES.DAEMON_PING, {}));
    }, this.pingIntervalMs);
    if (typeof this.desktopRelayPingTimer.unref === 'function') {
      this.desktopRelayPingTimer.unref();
    }
  }

  _stopDesktopRelayPingLoop() {
    if (this.desktopRelayPingTimer) {
      clearInterval(this.desktopRelayPingTimer);
      this.desktopRelayPingTimer = null;
    }
  }

  _handleDesktopRelayMessage(raw) {
    const parsed = parseEnvelope(raw);
    if (!parsed.ok) {
      this.logger.warn('ws', 'Ignored malformed desktop-relay WS message', { error: parsed.error });
      return;
    }
    const { envelope } = parsed;
    const { type, payload } = envelope;
    this.lastRelayActivityAt = Date.now();
    this.desktopRelayState.lastSeenAt = new Date().toISOString();

    switch (type) {
      case WS_TYPES.RELAY_HELLO:
        this.desktopRelayState = {
          ...this.desktopRelayState,
          connected: true,
          version: payload.version ?? this.desktopRelayState.version,
          pid: payload.pid ?? this.desktopRelayState.pid,
          lsAddress: payload.lsAddress ?? this.desktopRelayState.lsAddress,
          projectId: payload.projectId ?? this.desktopRelayState.projectId,
          hasAgentApi: Boolean(payload.hasAgentApi),
          lastSeenAt: new Date().toISOString(),
        };
        this.logger.info('ws', 'Received relay.hello', {
          version: this.desktopRelayState.version,
          pid: this.desktopRelayState.pid,
          lsAddress: this.desktopRelayState.lsAddress,
          projectId: this.desktopRelayState.projectId,
          hasAgentApi: this.desktopRelayState.hasAgentApi,
        });
        this.emit('status_change', this.getExtensionState());
        break;

      case WS_TYPES.RELAY_PONG:
        break;

      case WS_TYPES.RELAY_RESPONSE:
        this.emit('relay_response', payload);
        break;

      case WS_TYPES.RELAY_TASK_PROGRESS:
        this.emit('relay_task_progress', payload);
        break;

      case WS_TYPES.RELAY_TASK_COMPLETE:
        this.emit('relay_task_complete', payload);
        break;

      default:
        this.logger.warn('ws', `Unknown desktop-relay WS message type: ${type}`);
        break;
    }
  }

  sendDesktopRelayEnvelope(envelope) {
    if (!this.isDesktopRelayConnected()) return false;
    try {
      this.desktopRelaySocket.send(JSON.stringify(envelope));
      return true;
    } catch (err) {
      this.logger.error('ws', 'Failed sending desktop-relay WS envelope', {
        type: envelope.type,
        error: err.message,
      });
      return false;
    }
  }

  dispatchDesktopTask(payload) {
    if (!this.isDesktopRelayConnected()) {
      throw new BridgeError(
        'Antigravity Desktop Sidecar Relay is not connected. Enable muse-bridge/desktop_relay in [Automations](sidecar://dashboard) or switch reverse.executorBackend to "auto".',
        { code: 'DESKTOP_RELAY_DISCONNECTED', statusCode: 503 }
      );
    }
    const envelope = createEnvelope(WS_TYPES.DAEMON_DESKTOP_DISPATCH, payload);
    const sent = this.sendDesktopRelayEnvelope(envelope);
    if (!sent) {
      throw new BridgeError('Failed to send task to Antigravity Desktop Sidecar Relay.', {
        code: 'DESKTOP_RELAY_SEND_FAILED',
        statusCode: 503,
      });
    }
    return { ok: true, id: envelope.id };
  }

  abortDesktopTask(taskId) {
    if (!this.isDesktopRelayConnected()) return false;
    return this.sendDesktopRelayEnvelope(
      createEnvelope(WS_TYPES.DAEMON_DESKTOP_ABORT, { taskId })
    );
  }

  createDesktopConversation(payload = {}, timeoutMs = 8000) {
    if (!this.isDesktopRelayConnected()) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'desktop_relay_offline' });
    }
    const envelope = createEnvelope('daemon.desktop_new_conversation', payload);
    return new Promise((resolve) => {
      let settled = false;
      const onResponse = (resp) => {
        if (!resp || resp.replyTo !== envelope.id || settled) return;
        settled = true;
        clearTimeout(timer);
        this.off('relay_response', onResponse);
        resolve(resp.ok ? { ok: true, ...(resp.data || {}) } : { ok: false, error: resp.error || 'Failed to create conversation' });
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.off('relay_response', onResponse);
        resolve({ ok: false, error: 'Timed out creating Desktop conversation' });
      }, timeoutMs);
      this.on('relay_response', onResponse);
      const sent = this.sendDesktopRelayEnvelope(envelope);
      if (!sent && !settled) {
        settled = true;
        clearTimeout(timer);
        this.off('relay_response', onResponse);
        resolve({ ok: false, error: 'Failed sending create conversation request to Desktop Relay' });
      }
    });
  }

  close() {
    this._stopPingLoop();
    this._stopDesktopRelayPingLoop();
    this._rejectAllPending('Daemon shutting down');
    if (this.socket) {
      try {
        this.socket.terminate();
      } catch {
        // ignore
      }
      this.socket = null;
    }
    if (this.desktopRelaySocket) {
      try {
        this.desktopRelaySocket.terminate();
      } catch {
        // ignore
      }
      this.desktopRelaySocket = null;
    }
    try {
      this.wss.close();
    } catch {
      // ignore
    }
  }
}
