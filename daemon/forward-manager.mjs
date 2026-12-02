import { EventEmitter } from 'node:events';
import {
  DAEMON_CMDS,
  formatForwardPrompt,
  generateId,
} from '../shared/protocol.mjs';
import { BridgeError } from './state-machine.mjs';

export class ForwardManager extends EventEmitter {
  constructor({ store, stateMachine, echoRegistry, wsHub, logger, initialSessions = [], onPersist = null }) {
    super();
    this.store = store;
    this.stateMachine = stateMachine;
    this.echoRegistry = echoRegistry;
    this.wsHub = wsHub;
    this.logger = logger;
    this.onPersist = onPersist;

    this.sessions = new Map();
    for (const s of initialSessions) {
      if (s && s.sessionId) {
        this.sessions.set(s.sessionId, { ...s });
      }
    }

    this.activeSessionId = null;
    this.activeTask = null; // { taskId, sessionId, round, startedAt, lastProgress, waiter?: { resolve, timer } }
    this.completedResults = new Map(); // taskId -> result payload
    this.lastSendAt = 0;

    this.wsHub.on('task_progress', (payload) => this.handleTaskProgress(payload));
    this.wsHub.on('task_complete', (payload) => this.handleTaskComplete(payload));
    this.wsHub.on('disconnected', () => this.handleExtensionDisconnected());
  }

  _persist() {
    if (typeof this.onPersist === 'function') {
      this.onPersist();
    }
  }

  _emitUpdate(eventType, extra = {}) {
    this.emit('update', {
      eventType,
      activeForwardSession: this.getActiveSession(),
      recentForwardSessions: this.getRecentSessions(20),
      ...extra,
    });
  }

  getActiveSession() {
    if (!this.activeSessionId) return null;
    const s = this.sessions.get(this.activeSessionId);
    return s ? structuredClone(s) : null;
  }

  getRecentSessions(limit = 50) {
    const all = Array.from(this.sessions.values()).sort((a, b) =>
      String(b.updatedAt || b.startedAt || '').localeCompare(String(a.updatedAt || a.startedAt || ''))
    );
    return all.slice(0, limit).map((s) => structuredClone(s));
  }

  _trimSessions() {
    const all = Array.from(this.sessions.values()).sort((a, b) =>
      String(b.updatedAt || b.startedAt || '').localeCompare(String(a.updatedAt || a.startedAt || ''))
    );
    if (all.length > 50) {
      for (const old of all.slice(50)) {
        if (old.sessionId !== this.activeSessionId) {
          this.sessions.delete(old.sessionId);
        }
      }
    }
  }

