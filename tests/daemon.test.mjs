import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { createBridgeServer } from '../daemon/server.mjs';
import {
  BridgeUpdater,
  compareSemver,
  INSTALLER_ASSET_NAME,
  isAllowedDownloadUrl,
  parseAssetDigest,
  parseSha256Sums,
} from '../daemon/updater.mjs';
import {
  buildMuseMemoryBootstrapPrompt,
  chunkReplyText,
  createEnvelope,
  DAEMON_CMDS,
  detectRemoteOptionsHint,
  hashContent,
  MUSE_PROTOCOL_VERSION,
  parseSlashCommand,
  WS_TYPES,
} from '../shared/protocol.mjs';

const tempDirs = [];

function makeTempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-bridge-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup race on Windows
    }
  }
});

function httpReq(baseUrl, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const base = new URL(baseUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: base.hostname,
        port: base.port,
        path: urlPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-json response
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function connectMockExtension(port, token, { origin = 'chrome-extension://test-ext-id' } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/extension?token=${encodeURIComponent(token)}`, {
      headers: origin ? { Origin: origin } : {},
    });
    const received = [];
    const listeners = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      received.push(msg);
      for (const fn of [...listeners]) {
        fn(msg);
      }
    });

    ws.once('open', () => {
      const helper = {
        ws,
        received,
        send(type, payload = {}, id) {
          ws.send(JSON.stringify(createEnvelope(type, payload, id)));
        },
        onMessage(fn) {
          listeners.push(fn);
          return () => {
            const idx = listeners.indexOf(fn);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
        waitFor(predicate, timeoutMs = 4000) {
          const existing = received.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              off();
              rej(new Error('Timed out waiting for WS message'));
            }, timeoutMs);
            const off = helper.onMessage((m) => {
              if (predicate(m)) {
                clearTimeout(timer);
                off();
                res(m);
              }
            });
          });
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            ws.once('close', () => res());
            ws.close();
          });
        },
      };
      resolve(helper);
    });

    ws.once('unexpected-response', (_req, res) => {
      reject(Object.assign(new Error(`WS upgrade rejected: ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    ws.once('error', (err) => reject(err));
  });
}

function createFakeExecutor(handler) {
  const calls = [];
  const active = new Map();
  return {
    calls,
    async checkHealth() {
      return {
        ok: true,
        installed: true,
        authenticated: true,
        version: '1.5.18',
        agyPath: 'C:\\Users\\DemoUser\\.gemini\\bin\\agy.exe',
        message: 'Mock agy ready',
      };
    },
    startTask(opts) {
      calls.push(opts);
      let aborted = false;
      let resolvePromise;
      const promise = new Promise((res) => {
        resolvePromise = res;
      });
      const abort = () => {
        if (aborted) return;
        aborted = true;
        active.delete(opts.taskId);
        resolvePromise({
          ok: false,
          status: 'aborted',
          output: '',
          conversationId: opts.conversationId || null,
          exitCode: 130,
          durationMs: 5,
          error: 'Aborted',
        });
      };
      active.set(opts.taskId, { abort });

      Promise.resolve()
        .then(() => handler(opts, { isAborted: () => aborted, resolve: resolvePromise }))
        .then((res) => {
          if (!aborted && res) {
            active.delete(opts.taskId);
            resolvePromise(res);
          }
        })
        .catch((err) => {
          if (!aborted) {
            active.delete(opts.taskId);
            resolvePromise({
              ok: false,
              status: 'error',
              output: '',
              conversationId: opts.conversationId || null,
              exitCode: 1,
              durationMs: 5,
              error: err.message,
            });
          }
        });

      return { taskId: opts.taskId, promise, abort };
    },
    abortTask(taskId) {
      const item = active.get(taskId);
      if (!item) return false;
      item.abort();
      return true;
    },
    abortAll() {
      let n = 0;
      for (const item of active.values()) {
        item.abort();
        n += 1;
      }
      return n;
    },
  };
}

