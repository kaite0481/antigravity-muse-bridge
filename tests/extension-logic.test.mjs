import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');

function loadExtensionModules() {
  const root = {};
  const protocolCode = fs.readFileSync(path.join(EXT_DIR, 'protocol-parser.js'), 'utf8');
  const domCode = fs.readFileSync(path.join(EXT_DIR, 'dom-engine.js'), 'utf8');

  // Execute classic MV3 scripts in the same realm with an isolated root object
  new Function('globalThis', 'window', protocolCode)(root, root);
  new Function('globalThis', 'window', domCode)(root, root);

  return {
    P: root.MuseBridgeProtocol,
    D: root.MuseBridgeDom
  };
}

// Lightweight mock DOM node builder for testing dom-engine.js in Node
function makeEl(tag, opts = {}, children = []) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className: opts.className || '',
    attributes: { ...(opts.attrs || {}) },
    hidden: Boolean(opts.hidden),
    childNodes: [],
    children: [],
    parentElement: null,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    matches(sel) {
      if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
      if (sel.startsWith('[') && sel.endsWith(']')) {
        const inner = sel.slice(1, -1);
        const [k, rawV] = inner.split('=');
        const val = this.getAttribute(k.trim());
        if (rawV === undefined) return val !== null;
        return val === rawV.trim().replace(/^["']|["']$/g, '');
      }
      return this.tagName.toLowerCase() === sel.toLowerCase();
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const selectors = sel.split(',').map((s) => s.trim()).filter(Boolean);
      const out = [];
      const visit = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (selectors.some((s) => child.matches(s))) out.push(child);
            visit(child);
          }
        }
      };
      visit(this);
      return out;
    },
    getBoundingClientRect() {
      return opts.rect || { left: 200, top: 100, width: 420, height: 60, right: 620, bottom: 160 };
    },
    get textContent() {
      return this.childNodes.map((c) => c.textContent || '').join('');
    }
  };

  for (const child of children) {
    if (typeof child === 'string') {
      el.childNodes.push({ nodeType: 3, textContent: child });
    } else if (child) {
      child.parentElement = el;
      el.childNodes.push(child);
      if (child.nodeType === 1) el.children.push(child);
    }
  }
  return el;
}

const { P, D } = loadExtensionModules();

test('manifest.json validity, least-privilege permissions, icons, and #14 focus-independence', () => {
  const manifestPath = path.join(EXT_DIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions, [
    'https://muse.ai/*',
    'http://127.0.0.1:18790/*'
  ]);
  assert.ok(!manifest.permissions.includes('cookies'), 'Must never request cookies permission');
  assert.ok(!manifest.permissions.includes('webRequest'), 'Must never request webRequest permission');
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.permissions.includes('tabs'));
  assert.ok(manifest.permissions.includes('alarms'));

  // Verify all referenced JS files and PNG icons exist
  const filesToCheck = [
    manifest.background.service_worker,
    ...manifest.content_scripts[0].js,
    manifest.action.default_popup,
    'popup.css',
    'popup.js',
    ...Object.values(manifest.icons)
  ];
  for (const rel of filesToCheck) {
    const abs = path.join(EXT_DIR, rel);
    assert.ok(fs.existsSync(abs), `Missing extension file: ${rel}`);
  }

  // Verify PNG magic bytes on icons
  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  for (const iconRel of Object.values(manifest.icons)) {
    const buf = fs.readFileSync(path.join(EXT_DIR, iconRel));
    assert.ok(buf.subarray(0, 8).equals(pngSig), `${iconRel} must be a valid PNG`);
  }

  // #14 static guardrail: content.js must NEVER gate reverse triggers on document.hasFocus()
  const contentSrc = fs.readFileSync(path.join(EXT_DIR, 'content.js'), 'utf8');
  const contentNoComments = contentSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!contentNoComments.includes('hasFocus'), 'content.js must never gate reverse triggers on document.hasFocus()');
});

test('pure JS sha256Hex matches Node crypto SHA-256 across ASCII, CJK, emoji, multiline', () => {
  const samples = [
    '',
    'hello world',
    '[AGY-TASK #1 R1/5] 请帮我重构 my-app v4.3 🚀\n```ts\nconst x = 1;\n```',
    'Muse 旁聊 AGY-Bridge — 测试中文 UTF-8 哈希一致性！'
  ];
  for (const s of samples) {
    const expected = crypto.createHash('sha256').update(s, 'utf8').digest('hex');
    assert.equal(P.sha256Hex(s), expected);
  }
});

test('Markdown + fenced code-block extraction & Muse quick-reply button stripping', () => {
  const bubble = makeEl('div', { className: 'assistant-bubble' }, [
    makeEl('p', {}, ['这是重构后的 ', makeEl('code', {}, ['auth.ts']), ' 实现：']),
    makeEl('pre', {}, [
      makeEl('button', {}, ['复制']),
      makeEl('code', { className: 'language-ts' }, ['export function ok(v: number) {\n  return v > 0;\n}'])
    ]),
    makeEl('p', {}, ['需要我继续检查测试吗？']),
    makeEl('div', { className: 'quick-reply-list' }, [
      makeEl('button', {}, ['做完了']),
      makeEl('button', {}, ['还没做，帮我捋一遍步骤']),
      makeEl('button', {}, ['客户那边有变'])
    ])
  ]);

  const { markdown, quickReplies } = D.extractElementMarkdown(bubble);
  assert.ok(markdown.includes('`auth.ts`'));
  assert.ok(markdown.includes('```ts\nexport function ok(v: number) {\n  return v > 0;\n}\n```'));
  assert.ok(markdown.includes('需要我继续检查测试吗？'));
  // Quick-reply buttons must be stripped from main body and exposed cleanly in quickReplies[]
  assert.ok(!markdown.includes('还没做，帮我捋一遍步骤'));
  assert.deepEqual(quickReplies, ['做完了', '还没做，帮我捋一遍步骤', '客户那边有变']);

  const blocks = P.extractCodeBlocks(markdown);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].lang, 'ts');
  assert.equal(blocks[0].code, 'export function ok(v: number) {\n  return v > 0;\n}');
});

test('detectSideChatState isolates 主聊天 and matches bound 旁聊 AGY-Bridge', () => {
  const mainDoc = makeEl('div', {}, [
    makeEl('a', { attrs: { 'aria-current': 'page' } }, ['主聊天'])
  ]);
  mainDoc.title = 'Chat — Muse';
  const mainState = D.detectSideChatState(mainDoc, { pathname: '/', hash: '', search: '' }, { boundSideChat: 'AGY-Bridge' });
  assert.equal(mainState.isMainChat, true);
  assert.equal(mainState.sideChatMatched, false);

  const sideDoc = makeEl('div', {}, [
    makeEl('a', { attrs: { 'aria-current': 'page' } }, ['AGY-Bridge'])
  ]);
  sideDoc.title = 'Chat — Muse';
  const sideState = D.detectSideChatState(sideDoc, { pathname: '/chat/side-1', hash: '', search: '' }, { boundSideChat: 'AGY-Bridge' });
  assert.equal(sideState.isMainChat, false);
  assert.equal(sideState.sideChatMatched, true);
  assert.equal(sideState.sideChatName, 'AGY-Bridge');
});

test('CompletionStateMachine: [AGY-DONE] fast-path, quiescence with toolActivity, timeout & abort', () => {
  // 1. Fast-path sentinel
  const sm1 = new P.CompletionStateMachine({
    taskId: 't-sentinel',
    baselineCount: 2,
    baselineLastAssistantId: 'a1',
    baselineLastAssistantHash: P.sha256Hex('old reply'),
    startedAt: 1000,
    quiescenceMs: 4000,
    sentinelSettleMs: 800,
    doneSentinel: '[AGY-DONE]'
  });

  const baseMsgs = [
    { id: 'u1', role: 'user', content: 'hi' },
    { id: 'a1', role: 'assistant', content: 'old reply' }
  ];
  assert.equal(sm1.evaluate({ messages: baseMsgs, busy: true, toolActivity: false }, 1500).state, 'pending');

  const streamingMsgs = [
    ...baseMsgs,
    { id: 'u2', role: 'user', content: '[AGY-TASK #1] write hello' },
    { id: 'a2', role: 'assistant', content: '```js\nconsole.log("hi");\n```\n[AGY-DONE]', quickReplies: ['继续'] }
  ];
  // Still busy -> must stay pending even though sentinel appeared
  assert.equal(sm1.evaluate({ messages: streamingMsgs, busy: true, toolActivity: false }, 2000).state, 'pending');
  // Busy cleared at t=2400 -> not yet 800ms since last change at t=2000
  assert.equal(sm1.evaluate({ messages: streamingMsgs, busy: false, toolActivity: false }, 2400).state, 'pending');
  // At t=2900 (900ms >= 800ms settle) -> completes via sentinel fast-path!
  const done1 = sm1.evaluate({ messages: streamingMsgs, busy: false, toolActivity: false }, 2900);
  assert.equal(done1.state, 'complete');
  assert.equal(done1.result.ok, true);
  assert.equal(done1.result.reason, 'sentinel');
  assert.equal(done1.result.content, '```js\nconsole.log("hi");\n```');
  assert.equal(done1.result.codeBlocks.length, 1);
  assert.deepEqual(done1.result.quickReplies, ['继续']);

  // 2. Quiescence fallback with toolActivity extending quiet window
  const sm2 = new P.CompletionStateMachine({
    taskId: 't-quiet',
    baselineCount: 0,
    startedAt: 0,
    quiescenceMs: 3000,
    toolQuiescenceMs: 7000
  });
  const replyMsgs = [{ id: 'a10', role: 'assistant', content: '已完成工作区文件分析' }];
  assert.equal(sm2.evaluate({ messages: replyMsgs, busy: false, toolActivity: true }, 1000).state, 'pending');
  // At 5000ms (4s quiet), still pending because hadToolActivity requires toolQuiescenceMs (7s)
  assert.equal(sm2.evaluate({ messages: replyMsgs, busy: false, toolActivity: false }, 5000).state, 'pending');
  // At 8100ms (7.1s quiet >= 7s) -> complete via quiescence
  const done2 = sm2.evaluate({ messages: replyMsgs, busy: false, toolActivity: false }, 8100);
  assert.equal(done2.state, 'complete');
  assert.equal(done2.result.ok, true);
  assert.equal(done2.result.reason, 'quiescence');

  // 3. Timeout & abort
  const sm3 = new P.CompletionStateMachine({ taskId: 't-to', baselineCount: 0, startedAt: 0, timeoutMs: 5000 });
  const toRes = sm3.evaluate({ messages: [], busy: true, toolActivity: false }, 5001);
  assert.equal(toRes.state, 'complete');
  assert.equal(toRes.result.ok, false);
  assert.equal(toRes.result.reason, 'timeout');

  const sm4 = new P.CompletionStateMachine({ taskId: 't-ab', baselineCount: 0, startedAt: 0 });
  const abRes = sm4.abort('user_stop', 1200);
  assert.equal(abRes.ok, false);
  assert.equal(abRes.reason, 'user_stop');
});

