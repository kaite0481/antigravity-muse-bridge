import { EventEmitter } from 'node:events';
import { validateWorkspacePath } from '../shared/config.mjs';
import {
  chunkReplyText,
  DAEMON_CMDS,
  formatErrorMessage,
  formatStatusMessage,
  generateId,
  parseAgyCmdBlock,
  parseSlashCommand,
  PREFIXES,
} from '../shared/protocol.mjs';
import { BridgeError } from './state-machine.mjs';

function normalizeControlAction(val) {
  if (typeof val !== 'string') return null;
  const s = val.toLowerCase().trim();
  if (s === 'abort' || s === 'cancel') return 'stop';
  if (s === 'status' || s === 'stop' || s === 'reset' || s === 'help') return s;
  return null;
}

export class ReverseManager extends EventEmitter {
  constructor({
    store,
    stateMachine,
    echoRegistry,
    wsHub,
    executor,
    logger,
    initialTasks = [],
    initialConversations = {},
    onControlAbort = null,
    onControlReset = null,
    getStatusSummary = null,
    onPersist = null,
    userMuseCooldownMs = 20000,
  }) {
    super();
    this.store = store;
    this.stateMachine = stateMachine;
    this.echoRegistry = echoRegistry;
    this.wsHub = wsHub;
    this.executor = executor;
    this.logger = logger;
    this.onControlAbort = onControlAbort;
    this.onControlReset = onControlReset;
    this.getStatusSummary = getStatusSummary;
    this.onPersist = onPersist;
    this.userMuseCooldownMs = Math.max(0, Number(userMuseCooldownMs ?? 20000));

    this.tasks = new Map();
    for (const t of initialTasks) {
      if (t && t.taskId) {
        this.tasks.set(t.taskId, { ...t });
      }
    }

    this.lastConversationBySideChat = { ...(initialConversations || {}) };
    this.lastUserTriggerBySideChat = new Map();
    this.activeTaskId = null;
    this.activeHandle = null;

    this.wsHub.on('reverse_trigger', (payload) => {
      this.handleExtensionTrigger(payload).catch((err) => {
        this.logger.error('reverse', 'Unhandled error processing ext.reverse_trigger', {
          error: err.message,
        });
      });
    });
  }

  _persist() {
    if (typeof this.onPersist === 'function') {
      this.onPersist();
    }
  }

  _emitUpdate(eventType, extra = {}) {
    this.emit('update', {
      eventType,
      activeReverseTask: this.getActiveTask(),
      recentReverseTasks: this.getRecentTasks(20),
      ...extra,
    });
  }

  getActiveTask() {
    if (!this.activeTaskId) return null;
    const t = this.tasks.get(this.activeTaskId);
    return t ? structuredClone(t) : null;
  }

  getTask(taskId) {
    const t = this.tasks.get(taskId);
    return t ? structuredClone(t) : null;
  }

  getRecentTasks(limit = 50) {
    const all = Array.from(this.tasks.values()).sort((a, b) =>
      String(b.startedAt || '').localeCompare(String(a.startedAt || ''))
    );
    return all.slice(0, limit).map((t) => structuredClone(t));
  }

  getConversationsMap() {
    return { ...this.lastConversationBySideChat };
  }

  clearConversations() {
    this.lastConversationBySideChat = {};
    this._persist();
    this._emitUpdate('context_cleared', {});
  }

  setConversationForSideChat(sideChatName, { id, mode, cwd }) {
    if (!sideChatName || !id) return;
    this.lastConversationBySideChat[sideChatName] = { id, mode, cwd };
    this._persist();
    this._emitUpdate('conversation_bound', { sideChatName, conversationId: id });
  }

  _trimTasks() {
    const all = Array.from(this.tasks.values()).sort((a, b) =>
      String(b.startedAt || '').localeCompare(String(a.startedAt || ''))
    );
    if (all.length > 50) {
      for (const old of all.slice(50)) {
        if (old.taskId !== this.activeTaskId) {
          this.tasks.delete(old.taskId);
        }
      }
    }
  }