async function waitForCondition(fn, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Shared protocol helpers', () => {
  it('parses /agy slash commands and options accurately', () => {
    assert.deepEqual(parseSlashCommand('/agy status'), {
      matched: true,
      command: 'status',
      prompt: '',
      newConversation: false,
    });
    assert.deepEqual(
      parseSlashCommand('/agy new cwd="c:\\Users\\DemoUser\\Downloads" mode=plan inspect repo'),
      {
        matched: true,
        command: 'run',
        prompt: 'inspect repo',
        cwd: 'c:\\Users\\DemoUser\\Downloads',
        mode: 'plan',
        model: undefined,
        newConversation: true,
      }
    );
    assert.equal(parseSlashCommand('hello world').matched, false);
  });

  it('chunks long replies strictly within maxChunkChars', () => {
    const longText = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: ${'x'.repeat(60)}`).join('\n');
    const chunks = chunkReplyText(longText, 300, { taskId: 'rev_test123' });
    assert.ok(chunks.length >= 5);
    for (const c of chunks) {
      assert.ok(c.length <= 300, `chunk exceeded limit: ${c.length}`);
      assert.ok(c.startsWith('[AGY-RESULT #rev_test123'));
    }
  });
});

describe('Bridge Daemon: Auth, Bootstrap CSRF, Static & WS Handshake', () => {
  it('enforces loopback bind, Bearer auth, bootstrap CSRF/Origin checks, and static path safety', async () => {
    const homeDir = makeTempHome();
    await assert.rejects(
      () => createBridgeServer({ homeDir, host: '0.0.0.0', port: 0 }),
      /must bind only to 127\.0\.0\.1/
    );

    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      executor: createFakeExecutor(async () => ({ ok: true, status: 'completed', output: 'ok' })),
    });
    await daemon.start();

    try {
      // Health needs no auth
      const health = await httpReq(daemon.url, 'GET', '/api/v1/health');
      assert.equal(health.status, 200);
      assert.equal(health.json.ok, true);
      assert.equal(health.json.port, daemon.port);

      // Status rejects missing/wrong token
      const unauth = await httpReq(daemon.url, 'GET', '/api/v1/status');
      assert.equal(unauth.status, 401);

      const wrongAuth = await httpReq(daemon.url, 'GET', '/api/v1/status', {
        headers: { Authorization: 'Bearer deadbeef' },
      });
      assert.equal(wrongAuth.status, 401);

      // Bootstrap rejects cross-site & foreign Origin / Referer
      const crossSite = await httpReq(daemon.url, 'GET', '/api/v1/bootstrap', {
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossSite.status, 403);

      const foreignOrigin = await httpReq(daemon.url, 'GET', '/api/v1/bootstrap', {
        headers: { Origin: 'https://evil.example.com' },
      });
      assert.equal(foreignOrigin.status, 403);

      const foreignReferer = await httpReq(daemon.url, 'GET', '/api/v1/bootstrap', {
        headers: { Referer: 'https://evil.example.com/phish' },
      });
      assert.equal(foreignReferer.status, 403);

      // Bootstrap succeeds on same-origin loopback
      const boot = await httpReq(daemon.url, 'GET', '/api/v1/bootstrap', {
        headers: { 'sec-fetch-site': 'same-origin', Origin: daemon.url },
      });
      assert.equal(boot.status, 200);
      assert.equal(boot.json.token, daemon.token);
      assert.equal(boot.json.port, daemon.port);

      // Valid Bearer token works
      const status = await httpReq(daemon.url, 'GET', '/api/v1/status', {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      assert.equal(status.status, 200);
      assert.equal(status.json.lockState, 'IDLE');
      assert.equal(status.json.extension.connected, false);

      // Path traversal blocked
      const traversal = await httpReq(daemon.url, 'GET', '/%2e%2e/package.json');
      assert.equal(traversal.status, 403);
    } finally {
      await daemon.stop();
    }
  });

  it('validates WS token, Origin, welcome envelope, ext.hello, ping/pong, and selectors calibration', async () => {
    const homeDir = makeTempHome();
    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 80,
      executor: createFakeExecutor(async () => ({ ok: true, status: 'completed', output: 'ok' })),
    });
    await daemon.start();

    try {
      // Invalid token rejected
      await assert.rejects(
        () => connectMockExtension(daemon.port, 'bad-token'),
        (err) => err.statusCode === 401
      );

      // Foreign origin rejected
      await assert.rejects(
        () => connectMockExtension(daemon.port, daemon.token, { origin: 'https://evil.example.com' }),
        (err) => err.statusCode === 403
      );

      // Valid chrome-extension origin accepted
      const ext = await connectMockExtension(daemon.port, daemon.token, {
        origin: 'chrome-extension://abcdefghijklmnop',
      });

      const welcome = await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);
      assert.equal(welcome.payload.config.boundSideChat, 'AGY-Bridge');
      assert.equal(welcome.payload.killSwitch, false);
      assert.ok(Array.isArray(welcome.payload.recentEchoHashes));

      ext.send(WS_TYPES.EXT_HELLO, {
        extensionId: 'abcdefghijklmnop',
        tabId: 42,
        url: 'https://muse.ai/chat/side-1',
        title: 'Chat — Muse',
        sideChatName: 'AGY-Bridge',
        sideChatMatched: true,
        calibrated: false,
      });

      // Wait for periodic daemon.ping
      const ping = await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_PING);
      ext.send(WS_TYPES.EXT_PONG, { ts: ping.payload.ts });

      // Calibration update persisted
      ext.send(WS_TYPES.EXT_SELECTORS_CALIBRATED, {
        source: 'picker',
        selectors: { input: 'textarea.muse-input', sendButton: 'button.send' },
      });

      const status = await waitForCondition(async () => {
        const res = await httpReq(daemon.url, 'GET', '/api/v1/status', {
          headers: { Authorization: `Bearer ${daemon.token}` },
        });
        return res.json.extension.calibrated ? res.json : null;
      });
      assert.equal(status.extension.connected, true);
      assert.equal(status.extension.sideChatMatched, true);
      assert.equal(status.extension.extensionId, 'abcdefghijklmnop');

      const sel = await httpReq(daemon.url, 'GET', '/api/v1/selectors', {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      assert.equal(sel.json.input, 'textarea.muse-input');
      assert.equal(sel.json.source, 'picker');

      await ext.close();
    } finally {
      await daemon.stop();
    }
  });
});

describe('Bridge Daemon: Forward Orchestrator (Goal 1)', () => {
  it('supports strictSideChat guard, send+wait, waitForReply:true, cooldown, maxRounds, killSwitch, and abort', async () => {
    const homeDir = makeTempHome();
    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      executor: createFakeExecutor(async () => ({ ok: true, status: 'completed', output: 'ok' })),
    });
    await daemon.start();
    const authHeaders = { Authorization: `Bearer ${daemon.token}` };

    // Configure short cooldown & maxRounds=2 for testing
    await httpReq(daemon.url, 'PUT', '/api/v1/config', {
      headers: authHeaders,
      body: {
        forward: { maxRounds: 2, sendCooldownMs: 0 },
      },
    });

    const ext = await connectMockExtension(daemon.port, daemon.token);
    await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);

    const commandsSeen = [];
    let autoCompleteMode = 'manual'; // 'manual' | 'auto' | 'hang'
    ext.onMessage((msg) => {
      if (msg.type !== WS_TYPES.DAEMON_CMD) return;
      commandsSeen.push(msg.payload);
      const { cmd, args } = msg.payload;
      if (cmd === 'send_task') {
        ext.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: { accepted: true } });
        if (autoCompleteMode === 'auto') {
          setTimeout(() => {
            ext.send(WS_TYPES.EXT_TASK_COMPLETE, {
              taskId: args.taskId,
              done: true,
              reason: 'sentinel',
              content: `Reply for ${args.taskId}`,
              codeBlocks: [{ lang: 'js', code: 'console.log(1);' }],
              quickReplies: ['Continue'],
              elapsedMs: 42,
              messageId: `muse_${args.taskId}`,
            });
          }, 30);
        }
      } else if (cmd === 'abort_generation') {
        ext.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: { stopped: true } });
      } else if (cmd === 'get_history') {
        ext.send(WS_TYPES.EXT_RESPONSE, {
          replyTo: msg.id,
          ok: true,
          data: { messages: [{ role: 'assistant', text: 'hi' }] },
        });
      } else if (cmd === 'inspect_dom') {
        ext.send(WS_TYPES.EXT_RESPONSE, {
          replyTo: msg.id,
          ok: true,
          data: {
            snapshot: { url: 'https://muse.ai/chat/1', candidates: 4 },
            suggestedSelectors: { input: 'textarea' },
          },
        });
      }
    });

    try {
      // 1. strictSideChat blocks send when sideChatMatched is false
      ext.send(WS_TYPES.EXT_HELLO, { sideChatName: '主聊天', sideChatMatched: false });
      await waitForCondition(async () => {
        const st = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
        return st.json.extension.sideChatName === '主聊天';
      });

      const blocked = await httpReq(daemon.url, 'POST', '/api/v1/forward/send', {
        headers: authHeaders,
        body: { prompt: 'should be blocked' },
      });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.json.code, 'SIDE_CHAT_MISMATCH');

      // Switch to matched boundSideChat
      ext.send(WS_TYPES.EXT_TAB_STATE, { sideChatName: 'AGY-Bridge', sideChatMatched: true });
      await waitForCondition(async () => {
        const st = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
        return st.json.extension.sideChatMatched === true;
      });

      // 2. Round 1: waitForReply: false -> then /forward/wait
      autoCompleteMode = 'manual';
      const send1 = await httpReq(daemon.url, 'POST', '/api/v1/forward/send', {
        headers: authHeaders,
        body: { prompt: 'Review PR #1', waitForReply: false },
      });
      assert.equal(send1.status, 200);
      assert.equal(send1.json.round, 1);
      assert.equal(send1.json.maxRounds, 2);
      assert.equal(send1.json.status, 'sent');

      // Verify formatted prompt has header + sentinel and hash is already in Echo Registry!
      const sentCmd1 = commandsSeen.find((c) => c.cmd === 'send_task');
      assert.ok(sentCmd1.args.text.startsWith(`[AGY-TASK #${send1.json.taskId} R1/2]`));
      assert.ok(sentCmd1.args.text.includes('[AGY-DONE]'));
      assert.equal(daemon.echoRegistry.hasHash(hashContent(sentCmd1.args.text)), true);

      // Start waiting, then emit ext.task_complete
      const waitPromise = httpReq(daemon.url, 'POST', '/api/v1/forward/wait', {
        headers: authHeaders,
        body: { taskId: send1.json.taskId, timeoutMs: 5000 },
      });
      setTimeout(() => {
        ext.send(WS_TYPES.EXT_TASK_COMPLETE, {
          taskId: send1.json.taskId,
          done: true,
          reason: 'sentinel',
          content: 'Looks good! [AGY-DONE]',
          codeBlocks: [],
          quickReplies: ['Ship it'],
          elapsedMs: 120,
          messageId: 'muse_msg_1',
        });
      }, 30);

      const waited = await waitPromise;
      assert.equal(waited.status, 200);
      assert.equal(waited.json.ok, true);
      assert.equal(waited.json.done, true);
      assert.equal(waited.json.content, 'Looks good! [AGY-DONE]');
      assert.deepEqual(waited.json.quickReplies, ['Ship it']);

      // 3. Round 2: waitForReply: true on same sessionId
      autoCompleteMode = 'auto';
      const send2 = await httpReq(daemon.url, 'POST', '/api/v1/forward/send', {
        headers: authHeaders,
        body: { sessionId: send1.json.sessionId, prompt: 'Final check', waitForReply: true },
      });
      assert.equal(send2.status, 200);
      assert.equal(send2.json.round, 2);
      assert.equal(send2.json.status, 'completed');
      assert.equal(send2.json.reply.done, true);

      // 4. Round 3 on same session hits maxRounds breaker!
      const send3 = await httpReq(daemon.url, 'POST', '/api/v1/forward/send', {
        headers: authHeaders,
        body: { sessionId: send1.json.sessionId, prompt: 'One too many' },
      });
      assert.equal(send3.status, 429);
      assert.equal(send3.json.code, 'MAX_ROUNDS_REACHED');

      // 5. Cooldown breaker test
      await httpReq(daemon.url, 'PUT', '/api/v1/config', {
        headers: authHeaders,
        body: { forward: { sendCooldownMs: 5000 } },
      });
      const cooldownRes = await httpReq(daemon.url, 'POST', '/api/v1/forward/send', {
        headers: authHeaders,
        body: { prompt: 'Too fast!' },
      });
      assert.equal(cooldownRes.status, 429);
      assert.equal(cooldownRes.json.code, 'SEND_COOLDOWN');

      await httpReq(daemon.url, 'PUT', '/api/v1/config', {
        headers: authHeaders,
        body: { forward: { sendCooldownMs: 0 } },
      });

      // 6. Kill switch blocks send
      await httpReq(daemon.url, 'POST', '/api/v1/control/kill-switch', {
        headers: authHeaders,
        body: { enabled: true, reason: 'Emergency test' },
      });
      const killedRes = await httpReq(daemon.url, 'POST', '/api/v1/forward/send', {
        headers: authHeaders,
        body: { prompt: 'Should fail under kill switch' },
      });
      assert.equal(killedRes.status, 423);
      assert.equal(killedRes.json.code, 'KILL_SWITCH_ACTIVE');

      await httpReq(daemon.url, 'POST', '/api/v1/control/reset', { headers: authHeaders, body: {} });

      // 7. Abort cancels pending forward waiter + sends abort_generation
      autoCompleteMode = 'hang';
      const sendHang = await httpReq(daemon.url, 'POST', '/api/v1/forward/send', {
        headers: authHeaders,
        body: { prompt: 'Long generation', waitForReply: false },
      });
      assert.equal(sendHang.status, 200);

      const hangWait = httpReq(daemon.url, 'POST', '/api/v1/forward/wait', {
        headers: authHeaders,
        body: { taskId: sendHang.json.taskId, timeoutMs: 10000 },
      });
      await new Promise((r) => setTimeout(r, 40));

      const abortRes = await httpReq(daemon.url, 'POST', '/api/v1/control/abort', {
        headers: authHeaders,
        body: { enableKillSwitch: false, reason: 'User hit stop' },
      });
      assert.equal(abortRes.status, 200);
      assert.equal(abortRes.json.forwardAborted, true);
      assert.equal(abortRes.json.lockState, 'ABORTED');

      const abortedWait = await hangWait;
      assert.equal(abortedWait.json.ok, false);
      assert.equal(abortedWait.json.reason, 'aborted');
      assert.ok(commandsSeen.some((c) => c.cmd === 'abort_generation'));

      // History & Inspect DOM
      const hist = await httpReq(daemon.url, 'GET', '/api/v1/forward/history?limit=10', { headers: authHeaders });
      assert.equal(hist.status, 200);
      assert.equal(hist.json.messages.length, 1);

      const dom = await httpReq(daemon.url, 'POST', '/api/v1/forward/inspect-dom', { headers: authHeaders, body: {} });
      assert.equal(dom.status, 200);
      assert.equal(dom.json.suggestedSelectors.input, 'textarea');
    } finally {
      await ext.close();
      await daemon.stop();
    }
  });
});

