import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AgyCliExecutor,
  HybridExecutor,
  MockExecutor,
  buildCleanEnv,
  createExecutor,
  detectWindowsSystemProxy,
  parseProxyServer,
  parseStreamJsonEvent,
  validateWorkspacePath,
} from '../executor/index.mjs';
import {
  buildAgentApiSendArgs,
  formatPendingQuestionForMuse,
  parseTranscriptReply,
  readConversationTranscript,
  resolveProjectIdForCwd,
} from '../plugin/sidecars/desktop_relay/transcript-reader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const MCP_SCRIPT = path.join(PROJECT_ROOT, 'mcp', 'mcp-stdio.mjs');
const PLUGIN_SRC_DIR = path.join(PROJECT_ROOT, 'plugin');
const PLUGIN_INSTALLED_DIR = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'muse-bridge',
);

test('validateWorkspacePath enforces case-insensitive Windows boundaries and blocks traversal/prefix attacks', () => {
  const allowed = ['c:\\Users\\DemoUser\\Downloads'];

  const exact = validateWorkspacePath('C:\\Users\\DemoUser\\Downloads', allowed);
  assert.equal(exact.ok, true);
  assert.ok(exact.resolvedPath);

  const nested = validateWorkspacePath(
    'c:/Users/DemoUser/Downloads/antigravity-muse-bridge',
    allowed,
  );
  assert.equal(nested.ok, true);

  // Prefix attack: DownloadsEvil starts with Downloads string, MUST fail
  const prefixAttack = validateWorkspacePath(
    'C:\\Users\\DemoUser\\DownloadsEvil',
    allowed,
  );
  assert.equal(prefixAttack.ok, false);

  // Parent directory traversal MUST fail
  const traversal = validateWorkspacePath(
    'C:\\Users\\DemoUser\\Downloads\\..\\Desktop',
    allowed,
  );
  assert.equal(traversal.ok, false);

  // Null byte and device path prefix MUST fail
  assert.equal(validateWorkspacePath('C:\\Users\\DemoUser\\Downloads\0foo', allowed).ok, false);
  assert.equal(validateWorkspacePath('\\\\?\\C:\\Users\\DemoUser\\Downloads', allowed).ok, false);

  // Empty allowlist MUST fail
  assert.equal(validateWorkspacePath('C:\\Users\\DemoUser\\Downloads', []).ok, false);
});

test('buildCleanEnv strips ANTIGRAVITY_* and AGY_* while keeping standard environment variables', () => {
  const cleaned = buildCleanEnv(
    {
      PATH: 'C:\\Windows\\System32',
      ANTIGRAVITY_LS_ADDRESS: 'localhost:5979',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-token',
      AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP: '1',
      CUSTOM_VAR: 'keep-me',
    },
    { detectProxy: false },
  );
  assert.equal(cleaned.PATH, 'C:\\Windows\\System32');
  assert.equal(cleaned.CUSTOM_VAR, 'keep-me');
  assert.equal(cleaned.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(cleaned.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(cleaned.AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP, undefined);
  assert.equal(cleaned.HTTP_PROXY, undefined);
  assert.equal(cleaned.HTTPS_PROXY, undefined);
});

test('parseProxyServer handles simple host:port, schemed URLs, and per-protocol Windows strings', () => {
  assert.deepEqual(parseProxyServer('127.0.0.1:7890'), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7890',
  });
  assert.deepEqual(parseProxyServer('http://127.0.0.1:7890'), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7890',
  });
  assert.deepEqual(parseProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891;ftp=127.0.0.1:7892'), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7891',
  });
  assert.deepEqual(parseProxyServer('https=127.0.0.1:8888'), {
    httpProxy: 'http://127.0.0.1:8888',
    httpsProxy: 'http://127.0.0.1:8888',
  });
  assert.deepEqual(parseProxyServer('socks=127.0.0.1:7891'), {
    httpProxy: 'socks5://127.0.0.1:7891',
    httpsProxy: 'socks5://127.0.0.1:7891',
  });
  assert.equal(parseProxyServer(''), null);
  assert.equal(parseProxyServer('   '), null);
});

test('buildCleanEnv injects Windows system proxy only when unset and enforces loopback NO_PROXY', () => {
  // 1. Injects detected proxy when no proxy env var is set
  const injected = buildCleanEnv(
    { PATH: 'C:\\Windows\\System32' },
    { systemProxy: { httpProxy: 'http://127.0.0.1:7890', httpsProxy: 'http://127.0.0.1:7890' } },
  );
  assert.equal(injected.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(injected.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(injected.NO_PROXY, '127.0.0.1,localhost');
  assert.equal(injected.no_proxy, '127.0.0.1,localhost');

  // 2. Does NOT overwrite existing explicit proxy env vars, and merges NO_PROXY cleanly
  const preserved = buildCleanEnv(
    {
      HTTPS_PROXY: 'http://10.0.0.2:8080',
      NO_PROXY: 'corp.internal,localhost',
    },
    { systemProxy: { httpProxy: 'http://127.0.0.1:7890', httpsProxy: 'http://127.0.0.1:7890' } },
  );
  assert.equal(preserved.HTTPS_PROXY, 'http://10.0.0.2:8080');
  assert.equal(preserved.HTTP_PROXY, undefined);
  assert.equal(preserved.NO_PROXY, 'corp.internal,localhost,127.0.0.1');
  assert.equal(preserved.no_proxy, 'corp.internal,localhost,127.0.0.1');

  // 3. Respects lowercase http_proxy as explicit proxy
  const preservedLower = buildCleanEnv(
    { http_proxy: 'http://10.0.0.3:3128' },
    { systemProxy: { httpProxy: 'http://127.0.0.1:7890', httpsProxy: 'http://127.0.0.1:7890' } },
  );
  assert.equal(preservedLower.http_proxy, 'http://10.0.0.3:3128');
  assert.equal(preservedLower.HTTP_PROXY, undefined);
  assert.equal(preservedLower.HTTPS_PROXY, undefined);
  assert.match(preservedLower.NO_PROXY, /127\.0\.0\.1/);
  assert.match(preservedLower.no_proxy, /localhost/);

  // 4. Safe live Windows registry check (never throws; if enabled, returns valid normalized URLs)
  const liveProxy = detectWindowsSystemProxy();
  if (liveProxy) {
    assert.match(liveProxy.httpProxy || '', /^[a-z0-9+.-]+:\/\//i);
    assert.match(liveProxy.httpsProxy || '', /^[a-z0-9+.-]+:\/\//i);
  }
});

test('parseStreamJsonEvent extracts conversationId, tool progress, deltas, and final result', () => {
  const initEvt = parseStreamJsonEvent(
    JSON.stringify({ type: 'init', conversationId: 'conv-12345678' }),
  );
  assert.equal(initEvt.conversationId, 'conv-12345678');
  assert.equal(initEvt.progress.type, 'init');

  const toolEvt = parseStreamJsonEvent(
    JSON.stringify({ type: 'tool_use', name: 'run_command' }),
  );
  assert.equal(toolEvt.progress.type, 'tool');
  assert.match(toolEvt.progress.summary, /run_command/);

  const deltaEvt = parseStreamJsonEvent(
    JSON.stringify({ type: 'content_block_delta', delta: { text: 'Hello ' } }),
  );
  assert.equal(deltaEvt.deltaText, 'Hello ');

  const resultEvt = parseStreamJsonEvent(
    JSON.stringify({
      type: 'result',
      conversation_id: 'conv-12345678',
      result: 'Final verified answer',
    }),
  );
  assert.equal(resultEvt.finalText, 'Final verified answer');
  assert.equal(resultEvt.conversationId, 'conv-12345678');

  // Tolerates non-JSON lines cleanly
  assert.equal(parseStreamJsonEvent('plain log line'), null);
});

test('parseStreamJsonEvent accurately parses real agy.exe v1.5.22 nested NDJSON events without duplicating output', () => {
  const realLines = [
    JSON.stringify({
      event: 'init',
      conversation_id: '0be2385f-b1b7-4a21-ba96-5d68fcbb5237',
      init: {
        cwd: 'C:\\Users\\DemoUser\\Downloads',
        tools: ['view_file', 'run_command'],
        permission_mode: 'request-review',
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: '0be2385f-b1b7-4a21-ba96-5d68fcbb5237',
        step_index: 0,
        state: 'DONE',
        step_type: 'user_input',
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: '0be2385f-b1b7-4a21-ba96-5d68fcbb5237',
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'agent_response',
        text_delta: '联调',
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: '0be2385f-b1b7-4a21-ba96-5d68fcbb5237',
        step_index: 1,
        state: 'DONE',
        step_type: 'agent_response',
        text_delta: '成功\n',
        duration_seconds: 2.6,
      },
    }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: '0be2385f-b1b7-4a21-ba96-5d68fcbb5237',
        status: 'SUCCESS',
        response: '联调成功\n',
        duration_seconds: 3.5,
        num_turns: 1,
      },
    }),
  ];

  let conversationId = null;
  let streamedDeltaText = '';
  let finalResultText = '';
  const progressList = [];

  for (const line of realLines) {
    const evt = parseStreamJsonEvent(line);
    assert.ok(evt);
    if (evt.conversationId) conversationId = evt.conversationId;
    if (evt.deltaText) streamedDeltaText += evt.deltaText;
    if (evt.finalText) finalResultText = evt.finalText;
    if (evt.progress) progressList.push(evt.progress);
  }

  assert.equal(conversationId, '0be2385f-b1b7-4a21-ba96-5d68fcbb5237');
  assert.equal(streamedDeltaText, '联调成功\n');
  assert.equal(finalResultText, '联调成功\n');
  // Precedence picks finalResultText without duplicating streamedDeltaText
  const finalOutput = (finalResultText || streamedDeltaText).trim();
  assert.equal(finalOutput, '联调成功');
  assert.ok(progressList.some((p) => p.type === 'init'));
  assert.ok(progressList.some((p) => p.type === 'output'));

  // Non-SUCCESS result status surfaces errorText
  const errEvt = parseStreamJsonEvent(
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: '0be2385f-b1b7-4a21-ba96-5d68fcbb5237',
        status: 'FAILED',
        error: 'quota exceeded',
      },
    }),
  );
  assert.equal(errEvt.errorText, 'quota exceeded');
  assert.equal(errEvt.progress.type, 'warning');

  // Empty response with denied_actions surfaces clear permission denial error
  const deniedEvt = parseStreamJsonEvent(
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: '0be2385f-b1b7-4a21-ba96-5d68fcbb5237',
        status: 'SUCCESS',
        response: '',
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
      },
    }),
  );
  assert.match(deniedEvt.errorText, /Bash/);
  assert.equal(deniedEvt.progress.type, 'warning');
});