test('/agy slash command parser handles control commands, new, quoted cwd, mode, model, and invalid inputs', () => {
  assert.deepEqual(P.parseSlashCommand('/agy status'), {
    kind: 'control', controlAction: 'status', raw: '/agy status'
  });
  assert.deepEqual(P.parseSlashCommand('/agy stop'), {
    kind: 'control', controlAction: 'stop', raw: '/agy stop'
  });
  assert.deepEqual(P.parseSlashCommand('/agy reset'), {
    kind: 'control', controlAction: 'reset', raw: '/agy reset'
  });
  assert.deepEqual(P.parseSlashCommand('/agy'), {
    kind: 'control', controlAction: 'help', raw: '/agy'
  });

  const complex = P.parseSlashCommand(
    '/agy new cwd="c:\\Users\\DemoUser\\Downloads\\my-app v4.3" mode=plan model=gemini-2.5-pro 检查 package.json 和测试'
  );
  assert.equal(complex.kind, 'slash');
  assert.equal(complex.newConversation, true);
  assert.equal(complex.cwd, 'c:\\Users\\DemoUser\\Downloads\\my-app v4.3');
  assert.equal(complex.mode, 'plan');
  assert.equal(complex.model, 'gemini-2.5-pro');
  assert.equal(complex.prompt, '检查 package.json 和测试');

  const simple = P.parseSlashCommand('/agy cwd=my-app mode=accept-edits 修复构建错误');
  assert.equal(simple.kind, 'slash');
  assert.equal(simple.newConversation, false);
  assert.equal(simple.cwd, 'my-app');
  assert.equal(simple.mode, 'accept-edits');
  assert.equal(simple.prompt, '修复构建错误');

  assert.equal(P.parseSlashCommand('/agyfoo not a command'), null);
  assert.equal(P.parseSlashCommand('普通聊天消息'), null);
  assert.equal(P.parseSlashCommand('[AGY-STATUS] /agy stop'), null);
});

test('extractAgyCmdBlocks extracts valid closed blocks and ignores unclosed, malformed, or echoed blocks', () => {
  const validReply = [
    '好的，我来通知你的本地电脑执行检查：',
    '```agy-cmd',
    '{"id":"req-01","action":"run","cwd":"my-app","mode":"accept-edits","prompt":"运行 npm test 并汇总失败原因"}',
    '```'
  ].join('\n');

  const parsed = P.extractAgyCmdBlocks(validReply);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'req-01');
  assert.equal(parsed[0].action, 'run');
  assert.equal(parsed[0].cwd, 'my-app');
  assert.equal(parsed[0].mode, 'accept-edits');
  assert.equal(parsed[0].prompt, '运行 npm test 并汇总失败原因');

  // Unclosed streaming block must NOT trigger prematurely
  const halfStreamed = '好的：\n```agy-cmd\n{"id":"req-02","action":"run","prompt":"尚未流式结束';
  assert.deepEqual(P.extractAgyCmdBlocks(halfStreamed), []);

  // Malformed JSON must be ignored safely
  const malformed = '```agy-cmd\n{invalid json}\n```';
  assert.deepEqual(P.extractAgyCmdBlocks(malformed), []);

  // Bridge-echoed message containing an agy-cmd example must be ignored
  const echoed = '[AGY-RESULT #1]\n```agy-cmd\n{"id":"req-03","action":"run","prompt":"loop!"}\n```';
  assert.deepEqual(P.extractAgyCmdBlocks(echoed), []);
});

test('#14 Acceptance: Startup watermark, Echo suppression, AND manual PC Edge /agy & agy-cmd parity', () => {
  const guard = new P.EchoGuard({ maxHashes: 500 });
  const cfg = {
    boundSideChat: 'AGY-Bridge',
    strictSideChat: true,
    reverse: {
      enabled: true,
      allowUserSlashCommand: true,
      allowMuseDelegated: true,
      slashPrefix: '/agy'
    }
  };

  // Historical messages present on page load MUST NOT replay after startup watermark
  const history = [
    { id: 'old-u1', role: 'user', content: '/agy 旧的历史命令' },
    { id: 'old-a1', role: 'assistant', content: '```agy-cmd\n{"id":"old-cmd","action":"run","prompt":"旧命令"}\n```' }
  ];
  guard.seedWatermark(history);

  assert.deepEqual(
    P.detectReverseTriggers(history, { echoGuard: guard, config: cfg, sideChatMatched: true, sideChatName: 'AGY-Bridge', isBusy: false }),
    []
  );

  // Programmatically injected bridge messages MUST be suppressed (both by prefix and SHA-256 echo hash)
  const injectedTask = '[AGY-TASK #101 R1/5] 请分析这段代码';
  const injectedStatus = '[AGY-STATUS #201] 正在本地执行任务…';
  const injectedResult = '[AGY-RESULT #201] 全部 12 项测试通过';
  const injectedCustom = '/agy this exact text was programmatically injected';
  guard.recordOutbound(injectedTask);
  guard.recordOutbound(injectedStatus);
  guard.recordOutbound(injectedResult);
  guard.recordOutbound(injectedCustom);

  const withBridgeInjections = [
    ...history,
    { id: 'b1', role: 'user', content: injectedTask },
    { id: 'b2', role: 'user', content: injectedStatus },
    { id: 'b3', role: 'user', content: injectedResult },
    { id: 'b4', role: 'user', content: injectedCustom }
  ];
  assert.deepEqual(
    P.detectReverseTriggers(withBridgeInjections, { echoGuard: guard, config: cfg, sideChatMatched: true, sideChatName: 'AGY-Bridge', isBusy: false }),
    [],
    'All programmatically injected bridge messages must be strictly suppressed'
  );

  // #14: User MANUALLY types `/agy ...` in the SAME PC Edge tab -> MUST NOT be suppressed!
  const withManualEdgeCommand = [
    ...withBridgeInjections,
    { id: 'manual-edge-u1', role: 'user', content: '/agy cwd=my-app 检查 git status' }
  ];
  const manualTriggers = P.detectReverseTriggers(withManualEdgeCommand, {
    echoGuard: guard,
    config: cfg,
    sideChatMatched: true,
    sideChatName: 'AGY-Bridge',
    isBusy: false
  });
  assert.equal(manualTriggers.length, 1);
  assert.equal(manualTriggers[0].source, 'extension_user');
  assert.equal(manualTriggers[0].cwd, 'my-app');
  assert.equal(manualTriggers[0].prompt, '检查 git status');

  // Re-running tick on same messages must NOT duplicate the trigger
  assert.deepEqual(
    P.detectReverseTriggers(withManualEdgeCommand, { echoGuard: guard, config: cfg, sideChatMatched: true, sideChatName: 'AGY-Bridge', isBusy: false }),
    []
  );

  // #14: User manually chats naturally in PC Edge and Muse replies with ```agy-cmd``` block
  const withMuseBlock = [
    ...withManualEdgeCommand,
    { id: 'manual-edge-u2', role: 'user', content: '帮我跑一下单元测试' },
    {
      id: 'manual-edge-a1',
      role: 'assistant',
      content: '好的，我马上让 Antigravity 帮你跑测试：\n```agy-cmd\n{"id":"edge-req-7","action":"run","prompt":"run unit tests"}\n```'
    }
  ];

  // While Muse is still streaming (isBusy: true), wait until finished!
  assert.deepEqual(
    P.detectReverseTriggers(withMuseBlock, { echoGuard: guard, config: cfg, sideChatMatched: true, sideChatName: 'AGY-Bridge', isBusy: true }),
    []
  );

  // Once Muse finishes generating (isBusy: false), dispatch cleanly!
  const museTriggers = P.detectReverseTriggers(withMuseBlock, {
    echoGuard: guard,
    config: cfg,
    sideChatMatched: true,
    sideChatName: 'AGY-Bridge',
    isBusy: false
  });
  assert.equal(museTriggers.length, 1);
  assert.equal(museTriggers[0].source, 'extension_muse');
  assert.equal(museTriggers[0].triggerMessageId, 'muse:edge-req-7');
  assert.equal(museTriggers[0].prompt, 'run unit tests');

  // Strict side-chat guard: blocks reverse triggers when user is in 主聊天
  const mainChatMsg = [
    ...withMuseBlock,
    { id: 'main-chat-u1', role: 'user', content: '/agy should not run in main chat' }
  ];
  assert.deepEqual(
    P.detectReverseTriggers(mainChatMsg, { echoGuard: guard, config: cfg, sideChatMatched: false, sideChatName: '主聊天', isBusy: false }),
    []
  );
});

