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
 * SECURITY: `ANTIGRAVITY_CSRF_TOKEN` NEVER leaves this process and is NEVER logged.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAgentApiSendArgs,
  readConversationTranscript,
  resolveProjectIdForCwd,
} from './transcript-reader.mjs';

const RELAY_VERSION = '2.1.0';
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
const activeTasks = new Map(); // taskId -> { aborted: boolean, conversationId: string | null }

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

async function verifyConversationActive(conversationId) {
  try {
    const res = await callConversationService('GetConversation', { conversationId });
    const conv = res?.conversation || res;
    if (!conv || !conv.id) return false;
    if (conv.annotations?.archived === true) return false;
    return true;
  } catch (err) {
    log('WARN', `Pre-check GetConversation(${conversationId}) failed: ${err.message}`);
    return false;
  }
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
  const taskState = { aborted: false, conversationId: requestedConvId };
  activeTasks.set(taskId, taskState);

  const emitProgress = (type, summary, conversationId) => {
    sendEnvelope(ws, 'relay.task_progress', {
      taskId,
      conversationId: conversationId || taskState.conversationId,
      type,
      summary,
    });
  };

  try {
    if (!prompt) {
      throw new Error('Prompt is empty');
    }

    const projectId = resolveProjectIdForCwd(cwd, PROJECTS_DIR, DEFAULT_PROJECT_ID, {
      fallbackCwd: readDefaultCwdFromBridgeConfig(),
    });
    const effectivePrompt =
      mode === 'plan'
        ? `[只读计划模式 — 请勿修改文件或执行破坏性命令]\n${prompt}`
        : cwd
          ? `[工作目录: ${cwd}]\n${prompt}`
          : prompt;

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
          await sendAgentApiMessage(shellId, effectivePrompt, projectId, { model: normalizedModel });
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
        prompt: [{ text: effectivePrompt }],
      };
      const created = await callConversationService('CreateConversation', createBody);
      const newId = created?.conversation?.id || created?.id;
      if (!newId) {
        throw new Error('CreateConversation returned no conversation.id');
      }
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
    let baselineStepIndex = -1;
    let reusedExisting = false;

    if (requestedConvId && !newConversation && AGENTAPI_EXE) {
      const stillAlive = await verifyConversationActive(requestedConvId);
      if (stillAlive) {
        try {
          const before = readConversationTranscript(APP_DATA_DIR, requestedConvId);
          baselineStepIndex = before.lastStepIndex;
          await sendAgentApiMessage(requestedConvId, effectivePrompt, projectId, { model });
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
      baselineStepIndex = -1;
    }

    let sawRunning = false;
    let lastToolCount = 0;
    let consecutivePollErrors = 0;
    let recreatedAfterDelete = false;
    let runStartedAt = Date.now();
    const deadline = startedAt + timeoutMs;

    while (Date.now() < deadline) {
      if (taskState.aborted) {
        const partial = readConversationTranscript(APP_DATA_DIR, conversationId, {
          afterStepIndex: baselineStepIndex,
        });
        sendEnvelope(ws, 'relay.task_complete', {
          taskId,
          ok: false,
          status: 'aborted',
          output: partial.replyText || '',
          conversationId,
          durationMs: Date.now() - startedAt,
          error: '已停止等待桌面端会话；若会话仍在执行，请在 Antigravity 桌面左侧对话中点击停止',
        });
        return;
      }

      await sleep(POLL_INTERVAL_MS);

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
          baselineStepIndex = -1;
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
          durationMs: Date.now() - startedAt,
          error: 'Antigravity 桌面端当前会话已被删除，已自动释放状态锁；再次发送指令将自动创建新对话。',
        });
        return;
      }

      if (runState === 'RUN_STATE_RUNNING') {
        sawRunning = true;
      }

      const transcript = readConversationTranscript(APP_DATA_DIR, conversationId, {
        afterStepIndex: baselineStepIndex,
      });

      if (transcript.toolSteps.length > lastToolCount) {
        lastToolCount = transcript.toolSteps.length;
        if (transcript.lastProgressSummary) {
          emitProgress('tool', transcript.lastProgressSummary, conversationId);
        }
      }

      if (runState === 'RUN_STATE_CANCELLING') {
        emitProgress('status', '桌面端会话正在取消...', conversationId);
        continue;
      }

      const elapsed = Date.now() - runStartedAt;
      const readyToFinish =
        runState === 'RUN_STATE_IDLE' &&
        (sawRunning || transcript.replyText.length > 0 || elapsed >= 15000);

      if (readyToFinish) {
        // One brief settle read to ensure transcript flush has landed
        if (!transcript.replyText) {
          await sleep(400);
        }
        const finalTranscript = readConversationTranscript(APP_DATA_DIR, conversationId, {
          afterStepIndex: baselineStepIndex,
        });
        emitProgress(
          'output',
          `桌面端会话完成 (${finalTranscript.replyText.length} 字符)`,
          conversationId,
        );
        sendEnvelope(ws, 'relay.task_complete', {
          taskId,
          ok: true,
          status: 'completed',
          output: finalTranscript.replyText || '(Antigravity 桌面会话已完成，未检测到文本回复)',
          conversationId,
          durationMs: Date.now() - startedAt,
        });
        return;
      }
    }

    const partial = readConversationTranscript(APP_DATA_DIR, conversationId, {
      afterStepIndex: baselineStepIndex,
    });
    sendEnvelope(ws, 'relay.task_complete', {
      taskId,
      ok: false,
      status: 'timeout',
      output: partial.replyText || '',
      conversationId,
      durationMs: Date.now() - startedAt,
      error: `Antigravity 桌面会话执行超时 (${Math.round(timeoutMs / 1000)}s)`,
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