describe('Bridge Daemon: Reverse Orchestrator (Goal 2, #14 Manual Edge + Echo Precision, Chunking, Auth)', () => {
  it('handles manual PC Edge /agy, agy-cmd, conversation continuity, echo suppression, dedup, chunking, control commands & auth_required', async () => {
    const homeDir = makeTempHome();
    let modeBehavior = 'normal';

    const executor = createFakeExecutor(async (opts, ctx) => {
      if (modeBehavior === 'auth_required') {
        return {
          ok: false,
          status: 'auth_required',
          output: '',
          conversationId: null,
          exitCode: 1,
          durationMs: 10,
          error: 'Please sign in to view available models.',
        };
      }
      if (modeBehavior === 'long_output') {
        opts.onProgress?.({ type: 'tool', summary: 'Running unit tests...' });
        await new Promise((r) => setTimeout(r, 30));
        const bigOutput = Array.from({ length: 18 }, (_, i) => `Section ${i + 1}: ${'A'.repeat(45)}`).join('\n');
        return {
          ok: true,
          status: 'completed',
          output: bigOutput,
          conversationId: opts.conversationId || 'conv_edge_1',
          exitCode: 0,
          durationMs: 35,
        };
      }
      if (modeBehavior === 'slow') {
        await new Promise((r) => setTimeout(r, 5000));
        if (ctx.isAborted()) return null;
        return { ok: true, status: 'completed', output: 'slow done', conversationId: 'conv_slow', exitCode: 0, durationMs: 5000 };
      }
      return {
        ok: true,
        status: 'completed',
        output: `Executed: ${opts.prompt} (conv=${opts.conversationId || 'NEW'})`,
        conversationId: opts.conversationId || 'conv_edge_1',
        exitCode: 0,
        durationMs: 15,
      };
    });

    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      executor,
    });
    await daemon.start();
    const authHeaders = { Authorization: `Bearer ${daemon.token}` };

    // Small chunk limit to verify chunking cleanly
    await httpReq(daemon.url, 'PUT', '/api/v1/config', {
      headers: authHeaders,
      body: {
        reverse: { maxReplyChunkChars: 260, statusUpdateIntervalMs: 500, silentStatusPush: false },
      },
    });

    const ext = await connectMockExtension(daemon.port, daemon.token);
    await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);
    ext.send(WS_TYPES.EXT_HELLO, { sideChatName: 'AGY-Bridge', sideChatMatched: true });

    const injectedMessages = [];
    ext.onMessage((msg) => {
      if (msg.type === WS_TYPES.DAEMON_CMD && msg.payload.cmd === 'inject_message') {
        injectedMessages.push(msg.payload.args.text);
        ext.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: { injected: true } });
      }
    });

    try {
      // 1. Manual PC Web Edge user message (/agy ...) in focused Edge tab MUST NOT be suppressed (#14)
      modeBehavior = 'long_output';
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'edge_manual_user_1',
        rawText: '/agy inspect workspace files',
        sideChatName: 'AGY-Bridge',
        tabFocused: true,
      });

      await waitForCondition(() => injectedMessages.some((m) => m.startsWith('[AGY-RESULT #') && m.includes('(2/')));
      assert.equal(executor.calls.length, 1);
      assert.equal(executor.calls[0].prompt, 'inspect workspace files');

      // Check immediate ACK + chunk sizes + every injected message is in Echo Registry!
      assert.ok(injectedMessages[0].startsWith('[AGY-STATUS #'));
      const resultChunks = injectedMessages.filter((m) => m.startsWith('[AGY-RESULT #'));
      assert.ok(resultChunks.length >= 2, 'Expected multiple chunks');
      for (const chunk of resultChunks) {
        assert.ok(chunk.length <= 260, `Chunk exceeded 260 chars: ${chunk.length}`);
        assert.equal(daemon.echoRegistry.hasHash(hashContent(chunk)), true);
      }

      // 2. Echo suppression (#14): feeding back injected [AGY-RESULT] & [AGY-STATUS] MUST be suppressed!
      const injectedEcho = resultChunks[0];
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'echo_back_1',
        rawText: injectedEcho,
      });
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'echo_back_2',
        rawText: '[AGY-TASK #fwd_1 R1/5]\nHello',
      });

      // 3. Duplicate triggerMessageId MUST be suppressed!
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'edge_manual_user_1',
        rawText: '/agy inspect workspace files',
      });

      await waitForCondition(async () => {
        const st = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
        return st.json.stats.echoSuppressed >= 2 && st.json.stats.dedupSuppressed >= 1;
      });
      assert.equal(executor.calls.length, 1, 'Executor must NOT have been re-invoked for echo/dedup');

      // 4. Follow-up /agy preserves conversationId; /agy new starts fresh conversation
      modeBehavior = 'normal';
      injectedMessages.length = 0;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'edge_followup_2',
        rawText: '/agy follow up question',
        sideChatName: 'AGY-Bridge',
      });
      await waitForCondition(() => injectedMessages.some((m) => m.includes('conv=conv_edge_1')));
      assert.equal(executor.calls[1].conversationId, 'conv_edge_1');

      injectedMessages.length = 0;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'edge_newconv_3',
        rawText: '/agy new fresh topic',
        sideChatName: 'AGY-Bridge',
      });
      await waitForCondition(() => injectedMessages.some((m) => m.includes('conv=NEW')));
      assert.equal(executor.calls[2].conversationId, undefined);

      // 5. Manually triggered assistant ```agy-cmd ... ``` block on a clean turn MUST NOT be suppressed (#14)
      // Simulate cooldown window elapsed and verify allowMuseModeOverride: false keeps agyMode ('auto')
      daemon.reverseManager.lastUserTriggerBySideChat.clear();
      injectedMessages.length = 0;
      const defaultDownloads = path.join(os.homedir(), 'Downloads');
      const escapedDownloads = JSON.stringify(defaultDownloads);
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_muse',
        triggerMessageId: 'muse_cmd_msg_4',
        rawText:
          `好的，我来让本地 Antigravity 检查：\n\`\`\`agy-cmd\n{"id":"cmd-4","action":"run","cwd":${escapedDownloads},"mode":"plan","prompt":"check git status"}\n\`\`\``,
        sideChatName: 'AGY-Bridge',
      });
      await waitForCondition(() => injectedMessages.some((m) => m.includes('Executed: check git status')));
      assert.equal(executor.calls[3].prompt, 'check git status');
      assert.equal(executor.calls[3].mode, 'auto');

      // 6. Control commands (/agy status & /agy stop) work IMMEDIATELY even during REVERSE_BUSY!
      modeBehavior = 'slow';
      injectedMessages.length = 0;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'slow_task_5',
        rawText: '/agy long running task',
        sideChatName: 'AGY-Bridge',
      });
      await waitForCondition(() => daemon.stateMachine.lockState === 'REVERSE_BUSY');

      // Send /agy status while REVERSE_BUSY
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'ctrl_status_6',
        rawText: '/agy status',
      });
      await waitForCondition(() => injectedMessages.some((m) => m.includes('lockState=REVERSE_BUSY')));

      // Send /agy stop while REVERSE_BUSY (v3.3.0: honest stop releases cleanly to IDLE without ABORTED deadlock & preserves conversation!)
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'ctrl_stop_7',
        rawText: '/agy stop',
      });
      await waitForCondition(() => injectedMessages.some((m) => m.includes('Stopped active task')));
      assert.equal(daemon.stateMachine.lockState, 'IDLE');
      assert.ok(daemon.reverseManager.getConversationsMap()['AGY-Bridge']?.id, 'stop must preserve bound conversation');

      // Send /agy reset (v3.3.0: keeps bound conversation intact!)
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'ctrl_reset_8',
        rawText: '/agy reset',
      });
      await waitForCondition(() => injectedMessages.some((m) => m.includes('Bridge reset to IDLE')));
      assert.equal(daemon.stateMachine.lockState, 'IDLE');
      assert.ok(daemon.reverseManager.getConversationsMap()['AGY-Bridge']?.id, 'reset must preserve bound conversation');

      // 7. auth_required produces actionable [AGY-ERR] guidance
      modeBehavior = 'auth_required';
      injectedMessages.length = 0;
      const authDispatch = await httpReq(daemon.url, 'POST', '/api/v1/reverse/dispatch', {
        headers: authHeaders,
        body: { source: 'api', prompt: 'need auth test' },
      });
      assert.equal(authDispatch.status, 200);
      await waitForCondition(() =>
        injectedMessages.some((m) => m.startsWith('[AGY-ERR #') && m.includes('not signed in') && m.includes('agy.exe'))
      );

      const taskInfo = await httpReq(daemon.url, 'GET', `/api/v1/reverse/tasks/${authDispatch.json.taskId}`, {
        headers: authHeaders,
      });
      assert.equal(taskInfo.status, 200);
      assert.equal(taskInfo.json.status, 'auth_required');
      assert.equal(taskInfo.json.task.status, 'auth_required');
    } finally {
      await ext.close();
      await daemon.stop();
    }
  });
});

describe('Bridge Daemon: SSE Event Delivery', () => {
  it('delivers initial status, live log, reverse_update, and keepalive comments over /api/v1/events', async () => {
    const homeDir = makeTempHome();
    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      sseKeepaliveMs: 80,
      executor: createFakeExecutor(async (opts) => ({
        ok: true,
        status: 'completed',
        output: `done ${opts.prompt}`,
        conversationId: 'conv_sse',
        exitCode: 0,
        durationMs: 10,
      })),
    });
    await daemon.start();

    let sseReq;
    try {
      const receivedText = await new Promise((resolve, reject) => {
        let buffer = '';
        const target = new URL(`/api/v1/events?token=${encodeURIComponent(daemon.token)}`, daemon.url);
        sseReq = http.get(target, (res) => {
          assert.equal(res.statusCode, 200);
          assert.ok(String(res.headers['content-type']).includes('text/event-stream'));

          // Trigger a reverse task and a log entry once connected
          httpReq(daemon.url, 'POST', '/api/v1/reverse/dispatch', {
            headers: { Authorization: `Bearer ${daemon.token}` },
            body: { source: 'api', prompt: 'sse check' },
          }).catch(reject);

          res.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            if (
              buffer.includes('event: status') &&
              buffer.includes('event: log') &&
              buffer.includes('event: reverse_update') &&
              buffer.includes(': keepalive')
            ) {
              sseReq.destroy();
              resolve(buffer);
            }
          });
        });
        sseReq.on('error', (err) => {
          if (err.code !== 'ECONNRESET') reject(err);
        });
        setTimeout(() => {
          sseReq.destroy();
          reject(new Error(`SSE did not receive all expected frames. Buffer:\n${buffer}`));
        }, 4000);
      });

      assert.ok(receivedText.includes('event: status'));
      assert.ok(receivedText.includes('event: log'));
      assert.ok(receivedText.includes('event: reverse_update'));
      assert.ok(receivedText.includes(': keepalive'));
    } finally {
      if (sseReq) sseReq.destroy();
      await daemon.stop();
    }
  });

  it('serves dashboard static assets and loads default AgyCliExecutor dynamically when no executor is injected', async () => {
    const homeDir = makeTempHome();
    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      agyHealthChecker: async () => ({
        ok: false,
        installed: true,
        authenticated: false,
        version: '1.5.18',
        agyPath: 'C:\\Users\\DemoUser\\.gemini\\bin\\agy.exe',
        message: 'Not signed in',
      }),
    });
    await daemon.start();

    try {
      const indexRes = await httpReq(daemon.url, 'GET', '/');
      assert.equal(indexRes.status, 200);
      assert.ok(String(indexRes.headers['content-type']).includes('text/html'));
      assert.ok(indexRes.text.includes('Antigravity'));

      const jsRes = await httpReq(daemon.url, 'GET', '/app.js');
      assert.equal(jsRes.status, 200);
      assert.ok(String(jsRes.headers['content-type']).includes('text/javascript'));

      const cssRes = await httpReq(daemon.url, 'GET', '/styles.css');
      assert.equal(cssRes.status, 200);
      assert.ok(String(cssRes.headers['content-type']).includes('text/css'));

      const statusRes = await httpReq(daemon.url, 'GET', '/api/v1/status', {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.json.agyHealth.installed, true);
      assert.equal(statusRes.json.agyHealth.authenticated, false);
    } finally {
      await daemon.stop();
    }
  });
});

