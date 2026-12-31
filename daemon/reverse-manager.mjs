import { EventEmitter } from 'node:events';
import path from 'node:path';
import { resolveAllowedWorkspace, validateWorkspacePath } from '../shared/config.mjs';
import {
  chunkReplyText,
  DAEMON_CMDS,
  detectRemoteOptionsHint,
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
  if (s === 'monitor' || s === 'trace' || s === 'audit') return 'inspect';
  if (s === 'sync-protocol' || s === 'sync_protocol') return 'sync';
  if (s === 'status' || s === 'stop' || s === 'reset' || s === 'help' || s === 'inspect' || s === 'cwd' || s === 'new' || s === 'sync') {
    return s;
  }
  return null;
}

function formatWorkspaceChoices(allowedWorkspaces = [], activeCwd = '') {
  const roots = Array.isArray(allowedWorkspaces) ? allowedWorkspaces.filter(Boolean) : [];
  if (roots.length === 0) return '(未配置白名单目录)';
  const normActive = activeCwd ? path.resolve(activeCwd).toLowerCase() : '';
  return roots
    .map((r) => {
      const rp = path.resolve(r);
      const base = path.basename(rp) || rp;
      const mark = normActive && rp.toLowerCase() === normActive ? '★ ' : '';
      return `${mark}[${base}] ${rp}`;
    })
    .join(' | ');
}

function formatAuditBlockForMuse(
  audit,
  {
    conversationId = null,
    runState = 'RUN_STATE_IDLE',
    durationMs = 0,
    cwd = '',
    otherRunningConversations = [],
    compact = true,
  } = {}
) {
  const shortId = conversationId ? String(conversationId).slice(0, 8) : '-';
  const secs = durationMs > 0 ? `${Math.round(durationMs / 1000)}s` : '-';
  const a = audit || {};
  const touched = Array.isArray(a.filesTouched) ? a.filesTouched : [];
  const cmds = Array.isArray(a.commandsRun) ? a.commandsRun : [];
  const failedCmds = cmds.filter((c) => typeof c.exitCode === 'number' && c.exitCode !== 0);
  const others = Array.isArray(otherRunningConversations) ? otherRunningConversations : [];
  const stateShort = String(runState || 'RUN_STATE_IDLE').replace(/^RUN_STATE_/, '');

  const shouldExpand =
    !compact ||
    touched.length > 0 ||
    failedCmds.length > 0 ||
    others.length > 0 ||
    stateShort !== 'IDLE';

  if (!shouldExpand) {
    const cwdBase = cwd ? path.basename(path.resolve(cwd)) || cwd : '';
    return `[审计 ${shortId} · ${stateShort} · ${secs}${cwdBase ? ` · ${cwdBase}` : ''} · ${a.totalToolCalls || 0}工具/${a.totalCommandsRun || 0}命令/0改文件]`;
  }

  const lines = [
    '---',
    '[真实执行审计 · transcript.jsonl 底层核验]',
    `- 会话: ${shortId} | 桌面真实状态: ${runState} | 耗时: ${secs}${cwd ? ` | 工作目录: ${cwd}` : ''}`,
    `- 工具调用: 共 ${a.totalToolCalls || 0} 次（命令 ${a.totalCommandsRun || 0} 次 · 读取 ${a.filesReadCount || 0} 次 · 写入/修改 ${touched.length} 个文件）`,
  ];

  if (cmds.length > 0) {
    const cmdList = cmds
      .slice(-5)
      .map((c) => {
        const exitStr = typeof c.exitCode === 'number' ? `exit=${c.exitCode}` : c.status || 'ran';
        return `\`${String(c.command || '').slice(0, 90)}\` (${exitStr})`;
      })
      .join(' ; ');
    lines.push(`- 实际执行命令: ${cmdList}`);
  } else {
    lines.push('- 实际执行命令: 无（未运行终端/系统命令）');
  }

  if (touched.length > 0) {
    lines.push(`- 实际修改/写入文件: ${touched.slice(0, 8).join(', ')}`);
  } else {
    lines.push('- 实际修改/写入文件: 无（只读，未改动任何文件）');
  }

  if (others.length > 0) {
    const otherStr = others
      .map(
        (c) =>
          `${String(c.conversationId || c.shortId || '').slice(0, 8)}「${String(c.title || c.summary || '未命名').slice(0, 28)}」(${c.runState}${c.lastAction ? `, 最近: ${String(c.lastAction).slice(0, 48)}` : ''})`
      )
      .join('；');
    lines.push(`- ⚠️ 警告：检测到桌面端另有 ${others.length} 个 [Muse] 对话仍在后台运行: ${otherStr}`);
  }

  return lines.join('\n');
}