  async send(params = {}) {
    const config = this.store.getConfig();
    const prompt = String(params.prompt ?? '').trim();
    if (!prompt) {
      throw new BridgeError('Forward prompt is required.', { code: 'INVALID_PROMPT', statusCode: 400 });
    }

    // 1. Check killSwitch & lockState (does NOT acquire yet until all preconditions pass)
    this.stateMachine.assertCanStart('forward');

    // 2. Check extension connection & strict sideChat guard
    if (!this.wsHub.isConnected()) {
      throw new BridgeError('Edge extension is not connected to daemon.', {
        code: 'EXTENSION_DISCONNECTED',
        statusCode: 503,
      });
    }

    const extState = this.wsHub.getExtensionState();
    if (config.strictSideChat && !extState.sideChatMatched) {
      throw new BridgeError(
        `Strict sideChat guard blocked send: active thread "${extState.sideChatName || '(unknown)'}" does not match boundSideChat "${config.boundSideChat}".`,
        {
          code: 'SIDE_CHAT_MISMATCH',
          statusCode: 409,
          details: {
            boundSideChat: config.boundSideChat,
            sideChatName: extState.sideChatName,
            sideChatMatched: extState.sideChatMatched,
          },
        }
      );
    }

    // 3. Enforce sendCooldownMs
    const cooldownMs = config.forward.sendCooldownMs;
    if (cooldownMs > 0 && this.lastSendAt > 0) {
      const elapsed = Date.now() - this.lastSendAt;
      if (elapsed < cooldownMs) {
        const retryAfterMs = cooldownMs - elapsed;
        throw new BridgeError(
          `Forward send cooldown active. Retry after ${retryAfterMs}ms.`,
          {
            code: 'SEND_COOLDOWN',
            statusCode: 429,
            details: { retryAfterMs, sendCooldownMs: cooldownMs },
          }
        );
      }
    }

    // 4. Lookup or create session & check totalSessionTimeoutMs + maxRounds
    const nowIso = new Date().toISOString();
    let session;
    if (params.sessionId) {
      session = this.sessions.get(params.sessionId);
      if (!session) {
        session = {
          sessionId: String(params.sessionId),
          status: 'active',
          round: 0,
          maxRounds: Math.max(1, Number(params.maxRounds) || config.forward.maxRounds),
          startedAt: nowIso,
          updatedAt: nowIso,
          totalSessionTimeoutMs: config.forward.totalSessionTimeoutMs,
          history: [],
        };
        this.sessions.set(session.sessionId, session);
      } else if (session.status !== 'active') {
        throw new BridgeError(
          `Forward session "${session.sessionId}" is already ${session.status}. Start a new session.`,
          { code: 'SESSION_CLOSED', statusCode: 409 }
        );
      }
    } else {
      const sessionId = generateId('sess');
      session = {
        sessionId,
        status: 'active',
        round: 0,
        maxRounds: Math.max(1, Number(params.maxRounds) || config.forward.maxRounds),
        startedAt: nowIso,
        updatedAt: nowIso,
        totalSessionTimeoutMs: config.forward.totalSessionTimeoutMs,
        history: [],
      };
      this.sessions.set(sessionId, session);
    }

    // Check total session timeout
    const sessionElapsedMs = Date.now() - Date.parse(session.startedAt);
    if (sessionElapsedMs > session.totalSessionTimeoutMs) {
      session.status = 'timeout';
      session.updatedAt = nowIso;
      if (this.activeSessionId === session.sessionId) this.activeSessionId = null;
      this._persist();
      this._emitUpdate('session_timeout', { sessionId: session.sessionId });
      throw new BridgeError(
        `Forward session "${session.sessionId}" exceeded totalSessionTimeoutMs (${session.totalSessionTimeoutMs}ms).`,
        { code: 'SESSION_TIMEOUT', statusCode: 408 }
      );
    }

    // Check maxRounds breaker
    if (session.round >= session.maxRounds) {
      session.status = 'max_rounds_reached';
      session.updatedAt = nowIso;
      if (this.activeSessionId === session.sessionId) this.activeSessionId = null;
      this._persist();
      this._emitUpdate('max_rounds_reached', { sessionId: session.sessionId });
      throw new BridgeError(
        `Forward session "${session.sessionId}" reached maxRounds (${session.maxRounds}).`,
        { code: 'MAX_ROUNDS_REACHED', statusCode: 429, details: { round: session.round, maxRounds: session.maxRounds } }
      );
    }

    // 5. Acquire lock
    this.stateMachine.acquireForward();

    const taskId = generateId('fwd');
    const nextRound = session.round + 1;
    const appendDoneSentinel = params.appendDoneSentinel !== false;
    const doneSentinel = config.forward.doneSentinel || '[AGY-DONE]';
    const timeoutMs = Number(params.timeoutMs) || config.forward.perTurnTimeoutMs;
    const quiescenceMs = Number(params.quiescenceMs) || config.forward.quiescenceMs;

    const formattedPrompt = formatForwardPrompt({
      taskId,
      round: nextRound,
      maxRounds: session.maxRounds,
      prompt,
      appendDoneSentinel,
      doneSentinel,
    });

    // 6. Record outbound hash in Echo Registry BEFORE sending!
    const contentHash = this.echoRegistry.recordOutbound(formattedPrompt);

    const historyItem = {
      taskId,
      round: nextRound,
      prompt,
      formattedPrompt,
      contentHash,
      sentAt: nowIso,
      status: 'sending',
      reply: null,
      elapsedMs: 0,
      error: null,
    };

    session.round = nextRound;
    session.updatedAt = nowIso;
    session.history.push(historyItem);
    this.activeSessionId = session.sessionId;
    this.activeTask = {
      taskId,
      sessionId: session.sessionId,
      round: nextRound,
      startedAt: Date.now(),
      lastProgress: '',
      waiter: null,
    };

    try {
      await this.wsHub.sendCommand(
        DAEMON_CMDS.SEND_TASK,
        {
          taskId,
          sessionId: session.sessionId,
          round: nextRound,
          maxRounds: session.maxRounds,
          text: formattedPrompt,
          prompt,
          contentHash,
          timeoutMs,
          quiescenceMs,
          toolQuiescenceMs: config.forward.toolQuiescenceMs,
          doneSentinel: appendDoneSentinel ? doneSentinel : '',
        },
        Math.min(20000, timeoutMs)
      );
    } catch (err) {
      historyItem.status = 'error';
      historyItem.error = err.message;
      session.round = Math.max(0, session.round - 1);
      session.updatedAt = new Date().toISOString();
      this.activeTask = null;
      this.stateMachine.bumpStat('forwardTasksFailed');
      this.stateMachine.releaseForward();
      this._persist();
      this.logger.error('forward', 'Failed to send forward task to extension', {
        taskId,
        sessionId: session.sessionId,
        error: err.message,
      });
      throw err;
    }

    this.lastSendAt = Date.now();
    historyItem.status = 'waiting';
    this.stateMachine.bumpStat('forwardTasksSent');
    this._trimSessions();
    this._persist();
    this.logger.info('forward', `Sent forward task #${taskId} (R${nextRound}/${session.maxRounds})`, {
      taskId,
      sessionId: session.sessionId,
      round: nextRound,
      maxRounds: session.maxRounds,
    });
    this._emitUpdate('task_sent', { taskId, sessionId: session.sessionId, round: nextRound });

    if (params.waitForReply === true) {
      const reply = await this.wait({ taskId, timeoutMs });
      return {
        ok: Boolean(reply.ok),
        sessionId: session.sessionId,
        taskId,
        round: nextRound,
        maxRounds: session.maxRounds,
        status: reply.done ? 'completed' : reply.reason || 'incomplete',
        reply,
      };
    }

    return {
      ok: true,
      sessionId: session.sessionId,
      taskId,
      round: nextRound,
      maxRounds: session.maxRounds,
      status: 'sent',
    };
  }