describe('Bridge Daemon: Cross-Component Seam Regressions (#25)', () => {
  it('merges nested tabState on ext.hello, honors object command + controlAction + multi-block agy-cmd, enforces workspace boundary upfront, and syncs executor config on PUT /api/v1/config', async () => {
    const homeDir = makeTempHome();
    const executor = createFakeExecutor(async (opts) => ({
      ok: true,
      status: 'completed',
      output: `OK:${opts.prompt}@${opts.cwd}`,
      conversationId: 'conv_seam',
      exitCode: 0,
      durationMs: 5,
    }));
    // Expose executor config fields just like AgyCliExecutor / MockExecutor
    const defaultDownloads = path.join(os.homedir(), 'Downloads');
    const defaultDocuments = path.join(os.homedir(), 'Documents');
    executor.agyPath = path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
    executor.defaultCwd = defaultDownloads;
    executor.allowedWorkspaces = [defaultDownloads];
    executor.agyMode = 'auto';
    executor.agySkipPermissions = false;
    executor.agyModel = '';

    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      executor,
    });
    await daemon.start();
    const authHeaders = { Authorization: `Bearer ${daemon.token}` };
    const ext = await connectMockExtension(daemon.port, daemon.token);
    await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);

    const injected = [];
    ext.onMessage((msg) => {
      if (msg.type === WS_TYPES.DAEMON_CMD && msg.payload.cmd === 'inject_message') {
        injected.push(msg.payload.args.text);
        ext.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: { injected: true } });
      }
    });

    try {
      // 1. Nested tabState in ext.hello (matching extension/background.js)
      ext.send(WS_TYPES.EXT_HELLO, {
        extensionId: 'ext-nested-1',
        version: '1.0.0',
        tabState: {
          tabId: 99,
          url: 'https://muse.ai/chat/side-99',
          title: 'Chat — Muse',
          sideChatName: 'AGY-Bridge',
          sideChatMatched: true,
          calibrated: true,
          busy: false,
        },
      });
      const st = await waitForCondition(async () => {
        const res = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
        return res.json.extension.tabId === 99 ? res.json : null;
      });
      assert.equal(st.extension.sideChatMatched, true);
      assert.equal(st.extension.sideChatName, 'AGY-Bridge');
      assert.equal(st.extension.calibrated, true);

      // 2. /agy abort with object command + controlAction:'stop' MUST stop (NOT run as prompt!)
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'user:abort-1',
        rawText: '/agy abort',
        sideChatName: 'AGY-Bridge',
        command: { kind: 'control', controlAction: 'stop', prompt: '' },
        controlAction: 'stop',
        prompt: '',
      });
      await waitForCondition(() => injected.some((m) => m.includes('Stopped active task')));
      assert.equal(executor.calls.length, 0);
      assert.equal(daemon.stateMachine.lockState, 'IDLE');

      // Also verify parseSlashCommand supports /agy abort and /agy cancel directly
      assert.equal(parseSlashCommand('/agy abort').command, 'stop');
      assert.equal(parseSlashCommand('/agy cancel').command, 'stop');

      // Reset to IDLE
      await httpReq(daemon.url, 'POST', '/api/v1/control/reset', { headers: authHeaders, body: {} });

      // 3. Multi-block assistant agy-cmd: block #2 object command MUST NOT be overwritten by block #1 in rawText!
      // With default allowMuseModeOverride: false, mode stays config.reverse.agyMode ('auto') instead of downgrading to 'plan'.
      injected.length = 0;
      const twoBlocksRaw =
        '```agy-cmd\n{"id":"blk-1","action":"run","prompt":"FIRST BLOCK PROMPT"}\n```\n' +
        '```agy-cmd\n{"id":"blk-2","action":"run","prompt":"SECOND BLOCK PROMPT","mode":"plan"}\n```';
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_muse',
        triggerMessageId: 'muse:blk-2',
        rawText: twoBlocksRaw,
        sideChatName: 'AGY-Bridge',
        command: { kind: 'muse_cmd', id: 'blk-2', action: 'run', prompt: 'SECOND BLOCK PROMPT', mode: 'plan' },
        controlAction: null,
        prompt: 'SECOND BLOCK PROMPT',
        mode: 'plan',
      });
      await waitForCondition(() => injected.some((m) => m.includes('OK:SECOND BLOCK PROMPT')));
      assert.equal(executor.calls.length, 1);
      assert.equal(executor.calls[0].prompt, 'SECOND BLOCK PROMPT');
      assert.equal(executor.calls[0].mode, 'auto');

      // 4. Workspace escape MUST be rejected upfront with 403 WORKSPACE_FORBIDDEN (no Accepted ACK, lock stays IDLE)
      injected.length = 0;
      const escapeRes = await httpReq(daemon.url, 'POST', '/api/v1/reverse/dispatch', {
        headers: authHeaders,
        body: { source: 'api', cwd: 'C:\\Windows', prompt: 'read system files' },
      });
      assert.equal(escapeRes.status, 403);
      assert.equal(escapeRes.json.code, 'WORKSPACE_FORBIDDEN');
      assert.equal(daemon.stateMachine.lockState, 'IDLE');
      assert.equal(executor.calls.length, 1);

      const prefixEscapeRes = await httpReq(daemon.url, 'POST', '/api/v1/reverse/dispatch', {
        headers: authHeaders,
        body: { source: 'api', cwd: `${defaultDownloads}Evil`, prompt: 'prefix attack' },
      });
      assert.equal(prefixEscapeRes.status, 403);
      assert.equal(prefixEscapeRes.json.code, 'WORKSPACE_FORBIDDEN');

      // Extension-triggered workspace escape injects [AGY-ERR] and does NOT send Accepted ACK
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'user:escape-1',
        rawText: '/agy cwd="C:\\Windows" list files',
        sideChatName: 'AGY-Bridge',
        command: { kind: 'run', prompt: 'list files', cwd: 'C:\\Windows' },
        prompt: 'list files',
        cwd: 'C:\\Windows',
      });
      await waitForCondition(() => injected.some((m) => m.startsWith('[AGY-ERR]') && m.includes('allowedWorkspaces')));
      assert.ok(!injected.some((m) => m.includes('Accepted')));
      assert.equal(daemon.stateMachine.lockState, 'IDLE');

      // 5. PUT /api/v1/config syncs allowedWorkspaces / agyMode / defaultCwd onto activeExecutor
      const newAllowed = [defaultDownloads, defaultDocuments];
      const cfgRes = await httpReq(daemon.url, 'PUT', '/api/v1/config', {
        headers: authHeaders,
        body: {
          reverse: {
            allowedWorkspaces: newAllowed,
            agyMode: 'plan',
            agySkipPermissions: true,
            defaultCwd: defaultDocuments,
          },
        },
      });
      assert.equal(cfgRes.status, 200);
      assert.deepEqual(executor.allowedWorkspaces, newAllowed);
      assert.equal(executor.agyMode, 'plan');
      assert.equal(executor.agySkipPermissions, true);
      assert.equal(executor.defaultCwd, defaultDocuments);
    } finally {
      await ext.close();
      await daemon.stop();
    }
  });
});

function connectMockDesktopRelay(port, token, { origin } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/desktop-relay?token=${encodeURIComponent(token)}`, {
      headers: origin ? { Origin: origin } : {},
    });
    const received = [];
    const listeners = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      received.push(msg);
      for (const fn of [...listeners]) fn(msg);
    });

    ws.once('open', () => {
      const helper = {
        ws,
        received,
        send(type, payload = {}, id) {
          ws.send(JSON.stringify(createEnvelope(type, payload, id)));
        },
        onMessage(fn) {
          listeners.push(fn);
          return () => {
            const idx = listeners.indexOf(fn);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
        waitFor(predicate, timeoutMs = 4000) {
          const existing = received.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              off();
              rej(new Error('Timed out waiting for desktop-relay WS message'));
            }, timeoutMs);
            const off = helper.onMessage((m) => {
              if (predicate(m)) {
                clearTimeout(timer);
                off();
                res(m);
              }
            });
          });
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            ws.once('close', () => res());
            ws.close();
          });
        },
      };
      resolve(helper);
    });

    ws.once('unexpected-response', (_req, res) => {
      reject(Object.assign(new Error(`WS upgrade rejected: ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    ws.once('error', (err) => reject(err));
  });
}