function formatInspectSnapshotForMuse(inspectRes, { boundConv, activeCwd, allowedWorkspaces, detailed = false } = {}) {
  const lines = [];
  const boundShort = boundConv?.id ? boundConv.id.slice(0, 8) : '(尚未创建)';
  lines.push(`绑定对话: ${boundShort} | 当前工作目录: ${activeCwd || '-'}`);
  lines.push(`可选白名单目录: ${formatWorkspaceChoices(allowedWorkspaces, activeCwd)}`);

  if (!inspectRes || inspectRes.skipped) {
    lines.push('桌面端实时监控: Desktop Sidecar Relay 未连接（当前仅本地 CLI/守护进程视图）');
    return lines.join('\n');
  }
  if (!inspectRes.ok) {
    lines.push(`桌面端实时监控查询失败: ${inspectRes.error || 'unknown error'}`);
    return lines.join('\n');
  }

  const running = Array.isArray(inspectRes.runningConversations) ? inspectRes.runningConversations : [];
  if (running.length > 0) {
    lines.push(`⚠️ 桌面端实测【正在运行】的 [Muse] 对话 (${running.length} 个):`);
    for (const c of running) {
      lines.push(
        `  • ${c.shortId} 「${String(c.title || c.summary || '未命名').slice(0, 32)}」 | 状态=${c.runState} | 工具=${c.totalToolCalls || 0}次(命令${c.totalCommandsRun || 0}/写文件${c.filesTouchedCount || 0})${c.lastAction ? ` | 最近操作: ${c.lastAction}` : ''}`
      );
    }
  } else {
    lines.push('✅ 桌面端实测：当前无运行中的 [Muse] 对话（全部 RUN_STATE_IDLE）');
  }

  const b = inspectRes.boundConversation;
  if (b && b.conversationId) {
    if (b.exists === false) {
      lines.push(`当前绑定对话 ${b.shortId}: 桌面端已不存在/已删除（下次指令将自动重建）`);
    } else {
      lines.push(
        `当前绑定对话 ${b.shortId} 实况: 状态=${b.runState} | 累计工具=${b.totalToolCalls || 0}次(命令${b.totalCommandsRun || 0}/写文件${b.filesTouchedCount || 0})${b.lastAction ? ` | 最新操作=${b.lastAction}` : ''}`
      );
      if (detailed && Array.isArray(b.recentActions) && b.recentActions.length > 0) {
        const trace = b.recentActions
          .slice(-6)
          .map((a) => {
            const ex = typeof a.exitCode === 'number' ? `[exit=${a.exitCode}]` : '';
            return `${a.name}${a.target ? `(${a.target})` : ''}${ex}`;
          })
          .join(' → ');
        lines.push(`最近真实工具轨迹 (transcript.jsonl): ${trace}`);
      }
      if (detailed && Array.isArray(b.filesTouched) && b.filesTouched.length > 0) {
        lines.push(`本对话实际修改文件: ${b.filesTouched.join(', ')}`);
      }
      if (detailed && b.lastReplySnippet) {
        lines.push(`最近回复摘要: ${b.lastReplySnippet.replace(/\s+/g, ' ').slice(0, 140)}`);
      }
    }
  }

  if (detailed && Array.isArray(inspectRes.recentConversations) && inspectRes.recentConversations.length > 0) {
    const others = inspectRes.recentConversations
      .filter((c) => !b || c.conversationId !== b.conversationId)
      .slice(0, 4);
    if (others.length > 0) {
      lines.push(
        '其他最近 [Muse] 对话: ' +
          others
            .map(
              (c) =>
                `${c.shortId}「${String(c.title || c.summary || '未命名').slice(0, 22)}」(${c.runState}, ${c.totalToolCalls || 0}工具)`
            )
            .join(' ; ')
      );
    }
  }

  return lines.join('\n');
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
    onSyncProtocol = null,
    onStopForward = null,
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
    this.onSyncProtocol = onSyncProtocol;
    this.onStopForward = onStopForward;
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
    if (!sideChatName) return;
    const prev = this.lastConversationBySideChat[sideChatName] || {};
    const nextId = id !== undefined ? id : prev.id || null;
    const nextCwd = cwd || prev.cwd || this.store.getConfig().reverse.defaultCwd;
    const nextMode = mode || prev.mode || this.store.getConfig().reverse.agyMode;
    this.lastConversationBySideChat[sideChatName] = {
      id: nextId,
      mode: nextMode,
      cwd: nextCwd,
      updatedAt: new Date().toISOString(),
    };
    this._persist();
    this._emitUpdate('conversation_bound', { sideChatName, conversationId: nextId, cwd: nextCwd });
  }

  getActiveCwdForSideChat(sideChatName) {
    const config = this.store.getConfig();
    const key = sideChatName || this.wsHub.getExtensionState().sideChatName || config.boundSideChat || 'AGY-Bridge';
    const entry = this.lastConversationBySideChat[key];
    if (entry?.cwd) {
      const check = validateWorkspacePath(entry.cwd, config.reverse.allowedWorkspaces);
      if (check.ok) return check.resolvedPath;
    }
    return config.reverse.defaultCwd;
  }

  async inspectGroundTruth({ sideChatName = null, limit = 6 } = {}) {
    const config = this.store.getConfig();
    const key = sideChatName || this.wsHub.getExtensionState().sideChatName || config.boundSideChat || 'AGY-Bridge';
    const boundConv = this.lastConversationBySideChat[key] || null;
    const activeCwd = this.getActiveCwdForSideChat(key);
    let desktop = { ok: false, skipped: true, reason: 'executor_no_inspect' };
    if (typeof this.executor?.inspectDesktop === 'function') {
      desktop = await this.executor.inspectDesktop({
        boundConversationId: boundConv?.id || '',
        limit,
      });
    }
    return {
      ok: true,
      sideChatName: key,
      boundConversation: boundConv,
      activeCwd,
      allowedWorkspaces: config.reverse.allowedWorkspaces || [],
      activeReverseTask: this.getActiveTask(),
      desktop,
    };
  }

  async stopActiveWithVerification({ reason = 'Stopped via /agy stop', sideChatName = null, injectReply = true } = {}) {
    return this._executeControlCommand('stop', {
      injectReply,
      sideChatName,
      prompt: reason,
    });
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
    if (['status', 'inspect', 'stop', 'reset', 'help', 'cwd', 'new', 'sync'].includes(normalized.command)) {
      return this._executeControlCommand(normalized.command, {
        injectReply: true,
        sideChatName: normalized.sideChatName,
        cwd: normalized.cwd,
        prompt: normalized.prompt,
      });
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

  async _executeControlCommand(command, { injectReply = true, sideChatName = null, cwd = null, prompt = '' } = {}) {
    const config = this.store.getConfig();
    const sideChatKey =
      sideChatName || this.wsHub.getExtensionState().sideChatName || config.boundSideChat || 'AGY-Bridge';
    const boundConv = this.lastConversationBySideChat[sideChatKey] || null;
    const activeCwd = this.getActiveCwdForSideChat(sideChatKey);
    let replyText = '';

    if (command === 'status' || command === 'inspect') {
      const summary = typeof this.getStatusSummary === 'function' ? await this.getStatusSummary() : {};
      const lockState = summary.lockState || this.stateMachine.lockState;
      const killSwitch = summary.killSwitch ?? this.stateMachine.killSwitch;
      const agyAuth = summary.agyHealth?.authenticated ? 'authenticated' : 'NOT signed in';
      const activeRev = this.getActiveTask();
      const activeFwd = summary.activeForwardSession;

      let inspectRes = { ok: false, skipped: true };
      if (typeof this.executor?.inspectDesktop === 'function') {
        try {
          inspectRes = await this.executor.inspectDesktop({
            boundConversationId: activeRev?.conversationId || boundConv?.id || '',
            limit: command === 'inspect' ? 8 : 5,
          });
        } catch (err) {
          inspectRes = { ok: false, error: err.message };
        }
      }

      const headerLine =
        `lockState=${lockState} | killSwitch=${killSwitch ? 'ON' : 'OFF'} | agy=${agyAuth}` +
        (activeRev ? ` | activeReverse=${activeRev.taskId}` : '') +
        (activeFwd ? ` | activeForward=${activeFwd.sessionId} (R${activeFwd.round}/${activeFwd.maxRounds})` : '');

      const detailBlock = formatInspectSnapshotForMuse(inspectRes, {
        boundConv: activeRev?.conversationId
          ? { ...(boundConv || {}), id: activeRev.conversationId }
          : boundConv,
        activeCwd,
        allowedWorkspaces: config.reverse.allowedWorkspaces || [],
        detailed: command === 'inspect',
      });

      replyText = formatStatusMessage(`${headerLine}\n${detailBlock}`);
    } else if (command === 'cwd') {
      const requestedDir = String(cwd || prompt || '').trim();
      if (!requestedDir) {
        replyText = formatStatusMessage(
          `当前对话工作目录: ${activeCwd}\n可选白名单目录: ${formatWorkspaceChoices(config.reverse.allowedWorkspaces, activeCwd)}\n（使用 /agy cwd <目录名或完整路径> 或 agy-cmd {"action":"cwd","cwd":"目录名"} 即可切换目录，不会新开对话）`
        );
      } else {
        const wsCheck = resolveAllowedWorkspace(requestedDir, config.reverse.allowedWorkspaces);
        if (!wsCheck.ok) {
          replyText = formatErrorMessage(wsCheck.error);
        } else {
          const prev = this.lastConversationBySideChat[sideChatKey] || {};
          this.lastConversationBySideChat[sideChatKey] = {
            id: prev.id || null,
            mode: prev.mode || config.reverse.agyMode,
            cwd: wsCheck.resolvedPath,
            updatedAt: new Date().toISOString(),
          };
          if (this.activeTaskId) {
            const activeTask = this.tasks.get(this.activeTaskId);
            if (activeTask) activeTask.cwd = wsCheck.resolvedPath;
          }
          this._persist();
          this._emitUpdate('workspace_switched', {
            sideChatName: sideChatKey,
            cwd: wsCheck.resolvedPath,
            conversationId: prev.id || null,
          });
          const convNote = prev.id
            ? `仍锁定原对话 (${prev.id.slice(0, 8)})，未新开对话`
            : '尚未创建对话，下一条指令将在该目录创建对话';
          replyText = formatStatusMessage(
            `📁 已切换当前工作目录为: ${wsCheck.resolvedPath}（${convNote}）。\n可选目录: ${formatWorkspaceChoices(config.reverse.allowedWorkspaces, wsCheck.resolvedPath)}`
          );
        }
      }
    } else if (command === 'new') {
      let targetCwd = activeCwd;
      if (cwd) {
        const wsCheck = resolveAllowedWorkspace(cwd, config.reverse.allowedWorkspaces);
        if (!wsCheck.ok) {
          replyText = formatErrorMessage(wsCheck.error);
          if (injectReply) await this.injectToMuse(replyText);
          return { ok: false, status: 'workspace_forbidden', command, message: replyText };
        }
        targetCwd = wsCheck.resolvedPath;
      }
      this.lastConversationBySideChat[sideChatKey] = {
        id: null,
        mode: config.reverse.agyMode,
        cwd: targetCwd,
        updatedAt: new Date().toISOString(),
      };
      this._persist();
      this._emitUpdate('new_conversation_armed', { sideChatName: sideChatKey, cwd: targetCwd });
      replyText = formatStatusMessage(
        `✨ 已按你的明确要求重置对话绑定：下一条指令将在 Antigravity 开启全新对话（工作目录: ${targetCwd}）。`
      );
    } else if (command === 'stop') {
      // Honest Soft-Stop: NEVER clears conversation binding, NEVER lies if Antigravity is still running,
      // and NEVER traps Muse in ABORTED lock requiring a destructive reset!
      if (typeof this.onStopForward === 'function') {
        await this.onStopForward(prompt || 'Stopped via /agy stop').catch(() => {});
      }

      const activeTask = this.activeTaskId ? this.tasks.get(this.activeTaskId) : null;
      const targetConvId = activeTask?.conversationId || boundConv?.id || '';
      let stopRes = { ok: false, skipped: true };

      if (typeof this.executor?.stopDesktop === 'function') {
        if (activeTask) {
          activeTask.stopReported = true;
        }
        try {
          stopRes = await this.executor.stopDesktop({
            taskId: activeTask?.taskId || '',
            conversationId: targetConvId,
            verifyTimeoutMs: 12000,
            reason: prompt || '用户/Muse 要求立即停止当前任务',
          });
        } catch (err) {
          stopRes = { ok: false, error: err.message };
        }
      }

      // Abort any active local CLI/desktop wait handle cleanly without setting ABORTED lock
      if (activeTask) {
        activeTask.stopReported = true;
      }
      this.abortAll();
      this.stateMachine.releaseReverse();
      this._persist();

      const preservedShort = targetConvId ? targetConvId.slice(0, 8) : '';
      const preservedNote = preservedShort
        ? `原对话 (${preservedShort}) 上下文已保留，可直接继续发指令（无需 reset）。`
        : '桥接已就绪，可直接继续发指令（无需 reset）。';

      if (stopRes && stopRes.ok && !stopRes.skipped) {
        const targets = Array.isArray(stopRes.targets) ? stopRes.targets : [];
        if (!stopRes.hadRunningTargets) {
          replyText = formatStatusMessage(
            `✅ 已向 Antigravity 桌面端核实：当前所有 [Muse] 对话均为 RUN_STATE_IDLE（确实没有正在运行的任务）。${preservedNote}`
          );
        } else if (stopRes.allStopped) {
          const detail = targets
            .map((t) => `${t.shortId}「${String(t.title || '').slice(0, 24)}」→ ${t.runState}${t.lastAction ? ` (停在: ${t.lastAction})` : ''}`)
            .join('；');
          replyText = formatStatusMessage(
            `✅ 已向 Antigravity 注入紧急停止插话，并经 GetConversation 核实全部已停止：${detail}。${preservedNote}`
          );
        } else {
          const still = targets
            .filter((t) => !t.stopped)
            .map((t) => `${t.shortId}「${String(t.title || '').slice(0, 24)}」仍为 ${t.runState}${t.lastAction ? `（正在执行: ${t.lastAction}）` : ''}`)
            .join('；');
          replyText = formatStatusMessage(
            `⚠️ 警告：已向 Antigravity 注入紧急停止插话，但经 GetConversation 实测核验，以下对话【仍在运行中，尚未完全停止】：${still}。请勿向用户谎称已停掉！可稍后发送 inspect 复核，或提醒用户在 Antigravity 桌面端点击停止按钮。${preservedNote}`
          );
        }
      } else {
        replyText = formatStatusMessage(
          `Stopped active task(s). ${preservedNote}`
        );
      }
    } else if (command === 'sync') {
      if (typeof this.onSyncProtocol !== 'function') {
        replyText = formatErrorMessage('当前守护进程未启用 Muse 记忆同步接口。');
      } else {
        const syncRes = await this.onSyncProtocol({ force: true, reason: 'slash_sync' });
        if (syncRes?.ok) {
          this.logger.info('reverse', 'Executed control command "/agy sync" (synced to Muse memory)');
          return {
            ok: true,
            status: 'control_executed',
            command,
            message: syncRes.message || '已写入 Muse 永久记忆。',
            protocolSync: syncRes.protocolSync || null,
          };
        }
        replyText = formatErrorMessage(syncRes?.error || syncRes?.message || '同步协议到 Muse 记忆失败。');
      }
    } else if (command === 'reset') {
      // NEVER wipe lastConversationBySideChat on reset! Only clear killSwitch & ABORTED lock.
      if (typeof this.onControlReset === 'function') {
        await this.onControlReset({ reason: 'Reset via /agy reset' });
      }
      this._persist();
      const convHint = boundConv?.id
        ? `已保留原绑定对话 (${boundConv.id.slice(0, 8)})`
        : '当前无历史绑定对话';
      replyText = formatStatusMessage(
        `Bridge reset to IDLE (killSwitch OFF; ${convHint}，如需新开对话请明确使用 /agy new). Ready for commands.`
      );
    } else {
      replyText = formatStatusMessage(
        'Commands: /agy <prompt>（运行中自动插话纠偏到同一对话）| /agy inspect（实时透视反重力真实状态与工具轨迹）| /agy status | /agy cwd [目录名/路径] | /agy sync（写入最新协议到 Muse 记忆）| /agy stop（软急停+真状态核验）| /agy new [prompt]（明确新开对话）| /agy reset | /agy help'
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

    // Check if REST caller sent a raw `/agy status|inspect|stop|reset|help|cwd|new|sync` prompt
    const parsedSlash = parseSlashCommand(rawPrompt, config.reverse.slashPrefix || '/agy');
    if (parsedSlash.matched && ['status', 'inspect', 'stop', 'reset', 'help', 'cwd', 'new', 'sync'].includes(parsedSlash.command)) {
      return this._executeControlCommand(parsedSlash.command, {
        injectReply,
        sideChatName: params.sideChatName,
        cwd: params.cwd || parsedSlash.cwd,
        prompt: parsedSlash.prompt,
      });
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
    const requestedCwd = params.cwd || parsedSlash.cwd || '';
    const activeCwd = this.getActiveCwdForSideChat(sideChatKey);
    const cwdCandidate = requestedCwd || activeCwd;
    const wsCheck = requestedCwd
      ? resolveAllowedWorkspace(requestedCwd, config.reverse.allowedWorkspaces)
      : validateWorkspacePath(cwdCandidate, config.reverse.allowedWorkspaces);
    if (!wsCheck.ok) {
      this.logger.warn('reverse', 'Blocked reverse task outside allowedWorkspaces', {
        source,
        cwd: cwdCandidate,
        error: wsCheck.error,
      });
      if (injectReply && source !== 'api') {
        await this.injectToMuse(formatErrorMessage(wsCheck.error));
      }
      throw new BridgeError(wsCheck.error, {
        code: 'WORKSPACE_FORBIDDEN',
        statusCode: 403,
        details: { cwd: cwdCandidate, allowedWorkspaces: config.reverse.allowedWorkspaces },
      });
    }
    const cwd = wsCheck.resolvedPath;

    const newConversation = Boolean(params.newConversation || parsedSlash.newConversation);
    // #58/#62: When source === 'extension_muse' and allowMuseModeOverride is false, always use config.reverse.agyMode
    const mode =
      source === 'extension_muse' && !config.reverse.allowMuseModeOverride
        ? config.reverse.agyMode
        : params.mode || parsedSlash.mode || config.reverse.agyMode;
    const model = params.model || parsedSlash.model || config.reverse.agyModel || undefined;

    // MID-RUN STEERING: When a reverse task is already running and the user/Muse sends a follow-up
    // (without explicitly requesting newConversation), inject directly into the SAME running conversation!
    if (
      !newConversation &&
      this.stateMachine.lockState === 'REVERSE_BUSY' &&
      !this.stateMachine.killSwitch &&
      this.activeTaskId &&
      typeof this.executor?.steerTask === 'function'
    ) {
      const activeTask = this.tasks.get(this.activeTaskId);
      const boundEntry = this.lastConversationBySideChat[sideChatKey];
      const steerConvId = params.conversationId || activeTask?.conversationId || boundEntry?.id || '';
      const steerRes = await this.executor.steerTask({
        taskId: activeTask?.taskId || this.activeTaskId,
        conversationId: steerConvId,
        prompt: effectivePrompt,
        cwd,
        mode,
        model: model || '',
      });

      if (steerRes && steerRes.ok && steerRes.steered) {
        const resolvedConvId = steerRes.conversationId || steerConvId || null;
        if (activeTask) {
          activeTask.cwd = cwd;
          if (resolvedConvId) activeTask.conversationId = resolvedConvId;
          if (!Array.isArray(activeTask.steers)) activeTask.steers = [];
          activeTask.steers.push({ ts: new Date().toISOString(), prompt: effectivePrompt.slice(0, 300), cwd });
          activeTask.progressLog.push({
            ts: new Date().toISOString(),
            type: 'steer',
            summary: `⚡ 已实时插话纠偏到当前对话: ${effectivePrompt.slice(0, 80)}`,
          });
        }
        if (resolvedConvId) {
          this.lastConversationBySideChat[sideChatKey] = {
            id: resolvedConvId,
            mode,
            cwd,
            updatedAt: new Date().toISOString(),
          };
        }
        this._persist();
        this._emitUpdate('task_steered', {
          taskId: activeTask?.taskId || this.activeTaskId,
          conversationId: resolvedConvId,
          prompt: effectivePrompt,
          cwd,
        });
        const shortId = resolvedConvId ? resolvedConvId.slice(0, 8) : '-';
        const ackMsg = formatStatusMessage(
          `⚡ 已将你的追加/纠偏指令实时注入正在运行的 Antigravity 对话 (${shortId} · 工作目录: ${cwd})，反重力将立即看到并调整执行（未新开对话）。`,
          activeTask?.taskId || this.activeTaskId
        );
        if (injectReply) {
          await this.injectToMuse(ackMsg, { taskId: activeTask?.taskId || this.activeTaskId });
        }
        return {
          ok: true,
          taskId: activeTask?.taskId || this.activeTaskId,
          status: 'steered',
          conversationId: resolvedConvId,
          message: 'Steered active running conversation',
        };
      }

      // If active poll task finished right before steer landed, wait briefly for lock release then continue on same conversation!
      if (steerRes?.taskAlreadyFinished) {
        for (let i = 0; i < 15 && this.stateMachine.lockState === 'REVERSE_BUSY'; i += 1) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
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
    const timeoutMs = Number(params.timeoutMs) || config.reverse.timeoutMs;
    const startedAt = new Date().toISOString();

    // STRICT STICKY CONVERSATION: ALWAYS reuse the bound conversation ID for this sideChat
    // regardless of mode or cwd changes, UNLESS newConversation=true was explicitly requested!
    let cachedConvId;
    if (!newConversation && !params.conversationId) {
      const entry = this.lastConversationBySideChat[sideChatKey];
      if (entry && typeof entry === 'object' && entry.id) {
        cachedConvId = entry.id;
      }
    }
    const conversationId = newConversation
      ? undefined
      : params.conversationId || cachedConvId || undefined;

    // Persist chosen cwd immediately even before conversation completes
    if (!newConversation && conversationId) {
      this.lastConversationBySideChat[sideChatKey] = {
        id: conversationId,
        mode,
        cwd,
        updatedAt: startedAt,
      };
    }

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
      steers: [],
      telemetry: null,
      audit: null,
      runState: 'RUN_STATE_RUNNING',
      stopReported: false,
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
          if (evt?.conversationId && evt.conversationId !== task.conversationId) {
            task.conversationId = evt.conversationId;
            this.lastConversationBySideChat[task.sideChatName] = {
              id: evt.conversationId,
              mode: task.mode,
              cwd: task.cwd,
              updatedAt: item.ts,
            };
            this._persist();
          }
          if (evt?.telemetry && typeof evt.telemetry === 'object') {
            task.telemetry = evt.telemetry;
            if (evt.telemetry.runState) task.runState = evt.telemetry.runState;
          }
          task.progressLog.push(item);
          if (task.progressLog.length > 100) task.progressLog.shift();
          this._emitUpdate('task_progress', { taskId: task.taskId, progress: item });

          // Immediate bypass push for user-blocking interactive prompts & approval alerts!
          if (
            injectReply &&
            (evt?.type === 'waiting_question' ||
              evt?.type === 'waiting_approval' ||
              evt?.type === 'question_still_blocked') &&
            summary
          ) {
            lastStatusPushAt = Date.now();
            const urgentMsg =
              evt.type === 'waiting_question'
                ? `${summary}\n（请向主人展示上述选项与自定义回复入口；主人选好后用 {"action":"run","prompt":"..."} 发回本对话）`
                : summary;
            this.injectToMuse(formatStatusMessage(urgentMsg, task.taskId), { taskId: task.taskId }).catch(() => {});
            return;
          }

          const allowPeriodicPush =
            config.reverse.liveTelemetryPush !== false || config.reverse.silentStatusPush === false;
          const isMeaningfulToolProgress =
            evt?.type === 'tool' || (config.reverse.silentStatusPush === false && Boolean(summary));
          if (injectReply && allowPeriodicPush && isMeaningfulToolProgress && summary) {
            const now = Date.now();
            const museBusy = Boolean(this.wsHub.getExtensionState()?.busy);
            if (!museBusy && now - lastStatusPushAt >= statusIntervalMs) {
              lastStatusPushAt = now;
              const liveText = evt?.telemetry?.liveSummary
                ? `📡 实时轨迹同步（${evt.telemetry.liveSummary}）— 仅进度同步，请等待最终 [AGY-RESULT]，不要重复派发 agy-cmd`
                : summary;
              this.injectToMuse(formatStatusMessage(liveText, task.taskId), { taskId: task.taskId }).catch(() => {});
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
    if (result?.audit && typeof result.audit === 'object') {
      task.audit = result.audit;
    }
    if (result?.runState) {
      task.runState = result.runState;
    } else if (status === 'completed' || result?.ok) {
      task.runState = 'RUN_STATE_IDLE';
    }

    // STRICT STICKY CONVERSATION: preserve conversationId across completed, aborted, error, and timeout!
    // ONLY unbind if Antigravity Desktop confirmed the conversation was actually deleted.
    if (result?.conversationDeleted) {
      const prev = this.lastConversationBySideChat[task.sideChatName] || {};
      this.lastConversationBySideChat[task.sideChatName] = {
        id: null,
        mode: prev.mode || task.mode,
        cwd: prev.cwd || task.cwd,
        updatedAt: task.completedAt,
      };
    } else if (result?.conversationId) {
      task.conversationId = result.conversationId;
      this.lastConversationBySideChat[task.sideChatName] = {
        id: result.conversationId,
        mode: task.mode,
        cwd: task.cwd,
        updatedAt: task.completedAt,
      };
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
      let fullReply = task.output;
      const optionHint = detectRemoteOptionsHint(task.output);
      if (result?.audit && typeof result.audit === 'object') {
        const auditBlock = formatAuditBlockForMuse(result.audit, {
          conversationId: task.conversationId,
          runState: result.runState || 'RUN_STATE_IDLE',
          durationMs: task.durationMs,
          cwd: task.cwd,
          otherRunningConversations: result.otherRunningConversations || [],
          compact: config.reverse.compactAudit !== false,
        });
        fullReply = `${fullReply}\n\n${auditBlock}`;
      }
      if (optionHint) {
        fullReply = `${fullReply}\n${optionHint}`;
      }
      const chunks = chunkReplyText(fullReply, config.reverse.maxReplyChunkChars, {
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
      if (!task.stopReported) {
        const abortText = task.error || 'Task aborted.';
        await this.injectToMuse(formatStatusMessage(abortText, task.taskId), { taskId: task.taskId });
      }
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