  /**
   * Injects a bridge-formatted message back into Muse via extension.
   * ALWAYS records SHA-256 hash in Echo Registry BEFORE sending so it is never re-triggered!
   */
  async injectToMuse(text, { taskId = null } = {}) {
    const contentHash = this.echoRegistry.recordOutbound(text);
    if (!this.wsHub.isConnected()) {
      this.logger.warn('reverse', 'Skipped inject_message because extension is disconnected', { taskId });
      return false;
    }
    try {
      await this.wsHub.sendCommand(
        DAEMON_CMDS.INJECT_MESSAGE,
        { text, taskId, contentHash },
        15000
      );
      return true;
    } catch (err) {
      this.logger.error('reverse', 'Failed to inject message into Muse', {
        taskId,
        error: err.message,
      });
      return false;
    }
  }

  /**
   * Normalizes an extension trigger payload (works identically for Mobile Muse synced bubbles
   * and manually typed PC Web Edge Muse messages — never checks focus/origin!).
   */
  _normalizeTriggerPayload(payload = {}) {
    const config = this.store.getConfig();
    const slashPrefix = config.reverse.slashPrefix || '/agy';
    const cmdObj =
      payload.command && typeof payload.command === 'object' && !Array.isArray(payload.command)
        ? payload.command
        : null;
    const source =
      payload.source ||
      (payload.agyCmd || cmdObj?.kind === 'muse_cmd' ? 'extension_muse' : 'extension_user');
    const rawText = String(payload.rawText ?? payload.text ?? payload.prompt ?? '').trim();
    const triggerMessageId =
      payload.triggerMessageId ||
      payload.messageId ||
      cmdObj?.id ||
      payload.agyCmd?.id ||
      null;
    const contentHash = payload.contentHash || null;
    const sideChatName =
      payload.sideChatName || this.wsHub.getExtensionState().sideChatName || config.boundSideChat;

    // 1. Check explicit controlAction (top-level or inside parsed command object/string)
    const explicitControl =
      normalizeControlAction(payload.controlAction) ||
      normalizeControlAction(cmdObj?.controlAction) ||
      normalizeControlAction(cmdObj?.action) ||
      normalizeControlAction(typeof payload.command === 'string' ? payload.command : null);

    if (explicitControl) {
      return {
        source,
        rawText,
        triggerMessageId,
        contentHash,
        sideChatName,
        command: explicitControl,
        prompt: String(payload.prompt ?? cmdObj?.prompt ?? '').trim(),
        cwd: payload.cwd ?? cmdObj?.cwd,
        mode: payload.mode ?? cmdObj?.mode,
        model: payload.model ?? cmdObj?.model,
        conversationId: payload.conversationId ?? cmdObj?.conversationId,
        newConversation: Boolean(payload.newConversation || cmdObj?.newConversation),
      };
    }

    // 2. Pre-parsed command object from extension (handles multi-block agy-cmd & slash commands without re-parsing rawText!)
    if (cmdObj) {
      return {
        source,
        rawText,
        triggerMessageId,
        contentHash,
        sideChatName,
        command: 'run',
        prompt: String(payload.prompt ?? cmdObj.prompt ?? '').trim(),
        cwd: payload.cwd ?? cmdObj.cwd,
        mode: payload.mode ?? cmdObj.mode,
        model: payload.model ?? cmdObj.model,
        conversationId: payload.conversationId ?? cmdObj.conversationId,
        newConversation: Boolean(payload.newConversation || cmdObj.newConversation),
      };
    }

    // 3. Legacy/raw agyCmd object or unparsed fenced ```agy-cmd ... ``` block
    let agyCmd = payload.agyCmd && typeof payload.agyCmd === 'object' ? payload.agyCmd : null;
    if (!agyCmd && source === 'extension_muse') {
      agyCmd = parseAgyCmdBlock(rawText);
    }

    if (agyCmd) {
      const agyControl =
        normalizeControlAction(agyCmd.controlAction) || normalizeControlAction(agyCmd.action);
      return {
        source,
        rawText,
        triggerMessageId: triggerMessageId || agyCmd.id || null,
        contentHash,
        sideChatName,
        command: agyControl || 'run',
        prompt: String(agyCmd.prompt ?? payload.prompt ?? '').trim(),
        cwd: agyCmd.cwd || payload.cwd,
        mode: agyCmd.mode || payload.mode,
        model: agyCmd.model || payload.model,
        conversationId: agyCmd.conversationId || payload.conversationId,
        newConversation: Boolean(agyCmd.newConversation || payload.newConversation),
      };
    }

    // 4. Raw slash-command parsing (supports /agy status|stop|abort|cancel|reset|help|new|...)
    const parsedSlash = parseSlashCommand(rawText, slashPrefix);
    if (parsedSlash.matched) {
      return {
        source,
        rawText,
        triggerMessageId,
        contentHash,
        sideChatName,
        command: parsedSlash.command,
        prompt: parsedSlash.prompt || String(payload.prompt ?? '').trim(),
        cwd: payload.cwd || parsedSlash.cwd,
        mode: payload.mode || parsedSlash.mode,
        model: payload.model || parsedSlash.model,
        conversationId: payload.conversationId,
        newConversation: Boolean(payload.newConversation || parsedSlash.newConversation),
      };
    }

    return {
      source,
      rawText,
      triggerMessageId,
      contentHash,
      sideChatName,
      command: 'run',
      prompt: String(payload.prompt ?? rawText).trim(),
      cwd: payload.cwd,
      mode: payload.mode,
      model: payload.model,
      conversationId: payload.conversationId,
      newConversation: Boolean(payload.newConversation),
    };
  }