  async wait({ taskId, timeoutMs } = {}) {
    if (!taskId) {
      throw new BridgeError('taskId is required for /api/v1/forward/wait.', {
        code: 'INVALID_TASK_ID',
        statusCode: 400,
      });
    }

    // Already completed before wait() was called?
    if (this.completedResults.has(taskId)) {
      return structuredClone(this.completedResults.get(taskId));
    }

    if (!this.activeTask || this.activeTask.taskId !== taskId) {
      throw new BridgeError(`Forward task "${taskId}" not found or no longer active.`, {
        code: 'TASK_NOT_FOUND',
        statusCode: 404,
      });
    }

    const config = this.store.getConfig();
    const waitTimeout = Number(timeoutMs) || config.forward.perTurnTimeoutMs;

    return new Promise((resolve) => {
      const taskRef = this.activeTask;
      const timer = setTimeout(() => {
        if (!this.activeTask || this.activeTask.taskId !== taskId) return;
        const elapsedMs = Date.now() - taskRef.startedAt;
        const result = {
          ok: false,
          taskId,
          done: false,
          reason: 'timeout',
          content: taskRef.lastProgress || '',
          codeBlocks: [],
          quickReplies: [],
          elapsedMs,
          messageId: null,
          error: `Timed out after ${waitTimeout}ms waiting for Muse reply`,
        };
        this._finalizeTask(taskId, result, 'timeout');
        // Best-effort abort on extension side
        if (this.wsHub.isConnected()) {
          this.wsHub.sendCommand(DAEMON_CMDS.ABORT_GENERATION, { taskId, reason: 'timeout' }, 5000).catch(() => {});
        }
      }, waitTimeout);
      if (typeof timer.unref === 'function') timer.unref();

      taskRef.waiter = { resolve, timer };
    });
  }

  handleTaskProgress(payload = {}) {
    const taskId = payload.taskId;
    if (!this.activeTask || (taskId && this.activeTask.taskId !== taskId)) return;
    if (typeof payload.content === 'string') {
      this.activeTask.lastProgress = payload.content;
    } else if (typeof payload.preview === 'string') {
      this.activeTask.lastProgress = payload.preview;
    }
    this._emitUpdate('task_progress', {
      taskId: this.activeTask.taskId,
      sessionId: this.activeTask.sessionId,
      progress: payload,
    });
  }

  handleTaskComplete(payload = {}) {
    const taskId = payload.taskId || this.activeTask?.taskId;
    if (!taskId) return;
    if (!this.activeTask || this.activeTask.taskId !== taskId) {
      this.logger.warn('forward', 'Ignored ext.task_complete for unknown/inactive taskId', { taskId });
      return;
    }

    const elapsedMs =
      typeof payload.elapsedMs === 'number'
        ? payload.elapsedMs
        : Date.now() - this.activeTask.startedAt;

    const done = payload.done !== false && !payload.error;
    const result = {
      ok: payload.ok !== false && done,
      taskId,
      done,
      reason: payload.reason || (done ? 'completed' : 'incomplete'),
      content: String(payload.content ?? ''),
      codeBlocks: Array.isArray(payload.codeBlocks) ? payload.codeBlocks : [],
      quickReplies: Array.isArray(payload.quickReplies) ? payload.quickReplies : [],
      elapsedMs,
      messageId: payload.messageId || null,
      ...(payload.error ? { error: String(payload.error) } : {}),
    };

    this._finalizeTask(taskId, result, done ? 'completed' : 'error');
  }

  handleExtensionDisconnected() {
    if (!this.activeTask) return;
    const taskId = this.activeTask.taskId;
    const elapsedMs = Date.now() - this.activeTask.startedAt;
    const result = {
      ok: false,
      taskId,
      done: false,
      reason: 'disconnected',
      content: this.activeTask.lastProgress || '',
      codeBlocks: [],
      quickReplies: [],
      elapsedMs,
      messageId: null,
      error: 'Edge extension disconnected while waiting for Muse reply',
    };
    this._finalizeTask(taskId, result, 'error');
  }