test('#39 Live muse.ai DOM regression: UUID user/assistant roles, "你：\\n" prefix strip, stopButton spatial guard, and sideChatName cleanup', () => {
  // 1. Exact live div[role="log"][aria-label="聊天消息"] structure
  const logEl = makeEl('div', {
    attrs: { role: 'log', 'aria-label': '聊天消息' },
    rect: { left: 320, top: 60, width: 520, height: 880, right: 840, bottom: 940 }
  }, [
    makeEl('div', {
      attrs: { id: 'assistant-msg-00dbb65e-122b-4373-bf3d-96ee056bf385' },
      rect: { left: 340, top: 100, width: 420, height: 120, right: 760, bottom: 220 }
    }, [
      makeEl('p', {}, ['我已经准备好了，随时可以开始。']),
      makeEl('button', {}, ['查看状态']),
      makeEl('button', {}, ['继续下一步'])
    ]),
    makeEl('div', {
      attrs: { id: '3cdfd231-248f-46e0-86cf-2901b09b2ddc' },
      rect: { left: 520, top: 260, width: 300, height: 48, right: 820, bottom: 308 }
    }, [
      makeEl('span', { className: 'sr-only' }, ['你：']),
      makeEl('div', {}, ['你：\n/agy 现在呢'])
    ])
  ]);

  const inputEl = makeEl('textarea', {
    attrs: { 'aria-label': '消息', placeholder: '消息' },
    rect: { left: 381, top: 1014, width: 420, height: 24, right: 801, bottom: 1038 }
  });

  // Wide right-sidebar activity card button (must NEVER match as stopButton!)
  const falseSidebarBtn = makeEl('button', {
    rect: { left: 919, top: 1479, width: 343, height: 74, right: 1262, bottom: 1553 }
  }, ['继续 v4.1 源码修复Edited v4.1 source stop/cancel storyboard']);

  const pageIdle = makeEl('div', {}, [
    makeEl('a', { attrs: { 'aria-current': 'page' } }, ['AGY-Bridge2m']),
    logEl,
    makeEl('div', {}, [inputEl]),
    makeEl('aside', {}, [falseSidebarBtn])
  ]);
  pageIdle.title = 'Chat — Muse';

  // Verify message list extraction & role classification
  const { items } = D.findMessageListAndItems(pageIdle);
  assert.equal(items.length, 2);

  assert.equal(items[0].id, 'assistant-msg-00dbb65e-122b-4373-bf3d-96ee056bf385');
  assert.equal(items[0].role, 'assistant');
  assert.equal(items[0].content, '我已经准备好了，随时可以开始。');
  assert.deepEqual(items[0].quickReplies, ['查看状态', '继续下一步']);

  assert.equal(items[1].id, '3cdfd231-248f-46e0-86cf-2901b09b2ddc');
  assert.equal(items[1].role, 'user');
  assert.equal(items[1].content, '/agy 现在呢');

  // Verify reverse trigger fires cleanly for extracted live user message
  const guard = new P.EchoGuard({ maxHashes: 500 });
  guard.seedWatermark([items[0]]);
  const triggers = P.detectReverseTriggers(items, {
    echoGuard: guard,
    config: {
      boundSideChat: 'AGY-Bridge',
      strictSideChat: true,
      reverse: { enabled: true, allowUserSlashCommand: true, allowMuseDelegated: true, slashPrefix: '/agy' }
    },
    sideChatMatched: true,
    sideChatName: 'AGY-Bridge',
    isBusy: false
  });
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].source, 'extension_user');
  assert.equal(triggers[0].prompt, '现在呢');

  // Verify wide right-sidebar button is NOT detected as stopButton (busy: false)
  const composerIdle = D.findComposerElements(pageIdle);
  assert.equal(composerIdle.input, inputEl);
  assert.equal(composerIdle.stopButton, null);
  assert.equal(D.detectBusyState(pageIdle).busy, false);

  // Verify compact composer stop button near textarea IS detected (busy: true)
  const realStopBtn = makeEl('button', {
    attrs: { 'aria-label': '停止生成' },
    rect: { left: 810, top: 1008, width: 36, height: 36, right: 846, bottom: 1044 }
  }, ['停止']);
  const pageBusy = makeEl('div', {}, [
    logEl,
    makeEl('div', {}, [inputEl, realStopBtn]),
    makeEl('aside', {}, [falseSidebarBtn])
  ]);
  const composerBusy = D.findComposerElements(pageBusy);
  assert.equal(composerBusy.stopButton, realStopBtn);
  assert.equal(D.detectBusyState(pageBusy).busy, true);

  // Verify sideChatName strips trailing relative timestamps cleanly
  assert.equal(D.cleanSideChatName('AGY-Bridge1m'), 'AGY-Bridge');
  assert.equal(D.cleanSideChatName('AGY-Bridge2m'), 'AGY-Bridge');
  assert.equal(D.cleanSideChatName('AGY-Bridge周日'), 'AGY-Bridge');
  assert.equal(D.cleanSideChatName('AGY-Bridge刚刚'), 'AGY-Bridge');
  assert.equal(D.cleanSideChatName('主聊天10:29'), '主聊天');

  const sideState = D.detectSideChatState(pageIdle, { pathname: '/', hash: '', search: '' }, { boundSideChat: 'AGY-Bridge' });
  assert.equal(sideState.sideChatName, 'AGY-Bridge');
  assert.equal(sideState.sideChatMatched, true);
  assert.equal(sideState.isMainChat, false);
});

test('#45 Live muse.ai split-header code blocks: DOM header above <pre> AND split-header agy-cmd detection', () => {
  // 1. Live Muse DOM: language label + Copy/复制 button in header ABOVE <pre><code> (no language-* class)
  const pyBubble = makeEl('div', { attrs: { id: 'assistant-msg-py-1' } }, [
    makeEl('p', {}, ['这是判断质数的函数：']),
    makeEl('div', { className: 'code-wrapper' }, [
      makeEl('div', { className: 'code-header' }, [
        makeEl('span', {}, ['python']),
        makeEl('button', {}, ['复制'])
      ]),
      makeEl('pre', {}, [
        makeEl('code', {}, ['def is_prime(n):\n    return n > 1 and all(n % i for i in range(2, int(n**0.5) + 1))'])
      ])
    ])
  ]);

  const pyExtracted = D.extractElementMarkdown(pyBubble);
  assert.ok(pyExtracted.markdown.includes('```python\ndef is_prime(n):'));
  assert.ok(!/^python\n/m.test(pyExtracted.markdown), 'Must not emit duplicated standalone python header line');
  assert.ok(!pyExtracted.markdown.includes('复制'), 'Must ignore Copy/复制 header button text');
  const pyBlocks = P.extractCodeBlocks(pyExtracted.markdown);
  assert.equal(pyBlocks.length, 1);
  assert.equal(pyBlocks[0].lang, 'python');
  assert.ok(pyBlocks[0].code.startsWith('def is_prime(n):'));

  // 2. Live Muse DOM: agy-cmd header ABOVE <pre><code> -> triggers detectReverseTriggers!
  const agyCmdBubble = makeEl('div', { attrs: { id: 'assistant-msg-cmd-1' } }, [
    makeEl('p', {}, ['好的，我来查询你的本地 Antigravity 状态：']),
    makeEl('div', { className: 'code-wrapper' }, [
      makeEl('div', { className: 'code-header' }, [
        makeEl('span', {}, ['agy-cmd']),
        makeEl('button', {}, ['Copy'])
      ]),
      makeEl('pre', {}, [
        makeEl('code', {}, ['{\n  "action": "status"\n}'])
      ])
    ])
  ]);

  const cmdExtracted = D.extractElementMarkdown(agyCmdBubble);
  assert.ok(cmdExtracted.markdown.includes('```agy-cmd\n{\n  "action": "status"\n}\n```'));
  assert.ok(!/^agy-cmd\n/m.test(cmdExtracted.markdown));
  const cmdBlocks = P.extractCodeBlocks(cmdExtracted.markdown);
  assert.equal(cmdBlocks.length, 1);
  assert.equal(cmdBlocks[0].lang, 'agy-cmd');

  const guard = new P.EchoGuard({ maxHashes: 500 });
  guard.seedWatermark([]);
  const triggers = P.detectReverseTriggers(
    [{ id: 'assistant-msg-cmd-1', role: 'assistant', content: cmdExtracted.markdown }],
    {
      echoGuard: guard,
      config: {
        boundSideChat: 'AGY-Bridge',
        strictSideChat: true,
        reverse: { enabled: true, allowUserSlashCommand: true, allowMuseDelegated: true, slashPrefix: '/agy' }
      },
      sideChatMatched: true,
      sideChatName: 'AGY-Bridge',
      isBusy: false
    }
  );
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].source, 'extension_muse');
  assert.equal(triggers[0].controlAction, 'status');

  // 3. Deeply nested wrapper where header & <pre> are separated -> foldSplitCodeBlockHeaders handles it
  const deepBubble = makeEl('div', {}, [
    makeEl('div', {}, [makeEl('div', {}, ['python'])]),
    makeEl('div', {}, [makeEl('div', {}, [makeEl('pre', {}, [makeEl('code', {}, ['def is_prime(n):\n    return True'])])])])
  ]);
  const deepExtracted = D.extractElementMarkdown(deepBubble);
  const deepBlocks = P.extractCodeBlocks(deepExtracted.markdown);
  assert.equal(deepBlocks.length, 1);
  assert.equal(deepBlocks[0].lang, 'python');
  assert.ok(!/^python\n/m.test(deepExtracted.markdown));

  // 4. Direct split-header raw text to extractAgyCmdBlocks (exact live Muse format!)
  const rawSplitStatus = '好的：\n\nagy-cmd\n\n```\n{\n  "action": "status"\n}\n```';
  const parsedSplit = P.extractAgyCmdBlocks(rawSplitStatus);
  assert.equal(parsedSplit.length, 1);
  assert.equal(parsedSplit[0].kind, 'control');
  assert.equal(parsedSplit[0].controlAction, 'status');

  // Split-header with ```json fence and run payload
  const rawSplitRun = 'agy-cmd\n\n```json\n{"id":"split-1","action":"run","cwd":"my-app","prompt":"检查测试"}\n```';
  const parsedSplitRun = P.extractAgyCmdBlocks(rawSplitRun);
  assert.equal(parsedSplitRun.length, 1);
  assert.equal(parsedSplitRun[0].id, 'split-1');
  assert.equal(parsedSplitRun[0].prompt, '检查测试');

  // Deduplication: header + ```agy-cmd tag on same block must yield exactly 1 result
  const bothHeaderAndTag = 'agy-cmd\n\n```agy-cmd\n{"action":"status"}\n```';
  assert.equal(P.extractAgyCmdBlocks(bothHeaderAndTag).length, 1);

  // Unclosed split-header block must still be ignored
  const unclosedSplit = 'agy-cmd\n\n```\n{"action":"status"';
  assert.deepEqual(P.extractAgyCmdBlocks(unclosedSplit), []);
});

