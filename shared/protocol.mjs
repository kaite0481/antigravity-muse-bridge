import crypto from 'node:crypto';

export const BRIDGE_VERSION = '1.0.0';
export const MUSE_PROTOCOL_VERSION = '3.3.1';

export const PREFIXES = Object.freeze({
  TASK: '[AGY-TASK',
  STATUS: '[AGY-STATUS',
  RESULT: '[AGY-RESULT',
  ERR: '[AGY-ERR',
});

export const OUTBOUND_PREFIXES = Object.freeze([
  PREFIXES.TASK,
  PREFIXES.STATUS,
  PREFIXES.RESULT,
  PREFIXES.ERR,
]);

export const DONE_SENTINEL = '[AGY-DONE]';

export const LOCK_STATES = Object.freeze({
  IDLE: 'IDLE',
  FORWARD_BUSY: 'FORWARD_BUSY',
  REVERSE_BUSY: 'REVERSE_BUSY',
  ABORTED: 'ABORTED',
});

export const WS_TYPES = Object.freeze({
  // Extension -> Daemon
  EXT_HELLO: 'ext.hello',
  EXT_PONG: 'ext.pong',
  EXT_TAB_STATE: 'ext.tab_state',
  EXT_RESPONSE: 'ext.response',
  EXT_TASK_PROGRESS: 'ext.task_progress',
  EXT_TASK_COMPLETE: 'ext.task_complete',
  EXT_REVERSE_TRIGGER: 'ext.reverse_trigger',
  EXT_SELECTORS_CALIBRATED: 'ext.selectors_calibrated',
  EXT_BOUND_THREAD_LEARNED: 'ext.bound_thread_learned',
  // Daemon -> Extension
  DAEMON_WELCOME: 'daemon.welcome',
  DAEMON_PING: 'daemon.ping',
  DAEMON_CMD: 'daemon.cmd',
  DAEMON_CONFIG_UPDATE: 'daemon.config_update',
  DAEMON_BRIDGE_ACTIVITY: 'daemon.bridge_activity',
  // Desktop Sidecar Relay <-> Daemon
  RELAY_HELLO: 'relay.hello',
  RELAY_PONG: 'relay.pong',
  RELAY_RESPONSE: 'relay.response',
  RELAY_TASK_PROGRESS: 'relay.task_progress',
  RELAY_TASK_COMPLETE: 'relay.task_complete',
  DAEMON_DESKTOP_DISPATCH: 'daemon.desktop_dispatch',
  DAEMON_DESKTOP_ABORT: 'daemon.desktop_abort',
  DAEMON_DESKTOP_STEER: 'daemon.desktop_steer',
  DAEMON_DESKTOP_STOP: 'daemon.desktop_stop',
  DAEMON_DESKTOP_INSPECT: 'daemon.desktop_inspect',
});

export const DAEMON_CMDS = Object.freeze({
  SEND_TASK: 'send_task',
  GET_HISTORY: 'get_history',
  INSPECT_DOM: 'inspect_dom',
  ABORT_GENERATION: 'abort_generation',
  INJECT_MESSAGE: 'inject_message',
  UPDATE_SELECTORS: 'update_selectors',
  START_PICKER: 'start_picker',
  ENSURE_SIDE_CHAT: 'ensure_side_chat',
});

export const SSE_EVENTS = Object.freeze({
  STATUS: 'status',
  LOG: 'log',
  FORWARD_UPDATE: 'forward_update',
  REVERSE_UPDATE: 'reverse_update',
  DOM_SNAPSHOT: 'dom_snapshot',
});

export function generateId(prefix = 'id') {
  const rand = crypto.randomBytes(6).toString('hex');
  return prefix ? `${prefix}_${rand}` : rand;
}

export function createEnvelope(type, payload = {}, id = generateId('msg')) {
  return {
    id,
    type,
    ts: new Date().toISOString(),
    payload,
  };
}