  async handleExtensionTrigger(payload = {}) {
    const normalized = this._normalizeTriggerPayload(payload);

    // Layer 1: Echo Registry SHA-256 + [AGY-*] prefix rejection
    const echoCheck = this.echoRegistry.isEcho(normalized.rawText || normalized.prompt, normalized.contentHash);
    if (echoCheck.isEcho) {
      this.stateMachine.bumpStat('echoSuppressed');
      this.logger.info('reverse', `Suppressed echo trigger (${echoCheck.reason})`, {
        triggerMessageId: normalized.triggerMessageId,
      });
      return { ok: true, ignored: true, reason: `echo_${echoCheck.reason}` };
    }

    // Layer 2: Trigger messageId deduplication
    if (normalized.triggerMessageId) {
      if (this.echoRegistry.hasSeenTrigger(normalized.triggerMessageId)) {
        this.stateMachine.bumpStat('dedupSuppressed');
        this.logger.info('reverse', 'Suppressed duplicate trigger messageId', {
          triggerMessageId: normalized.triggerMessageId,
        });
        return { ok: true, ignored: true, reason: 'duplicate_message_id' };
      }
      this.echoRegistry.markTriggerSeen(normalized.triggerMessageId);
    }

    // Immediate control commands bypass direction lock & killSwitch!
    if (['status', 'stop', 'reset', 'help'].includes(normalized.command)) {
      return this._executeControlCommand(normalized.command, { injectReply: true });
    }

    return this.dispatch({
      source: normalized.source,
      triggerMessageId: normalized.triggerMessageId,
      prompt: normalized.prompt,
      rawText: normalized.rawText,
      contentHash: normalized.contentHash,
      sideChatName: normalized.sideChatName,
      cwd: normalized.cwd,
      mode: normalized.mode,
      model: normalized.model,
      conversationId: normalized.conversationId,
      newConversation: normalized.newConversation,
      injectReply: true,
      skipDedupCheck: true, // already marked seen above
    });
  }

