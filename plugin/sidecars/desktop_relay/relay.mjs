#!/usr/bin/env node
/**
 * Antigravity Desktop Sidecar Relay (`muse-bridge/desktop_relay`)
 *
 * Runs as a managed Antigravity Desktop plugin sidecar. Receives the local
 * Language Server address and CSRF token via Antigravity-injected env vars
 * (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_AGENTAPI_EXE`,
 * `ANTIGRAVITY_PROJECT_ID`) and connects outbound to the local Muse Bridge Daemon
 * over `ws://127.0.0.1:18790/ws/desktop-relay?token=<token>`.
 *
 * v2.2.0:
 * - Mid-run steering (`daemon.desktop_steer`) into the active running conversation
 * - Honest soft-stop (`daemon.desktop_stop`) injecting an urgent stop directive +
 *   verifying true `GetConversation` runState across all active [Muse] conversations
 * - Ground-truth inspection (`daemon.desktop_inspect`) returning real runStates +
 *   `transcript.jsonl` tool calls, commands, exit codes, and files touched
 * - Structured execution audit attached to every task completion & live progress push
 *
 * SECURITY: `ANTIGRAVITY_CSRF_TOKEN` NEVER leaves this process and is NEVER logged.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAgentApiSendArgs,
  formatLiveTelemetrySummary,
  formatPendingQuestionForMuse,
  readConversationTranscript,
  resolveProjectIdForCwd,
} from './transcript-reader.mjs';

const RELAY_VERSION = '2.4.0';
const BRIDGE_WS_BASE = (
  process.env.MUSE_BRIDGE_WS_URL || 'ws://127.0.0.1:18790/ws/desktop-relay'
).replace(/\/+$/, '');
const BRIDGE_HOME =
  process.env.MUSE_BRIDGE_HOME || path.join(os.homedir(), '.antigravity-muse-bridge');
const GEMINI_DIR = process.env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), '.gemini');
const APP_DATA_DIR =
  process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(GEMINI_DIR, 'antigravity');
const PROJECTS_DIR = path.join(GEMINI_DIR, 'config', 'projects');

const LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || '';
const CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const AGENTAPI_EXE = process.env.ANTIGRAVITY_AGENTAPI_EXE || '';
const DEFAULT_PROJECT_ID = process.env.ANTIGRAVITY_PROJECT_ID || '';

const POLL_INTERVAL_MS = 1200;
const APPROVAL_WAIT_ALERT_MS = 22000;
const activeTasks = new Map(); // taskId -> taskState
const lastAnnouncedCwdByConv = new Map(); // conversationId -> normalized cwd key

function normalizeCwdKey(cwd) {
  const s = String(cwd || '').trim().replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function log(level, ...parts) {
  const line = `[desktop-relay] [${new Date().toISOString()}] [${level}] ${parts.join(' ')}\n`;
  if (level === 'ERROR' || level === 'WARN') {
    process.stderr.write(line);
  } else {
    process.stdout.write(line);
  }
}

function readBridgeToken() {
  if (process.env.MUSE_BRIDGE_TOKEN && process.env.MUSE_BRIDGE_TOKEN.trim()) {
    return process.env.MUSE_BRIDGE_TOKEN.trim();
  }
  const tokenPath = path.join(BRIDGE_HOME, 'token');
  try {
    if (fs.existsSync(tokenPath)) {
      return fs.readFileSync(tokenPath, 'utf8').trim();
    }
  } catch (err) {
    log('WARN', `Failed reading daemon token: ${err.message}`);
  }
  return '';
}

function readDefaultCwdFromBridgeConfig() {
  const cfgPath = path.join(BRIDGE_HOME, 'config.json');
  try {
    if (!fs.existsSync(cfgPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const cwd = parsed?.reverse?.defaultCwd;
    return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : null;
  } catch {
    return null;
  }
}

function normalizeDesktopModel(model) {
  const m = String(model || '').trim();
  if (!m) return 'pro';
  return m;
}

function makeTitle(prompt) {
  const single = String(prompt || '').replace(/\s+/g, ' ').trim();
  const snippet = single.length > 42 ? `${single.slice(0, 42)}…` : single || 'Remote Task';
  return `[Muse] ${snippet}`;
}

/**
 * Builds the ultra-compact user message sent to Antigravity Desktop.
 * Full remote interaction & workspace rules live invisibly in `plugin/rules/AGENTS.md`
 * so the visible chat bubble stays clean while Antigravity always obeys them.
 */
function buildEffectivePrompt(prompt, { cwd = '', mode = '', isSteer = false, includeCwd = false } = {}) {
  const tags = ['Muse'];
  if (isSteer) tags.push('steer');
  if (mode === 'plan') tags.push('plan');
  const trimmedCwd = String(cwd || '').trim();
  if (includeCwd && trimmedCwd) tags.push(`cwd=${trimmedCwd}`);
  const prefix = `[${tags.join(' · ')}]`;
  return tags.length > 1 ? `${prefix}\n${prompt}` : `${prefix} ${prompt}`;
}

function isWaitingRunState(runState) {
  return /WAITING|INPUT|APPROVAL|PENDING/i.test(String(runState || ''));
}

