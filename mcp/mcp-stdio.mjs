#!/usr/bin/env node
/**
 * Antigravity <-> Muse Bridge MCP Stdio Server (zero-dependency Node.js v24 ESM)
 *
 * Implements JSON-RPC 2.0 MCP server over stdin/stdout (supporting both standard
 * newline-delimited JSON and Content-Length framed JSON-RPC) and proxies tool
 * invocations to the local Muse Bridge Daemon HTTP API.
 *
 * IMPORTANT: Never write logs to stdout; all diagnostics go to stderr only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SERVER_NAME = 'muse-bridge';
const SERVER_VERSION = '2.0.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:18790';
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const MAX_STRUCTURED_BYTES = 512 * 1024;
const DEFAULT_UI_DIST_DIR = path.resolve(__dirname, '..', 'ui', 'dist');

function getUiDistDir() {
  return process.env.MUSE_BRIDGE_UI_DIR
    ? path.resolve(process.env.MUSE_BRIDGE_UI_DIR)
    : DEFAULT_UI_DIST_DIR;
}

export const MCP_UI_RESOURCES = [
  {
    uri: 'ui://muse-bridge/sidebar.html',
    file: 'sidebar.html',
    name: 'Muse 协同',
    description:
      'Right-hand aux_pane live monitor with ParticleOrb, Antigravity ↔ Muse chat feed, composer, and emergency stop.',
    mimeType: MCP_APP_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  },
  {
    uri: 'ui://muse-bridge/dashboard.html',
    file: 'dashboard.html',
    name: 'Muse 协同大盘',
    description:
      'Global Frosted Graphite dashboard with KPIs, 7-day trend chart, split chat, timeline/logs, DOM calibration, and config.',
    mimeType: MCP_APP_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  },
  {
    uri: 'ui://muse-bridge/card.html',
    file: 'card.html',
    name: 'Muse 任务卡片',
    description:
      'Inline card view for muse_ask, muse_send_task, and muse_wait_response showing round, latency, Markdown reply, and code blocks.',
    mimeType: MCP_APP_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  },
];

function buildFallbackUiHtml(entry) {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>${entry.name}</title></head>
<body style="font-family:system-ui,sans-serif;padding:16px;background:#0f1217;color:#f1f5f9;">
  <h2 style="margin:0 0 8px;">${entry.name}</h2>
  <p style="margin:0;color:#94a3b8;">UI bundle <code>ui/dist/${entry.file}</code> is not built yet. Run <code>node ui/build.mjs</code>.</p>
</body>
</html>`;
}

function readUiResourceHtml(entry) {
  const filePath = path.join(getUiDistDir(), entry.file);
  try {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, 'utf8');
    }
  } catch (err) {
    logErr(`Failed reading UI resource ${filePath}: ${err.message}`);
  }
  return buildFallbackUiHtml(entry);
}

function logErr(...args) {
  process.stderr.write(`[muse-bridge-mcp] ${args.join(' ')}\n`);
}

function getBridgeBaseUrl() {
  return (process.env.MUSE_BRIDGE_URL || DEFAULT_BRIDGE_URL).replace(/\/+$/, '');
}

function getHomeDir() {
  return (
    process.env.MUSE_BRIDGE_HOME ||
    path.join(os.homedir(), '.antigravity-muse-bridge')
  );
}

let cachedToken = null;

function readToken({ forceReload = false } = {}) {
  if (!forceReload && cachedToken) {
    return cachedToken;
  }
  if (!forceReload && process.env.MUSE_BRIDGE_TOKEN && process.env.MUSE_BRIDGE_TOKEN.trim()) {
    cachedToken = process.env.MUSE_BRIDGE_TOKEN.trim();
    return cachedToken;
  }
  const tokenPath = path.join(getHomeDir(), 'token');
  try {
    if (fs.existsSync(tokenPath)) {
      const content = fs.readFileSync(tokenPath, 'utf8').trim();
      if (content) {
        cachedToken = content;
        return cachedToken;
      }
    }
  } catch (err) {
    logErr(`Failed to read token file (${tokenPath}): ${err.message}`);
  }
  if (process.env.MUSE_BRIDGE_TOKEN && process.env.MUSE_BRIDGE_TOKEN.trim()) {
    cachedToken = process.env.MUSE_BRIDGE_TOKEN.trim();
    return cachedToken;
  }
  return '';
}

async function callDaemon(method, endpoint, { body, timeoutMs = 30000 } = {}) {
  const baseUrl = getBridgeBaseUrl();
  const url = `${baseUrl}${endpoint}`;

  const doRequest = async (token) => {
    const headers = {
      Accept: 'application/json',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(url, init);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, ok: res.ok, json, text };
  };

  let token = readToken();
  let response;
  try {
    response = await doRequest(token);
    // If daemon restarted and regenerated/changed token, reload from disk once and retry
    if (response.status === 401) {
      const reloaded = readToken({ forceReload: true });
      if (reloaded && reloaded !== token) {
        response = await doRequest(reloaded);
      }
    }
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    if (isTimeout) {
      return {
        ok: false,
        status: 504,
        error: `请求 Muse Bridge Daemon 超时 (${Math.round(timeoutMs / 1000)}s): ${url}`,
      };
    }
    const daemonEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'daemon', 'server.mjs');
    return {
      ok: false,
      status: 0,
      error:
        `无法连接到本地 Muse Bridge Daemon (${baseUrl})。请先启动守护进程：` +
        `node "${daemonEntry}" ` +
        `（或运行 scripts\\start-daemon.ps1 / 双击 启动桥接服务.bat）。底层错误: ${err?.message || String(err)}`,
    };
  }

  if (!response.ok) {
    const msg =
      response.json?.error ||
      response.json?.message ||
      response.text ||
      `HTTP ${response.status}`;
    return {
      ok: false,
      status: response.status,
      data: response.json,
      error:
        response.status === 401
          ? `Muse Bridge 鉴权失败 (HTTP 401)。请确认守护进程 token 文件 (${path.join(getHomeDir(), 'token')}) 可读且与守护进程一致。`
          : `Muse Bridge API 返回错误 (HTTP ${response.status}): ${msg}`,
    };
  }

  return {
    ok: true,
    status: response.status,
    data: response.json,
  };
}

export const MCP_TOOLS = [
  {
    name: 'muse_sidebar',
    description:
      'Open or refresh the native right-hand Muse 协同 (aux_pane) monitor showing live ParticleOrb status, Antigravity ↔ Muse chat feed, quick composer, and emergency stop.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: 'ui://muse-bridge/sidebar.html' },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'aux_pane', title: 'Muse 协同' }],
      },
    },
  },
  {
    name: 'muse_dashboard',
    description:
      'Open the native global Muse 协同大盘 Frosted Graphite dashboard with KPIs, 7-day trend chart, live split chat, timeline/logs, DOM calibration, and safety/backend config.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: 'ui://muse-bridge/dashboard.html' },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'global', title: 'Muse 协同大盘' }],
      },
    },
  },
  {
    name: 'muse_status',
    description:
      'Get current Muse Bridge daemon status, direction lockState, killSwitch state, Edge extension connection, bound 旁聊 (side chat) match state, DOM calibration state, agy.exe health, and active forward/reverse sessions. Always call this before starting a Muse loop.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'muse_inspect_dom',
    description:
      'Request a sanitized structural DOM snapshot of the currently connected muse.ai Edge tab and suggested CSS selectors (never returns private chat contents or tokens). Useful when calibration is missing or selectors need verification.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'muse_send_task',
    description:
      'Send a scoped prompt/task to the bound Muse 旁聊 (side chat) without blocking for the final reply (waitForReply=false). Returns sessionId, taskId, and round info. Pair with muse_wait_response to collect Muse output.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Task instruction to send to Muse.',
        },
        sessionId: {
          type: 'string',
          description: 'Optional existing forward loop session ID to continue iterating within maxRounds.',
        },
        maxRounds: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Optional max rounds limit for a new forward session (default from config, typically 5).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: 1800000,
          description: 'Per-turn wait timeout in milliseconds (default 300000).',
        },
        quiescenceMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 60000,
          description: 'DOM stability window in ms after busy indicator clears (default 4000).',
        },
        appendDoneSentinel: {
          type: 'boolean',
          description: 'Whether daemon appends the [AGY-DONE] fast-completion instruction (default true).',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: 'ui://muse-bridge/card.html' },
    },
  },
  {
    name: 'muse_wait_response',
    description:
      'Wait for Muse to finish generating the response for a previously dispatched forward taskId. Returns full extracted markdown content, codeBlocks[], quickReplies[], completion reason, and elapsedMs.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Task ID returned by muse_send_task.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: 1800000,
          description: 'Maximum wait time in milliseconds (default 300000).',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: 'ui://muse-bridge/card.html' },
    },
  },
  {
    name: 'muse_ask',
    description:
      'Convenience single-call tool: sends a task to the bound Muse 旁聊 AND waits until Muse completes generation (waitForReply=true), returning sessionId, taskId, round, and full reply content + codeBlocks[].',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Task instruction to send to Muse.',
        },
        sessionId: {
          type: 'string',
          description: 'Optional forward loop session ID for multi-round verification loops.',
        },
        maxRounds: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Optional max rounds limit for a new session (default from config, typically 5).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: 1800000,
          description: 'Per-turn timeout in milliseconds (default 300000).',
        },
        quiescenceMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 60000,
          description: 'DOM quiescence window in ms (default 4000).',
        },
        appendDoneSentinel: {
          type: 'boolean',
          description: 'Whether daemon appends the [AGY-DONE] sentinel instruction (default true).',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: 'ui://muse-bridge/card.html' },
    },
  },
  {
    name: 'muse_get_history',
    description:
      'Read recent messages from the currently bound Muse 旁聊 (side chat) thread.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum number of recent messages to fetch (default 20).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'muse_loop_state',
    description:
      'Inspect active and recent forward verification loop sessions (rounds used, maxRounds, history, status). Optionally pass closeSessionId to cleanly close a finished session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Optional session ID to filter the returned session list.',
        },
        closeSessionId: {
          type: 'string',
          description: 'Optional session ID to mark as closed.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'muse_abort',
    description:
      'Immediately abort any active Muse forward generation wait, click Stop in Muse if generating, and abort any running reverse task. Optionally enable the persistent killSwitch to block all automation until reset.',
    inputSchema: {
      type: 'object',
      properties: {
        enableKillSwitch: {
          type: 'boolean',
          description: 'If true, also engages the global emergency kill switch (default false).',
        },
        reason: {
          type: 'string',
          description: 'Optional human-readable abort reason for audit logs.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'muse_reset',
    description:
      'Clear the emergency killSwitch and reset bridge lockState back to IDLE after verifying it is safe to resume.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  // App-only SEP-1865 tools (visibility: ["app"] — zero main model token burn)
  {
    name: 'muse_app_snapshot',
    description:
      'App-only snapshot tool returning daemon status, telemetry, and latest 30 live Muse chat messages in one call.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'muse_app_logs',
    description: 'App-only tool returning recent Muse Bridge daemon audit logs.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum log entries to fetch (default 100).',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'muse_app_send',
    description: 'App-only tool to send a message to Muse via /api/v1/forward/send.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        waitForReply: { type: 'boolean' },
        sessionId: { type: 'string' },
        maxRounds: { type: 'integer', minimum: 1, maximum: 20 },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'muse_app_reverse',
    description: 'App-only tool to dispatch a reverse task via /api/v1/reverse/dispatch.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        cwd: { type: 'string' },
        mode: { type: 'string' },
        newConversation: { type: 'boolean' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'muse_app_control',
    description:
      'App-only tool for emergency abort, kill switch toggle, reset, clear conversation context, start a fresh Desktop conversation, sync Muse memory protocol, check for updates, and apply verified updates.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'abort',
            'kill_on',
            'kill_off',
            'reset',
            'clear_context',
            'new_conversation',
            'sync_protocol',
            'check_update',
            'apply_update',
          ],
        },
        reason: { type: 'string' },
        restartAntigravity: { type: 'boolean' },
        force: { type: 'boolean' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'muse_app_config',
    description: 'App-only tool to read or patch daemon configuration via /api/v1/config.',
    inputSchema: {
      type: 'object',
      properties: {
        patch: {
          type: 'object',
          additionalProperties: true,
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'muse_app_inspect_dom',
    description: 'App-only tool to inspect DOM, start selector picker, or save selectors.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['inspect', 'picker', 'save'],
        },
        selectors: {
          type: 'object',
          additionalProperties: true,
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

function boundStructuredContent(payload, maxBytes = MAX_STRUCTURED_BYTES) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return undefined;
  }
  const jsonBytes = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8');
  if (jsonBytes(payload) <= maxBytes) {
    return payload;
  }

  const copy = JSON.parse(JSON.stringify(payload));
  if (Array.isArray(copy.history) && copy.history.length > 10) {
    copy.history = copy.history.slice(-10);
  }
  if (Array.isArray(copy.telemetry?.timeline) && copy.telemetry.timeline.length > 20) {
    copy.telemetry.timeline = copy.telemetry.timeline.slice(0, 20);
  }
  if (Array.isArray(copy.logs) && copy.logs.length > 40) {
    copy.logs = copy.logs.slice(-40);
  }
  if (typeof copy.reply?.content === 'string' && copy.reply.content.length > 120000) {
    copy.reply.content = `${copy.reply.content.slice(0, 120000)}\n\n...[truncated for MCP structuredContent size limit]`;
  }
  if (typeof copy.content === 'string' && copy.content.length > 120000) {
    copy.content = `${copy.content.slice(0, 120000)}\n\n...[truncated for MCP structuredContent size limit]`;
  }
  if (jsonBytes(copy) <= maxBytes) {
    return copy;
  }
  return {
    ok: Boolean(copy.ok),
    truncated: true,
    error: copy.error || undefined,
    status: copy.status
      ? {
          lockState: copy.status.lockState,
          killSwitch: copy.status.killSwitch,
          activeBackend: copy.status.activeBackend,
        }
      : undefined,
  };
}

function formatToolResult(payload, isError = false, { includeStructured = true } = {}) {
  const text =
    typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  const structuredContent = includeStructured ? boundStructuredContent(payload) : undefined;
  return {
    content: [{ type: 'text', text }],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

async function buildAppSnapshot() {
  const statusRes = await callDaemon('GET', '/api/v1/status', { timeoutMs: 10000 });
  if (!statusRes.ok) {
    return {
      ok: false,
      daemonOffline: statusRes.status === 0,
      error: statusRes.error,
      ...(statusRes.data ? { details: statusRes.data } : {}),
    };
  }

  const [telemetryRes, historyRes] = await Promise.allSettled([
    callDaemon('GET', '/api/v1/telemetry', { timeoutMs: 10000 }),
    callDaemon('GET', '/api/v1/forward/history?limit=30', { timeoutMs: 10000 }),
  ]);

  const telemetry =
    telemetryRes.status === 'fulfilled' && telemetryRes.value.ok
      ? telemetryRes.value.data
      : { ok: false, kpis: {}, daily7d: [], timeline: [] };

  const history =
    historyRes.status === 'fulfilled' && historyRes.value.ok
      ? Array.isArray(historyRes.value.data?.messages)
        ? historyRes.value.data.messages
        : Array.isArray(historyRes.value.data)
          ? historyRes.value.data
          : []
      : [];

  return {
    ok: true,
    status: statusRes.data,
    telemetry,
    history,
  };
}

async function handleToolCall(name, args = {}) {
  const safeArgs = args && typeof args === 'object' ? args : {};

  switch (name) {
    case 'muse_sidebar':
    case 'muse_dashboard': {
      const snapshot = await buildAppSnapshot();
      // Entrypoint views render their own offline banner from structuredContent when daemonOffline is true
      return formatToolResult(snapshot, false);
    }

    case 'muse_status': {
      const res = await callDaemon('GET', '/api/v1/status', { timeoutMs: 15000 });
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_inspect_dom': {
      const res = await callDaemon('POST', '/api/v1/forward/inspect-dom', {
        body: {},
        timeoutMs: 30000,
      });
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_send_task': {
      if (!safeArgs.prompt || !String(safeArgs.prompt).trim()) {
        return formatToolResult({ ok: false, error: 'Missing required argument: prompt' }, true);
      }
      const res = await callDaemon('POST', '/api/v1/forward/send', {
        body: {
          ...(safeArgs.sessionId ? { sessionId: safeArgs.sessionId } : {}),
          prompt: String(safeArgs.prompt),
          ...(safeArgs.maxRounds !== undefined ? { maxRounds: safeArgs.maxRounds } : {}),
          ...(safeArgs.timeoutMs !== undefined ? { timeoutMs: safeArgs.timeoutMs } : {}),
          ...(safeArgs.quiescenceMs !== undefined ? { quiescenceMs: safeArgs.quiescenceMs } : {}),
          ...(safeArgs.appendDoneSentinel !== undefined
            ? { appendDoneSentinel: safeArgs.appendDoneSentinel }
            : {}),
          waitForReply: false,
        },
        timeoutMs: 35000,
      });
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_wait_response': {
      if (!safeArgs.taskId || !String(safeArgs.taskId).trim()) {
        return formatToolResult({ ok: false, error: 'Missing required argument: taskId' }, true);
      }
      const waitTimeout = Number(safeArgs.timeoutMs || 300000);
      const res = await callDaemon('POST', '/api/v1/forward/wait', {
        body: {
          taskId: String(safeArgs.taskId),
          ...(safeArgs.timeoutMs !== undefined ? { timeoutMs: safeArgs.timeoutMs } : {}),
        },
        timeoutMs: Math.max(waitTimeout + 15000, 35000),
      });
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_ask': {
      if (!safeArgs.prompt || !String(safeArgs.prompt).trim()) {
        return formatToolResult({ ok: false, error: 'Missing required argument: prompt' }, true);
      }
      const waitTimeout = Number(safeArgs.timeoutMs || 300000);
      const res = await callDaemon('POST', '/api/v1/forward/send', {
        body: {
          ...(safeArgs.sessionId ? { sessionId: safeArgs.sessionId } : {}),
          prompt: String(safeArgs.prompt),
          ...(safeArgs.maxRounds !== undefined ? { maxRounds: safeArgs.maxRounds } : {}),
          ...(safeArgs.timeoutMs !== undefined ? { timeoutMs: safeArgs.timeoutMs } : {}),
          ...(safeArgs.quiescenceMs !== undefined ? { quiescenceMs: safeArgs.quiescenceMs } : {}),
          ...(safeArgs.appendDoneSentinel !== undefined
            ? { appendDoneSentinel: safeArgs.appendDoneSentinel }
            : {}),
          waitForReply: true,
        },
        timeoutMs: Math.max(waitTimeout + 20000, 45000),
      });
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_get_history': {
      const limit = Math.max(1, Math.min(100, Number(safeArgs.limit || 20)));
      const res = await callDaemon(
        'GET',
        `/api/v1/forward/history?limit=${encodeURIComponent(limit)}`,
        { timeoutMs: 25000 },
      );
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_loop_state': {
      if (safeArgs.closeSessionId) {
        const res = await callDaemon(
          'POST',
          `/api/v1/forward/sessions/${encodeURIComponent(String(safeArgs.closeSessionId))}/close`,
          { body: {}, timeoutMs: 15000 },
        );
        return res.ok
          ? formatToolResult(res.data, false)
          : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
      }
      const res = await callDaemon('GET', '/api/v1/forward/sessions', { timeoutMs: 15000 });
      if (!res.ok) {
        return formatToolResult({ ok: false, error: res.error, details: res.data }, true);
      }
      if (safeArgs.sessionId && Array.isArray(res.data?.sessions)) {
        const match = res.data.sessions.find((s) => s.sessionId === safeArgs.sessionId);
        return formatToolResult({ ok: true, session: match || null }, false);
      }
      return formatToolResult(res.data, false);
    }

    case 'muse_abort': {
      const res = await callDaemon('POST', '/api/v1/control/abort', {
        body: {
          enableKillSwitch: Boolean(safeArgs.enableKillSwitch),
          ...(safeArgs.reason ? { reason: String(safeArgs.reason) } : {}),
        },
        timeoutMs: 15000,
      });
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_reset': {
      const res = await callDaemon('POST', '/api/v1/control/reset', {
        body: {},
        timeoutMs: 15000,
      });
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    // App-only SEP-1865 tools
    case 'muse_app_snapshot': {
      const snapshot = await buildAppSnapshot();
      return formatToolResult(snapshot, false);
    }

    case 'muse_app_logs': {
      const limit = Math.max(1, Math.min(500, Number(safeArgs.limit || 100)));
      const res = await callDaemon('GET', `/api/v1/logs?limit=${encodeURIComponent(limit)}`, {
        timeoutMs: 10000,
      });
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_app_send': {
      if (!safeArgs.prompt || !String(safeArgs.prompt).trim()) {
        return formatToolResult({ ok: false, error: 'Missing required argument: prompt' }, true);
      }
      const waitForReply = Boolean(safeArgs.waitForReply);
      const res = await callDaemon('POST', '/api/v1/forward/send', {
        body: {
          prompt: String(safeArgs.prompt),
          waitForReply,
          ...(safeArgs.sessionId ? { sessionId: String(safeArgs.sessionId) } : {}),
          ...(safeArgs.maxRounds !== undefined ? { maxRounds: safeArgs.maxRounds } : {}),
        },
        timeoutMs: waitForReply ? 320000 : 35000,
      });
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_app_reverse': {
      if (!safeArgs.prompt || !String(safeArgs.prompt).trim()) {
        return formatToolResult({ ok: false, error: 'Missing required argument: prompt' }, true);
      }
      const res = await callDaemon('POST', '/api/v1/reverse/dispatch', {
        body: {
          source: 'api',
          prompt: String(safeArgs.prompt),
          ...(safeArgs.cwd ? { cwd: String(safeArgs.cwd) } : {}),
          ...(safeArgs.mode ? { mode: String(safeArgs.mode) } : {}),
          ...(safeArgs.newConversation !== undefined
            ? { newConversation: Boolean(safeArgs.newConversation) }
            : {}),
        },
        timeoutMs: 30000,
      });
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_app_control': {
      const action = String(safeArgs.action || '').trim();
      const reason = safeArgs.reason ? String(safeArgs.reason) : 'MCP App control action';
      let res;
      if (action === 'abort') {
        res = await callDaemon('POST', '/api/v1/control/abort', {
          body: { enableKillSwitch: false, reason },
          timeoutMs: 15000,
        });
      } else if (action === 'kill_on') {
        res = await callDaemon('POST', '/api/v1/control/kill-switch', {
          body: { enabled: true, reason },
          timeoutMs: 15000,
        });
      } else if (action === 'kill_off') {
        res = await callDaemon('POST', '/api/v1/control/kill-switch', {
          body: { enabled: false, reason },
          timeoutMs: 15000,
        });
      } else if (action === 'reset') {
        res = await callDaemon('POST', '/api/v1/control/reset', {
          body: { reason },
          timeoutMs: 15000,
        });
      } else if (action === 'clear_context') {
        res = await callDaemon('POST', '/api/v1/control/clear-context', {
          body: { reason },
          timeoutMs: 15000,
        });
      } else if (action === 'new_conversation') {
        res = await callDaemon('POST', '/api/v1/control/new-conversation', {
          body: { reason },
          timeoutMs: 15000,
        });
      } else if (action === 'sync_protocol') {
        res = await callDaemon('POST', '/api/v1/control/sync-protocol', {
          body: { force: safeArgs.force !== false, reason },
          timeoutMs: 120000,
        });
      } else if (action === 'check_update') {
        res = await callDaemon('POST', '/api/v1/control/check-update', {
          body: { force: safeArgs.force !== false },
          timeoutMs: 25000,
        });
      } else if (action === 'apply_update') {
        res = await callDaemon('POST', '/api/v1/control/apply-update', {
          body: {
            restartAntigravity: safeArgs.restartAntigravity !== false,
            force: Boolean(safeArgs.force),
          },
          timeoutMs: 135000,
        });
      } else {
        return formatToolResult({ ok: false, error: `Invalid control action: ${action}` }, true);
      }
      return res.ok
        ? formatToolResult(res.data, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_app_config': {
      if (safeArgs.patch && typeof safeArgs.patch === 'object') {
        const res = await callDaemon('PUT', '/api/v1/config', {
          body: safeArgs.patch,
          timeoutMs: 15000,
        });
        return res.ok
          ? formatToolResult(res.data, false)
          : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
      }
      const res = await callDaemon('GET', '/api/v1/config', { timeoutMs: 15000 });
      return res.ok
        ? formatToolResult({ ok: true, config: res.data }, false)
        : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
    }

    case 'muse_app_inspect_dom': {
      const action = String(safeArgs.action || 'inspect').trim();
      if (action === 'inspect') {
        const res = await callDaemon('POST', '/api/v1/forward/inspect-dom', {
          body: {},
          timeoutMs: 30000,
        });
        return res.ok
          ? formatToolResult(res.data, false)
          : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
      }
      if (action === 'picker') {
        const res = await callDaemon('POST', '/api/v1/forward/start-picker', {
          body: {},
          timeoutMs: 15000,
        });
        return res.ok
          ? formatToolResult(res.data, false)
          : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
      }
      if (action === 'save') {
        const selectors =
          safeArgs.selectors && typeof safeArgs.selectors === 'object' ? safeArgs.selectors : {};
        const res = await callDaemon('PUT', '/api/v1/selectors', {
          body: { ...selectors, source: 'mcp_app' },
          timeoutMs: 15000,
        });
        return res.ok
          ? formatToolResult(res.data, false)
          : formatToolResult({ ok: false, error: res.error, details: res.data }, true);
      }
      return formatToolResult({ ok: false, error: `Invalid inspect_dom action: ${action}` }, true);
    }

    default:
      return formatToolResult({ ok: false, error: `Unknown MCP tool: ${name}` }, true);
  }
}

async function handleJsonRpcMessage(msg, sendResponse) {
  if (!msg || typeof msg !== 'object') {
    sendResponse({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    return;
  }

  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (!method || typeof method !== 'string') {
    if (!isNotification) {
      sendResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing method' },
      });
    }
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        const clientProtocolVersion =
          typeof params?.protocolVersion === 'string' && params.protocolVersion
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProtocolVersion,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
          },
        });
        return;
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'initialized':
        // Notifications require no response.
        return;

      case 'ping': {
        if (!isNotification) {
          sendResponse({ jsonrpc: '2.0', id, result: {} });
        }
        return;
      }

      case 'tools/list': {
        sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            tools: MCP_TOOLS,
          },
        });
        return;
      }

      case 'tools/call': {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (!toolName || typeof toolName !== 'string') {
          sendResponse({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: missing tool name' },
          });
          return;
        }
        const toolResult = await handleToolCall(toolName, toolArgs);
        sendResponse({
          jsonrpc: '2.0',
          id,
          result: toolResult,
        });
        return;
      }

      case 'resources/list': {
        sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            resources: MCP_UI_RESOURCES.map(({ file, ...resource }) => resource),
          },
        });
        return;
      }

      case 'resources/read': {
        const uri = params?.uri;
        const entry = MCP_UI_RESOURCES.find((r) => r.uri === uri);
        if (!entry) {
          sendResponse({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Resource not found: ${String(uri || '')}` },
          });
          return;
        }
        const html = readUiResourceHtml(entry);
        sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: entry.uri,
                mimeType: entry.mimeType,
                text: html,
                _meta: entry._meta,
              },
            ],
          },
        });
        return;
      }

      case 'prompts/list': {
        sendResponse({ jsonrpc: '2.0', id, result: { prompts: [] } });
        return;
      }

      default: {
        if (!isNotification) {
          sendResponse({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
        }
      }
    }
  } catch (err) {
    logErr(`Error handling ${method}:`, err?.stack || err?.message || String(err));
    if (!isNotification) {
      sendResponse({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }
}

function startStdioServer() {
  let buffer = Buffer.alloc(0);
  let framingMode = 'ndjson'; // switches to 'content-length' if client uses LSP headers

  const sendResponse = (obj) => {
    const json = JSON.stringify(obj);
    if (framingMode === 'content-length') {
      const bytes = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const dispatchRawJson = (jsonText) => {
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      logErr(`Invalid JSON received: ${err.message}`);
      sendResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${err.message}` },
      });
      return;
    }
    void handleJsonRpcMessage(parsed, sendResponse);
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      // Skip leading CR/LF/whitespace before checking framing
      let offset = 0;
      while (
        offset < buffer.length &&
        (buffer[offset] === 0x0d || buffer[offset] === 0x0a || buffer[offset] === 0x20 || buffer[offset] === 0x09)
      ) {
        offset += 1;
      }
      if (offset > 0) {
        buffer = buffer.subarray(offset);
      }
      if (buffer.length === 0) break;

      // Check for Content-Length header framing
      const headPreview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
      if (/^content-length\s*:/i.test(headPreview)) {
        framingMode = 'content-length';
        const headerEndIdx = buffer.indexOf('\r\n\r\n');
        const altHeaderEndIdx = headerEndIdx === -1 ? buffer.indexOf('\n\n') : -1;
        const sepLen = headerEndIdx !== -1 ? 4 : altHeaderEndIdx !== -1 ? 2 : 0;
        const splitAt = headerEndIdx !== -1 ? headerEndIdx : altHeaderEndIdx;
        if (splitAt === -1) {
          break; // wait for complete headers
        }
        const headerBlock = buffer.subarray(0, splitAt).toString('ascii');
        const match = headerBlock.match(/content-length\s*:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.subarray(splitAt + sepLen);
          continue;
        }
        const contentLength = parseInt(match[1], 10);
        const bodyStart = splitAt + sepLen;
        if (buffer.length < bodyStart + contentLength) {
          break; // wait for complete body
        }
        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        dispatchRawJson(bodyText);
        continue;
      }

      // Standard MCP stdio: newline-delimited JSON
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        break; // wait for newline
      }
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (line) {
        dispatchRawJson(line);
      }
    }
  };

  process.stdin.on('data', (chunk) => {
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buffer = Buffer.concat([buffer, chunkBuf]);
    drainBuffer();
  });

  process.stdin.on('end', () => {
    // Handle a trailing NDJSON message without trailing newline
    const remaining = buffer.toString('utf8').trim();
    if (remaining && remaining.startsWith('{')) {
      buffer = Buffer.alloc(0);
      dispatchRawJson(remaining);
    }
    setTimeout(() => process.exit(0), 50).unref();
  });

  process.stdin.on('error', (err) => {
    logErr(`stdin error: ${err.message}`);
  });

  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
}

// Run when executed directly as CLI / MCP stdio entrypoint (UTF-8 & Windows case-safe)
const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase();

if (isMain) {
  startStdioServer();
}