  async _executeControlCommand(command, { injectReply = true } = {}) {
    let replyText = '';

    if (command === 'status') {
      const summary = typeof this.getStatusSummary === 'function' ? await this.getStatusSummary() : {};
      const lockState = summary.lockState || this.stateMachine.lockState;
      const killSwitch = summary.killSwitch ?? this.stateMachine.killSwitch;
      const agyAuth = summary.agyHealth?.authenticated ? 'authenticated' : 'NOT signed in';
      const activeRev = this.getActiveTask();
      const activeFwd = summary.activeForwardSession;
      replyText = formatStatusMessage(
        `lockState=${lockState} | killSwitch=${killSwitch ? 'ON' : 'OFF'} | agy=${agyAuth}` +
          (activeRev ? ` | activeReverse=${activeRev.taskId}` : '') +
          (activeFwd ? ` | activeForward=${activeFwd.sessionId} (R${activeFwd.round}/${activeFwd.maxRounds})` : '')
      );
    } else if (command === 'stop') {
      if (typeof this.onControlAbort === 'function') {
        await this.onControlAbort({ enableKillSwitch: false, reason: 'Stopped via /agy stop' });
      }
      replyText = formatStatusMessage(
        'Stopped active task(s). Lock state is now ABORTED; send /agy reset to resume.'
      );
    } else if (command === 'reset') {
      this.lastConversationBySideChat = {};
      if (typeof this.onControlReset === 'function') {
        await this.onControlReset({ reason: 'Reset via /agy reset' });
      }
      this._persist();
      replyText = formatStatusMessage('Bridge reset to IDLE (killSwitch OFF, conversation context cleared). Ready for commands.');
    } else {
      replyText = formatStatusMessage(
        'Commands: /agy <prompt> | /agy new <prompt> | /agy cwd=<dir> mode=<plan|accept-edits|auto> <prompt> | /agy status | /agy stop | /agy reset | /agy help'
      );
    }

    this.logger.info('reverse', `Executed control command "/agy ${command}"`);
    if (injectReply) {
      await this.injectToMuse(replyText);
    }
    return { ok: true, status: 'control_executed', command, message: replyText };
  }