test('#58 Repeated /agy + EchoGuard DOM-ID tracking & Muse echo agy-cmd suppression', () => {
  const cfg = {
    boundSideChat: 'AGY-Bridge',
    strictSideChat: true,
    reverse: {
      enabled: true,
      allowUserSlashCommand: true,
      allowMuseDelegated: true,
      slashPrefix: '/agy'
    }
  };
  const guard = new P.EchoGuard({ maxHashes: 500 });

  // Existing history contains a previous identical `/agy 列出 Downloads 目录下有哪些项目文件夹` with an old UUID
  const initialHistory = [
    {
      id: '3cdfd231-248f-46e0-86cf-2901b09b2ddc',
      role: 'user',
      content: '/agy 列出 Downloads 目录下有哪些项目文件夹'
    },
    {
      id: 'assistant-msg-00dbb65e-122b-4373-bf3d-96ee056bf385',
      role: 'assistant',
      content: '好的，已收到。'
    }
  ];
  guard.seedWatermark(initialHistory);

  // Historical messages must not replay on startup
  assert.deepEqual(
    P.detectReverseTriggers(initialHistory, { echoGuard: guard, config: cfg, sideChatMatched: true, sideChatName: 'AGY-Bridge', isBusy: false }),
    []
  );

  // 1. User repeats the EXACT SAME `/agy 列出 Downloads 目录下有哪些项目文件夹` with a BRAND NEW UUID -> MUST trigger!
  const withRepeatedPrompt = [
    ...initialHistory,
    {
      id: '84b3d8fc-911e-4a77-b102-111111111111',
      role: 'user',
      content: '/agy 列出 Downloads 目录下有哪些项目文件夹'
    }
  ];
  const trig1 = P.detectReverseTriggers(withRepeatedPrompt, {
    echoGuard: guard,
    config: cfg,
    sideChatMatched: true,
    sideChatName: 'AGY-Bridge',
    isBusy: false
  });
  assert.equal(trig1.length, 1);
  assert.equal(trig1[0].source, 'extension_user');
  assert.equal(trig1[0].prompt, '列出 Downloads 目录下有哪些项目文件夹');

  // 2. Assistant replies to that user `/agy ...` with a redundant ```agy-cmd``` block (even with [AGY-STATUS] in between) -> MUST be suppressed!
  const bridgeAck = '[AGY-STATUS #rev_1] 已收到任务，正在执行…';
  guard.recordOutbound(bridgeAck);
  const withMuseEchoCmd = [
    ...withRepeatedPrompt,
    { id: '99999999-aaaa-bbbb-cccc-000000000001', role: 'user', content: bridgeAck },
    {
      id: 'assistant-msg-echo-001',
      role: 'assistant',
      content: '我来帮你查一下：\n```agy-cmd\n{"id":"echo-plan-1","action":"run","mode":"plan","prompt":"列出 Downloads 目录"}\n```'
    }
  ];
  const trigEcho = P.detectReverseTriggers(withMuseEchoCmd, {
    echoGuard: guard,
    config: cfg,
    sideChatMatched: true,
    sideChatName: 'AGY-Bridge',
    isBusy: false
  });
  assert.deepEqual(trigEcho, [], 'Assistant agy-cmd immediately following user /agy must be suppressed');

  // 3. Repeating `/agy status` twice with different UUIDs triggers BOTH times!
  const status1 = [
    ...withMuseEchoCmd,
    { id: '11111111-2222-3333-4444-555555555551', role: 'user', content: '/agy status' }
  ];
  const s1 = P.detectReverseTriggers(status1, { echoGuard: guard, config: cfg, sideChatMatched: true, sideChatName: 'AGY-Bridge', isBusy: false });
  assert.equal(s1.length, 1);
  assert.equal(s1[0].controlAction, 'status');

  const status2 = [
    ...status1,
    { id: '11111111-2222-3333-4444-555555555552', role: 'user', content: '/agy status' }
  ];
  const s2 = P.detectReverseTriggers(status2, { echoGuard: guard, config: cfg, sideChatMatched: true, sideChatName: 'AGY-Bridge', isBusy: false });
  assert.equal(s2.length, 1);
  assert.equal(s2[0].controlAction, 'status');

  // 4. Assistant `agy-cmd` reply after a NORMAL natural-language user message STILL triggers!
  const naturalTurn = [
    ...status2,
    { id: '22222222-3333-4444-5555-666666666661', role: 'user', content: '帮我查一下 Downloads 目录' },
    {
      id: 'assistant-msg-nat-001',
      role: 'assistant',
      content: '好的，马上让本地电脑执行：\n```agy-cmd\n{"id":"nat-cmd-1","action":"run","prompt":"列出 Downloads 目录"}\n```'
    }
  ];
  const natTriggers = P.detectReverseTriggers(naturalTurn, {
    echoGuard: guard,
    config: cfg,
    sideChatMatched: true,
    sideChatName: 'AGY-Bridge',
    isBusy: false
  });
  assert.equal(natTriggers.length, 1);
  assert.equal(natTriggers[0].source, 'extension_muse');
  assert.equal(natTriggers[0].triggerMessageId, 'muse:nat-cmd-1');
  assert.equal(natTriggers[0].prompt, '列出 Downloads 目录');

  // Verify synthetic IDs still get content-hash watermarked (isRealDomId === false)
  assert.equal(P.isRealDomId('84b3d8fc-911e-4a77-b102-111111111111'), true);
  assert.equal(P.isRealDomId('assistant-msg-nat-001'), true);
  assert.equal(P.isRealDomId('msg-idx-0'), false);
  assert.equal(P.isRealDomId('syn-123'), false);
  assert.equal(P.isRealDomId('user:0:abcdef1234567890'), false);
  assert.equal(P.isRealDomId(''), false);

  // Verify CJK no-space `/agy计算4545/8787` and `/agy：列出文件` parse cleanly while `/agyfoo` stays rejected
  const noSpaceCjk = P.parseSlashCommand('/agy计算4545/8787');
  assert.equal(noSpaceCjk?.kind, 'slash');
  assert.equal(noSpaceCjk?.prompt, '计算4545/8787');
  const colonCjk = P.parseSlashCommand('/agy：列出文件');
  assert.equal(colonCjk?.kind, 'slash');
  assert.equal(colonCjk?.prompt, '列出文件');
  assert.equal(P.parseSlashCommand('/agyfoo'), null);
});

