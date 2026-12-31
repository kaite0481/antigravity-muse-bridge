(function (root) {
  'use strict';

  const BRIDGE_PREFIXES = Object.freeze([
    '[AGY-TASK',
    '[AGY-STATUS',
    '[AGY-RESULT',
    '[AGY-ERR'
  ]);

  const DEFAULT_DONE_SENTINEL = '[AGY-DONE]';
  const DEFAULT_SLASH_PREFIX = '/agy';
  const CONTROL_ACTIONS = new Set([
    'status', 'inspect', 'monitor', 'trace', 'audit',
    'stop', 'abort', 'cancel', 'reset', 'help', 'cwd', 'new',
    'sync', 'sync-protocol', 'sync_protocol'
  ]);
  const VALID_MODES = new Set(['plan', 'accept-edits', 'auto']);

  function normalizeText(text) {
    if (typeof text !== 'string') return '';
    return text
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .trim();
  }

  // Pure synchronous SHA-256 (FIPS 180-4) for UTF-8 strings.
  // Matches Node's crypto.createHash('sha256').update(text, 'utf8').digest('hex').
  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str);
    }
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let code = str.charCodeAt(i);
      if (code < 0x80) {
        out.push(code);
      } else if (code < 0x800) {
        out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(++i);
        code = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
      } else {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function sha256Hex(text) {
    const bytes = utf8Bytes(String(text ?? ''));
    const bitLen = bytes.length * 8;
    const totalLen = Math.ceil((bytes.length + 9) / 64) * 64;
    const buf = new Uint8Array(totalLen);
    buf.set(bytes);
    buf[bytes.length] = 0x80;

    const view = new DataView(buf.buffer);
    const highBits = Math.floor(bitLen / 0x100000000);
    const lowBits = bitLen >>> 0;
    view.setUint32(totalLen - 8, highBits, false);
    view.setUint32(totalLen - 4, lowBits, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;

    const w = new Uint32Array(64);

    for (let offset = 0; offset < totalLen; offset += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = view.getUint32(offset + i * 4, false);
      }
      for (let i = 16; i < 64; i++) {
        const s0 =
          ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
          ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
          (w[i - 15] >>> 3);
        const s1 =
          ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
          ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
          (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }

      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;

      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;

        h = g;
        g = f;
        f = e;
        e = (d + temp1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) >>> 0;
      }

      h0 = (h0 + a) >>> 0;
      h1 = (h1 + b) >>> 0;
      h2 = (h2 + c) >>> 0;
      h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0;
      h5 = (h5 + f) >>> 0;
      h6 = (h6 + g) >>> 0;
      h7 = (h7 + h) >>> 0;
    }

    const parts = [h0, h1, h2, h3, h4, h5, h6, h7];
    return parts.map((n) => n.toString(16).padStart(8, '0')).join('');
  }

  function hasBridgePrefix(text) {
    const norm = normalizeText(text).toUpperCase();
    if (!norm) return false;
    return BRIDGE_PREFIXES.some((prefix) => norm.startsWith(prefix));
  }

  const SYNTHETIC_ID_RE = /^(?:msg-idx-|syn-|(?:user|assistant|unknown):\d+:)/i;

  function isRealDomId(id) {
    if (!id || typeof id !== 'string') return false;
    const trimmed = id.trim();
    if (!trimmed) return false;
    return !SYNTHETIC_ID_RE.test(trimmed);
  }

  function computeMessageFingerprint(msg) {
    if (!msg) return '';
    if (msg.id && typeof msg.id === 'string' && msg.id.length > 0) {
      return msg.id;
    }
    const role = msg.role || 'unknown';
    const norm = normalizeText(msg.content || msg.text || '');
    return `${role}:${sha256Hex(norm).slice(0, 24)}`;
  }

  class EchoGuard {
    constructor({ maxHashes = 500, initialHashes = [] } = {}) {
      this.maxHashes = maxHashes;
      this.echoHashes = new Set();
      this.seenFingerprints = new Set();
      this.processedTriggers = new Set();
      this.watermarkSeeded = false;
      this.addHashes(initialHashes);
    }

    _addHash(hash) {
      if (!hash || typeof hash !== 'string') return;
      if (this.echoHashes.has(hash)) {
        this.echoHashes.delete(hash);
      }
      this.echoHashes.add(hash);
      while (this.echoHashes.size > this.maxHashes) {
        const oldest = this.echoHashes.values().next().value;
        this.echoHashes.delete(oldest);
      }
    }

    addHashes(hashes) {
      if (!Array.isArray(hashes)) return;
      for (const h of hashes) {
        this._addHash(h);
      }
    }

    recordOutbound(text, explicitHash) {
      const norm = normalizeText(text);
      const normHash = sha256Hex(norm);
      const rawHash = sha256Hex(String(text ?? ''));
      this._addHash(normHash);
      if (rawHash !== normHash) this._addHash(rawHash);
      if (explicitHash) this._addHash(explicitHash);
      return normHash;
    }

    isEcho(text, explicitIdOrHash) {
      if (hasBridgePrefix(text)) return true;
      const norm = normalizeText(text);
      if (!norm) return false;
      if (this.echoHashes.has(sha256Hex(norm))) return true;
      if (this.echoHashes.has(sha256Hex(String(text ?? '')))) return true;
      if (explicitIdOrHash && this.echoHashes.has(explicitIdOrHash)) return true;
      return false;
    }

    seedWatermark(messages) {
      this.seenFingerprints.clear();
      if (Array.isArray(messages)) {
        for (const msg of messages) {
          this.markSeen(msg);
        }
      }
      this.watermarkSeeded = true;
    }

    isSeen(msg) {
      if (!msg) return false;
      if (isRealDomId(msg.id)) {
        return this.seenFingerprints.has(`id:${msg.id.trim()}`);
      }
      const fp = computeMessageFingerprint(msg);
      const contentHash = sha256Hex(normalizeText(msg.content || msg.text || ''));
      return this.seenFingerprints.has(fp) || this.seenFingerprints.has(`h:${msg.role || 'u'}:${contentHash}`);
    }

    markSeen(msg) {
      if (!msg) return;
      if (isRealDomId(msg.id)) {
        this.seenFingerprints.add(`id:${msg.id.trim()}`);
        return;
      }
      const fp = computeMessageFingerprint(msg);
      if (fp) this.seenFingerprints.add(fp);
      const contentHash = sha256Hex(normalizeText(msg.content || msg.text || ''));
      this.seenFingerprints.add(`h:${msg.role || 'u'}:${contentHash}`);
    }

    hasProcessedTrigger(triggerId) {
      return Boolean(triggerId && this.processedTriggers.has(triggerId));
    }

    markProcessedTrigger(triggerId) {
      if (!triggerId) return;
      this.processedTriggers.add(triggerId);
      while (this.processedTriggers.size > this.maxHashes) {
        const oldest = this.processedTriggers.values().next().value;
        this.processedTriggers.delete(oldest);
      }
    }

    exportHashes() {
      return Array.from(this.echoHashes);
    }
  }

  function parseSlashCommand(text, slashPrefix = DEFAULT_SLASH_PREFIX) {
    const norm = normalizeText(text);
    if (!norm) return null;
    if (hasBridgePrefix(norm)) return null;

    const prefix = (slashPrefix || DEFAULT_SLASH_PREFIX).trim();
    if (!prefix) return null;

    const lowerNorm = norm.toLowerCase();
    const lowerPrefix = prefix.toLowerCase();
    if (!lowerNorm.startsWith(lowerPrefix)) return null;

    const afterPrefix = norm.slice(prefix.length);
    if (afterPrefix.length > 0 && /^[A-Za-z0-9_-]/.test(afterPrefix)) {
      // Avoid matching `/agyfoo` while allowing `/agy 计算...` and `/agy计算...` (CJK without space)
      return null;
    }

    let rest = afterPrefix.replace(/^[\s:：]+/, '').trim();
    if (!rest) {
      return {
        kind: 'control',
        controlAction: 'help',
        raw: norm
      };
    }

    const firstTokenMatch = rest.match(/^(\S+)([\s\S]*)$/);
    const firstLower = firstTokenMatch ? firstTokenMatch[1].toLowerCase() : '';
    const remainderAfterFirst = firstTokenMatch ? firstTokenMatch[2].trim() : '';

    if (firstLower === 'status' && !remainderAfterFirst) {
      return { kind: 'control', controlAction: 'status', raw: norm };
    }
    if ((firstLower === 'inspect' || firstLower === 'monitor' || firstLower === 'trace' || firstLower === 'audit') && !remainderAfterFirst) {
      return { kind: 'control', controlAction: 'inspect', raw: norm };
    }
    if ((firstLower === 'stop' || firstLower === 'abort' || firstLower === 'cancel') && !remainderAfterFirst) {
      return { kind: 'control', controlAction: 'stop', raw: norm };
    }
    if (firstLower === 'stop' || firstLower === 'abort' || firstLower === 'cancel') {
      return { kind: 'control', controlAction: 'stop', prompt: remainderAfterFirst, raw: norm };
    }
    if (firstLower === 'reset' && !remainderAfterFirst) {
      return { kind: 'control', controlAction: 'reset', raw: norm };
    }
    if (firstLower === 'help' && !remainderAfterFirst) {
      return { kind: 'control', controlAction: 'help', raw: norm };
    }
    if ((firstLower === 'sync' || firstLower === 'sync-protocol' || firstLower === 'sync_protocol') && !remainderAfterFirst) {
      return { kind: 'control', controlAction: 'sync', raw: norm };
    }
    if (firstLower === 'cwd') {
      const cleanCwd = remainderAfterFirst.replace(/^["']|["']$/g, '').trim();
      const out = { kind: 'control', controlAction: 'cwd', raw: norm };
      if (cleanCwd) out.cwd = cleanCwd;
      return out;
    }
    if (firstLower === 'new' && !remainderAfterFirst) {
      return { kind: 'control', controlAction: 'new', newConversation: true, raw: norm };
    }

    let newConversation = false;
    if (firstLower === 'new') {
      newConversation = true;
      rest = remainderAfterFirst;
    }

    // Parse leading key=value options (cwd=..., mode=..., model=...)
    let cwd;
    let mode;
    let model;

    const optionRegex = /^(cwd|mode|model)=(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+|$)/i;
    while (rest.length > 0) {
      const m = rest.match(optionRegex);
      if (!m) break;
      const key = m[1].toLowerCase();
      const val = (m[2] ?? m[3] ?? m[4] ?? '').trim();
      if (key === 'cwd' && val) cwd = val;
      if (key === 'mode' && VALID_MODES.has(val.toLowerCase())) mode = val.toLowerCase();
      if (key === 'model' && val) model = val;
      rest = rest.slice(m[0].length).trimStart();
    }

    const prompt = rest.trim();
    if (!prompt) {
      if (cwd && !newConversation && !mode && !model) {
        return { kind: 'control', controlAction: 'cwd', cwd, raw: norm };
      }
      if (newConversation) {
        const out = { kind: 'control', controlAction: 'new', newConversation: true, raw: norm };
        if (cwd) out.cwd = cwd;
        return out;
      }
      return { kind: 'control', controlAction: 'help', raw: norm };
    }

    const result = {
      kind: 'slash',
      prompt,
      newConversation,
      raw: norm
    };
    if (cwd) result.cwd = cwd;
    if (mode) result.mode = mode;
    if (model) result.model = model;
    return result;
  }

  function extractAgyCmdBlocks(text) {
    const norm = normalizeText(text);
    if (!norm || hasBridgePrefix(norm)) return [];

    // Match BOTH standard ```agy-cmd\n{...}\n``` AND live Muse split-header form:
    // agy-cmd\n\n```(json|agy-cmd)?\n{...}\n```
    const patterns = [
      /```[ \t]*agy-cmd[ \t]*\n([\s\S]*?)\n?[ \t]*```(?:\s|$)/gi,
      /(?:^|\n)[ \t]*agy-cmd[ \t]*\n+[ \t]*```(?:json|agy-cmd)?[ \t]*\n([\s\S]*?)\n?[ \t]*```(?:\s|$)/gi
    ];

    const rawMatches = [];
    const seenBodySpans = new Set();

    for (const regex of patterns) {
      let match;
      while ((match = regex.exec(norm)) !== null) {
        const body = match[1];
        const relOffset = match[0].indexOf(body);
        const bodyStart = match.index + Math.max(0, relOffset);
        const spanKey = `${bodyStart}:${bodyStart + body.length}`;
        if (seenBodySpans.has(spanKey)) continue;
        seenBodySpans.add(spanKey);
        rawMatches.push({ pos: bodyStart, jsonStr: body.trim() });
      }
    }

    rawMatches.sort((a, b) => a.pos - b.pos);

    const results = [];
    for (const item of rawMatches) {
      const jsonStr = item.jsonStr;
      if (!jsonStr) continue;
      let parsed;
      try {
        parsed = JSON.parse(jsonStr);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;

      const rawAction = typeof parsed.action === 'string' ? parsed.action.trim().toLowerCase() : 'run';
      if (CONTROL_ACTIONS.has(rawAction)) {
        const normalizedAction =
          rawAction === 'abort' || rawAction === 'cancel'
            ? 'stop'
            : rawAction === 'monitor' || rawAction === 'trace' || rawAction === 'audit'
              ? 'inspect'
              : rawAction === 'sync-protocol' || rawAction === 'sync_protocol'
                ? 'sync'
                : rawAction;
        const ctrl = {
          kind: 'control',
          id: typeof parsed.id === 'string' ? parsed.id.trim() : undefined,
          action: normalizedAction,
          controlAction: normalizedAction
        };
        if (typeof parsed.cwd === 'string' && parsed.cwd.trim()) ctrl.cwd = parsed.cwd.trim();
        if (typeof parsed.prompt === 'string' && parsed.prompt.trim() && !hasBridgePrefix(parsed.prompt)) {
          ctrl.prompt = parsed.prompt.trim();
        }
        if (normalizedAction === 'new') ctrl.newConversation = true;
        results.push(ctrl);
        continue;
      }

      if (rawAction !== 'run' && rawAction !== 'exec' && rawAction !== 'task' && rawAction !== 'steer' && rawAction !== 'followup') {
        continue;
      }

      const prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : '';
      if (!prompt || hasBridgePrefix(prompt)) continue;

      const cmd = {
        kind: 'muse_cmd',
        id: typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : undefined,
        action: 'run',
        prompt,
        newConversation: Boolean(parsed.newConversation)
      };
      if (typeof parsed.cwd === 'string' && parsed.cwd.trim()) cmd.cwd = parsed.cwd.trim();
      if (typeof parsed.mode === 'string' && VALID_MODES.has(parsed.mode.trim().toLowerCase())) {
        cmd.mode = parsed.mode.trim().toLowerCase();
      }
      if (typeof parsed.model === 'string' && parsed.model.trim()) cmd.model = parsed.model.trim();
      results.push(cmd);
    }

    return results;
  }

  function extractCodeBlocks(markdown) {
    const text = normalizeText(markdown);
    if (!text) return [];
    const blocks = [];
    const regex = /```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*?)```/g;
    let m;
    while ((m = regex.exec(text)) !== null) {
      blocks.push({
        lang: (m[1] || '').trim(),
        code: m[2].replace(/\n$/, '')
      });
    }
    return blocks;
  }

  function stripDoneSentinel(text, sentinel = DEFAULT_DONE_SENTINEL) {
    const norm = normalizeText(text);
    const marker = sentinel || DEFAULT_DONE_SENTINEL;
    if (!norm || !marker) {
      return { cleaned: norm, hasSentinel: false };
    }
    const idx = norm.lastIndexOf(marker);
    if (idx === -1) {
      return { cleaned: norm, hasSentinel: false };
    }
    // Check if sentinel appears as standalone line or at end (not inside prose quote mid-sentence)
    const after = norm.slice(idx + marker.length).trim();
    const isNearEnd = after.length <= 24;
    if (!isNearEnd) {
      return { cleaned: norm, hasSentinel: false };
    }
    const cleaned = (norm.slice(0, idx) + (after ? '\n' + after : '')).trim();
    return { cleaned, hasSentinel: true };
  }

  function detectReverseTriggers(messages, options = {}) {
    const {
      echoGuard,
      config = {},
      sideChatMatched = true,
      sideChatName = '',
      isBusy = false
    } = options;

    if (!echoGuard || !echoGuard.watermarkSeeded) return [];
    if (!Array.isArray(messages) || messages.length === 0) return [];

    const strictSideChat = config.strictSideChat !== false;
    if (strictSideChat && !sideChatMatched) return [];

    const reverseCfg = config.reverse || {};
    if (reverseCfg.enabled === false) return [];

    const allowUserSlash = reverseCfg.allowUserSlashCommand !== false;
    const allowMuseDelegated = reverseCfg.allowMuseDelegated !== false;
    const slashPrefix = reverseCfg.slashPrefix || DEFAULT_SLASH_PREFIX;

    const triggers = [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const text = normalizeText(msg.content || msg.text || '');
      if (!text) continue;

      if (echoGuard.isEcho(text, msg.id)) {
        echoGuard.markSeen(msg);
        continue;
      }

      if (echoGuard.isSeen(msg)) continue;

      const msgId = computeMessageFingerprint(msg);

      if (msg.role === 'user') {
        echoGuard.markSeen(msg);
        if (!allowUserSlash) continue;
        const parsed = parseSlashCommand(text, slashPrefix);
        if (!parsed) continue;
        const triggerId = `user:${msgId}`;
        if (echoGuard.hasProcessedTrigger(triggerId)) continue;
        echoGuard.markProcessedTrigger(triggerId);
        triggers.push({
          source: 'extension_user',
          triggerMessageId: triggerId,
          rawText: text,
          sideChatName,
          command: parsed,
          controlAction: parsed.controlAction,
          prompt: parsed.prompt,
          cwd: parsed.cwd,
          mode: parsed.mode,
          model: parsed.model,
          newConversation: Boolean(parsed.newConversation)
        });
      } else if (msg.role === 'assistant') {
        const isLastAssistant = i === messages.length - 1;
        // Wait until assistant finishes streaming before acting on delegated blocks
        if (isBusy && isLastAssistant) {
          continue;
        }
        const blocks = extractAgyCmdBlocks(text);
        if (blocks.length === 0) {
          // Never mark the trailing assistant message as seen while it might still be streaming
          // (live muse.ai can stream tokens with busy=false); finalize seen only once another message follows.
          if (!isLastAssistant) {
            echoGuard.markSeen(msg);
          }
          continue;
        }
        if (!isLastAssistant || !isRealDomId(msg.id)) {
          echoGuard.markSeen(msg);
        }
        if (!allowMuseDelegated) continue;

        // #58: Suppress redundant assistant agy-cmd blocks replying directly to a user /agy command
        // (skipping any bridge-injected [AGY-STATUS]/[AGY-RESULT] bubbles in between).
        let prevRealMsg = null;
        for (let p = i - 1; p >= 0; p--) {
          const cand = messages[p];
          const candText = normalizeText(cand?.content || cand?.text || '');
          if (!candText || hasBridgePrefix(candText)) continue;
          prevRealMsg = cand;
          break;
        }
        if (
          prevRealMsg &&
          prevRealMsg.role === 'user' &&
          parseSlashCommand(prevRealMsg.content || prevRealMsg.text || '', slashPrefix)
        ) {
          if (!isLastAssistant) {
            echoGuard.markSeen(msg);
          }
          continue;
        }

        for (let b = 0; b < blocks.length; b++) {
          const cmd = blocks[b];
          const triggerId = cmd.id ? `muse:${cmd.id}` : `muse:${msgId}:${b}`;
          if (echoGuard.hasProcessedTrigger(triggerId)) continue;
          echoGuard.markProcessedTrigger(triggerId);
          triggers.push({
            source: 'extension_muse',
            triggerMessageId: triggerId,
            rawText: text,
            sideChatName,
            command: cmd,
            controlAction: cmd.controlAction,
            prompt: cmd.prompt,
            cwd: cmd.cwd,
            mode: cmd.mode,
            model: cmd.model,
            newConversation: Boolean(cmd.newConversation)
          });
        }
      }
    }

    return triggers;
  }

  class CompletionStateMachine {
    constructor(options = {}) {
      this.taskId = options.taskId || `task-${Date.now()}`;
      this.baselineCount = options.baselineCount || 0;
      this.baselineLastAssistantId = options.baselineLastAssistantId || null;
      this.baselineLastAssistantHash = options.baselineLastAssistantHash || null;
      this.startedAt = options.startedAt ?? Date.now();
      this.timeoutMs = options.timeoutMs ?? 300000;
      this.quiescenceMs = options.quiescenceMs ?? 4000;
      this.toolQuiescenceMs = options.toolQuiescenceMs ?? 8000;
      this.doneSentinel = options.doneSentinel ?? DEFAULT_DONE_SENTINEL;
      this.sentinelSettleMs = options.sentinelSettleMs ?? 800;

      this.aborted = false;
      this.completed = false;
      this.seenNewReply = false;
      this.lastContent = '';
      this.lastContentHash = '';
      this.lastChangeAt = this.startedAt;
      this.latestMessage = null;
      this.hadToolActivity = false;
    }

    abort(reason = 'aborted', nowMs = Date.now()) {
      this.aborted = true;
      this.completed = true;
      return this._buildResult({
        ok: false,
        done: false,
        reason,
        error: `Generation aborted (${reason})`,
        nowMs
      });
    }

    evaluate(snapshot, nowMs = Date.now()) {
      if (this.completed) {
        return { state: 'already_complete' };
      }
      if (this.aborted) {
        return { state: 'complete', result: this.abort('aborted', nowMs) };
      }

      const messages = Array.isArray(snapshot?.messages) ? snapshot.messages : [];
      const busy = Boolean(snapshot?.busy);
      const toolActivity = Boolean(snapshot?.toolActivity);
      if (toolActivity) this.hadToolActivity = true;

      // Find latest assistant message (excluding any bridge echo)
      let latestAssistant = null;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role === 'assistant' && !hasBridgePrefix(m.content || '')) {
          latestAssistant = m;
          break;
        }
      }

      const elapsedMs = Math.max(0, nowMs - this.startedAt);

      if (latestAssistant) {
        const msgId = computeMessageFingerprint(latestAssistant);
        const rawText = normalizeText(latestAssistant.content || '');
        const hash = sha256Hex(rawText);

        const isNewByCount = messages.length > this.baselineCount;
        const isNewById = this.baselineLastAssistantId !== null && msgId !== this.baselineLastAssistantId;
        const isNewByHash = this.baselineLastAssistantHash !== null && hash !== this.baselineLastAssistantHash;
        const hadNoBaseline = this.baselineCount === 0 && this.baselineLastAssistantId === null;

        if (isNewByCount || isNewById || isNewByHash || hadNoBaseline) {
          this.seenNewReply = true;
          this.latestMessage = latestAssistant;
          if (hash !== this.lastContentHash) {
            this.lastContent = rawText;
            this.lastContentHash = hash;
            this.lastChangeAt = nowMs;
          }
        }
      }

      // Check timeout first
      if (elapsedMs >= this.timeoutMs) {
        this.completed = true;
        return {
          state: 'complete',
          result: this._buildResult({
            ok: false,
            done: false,
            reason: 'timeout',
            error: `Timed out after ${this.timeoutMs}ms waiting for Muse reply`,
            nowMs
          })
        };
      }

      if (!this.seenNewReply || !this.lastContent) {
        return {
          state: 'pending',
          progress: {
            taskId: this.taskId,
            stage: toolActivity ? 'tool_activity' : 'waiting_bubble',
            chars: 0,
            preview: '',
            busy,
            toolActivity,
            elapsedMs
          }
        };
      }

      const { hasSentinel } = stripDoneSentinel(this.lastContent, this.doneSentinel);
      const quietForMs = Math.max(0, nowMs - this.lastChangeAt);

      // Fast-path: [AGY-DONE] sentinel seen + not busy + short settle
      if (hasSentinel && !busy && quietForMs >= this.sentinelSettleMs) {
        this.completed = true;
        return {
          state: 'complete',
          result: this._buildResult({
            ok: true,
            done: true,
            reason: 'sentinel',
            nowMs
          })
        };
      }

      // Fallback quiescence: not busy + no active tool widget + stable text for window
      const requiredQuietMs = toolActivity || this.hadToolActivity
        ? Math.max(this.quiescenceMs, this.toolQuiescenceMs)
        : this.quiescenceMs;

      if (!busy && !toolActivity && quietForMs >= requiredQuietMs) {
        this.completed = true;
        return {
          state: 'complete',
          result: this._buildResult({
            ok: true,
            done: true,
            reason: 'quiescence',
            nowMs
          })
        };
      }

      let stage = 'streaming';
      if (hasSentinel) stage = 'sentinel_detected';
      else if (toolActivity) stage = 'tool_activity';
      else if (!busy) stage = 'settling';

      return {
        state: 'pending',
        progress: {
          taskId: this.taskId,
          stage,
          chars: this.lastContent.length,
          preview: this.lastContent.slice(-160),
          busy,
          toolActivity,
          elapsedMs
        }
      };
    }

    _buildResult({ ok, done, reason, error, nowMs }) {
      const rawContent = this.lastContent || '';
      const { cleaned } = stripDoneSentinel(rawContent, this.doneSentinel);
      const codeBlocks = extractCodeBlocks(cleaned);
      const quickReplies = Array.isArray(this.latestMessage?.quickReplies)
        ? this.latestMessage.quickReplies.slice()
        : [];
      const messageId = this.latestMessage ? computeMessageFingerprint(this.latestMessage) : null;

      const res = {
        ok,
        taskId: this.taskId,
        done,
        reason,
        content: cleaned,
        rawContent,
        codeBlocks,
        quickReplies,
        elapsedMs: Math.max(0, (nowMs ?? Date.now()) - this.startedAt),
        messageId
      };
      if (error) res.error = error;
      return res;
    }
  }

  root.MuseBridgeProtocol = {
    BRIDGE_PREFIXES,
    DEFAULT_DONE_SENTINEL,
    DEFAULT_SLASH_PREFIX,
    normalizeText,
    sha256Hex,
    hasBridgePrefix,
    isRealDomId,
    computeMessageFingerprint,
    EchoGuard,
    parseSlashCommand,
    extractAgyCmdBlocks,
    extractCodeBlocks,
    stripDoneSentinel,
    detectReverseTriggers,
    CompletionStateMachine
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
