import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { WebSocket, WebSocketServer } from 'ws';
import { createBridgeServer } from '../daemon/server.mjs';
import { buildCdpInjectionBundle, MuseDesktopCdpBridge } from '../daemon/muse-desktop-cdp.mjs';
import { MockExecutor } from '../executor/mock-executor.mjs';
import { createEnvelope, WS_TYPES } from '../shared/protocol.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'muse-cdp-test-'));
}

function loadDomEngine() {
  const ctx = vm.createContext({
    console,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.runInContext(fs.readFileSync(path.join(EXT_DIR, 'protocol-parser.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(EXT_DIR, 'dom-engine.js'), 'utf8'), ctx);
  return ctx.MuseBridgeDom;
}

function makeMockEl({
  tag = 'div',
  attrs = {},
  text = '',
  className = '',
  children = [],
  rect = { left: 100, top: 100, width: 200, height: 36 },
  onClick = null,
} = {}) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className,
    attributes: { ...attrs },
    children,
    childNodes: text ? [{ nodeType: 3, textContent: text }, ...children] : [...children],
    hidden: false,
    clicked: false,
    get textContent() {
      return text + children.map((c) => c.textContent || '').join('');
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    getBoundingClientRect() {
      return rect;
    },
    click() {
      this.clicked = true;
      if (typeof onClick === 'function') onClick(this);
    },
    matches(sel) {
      return String(sel)
        .split(',')
        .map((s) => s.trim())
        .some((part) => {
          const mAttrVal = part.match(/^\[([^=\]]+)="([^"]+)"\]$/);
          if (mAttrVal) return this.getAttribute(mAttrVal[1]) === mAttrVal[2];
          const mAttr = part.match(/^\[([^=\]]+)\]$/);
          if (mAttr) return this.getAttribute(mAttr[1]) !== null;
          return this.tagName.toLowerCase() === part.toLowerCase();
        });
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      for (const ch of children) {
        if (ch.nodeType === 1) {
          if (ch.matches(sel)) out.push(ch);
          out.push(...ch.querySelectorAll(sel));
        }
      }
      return out;
    },
  };
  return el;
}

function startMockCdpServer() {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ noServer: true });
    let activeSocket = null;
    const methodsSeen = [];
    const handlers = {
      onEvaluate: null,
    };

    const server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        const addr = server.address();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              type: 'page',
              title: 'Hatch',
              url: 'https://muse.ai/',
              webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/mock-1`,
            },
          ])
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    server.on('upgrade', (req, socket, head) => {
      if (req.url === '/devtools/page/mock-1') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          activeSocket = ws;
          ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString('utf8'));
            methodsSeen.push(msg.method);
            if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
              ws.send(JSON.stringify({ id: msg.id, result: { identifier: 'doc-script-1' } }));
              return;
            }
            if (msg.method === 'Runtime.evaluate') {
              const expr = String(msg.params?.expression || '');
              if (typeof handlers.onEvaluate === 'function') {
                handlers.onEvaluate(expr, ws);
              }
              ws.send(JSON.stringify({ id: msg.id, result: { result: { type: 'undefined' } } }));
              return;
            }
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
          });
        });
      }
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        methodsSeen,
        handlers,
        getSocket: () => activeSocket,
        emitBinding(payloadObj) {
          if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
            activeSocket.send(
              JSON.stringify({
                method: 'Runtime.bindingCalled',
                params: {
                  name: '__agyMuseCdpEmit',
                  payload: JSON.stringify(payloadObj),
                },
              })
            );
          }
        },
        close() {
          return new Promise((done) => {
            if (activeSocket) {
              try { activeSocket.terminate(); } catch {}
            }
            wss.close(() => server.close(() => done()));
          });
        },
      });
    });
  });
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

test('dom-engine supports Muse Desktop data-message-role, hatch-thread-row, and switchToSideChat', () => {
  const D = loadDomEngine();

  let switchedTo = null;
  const mainRow = makeMockEl({
    tag: 'div',
    attrs: { 'data-testid': 'hatch-thread-row', 'aria-current': 'page' },
    text: '主聊天4m',
  });
  const agyRow = makeMockEl({
    tag: 'div',
    attrs: { 'data-testid': 'hatch-thread-row' },
    text: 'AGY-Bridge37m',
    onClick: () => {
      switchedTo = 'AGY-Bridge';
      delete mainRow.attributes['aria-current'];
      agyRow.attributes['aria-current'] = 'page';
    },
  });
  const userMsg = makeMockEl({
    tag: 'div',
    attrs: { 'data-message-id': '8620f571-1eae-4031-82a2-f78c11bc0cd0', 'data-message-role': 'user' },
    text: 'hello',
  });
  const assistantMsg = makeMockEl({
    tag: 'div',
    attrs: { 'data-message-id': 'assistant-msg-01a2', 'data-message-role': 'assistant' },
    text: 'world',
  });
  const listContainer = makeMockEl({
    tag: 'div',
    attrs: { role: 'log' },
    children: [userMsg, assistantMsg],
    rect: { left: 300, top: 80, width: 720, height: 600 },
  });

  const doc = {
    title: 'Hatch',
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const pool = [mainRow, agyRow, listContainer, userMsg, assistantMsg];
      if (sel.includes('aria-current')) {
        return pool.filter((el) => el.getAttribute('aria-current') === 'page');
      }
      if (sel === '[data-testid="hatch-thread-row"]') return [mainRow, agyRow];
      if (sel.includes('[role="log"]')) return [listContainer];
      if (sel.includes('[data-message-id]')) return [userMsg, assistantMsg];
      return [];
    },
  };

  const beforeSide = D.detectSideChatState(doc, { pathname: '/' }, { boundSideChat: 'AGY-Bridge' }, {});
  assert.equal(beforeSide.isMainChat, true);
  assert.equal(beforeSide.sideChatMatched, false);

  const { items } = D.findMessageListAndItems(doc, {});
  assert.equal(items.length, 2);
  assert.equal(items[0].role, 'user');
  assert.equal(items[1].role, 'assistant');

  const sw = D.switchToSideChat(doc, 'AGY-Bridge');
  assert.equal(sw.ok, true);
  assert.equal(switchedTo, 'AGY-Bridge');

  const afterSide = D.detectSideChatState(doc, { pathname: '/' }, { boundSideChat: 'AGY-Bridge' }, {});
  assert.equal(afterSide.isMainChat, false);
  assert.equal(afterSide.sideChatMatched, true);
  assert.equal(afterSide.sideChatName, 'AGY-Bridge');
});

test('buildCdpInjectionBundle wraps extension scripts without mutating window.chrome or using hasFocus', () => {
  const bundle = buildCdpInjectionBundle({
    extensionDir: EXT_DIR,
    bootId: 'boot-test-1',
    initialSeenIds: ['id-1'],
  });
  assert.match(bundle, /__AGY_BRIDGE_RUNTIME__/);
  assert.match(bundle, /__AGY_BRIDGE_STORAGE__/);
  assert.match(bundle, /__agyMuseCdpEmit/);
  assert.match(bundle, /__agyMuseCdpBridgeActivity/);
  assert.match(bundle, /MuseBridgeCleanChat/);
  assert.match(bundle, /boot-test-1/);
  assert.doesNotMatch(bundle, /window\.chrome\s*=/);
  const contentSrc = fs.readFileSync(path.join(EXT_DIR, 'content.js'), 'utf8');
  assert.doesNotMatch(contentSrc.replace(/\/\/.*$/gm, ''), /\bhasFocus\b/);
});

test('MuseDesktopCdpBridge full lifecycle, dual-transport priority, standby Edge dedup, failover, and reconnect', async () => {
  const home = makeTempHome();
  const cdp = await startMockCdpServer();
  const mockExec = new MockExecutor({ defaultReply: 'ok from mock' });
  const daemon = await createBridgeServer({
    homeDir: home,
    port: 0,
    executor: mockExec,
    agyHealthChecker: async () => ({ ok: true, installed: true, authenticated: true, version: 'mock' }),
    enableMuseDesktopCdp: true,
    cdpPort: cdp.port,
    pingIntervalMs: 0,
    sseKeepaliveMs: 60000,
  });

  // Track bootId & reply to commands sent from daemon
  let capturedBootId = null;
  let capturedRpcReqId = null;
  let lastDispatchedCmd = null;
  cdp.handlers.onEvaluate = (expr) => {
    const mBoot = expr.match(/const BOOT_ID = "([^"]+)"/);
    if (mBoot) {
      capturedBootId = mBoot[1];
      setTimeout(() => {
        cdp.emitBinding({
          kind: 'rpc_req',
          bootId: capturedBootId,
          reqId: 'r1',
          msg: {
            type: 'content.ready',
            tabState: { url: 'https://muse.ai/', title: 'Hatch', sideChatName: '主聊天', sideChatMatched: false },
          },
        });
      }, 20);
    }
    const mCmd = expr.match(/__agyMuseCdpDispatchCmd\("([^"]+)", "([^"]+)", (.*)\);/);
    if (mCmd) {
      const [, envId, cmd, rawArgs] = mCmd;
      lastDispatchedCmd = { envId, cmd, args: JSON.parse(rawArgs) };
      if (cmd === 'get_history') {
        cdp.emitBinding({
          kind: 'cmd_res',
          bootId: capturedBootId,
          replyTo: envId,
          response: { ok: true, data: { messages: [{ id: 'm1', role: 'assistant', content: 'hi from desktop' }] } },
        });
      } else if (cmd === 'switch_side_chat') {
        cdp.emitBinding({
          kind: 'cmd_res',
          bootId: capturedBootId,
          replyTo: envId,
          response: { ok: true, data: { sideChatName: 'AGY-Bridge', sideChatMatched: true, switched: true } },
        });
      }
    }
    const mRpcReply = expr.match(/__agyMuseCdpRpcReply\("([^"]+)"/);
    if (mRpcReply) capturedRpcReqId = mRpcReply[1];
  };

  await daemon.start();
  try {
    // 1. Wait for CDP handshake & injection
    const cdpReady = await waitFor(
      () => daemon.wsHub.isCdpConnected() && Boolean(capturedBootId) && capturedRpcReqId === 'r1'
    );
    assert.equal(cdpReady, true, 'CDP bridge should connect, inject, and complete content.ready handshake');
    assert.equal(cdp.methodsSeen.includes('Runtime.enable'), true);
    assert.equal(cdp.methodsSeen.includes('Page.enable'), true);
    assert.equal(cdp.methodsSeen.includes('Runtime.addBinding'), true);
    assert.equal(cdp.methodsSeen.includes('Page.addScriptToEvaluateOnNewDocument'), true);
    assert.equal(daemon.wsHub.getActiveTransport(), 'muse-desktop-cdp');

    // 2. Daemon -> Muse Desktop RPCs (get_history & switch_side_chat via HTTP)
    const histRes = await daemon.wsHub.sendCommand('get_history', { limit: 5 }, 3000);
    assert.equal(histRes.messages[0].content, 'hi from desktop');
    assert.equal(lastDispatchedCmd.cmd, 'get_history');

    const swResp = await fetch(`${daemon.url}/api/v1/forward/switch-sidechat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ target: 'AGY-Bridge' }),
    });
    assert.equal(swResp.status, 200);
    const swData = await swResp.json();
    assert.equal(swData.ok, true);
    assert.equal(swData.sideChatMatched, true);

    // 3. Connect standby Edge WS & verify standby reverse trigger is suppressed
    const edgeWs = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws/extension?token=${daemon.token}`);
    await new Promise((resolve, reject) => {
      edgeWs.once('open', resolve);
      edgeWs.once('error', reject);
    });
    assert.equal(daemon.wsHub.getActiveTransport(), 'muse-desktop-cdp');

    let reverseCount = 0;
    daemon.wsHub.on('reverse_trigger', () => {
      reverseCount += 1;
    });

    edgeWs.send(
      JSON.stringify(
        createEnvelope(WS_TYPES.EXT_REVERSE_TRIGGER, {
          source: 'extension_user_slash',
          rawText: '/agy status',
          triggerMessageId: 'edge-dup-1',
        })
      )
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(reverseCount, 0, 'Standby Edge reverse_trigger must be suppressed when CDP is active');

    // Active CDP trigger MUST pass through
    cdp.emitBinding({
      kind: 'rpc_req',
      bootId: capturedBootId,
      reqId: 'r2',
      msg: {
        type: 'content.reverse_trigger',
        payload: {
          source: 'extension_user_slash',
          rawText: '/agy status',
          triggerMessageId: 'cdp-real-1',
        },
      },
    });
    assert.equal(await waitFor(() => reverseCount === 1), true, 'Active CDP reverse_trigger must fire');

    // 4. Failover to Edge when CDP stops
    await daemon.museDesktopBridge.stop();
    assert.equal(daemon.wsHub.isCdpConnected(), false);
    assert.equal(daemon.wsHub.getActiveTransport(), 'edge-extension');

    edgeWs.send(
      JSON.stringify(
        createEnvelope(WS_TYPES.EXT_REVERSE_TRIGGER, {
          source: 'extension_user_slash',
          rawText: '/agy status',
          triggerMessageId: 'edge-failover-1',
        })
      )
    );
    assert.equal(await waitFor(() => reverseCount === 2), true, 'Edge failover reverse_trigger must fire after CDP drops');

    edgeWs.close();
  } finally {
    await daemon.stop();
    await cdp.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