test('Extension Support Author modal, QR asset, and PixelPetPlayground follow strict MV3 CSP', () => {
  const popupHtml = fs.readFileSync(path.join(EXT_DIR, 'popup.html'), 'utf8');
  const popupCss = fs.readFileSync(path.join(EXT_DIR, 'popup.css'), 'utf8');
  const pixelPetsSrc = fs.readFileSync(path.join(EXT_DIR, 'pixel-pets.js'), 'utf8');

  // Required UI entrypoints & assets
  assert.match(popupHtml, /id="btn-support-author"/);
  assert.match(popupHtml, /id="support-overlay"/);
  assert.match(popupHtml, /id="pet-canvas"/);
  assert.match(popupHtml, /id="pet-bubble"/);
  assert.match(popupHtml, /src="icons\/support-wechat-qr\.png"/);
  assert.match(popupHtml, /<script src="pixel-pets\.js"><\/script>/);
  assert.equal(fs.existsSync(path.join(EXT_DIR, 'icons', 'support-wechat-qr.png')), true);
  assert.equal(fs.existsSync(path.join(EXT_DIR, '..', 'assets', 'support-wechat-qr.png')), true);

  // Strict MV3 CSP: zero inline scripts, zero inline event handlers, zero external resource URLs
  assert.doesNotMatch(popupHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(popupHtml, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(popupHtml, /<(?:script|link|img)[^>]+(?:src|href)=["']https?:\/\//i);
  assert.doesNotMatch(popupCss, /url\(\s*['"]?https?:/i);

  // PixelPetPlayground script executes cleanly in sandbox and exports expected API
  const sandbox = {};
  new Function('globalThis', 'window', pixelPetsSrc)(sandbox, sandbox);
  assert.equal(typeof sandbox.MusePixelPets?.createPixelPetPlayground, 'function');
  assert.ok(Array.isArray(sandbox.MusePixelPets?.CUTE_QUOTES));
  assert.ok(sandbox.MusePixelPets.CUTE_QUOTES.length >= 6);
});

test('Collapsed sidebar sideChat detection (top_bar, href_match, bound_thread_url), Chinese date cleanup, aside busy isolation, and content.js static checks', () => {
  // 1. Chinese & numeric date suffixes stripped cleanly
  assert.equal(D.cleanSideChatName('AGY-Bridge12月3日'), 'AGY-Bridge');
  assert.equal(D.cleanSideChatName('AGY-Bridge2026年12月3日'), 'AGY-Bridge');
  assert.equal(D.cleanSideChatName('AGY-Bridge12/3'), 'AGY-Bridge');
  assert.equal(D.cleanSideChatName('AGY-Bridge 2026-12-03'), 'AGY-Bridge');

  // 2. Top-bar `← AGY-Bridge` in <span>/<div> matches when sidebar is collapsed, never matching [role="log"] text
  const topBarDoc = makeEl('div', {}, [
    makeEl('div', { rect: { left: 100, top: 0, width: 600, height: 48, right: 700, bottom: 48 } }, [
      makeEl('button', { rect: { left: 110, top: 8, width: 32, height: 32, right: 142, bottom: 40 } }, ['←']),
      makeEl('span', { rect: { left: 150, top: 12, width: 120, height: 24, right: 270, bottom: 36 } }, ['AGY-Bridge'])
    ]),
    makeEl('div', { attrs: { role: 'log' } }, [
      makeEl('div', { attrs: { id: 'msg-1' } }, ['请记住 AGY-Bridge 这个名字'])
    ])
  ]);
  topBarDoc.title = '聊天 — Muse';
  const topState = D.detectSideChatState(
    topBarDoc,
    { pathname: '/thread/4f05e2e3-d6d8-40fb-82f8-95a26f0e9e86', hash: '', search: '' },
    { boundSideChat: 'AGY-Bridge' }
  );
  assert.equal(topState.sideChatMatched, true);
  assert.equal(topState.sideChatName, 'AGY-Bridge');
  assert.equal(topState.source, 'top_bar');

  // Main chat [role="log"] mentioning AGY-Bridge must NOT falsely match when top bar only says 主聊天
  const logMentionDoc = makeEl('div', {}, [
    makeEl('div', { attrs: { role: 'heading' }, rect: { left: 150, top: 12, width: 120, height: 24 } }, ['主聊天']),
    makeEl('div', { attrs: { role: 'log' } }, [
      makeEl('div', { attrs: { id: 'msg-x' }, rect: { left: 150, top: 40, width: 300, height: 30 } }, ['AGY-Bridge'])
    ])
  ]);
  logMentionDoc.title = '聊天 — Muse';
  const logMentionState = D.detectSideChatState(
    logMentionDoc,
    { pathname: '/', hash: '', search: '' },
    { boundSideChat: 'AGY-Bridge' }
  );
  assert.equal(logMentionState.isMainChat, true);
  assert.equal(logMentionState.sideChatMatched, false);

  // 3. Hidden sidebar a[href] match with Chinese date suffix when top bar has no title
  const hrefDoc = makeEl('div', {}, [
    makeEl('nav', { hidden: true }, [
      makeEl('a', { attrs: { href: '/thread/4f05e2e3-d6d8-40fb-82f8-95a26f0e9e86' }, hidden: true }, ['AGY-Bridge12月3日'])
    ]),
    makeEl('div', { attrs: { role: 'log' } }, [])
  ]);
  hrefDoc.title = '聊天 — Muse';
  const hrefState = D.detectSideChatState(
    hrefDoc,
    { pathname: '/thread/4f05e2e3-d6d8-40fb-82f8-95a26f0e9e86', hash: '', search: '' },
    { boundSideChat: 'AGY-Bridge' }
  );
  assert.equal(hrefState.sideChatMatched, true);
  assert.equal(hrefState.sideChatName, 'AGY-Bridge');
  assert.equal(hrefState.source, 'href_match');

  // 4. Persisted boundThreadPaths URL fallback when DOM only yields document.title
  const fallbackDoc = makeEl('div', {}, [
    makeEl('div', { attrs: { role: 'log' } }, [])
  ]);
  fallbackDoc.title = '聊天 — Muse';
  const cfgWithBoundPath = {
    boundSideChat: 'AGY-Bridge',
    boundThreadPaths: { 'agy-bridge': '/thread/4f05e2e3-d6d8-40fb-82f8-95a26f0e9e86' }
  };
  const boundMatched = D.detectSideChatState(
    fallbackDoc,
    { pathname: '/thread/4f05e2e3-d6d8-40fb-82f8-95a26f0e9e86', hash: '', search: '' },
    cfgWithBoundPath
  );
  assert.equal(boundMatched.sideChatMatched, true);
  assert.equal(boundMatched.sideChatName, 'AGY-Bridge');
  assert.equal(boundMatched.source, 'bound_thread_url');

  // Root `/` and unrelated `/thread/other` stay strictly unmatched
  const rootUnmatched = D.detectSideChatState(fallbackDoc, { pathname: '/', hash: '', search: '' }, cfgWithBoundPath);
  assert.equal(rootUnmatched.sideChatMatched, false);
  const otherUnmatched = D.detectSideChatState(fallbackDoc, { pathname: '/thread/other-123', hash: '', search: '' }, cfgWithBoundPath);
  assert.equal(otherUnmatched.sideChatMatched, false);

  // 5. Right-sidebar <aside> status/busy cards must NOT trigger main chat busyState
  const asideBusyDoc = makeEl('div', {}, [
    makeEl('aside', {}, [
      makeEl('div', { attrs: { 'aria-busy': 'true' } }, ['运行中']),
      makeEl('div', { attrs: { role: 'status' } }, ['正在检查预定任务'])
    ])
  ]);
  assert.deepEqual(D.detectBusyState(asideBusyDoc), { busy: false, toolActivity: false, reason: 'idle' });

  // 6. Static checks on content.js & manifest.json
  const contentSrc = fs.readFileSync(path.join(EXT_DIR, 'content.js'), 'utf8');
  assert.match(contentSrc, /const\s*\{\s*list:\s*listEl\s*,\s*items\s*\}\s*=\s*D\.findMessageListAndItems/);
  assert.doesNotMatch(contentSrc, /const\s*\{\s*container:\s*listEl\s*,\s*items\s*\}/);

  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions, ['storage', 'tabs', 'alarms', 'activeTab']);
});

test('Streaming agy-cmd in same assistant DOM ID with isBusy=false is NOT swallowed + hatch-chat-switcher-trigger detection', () => {
  const cfg = {
    boundSideChat: 'AGY-Bridge',
    strictSideChat: true,
    reverse: {
      enabled: true,
      allowUserSlashCommand: true,
      allowMuseDelegated: true,
      slashPrefix: '/agy'
    }
  };
  const guard = new P.EchoGuard({ maxHashes: 500 });
  const userMsg = {
    id: 'e8e001d5-0be2-4220-b99c-eea34c0c3b2b',
    role: 'user',
    content: '现在去给反重力打个招呼'
  };
  guard.seedWatermark([userMsg]);

  // Tick 1: streaming incomplete agy-cmd JSON while isBusy=false -> must NOT mark seen!
  const streamTick1 = [
    userMsg,
    {
      id: 'assistant-msg-stream-001',
      role: 'assistant',
      content: '```agy-cmd\n{\n  "action": "run",\n  "prompt": "Muse正在打招呼'
    }
  ];
  assert.deepEqual(
    P.detectReverseTriggers(streamTick1, {
      echoGuard: guard,
      config: cfg,
      sideChatMatched: true,
      sideChatName: 'AGY-Bridge',
      isBusy: false
    }),
    []
  );
  assert.equal(guard.isSeen(streamTick1[1]), false, 'Incomplete streaming trailing assistant message must stay unseen');

  // Tick 2: same DOM ID completes valid fenced agy-cmd block while isBusy=false -> MUST trigger!
  const streamTick2 = [
    userMsg,
    {
      id: 'assistant-msg-stream-001',
      role: 'assistant',
      content: '```agy-cmd\n{\n  "action": "run",\n  "prompt": "Muse来打个招呼！"\n}\n```'
    }
  ];
  const trig2 = P.detectReverseTriggers(streamTick2, {
    echoGuard: guard,
    config: cfg,
    sideChatMatched: true,
    sideChatName: 'AGY-Bridge',
    isBusy: false
  });
  assert.equal(trig2.length, 1);
  assert.equal(trig2[0].source, 'extension_muse');
  assert.equal(trig2[0].prompt, 'Muse来打个招呼！');

  // Tick 3: re-evaluating same message must NOT duplicate
  assert.deepEqual(
    P.detectReverseTriggers(streamTick2, {
      echoGuard: guard,
      config: cfg,
      sideChatMatched: true,
      sideChatName: 'AGY-Bridge',
      isBusy: false
    }),
    []
  );

  // Tick 4: second agy-cmd block appended into the SAME assistant message -> triggers ONLY the 2nd block
  const streamTick4 = [
    userMsg,
    {
      id: 'assistant-msg-stream-001',
      role: 'assistant',
      content:
        '```agy-cmd\n{\n  "action": "run",\n  "prompt": "Muse来打个招呼！"\n}\n```\n\n' +
        '```agy-cmd\n{\n  "action": "run",\n  "prompt": "第二条任务"\n}\n```'
    }
  ];
  const trig4 = P.detectReverseTriggers(streamTick4, {
    echoGuard: guard,
    config: cfg,
    sideChatMatched: true,
    sideChatName: 'AGY-Bridge',
    isBusy: false
  });
  assert.equal(trig4.length, 1);
  assert.equal(trig4[0].prompt, '第二条任务');

  // Tick 5: once a subsequent message appears, an earlier non-agy-cmd assistant bubble is finalized as seen
  const normalAssistant = {
    id: 'assistant-msg-plain-002',
    role: 'assistant',
    content: '好的，收到。'
  };
  const beforeFollowup = [...streamTick4, { id: 'u-plain', role: 'user', content: '谢谢' }, normalAssistant];
  assert.deepEqual(
    P.detectReverseTriggers(beforeFollowup, { echoGuard: guard, config: cfg, sideChatMatched: true, sideChatName: 'AGY-Bridge', isBusy: false }),
    []
  );
  assert.equal(guard.isSeen(normalAssistant), false);
  const afterFollowup = [...beforeFollowup, { id: 'u-next', role: 'user', content: '继续' }];
  assert.deepEqual(
    P.detectReverseTriggers(afterFollowup, { echoGuard: guard, config: cfg, sideChatMatched: true, sideChatName: 'AGY-Bridge', isBusy: false }),
    []
  );
  assert.equal(guard.isSeen(normalAssistant), true);

  // Historical trailing agy-cmd present at startup watermark must NEVER replay
  const histGuard = new P.EchoGuard({ maxHashes: 500 });
  histGuard.seedWatermark(streamTick2);
  assert.deepEqual(
    P.detectReverseTriggers(streamTick2, {
      echoGuard: histGuard,
      config: cfg,
      sideChatMatched: true,
      sideChatName: 'AGY-Bridge',
      isBusy: false
    }),
    []
  );

  // hatch-chat-switcher-trigger detection (strips sr-only helper label cleanly)
  const switcherSideDoc = makeEl('div', {}, [
    makeEl('button', { attrs: { 'data-testid': 'hatch-chat-switcher-trigger' } }, [
      makeEl('span', {}, [makeEl('span', {}, ['AGY-Bridge'])]),
      makeEl('span', { className: 'sr-only' }, ['打开聊天和旁聊'])
    ])
  ]);
  switcherSideDoc.title = '聊天 — Muse';
  const swSide = D.detectSideChatState(switcherSideDoc, { pathname: '/thread/abc', hash: '', search: '' }, { boundSideChat: 'AGY-Bridge' });
  assert.equal(swSide.sideChatName, 'AGY-Bridge');
  assert.equal(swSide.sideChatMatched, true);
  assert.equal(swSide.source, 'chat_switcher');

  const switcherMainDoc = makeEl('div', {}, [
    makeEl('button', { attrs: { 'data-testid': 'hatch-chat-switcher-trigger' } }, [
      makeEl('span', {}, [makeEl('span', {}, ['主聊天'])]),
      makeEl('span', { className: 'sr-only' }, ['打开聊天和旁聊'])
    ])
  ]);
  switcherMainDoc.title = '聊天 — Muse';
  const swMain = D.detectSideChatState(switcherMainDoc, { pathname: '/', hash: '', search: '' }, { boundSideChat: 'AGY-Bridge' });
  assert.equal(swMain.sideChatName, '主聊天');
  assert.equal(swMain.isMainChat, true);
  assert.equal(swMain.sideChatMatched, false);
});

test('Zero-paste local-pair.json auto-pairing security boundaries & .gitignore isolation', () => {
  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^extension\/local-pair\.json$/m, '.gitignore must ignore extension/local-pair.json');

  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  assert.match(bgSrc, /tryLoadLocalPairFile/);
  assert.match(bgSrc, /chrome\.runtime\.getURL\(\s*'local-pair\.json'\s*\)/);

  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '3.3.4');
  assert.equal(manifest.web_accessible_resources, undefined, 'local-pair.json must NEVER be exposed via web_accessible_resources');
  assert.deepEqual(manifest.permissions, ['storage', 'tabs', 'alarms', 'activeTab']);
});

test('dom-engine identifies and strips default Muse and arbitrary custom persona sr-only prefixes', () => {
  const mkBubble = (prefix, body) =>
    makeEl('div', { className: 'msg-item' }, [
      makeEl('span', { className: 'sr-only' }, [prefix]),
      makeEl('p', {}, [body])
    ]);

  const museOut = D.extractElementMarkdown(mkBubble('Muse：', '已收到任务。'));
  assert.equal(museOut.detectedSpeakerRole, 'assistant');
  assert.equal(museOut.markdown, '已收到任务。');

  const customOut = D.extractElementMarkdown(mkBubble('Nova：', '自定义 Agent 名称兼容测试。'));
  assert.equal(customOut.detectedSpeakerRole, 'assistant');
  assert.equal(customOut.markdown, '自定义 Agent 名称兼容测试。');

  const userZhOut = D.extractElementMarkdown(mkBubble('你：', '/agy status'));
  assert.equal(userZhOut.detectedSpeakerRole, 'user');
  assert.equal(userZhOut.markdown, '/agy status');

  const userEnOut = D.extractElementMarkdown(mkBubble('You:', '/agy help'));
  assert.equal(userEnOut.detectedSpeakerRole, 'user');
  assert.equal(userEnOut.markdown, '/agy help');
});

test('clean-chat.js hides protocol noise & embedded agy-cmd blocks non-invasively while preserving dom-engine extraction & roles', () => {
  const cleanSrc = fs.readFileSync(path.join(EXT_DIR, 'clean-chat.js'), 'utf8');
  const ctx = {
    globalThis: null,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    encodeURIComponent,
    decodeURIComponent,
  };
  ctx.globalThis = ctx;
  ctx.MuseBridgeDom = D;
  new Function('globalThis', 'window', cleanSrc)(ctx, ctx);
  const C = ctx.MuseBridgeCleanChat;
  assert.ok(C);

  const mkNode = (tag, opts = {}, children = []) => {
    const attrs = { ...(opts.attrs || {}) };
    if (opts.className) attrs.class = opts.className;
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attributes: attrs,
      children: [],
      childNodes: [],
      parentElement: null,
      getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      removeAttribute(k) { delete this.attributes[k]; },
      get textContent() {
        return this.childNodes.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
      },
      querySelectorAll(sel) {
        const parts = sel.split(',').map((s) => s.trim());
        const out = [];
        const walk = (n) => {
          for (const ch of n.children || []) {
            const match = parts.some((p) => {
              const am = p.match(/^\[([a-z0-9-]+)\]$/i);
              if (am) return am[1] in ch.attributes;
              return ch.tagName.toLowerCase() === p.toLowerCase();
            });
            if (match) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
    };
    for (const c of children) {
      if (typeof c === 'string') {
        el.childNodes.push({ nodeType: 3, textContent: c });
      } else {
        c.parentElement = el;
        el.children.push(c);
        el.childNodes.push(c);
      }
    }
    return el;
  };

  const statusEl = mkNode('div', { attrs: { id: 's1' } }, ['[AGY-STATUS #rev_1] 调用工具: run_command']);
  const resultEl = mkNode('div', { attrs: { id: 'r1' } }, ['[AGY-RESULT #rev_1]\n### 结果汇总\n已完成 65 个扩展名']);
  const cmdHeader = mkNode('div', {}, ['agy-cmd']);
  const cmdPre = mkNode('pre', {}, ['{\n  "action": "run",\n  "prompt": "设置默认应用"\n}']);
  const cmdCard = mkNode('div', {}, [cmdHeader, cmdPre]);
  const proseP = mkNode('p', {}, ['我先在设置里查了，剩下的交给 Antigravity 处理：']);
  const mixedEl = mkNode('div', { attrs: { id: 'a1' } }, [proseP, cmdCard]);
  const pureCmdPre = mkNode('pre', {}, ['{\n  "action": "status"\n}']);
  const pureCmdEl = mkNode('div', { attrs: { id: 'a2' } }, [pureCmdPre]);
  const uiBtn = mkNode('div', { attrs: { 'data-agy-ui': '1' } }, [mkNode('button', {}, ['停止'])]);

  const doc = {
    documentElement: { dataset: {} },
    body: mkNode('body', {}, [statusEl, resultEl, mixedEl, pureCmdEl, uiBtn]),
    querySelectorAll(sel) { return this.body.querySelectorAll(sel); },
  };

  const items = [
    { id: 's1', role: 'user', content: '[AGY-STATUS #rev_1] 调用工具: run_command', codeBlocks: [], element: statusEl },
    { id: 'r1', role: 'user', content: '[AGY-RESULT #rev_1]\n### 结果汇总\n已完成 65 个扩展名', codeBlocks: [], element: resultEl },
    { id: 'a1', role: 'assistant', content: '我先在设置里查了，剩下的交给 Antigravity 处理：\n```agy-cmd\n{"action":"run","prompt":"设置默认应用"}\n```', codeBlocks: [{ lang: 'agy-cmd', code: '{"action":"run"}' }], element: mixedEl },
    { id: 'a2', role: 'assistant', content: '```agy-cmd\n{"action":"status"}\n```', codeBlocks: [{ lang: 'agy-cmd', code: '{"action":"status"}' }], element: pureCmdEl },
  ];

  const pass = C.applyCleanChatPass(doc, items, { enabled: true, hideResultMessages: true, sideChatMatched: true, isMainChat: false });
  assert.equal(doc.documentElement.dataset.agyClean, '1');
  assert.equal(statusEl.getAttribute('data-agy-hidden'), 'status');
  assert.equal(resultEl.getAttribute('data-agy-hidden'), 'result');
  assert.equal(mixedEl.getAttribute('data-agy-hidden'), null, 'Mixed prose + agy-cmd bubble must stay visible');
  assert.equal(cmdCard.getAttribute('data-agy-hidden-cmd'), '1', 'Embedded agy-cmd card must be hidden');
  assert.equal(pureCmdEl.getAttribute('data-agy-hidden'), 'cmd-only', 'Pure agy-cmd bubble must hide completely');
  assert.equal(statusEl.getAttribute('data-agy-role'), 'user');
  assert.equal(mixedEl.getAttribute('data-agy-role'), 'assistant');
  assert.ok(pass.hiddenCount >= 4);

  // Underlying prose + agy-cmd still readable by dom-engine (and data-agy-ui excluded!)
  const extracted = D.extractElementMarkdown(mixedEl);
  assert.ok(extracted.markdown.includes('我先在设置里查了'));
  assert.ok(extracted.markdown.includes('设置默认应用'));
  assert.equal(D.extractElementMarkdown(uiBtn).markdown, '');

  // Toggling Clean Mode off restores everything cleanly
  C.applyCleanChatPass(doc, items, { enabled: false, sideChatMatched: true, isMainChat: false });
  assert.equal(doc.documentElement.dataset.agyClean, '0');
  assert.equal(statusEl.getAttribute('data-agy-hidden'), null);
  assert.equal(resultEl.getAttribute('data-agy-hidden'), null);
  assert.equal(cmdCard.getAttribute('data-agy-hidden-cmd'), null);
  assert.equal(pureCmdEl.getAttribute('data-agy-hidden'), null);
});

test('clean-chat.js computeCapsuleDockLayout snaps, clamps, flips upward near bottom, and bundles 3D opal sprites safely', () => {
  const cleanSrc = fs.readFileSync(path.join(EXT_DIR, 'clean-chat.js'), 'utf8');
  const ctx = {
    globalThis: null,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    encodeURIComponent,
    decodeURIComponent,
  };
  ctx.globalThis = ctx;
  new Function('globalThis', 'window', cleanSrc)(ctx, ctx);
  const C = ctx.MuseBridgeCleanChat;
  assert.equal(typeof C.computeCapsuleDockLayout, 'function');
  assert.ok(C.CAPSULE_SPRITES?.left?.startsWith('data:image/png;base64,'), 'Left 3D Opal A sprite must be embedded');
  assert.ok(C.CAPSULE_SPRITES?.right?.startsWith('data:image/png;base64,'), 'Right 3D Pearl-White B sprite must be embedded');

  // Default top-right dock inside 1280x800 (96x37 capsule, 352px bridge, 396px dialog, +15° ears)
  const def = C.computeCapsuleDockLayout(null, { width: 1280, height: 800 });
  assert.equal(def.side, 'right');
  assert.equal(def.x, 1280 - 96 - 18);
  assert.equal(def.y, 74);
  assert.equal(def.valign, 'top');
  assert.equal(def.bridgeW, 352);
  assert.equal(def.panelW, 396);
  assert.equal(def.splitDist, 352);
  assert.equal(def.openL, -352);
  assert.equal(def.openR, 0);
  assert.equal(def.earAngle, 15);

  // Left-edge magnetic snap and vertical clamping
  const leftTop = C.computeCapsuleDockLayout({ edge: 'left', y: -50 }, { width: 1000, height: 700 });
  assert.equal(leftTop.side, 'left');
  assert.equal(leftTop.x, 18);
  assert.equal(leftTop.y, 18);
  assert.equal(leftTop.valign, 'top');
  assert.equal(leftTop.openL, 0);
  assert.equal(leftTop.openR, 352);

  // Bottom half flips panel upward, flips ear cradle angle, and clamps below bottom edge
  const bottomRight = C.computeCapsuleDockLayout({ edge: 'right', y: 9999 }, { width: 1000, height: 700 });
  assert.equal(bottomRight.side, 'right');
  assert.equal(bottomRight.y, 700 - 37 - 18);
  assert.equal(bottomRight.valign, 'bottom');
  assert.equal(bottomRight.earAngle, -15);

  // Narrow window stays inside viewport without clipping
  const narrow = C.computeCapsuleDockLayout(null, { width: 440, height: 640 });
  assert.ok(narrow.bridgeW >= 252 && narrow.bridgeW <= 352);
  assert.ok(narrow.panelW <= 440 - 36);

  // Safety & motion accessibility guardrails on clean-chat.js source
  const noComments = cleanSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!noComments.includes('hasFocus'), 'clean-chat.js must never call document.hasFocus()');
  assert.ok(!/window\.chrome\s*=/.test(noComments), 'clean-chat.js must never mutate window.chrome');
  assert.ok(/prefers-reduced-motion:\s*reduce/.test(noComments), 'Must respect prefers-reduced-motion');
});

test('v3.3.0 protocol-parser & clean-chat support inspect, cwd, new, and steer actions without hijacking normal English prompts', () => {
  assert.deepEqual(P.parseSlashCommand('/agy inspect'), {
    kind: 'control',
    controlAction: 'inspect',
    raw: '/agy inspect',
  });
  // Trailing words after `inspect` MUST parse as normal run prompt, NOT control!
  const normalInspect = P.parseSlashCommand('/agy inspect workspace files');
  assert.equal(normalInspect.kind, 'slash');
  assert.equal(normalInspect.prompt, 'inspect workspace files');

  assert.deepEqual(P.parseSlashCommand('/agy cwd'), {
    kind: 'control',
    controlAction: 'cwd',
    raw: '/agy cwd',
  });
  assert.deepEqual(P.parseSlashCommand('/agy cwd 反重力'), {
    kind: 'control',
    controlAction: 'cwd',
    cwd: '反重力',
    raw: '/agy cwd 反重力',
  });
  assert.equal(P.parseSlashCommand('/agy new').controlAction, 'new');
  assert.deepEqual(P.parseSlashCommand('/agy sync'), {
    kind: 'control',
    controlAction: 'sync',
    raw: '/agy sync',
  });

  // Auto-create side chat DOM helpers (hatch-chat-compose & hatch-thread-row)
  const sidebarDoc = makeEl('div', {}, [
    makeEl('button', { attrs: { 'data-testid': 'hatch-chat-compose', 'aria-label': '新旁聊' }, rect: { left: 278, top: 102, width: 24, height: 24 } }),
    makeEl('div', { attrs: { 'data-testid': 'hatch-thread-row', 'aria-current': 'page' }, rect: { left: 80, top: 140, width: 180, height: 36 } }, ['AGY-Bridge5m']),
  ]);
  assert.ok(D.findNewSideChatButton(sidebarDoc));
  assert.equal(D.hasSideChatInSidebar(sidebarDoc, 'AGY-Bridge'), true);
  assert.equal(D.hasSideChatInSidebar(sidebarDoc, 'NonExistent'), false);
  assert.ok(D.findActiveSideChatRow(sidebarDoc));

  const blocks = P.extractAgyCmdBlocks(
    '```agy-cmd\n{"action":"inspect"}\n```\n' +
      '```agy-cmd\n{"action":"cwd","cwd":"反重力"}\n```\n' +
      '```agy-cmd\n{"action":"steer","prompt":"不要删文件"}\n```',
  );
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].controlAction, 'inspect');
  assert.equal(blocks[1].controlAction, 'cwd');
  assert.equal(blocks[1].cwd, '反重力');
  assert.equal(blocks[2].action, 'run');
  assert.equal(blocks[2].prompt, '不要删文件');

  // clean-chat.js hides inspect/cwd/new/steer agy-cmd blocks in Pure Chat mode
  const cleanSrc = fs.readFileSync(path.join(EXT_DIR, 'clean-chat.js'), 'utf8');
  assert.match(cleanSrc, /inspect\|monitor\|trace\|audit/);
  assert.match(cleanSrc, /cwd\|new/);

  // Muse Desktop composer regression: hidden stop button (parent aria-hidden=true) must NOT trigger busy,
  // and mic button with type=submit must NEVER be chosen over the real Send button!
  const composerDoc = makeEl('div', {}, [
    makeEl('textarea', { attrs: { placeholder: 'Message in AGY-Bridge', 'aria-label': 'Message in AGY-Bridge' }, rect: { left: 400, top: 500, width: 500, height: 60 } }),
    makeEl('div', {}, [
      makeEl('button', { attrs: { type: 'submit', 'aria-label': '语音输入一条消息' }, rect: { left: 910, top: 520, width: 28, height: 28 } }),
      makeEl('button', { attrs: { type: 'submit', 'aria-label': '发送' }, rect: { left: 940, top: 520, width: 28, height: 28 } }),
      makeEl('div', { attrs: { 'aria-hidden': 'true' } }, [
        makeEl('button', { attrs: { type: 'submit', 'aria-label': '停止', 'data-testid': 'hatch-composer-stop-button' }, rect: { left: 940, top: 520, width: 28, height: 28 } }),
      ]),
    ]),
  ]);
  const comp = D.findComposerElements(composerDoc, {});
  assert.equal(comp.sendButton?.attributes?.['aria-label'], '发送');
  assert.equal(comp.stopButton, null, 'Stop button inside aria-hidden=true wrapper must NOT be detected');
  assert.equal(D.detectBusyState(composerDoc, {}).busy, false);
});

test('v3.3.1 clean-chat mounts inline custom-input box on latest 5+ option card, replaces placeholder button, submits via callback, and clears on reply', async () => {
  const cleanSrc = fs.readFileSync(path.join(EXT_DIR, 'clean-chat.js'), 'utf8');
  const ctx = {
    innerWidth: 1280,
    innerHeight: 800,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    decodeURIComponent,
  };
  ctx.globalThis = ctx;
  new Function('globalThis', 'window', cleanSrc)(ctx, ctx);
  const C = ctx.MuseBridgeCleanChat;
  assert.equal(typeof C.syncCustomOptionInput, 'function');
  assert.equal(C.isCustomOptionButtonLabel('其他（自定义输入）'), true);
  assert.equal(C.isCustomOptionButtonLabel('选 A. 红色方案'), false);

  // Build minimal DOM mock with createElement / addEventListener / appendChild / removeChild
  function makeInteractiveEl(tag, attrs = {}, children = []) {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attributes: { ...attrs },
      children: [],
      childNodes: [],
      parentNode: null,
      parentElement: null,
      style: {},
      className: attrs.class || '',
      value: '',
      disabled: false,
      _listeners: {},
      getAttribute(name) {
        return name in this.attributes ? String(this.attributes[name]) : null;
      },
      setAttribute(name, val) {
        this.attributes[name] = String(val);
      },
      removeAttribute(name) {
        delete this.attributes[name];
      },
      addEventListener(evt, fn) {
        if (!this._listeners[evt]) this._listeners[evt] = [];
        this._listeners[evt].push(fn);
      },
      dispatch(evt, payload = {}) {
        for (const fn of this._listeners[evt] || []) fn(payload);
      },
      appendChild(child) {
        child.parentNode = this;
        child.parentElement = this;
        this.children.push(child);
        this.childNodes.push(child);
        return child;
      },
      removeChild(child) {
        this.children = this.children.filter((c) => c !== child);
        this.childNodes = this.childNodes.filter((c) => c !== child);
        child.parentNode = null;
        child.parentElement = null;
        return child;
      },
      get textContent() {
        if (this._text !== undefined) return this._text;
        return this.children.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        this._text = String(v);
      },
      querySelectorAll(sel) {
        const out = [];
        const matchOne = (node) => {
          for (const part of sel.split(',').map((s) => s.trim())) {
            if (part === 'button' && node.tagName === 'BUTTON') return true;
            if (part === '[role="button"]' && node.getAttribute('role') === 'button') return true;
            if (part === '[data-agy-custom-box="1"]' && node.getAttribute('data-agy-custom-box') === '1') return true;
            if (part === '[data-agy-custom-replaced="1"]' && node.getAttribute('data-agy-custom-replaced') === '1') return true;
            if (part === '[data-agy-hidden]' && node.getAttribute('data-agy-hidden') !== null) return true;
            if (part === '[data-agy-hidden-cmd]' && node.getAttribute('data-agy-hidden-cmd') !== null) return true;
            if (part === 'pre' && node.tagName === 'PRE') return true;
            if (part === 'p' && node.tagName === 'P') return true;
          }
          return false;
        };
        const walk = (node) => {
          for (const ch of node.children || []) {
            if (matchOne(ch)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
    };
    for (const ch of children) {
      if (typeof ch === 'string') el._text = ch;
      else el.appendChild(ch);
    }
    return el;
  }

  const head = makeInteractiveEl('head');
  const body = makeInteractiveEl('body');
  const docEl = makeInteractiveEl('html', {}, [head, body]);
  docEl.dataset = {};
  const mockDoc = {
    head,
    body,
    documentElement: docEl,
    createElement(tag) {
      return makeInteractiveEl(tag);
    },
    getElementById(id) {
      const findId = (n) => {
        if (n.id === id) return n;
        for (const ch of n.children || []) {
          const hit = findId(ch);
          if (hit) return hit;
        }
        return null;
      };
      return findId(docEl);
    },
    querySelectorAll(sel) {
      return docEl.querySelectorAll(sel);
    },
  };

  const labels = ['A. 红色方案', 'B. 蓝色方案', 'C. 绿色方案', 'D. 紫色方案', 'E. 金色方案', '其他（自定义输入）'];
  const buttons = labels.map((lbl) => makeInteractiveEl('button', {}, [lbl]));
  const stack = makeInteractiveEl('div', { class: 'opt-stack' }, buttons);
  const assistantBubble = makeInteractiveEl('div', { id: 'assistant-msg-6opts' }, [
    makeInteractiveEl('p', {}, ['请选择 5 个方案之一或自定义：']),
    stack,
  ]);
  body.appendChild(assistantBubble);

  const sent = [];
  const items = [
    {
      id: 'assistant-msg-6opts',
      role: 'assistant',
      content: '请选择 5 个方案之一或自定义：',
      quickReplies: labels,
      element: assistantBubble,
    },
  ];

  // Must NOT mount in 主聊天
  const mainRes = C.applyCleanChatPass(mockDoc, items, {
    enabled: true,
    sideChatMatched: false,
    isMainChat: true,
    onSendCustomReply: async (t) => {
      sent.push(t);
      return { ok: true };
    },
  });
  assert.equal(mainRes.customOptionMounted, false);
  assert.equal(mockDoc.querySelectorAll('[data-agy-custom-box="1"]').length, 0);

  // Mounts cleanly in AGY-Bridge side chat, hides duplicate placeholder button, submits typed custom text on Enter
  const sideRes = C.applyCleanChatPass(mockDoc, items, {
    enabled: true,
    sideChatMatched: true,
    isMainChat: false,
    onSendCustomReply: async (t) => {
      sent.push(t);
      return { ok: true };
    },
  });
  assert.equal(sideRes.customOptionMounted, true);
  assert.equal(buttons[5].getAttribute('data-agy-custom-replaced'), '1');
  const boxes = mockDoc.querySelectorAll('[data-agy-custom-box="1"]');
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].getAttribute('data-agy-ui'), '1');
  const inputEl = boxes[0].children[0];
  inputEl.value = '我要极光青色渐变';
  inputEl.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent, ['我要极光青色渐变']);

  // Once user reply arrives after the option card, inline custom input removes itself cleanly
  const userReply = makeInteractiveEl('div', { id: 'user-msg-1' }, ['我要极光青色渐变']);
  body.appendChild(userReply);
  const afterReply = C.applyCleanChatPass(
    mockDoc,
    [...items, { id: 'user-msg-1', role: 'user', content: '我要极光青色渐变', quickReplies: [], element: userReply }],
    { enabled: true, sideChatMatched: true, isMainChat: false },
  );
  assert.equal(afterReply.customOptionMounted, false);
  assert.equal(mockDoc.querySelectorAll('[data-agy-custom-box="1"]').length, 0);
  assert.equal(buttons[5].getAttribute('data-agy-custom-replaced'), null);

  // Deduplicates two adjacent custom-input buttons (e.g. "E. 其他（自定义输入）" + "其他（自定义输入）") even after reply
  const dupLabels = ['A. 选项一', 'B. 选项二', 'E. 其他（自定义输入）', '其他（自定义输入）'];
  const dupBtns = dupLabels.map((lbl) => makeInteractiveEl('button', {}, [lbl]));
  const dupStack = makeInteractiveEl('div', {}, dupBtns);
  const dupBubble = makeInteractiveEl('div', { id: 'assistant-msg-dup' }, [
    makeInteractiveEl('p', {}, ['请选择：']),
    dupStack,
  ]);
  body.appendChild(dupBubble);
  const dupReply = makeInteractiveEl('div', { id: 'user-msg-dup' }, ['A. 选项一']);
  body.appendChild(dupReply);
  C.applyCleanChatPass(
    mockDoc,
    [
      { id: 'assistant-msg-dup', role: 'assistant', content: '请选择：', quickReplies: dupLabels, element: dupBubble },
      { id: 'user-msg-dup', role: 'user', content: 'A. 选项一', quickReplies: [], element: dupReply },
    ],
    { enabled: true, sideChatMatched: true, isMainChat: false },
  );
  assert.equal(dupBtns[2].getAttribute('data-agy-custom-replaced'), null);
  assert.equal(dupBtns[3].getAttribute('data-agy-custom-replaced'), '1');
});