describe('Bridge Daemon: V2.0 Desktop Relay, Telemetry & #58 Guardrails (#62/#63)', () => {
  it('supports /ws/desktop-relay handshake, dispatch/progress/complete, automatic CLI fallback on disconnect, and strict desktop offline error', async () => {
    const homeDir = makeTempHome();
    const cliExecutor = createFakeExecutor(async (opts) => ({
      ok: true,
      status: 'completed',
      output: `CLI_FALLBACK:${opts.prompt}`,
      conversationId: 'conv_cli_1',
      exitCode: 0,
      durationMs: 12,
    }));

    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 80,
      executor: cliExecutor,
    });
    await daemon.start();
    const authHeaders = { Authorization: `Bearer ${daemon.token}` };

    try {
      // Reject invalid token & foreign origin on /ws/desktop-relay
      await assert.rejects(
        () => connectMockDesktopRelay(daemon.port, 'wrong-token'),
        (err) => err.statusCode === 401
      );
      await assert.rejects(
        () => connectMockDesktopRelay(daemon.port, daemon.token, { origin: 'https://evil.example.com' }),
        (err) => err.statusCode === 403
      );

      // Initially offline -> activeBackend is 'agy-cli'
      const st0 = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
      assert.equal(st0.status, 200);
      assert.equal(st0.json.desktopRelay.connected, false);
      assert.equal(st0.json.activeBackend, 'agy-cli');

      // Connect Desktop Sidecar Relay (empty Origin like Node sidecar)
      const relay = await connectMockDesktopRelay(daemon.port, daemon.token);
      const welcome = await relay.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);
      assert.ok(welcome.payload.version);

      relay.send(WS_TYPES.RELAY_HELLO, {
        version: '2.0.0',
        pid: 12345,
        lsAddress: 'localhost:9234',
        projectId: 'proj-downloads',
        hasAgentApi: true,
      });

      const ping = await relay.waitFor((m) => m.type === WS_TYPES.DAEMON_PING);
      relay.send(WS_TYPES.RELAY_PONG, { replyTo: ping.id, ts: new Date().toISOString() });

      const st1 = await waitForCondition(async () => {
        const res = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
        return res.json.desktopRelay.connected && res.json.desktopRelay.lsAddress === 'localhost:9234'
          ? res.json
          : null;
      });
      assert.equal(st1.activeBackend, 'desktop');
      assert.equal(st1.desktopRelay.hasAgentApi, true);
      assert.equal(st1.desktopRelay.projectId, 'proj-downloads');

      // Handle daemon.desktop_dispatch -> send progress + complete
      const dispatched = [];
      relay.onMessage((msg) => {
        if (msg.type === WS_TYPES.DAEMON_DESKTOP_DISPATCH) {
          dispatched.push(msg.payload);
          setTimeout(() => {
            relay.send(WS_TYPES.RELAY_TASK_PROGRESS, {
              taskId: msg.payload.taskId,
              conversationId: 'desktop-conv-1',
              type: 'tool',
              summary: 'Opening visible Desktop conversation...',
            });
          }, 15);
          setTimeout(() => {
            relay.send(WS_TYPES.RELAY_TASK_COMPLETE, {
              taskId: msg.payload.taskId,
              ok: true,
              status: 'completed',
              output: `DESKTOP_OK:${msg.payload.prompt}`,
              conversationId: 'desktop-conv-1',
              durationMs: 48,
            });
          }, 35);
        }
      });

      const rev1 = await httpReq(daemon.url, 'POST', '/api/v1/reverse/dispatch', {
        headers: authHeaders,
        body: { source: 'api', prompt: 'run on desktop' },
      });
      assert.equal(rev1.status, 200);

      const rev1Done = await waitForCondition(async () => {
        const res = await httpReq(daemon.url, 'GET', `/api/v1/reverse/tasks/${rev1.json.taskId}`, {
          headers: authHeaders,
        });
        return res.json.status === 'completed' ? res.json : null;
      });
      assert.equal(rev1Done.output, 'DESKTOP_OK:run on desktop');
      assert.equal(rev1Done.conversationId, 'desktop-conv-1');
      assert.equal(dispatched.length, 1);
      assert.equal(cliExecutor.calls.length, 0);

      // Disconnect relay -> automatic fallback to agy-cli in 'auto' mode!
      await relay.close();
      await waitForCondition(async () => {
        const res = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
        return res.json.desktopRelay.connected === false && res.json.activeBackend === 'agy-cli';
      });

      const rev2 = await httpReq(daemon.url, 'POST', '/api/v1/reverse/dispatch', {
        headers: authHeaders,
        body: { source: 'api', prompt: 'fallback to cli' },
      });
      assert.equal(rev2.status, 200);

      const rev2Done = await waitForCondition(async () => {
        const res = await httpReq(daemon.url, 'GET', `/api/v1/reverse/tasks/${rev2.json.taskId}`, {
          headers: authHeaders,
        });
        return res.json.status === 'completed' ? res.json : null;
      });
      assert.equal(rev2Done.output, 'CLI_FALLBACK:fallback to cli');
      assert.equal(cliExecutor.calls.length, 1);

      // Set executorBackend: 'desktop' while relay is offline -> actionable sidecar://dashboard error
      await httpReq(daemon.url, 'PUT', '/api/v1/config', {
        headers: authHeaders,
        body: { reverse: { executorBackend: 'desktop' } },
      });
      const rev3 = await httpReq(daemon.url, 'POST', '/api/v1/reverse/dispatch', {
        headers: authHeaders,
        body: { source: 'api', prompt: 'strict desktop offline' },
      });
      assert.equal(rev3.status, 200);

      const rev3Done = await waitForCondition(async () => {
        const res = await httpReq(daemon.url, 'GET', `/api/v1/reverse/tasks/${rev3.json.taskId}`, {
          headers: authHeaders,
        });
        return res.json.status === 'error' ? res.json : null;
      });
      assert.ok(rev3Done.error.includes('sidecar://dashboard'));
    } finally {
      await daemon.stop();
    }
  });

  it('serves GET /api/v1/telemetry with KPIs, 7-day trend, and merged timeline, and enforces #58 20s user->Muse cooldown & allowMuseModeOverride', async () => {
    const homeDir = makeTempHome();
    const executor = createFakeExecutor(async (opts) => ({
      ok: true,
      status: 'completed',
      output: `DONE:${opts.mode}:${opts.prompt}`,
      conversationId: 'conv_58',
      exitCode: 0,
      durationMs: 30,
    }));

    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      userMuseCooldownMs: 20000,
      executor,
    });
    await daemon.start();
    const authHeaders = { Authorization: `Bearer ${daemon.token}` };

    await httpReq(daemon.url, 'PUT', '/api/v1/config', {
      headers: authHeaders,
      body: { forward: { sendCooldownMs: 0 } },
    });

    const ext = await connectMockExtension(daemon.port, daemon.token);
    await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);
    ext.send(WS_TYPES.EXT_HELLO, { sideChatName: 'AGY-Bridge', sideChatMatched: true });

    const injected = [];
    ext.onMessage((msg) => {
      if (msg.type !== WS_TYPES.DAEMON_CMD) return;
      if (msg.payload.cmd === 'inject_message') {
        injected.push(msg.payload.args.text);
        ext.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: {} });
      } else if (msg.payload.cmd === 'send_task') {
        ext.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: {} });
        setTimeout(() => {
          ext.send(WS_TYPES.EXT_TASK_COMPLETE, {
            taskId: msg.payload.args.taskId,
            done: true,
            reason: 'sentinel',
            content: 'Forward reply OK [AGY-DONE]',
            codeBlocks: [],
            quickReplies: [],
            elapsedMs: 90,
            messageId: 'fwd_msg_1',
          });
        }, 20);
      }
    });

    try {
      // Wait for sideChatMatched
      await waitForCondition(async () => {
        const st = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
        return st.json.extension.sideChatMatched === true;
      });

      // 1. Run 1 Forward round so telemetry has both Forward + Reverse data
      const fwd = await httpReq(daemon.url, 'POST', '/api/v1/forward/send', {
        headers: authHeaders,
        body: { prompt: 'Telemetry forward check', waitForReply: true },
      });
      assert.equal(fwd.status, 200);
      assert.equal(fwd.json.status, 'completed');

      // 2. Explicit user `/agy mode=plan ...` MUST honor `plan`
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'user:plan-1',
        rawText: '/agy mode=plan inspect downloads',
        sideChatName: 'AGY-Bridge',
      });
      await waitForCondition(() => injected.some((m) => m.includes('DONE:plan:inspect downloads')));
      assert.equal(executor.calls.length, 1);
      assert.equal(executor.calls[0].mode, 'plan');

      // 3. Redundant `extension_muse` arriving within 20s of user `/agy` MUST be suppressed as duplicate_ignored!
      const beforeDedup = daemon.stateMachine.stats.dedupSuppressed;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_muse',
        triggerMessageId: 'muse:echo-within-20s',
        rawText: '```agy-cmd\n{"id":"echo-1","action":"run","mode":"plan","prompt":"inspect downloads"}\n```',
        sideChatName: 'AGY-Bridge',
      });
      await waitForCondition(() => daemon.stateMachine.stats.dedupSuppressed > beforeDedup);
      assert.equal(executor.calls.length, 1, 'Muse echo within 20s must NOT run executor');

      // 4. Independent `extension_muse` (after cooldown clears) with allowMuseModeOverride: false MUST NOT downgrade to plan!
      daemon.reverseManager.lastUserTriggerBySideChat.clear();
      injected.length = 0;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_muse',
        triggerMessageId: 'muse:independent-1',
        rawText: '```agy-cmd\n{"id":"ind-1","action":"run","mode":"plan","prompt":"list projects"}\n```',
        sideChatName: 'AGY-Bridge',
      });
      await waitForCondition(() => injected.some((m) => m.includes('DONE:auto:list projects')));
      assert.equal(executor.calls.length, 2);
      assert.equal(executor.calls[1].mode, 'auto');

      // 5. Verify GET /api/v1/telemetry structure & numbers
      const tel = await httpReq(daemon.url, 'GET', '/api/v1/telemetry', { headers: authHeaders });
      assert.equal(tel.status, 200);
      assert.equal(tel.json.ok, true);
      assert.equal(tel.json.kpis.totalForwardRounds, 1);
      assert.equal(tel.json.kpis.forwardCompleted, 1);
      assert.equal(tel.json.kpis.totalReverseTasks, 2);
      assert.equal(tel.json.kpis.reverseCompleted, 2);
      assert.equal(tel.json.kpis.successRate, 100);
      assert.ok(tel.json.kpis.avgLatencyMs > 0);
      assert.equal(tel.json.daily7d.length, 7);
      const todayBucket = tel.json.daily7d[6];
      assert.equal(todayBucket.forward, 1);
      assert.equal(todayBucket.reverse, 2);
      assert.equal(tel.json.timeline.length, 3);
      assert.ok(tel.json.timeline.some((i) => i.direction === 'forward'));
      assert.ok(tel.json.timeline.some((i) => i.direction === 'reverse'));
    } finally {
      await ext.close();
      await daemon.stop();
    }
  });

  it('persists seenTriggerIds across restart, handles ext.page_loaded, clear-context, new-conversation, workspace guard, and CJK no-space /agy', async () => {
    const homeDir = makeTempHome();
    const executor1 = createFakeExecutor(async ({ prompt, conversationId }) => ({
      ok: true,
      status: 'completed',
      output: `RES:${conversationId || 'NEW'}:${prompt}`,
      conversationId: conversationId || 'conv-initial-1',
      exitCode: 0,
      durationMs: 10,
    }));

    const daemon1 = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      executor: executor1,
    });
    await daemon1.start();
    const token = daemon1.store.getToken();
    const authHeaders = { Authorization: `Bearer ${token}` };
    const ext1 = await connectMockExtension(daemon1.port, token);
    const relay = await connectMockDesktopRelay(daemon1.port, token);

    try {
      ext1.send(WS_TYPES.EXT_HELLO, {
        extensionId: 'ext-v21',
        version: '2.0.0',
        tabId: 77,
        url: 'https://muse.ai/chat/agy',
        title: 'Muse',
        sideChatName: 'AGY-Bridge',
        sideChatMatched: true,
        calibrated: true,
      });
      await waitForCondition(() => daemon1.wsHub.getExtensionState().sideChatMatched);

      relay.send(WS_TYPES.RELAY_HELLO, {
        version: '2.0.0',
        pid: 8888,
        lsAddress: 'localhost:4444',
        projectId: 'proj-test',
        hasAgentApi: true,
      });
      await waitForCondition(() => daemon1.wsHub.isDesktopRelayConnected());

      // Mock relay creating blank idle Desktop conversation on daemon.desktop_new_conversation
      relay.onMessage((msg) => {
        if (msg.type === 'daemon.desktop_new_conversation') {
          relay.send(WS_TYPES.RELAY_RESPONSE, {
            replyTo: msg.id,
            ok: true,
            data: { conversationId: 'desktop-blank-999', title: '[Muse] 新对话 06:00' },
          });
        }
        if (msg.type === WS_TYPES.DAEMON_DESKTOP_DISPATCH) {
          relay.send(WS_TYPES.RELAY_TASK_COMPLETE, {
            taskId: msg.payload.taskId,
            ok: true,
            status: 'completed',
            output: `DESK:${msg.payload.conversationId || 'NEW'}:${msg.payload.prompt}`,
            conversationId: msg.payload.conversationId || 'desktop-auto-1',
            durationMs: 25,
          });
        }
      });

      const injected = [];
      ext1.onMessage((msg) => {
        if (msg.type === WS_TYPES.DAEMON_CMD && msg.payload?.cmd === DAEMON_CMDS.INJECT_MESSAGE) {
          injected.push(msg.payload.args.text);
          ext1.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: { sent: true } });
        }
      });

      // 1. CJK no-space `/agy计算4545/8787` parses cleanly
      const cjkParsed = parseSlashCommand('/agy计算4545/8787');
      assert.equal(cjkParsed.matched, true);
      assert.equal(cjkParsed.prompt, '计算4545/8787');
      const cjkColon = parseSlashCommand('/agy：列出文件');
      assert.equal(cjkColon.matched, true);
      assert.equal(cjkColon.prompt, '列出文件');
      assert.equal(parseSlashCommand('/agyfoo').matched, false);

      // 2. POST /api/v1/control/new-conversation blocks disallowed workspace cwd (403)
      const badNewConv = await httpReq(daemon1.url, 'POST', '/api/v1/control/new-conversation', {
        headers: authHeaders,
        body: { cwd: 'C:\\Windows\\System32' },
      });
      assert.equal(badNewConv.status, 403);
      assert.equal(badNewConv.json.code, 'WORKSPACE_FORBIDDEN');

      // 3. POST /api/v1/control/new-conversation creates blank Desktop conversation & binds it
      const newConv = await httpReq(daemon1.url, 'POST', '/api/v1/control/new-conversation', {
        headers: authHeaders,
        body: {},
      });
      assert.equal(newConv.status, 200);
      assert.equal(newConv.json.ok, true);
      assert.equal(newConv.json.conversationId, 'desktop-blank-999');

      // Next reverse trigger reuses the newly created blank Desktop conversation
      ext1.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'user:persist-uuid-001',
        rawText: '/agy计算4545/8787',
        sideChatName: 'AGY-Bridge',
      });
      await waitForCondition(() => injected.some((m) => m.includes('DESK:desktop-blank-999:计算4545/8787')));

      // 4. POST /api/v1/control/clear-context clears cached conversation binding
      const cleared = await httpReq(daemon1.url, 'POST', '/api/v1/control/clear-context', {
        headers: authHeaders,
        body: {},
      });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.json.ok, true);
      assert.deepEqual(daemon1.reverseManager.getConversationsMap(), {});

      // 5. v3.3.0 STRICT STICKY CONVERSATION: ext.page_loaded MUST PRESERVE cached conversation context!
      daemon1.reverseManager.setConversationForSideChat('AGY-Bridge', {
        id: 'sticky-conv-001',
        mode: 'auto',
        cwd: daemon1.store.getConfig().reverse.defaultCwd,
      });
      ext1.send('ext.page_loaded', { sideChatName: 'AGY-Bridge', sideChatMatched: true });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(daemon1.reverseManager.getConversationsMap()['AGY-Bridge']?.id, 'sticky-conv-001');
    } finally {
      await relay.close();
      await ext1.close();
      await daemon1.stop();
    }

    // 6. Restart daemon on SAME homeDir -> persisted seenTriggerIds MUST block replay of 'user:persist-uuid-001'!
    const executor2 = createFakeExecutor(async () => ({ ok: true, status: 'completed', output: 'ok' }));
    const daemon2 = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      executor: executor2,
    });
    await daemon2.start();
    const authHeaders2 = { Authorization: `Bearer ${daemon2.store.getToken()}` };
    try {
      const replayRes = await httpReq(daemon2.url, 'POST', '/api/v1/reverse/dispatch', {
        headers: authHeaders2,
        body: {
          source: 'api',
          triggerMessageId: 'user:persist-uuid-001',
          prompt: 'should never replay after restart',
        },
      });
      assert.equal(replayRes.status, 200);
      assert.equal(replayRes.json.status, 'duplicate_ignored');
      assert.equal(executor2.calls.length, 0);
    } finally {
      await daemon2.stop();
    }
  });

  it('persists ext.bound_thread_learned to config.json and broadcasts daemon.config_update', async () => {
    const homeDir = makeTempHome();
    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      executor: createFakeExecutor(async () => ({ ok: true, status: 'completed', output: 'ok' })),
    });
    await daemon.start();
    const authHeaders = { Authorization: `Bearer ${daemon.token}` };
    const ext = await connectMockExtension(daemon.port, daemon.token);

    try {
      await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);

      const targetPath = '/thread/4f05e2e3-d6d8-40fb-82f8-95a26f0e9e86';
      ext.send(WS_TYPES.EXT_BOUND_THREAD_LEARNED, {
        boundSideChat: 'AGY-Bridge',
        threadPath: `${targetPath}/`,
      });

      const cfgUpdate = await ext.waitFor(
        (m) => m.type === WS_TYPES.DAEMON_CONFIG_UPDATE && m.payload?.config?.boundThreadPaths?.['agy-bridge'] === targetPath
      );
      assert.equal(cfgUpdate.payload.config.boundThreadPaths['agy-bridge'], targetPath);

      const cfgRes = await httpReq(daemon.url, 'GET', '/api/v1/config', { headers: authHeaders });
      assert.equal(cfgRes.status, 200);
      assert.equal(cfgRes.json.boundThreadPaths['agy-bridge'], targetPath);

      const diskCfg = JSON.parse(fs.readFileSync(path.join(homeDir, 'config.json'), 'utf8'));
      assert.equal(diskCfg.boundThreadPaths['agy-bridge'], targetPath);
    } finally {
      await ext.close();
      await daemon.stop();
    }
  });

  it('silentStatusPush=true (default) suppresses [AGY-STATUS] chat bubbles while delivering [AGY-RESULT] & daemon.bridge_activity', async () => {
    const homeDir = makeTempHome();
    const executor = createFakeExecutor(async () => ({ ok: true, status: 'completed', output: 'Clean final summary from Antigravity.' }));
    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      executor,
      agyHealthChecker: async () => ({ ok: true, installed: true, authenticated: true, version: 'mock' }),
      pingIntervalMs: 0,
      sseKeepaliveMs: 60000,
    });
    await daemon.start();
    const ext = await connectMockExtension(daemon.port, daemon.token);
    const injected = [];
    const activityEvents = [];
    ext.onMessage((msg) => {
      if (msg.type === WS_TYPES.DAEMON_BRIDGE_ACTIVITY) {
        activityEvents.push(msg.payload);
      }
      if (msg.type === WS_TYPES.DAEMON_CMD && msg.payload.cmd === 'inject_message') {
        injected.push(msg.payload.args.text);
        ext.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: { injected: true } });
      }
    });

    try {
      await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);
      ext.send(WS_TYPES.EXT_HELLO, { sideChatName: 'AGY-Bridge', sideChatMatched: true });
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'silent_user_1',
        rawText: '/agy verify clean mode',
        sideChatName: 'AGY-Bridge',
      });

      await waitForCondition(() => injected.some((m) => m.startsWith('[AGY-RESULT #')));
      assert.equal(injected.some((m) => m.startsWith('[AGY-STATUS')), false, 'Must NOT inject [AGY-STATUS] bubbles by default');
      assert.ok(injected.some((m) => m.includes('Clean final summary from Antigravity.')));
      assert.ok(activityEvents.length >= 1, 'Expected daemon.bridge_activity events');
    } finally {
      await ext.close();
      await daemon.stop();
    }
  });

  it('v3.3.0: enforces strict sticky conversation (across mode/cwd/stop/reset/page_loaded), mid-run steering, workspace aliases, honest stop & ground-truth audit', async () => {
    const homeDir = makeTempHome();
    const wsAlpha = path.join(homeDir, 'WorkspaceAlpha');
    const wsBeta = path.join(homeDir, 'WorkspaceBeta');
    fs.mkdirSync(wsAlpha, { recursive: true });
    fs.mkdirSync(wsBeta, { recursive: true });

    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      agyHealthChecker: async () => ({ ok: true, installed: true, authenticated: true, version: 'mock' }),
      pingIntervalMs: 0,
      sseKeepaliveMs: 60000,
    });
    await daemon.start();
    const authHeaders = { Authorization: `Bearer ${daemon.token}` };

    await httpReq(daemon.url, 'PUT', '/api/v1/config', {
      headers: authHeaders,
      body: {
        reverse: {
          executorBackend: 'desktop',
          defaultCwd: wsAlpha,
          allowedWorkspaces: [wsAlpha, wsBeta],
          allowMuseModeOverride: true,
        },
      },
    });

    const ext = await connectMockExtension(daemon.port, daemon.token);
    const relay = await connectMockDesktopRelay(daemon.port, daemon.token);
    const injected = [];
    const dispatches = [];
    const steers = [];
    const stops = [];
    const inspects = [];
    let activeTaskId = null;
    let nextStopAllStopped = false;

    ext.onMessage((msg) => {
      if (msg.type === WS_TYPES.DAEMON_CMD && msg.payload.cmd === 'inject_message') {
        injected.push(msg.payload.args.text);
        ext.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: { injected: true } });
      }
    });

    relay.onMessage((msg) => {
      if (msg.type === WS_TYPES.DAEMON_DESKTOP_DISPATCH) {
        dispatches.push(msg.payload);
        activeTaskId = msg.payload.taskId;
        const convId = msg.payload.conversationId || `sticky-conv-${dispatches.length}`;
        relay.send(WS_TYPES.RELAY_RESPONSE, { replyTo: msg.id, ok: true, data: { accepted: true, taskId: activeTaskId } });
        relay.send(WS_TYPES.RELAY_TASK_PROGRESS, {
          taskId: activeTaskId,
          conversationId: convId,
          type: 'init',
          summary: `Started ${convId}`,
        });
        if (!msg.payload.prompt.includes('HOLD_RUNNING')) {
          setTimeout(() => {
            relay.send(WS_TYPES.RELAY_TASK_COMPLETE, {
              taskId: msg.payload.taskId,
              ok: true,
              status: 'completed',
              output: `DONE:${convId}:${msg.payload.prompt}`,
              conversationId: convId,
              runState: 'RUN_STATE_IDLE',
              audit: {
                totalToolCalls: 2,
                totalCommandsRun: 1,
                filesReadCount: 1,
                filesTouched: [],
                commandsRun: [{ command: 'dir', exitCode: 0 }],
                recentActions: [{ name: 'run_command', target: 'dir', exitCode: 0 }],
              },
              otherRunningConversations: [],
              durationMs: 1200,
            });
          }, 25);
        }
      } else if (msg.type === WS_TYPES.DAEMON_DESKTOP_STEER) {
        steers.push(msg.payload);
        relay.send(WS_TYPES.RELAY_RESPONSE, {
          replyTo: msg.id,
          ok: true,
          data: {
            steered: true,
            conversationId: msg.payload.conversationId,
            runState: 'RUN_STATE_RUNNING',
            activeTaskBound: true,
          },
        });
      } else if (msg.type === WS_TYPES.DAEMON_DESKTOP_STOP) {
        stops.push(msg.payload);
        relay.send(WS_TYPES.RELAY_RESPONSE, {
          replyTo: msg.id,
          ok: true,
          data: {
            allStopped: nextStopAllStopped,
            hadRunningTargets: true,
            verifiedAt: new Date().toISOString(),
            targets: [
              {
                conversationId: 'sticky-conv-1',
                shortId: 'sticky-c',
                title: '[Muse] HOLD_RUNNING scan',
                runState: nextStopAllStopped ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING',
                stopped: nextStopAllStopped,
                lastAction: 'run_command(HipsMain.exe)',
              },
            ],
          },
        });
      } else if (msg.type === WS_TYPES.DAEMON_DESKTOP_INSPECT) {
        inspects.push(msg.payload);
        relay.send(WS_TYPES.RELAY_RESPONSE, {
          replyTo: msg.id,
          ok: true,
          data: {
            inspectedAt: new Date().toISOString(),
            boundConversation: {
              conversationId: msg.payload.boundConversationId || 'sticky-conv-1',
              shortId: 'sticky-c',
              title: '[Muse] HOLD_RUNNING scan',
              runState: 'RUN_STATE_RUNNING',
              running: true,
              totalToolCalls: 3,
              totalCommandsRun: 2,
              filesTouchedCount: 0,
              filesTouched: [],
              recentActions: [{ name: 'run_command', target: 'HipsMain.exe -scan', exitCode: 0 }],
              lastAction: 'run_command(HipsMain.exe -scan)',
            },
            runningConversations: [
              {
                conversationId: 'sticky-conv-1',
                shortId: 'sticky-c',
                title: '[Muse] HOLD_RUNNING scan',
                runState: 'RUN_STATE_RUNNING',
                totalToolCalls: 3,
                totalCommandsRun: 2,
                filesTouchedCount: 0,
                lastAction: 'run_command(HipsMain.exe -scan)',
              },
            ],
            recentConversations: [],
            activeRelayTaskIds: activeTaskId ? [activeTaskId] : [],
          },
        });
      }
    });

    try {
      await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);
      await relay.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);
      ext.send(WS_TYPES.EXT_HELLO, { sideChatName: 'AGY-Bridge', sideChatMatched: true });
      relay.send(WS_TYPES.RELAY_HELLO, { version: '2.2.0', hasAgentApi: true });
      await waitForCondition(() => daemon.wsHub.isDesktopRelayConnected());

      // 1. Start a long-running task (creates sticky-conv-1)
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_muse',
        triggerMessageId: 'muse:hold-1',
        sideChatName: 'AGY-Bridge',
        command: { kind: 'muse_cmd', action: 'run', prompt: 'HOLD_RUNNING scan virus', mode: 'auto' },
        prompt: 'HOLD_RUNNING scan virus',
      });
      await waitForCondition(() => daemon.stateMachine.lockState === 'REVERSE_BUSY' && dispatches.length === 1);
      await waitForCondition(() => daemon.reverseManager.getConversationsMap()['AGY-Bridge']?.id === 'sticky-conv-1');

      // 2. Mid-run steering while REVERSE_BUSY: follow-up injects into sticky-conv-1 (ZERO new conversations!)
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_muse',
        triggerMessageId: 'muse:steer-1',
        sideChatName: 'AGY-Bridge',
        command: { kind: 'muse_cmd', action: 'run', prompt: '不要乱删东西，只是检测', mode: 'plan', cwd: 'WorkspaceBeta' },
        prompt: '不要乱删东西，只是检测',
        mode: 'plan',
        cwd: 'WorkspaceBeta',
      });
      await waitForCondition(() => steers.length === 1);
      assert.equal(dispatches.length, 1, 'Mid-run steer MUST NOT dispatch a second conversation');
      assert.equal(steers[0].conversationId, 'sticky-conv-1');
      assert.equal(steers[0].cwd, wsBeta, 'Short folder alias WorkspaceBeta must resolve cleanly');
      await waitForCondition(() => injected.some((m) => m.includes('实时注入正在运行的 Antigravity 对话')));

      // 3. Ground-truth inspect while running (both via Muse action and HTTP GET /api/v1/reverse/inspect)
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_muse',
        triggerMessageId: 'muse:inspect-1',
        sideChatName: 'AGY-Bridge',
        command: { kind: 'control', action: 'inspect', controlAction: 'inspect' },
        controlAction: 'inspect',
      });
      await waitForCondition(() => injected.some((m) => m.includes('正在运行') && m.includes('HipsMain.exe')));

      const httpInspect = await httpReq(daemon.url, 'GET', '/api/v1/reverse/inspect', { headers: authHeaders });
      assert.equal(httpInspect.status, 200);
      assert.equal(httpInspect.json.desktop.runningConversations.length, 1);

      // 4. Honest Soft-Stop when Antigravity STILL RUN_STATE_RUNNING -> MUST warn (NEVER lie!), preserve conversation, stay IDLE!
      injected.length = 0;
      nextStopAllStopped = false;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_muse',
        triggerMessageId: 'muse:stop-unconfirmed',
        sideChatName: 'AGY-Bridge',
        command: { kind: 'control', action: 'stop', controlAction: 'stop' },
        controlAction: 'stop',
      });
      await waitForCondition(() => injected.some((m) => m.includes('仍在运行中，尚未完全停止')));
      assert.equal(daemon.stateMachine.lockState, 'IDLE', 'Soft-stop must NOT deadlock into ABORTED');
      assert.equal(daemon.reverseManager.getConversationsMap()['AGY-Bridge']?.id, 'sticky-conv-1');

      // 5. Switch workspace via `/agy cwd WorkspaceAlpha` -> keeps SAME sticky-conv-1!
      injected.length = 0;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'user:cwd-1',
        sideChatName: 'AGY-Bridge',
        rawText: '/agy cwd WorkspaceAlpha',
      });
      await waitForCondition(() => injected.some((m) => m.includes('已切换当前工作目录为') && m.includes('未新开对话')));
      assert.equal(daemon.reverseManager.getConversationsMap()['AGY-Bridge']?.id, 'sticky-conv-1');
      assert.equal(daemon.reverseManager.getActiveCwdForSideChat('AGY-Bridge'), wsAlpha);

      // 6. Next normal task (even with different mode!) STILL reuses sticky-conv-1 AND appends compact 1-line [审计 ...] by default!
      injected.length = 0;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_muse',
        triggerMessageId: 'muse:followup-after-stop',
        sideChatName: 'AGY-Bridge',
        command: { kind: 'muse_cmd', action: 'run', prompt: '确认只读结果', mode: 'plan' },
        prompt: '确认只读结果',
        mode: 'plan',
      });
      await waitForCondition(() => injected.some((m) => m.includes('DONE:sticky-conv-1:确认只读结果')));
      assert.equal(dispatches.length, 2);
      assert.equal(dispatches[1].conversationId, 'sticky-conv-1', 'Must strictly reuse sticky-conv-1 across stop/cwd/mode!');
      assert.ok(injected.some((m) => m.includes('[审计 sticky-c · IDLE ·') && m.includes('2工具/1命令/0改文件]')));
      assert.equal(
        injected.some((m) => m.includes('[真实执行审计 · transcript.jsonl 底层核验]')),
        false,
        'Clean read-only task should use 1-line compact audit by default'
      );

      // 6b. Instant bypass forwarding for waiting_question & waiting_approval + auto-expand audit on modified files + Chinese folder aliases!
      const wsDownloads = path.join(homeDir, 'Downloads');
      fs.mkdirSync(wsDownloads, { recursive: true });
      await httpReq(daemon.url, 'PUT', '/api/v1/config', {
        headers: authHeaders,
        body: { reverse: { allowedWorkspaces: [wsAlpha, wsBeta, wsDownloads] } },
      });
      injected.length = 0;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'user:cwd-cn-downloads',
        sideChatName: 'AGY-Bridge',
        rawText: '/agy cwd 下载文件夹',
      });
      await waitForCondition(() => injected.some((m) => m.includes('已切换当前工作目录为') && m.includes('Downloads')));
      assert.equal(daemon.reverseManager.getActiveCwdForSideChat('AGY-Bridge'), wsDownloads);

      // Trigger a running task that emits waiting_question + waiting_approval, then finishes with modified file
      injected.length = 0;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_muse',
        triggerMessageId: 'muse:hold-question-1',
        sideChatName: 'AGY-Bridge',
        command: { kind: 'muse_cmd', action: 'run', prompt: 'HOLD_RUNNING interactive choice', mode: 'auto' },
        prompt: 'HOLD_RUNNING interactive choice',
      });
      await waitForCondition(() => dispatches.length === 3 && activeTaskId);
      relay.send(WS_TYPES.RELAY_TASK_PROGRESS, {
        taskId: activeTaskId,
        conversationId: 'sticky-conv-1',
        type: 'waiting_question',
        summary: '❓ Antigravity 正在等待你的选择：\n1. A. 红色方案\n2. B. 蓝色方案',
      });
      await waitForCondition(() => injected.some((m) => m.includes('A. 红色方案') && m.includes('B. 蓝色方案')));

      relay.send(WS_TYPES.RELAY_TASK_PROGRESS, {
        taskId: activeTaskId,
        conversationId: 'sticky-conv-1',
        type: 'waiting_approval',
        summary: '🔔 审批/等待提醒：Antigravity 在工具 run_command 已停留 25s',
      });
      await waitForCondition(() => injected.some((m) => m.includes('审批/等待提醒')));

      relay.send(WS_TYPES.RELAY_TASK_COMPLETE, {
        taskId: activeTaskId,
        ok: true,
        status: 'completed',
        output: 'MODIFIED_DONE',
        conversationId: 'sticky-conv-1',
        runState: 'RUN_STATE_IDLE',
        audit: {
          totalToolCalls: 2,
          totalCommandsRun: 0,
          filesReadCount: 1,
          filesTouched: ['src/demo.js'],
          commandsRun: [],
          recentActions: [],
        },
        otherRunningConversations: [],
        durationMs: 1500,
      });
      await waitForCondition(() =>
        injected.some((m) => m.includes('MODIFIED_DONE') && m.includes('[真实执行审计 · transcript.jsonl 底层核验]') && m.includes('src/demo.js'))
      );

      // 7. ONLY explicit `/agy new` clears the binding and opens a brand-new conversation!
      injected.length = 0;
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'user:new-conv-explicit',
        sideChatName: 'AGY-Bridge',
        rawText: '/agy new 全新独立任务',
      });
      await waitForCondition(() => dispatches.length === 4);
      assert.equal(dispatches[3].newConversation, true);
      assert.equal(dispatches[3].conversationId, undefined);
      await waitForCondition(() => injected.some((m) => m.includes('DONE:sticky-conv-4:全新独立任务')));
    } finally {
      await relay.close();
      await ext.close();
      await daemon.stop();
    }
  });
});

