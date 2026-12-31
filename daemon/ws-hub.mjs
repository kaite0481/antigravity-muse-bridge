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

    this.cdpTransport = null;
    this.standbySuppressedLogged = false;

    this.desktopRelaySocket = null;
    this.desktopRelayPingTimer = null;
    this.lastRelayActivityAt = 0;

    this.edgeState = this._emptyExtensionState();
    this.cdpState = this._emptyExtensionState();
    this.desktopRelayState = this._emptyDesktopRelayState();
  }

  get extensionState() {
    const active = this.getActiveTransport();
    const base = active === 'muse-desktop-cdp'
      ? this.cdpState
      : active === 'edge-extension'
        ? this.edgeState
        : (this.cdpState.lastSeenAt ? this.cdpState : this.edgeState);
    return {
      ...base,
      connected: active !== 'none',
      transport: active,
      edgeConnected: this.isEdgeConnected(),
      museDesktopConnected: this.isCdpConnected(),
    };
  }

  set extensionState(next) {
    if (this.getActiveTransport() === 'muse-desktop-cdp') {
      this.cdpState = { ...this._emptyExtensionState(), ...(next || {}) };
    } else {
      this.edgeState = { ...this._emptyExtensionState(), ...(next || {}) };
    }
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
      hasBoundSideChatInSidebar: false,
      canCreateSideChat: false,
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
    return this.extensionState;
  }

  isEdgeConnected() {
    return Boolean(this.socket && this.socket.readyState === WebSocket.OPEN);
  }

  isCdpConnected() {
    return Boolean(this.cdpTransport && typeof this.cdpTransport.isConnected === 'function' && this.cdpTransport.isConnected());
  }

  getActiveTransport() {
    const preferCdp = this.store.getConfig()?.museDesktop?.preferOverExtension !== false;
    const cdpUp = this.isCdpConnected();
    const edgeUp = this.isEdgeConnected();
    if (preferCdp) {
      if (cdpUp) return 'muse-desktop-cdp';
      if (edgeUp) return 'edge-extension';
      return 'none';
    }
    if (edgeUp) return 'edge-extension';
    if (cdpUp) return 'muse-desktop-cdp';
    return 'none';
  }

  isConnected() {
    return this.getActiveTransport() !== 'none';
  }

  attachCdpTransport(transport) {
    if (this.cdpTransport && this.cdpTransport !== transport) {
      this._rejectPendingForTransport('muse-desktop-cdp', 'CDP transport replaced');
    }
    this.cdpTransport = transport;
    this.standbySuppressedLogged = false;
    this.stateMachine.bumpStat('wsConnections');
    this.cdpState = {
      ...this._emptyExtensionState(),
      connected: true,
      extensionId: 'muse-desktop-cdp',
      tabId: 'muse-desktop',
      lastSeenAt: new Date().toISOString(),
    };
    this.logger.info('ws', 'Muse Desktop CDP transport attached', {
      activeTransport: this.getActiveTransport(),
    });
    this.emit('status_change', this.getExtensionState());
  }

  detachCdpTransport(reason = 'CDP disconnected') {
    if (!this.cdpTransport && !this.cdpState.connected) return;
    this.cdpTransport = null;
    this.standbySuppressedLogged = false;
    this.cdpState = {
      ...this.cdpState,
      connected: false,
      busy: false,
    };
    this._rejectPendingForTransport('muse-desktop-cdp', reason || 'Muse Desktop CDP disconnected');
    this.logger.info('ws', 'Muse Desktop CDP transport detached', {
      reason,
      activeTransport: this.getActiveTransport(),
    });
    this.emit('status_change', this.getExtensionState());
  }

  handleCdpEnvelope(envelope) {
    if (!envelope || typeof envelope !== 'object') return;
    this._handleIncomingEnvelope(envelope, 'muse-desktop-cdp');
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
      this._rejectPendingForTransport('edge-extension', 'Extension connection replaced');
    }

    this.socket = ws;
    this.lastExtActivityAt = Date.now();
    this.standbySuppressedLogged = false;
    this.stateMachine.bumpStat('wsConnections');
    const now = new Date().toISOString();
    this.edgeState = {
      ...this._emptyExtensionState(),
      connected: true,
      lastSeenAt: now,
    };

    this.logger.info('ws', 'Edge extension connected', {
      origin: origin || '(none)',
      activeTransport: this.getActiveTransport(),
    });
    this._startPingLoop();

    // Send daemon.welcome immediately directly to Edge socket
    this._sendToEdge(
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
      this.edgeState = {
        ...this.edgeState,
        connected: false,
        busy: false,
      };
      this._rejectPendingForTransport('edge-extension', 'Extension disconnected');
      if (!this.isConnected()) {
        this.emit('disconnected', { code, reason });
      }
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
      if (!this.isEdgeConnected()) return;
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
      this._sendToEdge(createEnvelope(WS_TYPES.DAEMON_PING, { ts: new Date().toISOString() }));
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

  _rejectPendingForTransport(transport, reason) {
    for (const [id, entry] of this.pendingRpc.entries()) {
      if (transport && entry.transport !== transport) continue;
      clearTimeout(entry.timer);
      entry.reject(new BridgeError(reason, { code: 'EXTENSION_DISCONNECTED', statusCode: 503 }));
      this.pendingRpc.delete(id);
    }
  }

  _rejectAllPending(reason) {
    this._rejectPendingForTransport(null, reason);
  }

  _updateTabFields(payload = {}, source = 'edge-extension') {
    const stateKey = source === 'muse-desktop-cdp' ? 'cdpState' : 'edgeState';
    const current = this[stateKey];
    const prevMatched = Boolean(current.sideChatMatched);
    const next = { ...current, connected: true, lastSeenAt: new Date().toISOString() };
    if (payload.extensionId !== undefined) next.extensionId = payload.extensionId;
    if (payload.tabId !== undefined) next.tabId = payload.tabId;
    if (payload.url !== undefined) next.url = payload.url;
    if (payload.title !== undefined) next.title = payload.title;
    if (payload.sideChatName !== undefined) next.sideChatName = payload.sideChatName;
    if (payload.sideChatMatched !== undefined) next.sideChatMatched = Boolean(payload.sideChatMatched);
    if (payload.hasBoundSideChatInSidebar !== undefined) {
      next.hasBoundSideChatInSidebar = Boolean(payload.hasBoundSideChatInSidebar);
    }
    if (payload.canCreateSideChat !== undefined) {
      next.canCreateSideChat = Boolean(payload.canCreateSideChat);
    }
    if (payload.calibrated !== undefined) next.calibrated = Boolean(payload.calibrated);
    if (payload.busy !== undefined) next.busy = Boolean(payload.busy);
    this[stateKey] = next;

    if (payload.sideChatMatched !== undefined && prevMatched !== next.sideChatMatched) {
      if (next.sideChatMatched) {
        this.logger.info('ws', 'SideChat matched', {
          transport: source,
          sideChatName: next.sideChatName,
          url: next.url,
          sideChatMatched: true,
        });
      } else {
        this.logger.warn('ws', 'SideChat match lost', {
          transport: source,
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
    this._handleIncomingEnvelope(parsed.envelope, 'edge-extension');
  }

  _handleIncomingEnvelope(envelope, source = 'edge-extension') {
    const { type, payload } = envelope;
    const isActive = source === this.getActiveTransport();
    const stateKey = source === 'muse-desktop-cdp' ? 'cdpState' : 'edgeState';
    if (source === 'edge-extension') {
      this.lastExtActivityAt = Date.now();
    }
    this[stateKey].lastSeenAt = new Date().toISOString();

    if (
      !isActive &&
      (type === WS_TYPES.EXT_REVERSE_TRIGGER ||
        type === WS_TYPES.EXT_TASK_PROGRESS ||
        type === WS_TYPES.EXT_TASK_COMPLETE ||
        type === 'ext.page_loaded')
    ) {
      if (!this.standbySuppressedLogged) {
        this.standbySuppressedLogged = true;
        this.logger.info('ws', 'Suppressing duplicate events from standby transport', {
          standby: source,
          active: this.getActiveTransport(),
        });
      }
      return;
    }

    switch (type) {
      case WS_TYPES.EXT_HELLO:
        if (payload?.tabState && typeof payload.tabState === 'object') {
          this._updateTabFields(payload.tabState, source);
        }
        this._updateTabFields(payload, source);
        this.logger.info('ws', `Received ext.hello (${source})`, {
          extensionId: this[stateKey].extensionId,
          tabId: this[stateKey].tabId,
          sideChatName: this[stateKey].sideChatName,
          sideChatMatched: this[stateKey].sideChatMatched,
        });
        this.emit('status_change', this.getExtensionState());
        break;

      case WS_TYPES.EXT_PONG:
        if (payload && Object.keys(payload).length > 0) {
          this._updateTabFields(payload, source);
        }
        break;

      case WS_TYPES.EXT_TAB_STATE:
        this._updateTabFields(payload, source);
        this.emit('status_change', this.getExtensionState());
        break;

      case 'ext.page_loaded':
        if (payload && typeof payload === 'object') {
          this._updateTabFields(payload, source);
        }
        this.logger.info('ws', 'Muse page opened/reloaded; starting clean session baseline', {
          transport: source,
          sideChatName: this[stateKey].sideChatName,
          url: this[stateKey].url,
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
        this[stateKey].calibrated = true;
        this.logger.info('ws', 'Selectors calibrated by client', { source: updated.source, transport: source });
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
              transport: source,
              boundSideChat: boundName,
              threadPath: cleanPath,
            });
            this.broadcastConfigUpdate();
            this.emit('status_change', this.getExtensionState());
          }
        }
        break;
      }

      case 'ext.abort_bridge':
        this.emit('abort_bridge', { transport: source, reason: payload?.reason || 'Floating pill stop' });
        break;

      case 'ext.sync_protocol':
        this.emit('sync_protocol', {
          transport: source,
          force: payload?.force !== false,
          reason: payload?.reason || 'Floating capsule sync',
        });
        break;

      case 'ext.update_ui_config': {
        if (payload && typeof payload === 'object') {
          const patch = {};
          if (typeof payload.cleanChatMode === 'boolean') patch.cleanChatMode = payload.cleanChatMode;
          if (typeof payload.showFloatingPill === 'boolean') patch.showFloatingPill = payload.showFloatingPill;
          if (typeof payload.hideResultMessages === 'boolean') patch.hideResultMessages = payload.hideResultMessages;
          if (Object.keys(patch).length > 0) {
            this.store.updateConfig({ ui: patch });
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

  _sendToEdge(envelope) {
    if (!this.isEdgeConnected()) return false;
    try {
      this.socket.send(JSON.stringify(envelope));
      return true;
    } catch (err) {
      this.logger.error('ws', 'Failed sending WS envelope', { type: envelope.type, error: err.message });
      return false;
    }
  }

  sendEnvelope(envelope) {
    const active = this.getActiveTransport();
    if (active === 'muse-desktop-cdp' && this.cdpTransport) {
      return this.cdpTransport.sendEnvelope(envelope);
    }
    if (active === 'edge-extension') {
      return this._sendToEdge(envelope);
    }
    return false;
  }

  broadcastConfigUpdate() {
    const env = createEnvelope(WS_TYPES.DAEMON_CONFIG_UPDATE, {
      config: this.store.getConfig(),
      selectors: this.store.getSelectors(),
      killSwitch: this.stateMachine.killSwitch,
      recentEchoHashes: this.echoRegistry.getHashes(),
    });
    let sent = false;
    if (this.isEdgeConnected()) {
      sent = this._sendToEdge(env) || sent;
    }
    if (this.isCdpConnected() && this.cdpTransport) {
      sent = this.cdpTransport.sendEnvelope(env) || sent;
    }
    return sent;
  }

  broadcastBridgeActivity(payload) {
    const env = createEnvelope(WS_TYPES.DAEMON_BRIDGE_ACTIVITY, payload || {});
    let sent = false;
    if (this.isEdgeConnected()) {
      sent = this._sendToEdge(env) || sent;
    }
    if (this.isCdpConnected() && this.cdpTransport) {
      sent = this.cdpTransport.sendEnvelope(env) || sent;
    }
    return sent;
  }

  sendCommand(cmd, args = {}, timeoutMs = 15000) {
    const active = this.getActiveTransport();
    if (active === 'none') {
      return Promise.reject(
        new BridgeError('Neither Muse Desktop CDP nor Edge extension is connected to daemon.', {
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
          new BridgeError(`Timed out waiting for ${active} response to "${cmd}"`, {
            code: 'EXTENSION_CMD_TIMEOUT',
            statusCode: 504,
          })
        );
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.pendingRpc.set(envelope.id, { resolve, reject, timer, cmd, transport: active });
      const sent = active === 'muse-desktop-cdp'
        ? this.cdpTransport.sendEnvelope(envelope)
        : this._sendToEdge(envelope);
      if (!sent) {
        clearTimeout(timer);
        this.pendingRpc.delete(envelope.id);
        reject(
          new BridgeError(`Failed to send command to ${active}.`, {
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

  _sendDesktopRelayRpc(type, payload = {}, timeoutMs = 10000, timeoutMsg = 'Timed out waiting for Desktop Relay response') {
    if (!this.isDesktopRelayConnected()) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'desktop_relay_offline' });
    }
    const envelope = createEnvelope(type, payload);
    return new Promise((resolve) => {
      let settled = false;
      const onResponse = (resp) => {
        if (!resp || resp.replyTo !== envelope.id || settled) return;
        settled = true;
        clearTimeout(timer);
        this.off('relay_response', onResponse);
        resolve(
          resp.ok
            ? { ok: true, ...(resp.data || {}) }
            : { ok: false, ...(resp.data || {}), error: resp.error || `Desktop Relay "${type}" failed` }
        );
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.off('relay_response', onResponse);
        resolve({ ok: false, error: timeoutMsg });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.on('relay_response', onResponse);
      const sent = this.sendDesktopRelayEnvelope(envelope);
      if (!sent && !settled) {
        settled = true;
        clearTimeout(timer);
        this.off('relay_response', onResponse);
        resolve({ ok: false, error: `Failed sending ${type} request to Desktop Relay` });
      }
    });
  }

  steerDesktopTask(payload = {}, timeoutMs = 15000) {
    return this._sendDesktopRelayRpc(
      WS_TYPES.DAEMON_DESKTOP_STEER,
      payload,
      timeoutMs,
      'Timed out steering active Desktop conversation'
    );
  }

  stopDesktopConversations(payload = {}, timeoutMs = 20000) {
    return this._sendDesktopRelayRpc(
      WS_TYPES.DAEMON_DESKTOP_STOP,
      payload,
      timeoutMs,
      'Timed out verifying Desktop conversation stop'
    );
  }

  inspectDesktopConversations(payload = {}, timeoutMs = 10000) {
    return this._sendDesktopRelayRpc(
      WS_TYPES.DAEMON_DESKTOP_INSPECT,
      payload,
      timeoutMs,
      'Timed out inspecting Desktop conversations'
    );
  }

  createDesktopConversation(payload = {}, timeoutMs = 8000) {
    return this._sendDesktopRelayRpc(
      'daemon.desktop_new_conversation',
      payload,
      timeoutMs,
      'Timed out creating Desktop conversation'
    );
  }

  close() {
    this._stopPingLoop();
    this._stopDesktopRelayPingLoop();
    this._rejectAllPending('Daemon shutting down');
    this.cdpTransport = null;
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