async function callConversationService(method, payload) {
  if (!LS_ADDRESS || !CSRF_TOKEN) {
    throw new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN in sidecar env');
  }
  const url = `http://${LS_ADDRESS}/product.v1.ConversationService/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': CSRF_TOKEN,
    },
    body: JSON.stringify(payload || {}),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const errMsg = json?.message || json?.error || text || `HTTP ${res.status}`;
    throw new Error(`ConversationService/${method} failed (${res.status}): ${errMsg}`);
  }
  return json;
}

function runAgentApiExec(args, env) {
  return new Promise((resolve, reject) => {
    execFile(
      AGENTAPI_EXE,
      args,
      { env, timeout: 20000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        resolve(stdout?.trim() || '');
      },
    );
  });
}

async function sendAgentApiMessage(conversationId, content, projectId, { model = '' } = {}) {
  if (!AGENTAPI_EXE || !fs.existsSync(AGENTAPI_EXE)) {
    throw new Error('ANTIGRAVITY_AGENTAPI_EXE unavailable');
  }
  const env = { ...process.env };
  if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;
  const primaryArgs = buildAgentApiSendArgs(conversationId, content, {
    asUser: true,
    model: normalizeDesktopModel(model),
  });
  try {
    return await runAgentApiExec(primaryArgs, env);
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (/unknown flag|as-user|unrecognized/i.test(msg)) {
      log('WARN', `agentapi --as-user unsupported (${msg}); retrying without --as-user`);
      const fallbackArgs = buildAgentApiSendArgs(conversationId, content, { asUser: false });
      return runAgentApiExec(fallbackArgs, env);
    }
    throw err;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sendEnvelope(ws, type, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(
      JSON.stringify({
        id: crypto.randomUUID().slice(0, 12),
        type,
        ts: Date.now(),
        payload,
      }),
    );
    return true;
  } catch (err) {
    log('WARN', `Failed sending ${type}: ${err.message}`);
    return false;
  }
}

function isConversationGoneError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('404') ||
    msg.includes('not_found') ||
    msg.includes('not found') ||
    msg.includes('deleted') ||
    msg.includes('does not exist') ||
    msg.includes('no such conversation')
  );
}

async function getConversationInfo(conversationId) {
  try {
    const res = await callConversationService('GetConversation', { conversationId });
    const conv = res?.conversation || res;
    if (!conv || !conv.id) return { exists: false, archived: false, runState: 'UNKNOWN', conv: null };
    return {
      exists: true,
      archived: conv.annotations?.archived === true,
      runState: conv.state?.runState || 'RUN_STATE_IDLE',
      title: conv.annotations?.title || conv.state?.summary || '',
      summary: conv.state?.summary || '',
      updateTime: conv.state?.updateTime || null,
      projectId: conv.metadata?.projectId || null,
      conv,
    };
  } catch (err) {
    return {
      exists: false,
      archived: false,
      runState: 'UNKNOWN',
      error: err.message,
      conv: null,
    };
  }
}

async function verifyConversationActive(conversationId) {
  const info = await getConversationInfo(conversationId);
  if (!info.exists || info.archived) {
    if (info.error) {
      log('WARN', `Pre-check GetConversation(${conversationId}) failed: ${info.error}`);
    }
    return false;
  }
  return true;
}

function buildConversationSnapshot(conv, { includeAudit = true } = {}) {
  const id = conv?.id || conv?.conversationId || '';
  const runState = conv?.state?.runState || conv?.runState || 'RUN_STATE_IDLE';
  const title = conv?.annotations?.title || conv?.title || conv?.state?.summary || '';
  const summary = conv?.state?.summary || conv?.summary || '';
  const updateTime = conv?.state?.updateTime || conv?.updateTime || null;
  const projectId = conv?.metadata?.projectId || conv?.projectId || null;

  let audit = null;
  let lastReplySnippet = '';
  if (includeAudit && id) {
    const tr = readConversationTranscript(APP_DATA_DIR, id);
    audit = tr.audit;
    lastReplySnippet = (tr.replyText || '').slice(0, 220);
  }

  return {
    conversationId: id,
    shortId: id ? id.slice(0, 8) : '',
    title,
    summary,
    runState,
    running: runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING',
    updateTime,
    projectId,
    totalToolCalls: audit?.totalToolCalls || 0,
    totalCommandsRun: audit?.totalCommandsRun || 0,
    filesTouchedCount: (audit?.filesTouched || []).length,
    filesTouched: (audit?.filesTouched || []).slice(0, 8),
    commandsRun: (audit?.commandsRun || []).slice(-5),
    recentActions: (audit?.recentActions || []).slice(-6),
    lastAction: audit?.lastActionSummary || '',
    lastUserInput: audit?.lastUserInput || '',
    lastActivityAt: audit?.lastActivityAt || updateTime,
    lastReplySnippet,
  };
}

function isMuseReverseConversation(conv) {
  if (!conv || !conv.id) return false;
  const mTags = Array.isArray(conv.metadata?.tags) ? conv.metadata.tags : [];
  const aTags = Array.isArray(conv.annotations?.tags) ? conv.annotations.tags : [];
  const allTags = new Set([...mTags, ...aTags]);
  if (allTags.has('muse-bridge') && allTags.has('reverse')) return true;
  const title = String(conv.annotations?.title || conv.state?.summary || '').trim();
  return /^\[Muse\]/i.test(title);
}

async function listMuseBridgeConversations(pageSize = 20) {
  try {
    const res = await callConversationService('ListConversations', {
      pageSize: Math.max(pageSize, 30),
      tags: ['muse-bridge'],
      includeArchived: false,
    });
    const raw = Array.isArray(res?.conversations) ? res.conversations : [];
    // Strict client-side filter so stop/inspect NEVER touch non-[Muse] developer conversations!
    return raw.filter(isMuseReverseConversation).slice(0, pageSize);
  } catch (err) {
    log('WARN', `ListConversations(tags=[muse-bridge]) failed: ${err.message}`);
    return [];
  }
}

async function findOtherRunningMuseConversations(excludeConvId = null) {
  const list = await listMuseBridgeConversations(20);
  const others = [];
  for (const conv of list) {
    if (!conv?.id || (excludeConvId && conv.id === excludeConvId)) continue;
    const rs = conv.state?.runState || 'RUN_STATE_IDLE';
    if (rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING') {
      others.push(buildConversationSnapshot(conv, { includeAudit: true }));
    }
  }
  return others;
}

async function handleDesktopDispatch(ws, msg) {
  const payload = msg.payload || {};
  const taskId = payload.taskId || `desk-${crypto.randomUUID().slice(0, 8)}`;
  const prompt = String(payload.prompt || '').trim();
  const cwd = payload.cwd || '';
  const mode = String(payload.mode || '').trim();
  const model = payload.model || '';
  const timeoutMs = Math.max(15000, Number(payload.timeoutMs || 600000));
  const newConversation = Boolean(payload.newConversation);
  const requestedConvId = payload.conversationId ? String(payload.conversationId).trim() : null;

  if (msg.id) {
    sendEnvelope(ws, 'relay.response', {
      replyTo: msg.id,
      ok: true,
      data: { accepted: true, taskId },
    });
  }

  const startedAt = Date.now();
  const taskState = {
    aborted: false,
    stopRequested: false,
    stopVerified: false,
    conversationId: requestedConvId,
    projectId: null,
    baselineStepIndex: -1,
    replyAfterStepIndex: -1,
    lastSteerAt: 0,
    sawRunningAfterSteer: false,
    pendingQuestionStepIndex: null,
    notifiedQuestionSteps: new Set(),
    notifiedApprovalSteps: new Set(),
    notifiedStillBlockedForSteerAt: 0,
    pendingToolFirstSeenAt: new Map(),
    deadline: startedAt + timeoutMs,
    startedAt,
    steers: [],
  };
  activeTasks.set(taskId, taskState);

  const emitProgress = (type, summary, conversationId, telemetry = null) => {
    sendEnvelope(ws, 'relay.task_progress', {
      taskId,
      conversationId: conversationId || taskState.conversationId,
      type,
      summary,
      ...(telemetry ? { telemetry } : {}),
    });
  };

  try {
    if (!prompt) {
      throw new Error('Prompt is empty');
    }

    const projectId = resolveProjectIdForCwd(cwd, PROJECTS_DIR, DEFAULT_PROJECT_ID, {
      fallbackCwd: readDefaultCwdFromBridgeConfig(),
    });
    taskState.projectId = projectId;
    const cwdKey = normalizeCwdKey(cwd);
    const freshPrompt = buildEffectivePrompt(prompt, {
      cwd,
      mode,
      isSteer: false,
      includeCwd: Boolean(cwdKey),
    });

    const createFreshDesktopConversation = async (reasonNote = '') => {
      const normalizedModel = normalizeDesktopModel(model);
      const baseBody = {
        title: makeTitle(prompt),
        model: normalizedModel,
        tags: ['muse-bridge', 'reverse'],
      };
      if (projectId) {
        baseBody.projectId = projectId;
      }

      if (AGENTAPI_EXE && fs.existsSync(AGENTAPI_EXE)) {
        let shellId = null;
        try {
          // Two-step flow: register a clean idle conversation first so Antigravity Desktop
          // sidebar mounts it cleanly, then deliver the initial user turn via agentapi.
          const created = await callConversationService('CreateConversation', baseBody);
          shellId = created?.conversation?.id || created?.id || null;
          if (!shellId) {
            throw new Error('CreateConversation returned no conversation.id');
          }
          await sleep(350);
          await sendAgentApiMessage(shellId, freshPrompt, projectId, { model: normalizedModel });
          if (cwdKey) lastAnnouncedCwdByConv.set(shellId, cwdKey);
          log('INFO', `Created Desktop conversation ${shellId} via two-step flow (projectId=${projectId || '(none)'})`);
          taskState.conversationId = shellId;
          emitProgress(
            'init',
            `${reasonNote ? `${reasonNote}，` : ''}已在 Antigravity 桌面端创建新可见会话 (${shellId.slice(0, 8)})`,
            shellId,
          );
          return shellId;
        } catch (err) {
          log('WARN', `Two-step CreateConversation failed (${err.message}); falling back to single-shot CreateConversation`);
          if (shellId) {
            await callConversationService('DeleteConversation', { conversationId: shellId }).catch(() => {});
          }
        }
      }

      const createBody = {
        ...baseBody,
        prompt: [{ text: freshPrompt }],
      };
      const created = await callConversationService('CreateConversation', createBody);
      const newId = created?.conversation?.id || created?.id;
      if (!newId) {
        throw new Error('CreateConversation returned no conversation.id');
      }
      if (cwdKey) lastAnnouncedCwdByConv.set(newId, cwdKey);
      log('INFO', `Created Desktop conversation ${newId} (projectId=${projectId || '(none)'})`);
      taskState.conversationId = newId;
      emitProgress(
        'init',
        `${reasonNote ? `${reasonNote}，` : ''}已在 Antigravity 桌面端创建新可见会话 (${newId.slice(0, 8)})`,
        newId,
      );
      return newId;
    };

    let conversationId = null;
    let reusedExisting = false;

    if (requestedConvId && !newConversation && AGENTAPI_EXE) {
      const stillAlive = await verifyConversationActive(requestedConvId);
      if (stillAlive) {
        try {
          const before = readConversationTranscript(APP_DATA_DIR, requestedConvId);
          taskState.baselineStepIndex = before.lastStepIndex;
          taskState.replyAfterStepIndex = before.lastStepIndex;
          const prevCwdKey = lastAnnouncedCwdByConv.get(requestedConvId) || '';
          const shouldAnnounceCwd = Boolean(cwdKey) && prevCwdKey !== cwdKey;
          const reusePrompt = buildEffectivePrompt(prompt, {
            cwd,
            mode,
            isSteer: false,
            includeCwd: shouldAnnounceCwd,
          });
          await sendAgentApiMessage(requestedConvId, reusePrompt, projectId, { model });
          if (cwdKey) lastAnnouncedCwdByConv.set(requestedConvId, cwdKey);
          conversationId = requestedConvId;
          reusedExisting = true;
          taskState.conversationId = conversationId;
          emitProgress(
            'init',
            `已在 Antigravity 桌面会话 (${conversationId.slice(0, 8)}) 中继续对话`,
            conversationId,
          );
        } catch (err) {
          log('WARN', `agentapi send-message failed (${err.message}); falling back to CreateConversation`);
        }
      } else {
        log('INFO', `Requested conversation ${requestedConvId} was deleted or archived; creating fresh conversation.`);
      }
    }

    if (!conversationId) {
      conversationId = await createFreshDesktopConversation(
        requestedConvId && !newConversation ? '原会话已删除或不可用' : '',
      );
      taskState.baselineStepIndex = -1;
      taskState.replyAfterStepIndex = -1;
    }

    let sawRunning = false;
    let lastToolCount = 0;
    let consecutivePollErrors = 0;
    let recreatedAfterDelete = false;
    let runStartedAt = Date.now();

    while (Date.now() < taskState.deadline) {
      if (taskState.aborted) {
        const partial = readConversationTranscript(APP_DATA_DIR, conversationId, {
          afterStepIndex: taskState.replyAfterStepIndex,
          auditAfterStepIndex: taskState.baselineStepIndex,
        });
        const info = await getConversationInfo(conversationId);
        const stillRunning =
          info.runState === 'RUN_STATE_RUNNING' || info.runState === 'RUN_STATE_CANCELLING';
        sendEnvelope(ws, 'relay.task_complete', {
          taskId,
          ok: false,
          status: 'aborted',
          output: partial.replyText || '',
          conversationId,
          runState: info.runState,
          stopVerified: !stillRunning,
          audit: partial.audit,
          durationMs: Date.now() - startedAt,
          error: stillRunning
            ? `已停止等待，但 Antigravity 桌面会话 (${conversationId.slice(0, 8)}) 实测仍为 ${info.runState}，尚未完全停止`
            : `已核实 Antigravity 桌面会话 (${conversationId.slice(0, 8)}) 已停止 (${info.runState})`,
        });
        return;
      }

      await sleep(POLL_INTERVAL_MS);

      // Pause normal completion while an explicit desktop_stop verification is running
      if (taskState.stopRequested && !taskState.aborted) {
        continue;
      }

      let runState = 'RUN_STATE_RUNNING';
      let pollDeleted = false;
      try {
        const conv = await callConversationService('GetConversation', { conversationId });
        const convObj = conv?.conversation || conv;
        if (convObj?.annotations?.archived === true) {
          pollDeleted = true;
        } else {
          runState = conv?.state?.runState || conv?.conversation?.state?.runState || 'RUN_STATE_IDLE';
          consecutivePollErrors = 0;
        }
      } catch (err) {
        consecutivePollErrors += 1;
        log('WARN', `GetConversation poll error (${consecutivePollErrors}) for ${conversationId}: ${err.message}`);
        if (isConversationGoneError(err) || consecutivePollErrors >= 3) {
          pollDeleted = true;
        }
      }

      if (pollDeleted) {
        if (reusedExisting && !recreatedAfterDelete) {
          log('INFO', `Reused conversation ${conversationId} disappeared during poll; auto-creating fresh conversation.`);
          recreatedAfterDelete = true;
          reusedExisting = false;
          consecutivePollErrors = 0;
          sawRunning = false;
          lastToolCount = 0;
          taskState.baselineStepIndex = -1;
          taskState.replyAfterStepIndex = -1;
          taskState.lastSteerAt = 0;
          runStartedAt = Date.now();
          conversationId = await createFreshDesktopConversation('原会话已删除');
          continue;
        }
        sendEnvelope(ws, 'relay.task_complete', {
          taskId,
          ok: false,
          status: 'error',
          output: '',
          conversationId: null,
          conversationDeleted: true,
          durationMs: Date.now() - startedAt,
          error: 'Antigravity 桌面端当前会话已被删除，已自动释放状态锁；再次发送指令将自动创建新对话。',
        });
        return;
      }

      if (runState === 'RUN_STATE_RUNNING' || isWaitingRunState(runState)) {
        sawRunning = true;
        if (taskState.lastSteerAt > 0) {
          taskState.sawRunningAfterSteer = true;
        }
      }

      const transcript = readConversationTranscript(APP_DATA_DIR, conversationId, {
        afterStepIndex: taskState.replyAfterStepIndex,
        auditAfterStepIndex: taskState.baselineStepIndex,
      });

      // Layer 2a: Instant detection & forwarding of pending native `ask_question` UI cards!
      if (transcript.pendingQuestion) {
        const qStep = transcript.pendingQuestion.stepIndex;
        taskState.pendingQuestionStepIndex = qStep;
        if (!taskState.notifiedQuestionSteps.has(qStep)) {
          taskState.notifiedQuestionSteps.add(qStep);
          const qText = formatPendingQuestionForMuse(transcript.pendingQuestion);
          emitProgress('waiting_question', qText, conversationId, {
            runState,
            pendingQuestion: transcript.pendingQuestion,
            requiresUserInput: true,
          });
        } else if (
          taskState.lastSteerAt > 0 &&
          taskState.notifiedStillBlockedForSteerAt < taskState.lastSteerAt &&
          Date.now() - taskState.lastSteerAt >= 8000
        ) {
          // Honest feedback if agentapi steer could not dismiss a native Desktop ask_question card
          taskState.notifiedStillBlockedForSteerAt = taskState.lastSteerAt;
          emitProgress(
            'question_still_blocked',
            `⚠️ 已将你的选择发往 Antigravity 会话 (${conversationId.slice(0, 8)})，但桌面端原生 ask_question 弹窗仍处于等待点击状态（官方 agentapi 无法代点桌面弹窗）。请在电脑端点击“提交/跳过”，或发 /agy stop 后让反重力改用文字选项提问。`,
            conversationId,
            { runState, pendingQuestion: transcript.pendingQuestion, requiresDesktopClick: true },
          );
        }
      } else {
        taskState.pendingQuestionStepIndex = null;
      }

      // Layer 2b: Non-bypassing approval / stalled tool alert (never bypasses OS/sandbox security checks!)
      const activePendingTools = Array.isArray(transcript.pendingTools)
        ? transcript.pendingTools.filter((pt) => pt.name !== 'ask_question')
        : [];
      const currentPendingKeys = new Set();
      for (const pt of activePendingTools) {
        const key = `${pt.stepIndex}:${pt.name}`;
        currentPendingKeys.add(key);
        if (!taskState.pendingToolFirstSeenAt.has(key)) {
          const parsedTs = pt.ts ? Date.parse(pt.ts) : NaN;
          taskState.pendingToolFirstSeenAt.set(
            key,
            Number.isFinite(parsedTs) ? Math.min(Date.now(), parsedTs) : Date.now(),
          );
        }
        const waitedMs = Date.now() - taskState.pendingToolFirstSeenAt.get(key);
        const isExplicitWait = isWaitingRunState(runState);
        if (
          !taskState.notifiedApprovalSteps.has(key) &&
          (isExplicitWait || waitedMs >= APPROVAL_WAIT_ALERT_MS)
        ) {
          taskState.notifiedApprovalSteps.add(key);
          const secs = Math.max(1, Math.round(waitedMs / 1000));
          const detail = pt.target ? `${pt.name}(${pt.target})` : pt.name;
          emitProgress(
            'waiting_approval',
            `🔔 审批/等待提醒：Antigravity 会话 (${conversationId.slice(0, 8)}) 在工具 ${detail} 已停留 ${secs}s${isExplicitWait ? `（状态=${runState}）` : ''}，可能正在等待电脑端权限审批或耗时操作确认。安全边界不会自动绕过系统审批；若需放行请回电脑端确认，或发 /agy stop 取消。`,
            conversationId,
            { runState, pendingTool: pt, waitedMs, requiresApprovalCheck: true },
          );
        }
      }
      for (const oldKey of Array.from(taskState.pendingToolFirstSeenAt.keys())) {
        if (!currentPendingKeys.has(oldKey)) {
          taskState.pendingToolFirstSeenAt.delete(oldKey);
        }
      }

      if (transcript.audit.totalToolCalls > lastToolCount || transcript.toolSteps.length > lastToolCount) {
        lastToolCount = Math.max(transcript.audit.totalToolCalls, transcript.toolSteps.length);
        const liveSummary = formatLiveTelemetrySummary(transcript.audit, {
          conversationId,
          runState,
          elapsedMs: Date.now() - startedAt,
        });
        emitProgress('tool', transcript.lastProgressSummary || liveSummary, conversationId, {
          runState,
          liveSummary,
          totalToolCalls: transcript.audit.totalToolCalls,
          totalCommandsRun: transcript.audit.totalCommandsRun,
          filesTouchedCount: transcript.audit.filesTouched.length,
          recentActions: transcript.audit.recentActions.slice(-5),
          lastAction: transcript.audit.lastActionSummary,
        });
      }

      if (runState === 'RUN_STATE_CANCELLING') {
        emitProgress('status', '桌面端会话正在取消...', conversationId, { runState });
        continue;
      }

      if (isWaitingRunState(runState) || transcript.pendingQuestion) {
        continue;
      }

      const elapsed = Date.now() - runStartedAt;
      const sinceSteer = taskState.lastSteerAt > 0 ? Date.now() - taskState.lastSteerAt : Infinity;
      const steerSettled =
        taskState.lastSteerAt === 0 ||
        taskState.sawRunningAfterSteer ||
        transcript.replyText.length > 0 ||
        sinceSteer >= 6000;

      const readyToFinish =
        runState === 'RUN_STATE_IDLE' &&
        steerSettled &&
        (sawRunning || transcript.replyText.length > 0 || elapsed >= 15000);

      if (readyToFinish) {
        // One brief settle read to ensure transcript flush has landed
        if (!transcript.replyText) {
          await sleep(400);
        }
        const finalTranscript = readConversationTranscript(APP_DATA_DIR, conversationId, {
          afterStepIndex: taskState.replyAfterStepIndex,
          auditAfterStepIndex: taskState.baselineStepIndex,
        });
        const otherRunning = await findOtherRunningMuseConversations(conversationId);
        emitProgress(
          'output',
          `桌面端会话完成 (${finalTranscript.replyText.length} 字符 · 共 ${finalTranscript.audit.totalToolCalls} 次真实工具调用)`,
          conversationId,
          {
            runState: 'RUN_STATE_IDLE',
            totalToolCalls: finalTranscript.audit.totalToolCalls,
            totalCommandsRun: finalTranscript.audit.totalCommandsRun,
            filesTouchedCount: finalTranscript.audit.filesTouched.length,
            recentActions: finalTranscript.audit.recentActions.slice(-5),
            lastAction: finalTranscript.audit.lastActionSummary,
          },
        );
        sendEnvelope(ws, 'relay.task_complete', {
          taskId,
          ok: true,
          status: 'completed',
          output: finalTranscript.replyText || '(Antigravity 桌面会话已完成，未检测到文本回复)',
          conversationId,
          runState: 'RUN_STATE_IDLE',
          audit: finalTranscript.audit,
          otherRunningConversations: otherRunning,
          steeredCount: taskState.steers.length,
          durationMs: Date.now() - startedAt,
        });
        return;
      }
    }

    const partial = readConversationTranscript(APP_DATA_DIR, conversationId, {
      afterStepIndex: taskState.replyAfterStepIndex,
      auditAfterStepIndex: taskState.baselineStepIndex,
    });
    const info = await getConversationInfo(conversationId);
    sendEnvelope(ws, 'relay.task_complete', {
      taskId,
      ok: false,
      status: 'timeout',
      output: partial.replyText || '',
      conversationId,
      runState: info.runState,
      audit: partial.audit,
      durationMs: Date.now() - startedAt,
      error: `Antigravity 桌面会话执行超时 (${Math.round(timeoutMs / 1000)}s，当前真实状态: ${info.runState})`,
    });
  } catch (err) {
    sendEnvelope(ws, 'relay.task_complete', {
      taskId,
      ok: false,
      status: 'error',
      output: '',
      conversationId: taskState.conversationId,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    activeTasks.delete(taskId);
  }
}

async function handleDesktopSteer(ws, msg) {
  const payload = msg.payload || {};
  const taskId = payload.taskId ? String(payload.taskId).trim() : '';
  const prompt = String(payload.prompt || '').trim();
  const cwd = payload.cwd || '';
  const mode = String(payload.mode || '').trim();
  const model = payload.model || '';
  const requestedConvId = payload.conversationId ? String(payload.conversationId).trim() : '';

  try {
    if (!prompt) {
      throw new Error('Steer prompt is empty');
    }

    let taskState = taskId ? activeTasks.get(taskId) : null;
    // Wait briefly if task was just dispatched and is creating/resolving conversationId
    if (taskState && !taskState.conversationId) {
      for (let i = 0; i < 15 && !taskState.conversationId; i += 1) {
        await sleep(200);
        taskState = activeTasks.get(taskId) || null;
      }
    }

    const targetConvId = taskState?.conversationId || requestedConvId || '';
    if (!targetConvId) {
      sendEnvelope(ws, 'relay.response', {
        replyTo: msg.id || null,
        ok: false,
        error: 'No active conversationId available to steer',
        data: { taskAlreadyFinished: !taskState },
      });
      return;
    }

    // If task already exited before steer arrived, tell daemon so it can cleanly continue on same conversationId
    if (taskId && !taskState) {
      sendEnvelope(ws, 'relay.response', {
        replyTo: msg.id || null,
        ok: false,
        error: 'Active poll task already finished before steer arrived',
        data: { taskAlreadyFinished: true, conversationId: targetConvId },
      });
      return;
    }

    const projectId =
      resolveProjectIdForCwd(cwd, PROJECTS_DIR, taskState?.projectId || DEFAULT_PROJECT_ID, {
        fallbackCwd: readDefaultCwdFromBridgeConfig(),
      }) || taskState?.projectId || DEFAULT_PROJECT_ID;

    // Snapshot transcript step index BEFORE injecting steer so poll loop only accepts post-steer final reply
    const before = readConversationTranscript(APP_DATA_DIR, targetConvId);
    if (taskState) {
      taskState.replyAfterStepIndex = before.lastStepIndex;
      taskState.lastSteerAt = Date.now();
      taskState.sawRunningAfterSteer = false;
      taskState.deadline = Math.max(taskState.deadline, Date.now() + 600000);
      taskState.steers.push({ ts: new Date().toISOString(), prompt: prompt.slice(0, 200), cwd });
    }

    const steerCwdKey = normalizeCwdKey(cwd);
    const prevSteerCwdKey = lastAnnouncedCwdByConv.get(targetConvId) || '';
    const steerContent = buildEffectivePrompt(prompt, {
      cwd,
      mode,
      isSteer: true,
      includeCwd: Boolean(steerCwdKey) && prevSteerCwdKey !== steerCwdKey,
    });
    await sendAgentApiMessage(targetConvId, steerContent, projectId, { model });
    if (steerCwdKey) lastAnnouncedCwdByConv.set(targetConvId, steerCwdKey);

    const info = await getConversationInfo(targetConvId);
    log('INFO', `Steered active Desktop conversation ${targetConvId} (runState=${info.runState})`);

    if (taskState) {
      sendEnvelope(ws, 'relay.task_progress', {
        taskId,
        conversationId: targetConvId,
        type: 'steer',
        summary: `已实时插话纠偏到当前会话 (${targetConvId.slice(0, 8)}): ${prompt.slice(0, 80)}`,
        telemetry: { runState: info.runState, steered: true },
      });
    }

    sendEnvelope(ws, 'relay.response', {
      replyTo: msg.id || null,
      ok: true,
      data: {
        steered: true,
        conversationId: targetConvId,
        runState: info.runState,
        activeTaskBound: Boolean(taskState),
      },
    });
  } catch (err) {
    log('WARN', `handleDesktopSteer failed: ${err.message}`);
    sendEnvelope(ws, 'relay.response', {
      replyTo: msg.id || null,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleDesktopStop(ws, msg) {
  const payload = msg.payload || {};
  const taskId = payload.taskId ? String(payload.taskId).trim() : '';
  const requestedConvId = payload.conversationId ? String(payload.conversationId).trim() : '';
  const verifyTimeoutMs = Math.max(2000, Math.min(30000, Number(payload.verifyTimeoutMs) || 12000));
  const stopReason = String(payload.reason || '用户/Muse 请求立即停止当前任务').trim();

  try {
    const candidateIds = new Set();
    if (requestedConvId) candidateIds.add(requestedConvId);
    if (taskId && activeTasks.has(taskId)) {
      const ts = activeTasks.get(taskId);
      ts.stopRequested = true;
      if (ts.conversationId) candidateIds.add(ts.conversationId);
    }
    for (const ts of activeTasks.values()) {
      if (!taskId) ts.stopRequested = true;
      if (ts.conversationId) candidateIds.add(ts.conversationId);
    }

    // Also discover ANY orphan/background [Muse] conversations that are actually still running!
    const allMuseConvs = await listMuseBridgeConversations(20);
    for (const conv of allMuseConvs) {
      if (!conv?.id) continue;
      const rs = conv.state?.runState || 'RUN_STATE_IDLE';
      if (rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING') {
        candidateIds.add(conv.id);
      }
    }

    const targets = [];
    for (const cid of candidateIds) {
      const info = await getConversationInfo(cid);
      if (!info.exists) continue;
      const isRunning = info.runState === 'RUN_STATE_RUNNING' || info.runState === 'RUN_STATE_CANCELLING';
      if (isRunning || cid === requestedConvId) {
        targets.push({
          conversationId: cid,
          shortId: cid.slice(0, 8),
          title: info.title || info.summary || '',
          projectId: info.projectId || DEFAULT_PROJECT_ID,
          initialRunState: info.runState,
          runState: info.runState,
          wasRunning: isRunning,
          injectOk: false,
          injectError: null,
        });
      }
    }

    const runningTargets = targets.filter((t) => t.wasRunning);
    const urgentStopMsg =
      `[紧急停止指令 — 最高优先级]\n` +
      `${stopReason}。请立即中止一切正在进行或计划中的工具调用、终端命令、扫描与文件修改，不要继续执行未完成步骤！` +
      `如果已有后台进程/命令由你启动且可安全终止，请立即停止；随后只用 1-2 句话汇报你停在了哪一步、刚才实际执行了什么。`;

    for (const target of runningTargets) {
      try {
        await sendAgentApiMessage(target.conversationId, urgentStopMsg, target.projectId);
        target.injectOk = true;
        log('INFO', `Injected urgent soft-stop directive into Desktop conversation ${target.conversationId}`);
      } catch (err) {
        target.injectOk = false;
        target.injectError = err instanceof Error ? err.message : String(err);
        log('WARN', `Failed injecting urgent stop into ${target.conversationId}: ${target.injectError}`);
      }
    }

    // Ground-truth poll GetConversation until all running targets reach RUN_STATE_IDLE or timeout
    if (runningTargets.length > 0) {
      const pollDeadline = Date.now() + verifyTimeoutMs;
      while (Date.now() < pollDeadline) {
        await sleep(1000);
        let anyStillRunning = false;
        for (const target of runningTargets) {
          const info = await getConversationInfo(target.conversationId);
          target.runState = info.exists ? info.runState : 'DELETED';
          if (target.runState === 'RUN_STATE_RUNNING' || target.runState === 'RUN_STATE_CANCELLING') {
            anyStillRunning = true;
          }
        }
        if (!anyStillRunning) break;
      }
    }

    // Attach latest ground-truth transcript telemetry to each target
    for (const target of targets) {
      const tr = readConversationTranscript(APP_DATA_DIR, target.conversationId);
      target.stopped = target.runState !== 'RUN_STATE_RUNNING' && target.runState !== 'RUN_STATE_CANCELLING';
      target.totalToolCalls = tr.audit.totalToolCalls;
      target.lastAction = tr.audit.lastActionSummary || '';
      target.lastReplySnippet = (tr.replyText || '').slice(0, 200);
      target.recentActions = tr.audit.recentActions.slice(-4);
    }

    const allStopped = targets.every((t) => t.stopped);

    // Mark matching activeTasks aborted so daemon releases cleanly without stale completion races
    for (const [tid, ts] of activeTasks.entries()) {
      if (!taskId || tid === taskId || (ts.conversationId && candidateIds.has(ts.conversationId))) {
        ts.stopVerified = allStopped;
        ts.aborted = true;
      }
    }

    sendEnvelope(ws, 'relay.response', {
      replyTo: msg.id || null,
      ok: true,
      data: {
        allStopped,
        hadRunningTargets: runningTargets.length > 0,
        verifiedAt: new Date().toISOString(),
        targets,
      },
    });
  } catch (err) {
    log('WARN', `handleDesktopStop failed: ${err.message}`);
    sendEnvelope(ws, 'relay.response', {
      replyTo: msg.id || null,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleDesktopInspect(ws, msg) {
  const payload = msg.payload || {};
  const boundConversationId = payload.boundConversationId
    ? String(payload.boundConversationId).trim()
    : '';
  const limit = Math.max(1, Math.min(15, Number(payload.limit) || 6));

  try {
    const list = await listMuseBridgeConversations(20);
    const byId = new Map();
    for (const conv of list) {
      if (conv?.id) byId.set(conv.id, conv);
    }

    let boundConversation = null;
    if (boundConversationId) {
      const info = await getConversationInfo(boundConversationId);
      if (info.exists && info.conv) {
        byId.set(boundConversationId, info.conv);
        boundConversation = buildConversationSnapshot(info.conv, { includeAudit: true });
        boundConversation.archived = info.archived;
      } else {
        boundConversation = {
          conversationId: boundConversationId,
          shortId: boundConversationId.slice(0, 8),
          exists: false,
          runState: 'NOT_FOUND',
          running: false,
        };
      }
    }

    const runningConversations = [];
    const recentConversations = [];
    const ordered = Array.from(byId.values());

    for (const conv of ordered) {
      const rs = conv?.state?.runState || 'RUN_STATE_IDLE';
      const isRunning = rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING';
      if (isRunning) {
        runningConversations.push(buildConversationSnapshot(conv, { includeAudit: true }));
      }
    }

    for (const conv of ordered.slice(0, limit)) {
      const isRunning =
        conv?.state?.runState === 'RUN_STATE_RUNNING' ||
        conv?.state?.runState === 'RUN_STATE_CANCELLING';
      const includeAudit = isRunning || conv.id === boundConversationId || recentConversations.length < 3;
      recentConversations.push(buildConversationSnapshot(conv, { includeAudit }));
    }

    sendEnvelope(ws, 'relay.response', {
      replyTo: msg.id || null,
      ok: true,
      data: {
        inspectedAt: new Date().toISOString(),
        boundConversation,
        runningConversations,
        recentConversations,
        activeRelayTaskIds: Array.from(activeTasks.keys()),
      },
    });
  } catch (err) {
    log('WARN', `handleDesktopInspect failed: ${err.message}`);
    sendEnvelope(ws, 'relay.response', {
      replyTo: msg.id || null,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleDesktopNewConversation(ws, msg) {
  const payload = msg.payload || {};
  try {
    const cwd = payload.cwd || '';
    const projectId = resolveProjectIdForCwd(cwd, PROJECTS_DIR, DEFAULT_PROJECT_ID, {
      fallbackCwd: readDefaultCwdFromBridgeConfig(),
    });
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const title = payload.title ? String(payload.title).trim() : `[Muse] 新对话 ${hh}:${mm}`;
    const createBody = {
      title,
      model: normalizeDesktopModel(payload.model || ''),
      tags: ['muse-bridge', 'reverse'],
    };
    if (projectId) {
      createBody.projectId = projectId;
    }
    const created = await callConversationService('CreateConversation', createBody);
    const conversationId = created?.conversation?.id || created?.id;
    if (!conversationId) {
      throw new Error('CreateConversation returned no conversation.id');
    }
    log('INFO', `Created fresh idle Desktop conversation ${conversationId} (${title}, projectId=${projectId || '(none)'})`);
    sendEnvelope(ws, 'relay.response', {
      replyTo: msg.id || null,
      ok: true,
      data: { conversationId, title, projectId: projectId || null },
    });
  } catch (err) {
    log('WARN', `Failed to create fresh Desktop conversation: ${err.message}`);
    sendEnvelope(ws, 'relay.response', {
      replyTo: msg.id || null,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function handleDesktopAbort(msg) {
  const taskId = msg.payload?.taskId;
  if (!taskId) return;
  const entry = activeTasks.get(taskId);
  if (entry) {
    entry.aborted = true;
  }
}

function startRelayLoop() {
  if (typeof globalThis.WebSocket !== 'function') {
    log(
      'ERROR',
      `Node.js >= 22 is required for Desktop Relay built-in WebSocket (detected ${process.version}). Please upgrade Node.js LTS.`,
    );
    process.exit(1);
  }
  if (!LS_ADDRESS || !CSRF_TOKEN) {
    log(
      'WARN',
      'ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is unset; Desktop Relay requires running as an Antigravity Sidecar.',
    );
  }

  let backoffMs = 1500;
  let reconnectTimer = null;
  let heartbeatCheckTimer = null;
  let lastServerActivityAt = 0;

  const stopHeartbeatCheck = () => {
    if (heartbeatCheckTimer) {
      clearInterval(heartbeatCheckTimer);
      heartbeatCheckTimer = null;
    }
  };

  const connect = () => {
    const token = readBridgeToken();
    if (!token) {
      log('WARN', `Bridge token not found yet under ${BRIDGE_HOME}; retrying in ${backoffMs}ms`);
      scheduleReconnect();
      return;
    }

    const wsUrl = `${BRIDGE_WS_BASE}?token=${encodeURIComponent(token)}`;
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      log('WARN', `WebSocket init error: ${err.message}`);
      scheduleReconnect();
      return;
    }

    ws.addEventListener('open', () => {
      backoffMs = 1500;
      lastServerActivityAt = Date.now();
      log('INFO', `Connected to Muse Bridge Daemon (${BRIDGE_WS_BASE})`);
      sendEnvelope(ws, 'relay.hello', {
        version: RELAY_VERSION,
        pid: process.pid,
        lsAddress: LS_ADDRESS,
        projectId: DEFAULT_PROJECT_ID,
        hasAgentApi: Boolean(AGENTAPI_EXE && fs.existsSync(AGENTAPI_EXE)),
      });

      stopHeartbeatCheck();
      heartbeatCheckTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN && lastServerActivityAt > 0 && Date.now() - lastServerActivityAt > 65000) {
          log('WARN', `Daemon heartbeat timed out (${Date.now() - lastServerActivityAt}ms idle); closing stale socket to reconnect`);
          stopHeartbeatCheck();
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
      }, 20000);
    });

    ws.addEventListener('message', (event) => {
      lastServerActivityAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(String(event.data || ''));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      switch (msg.type) {
        case 'daemon.welcome':
          log('INFO', `Handshake accepted by daemon v${msg.payload?.version || 'unknown'}`);
          break;
        case 'daemon.ping':
          sendEnvelope(ws, 'relay.pong', { replyTo: msg.id || null, ts: Date.now() });
          break;
        case 'daemon.desktop_dispatch':
          void handleDesktopDispatch(ws, msg);
          break;
        case 'daemon.desktop_abort':
          handleDesktopAbort(msg);
          break;
        case 'daemon.desktop_steer':
          void handleDesktopSteer(ws, msg);
          break;
        case 'daemon.desktop_stop':
          void handleDesktopStop(ws, msg);
          break;
        case 'daemon.desktop_inspect':
          void handleDesktopInspect(ws, msg);
          break;
        case 'daemon.desktop_new_conversation':
          void handleDesktopNewConversation(ws, msg);
          break;
        default:
          break;
      }
    });

    ws.addEventListener('close', (evt) => {
      stopHeartbeatCheck();
      lastServerActivityAt = 0;
      log('WARN', `WS closed (code=${evt.code}); reconnecting in ${backoffMs}ms`);
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // close event will trigger reconnect
    });
  };

  const scheduleReconnect = () => {
    if (reconnectTimer) return;
    const wait = backoffMs;
    backoffMs = Math.min(15000, Math.round(backoffMs * 1.6));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, wait);
  };

  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));

  connect();
}

startRelayLoop();