test('AgyCliExecutor._buildArgs enforces headless permission flags while keeping plan mode strictly read-only', () => {
  const defaultExec = new AgyCliExecutor({ agyMode: 'accept-edits' });
  const baseArgs = defaultExec._buildArgs({
    prompt: 'hello',
    cwd: 'c:\\Users\\DemoUser\\Downloads',
    timeoutMs: 60000,
  });
  assert.ok(baseArgs.includes('--mode'));
  assert.equal(baseArgs[baseArgs.indexOf('--mode') + 1], 'accept-edits');
  assert.equal(baseArgs.includes('--dangerously-skip-permissions'), false);

  // agySkipPermissions: true enables --dangerously-skip-permissions for accept-edits
  const skipExec = new AgyCliExecutor({ agyMode: 'accept-edits', agySkipPermissions: true });
  const skipArgs = skipExec._buildArgs({
    prompt: 'list dirs',
    cwd: 'c:\\Users\\DemoUser\\Downloads',
    timeoutMs: 60000,
  });
  assert.equal(skipArgs.includes('--dangerously-skip-permissions'), true);

  // plan mode MUST NEVER include --dangerously-skip-permissions even when agySkipPermissions is true
  const planArgs = skipExec._buildArgs({
    prompt: 'plan only',
    cwd: 'c:\\Users\\DemoUser\\Downloads',
    mode: 'plan',
    skipPermissions: true,
    timeoutMs: 60000,
  });
  assert.equal(planArgs[planArgs.indexOf('--mode') + 1], 'plan');
  assert.equal(planArgs.includes('--dangerously-skip-permissions'), false);

  // auto mode automatically enables --dangerously-skip-permissions (Windows sandbox fallback fix)
  const autoArgs = defaultExec._buildArgs({
    prompt: 'list dirs',
    cwd: 'c:\\Users\\DemoUser\\Downloads',
    mode: 'auto',
    timeoutMs: 60000,
  });
  assert.equal(autoArgs.includes('--dangerously-skip-permissions'), true);

  // auto mode with explicit skipPermissions: false respects opt-out
  const autoOptOutArgs = defaultExec._buildArgs({
    prompt: 'list dirs',
    cwd: 'c:\\Users\\DemoUser\\Downloads',
    mode: 'auto',
    skipPermissions: false,
    timeoutMs: 60000,
  });
  assert.equal(autoOptOutArgs[autoOptOutArgs.indexOf('--mode') + 1], 'auto');
  assert.equal(autoOptOutArgs.includes('--dangerously-skip-permissions'), false);
});

test('MockExecutor supports health, completion with progress, abort, timeout, auth_required, and workspace checks', async () => {
  const exec = createExecutor({
    type: 'mock',
    delayMs: 80,
    progressTicks: 2,
    defaultCwd: 'c:\\Users\\DemoUser\\Downloads',
    allowedWorkspaces: ['c:\\Users\\DemoUser\\Downloads'],
  });
  assert.ok(exec instanceof MockExecutor);

  const health = await exec.checkHealth();
  assert.equal(health.ok, true);
  assert.equal(health.installed, true);
  assert.equal(health.authenticated, true);

  // Normal completion + progress
  const progressEvents = [];
  const task1 = exec.startTask({
    prompt: 'Summarize README',
    onProgress: (e) => progressEvents.push(e),
  });
  const res1 = await task1.promise;
  assert.equal(res1.ok, true);
  assert.equal(res1.status, 'completed');
  assert.ok(res1.conversationId);
  assert.match(res1.output, /Summarize README/);
  assert.ok(progressEvents.length >= 3);

  // Abort mid-flight
  const slowExec = createExecutor({
    type: 'mock',
    delayMs: 500,
    defaultCwd: 'c:\\Users\\DemoUser\\Downloads',
    allowedWorkspaces: ['c:\\Users\\DemoUser\\Downloads'],
  });
  const task2 = slowExec.startTask({ prompt: 'Long task' });
  const aborted = slowExec.abortTask(task2.taskId);
  assert.equal(aborted, true);
  const res2 = await task2.promise;
  assert.equal(res2.ok, false);
  assert.equal(res2.status, 'aborted');

  // Timeout
  const task3 = slowExec.startTask({ prompt: 'Timeout task', timeoutMs: 40 });
  const res3 = await task3.promise;
  assert.equal(res3.ok, false);
  assert.equal(res3.status, 'timeout');

  // Auth required
  const unauthExec = createExecutor({
    type: 'mock',
    simulateAuthRequired: true,
    delayMs: 20,
    defaultCwd: 'c:\\Users\\DemoUser\\Downloads',
    allowedWorkspaces: ['c:\\Users\\DemoUser\\Downloads'],
  });
  const unauthHealth = await unauthExec.checkHealth();
  assert.equal(unauthHealth.ok, false);
  assert.equal(unauthHealth.authenticated, false);
  const res4 = await unauthExec.startTask({ prompt: 'Run test' }).promise;
  assert.equal(res4.status, 'auth_required');

  // Workspace violation rejected before run
  const res5 = await exec.startTask({
    prompt: 'Escape',
    cwd: 'C:\\Windows\\System32',
  }).promise;
  assert.equal(res5.ok, false);
  assert.equal(res5.status, 'error');
});