export function parseEnvelope(raw) {
  let obj = raw;
  if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
    try {
      obj = JSON.parse(raw.toString('utf8'));
    } catch (err) {
      return { ok: false, error: `Invalid JSON envelope: ${err.message}` };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'Envelope must be a JSON object' };
  }
  if (typeof obj.type !== 'string' || obj.type.length === 0) {
    return { ok: false, error: 'Envelope missing string "type"' };
  }
  return {
    ok: true,
    envelope: {
      id: typeof obj.id === 'string' && obj.id ? obj.id : generateId('msg'),
      type: obj.type,
      ts: typeof obj.ts === 'string' ? obj.ts : new Date().toISOString(),
      payload: obj.payload && typeof obj.payload === 'object' ? obj.payload : {},
    },
  };
}

export function normalizeTextForHash(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
}

export function hashContent(text) {
  const normalized = normalizeTextForHash(text);
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function hasBridgePrefix(text) {
  const trimmed = String(text ?? '').trimStart();
  return OUTBOUND_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function formatForwardPrompt({
  taskId,
  round,
  maxRounds,
  prompt,
  appendDoneSentinel = true,
  doneSentinel = DONE_SENTINEL,
}) {
  const header = `${PREFIXES.TASK} #${taskId} R${round}/${maxRounds}]`;
  let body = String(prompt ?? '').trim();
  if (appendDoneSentinel && doneSentinel && !body.includes(doneSentinel)) {
    body = `${body}\n\n(When your final response is complete, end with ${doneSentinel})`;
  }
  return `${header}\n${body}`;
}

export function formatStatusMessage(message, taskId = null) {
  const tag = taskId ? `${PREFIXES.STATUS} #${taskId}]` : `${PREFIXES.STATUS}]`;
  return `${tag} ${String(message ?? '').trim()}`;
}

export function formatErrorMessage(message, taskId = null) {
  const tag = taskId ? `${PREFIXES.ERR} #${taskId}]` : `${PREFIXES.ERR}]`;
  return `${tag} ${String(message ?? '').trim()}`;
}

/**
 * Splits a long reply into bridge-prefixed chunks, guaranteeing every chunk is <= maxChunkChars.
 */
export function chunkReplyText(
  text,
  maxChunkChars = 3200,
  { taskId = null, prefix = PREFIXES.RESULT } = {}
) {
  const safeMax = Math.max(200, Number(maxChunkChars) || 3200);
  const raw = String(text ?? '').replace(/\r\n/g, '\n').trim() || '(no output)';
  const idPart = taskId ? ` #${taskId}` : '';

  const singleHeader = `${prefix}${idPart}]\n`;
  if (singleHeader.length + raw.length <= safeMax) {
    return [`${singleHeader}${raw}`];
  }

  // Reserve space for multi-chunk header like "[AGY-RESULT #rev_abcdef123456 (99/99)]\n"
  const maxHeaderLen = `${prefix}${idPart} (999/999)]\n`.length;
  const bodyBudget = Math.max(80, safeMax - maxHeaderLen);

  const pieces = [];
  let remaining = raw;

  while (remaining.length > 0) {
    if (remaining.length <= bodyBudget) {
      pieces.push(remaining);
      break;
    }

    const window = remaining.slice(0, bodyBudget);
    let splitIdx = -1;

    // Prefer paragraph boundary in second half of window
    const paraIdx = window.lastIndexOf('\n\n');
    if (paraIdx >= Math.floor(bodyBudget * 0.4)) {
      splitIdx = paraIdx + 2;
    } else {
      const nlIdx = window.lastIndexOf('\n');
      if (nlIdx >= Math.floor(bodyBudget * 0.4)) {
        splitIdx = nlIdx + 1;
      } else {
        const spIdx = window.lastIndexOf(' ');
        if (spIdx >= Math.floor(bodyBudget * 0.5)) {
          splitIdx = spIdx + 1;
        } else {
          splitIdx = bodyBudget;
        }
      }
    }

    pieces.push(remaining.slice(0, splitIdx).trimEnd());
    remaining = remaining.slice(splitIdx).trimStart();
  }

  const total = pieces.length;
  return pieces.map((chunk, idx) => {
    const header =
      total === 1
        ? `${prefix}${idPart}]\n`
        : `${prefix}${idPart} (${idx + 1}/${total})]\n`;
    const full = `${header}${chunk}`;
    return full.length <= safeMax ? full : full.slice(0, safeMax);
  });
}

/**
 * Parses `/agy ...` commands from user text or raw reverse prompts.
 * Supports:
 *   /agy status | stop | reset | help
 *   /agy [new] [cwd=<path|"path">] [mode=<mode>] [model=<model>] <prompt>
 */
export function parseSlashCommand(rawText, slashPrefix = '/agy') {
  const text = String(rawText ?? '').trim();
  const prefix = String(slashPrefix || '/agy').trim();
  if (!text) return { matched: false };

  const lowerText = text.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();

  if (lowerText === lowerPrefix) {
    return { matched: true, command: 'help', prompt: '', newConversation: false };
  }
  if (!lowerText.startsWith(lowerPrefix)) {
    return { matched: false };
  }
  const afterPrefix = text.slice(prefix.length);
  if (afterPrefix.length > 0 && /^[A-Za-z0-9_-]/.test(afterPrefix)) {
    return { matched: false };
  }

  const rest = afterPrefix.replace(/^[\s:：]+/, '').trim();
  if (!rest) {
    return { matched: true, command: 'help', prompt: '', newConversation: false };
  }

  const firstSpace = rest.search(/\s/);
  const firstToken = (firstSpace === -1 ? rest : rest.slice(0, firstSpace)).toLowerCase();
  const afterFirst = firstSpace === -1 ? '' : rest.slice(firstSpace).trim();

  if (
    !afterFirst &&
    (firstToken === 'status' ||
      firstToken === 'stop' ||
      firstToken === 'reset' ||
      firstToken === 'help' ||
      firstToken === 'inspect' ||
      firstToken === 'sync')
  ) {
    return {
      matched: true,
      command: firstToken,
      prompt: '',
      newConversation: false,
    };
  }
  if (!afterFirst && (firstToken === 'sync-protocol' || firstToken === 'sync_protocol')) {
    return {
      matched: true,
      command: 'sync',
      prompt: '',
      newConversation: false,
    };
  }
  if (!afterFirst && (firstToken === 'monitor' || firstToken === 'trace' || firstToken === 'audit')) {
    return {
      matched: true,
      command: 'inspect',
      prompt: '',
      newConversation: false,
    };
  }
  if (!afterFirst && (firstToken === 'abort' || firstToken === 'cancel')) {
    return {
      matched: true,
      command: 'stop',
      prompt: '',
      newConversation: false,
    };
  }
  if (firstToken === 'cwd') {
    const cleanTarget = afterFirst.replace(/^["']|["']$/g, '').trim();
    return {
      matched: true,
      command: 'cwd',
      cwd: cleanTarget || undefined,
      prompt: '',
      newConversation: false,
    };
  }
  if (firstToken === 'new' && !afterFirst) {
    return {
      matched: true,
      command: 'new',
      prompt: '',
      newConversation: true,
    };
  }

  // Parse leading options: new, cwd=..., mode=..., model=...
  let cursor = rest;
  let newConversation = false;
  let cwd;
  let mode;
  let model;

  while (cursor.length > 0) {
    // Check `new` keyword
    const newMatch = cursor.match(/^new(?:\s+|$)/i);
    if (newMatch) {
      newConversation = true;
      cursor = cursor.slice(newMatch[0].length).trimStart();
      continue;
    }

    // Check key="value" or key='value' or key=value
    const optMatch = cursor.match(/^(cwd|mode|model)=(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+|$)/i);
    if (optMatch) {
      const key = optMatch[1].toLowerCase();
      const val = optMatch[2] ?? optMatch[3] ?? optMatch[4];
      if (key === 'cwd') cwd = val;
      if (key === 'mode') mode = val;
      if (key === 'model') model = val;
      cursor = cursor.slice(optMatch[0].length).trimStart();
      continue;
    }

    break;
  }

  const finalPrompt = cursor.trim();
  if (!finalPrompt && cwd && !newConversation && !mode && !model) {
    return {
      matched: true,
      command: 'cwd',
      cwd,
      prompt: '',
      newConversation: false,
    };
  }
  if (!finalPrompt && newConversation) {
    return {
      matched: true,
      command: 'new',
      cwd,
      mode,
      model,
      prompt: '',
      newConversation: true,
    };
  }

  return {
    matched: true,
    command: 'run',
    prompt: finalPrompt,
    cwd,
    mode,
    model,
    newConversation,
  };
}

/**
 * Extracts a fenced ```agy-cmd ... ``` JSON object if present.
 */
export function parseAgyCmdBlock(rawText) {
  const text = String(rawText ?? '');
  const match = text.match(/```agy-cmd\s*\r?\n([\s\S]*?)```/i);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1].trim());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Builds the canonical compact Muse Memory bootstrap prompt (~700 chars) so Muse
 * persists Antigravity Bridge rules into its own `记忆` file (strictly preserving
 * all other user memories and NEVER touching `人设`).
 */
export function buildMuseMemoryBootstrapPrompt({
  boundSideChat = 'AGY-Bridge',
  allowedWorkspaces = [],
} = {}) {
  const sideChat = String(boundSideChat || 'AGY-Bridge').trim() || 'AGY-Bridge';
  const dirs = Array.isArray(allowedWorkspaces)
    ? allowedWorkspaces.map((d) => String(d || '').trim()).filter(Boolean)
    : [];
  const dirLine =
    dirs.length > 0 ? `（当前白名单示例：${dirs.slice(0, 4).join(' / ')}）` : '';

  return [
    `【Antigravity Bridge 协议写入/更新指令 · v${MUSE_PROTOCOL_VERSION}】`,
    `请使用你内置的记忆保存工具，在你的「记忆」文件中新增或完整替换独立小节「Antigravity Bridge 协议 v${MUSE_PROTOCOL_VERSION}」（若记忆中已有旧版 Antigravity Bridge 协议条目请一并替换更新；严禁改动你的「人设」及用户的其他个人记忆）。写入完成后仅简短回复一句确认即可，本次不要输出 agy-cmd 代码块。`,
    '',
    `需永久记住的规则（仅在旁聊「${sideChat}」生效，主聊天绝不触发）：`,
    '1. 派发格式：用户用自然语言指挥本机 Antigravity 时，输出单个封闭的 ```agy-cmd``` JSON 块：{"action":"run","prompt":"...","mode":"auto"}；可用 action 含 run / inspect / cwd / stop / new / status / reset / sync。若用户消息以 /agy 开头或系统发来 [AGY-STATUS] 进度，请勿重复输出 agy-cmd。',
    '2. 单会话与插话纠偏：桥接永久锁定同一 Antigravity 对话。任务运行中若用户追问或纠偏，严禁发 stop+reset，直接发 {"action":"run","prompt":"..."} 实时插话注入；仅当用户明确说“新开对话”时才传 "newConversation":true 或 {"action":"new"}。',
    `3. 目录切换：支持中文目录别名（如 "下载文件夹"/"下载"、"桌面"、"反重力"）${dirLine}，通过 {"action":"cwd","cwd":"..."} 或 run 的 "cwd" 字段切换（不开新对话）。用户未点名换目录时，run 中请省略 "cwd" 字段以沿用当前目录，切勿硬编码写死旧目录。`,
    '4. 诚实急停与透明审计：调用 stop 后以系统 [AGY-STATUS] 返回的真实 RUN_STATE 为准，未见 RUN_STATE_IDLE 严禁谎报已停；随时可用 {"action":"inspect"} 核验真实轨迹，汇报结果时交叉核对 [AGY-RESULT] 末尾的 [审计 ...] 信息。',
    '5. 远程选项、自定义输入与多题向导：收到 Antigravity 选项或 [AGY-STATUS] ❓ 时，把全部选项完整转成原生可点击按钮（5 个以上绝不截断），且末尾附 1 个按钮「其他（自定义输入）」（若选项中已含「其他（自定义输入）」则勿重复添加第 2 个）。用户点「其他（自定义输入）」时绝不把字面文本发给反重力，应先提示用户输入真实内容再发回同一会话；用户直接打字也直接发回。若一次收到多组独立问题（如问题 1/5~5/5），先简短告知总题数及支持一次答全（如 1A 2B 3自定义:xxx），同时逐题弹卡片（1/N→N/N），未答完前绝不提前发残缺 agy-cmd，全答完后一次性汇总发回同一会话。收到 🔔 审批提醒时立刻如实转告用户，严禁伪造审批。',
  ].join('\n');
}

/**
 * Detects whether an Antigravity reply contains interactive choice(s) / multi-question set,
 * returning a crisp 1-line just-in-time rendering hint for Muse (zero reliance on long-term memory).
 */
export function detectRemoteOptionsHint(outputText) {
  const text = String(outputText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';

  // Detect multi-question sets such as `问题 1/5` .. `问题 5/5`, `问题 1：` + `问题 2：`, or `Q1:` + `Q2:`
  const slashMatches = Array.from(text.matchAll(/问题\s*(\d+)\s*[/／]\s*(\d+)/g));
  let multiCount = 0;
  if (slashMatches.length >= 2) {
    const declaredTotals = slashMatches.map((m) => Number(m[2])).filter((n) => Number.isFinite(n) && n >= 2 && n <= 20);
    const distinctIdx = new Set(slashMatches.map((m) => m[1])).size;
    multiCount = Math.max(distinctIdx, declaredTotals.length > 0 ? Math.max(...declaredTotals) : 0);
  } else {
    const numberedQs = new Set(
      Array.from(text.matchAll(/(?:^|\n)\s*(?:\*\*)?(?:问题\s*(\d+)|Q(\d+))\s*[：:.]/gi)).map((m) => m[1] || m[2]),
    );
    if (numberedQs.size >= 2) multiCount = numberedQs.size;
  }

  const lines = text.split('\n');
  const letteredOptions = lines.filter((l) => /^\s*(?:[-*•]\s*)?(?:\*\*)?[A-Ha-h][.、)）](?:\*\*)?\s+\S/.test(l));
  const numberedOptions = lines.filter((l) => /^\s*(?:[-*•]\s*)?(?:\*\*)?[1-9][0-6]?[.、)）](?:\*\*)?\s+\S/.test(l));
  const hasChoiceCue =
    /(?:请选择|选一个|选项|方案选择|回复选项|其他（自定义输入）|自定义回答|等待你的?回复|等待选择)/i.test(text);

  if (multiCount >= 2 && (letteredOptions.length >= 4 || numberedOptions.length >= 4 || hasChoiceCue)) {
    return `[Muse呈现提示: 共${multiCount}题，请逐题弹原生选项卡片(1/${multiCount}→${multiCount}/${multiCount}，每卡完整保留全部选项且末尾保留1个「其他（自定义输入）」，已有则勿重复加)，未答完勿提前发agy-cmd，全答完或主人一次答全后再统一发回同一会话]`;
  }

  const hasSingleOptions =
    letteredOptions.length >= 2 || (hasChoiceCue && numberedOptions.length >= 2);
  if (hasSingleOptions) {
    return '[Muse呈现提示: 请将全部选项完整转成原生可点选项卡片(不截断)，末尾保留1个「其他（自定义输入）」按钮(已有则勿重复加)；若主人点自定义请引导其打字后再发回同一会话]';
  }

  return '';
}

const SENSITIVE_KEY_RE = /(token|authorization|password|cookie|secret|apikey|api_key)/i;

export function sanitizeForLog(value, depth = 0) {
  if (depth > 5) return '[MaxDepth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 1000 ? `${value.slice(0, 1000)}…[truncated]` : value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeForLog(item, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizeForLog(v, depth + 1);
    }
  }
  return out;
}