  async dispatch(params = {}) {
    const config = this.store.getConfig();
    const source = params.source || 'api';
    const injectReply = params.injectReply !== undefined ? Boolean(params.injectReply) : source !== 'api' || this.wsHub.isConnected();
    const rawPrompt = String(params.prompt ?? '').trim();

    // Check if REST caller sent a raw `/agy status|stop|reset|help` prompt
    const parsedSlash = parseSlashCommand(rawPrompt, config.reverse.slashPrefix || '/agy');
    if (parsedSlash.matched && ['status', 'stop', 'reset', 'help'].includes(parsedSlash.command)) {
      return this._executeControlCommand(parsedSlash.command, { injectReply });
    }

    // Echo & prefix check (even on API dispatch if rawText/prompt has bridge prefix)
    const echoCheck = this.echoRegistry.isEcho(params.rawText || rawPrompt, params.contentHash);
    if (echoCheck.isEcho) {
      this.stateMachine.bumpStat('echoSuppressed');
      throw new BridgeError(`Rejected reverse dispatch due to echo protection (${echoCheck.reason}).`, {
        code: 'ECHO_SUPPRESSED',
        statusCode: 409,
      });
    }

    // Dedup check for REST callers providing triggerMessageId
    if (!params.skipDedupCheck && params.triggerMessageId) {
      if (this.echoRegistry.hasSeenTrigger(params.triggerMessageId)) {
        this.stateMachine.bumpStat('dedupSuppressed');
        return {
          ok: true,
          status: 'duplicate_ignored',
          message: `Duplicate triggerMessageId "${params.triggerMessageId}" ignored.`,
        };
      }
      this.echoRegistry.markTriggerSeen(params.triggerMessageId);
    }

    // Policy checks
    if (!config.reverse.enabled) {
      const msg = 'Reverse execution is disabled in config.';
      if (injectReply && source !== 'api') await this.injectToMuse(formatErrorMessage(msg));
      throw new BridgeError(msg, { code: 'REVERSE_DISABLED', statusCode: 403 });
    }
    if (source === 'extension_user' && !config.reverse.allowUserSlashCommand) {
      const msg = 'User slash commands (/agy) are disabled in config.';
      if (injectReply) await this.injectToMuse(formatErrorMessage(msg));
      throw new BridgeError(msg, { code: 'SLASH_COMMAND_DISABLED', statusCode: 403 });
    }
    if (source === 'extension_muse' && !config.reverse.allowMuseDelegated) {
      const msg = 'Muse-delegated agy-cmd blocks are disabled in config.';
      if (injectReply) await this.injectToMuse(formatErrorMessage(msg));
      throw new BridgeError(msg, { code: 'MUSE_DELEGATED_DISABLED', statusCode: 403 });
    }

    const effectivePrompt = parsedSlash.matched ? parsedSlash.prompt : rawPrompt;
    if (!effectivePrompt) {
      const msg = 'Reverse task prompt cannot be empty.';
      if (injectReply && source !== 'api') await this.injectToMuse(formatErrorMessage(msg));
      throw new BridgeError(msg, { code: 'INVALID_PROMPT', statusCode: 400 });
    }

    const sideChatKey =
      params.sideChatName || this.wsHub.getExtensionState().sideChatName || config.boundSideChat || 'default';

    // #58 Anti-double-trigger: suppress redundant extension_muse agy-cmd echo within 20s of a user /agy trigger on same sideChat
    if (source === 'extension_muse' && this.userMuseCooldownMs > 0) {
      const lastUserAt = this.lastUserTriggerBySideChat.get(sideChatKey) || 0;
      const sinceUserMs = Date.now() - lastUserAt;
      if (lastUserAt > 0 && sinceUserMs < this.userMuseCooldownMs) {
        this.stateMachine.bumpStat('dedupSuppressed');
        this.logger.info('reverse', 'Suppressed redundant extension_muse trigger within user /agy cooldown', {
          sideChatName: sideChatKey,
          sinceUserMs,
          triggerMessageId: params.triggerMessageId || null,
        });
        return {
          ok: true,
          ignored: true,
          status: 'duplicate_ignored',
          reason: 'user_turn_cooldown',
          message: `Ignored redundant Muse agy-cmd within ${this.userMuseCooldownMs}ms of user /agy trigger.`,
        };
      }
    }

    // Upfront workspace boundary check BEFORE acquiring lock or sending Accepted ACK!
    const cwd = params.cwd || parsedSlash.cwd || config.reverse.defaultCwd;
    const wsCheck = validateWorkspacePath(cwd, config.reverse.allowedWorkspaces);
    if (!wsCheck.ok) {
      this.logger.warn('reverse', 'Blocked reverse task outside allowedWorkspaces', {
        source,
        cwd,
        error: wsCheck.error,
      });
      if (injectReply && source !== 'api') {
        await this.injectToMuse(formatErrorMessage(wsCheck.error));
      }
      throw new BridgeError(wsCheck.error, {
        code: 'WORKSPACE_FORBIDDEN',
        statusCode: 403,
        details: { cwd, allowedWorkspaces: config.reverse.allowedWorkspaces },
      });
    }

    // Direction lock & killSwitch enforcement
    try {
      this.stateMachine.acquireReverse();
    } catch (err) {
      if (injectReply && source !== 'api') {
        await this.injectToMuse(formatErrorMessage(err.message));
      }
      throw err;
    }

    if (source === 'extension_user') {
      this.lastUserTriggerBySideChat.set(sideChatKey, Date.now());
    }

    const taskId = generateId('rev');
    // #58/#62: When source === 'extension_muse' and allowMuseModeOverride is false, always use config.reverse.agyMode
    const mode =
      source === 'extension_muse' && !config.reverse.allowMuseModeOverride
        ? config.reverse.agyMode
        : params.mode || parsedSlash.mode || config.reverse.agyMode;
    const model = params.model || parsedSlash.model || config.reverse.agyModel || undefined;
    const timeoutMs = Number(params.timeoutMs) || config.reverse.timeoutMs;
    const startedAt = new Date().toISOString();

    const newConversation = Boolean(params.newConversation || parsedSlash.newConversation);
    let cachedConvId;
    if (!newConversation && !params.conversationId) {
      const entry = this.lastConversationBySideChat[sideChatKey];
      if (entry && typeof entry === 'object' && entry.id) {
        const sameMode = entry.mode === mode;
        const sameCwd = String(entry.cwd || '').toLowerCase() === String(cwd || '').toLowerCase();
        if (sameMode && sameCwd) {
          cachedConvId = entry.id;
        }
      }
    }
    const conversationId = newConversation
      ? undefined
      : params.conversationId || cachedConvId || undefined;

    const task = {
      taskId,
      source,
      triggerMessageId: params.triggerMessageId || null,
      sideChatName: sideChatKey,
      prompt: effectivePrompt,
      cwd,
      mode,
      model: model || '',
      conversationId: conversationId || null,
      newConversation,
      status: 'running',
      startedAt,
      completedAt: null,
      durationMs: 0,
      output: '',
      error: null,
      progressLog: [],
    };

    this.tasks.set(taskId, task);
    this.activeTaskId = taskId;
    this.stateMachine.bumpStat('reverseTasksReceived');
    this._trimTasks();
    this._persist();
    this._emitUpdate('task_started', { task: structuredClone(task) });

    this.logger.info('reverse', `Started reverse task #${taskId} from ${source}`, {
      taskId,
      source,
      cwd,
      mode,
      newConversation,
      conversationId: conversationId || null,
    });

    // Immediate ACK to Muse (suppressed when silentStatusPush=true to keep Muse chat clean)
    const silentStatus = config.reverse.silentStatusPush !== false;
    if (injectReply && !silentStatus) {
      await this.injectToMuse(
        formatStatusMessage(`Accepted (${mode}, cwd=${cwd}). Running Antigravity...`, taskId),
        { taskId }
      );
    }

    // Kick off executor asynchronously
    this._runExecutorTask(task, { timeoutMs, injectReply }).catch((err) => {
      this.logger.error('reverse', `Unexpected failure in task #${taskId}`, { error: err.message });
    });

    return {
      ok: true,
      taskId,
      status: 'running',
      message: 'Reverse task dispatched',
    };
  }