  _finalizeTask(taskId, result, historyStatus) {
    const taskRef = this.activeTask;
    if (!taskRef || taskRef.taskId !== taskId) return;

    if (taskRef.waiter?.timer) {
      clearTimeout(taskRef.waiter.timer);
    }

    this.activeTask = null;
    this.completedResults.set(taskId, result);
    if (this.completedResults.size > 100) {
      const oldestKey = this.completedResults.keys().next().value;
      this.completedResults.delete(oldestKey);
    }

    const session = this.sessions.get(taskRef.sessionId);
    if (session) {
      const entry = session.history.find((h) => h.taskId === taskId);
      if (entry) {
        entry.status = historyStatus;
        entry.reply = result;
        entry.elapsedMs = result.elapsedMs;
        entry.error = result.error || null;
      }
      session.updatedAt = new Date().toISOString();
    }

    if (result.ok) {
      this.stateMachine.bumpStat('forwardTasksCompleted');
    } else {
      this.stateMachine.bumpStat('forwardTasksFailed');
    }

    if (historyStatus !== 'aborted') {
      this.stateMachine.releaseForward();
    }

    this._persist();
    this.logger.info('forward', `Forward task #${taskId} finished (${result.reason})`, {
      taskId,
      done: result.done,
      reason: result.reason,
      elapsedMs: result.elapsedMs,
    });
    this._emitUpdate('task_complete', { taskId, sessionId: taskRef.sessionId, result });

    if (taskRef.waiter?.resolve) {
      taskRef.waiter.resolve(result);
    }
  }

  async abortActive(reason = 'Aborted by control request') {
    let aborted = false;
    const activeTaskId = this.activeTask?.taskId || null;

    if (this.activeTask) {
      aborted = true;
      const elapsedMs = Date.now() - this.activeTask.startedAt;
      const session = this.sessions.get(this.activeTask.sessionId);
      if (session) {
        session.status = 'aborted';
        session.updatedAt = new Date().toISOString();
      }
      const result = {
        ok: false,
        taskId: activeTaskId,
        done: false,
        reason: 'aborted',
        content: this.activeTask.lastProgress || '',
        codeBlocks: [],
        quickReplies: [],
        elapsedMs,
        messageId: null,
        error: reason,
      };
      this._finalizeTask(activeTaskId, result, 'aborted');
    }

    if (this.wsHub.isConnected() && (aborted || this.wsHub.getExtensionState().busy)) {
      try {
        await this.wsHub.sendCommand(
          DAEMON_CMDS.ABORT_GENERATION,
          { taskId: activeTaskId, reason },
          2000
        );
      } catch (err) {
        this.logger.warn('forward', 'abort_generation command to extension failed', { error: err.message });
      }
    }

    return { aborted, taskId: activeTaskId };
  }

  async getHistory(limit = 20) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 20));
    const data = await this.wsHub.sendCommand(DAEMON_CMDS.GET_HISTORY, { limit: cap }, 15000);
    const messages = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : [];
    return { ok: true, messages };
  }

  async inspectDom() {
    const data = await this.wsHub.sendCommand(DAEMON_CMDS.INSPECT_DOM, {}, 15000);
    const snapshot = data?.snapshot ?? data ?? {};
    const suggestedSelectors = data?.suggestedSelectors ?? {};
    this.logger.info('forward', 'Inspected Muse DOM snapshot');
    this.emit('dom_snapshot', { snapshot, suggestedSelectors, ts: new Date().toISOString() });
    return { ok: true, snapshot, suggestedSelectors };
  }

  async startPicker() {
    const data = await this.wsHub.sendCommand(DAEMON_CMDS.START_PICKER, {}, 15000);
    this.logger.info('forward', 'Started interactive DOM picker on extension');
    return { ok: true, data };
  }

  closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new BridgeError(`Forward session "${sessionId}" not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    session.status = 'closed';
    session.updatedAt = new Date().toISOString();
    if (this.activeSessionId === sessionId) {
      this.activeSessionId = null;
    }
    this._persist();
    this._emitUpdate('session_closed', { sessionId });
    return { ok: true, session: structuredClone(session) };
  }

  closeActiveSessions() {
    let closed = 0;
    const now = new Date().toISOString();
    for (const session of this.sessions.values()) {
      if (session.status === 'active') {
        session.status = 'closed';
        session.updatedAt = now;
        closed += 1;
      }
    }
    this.activeSessionId = null;
    if (closed > 0) {
      this._persist();
      this._emitUpdate('sessions_cleared', { closed });
    }
    return closed;
  }
}