test('AgyCliExecutor.checkHealth() verifies installed agy.exe or reports uninstalled cleanly in CI', async () => {
  const exec = createExecutor({ type: 'agy-cli' });
  assert.ok(exec instanceof AgyCliExecutor);

  const health = await exec.checkHealth();
  assert.equal(typeof health.installed, 'boolean');
  assert.equal(typeof health.authenticated, 'boolean');
  assert.ok(health.message && health.message.length > 0);

  if (!health.installed) {
    assert.equal(health.ok, false);
    assert.equal(health.authenticated, false);
  } else {
    assert.ok(health.version && /^\d+\.\d+/.test(health.version), `unexpected version: ${health.version}`);
    if (!health.authenticated) {
      assert.equal(health.ok, false);
      assert.match(health.message, /agy\.exe/);
    } else {
      assert.equal(health.ok, true);
    }
  }
});

/**
 * Helper to start a mock Bridge Daemon HTTP server for MCP stdio testing.
 */
function startMockDaemonServer(initialToken) {
  let expectedToken = initialToken;
  const recordedRequests = [];
  let currentConfig = {
    boundSideChat: 'AGY-Bridge',
    strictSideChat: true,
    forward: { maxRounds: 5 },
    reverse: { executorBackend: 'auto', agyMode: 'auto', allowMuseModeOverride: false },
  };

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }

    let rawBody = '';
    req.on('data', (c) => {
      rawBody += c;
    });
    req.on('end', () => {
      const body = rawBody ? JSON.parse(rawBody) : null;
      const url = new URL(req.url, 'http://127.0.0.1');
      recordedRequests.push({ method: req.method, path: url.pathname, search: url.search, body });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.method === 'GET' && url.pathname === '/api/v1/status') {
        res.end(
          JSON.stringify({
            ok: true,
            lockState: 'IDLE',
            killSwitch: false,
            activeBackend: 'desktop',
            desktopRelay: { connected: true, hasAgentApi: true },
            config: currentConfig,
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/telemetry') {
        res.end(
          JSON.stringify({
            ok: true,
            kpis: { totalForwardRounds: 2, totalReverseTasks: 1, successRate: 100 },
            daily7d: [{ date: '2026-12-02', forward: 2, reverse: 1, errors: 0 }],
            timeline: [],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/logs') {
        res.end(
          JSON.stringify({
            ok: true,
            logs: [{ ts: '2026-12-02T14:00:00Z', level: 'info', category: 'system', message: 'ready' }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/config') {
        res.end(JSON.stringify(currentConfig));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/api/v1/config') {
        currentConfig = {
          ...currentConfig,
          ...body,
          reverse: { ...currentConfig.reverse, ...(body?.reverse || {}) },
        };
        res.end(JSON.stringify({ ok: true, config: currentConfig }));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/api/v1/selectors') {
        res.end(JSON.stringify({ ok: true, selectors: body || {} }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/forward/inspect-dom') {
        res.end(JSON.stringify({ ok: true, snapshot: { inputs: 1 }, suggestedSelectors: { input: 'textarea' } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/forward/start-picker') {
        res.end(JSON.stringify({ ok: true, started: true }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/forward/send') {
        res.end(
          JSON.stringify({
            ok: true,
            sessionId: body.sessionId || 'sess-1',
            taskId: 'task-1',
            round: 1,
            maxRounds: body.maxRounds || 5,
            status: body.waitForReply ? 'completed' : 'sent',
            ...(body.waitForReply ? { reply: { done: true, content: 'Muse says hi [AGY-DONE]' } } : {}),
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/forward/wait') {
        res.end(
          JSON.stringify({
            ok: true,
            taskId: body.taskId,
            done: true,
            reason: 'sentinel',
            content: 'Waited reply',
            codeBlocks: [],
            quickReplies: [],
            elapsedMs: 120,
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/forward/history') {
        res.end(JSON.stringify({ ok: true, messages: [{ role: 'assistant', text: 'hello' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/forward/sessions') {
        res.end(JSON.stringify({ ok: true, sessions: [{ sessionId: 'sess-1', round: 1, maxRounds: 5 }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/forward/sessions/sess-1/close') {
        res.end(JSON.stringify({ ok: true, sessionId: 'sess-1', status: 'closed' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/reverse/dispatch') {
        res.end(JSON.stringify({ ok: true, taskId: 'rev-1', status: 'running' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/control/abort') {
        res.end(JSON.stringify({ ok: true, aborted: true, killSwitch: Boolean(body?.enableKillSwitch) }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/control/kill-switch') {
        res.end(JSON.stringify({ ok: true, killSwitch: Boolean(body?.enabled), lockState: 'IDLE' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/control/reset') {
        res.end(JSON.stringify({ ok: true, lockState: 'IDLE', killSwitch: false }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/control/clear-context') {
        res.end(JSON.stringify({ ok: true, closedForward: 1, message: 'cleared' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/control/new-conversation') {
        res.end(
          JSON.stringify({
            ok: true,
            closedForward: 0,
            conversationId: 'desk-fresh-001',
            title: '[Muse] 新对话',
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/control/check-update') {
        res.end(
          JSON.stringify({
            ok: true,
            update: {
              status: 'available',
              currentVersion: '3.3.1',
              latestVersion: '3.3.2',
              hasUpdate: true,
            },
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/control/apply-update') {
        res.end(
          JSON.stringify({
            ok: true,
            started: true,
            targetVersion: '3.3.2',
            restartAntigravity: Boolean(body?.restartAntigravity),
          }),
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        recordedRequests,
        setToken(newToken) {
          expectedToken = newToken;
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function createStdioRpcClient(child, framing = 'ndjson') {
  let buf = Buffer.alloc(0);
  const pending = new Map();

  const onMessage = (msg) => {
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  };

  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length > 0) {
      if (framing === 'content-length') {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) break;
        const header = buf.subarray(0, idx).toString('ascii');
        const m = header.match(/Content-Length:\s*(\d+)/i);
        if (!m) break;
        const len = parseInt(m[1], 10);
        if (buf.length < idx + 4 + len) break;
        const body = buf.subarray(idx + 4, idx + 4 + len).toString('utf8');
        buf = buf.subarray(idx + 4 + len);
        onMessage(JSON.parse(body));
      } else {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) break;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        buf = buf.subarray(nl + 1);
        if (line) onMessage(JSON.parse(line));
      }
    }
  });

  let nextId = 1;
  return {
    request(method, params = {}) {
      const id = nextId++;
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout for ${method}`));
        }, 5000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        if (framing === 'content-length') {
          child.stdin.write(
            `Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`,
          );
        } else {
          child.stdin.write(`${payload}\n`);
        }
      });
    },
    notify(method, params = {}) {
      const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
      if (framing === 'content-length') {
        child.stdin.write(
          `Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`,
        );
      } else {
        child.stdin.write(`${payload}\n`);
      }
    },
  };
}

test('mcp/mcp-stdio.mjs v2.0 handles SEP-1865 resources, entrypoints, card tools, 7 app-only tools, and 401 token reload', async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mcp-test-'));
  const tokenPath = path.join(tempHome, 'token');
  fs.writeFileSync(tokenPath, 'token-initial-abc123', 'utf8');

  const daemon = await startMockDaemonServer('token-initial-abc123');
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    env: {
      ...process.env,
      MUSE_BRIDGE_URL: daemon.url,
      MUSE_BRIDGE_HOME: tempHome,
      MUSE_BRIDGE_TOKEN: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    const rpc = createStdioRpcClient(child, 'ndjson');

    const initRes = await rpc.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '2.0.0' },
    });
    assert.equal(initRes.result.serverInfo.name, 'muse-bridge');
    assert.equal(initRes.result.serverInfo.version, '2.0.0');
    assert.ok(initRes.result.capabilities.tools);
    assert.ok(initRes.result.capabilities.resources);

    rpc.notify('notifications/initialized');

    const pingRes = await rpc.request('ping');
    assert.deepEqual(pingRes.result, {});

    // Verify resources/list and resources/read return real built ui/dist/*.html
    const resList = await rpc.request('resources/list');
    const uris = resList.result.resources.map((r) => r.uri).sort();
    assert.deepEqual(uris, [
      'ui://muse-bridge/card.html',
      'ui://muse-bridge/dashboard.html',
      'ui://muse-bridge/sidebar.html',
    ]);
    for (const r of resList.result.resources) {
      assert.equal(r.mimeType, 'text/html;profile=mcp-app');
      assert.equal(r._meta?.ui?.prefersBorder, false);
    }

    for (const [uri, distFile] of [
      ['ui://muse-bridge/sidebar.html', 'sidebar.html'],
      ['ui://muse-bridge/dashboard.html', 'dashboard.html'],
      ['ui://muse-bridge/card.html', 'card.html'],
    ]) {
      const readRes = await rpc.request('resources/read', { uri });
      assert.equal(readRes.result.contents.length, 1);
      const item = readRes.result.contents[0];
      assert.equal(item.uri, uri);
      assert.equal(item.mimeType, 'text/html;profile=mcp-app');
      assert.equal(item._meta?.ui?.prefersBorder, false);
      const diskHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'ui', 'dist', distFile), 'utf8');
      assert.equal(item.text, diskHtml);
    }

    const listRes = await rpc.request('tools/list');
    const toolsByName = new Map(listRes.result.tools.map((t) => [t.name, t]));
    assert.deepEqual(Array.from(toolsByName.keys()).sort(), [
      'muse_abort',
      'muse_app_config',
      'muse_app_control',
      'muse_app_inspect_dom',
      'muse_app_logs',
      'muse_app_reverse',
      'muse_app_send',
      'muse_app_snapshot',
      'muse_ask',
      'muse_dashboard',
      'muse_get_history',
      'muse_inspect_dom',
      'muse_loop_state',
      'muse_reset',
      'muse_send_task',
      'muse_sidebar',
      'muse_status',
      'muse_wait_response',
    ]);

    // Entrypoint metadata verification
    assert.equal(toolsByName.get('muse_sidebar')._meta.ui.resourceUri, 'ui://muse-bridge/sidebar.html');
    assert.deepEqual(toolsByName.get('muse_sidebar')._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title: 'Muse 协同' },
    ]);
    assert.equal(toolsByName.get('muse_dashboard')._meta.ui.resourceUri, 'ui://muse-bridge/dashboard.html');
    assert.deepEqual(toolsByName.get('muse_dashboard')._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'global', title: 'Muse 协同大盘' },
    ]);

    for (const cardTool of ['muse_ask', 'muse_send_task', 'muse_wait_response']) {
      assert.equal(toolsByName.get(cardTool)._meta.ui.resourceUri, 'ui://muse-bridge/card.html');
    }

    const appOnlyTools = [
      'muse_app_snapshot',
      'muse_app_logs',
      'muse_app_send',
      'muse_app_reverse',
      'muse_app_control',
      'muse_app_config',
      'muse_app_inspect_dom',
    ];
    for (const appTool of appOnlyTools) {
      assert.deepEqual(toolsByName.get(appTool)._meta?.ui?.visibility, ['app']);
    }

    // Entrypoint tools launched with {}
    const sidebarCall = await rpc.request('tools/call', { name: 'muse_sidebar', arguments: {} });
    assert.equal(sidebarCall.result.isError, undefined);
    assert.equal(sidebarCall.result.structuredContent.ok, true);
    assert.equal(sidebarCall.result.structuredContent.status.activeBackend, 'desktop');
    assert.equal(sidebarCall.result.structuredContent.history.length, 1);

    const dashCall = await rpc.request('tools/call', { name: 'muse_dashboard', arguments: {} });
    assert.equal(dashCall.result.isError, undefined);
    assert.equal(dashCall.result.structuredContent.telemetry.kpis.totalForwardRounds, 2);

    // Call each standard tool end-to-end (including structuredContent on card tools)
    const statusCall = await rpc.request('tools/call', { name: 'muse_status', arguments: {} });
    assert.equal(statusCall.result.isError, undefined);
    assert.equal(JSON.parse(statusCall.result.content[0].text).lockState, 'IDLE');

    const askCall = await rpc.request('tools/call', {
      name: 'muse_ask',
      arguments: { prompt: 'Write a helper', maxRounds: 3 },
    });
    const askData = JSON.parse(askCall.result.content[0].text);
    assert.equal(askData.status, 'completed');
    assert.match(askData.reply.content, /AGY-DONE/);
    assert.equal(askCall.result.structuredContent.taskId, 'task-1');

    const sendCall = await rpc.request('tools/call', {
      name: 'muse_send_task',
      arguments: { prompt: 'Async step' },
    });
    assert.equal(JSON.parse(sendCall.result.content[0].text).status, 'sent');
    assert.equal(sendCall.result.structuredContent.status, 'sent');

    const waitCall = await rpc.request('tools/call', {
      name: 'muse_wait_response',
      arguments: { taskId: 'task-1' },
    });
    assert.equal(JSON.parse(waitCall.result.content[0].text).done, true);
    assert.equal(waitCall.result.structuredContent.done, true);

    const histCall = await rpc.request('tools/call', {
      name: 'muse_get_history',
      arguments: { limit: 5 },
    });
    assert.equal(JSON.parse(histCall.result.content[0].text).messages.length, 1);

    const domCall = await rpc.request('tools/call', { name: 'muse_inspect_dom', arguments: {} });
    assert.equal(JSON.parse(domCall.result.content[0].text).suggestedSelectors.input, 'textarea');

    const loopCall = await rpc.request('tools/call', {
      name: 'muse_loop_state',
      arguments: { closeSessionId: 'sess-1' },
    });
    assert.equal(JSON.parse(loopCall.result.content[0].text).status, 'closed');

    const abortCall = await rpc.request('tools/call', {
      name: 'muse_abort',
      arguments: { enableKillSwitch: true, reason: 'test' },
    });
    assert.equal(JSON.parse(abortCall.result.content[0].text).killSwitch, true);

    const resetCall = await rpc.request('tools/call', { name: 'muse_reset', arguments: {} });
    assert.equal(JSON.parse(resetCall.result.content[0].text).lockState, 'IDLE');

    // Call all 7 app-only tools
    const appSnap = await rpc.request('tools/call', { name: 'muse_app_snapshot', arguments: {} });
    assert.equal(appSnap.result.structuredContent.ok, true);
    assert.equal(appSnap.result.structuredContent.telemetry.daily7d.length, 1);

    const appLogs = await rpc.request('tools/call', { name: 'muse_app_logs', arguments: { limit: 50 } });
    assert.equal(appLogs.result.structuredContent.logs.length, 1);

    const appSend = await rpc.request('tools/call', {
      name: 'muse_app_send',
      arguments: { prompt: 'Hello from UI', waitForReply: false },
    });
    assert.equal(appSend.result.structuredContent.status, 'sent');

    const appRev = await rpc.request('tools/call', {
      name: 'muse_app_reverse',
      arguments: { prompt: 'Check tests', mode: 'plan', newConversation: true },
    });
    assert.equal(appRev.result.structuredContent.taskId, 'rev-1');

    const appKillOn = await rpc.request('tools/call', {
      name: 'muse_app_control',
      arguments: { action: 'kill_on' },
    });
    assert.equal(appKillOn.result.structuredContent.killSwitch, true);

    const appKillOff = await rpc.request('tools/call', {
      name: 'muse_app_control',
      arguments: { action: 'kill_off' },
    });
    assert.equal(appKillOff.result.structuredContent.killSwitch, false);

    const appClearCtx = await rpc.request('tools/call', {
      name: 'muse_app_control',
      arguments: { action: 'clear_context' },
    });
    assert.equal(appClearCtx.result.structuredContent.ok, true);
    assert.equal(appClearCtx.result.structuredContent.closedForward, 1);

    const appNewConv = await rpc.request('tools/call', {
      name: 'muse_app_control',
      arguments: { action: 'new_conversation' },
    });
    assert.equal(appNewConv.result.structuredContent.ok, true);
    assert.equal(appNewConv.result.structuredContent.conversationId, 'desk-fresh-001');

    const appCheckUpd = await rpc.request('tools/call', {
      name: 'muse_app_control',
      arguments: { action: 'check_update', force: true },
    });
    assert.equal(appCheckUpd.result.structuredContent.ok, true);
    assert.equal(appCheckUpd.result.structuredContent.update.latestVersion, '3.3.2');

    const appApplyUpd = await rpc.request('tools/call', {
      name: 'muse_app_control',
      arguments: { action: 'apply_update', restartAntigravity: true },
    });
    assert.equal(appApplyUpd.result.structuredContent.ok, true);
    assert.equal(appApplyUpd.result.structuredContent.started, true);
    assert.equal(appApplyUpd.result.structuredContent.restartAntigravity, true);

    const appCfgGet = await rpc.request('tools/call', { name: 'muse_app_config', arguments: {} });
    assert.equal(appCfgGet.result.structuredContent.ok, true);
    assert.equal(appCfgGet.result.structuredContent.config.boundSideChat, 'AGY-Bridge');

    const appCfgPut = await rpc.request('tools/call', {
      name: 'muse_app_config',
      arguments: { patch: { reverse: { executorBackend: 'agy-cli' } } },
    });
    assert.equal(appCfgPut.result.structuredContent.config.reverse.executorBackend, 'agy-cli');

    const appDomInspect = await rpc.request('tools/call', {
      name: 'muse_app_inspect_dom',
      arguments: { action: 'inspect' },
    });
    assert.equal(appDomInspect.result.structuredContent.suggestedSelectors.input, 'textarea');

    const appDomPicker = await rpc.request('tools/call', {
      name: 'muse_app_inspect_dom',
      arguments: { action: 'picker' },
    });
    assert.equal(appDomPicker.result.structuredContent.started, true);

    const appDomSave = await rpc.request('tools/call', {
      name: 'muse_app_inspect_dom',
      arguments: { action: 'save', selectors: { input: '#chat-input' } },
    });
    assert.equal(appDomSave.result.structuredContent.selectors.input, '#chat-input');

    // Token rotation + automatic 401 reload recovery
    daemon.setToken('token-rotated-xyz789');
    fs.writeFileSync(tokenPath, 'token-rotated-xyz789', 'utf8');
    const afterRotate = await rpc.request('tools/call', { name: 'muse_status', arguments: {} });
    assert.equal(afterRotate.result.isError, undefined);
    assert.equal(JSON.parse(afterRotate.result.content[0].text).ok, true);
  } finally {
    child.stdin.end();
    child.kill();
    await daemon.close();
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('mcp/mcp-stdio.mjs supports Content-Length framing and graceful offline snapshot + error', async () => {
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    env: {
      ...process.env,
      MUSE_BRIDGE_URL: 'http://127.0.0.1:1', // guaranteed unreachable
      MUSE_BRIDGE_TOKEN: 'dummy',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    const rpc = createStdioRpcClient(child, 'content-length');
    const initRes = await rpc.request('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(initRes.result.serverInfo.name, 'muse-bridge');

    const offlineRes = await rpc.request('tools/call', { name: 'muse_status', arguments: {} });
    assert.equal(offlineRes.result.isError, true);
    assert.match(offlineRes.result.content[0].text, /无法连接到本地 Muse Bridge Daemon/);

    // Entrypoint & app snapshot report daemonOffline gracefully without crashing host UI
    const offlineSidebar = await rpc.request('tools/call', { name: 'muse_sidebar', arguments: {} });
    assert.equal(offlineSidebar.result.isError, undefined);
    assert.equal(offlineSidebar.result.structuredContent.ok, false);
    assert.equal(offlineSidebar.result.structuredContent.daemonOffline, true);
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test('transcript-reader.mjs extracts tool steps, resolves truncated_fields via transcript_full.jsonl, and matches cwd projectId', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-transcript-test-'));
  try {
    // 1. parseTranscriptReply + truncated_fields fallback
    const compactLines = [
      JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'hi' }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'read_file' }, { name: 'run_command' }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'truncated preview...',
        truncated_fields: ['content'],
      }),
    ];
    const fullLines = [
      compactLines[0],
      compactLines[1],
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'FULL VERIFIED REPLY FROM TRANSCRIPT_FULL',
      }),
    ];

    const parsed = parseTranscriptReply(compactLines, fullLines);
    assert.equal(parsed.usedFullTranscript, true);
    assert.equal(parsed.replyText, 'FULL VERIFIED REPLY FROM TRANSCRIPT_FULL');
    assert.equal(parsed.replyStepIndex, 2);
    assert.equal(parsed.toolSteps.length, 1);
    assert.match(parsed.lastProgressSummary, /read_file, run_command/);

    // Respects afterStepIndex filter
    const filtered = parseTranscriptReply(compactLines, fullLines, { afterStepIndex: 2 });
    assert.equal(filtered.replyText, '');
    assert.equal(filtered.toolSteps.length, 0);

    // 2. readConversationTranscript on disk
    const convId = 'conv-abc-123';
    const logsDir = path.join(tempRoot, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), compactLines.join('\n'), 'utf8');
    fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), fullLines.join('\n'), 'utf8');

    const onDisk = readConversationTranscript(tempRoot, convId);
    assert.equal(onDisk.exists, true);
    assert.equal(onDisk.usedFullTranscript, true);
    assert.equal(onDisk.replyText, 'FULL VERIFIED REPLY FROM TRANSCRIPT_FULL');

    // 3. resolveProjectIdForCwd picks deepest case-insensitive matching workspace root
    const projectsDir = path.join(tempRoot, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectsDir, 'p1.json'),
      JSON.stringify({
        id: 'proj-downloads',
        projectResources: { resources: [{ folderUri: 'file:///C:/Users/DemoUser/Downloads' }] },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(projectsDir, 'p2.json'),
      JSON.stringify({
        id: 'proj-bridge',
        projectResources: {
          resources: [{ folderUri: 'file:///C:/Users/DemoUser/Downloads/antigravity-muse-bridge' }],
        },
      }),
      'utf8',
    );

    assert.equal(
      resolveProjectIdForCwd('c:\\users\\demouser\\downloads\\antigravity-muse-bridge\\src', projectsDir, 'fallback'),
      'proj-bridge',
    );
    assert.equal(
      resolveProjectIdForCwd('C:\\Users\\DemoUser\\Downloads', projectsDir, 'fallback'),
      'proj-downloads',
    );
    assert.equal(
      resolveProjectIdForCwd('D:\\Other\\Repo', projectsDir, 'fallback'),
      'fallback',
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('buildAgentApiSendArgs builds two-step --as-user args and fallback cleanly, and relay.mjs wires two-step flow', () => {
  assert.deepEqual(
    buildAgentApiSendArgs('conv-123', 'hello world', { asUser: true, model: 'pro' }),
    ['agentapi', 'send-message', '--as-user', '--model=pro', 'conv-123', 'hello world'],
  );
  assert.deepEqual(
    buildAgentApiSendArgs('conv-123', 'hello world', { asUser: true, model: '' }),
    ['agentapi', 'send-message', '--as-user', 'conv-123', 'hello world'],
  );
  assert.deepEqual(
    buildAgentApiSendArgs('conv-123', 'hello world', { asUser: false, model: 'pro' }),
    ['agentapi', 'send-message', 'conv-123', 'hello world'],
  );

  const relaySrc = fs.readFileSync(
    path.join(PROJECT_ROOT, 'plugin', 'sidecars', 'desktop_relay', 'relay.mjs'),
    'utf8',
  );
  assert.match(relaySrc, /const RELAY_VERSION = '2\.4\.0'/);
  assert.match(relaySrc, /buildAgentApiSendArgs/);
  assert.match(relaySrc, /two-step flow/);
  assert.match(relaySrc, /DeleteConversation/);
  assert.match(relaySrc, /daemon\.desktop_steer/);
  assert.match(relaySrc, /daemon\.desktop_stop/);
  assert.match(relaySrc, /daemon\.desktop_inspect/);
  assert.match(relaySrc, /isMuseReverseConversation/);
  assert.match(relaySrc, /waiting_question/);
  assert.match(relaySrc, /waiting_approval/);
  assert.match(relaySrc, /lastAnnouncedCwdByConv/);
  assert.doesNotMatch(relaySrc, /远程交互协议：主人当前通过手机端/, 'verbose protocol wall must live in hidden plugin/rules/AGENTS.md, not user chat bubbles');

  const rulesSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, 'plugin', 'rules', 'AGENTS.md'),
    'utf8',
  );
  assert.match(rulesSrc, /Muse Remote Control Protocol/);
  assert.match(rulesSrc, /cwd=/);
  assert.match(rulesSrc, /ask_question/);
  assert.match(rulesSrc, /问题 1\/N/);
});

test('transcript-reader.mjs extracts ground-truth commands, exit codes, touched files, redacts secrets, and formats audit', () => {
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-31T01:00:00Z',
      content: '<USER_REQUEST>\n用火绒检查日志但不要删文件\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-31T01:00:02Z',
      tool_calls: [
        {
          name: 'run_command',
          args: {
            CommandLine: '"HipsMain.exe -scan --token=Bearer abcdef1234567890"',
            toolSummary: '"Run Huorong check"',
          },
        },
        {
          name: 'edit_file',
          args: { Path: '"D:\\\\proj\\\\src\\\\report.md"' },
        },
      ],
    }),
    JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', exit_code: 0 }),
    JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE' }),
    JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: '已完成检查，未删除任何文件。',
    }),
  ];

  const parsed = parseTranscriptReply(lines, null, { afterStepIndex: -1 });
  assert.equal(parsed.replyText, '已完成检查，未删除任何文件。');
  assert.equal(parsed.audit.totalToolCalls, 2);
  assert.equal(parsed.audit.totalCommandsRun, 1);
  assert.equal(parsed.audit.commandsRun[0].exitCode, 0);
  assert.match(parsed.audit.commandsRun[0].command, /HipsMain\.exe -scan/);
  assert.doesNotMatch(parsed.audit.commandsRun[0].command, /abcdef1234567890/);
  assert.match(parsed.audit.commandsRun[0].command, /\[REDACTED\]/);
  assert.deepEqual(parsed.audit.filesTouched, ['src/report.md']);
  assert.match(parsed.audit.lastUserInput, /用火绒检查日志/);

  // Mid-run steer window: auditAfterStepIndex keeps full audit while afterStepIndex hides pre-steer reply
  const steered = parseTranscriptReply(lines, null, { afterStepIndex: 4, auditAfterStepIndex: -1 });
  assert.equal(steered.replyText, '');
  assert.equal(steered.audit.totalToolCalls, 2);

  // Pending native ask_question extraction (before GENERIC completion arrives)
  const pendingAskLines = [
    JSON.stringify({ step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'test' }),
    JSON.stringify({
      step_index: 6,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-31T00:00:00Z',
      tool_calls: [
        {
          name: 'ask_question',
          args: {
            questions: JSON.stringify([
              { question: '请选择方案：', options: ['A. 红色方案', 'B. 蓝色方案'], is_multi_select: false },
            ]),
          },
        },
      ],
    }),
  ];
  const pendingParsed = parseTranscriptReply(pendingAskLines, null, { afterStepIndex: 4 });
  assert.ok(pendingParsed.pendingQuestion, 'Should extract unresolved ask_question');
  assert.equal(pendingParsed.pendingQuestion.stepIndex, 6);
  assert.equal(pendingParsed.pendingQuestion.questions[0].question, '请选择方案：');
  assert.deepEqual(pendingParsed.pendingQuestion.questions[0].options, ['A. 红色方案', 'B. 蓝色方案']);

  // 5 separate questions with 5 options each + custom input option formatted intact
  const fiveQuestionLines = [
    JSON.stringify({
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [
        {
          name: 'ask_question',
          args: {
            questions: JSON.stringify(
              [1, 2, 3, 4, 5].map((n) => ({
                question: `第${n}题配置`,
                options: ['选项A', '选项B', '选项C', '选项D', '选项E'],
                is_multi_select: n === 5,
              })),
            ),
          },
        },
      ],
    }),
  ];
  const fiveParsed = parseTranscriptReply(fiveQuestionLines, null, { afterStepIndex: 8 });
  assert.equal(fiveParsed.pendingQuestion?.questions.length, 5);
  const formattedFive = formatPendingQuestionForMuse(fiveParsed.pendingQuestion);
  assert.match(formattedFive, /共 5 题/);
  assert.match(formattedFive, /问题 1\/5：第1题配置（单选）/);
  assert.match(formattedFive, /问题 5\/5：第5题配置（可多选）/);
  assert.match(formattedFive, /5\. 选项E/);
  assert.match(formattedFive, /6\. 其他（自定义输入）/);

  // Once GENERIC answer lands, pendingQuestion clears cleanly
  const resolvedAskLines = [
    ...pendingAskLines,
    JSON.stringify({ step_index: 7, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'A1: B. 蓝色方案' }),
  ];
  const resolvedParsed = parseTranscriptReply(resolvedAskLines, null, { afterStepIndex: 4 });
  assert.equal(resolvedParsed.pendingQuestion, null);

  // resolveProjectIdForCwd matches project by name when folderUri points elsewhere (e.g. Downloads vs 反重力)
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-proj-name-'));
  try {
    fs.writeFileSync(
      path.join(tmpProj, '0a.json'),
      JSON.stringify({
        id: 'proj-antigravity',
        name: '反重力',
        projectResources: { resources: [{ folderUri: 'file:///F:/Antigravity' }] },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpProj, '5b.json'),
      JSON.stringify({
        id: 'proj-downloads',
        name: 'Downloads',
        projectResources: { resources: [{ folderUri: 'file:///F:/Antigravity' }] },
      }),
      'utf8',
    );
    assert.equal(resolveProjectIdForCwd('C:\\Users\\Demo\\Downloads', tmpProj, 'fallback'), 'proj-downloads');
    assert.equal(resolveProjectIdForCwd('F:\\Antigravity', tmpProj, 'fallback'), 'proj-antigravity');
  } finally {
    fs.rmSync(tmpProj, { recursive: true, force: true });
  }
});

test('HybridExecutor routes between Desktop Relay and CLI fallback according to executorBackend', async () => {
  let relayConnected = true;
  const relayCalls = [];
  const mockRelay = {
    isConnected: () => relayConnected,
    startTask(opts) {
      relayCalls.push(opts);
      return {
        taskId: opts.taskId,
        abort: () => true,
        promise: Promise.resolve({
          ok: true,
          status: 'completed',
          output: `desktop:${opts.prompt}`,
          conversationId: 'desk-conv-1',
          exitCode: 0,
          durationMs: 10,
        }),
      };
    },
    abortTask: () => true,
    abortAll: () => 1,
  };

  const cliCalls = [];
  const mockCli = {
    agyPath: 'agy.exe',
    defaultCwd: 'c:\\Users\\DemoUser\\Downloads',
    allowedWorkspaces: ['c:\\Users\\DemoUser\\Downloads'],
    agyMode: 'auto',
    agyModel: '',
    agySkipPermissions: false,
    checkHealth: async () => ({ ok: true, installed: true, authenticated: true }),
    startTask(opts) {
      cliCalls.push(opts);
      return {
        taskId: opts.taskId,
        abort: () => true,
        promise: Promise.resolve({
          ok: true,
          status: 'completed',
          output: `cli:${opts.prompt}`,
          conversationId: 'cli-conv-1',
          exitCode: 0,
          durationMs: 10,
        }),
      };
    },
    abortTask: () => false,
    abortAll: () => 0,
  };

  const hyb = createExecutor({
    type: 'hybrid',
    desktopRelay: mockRelay,
    cliExecutor: mockCli,
    executorBackend: 'auto',
  });
  assert.ok(hyb instanceof HybridExecutor);

  // auto + relay connected -> desktop
  assert.equal(hyb.getActiveBackend(), 'desktop');
  const r1 = await hyb.startTask({ prompt: 't1', cwd: 'c:\\Users\\DemoUser\\Downloads' }).promise;
  assert.equal(r1.output, 'desktop:t1');
  assert.equal(relayCalls.length, 1);

  // auto + relay disconnected -> automatic fallback to agy-cli
  relayConnected = false;
  assert.equal(hyb.getActiveBackend(), 'agy-cli');
  const r2 = await hyb.startTask({ prompt: 't2', cwd: 'c:\\Users\\DemoUser\\Downloads' }).promise;
  assert.equal(r2.output, 'cli:t2');
  assert.equal(cliCalls.length, 1);

  // desktop strict + relay disconnected -> explicit error (no CLI fallback)
  hyb.executorBackend = 'desktop';
  const r3 = await hyb.startTask({ prompt: 't3', cwd: 'c:\\Users\\DemoUser\\Downloads' }).promise;
  assert.equal(r3.ok, false);
  assert.match(r3.error, /sidecar:\/\/dashboard/);

  // agy-cli explicit even when relay is connected -> agy-cli
  relayConnected = true;
  hyb.executorBackend = 'agy-cli';
  assert.equal(hyb.getActiveBackend(), 'agy-cli');
  const r4 = await hyb.startTask({ prompt: 't4', cwd: 'c:\\Users\\DemoUser\\Downloads' }).promise;
  assert.equal(r4.output, 'cli:t4');
  assert.equal(cliCalls.length, 2);
});

test('Antigravity plugin source (and installed copy if present) are valid v2.1', () => {
  const dirsToCheck = [PLUGIN_SRC_DIR];
  if (fs.existsSync(PLUGIN_INSTALLED_DIR)) {
    dirsToCheck.push(PLUGIN_INSTALLED_DIR);
  }
  for (const dir of dirsToCheck) {
    const requiredFiles = [
      path.join(dir, 'plugin.json'),
      path.join(dir, 'mcp_config.json'),
      path.join(dir, 'assets', 'logo.svg'),
      path.join(dir, 'agents', 'muse.md'),
      path.join(dir, 'rules', 'AGENTS.md'),
      path.join(dir, 'skills', 'muse-loop', 'SKILL.md'),
      path.join(dir, 'sidecars', 'desktop_relay', 'sidecar.json'),
      path.join(dir, 'sidecars', 'desktop_relay', 'relay.mjs'),
      path.join(dir, 'sidecars', 'desktop_relay', 'transcript-reader.mjs'),
    ];
    for (const f of requiredFiles) {
      assert.equal(fs.existsSync(f), true, `missing ${f}`);
      const rawBuf = fs.readFileSync(f);
      assert.equal(
        rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf,
        false,
        `unexpected UTF-8 BOM in ${f}`,
      );
    }

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'muse-bridge');
    assert.equal(manifest.displayName, 'Muse Bridge');
    assert.equal(manifest.version, dir === PLUGIN_SRC_DIR ? '3.3.3' : manifest.version);
    assert.match(manifest.version, /^3\.3\.\d+$/);
    assert.equal(manifest.logo, 'assets/logo.svg');
    assert.ok(manifest.description);
    assert.ok(Array.isArray(manifest.suggestedPrompts));

    const mcpCfg = JSON.parse(fs.readFileSync(path.join(dir, 'mcp_config.json'), 'utf8'));
    assert.ok(mcpCfg.mcpServers['muse-bridge']);
    assert.match(String(mcpCfg.mcpServers['muse-bridge'].command || ''), /node(?:\.exe)?$/i);
    assert.match(String(mcpCfg.mcpServers['muse-bridge'].args?.[0] || ''), /mcp[\\/]mcp-stdio\.mjs$/i);

    const sidecarCfg = JSON.parse(
      fs.readFileSync(path.join(dir, 'sidecars', 'desktop_relay', 'sidecar.json'), 'utf8'),
    );
    assert.match(String(sidecarCfg.command || ''), /node(?:\.exe)?$/i);
    assert.deepEqual(sidecarCfg.args, ['relay.mjs']);

    const agentText = fs.readFileSync(path.join(dir, 'agents', 'muse.md'), 'utf8');
    assert.match(agentText, /^---\r?\nname:\s*muse/m);
    assert.match(agentText, /subagent:\s*true/m);

    const skillText = fs.readFileSync(path.join(dir, 'skills', 'muse-loop', 'SKILL.md'), 'utf8');
    assert.match(skillText, /^---\r?\nname:\s*muse-loop/m);
    assert.match(skillText, /\[AGY-DONE\]/);

    // Static security check: desktop_relay/relay.mjs must NEVER send CSRF_TOKEN over WS or log its value
    const relaySrc = fs.readFileSync(
      path.join(dir, 'sidecars', 'desktop_relay', 'relay.mjs'),
      'utf8',
    );
    assert.doesNotMatch(relaySrc, /sendEnvelope\([^)]*\bCSRF_TOKEN\b/s);
    assert.doesNotMatch(relaySrc, /log\([^)]*\bCSRF_TOKEN\b/);
  }
});

test('Windows .bat launchers are pure ASCII+CRLF and Chinese PS1 scripts carry UTF-8 BOM for PowerShell 5.1', () => {
  const expectedBats = [
    '一键部署到新电脑.bat',
    '管理工具箱.bat',
    '启动桥接服务.bat',
    '停止桥接服务.bat',
  ];
  for (const name of expectedBats) {
    const fp = path.join(PROJECT_ROOT, name);
    assert.equal(fs.existsSync(fp), true, `missing ${name}`);
    const buf = fs.readFileSync(fp);
    for (let i = 0; i < buf.length; i += 1) {
      assert.ok(buf[i] < 128, `non-ASCII byte 0x${buf[i].toString(16)} in ${name} at offset ${i}`);
    }
    const text = buf.toString('ascii');
    assert.equal(/(?<!\r)\n/.test(text), false, `bare LF found in ${name}`);
  }

  // Chinese-UI interactive PowerShell scripts MUST include UTF-8 BOM so Windows PowerShell 5.1 never garbles CJK
  for (const rel of ['scripts/deploy-new-pc.ps1', 'scripts/toolbox.ps1']) {
    const fp = path.join(PROJECT_ROOT, rel);
    assert.equal(fs.existsSync(fp), true, `missing ${rel}`);
    const buf = fs.readFileSync(fp);
    assert.equal(
      buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf,
      true,
      `missing UTF-8 BOM in ${rel} (required for Windows PowerShell 5.1 CJK output)`,
    );
  }

  // Online 1-line installer (irm ... | iex) MUST be pure ASCII + CRLF without BOM so PowerShell 5.1 iex never chokes on U+FEFF
  const webInstallerPath = path.join(PROJECT_ROOT, 'scripts/web-install.ps1');
  assert.equal(fs.existsSync(webInstallerPath), true, 'missing scripts/web-install.ps1');
  const webBuf = fs.readFileSync(webInstallerPath);
  assert.equal(
    webBuf[0] === 0xef && webBuf[1] === 0xbb && webBuf[2] === 0xbf,
    false,
    'scripts/web-install.ps1 must NOT carry UTF-8 BOM (breaks irm | iex in PowerShell 5.1)',
  );
  for (let i = 0; i < webBuf.length; i += 1) {
    assert.ok(webBuf[i] < 128, `non-ASCII byte 0x${webBuf[i].toString(16)} in scripts/web-install.ps1 at offset ${i}`);
  }
  assert.equal(/(?<!\r)\n/.test(webBuf.toString('ascii')), false, 'bare LF found in scripts/web-install.ps1');
});

test('Standalone Windows installer source, manifest, build script, and version sync', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const csPath = path.join(PROJECT_ROOT, 'installer', 'MuseBridgeInstaller.cs');
  const manifestPath = path.join(PROJECT_ROOT, 'installer', 'installer.manifest');
  const buildScriptPath = path.join(PROJECT_ROOT, 'scripts', 'build-installer.ps1');

  assert.equal(fs.existsSync(csPath), true, 'missing installer/MuseBridgeInstaller.cs');
  assert.equal(fs.existsSync(manifestPath), true, 'missing installer/installer.manifest');
  assert.equal(fs.existsSync(buildScriptPath), true, 'missing scripts/build-installer.ps1');

  const csText = fs.readFileSync(csPath, 'utf8');
  assert.match(csText, new RegExp(`public const string Version = "${pkg.version.replace(/\./g, '\\.')}"`));
  assert.match(csText, new RegExp(`AssemblyVersion\\("${pkg.version.replace(/\./g, '\\.')}\\.0"\\)`));
  assert.match(csText, new RegExp(`AssemblyFileVersion\\("${pkg.version.replace(/\./g, '\\.')}\\.0"\\)`));
  assert.match(csText, /--install/);
  assert.match(csText, /--uninstall/);
  assert.match(csText, /--status/);
  assert.match(csText, /--version/);
  assert.match(csText, /--self-test-gui/);
  assert.match(csText, /--restart-antigravity/);
  assert.match(csText, /RestartAntigravityDesktop/);
  assert.match(csText, /local-pair\.json/);
  assert.doesNotMatch(csText, /F:\\反重力|kaite0481\\Downloads/i, 'installer must not hardcode personal workspace paths');

  const manifestText = fs.readFileSync(manifestPath, 'utf8');
  assert.match(manifestText, /level="asInvoker"/);
  assert.match(manifestText, /PerMonitorV2/);
  assert.match(manifestText, new RegExp(`version="${pkg.version.replace(/\./g, '\\.')}\\.0"`));

  const buildText = fs.readFileSync(buildScriptPath, 'utf8');
  assert.match(buildText, /csc\.exe/);
  assert.match(buildText, /MuseBridgePayload\.zip/);
  assert.match(buildText, /MuseBridgeLogo\.png/);
  assert.match(buildText, /local-pair\.json/);
  assert.match(buildText, /--self-test-gui/);

  const gitignore = fs.readFileSync(path.join(PROJECT_ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^\*\.exe$/m, '.gitignore must ignore *.exe binaries');
});

test('resolveProjectIdForCwd never returns hidden sidecar or default-cli-project IDs', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-proj-fix-'));
  const projectsDir = path.join(tempRoot, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  try {
    // Hidden sidecar project + default CLI project
    fs.writeFileSync(
      path.join(projectsDir, 'sidecar-relay.json'),
      JSON.stringify({
        id: 'proj-sidecar-relay',
        name: 'muse-bridge/desktop_relay',
        projectResources: {},
        sidecar: { sidecarId: 'muse-bridge/desktop_relay' },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(projectsDir, 'default-cli-project.json'),
      JSON.stringify({
        id: 'default-cli-project',
        name: 'CLI Project',
        projectResources: {},
      }),
      'utf8',
    );

    // Only sidecar projects exist -> returns null (omit projectId instead of binding to hidden sidecar)
    assert.equal(resolveProjectIdForCwd('C:\\Users\\Demo\\Downloads', projectsDir, 'proj-sidecar-relay'), null);
    assert.equal(resolveProjectIdForCwd('C:\\Users\\Demo\\Downloads', projectsDir, 'default-cli-project'), null);

    // Add real user workspace project + Antigravity IDE install project
    fs.writeFileSync(
      path.join(projectsDir, 'proj-workspace.json'),
      JSON.stringify({
        id: 'proj-real-workspace',
        name: 'MyWorkspace',
        projectResources: {
          resources: [{ folderUri: 'file:///D%3A/MyWorkspace' }],
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(projectsDir, 'proj-ide.json'),
      JSON.stringify({
        id: 'proj-ide-dir',
        name: 'Antigravity IDE',
        projectResources: {
          resources: [{ folderUri: 'file:///C%3A/Users/Demo/AppData/Local/Programs/Antigravity%20IDE' }],
        },
      }),
      'utf8',
    );

    // Unmatched cwd + matching fallbackCwd -> picks fallbackCwd's real project
    assert.equal(
      resolveProjectIdForCwd('C:\\Users\\Demo\\Downloads', projectsDir, 'proj-sidecar-relay', {
        fallbackCwd: 'D:\\MyWorkspace',
      }),
      'proj-real-workspace',
    );

    // Unmatched cwd + unmatched fallbackCwd + sidecar fallbackId -> picks real non-IDE workspace project
    assert.equal(
      resolveProjectIdForCwd('C:\\Users\\Demo\\Downloads', projectsDir, 'proj-sidecar-relay', {
        fallbackCwd: 'E:\\NonExistent',
      }),
      'proj-real-workspace',
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