  async _runExecutorTask(task, { timeoutMs, injectReply }) {
    const config = this.store.getConfig();
    const statusIntervalMs = config.reverse.statusUpdateIntervalMs || 25000;
    let lastStatusPushAt = Date.now();
    const startTs = Date.now();

    let handle;
    try {
      handle = this.executor.startTask({
        taskId: task.taskId,
        prompt: task.prompt,
        cwd: task.cwd,
        mode: task.mode,
        model: task.model || undefined,
        conversationId: task.conversationId || undefined,
        newConversation: Boolean(task.newConversation),
        timeoutMs,
        onProgress: (evt) => {
          const summary = String(evt?.summary || evt?.type || 'working').trim();
          const item = {
            ts: new Date().toISOString(),
            type: evt?.type || 'status',
            summary,
          };
          task.progressLog.push(item);
          if (task.progressLog.length > 100) task.progressLog.shift();
          this._emitUpdate('task_progress', { taskId: task.taskId, progress: item });

          if (injectReply && config.reverse.silentStatusPush === false && summary) {
            const now = Date.now();
            if (now - lastStatusPushAt >= statusIntervalMs) {
              lastStatusPushAt = now;
              this.injectToMuse(formatStatusMessage(summary, task.taskId), { taskId: task.taskId }).catch(() => {});
            }
          }
        },
      });
    } catch (err) {
      await this._completeTask(
        task,
        {
          ok: false,
          status: 'error',
          output: '',
          error: err.message,
          durationMs: Date.now() - startTs,
        },
        injectReply
      );
      return;
    }

    this.activeHandle = handle;

    let result;
    try {
      result = await handle.promise;
    } catch (err) {
      result = {
        ok: false,
        status: 'error',
        output: '',
        error: err.message,
        durationMs: Date.now() - startTs,
      };
    }

    await this._completeTask(task, result, injectReply);
  }