describe('Bridge Daemon: Muse Memory Protocol Auto-Sync & Real-Time Option Micro-Hints (v3.3.1)', () => {
  it('auto-syncs compact protocol to Muse memory on fresh connect, persists syncedProtocolVersion, supports /agy sync & REST endpoint, and appends option hints only when choices appear', async () => {
    const promptText = buildMuseMemoryBootstrapPrompt({
      boundSideChat: 'AGY-Bridge',
      allowedWorkspaces: ['D:\\Projects\\MyApp', 'C:\\Users\\Demo\\Downloads'],
    });
    assert.match(promptText, new RegExp(`Antigravity Bridge 协议 v${MUSE_PROTOCOL_VERSION.replace(/\./g, '\\.')}`));
    assert.match(promptText, /记忆/);
    assert.match(promptText, /严禁改动你的「人设」/);
    assert.match(promptText, /其他（自定义输入）/);
    assert.match(promptText, /逐题弹卡片/);

    assert.equal(detectRemoteOptionsHint('任务已完成，共读取 2 个文件。'), '');
    assert.match(
      detectRemoteOptionsHint('请选择方案：\n- A. 红色\n- B. 蓝色\n- C. 绿色\n- 其他（自定义输入）'),
      /\[Muse呈现提示:.*其他（自定义输入）/
    );
    assert.match(
      detectRemoteOptionsHint(
        '问题 1/5：配色\n- A. 蓝\n- B. 红\n问题 2/5：字号\n- A. 小\n- B. 大\n问题 5/5：格式\n- A. MD\n- B. PDF'
      ),
      /\[Muse呈现提示: 共5题.*1\/5→5\/5/
    );

    assert.equal(parseSlashCommand('/agy sync').command, 'sync');
    assert.equal(parseSlashCommand('/agy sync-protocol').command, 'sync');

    const homeDir = makeTempHome();
    const sentForwardTasks = [];
    const injectedMsgs = [];

    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      autoProtocolSyncDelayMs: 60,
      executor: createFakeExecutor(async (opts) => ({
        ok: true,
        status: 'completed',
        output: opts.prompt.includes('CHOICE')
          ? '请选择颜色：\n- A. 冰川蓝\n- B. 极光紫\n- C. 琥珀金\n- D. 翡翠绿\n- E. 玫瑰粉\n- 其他（自定义输入）'
          : '普通纯文本回复，没有任何选项。',
        conversationId: 'conv-hint-1',
        exitCode: 0,
        durationMs: 25,
      })),
    });
    await daemon.start();
    const authHeaders = { Authorization: `Bearer ${daemon.token}` };
    await httpReq(daemon.url, 'PUT', '/api/v1/config', {
      headers: authHeaders,
      body: { forward: { sendCooldownMs: 0 } },
    });
    const ext = await connectMockExtension(daemon.port, daemon.token);
    await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);

    ext.onMessage((msg) => {
      if (msg.type !== WS_TYPES.DAEMON_CMD) return;
      const { cmd, args } = msg.payload;
      if (cmd === DAEMON_CMDS.SEND_TASK) {
        const text = String(args?.text || '');
        sentForwardTasks.push(text);
        ext.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: { accepted: true } });
        setTimeout(() => {
          ext.send(WS_TYPES.EXT_TASK_COMPLETE, {
            taskId: args.taskId,
            done: true,
            reason: 'sentinel',
            content: '已写入记忆小节 Antigravity Bridge 协议 v3.3.1，未触碰人设。',
            codeBlocks: [],
            quickReplies: [],
            elapsedMs: 30,
            messageId: `muse_sync_${sentForwardTasks.length}`,
          });
        }, 20);
      } else if (cmd === DAEMON_CMDS.INJECT_MESSAGE) {
        injectedMsgs.push(String(args?.text || ''));
        ext.send(WS_TYPES.EXT_RESPONSE, { replyTo: msg.id, ok: true, data: { injected: true } });
      }
    });

    try {
      // Connect calibrated AGY-Bridge side chat -> triggers automatic 1-time memory bootstrap!
      ext.send(WS_TYPES.EXT_HELLO, {
        extensionId: 'ext-sync-test',
        tabId: 77,
        url: 'https://muse.ai/thread/test',
        title: 'Hatch',
        sideChatName: 'AGY-Bridge',
        sideChatMatched: true,
        calibrated: true,
        busy: false,
      });

      await waitForCondition(() => sentForwardTasks.length === 1, 3000);
      assert.match(sentForwardTasks[0], /Antigravity Bridge 协议写入\/更新指令/);

      // Wait until syncedProtocolVersion persists & status shows upToDate: true
      await waitForCondition(async () => {
        const st = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
        return st.json?.protocolSync?.upToDate === true;
      }, 3000);

      // Non-forced sync returns already_synced without re-sending to Muse
      const noopRes = await httpReq(daemon.url, 'POST', '/api/v1/control/sync-protocol', {
        headers: authHeaders,
        body: { force: false },
      });
      assert.equal(noopRes.status, 200);
      assert.equal(noopRes.json.status, 'already_synced');
      assert.equal(sentForwardTasks.length, 1);

      // Explicit `/agy sync` forces a clean refresh into Muse memory
      ext.send(WS_TYPES.EXT_REVERSE_TRIGGER, {
        source: 'extension_user',
        triggerMessageId: 'user:slash-sync-1',
        sideChatName: 'AGY-Bridge',
        rawText: '/agy sync',
      });
      await waitForCondition(() => sentForwardTasks.length === 2, 3000);
      await waitForCondition(async () => {
        const st = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
        return st.json?.lockState === 'IDLE' && st.json?.protocolSync?.inFlight === false;
      }, 3000);

      // Reverse task WITH choices gets 1-line [Muse呈现提示], plain task does NOT
      injectedMsgs.length = 0;
      const dChoice = await httpReq(daemon.url, 'POST', '/api/v1/reverse/dispatch', {
        headers: authHeaders,
        body: { source: 'extension_muse', prompt: 'CHOICE test', injectReply: true },
      });
      assert.equal(dChoice.status, 200);
      await waitForCondition(() =>
        injectedMsgs.some((m) => m.includes('E. 玫瑰粉') && m.includes('[Muse呈现提示:'))
      );

      injectedMsgs.length = 0;
      const dPlain = await httpReq(daemon.url, 'POST', '/api/v1/reverse/dispatch', {
        headers: authHeaders,
        body: { source: 'extension_muse', prompt: 'PLAIN test', injectReply: true },
      });
      assert.equal(dPlain.status, 200);
      await waitForCondition(() => injectedMsgs.some((m) => m.includes('普通纯文本回复')));
      assert.equal(
        injectedMsgs.some((m) => m.includes('[Muse呈现提示:')),
        false,
        'Plain reply without choices must not append option hint'
      );
    } finally {
      await ext.close();
      await daemon.stop();
    }
  });

  it('auto-creates AGY-Bridge side chat on brand-new install when missing in sidebar, and NEVER duplicates when it already exists', async () => {
    const homeDir = makeTempHome();
    const ensureCalls = [];
    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      autoProtocolSyncDelayMs: 60,
      executor: createFakeExecutor(async () => ({ ok: true, status: 'completed', output: 'ok', exitCode: 0 })),
    });
    await daemon.start();
    const authHeaders = { Authorization: `Bearer ${daemon.token}` };
    const ext = await connectMockExtension(daemon.port, daemon.token);
    await ext.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);

    ext.onMessage((msg) => {
      if (msg.type !== WS_TYPES.DAEMON_CMD) return;
      if (msg.payload.cmd === DAEMON_CMDS.ENSURE_SIDE_CHAT) {
        ensureCalls.push(msg.payload.args);
        ext.send(WS_TYPES.EXT_RESPONSE, {
          replyTo: msg.id,
          ok: true,
          data: {
            status: 'created',
            created: true,
            renamed: true,
            threadPath: '/thread/auto-created-001',
            sideChatName: 'AGY-Bridge',
            bootstrapped: true,
          },
        });
      }
    });

    try {
      // Brand-new user on 主聊天 with NO AGY-Bridge in sidebar and visible '+' button -> auto-creates & syncs!
      ext.send(WS_TYPES.EXT_HELLO, {
        extensionId: 'ext-fresh-install',
        tabId: 88,
        url: 'https://muse.ai/',
        title: 'Hatch',
        sideChatName: '主聊天',
        sideChatMatched: false,
        hasBoundSideChatInSidebar: false,
        canCreateSideChat: true,
        calibrated: true,
        busy: false,
      });

      await waitForCondition(() => ensureCalls.length === 1, 3000);
      assert.equal(ensureCalls[0].target, 'AGY-Bridge');
      assert.match(ensureCalls[0].bootstrapPrompt, /Antigravity Bridge 协议写入\/更新指令/);

      await waitForCondition(async () => {
        const st = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
        return st.json?.protocolSync?.upToDate === true;
      }, 3000);
    } finally {
      await ext.close();
      await daemon.stop();
    }

    // Existing user chatting in 主聊天 who ALREADY has AGY-Bridge in sidebar -> must NEVER auto-create or interrupt!
    const homeDir2 = makeTempHome();
    const ensureCalls2 = [];
    const daemon2 = await createBridgeServer({
      homeDir: homeDir2,
      port: 0,
      pingIntervalMs: 0,
      autoProtocolSyncDelayMs: 60,
      executor: createFakeExecutor(async () => ({ ok: true, status: 'completed', output: 'ok', exitCode: 0 })),
    });
    await daemon2.start();
    const ext2 = await connectMockExtension(daemon2.port, daemon2.token);
    await ext2.waitFor((m) => m.type === WS_TYPES.DAEMON_WELCOME);
    ext2.onMessage((msg) => {
      if (msg.type === WS_TYPES.DAEMON_CMD && msg.payload.cmd === DAEMON_CMDS.ENSURE_SIDE_CHAT) {
        ensureCalls2.push(msg.payload.args);
      }
    });
    try {
      ext2.send(WS_TYPES.EXT_HELLO, {
        extensionId: 'ext-existing-main',
        tabId: 89,
        url: 'https://muse.ai/',
        title: 'Hatch',
        sideChatName: '主聊天',
        sideChatMatched: false,
        hasBoundSideChatInSidebar: true,
        canCreateSideChat: true,
        calibrated: true,
        busy: false,
      });
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(ensureCalls2.length, 0, 'Must never auto-create or interrupt main chat when AGY-Bridge already exists');
    } finally {
      await ext2.close();
      await daemon2.stop();
    }
  });
});

