import crypto from 'node:crypto';

export const BRIDGE_VERSION = '1.0.0';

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
      firstToken === 'inspect')
  ) {
    return {
      matched: true,
      command: firstToken,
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