  async _completeTask(task, result, injectReply) {
    const config = this.store.getConfig();
    const status = result?.status || (result?.ok ? 'completed' : 'error');

    task.status = status;
    task.output = String(result?.output ?? '');
    task.error = result?.error ? String(result.error) : null;
    task.durationMs = typeof result?.durationMs === 'number' ? result.durationMs : 0;
    task.completedAt = new Date().toISOString();

    if (result?.conversationId) {
      task.conversationId = result.conversationId;
      if (status === 'completed' || result?.ok) {
        this.lastConversationBySideChat[task.sideChatName] = {
          id: result.conversationId,
          mode: task.mode,
          cwd: task.cwd,
        };
      } else {
        delete this.lastConversationBySideChat[task.sideChatName];
      }
    } else if (status === 'error' || status === 'timeout') {
      delete this.lastConversationBySideChat[task.sideChatName];
    }

    if (this.activeTaskId === task.taskId) {
      this.activeTaskId = null;
      this.activeHandle = null;
    }

    if (status === 'completed' || result?.ok) {
      this.stateMachine.bumpStat('reverseTasksCompleted');
    } else {
      this.stateMachine.bumpStat('reverseTasksFailed');
    }

    if (status !== 'aborted') {
      this.stateMachine.releaseReverse();
    }

    this._persist();
    this.logger.info('reverse', `Reverse task #${task.taskId} finished (${status})`, {
      taskId: task.taskId,
      status,
      durationMs: task.durationMs,
      conversationId: task.conversationId,
    });
    this._emitUpdate('task_complete', { task: structuredClone(task) });

    if (!injectReply) return;

    if (status === 'completed' || result?.ok) {
      const chunks = chunkReplyText(task.output, config.reverse.maxReplyChunkChars, {
        taskId: task.taskId,
        prefix: PREFIXES.RESULT,
      });
      for (const chunk of chunks) {
        await this.injectToMuse(chunk, { taskId: task.taskId });
      }
    } else if (status === 'auth_required') {
      const authMsg =
        `Antigravity CLI (agy.exe) is not signed in. Please run one-time interactive sign-in on your PC: ` +
        `${config.reverse.agyPath} (or run scripts/login-agy.ps1).` +
        (task.error ? ` Details: ${task.error}` : '');
      await this.injectToMuse(formatErrorMessage(authMsg, task.taskId), { taskId: task.taskId });
    } else if (status === 'aborted') {
      await this.injectToMuse(formatStatusMessage('Task aborted.', task.taskId), { taskId: task.taskId });
    } else {
      const errBody = task.error || `Task ended with status "${status}"`;
      const chunks = chunkReplyText(errBody, config.reverse.maxReplyChunkChars, {
        taskId: task.taskId,
        prefix: PREFIXES.ERR,
      });
      for (const chunk of chunks) {
        await this.injectToMuse(chunk, { taskId: task.taskId });
      }
    }
  }

  abortTask(taskId) {
    if (!taskId || this.activeTaskId !== taskId) {
      const existing = this.tasks.get(taskId);
      if (!existing) {
        throw new BridgeError(`Reverse task "${taskId}" not found.`, {
          code: 'TASK_NOT_FOUND',
          statusCode: 404,
        });
      }
      return { ok: true, aborted: false, taskId, status: existing.status };
    }

    let aborted = false;
    if (this.activeHandle && typeof this.activeHandle.abort === 'function') {
      this.activeHandle.abort();
      aborted = true;
    } else if (typeof this.executor?.abortTask === 'function') {
      aborted = Boolean(this.executor.abortTask(taskId));
    }

    this.logger.info('reverse', `Aborted reverse task #${taskId}`);
    return { ok: true, aborted, taskId };
  }

  abortAll() {
    let count = 0;
    if (this.activeHandle && typeof this.activeHandle.abort === 'function') {
      this.activeHandle.abort();
      count += 1;
    }
    if (typeof this.executor?.abortAll === 'function') {
      count = Math.max(count, Number(this.executor.abortAll()) || 0);
    }
    return count;
  }
}