describe('Bridge Daemon: In-Dashboard Auto-Update Checker & SHA-256 Verified Upgrader (v3.3.2)', () => {
  it('compares semver, validates official GitHub HTTPS URLs, parses SHA256SUMS, and enforces SHA-256 integrity', async () => {
    assert.equal(compareSemver('v3.3.2', '3.3.1'), 1);
    assert.equal(compareSemver('3.3.2', 'v3.3.2'), 0);
    assert.equal(compareSemver('3.3.2-rc.1', '3.3.2'), -1);
    assert.equal(compareSemver('3.10.0', '3.3.9'), 1);

    assert.equal(isAllowedDownloadUrl('https://github.com/kaite0481/antigravity-muse-bridge/releases/download/v3.3.2/antigravity-muse-bridge-installer.exe'), true);
    assert.equal(isAllowedDownloadUrl('https://objects.githubusercontent.com/some/file.exe'), true);
    assert.equal(isAllowedDownloadUrl('http://github.com/insecure.exe'), false);
    assert.equal(isAllowedDownloadUrl('https://evil.example.com/fake.exe'), false);

    const fakeExe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(120 * 1024, 0x41)]);
    const validSha = crypto.createHash('sha256').update(fakeExe).digest('hex');
    const badSha = '0'.repeat(64);

    assert.equal(parseAssetDigest(`sha256:${validSha.toUpperCase()}`), validSha);
    assert.equal(parseAssetDigest('md5:1234'), null);
    const sumsMap = parseSha256Sums(`${validSha}  ${INSTALLER_ASSET_NAME}\n`);
    assert.equal(sumsMap.get(INSTALLER_ASSET_NAME), validSha);

    const logsDir = path.join(makeTempHome(), 'logs');

    // 1. Tampered payload MUST be rejected & deleted before launch
    let tamperedLaunched = false;
    const tamperedUpdater = new BridgeUpdater({
      currentVersion: '3.3.1',
      logsDir,
      fetchJson: async () => ({
        tag_name: 'v3.4.0',
        name: 'v3.4.0',
        html_url: 'https://github.com/kaite0481/antigravity-muse-bridge/releases/tag/v3.4.0',
        body: '## Highlights\n- Security fix',
        published_at: '2026-12-31T02:00:00Z',
        assets: [
          {
            name: INSTALLER_ASSET_NAME,
            size: fakeExe.length,
            digest: `sha256:${badSha}`,
            browser_download_url: 'https://github.com/kaite0481/antigravity-muse-bridge/releases/download/v3.4.0/antigravity-muse-bridge-installer.exe',
          },
        ],
      }),
      downloadFile: async (_url, dest) => {
        fs.writeFileSync(dest, fakeExe);
      },
      launchInstaller: () => {
        tamperedLaunched = true;
      },
    });
    const chkBad = await tamperedUpdater.checkForUpdates({ force: true });
    assert.equal(chkBad.hasUpdate, true);
    assert.equal(chkBad.latestVersion, '3.4.0');
    const applyBad = await tamperedUpdater.applyUpdate({ restartAntigravity: true });
    assert.equal(applyBad.ok, false);
    assert.match(applyBad.error, /SHA-256/);
    assert.equal(tamperedLaunched, false, 'Must NEVER execute installer on SHA-256 mismatch');

    // 2. Verified payload passes SHA-256 & invokes detached launcher via HTTP API
    const launchCalls = [];
    const goodUpdater = new BridgeUpdater({
      currentVersion: '3.3.1',
      logsDir,
      fetchJson: async () => ({
        tag_name: 'v3.3.2',
        name: 'v3.3.2 Auto-Update',
        html_url: 'https://github.com/kaite0481/antigravity-muse-bridge/releases/tag/v3.3.2',
        body: '- In-dashboard auto-update check & one-click upgrade',
        published_at: '2026-12-31T02:00:00Z',
        assets: [
          {
            name: INSTALLER_ASSET_NAME,
            size: fakeExe.length,
            digest: `sha256:${validSha}`,
            browser_download_url: 'https://github.com/kaite0481/antigravity-muse-bridge/releases/download/v3.3.2/antigravity-muse-bridge-installer.exe',
          },
          {
            name: 'SHA256SUMS.txt',
            browser_download_url: 'https://github.com/kaite0481/antigravity-muse-bridge/releases/download/v3.3.2/SHA256SUMS.txt',
          },
        ],
      }),
      fetchText: async () => `${validSha}  ${INSTALLER_ASSET_NAME}\n`,
      downloadFile: async (_url, dest, { onProgress }) => {
        onProgress?.(0.5, fakeExe.length / 2, fakeExe.length);
        fs.writeFileSync(dest, fakeExe);
        onProgress?.(1, fakeExe.length, fakeExe.length);
      },
      launchInstaller: (opts) => {
        launchCalls.push(opts);
        return { pid: 99999 };
      },
    });

    const homeDir = makeTempHome();
    const daemon = await createBridgeServer({
      homeDir,
      port: 0,
      pingIntervalMs: 0,
      updater: goodUpdater,
      executor: createFakeExecutor(async () => ({ ok: true, status: 'completed', output: 'ok', exitCode: 0 })),
    });
    await daemon.start();
    const authHeaders = { Authorization: `Bearer ${daemon.token}` };
    try {
      const checkRes = await httpReq(daemon.url, 'POST', '/api/v1/control/check-update', {
        headers: authHeaders,
        body: { force: true },
      });
      assert.equal(checkRes.status, 200);
      assert.equal(checkRes.json.ok, true);
      assert.equal(checkRes.json.update.hasUpdate, true);
      assert.equal(checkRes.json.update.latestVersion, '3.3.2');

      const stRes = await httpReq(daemon.url, 'GET', '/api/v1/status', { headers: authHeaders });
      assert.equal(stRes.status, 200);
      assert.equal(stRes.json.version, '3.3.1');
      assert.equal(stRes.json.update.status, 'available');

      const applyRes = await httpReq(daemon.url, 'POST', '/api/v1/control/apply-update', {
        headers: authHeaders,
        body: { restartAntigravity: true },
      });
      assert.equal(applyRes.status, 200);
      assert.equal(applyRes.json.ok, true);
      assert.equal(applyRes.json.started, true);
      assert.equal(applyRes.json.sha256, validSha);
      assert.equal(launchCalls.length, 1);
      assert.equal(launchCalls[0].restartAntigravity, true);
      assert.equal(fs.existsSync(launchCalls[0].installerPath), true);
      fs.rmSync(path.dirname(launchCalls[0].installerPath), { recursive: true, force: true });
    } finally {
      await daemon.stop();
    }
  });
});
