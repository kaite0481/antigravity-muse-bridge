import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  host: '127.0.0.1',
  port: 18790,
  boundSideChat: 'AGY-Bridge',
  strictSideChat: true,
  boundThreadPaths: {},
  museDesktop: {
    enabled: true,
    cdpPort: 9229,
    pollIntervalMs: 3000,
    autoSwitchSideChat: false,
    preferOverExtension: true,
  },
  forward: {
    maxRounds: 5,
    perTurnTimeoutMs: 300000,
    totalSessionTimeoutMs: 1800000,
    quiescenceMs: 4000,
    toolQuiescenceMs: 8000,
    sendCooldownMs: 3000,
    doneSentinel: '[AGY-DONE]',
  },
  reverse: {
    enabled: true,
    allowUserSlashCommand: true,
    allowMuseDelegated: true,
    slashPrefix: '/agy',
    maxConcurrent: 1,
    timeoutMs: 600000,
    statusUpdateIntervalMs: 30000,
    silentStatusPush: true,
    liveTelemetryPush: true,
    compactAudit: true,
    autoSyncProtocolToMuse: true,
    autoCreateSideChat: true,
    maxReplyChunkChars: 3200,
    agyPath: path.join(os.homedir(), '.gemini', 'bin', 'agy.exe'),
    executorBackend: 'auto',
    allowMuseModeOverride: false,
    agyMode: 'auto',
    agySkipPermissions: false,
    agyModel: '',
    defaultCwd: path.join(os.homedir(), 'Downloads'),
    allowedWorkspaces: [path.join(os.homedir(), 'Downloads')],
  },
  ui: {
    cleanChatMode: true,
    showFloatingPill: true,
    hideResultMessages: true,
  },
  updates: {
    autoCheck: true,
    checkIntervalHours: 6,
  },
  extension: {
    allowedOrigins: [],
  },
});

export const DEFAULT_SELECTORS = Object.freeze({
  input: '',
  sendButton: '',
  messageList: '',
  messageItem: '',
  stopButton: '',
  sideChatTitle: '',
  quickReplyContainer: '',
  toolActivity: '',
  updatedAt: null,
  source: 'default',
});

export const DEFAULT_STATE = Object.freeze({
  killSwitch: false,
  killSwitchReason: '',
  echoHashes: [],
  seenTriggerIds: [],
  lastConversationBySideChat: {},
  recentForwardSessions: [],
  recentReverseTasks: [],
  syncedProtocolVersion: '',
  syncedProtocolAt: null,
  syncedProtocolSideChat: '',
  updatedAt: null,
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function deepMerge(target, source) {
  const base = isPlainObject(target) ? cloneJson(target) : {};
  if (!isPlainObject(source)) return base;

  for (const [key, val] of Object.entries(source)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (val === undefined) continue;
    if (isPlainObject(val) && isPlainObject(base[key])) {
      base[key] = deepMerge(base[key], val);
    } else if (Array.isArray(val)) {
      base[key] = cloneJson(val);
    } else if (isPlainObject(val)) {
      base[key] = deepMerge({}, val);
    } else {
      base[key] = val;
    }
  }
  return base;
}

export function getBridgeHome(overrideHomeDir) {
  return (
    overrideHomeDir ||
    process.env.MUSE_BRIDGE_HOME ||
    path.join(os.homedir(), '.antigravity-muse-bridge')
  );
}

export function getBridgePaths(homeDir) {
  const root = getBridgeHome(homeDir);
  const logsDir = path.join(root, 'logs');
  return {
    root,
    logsDir,
    tokenFile: path.join(root, 'token'),
    configFile: path.join(root, 'config.json'),
    selectorsFile: path.join(root, 'selectors.json'),
    stateFile: path.join(root, 'state.json'),
    logFile: path.join(logsDir, 'bridge.jsonl'),
  };
}

export function ensureBridgeDirs(homeDir) {
  const paths = getBridgePaths(homeDir);
  fs.mkdirSync(paths.root, { recursive: true });
  fs.mkdirSync(paths.logsDir, { recursive: true });
  return paths;
}

function writeFileSafe(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  }
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function loadOrCreateToken(homeDir) {
  const paths = ensureBridgeDirs(homeDir);
  if (fs.existsSync(paths.tokenFile)) {
    const existing = fs.readFileSync(paths.tokenFile, 'utf8').trim();
    if (/^[a-f0-9]{32,}$/i.test(existing)) {
      return existing;
    }
  }
  const token = crypto.randomBytes(32).toString('hex');
  writeFileSafe(paths.tokenFile, `${token}\n`);
  return token;
}

export function normalizeBoundThreadPaths(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    const key = String(k ?? '').trim().toLowerCase();
    if (!key || typeof v !== 'string') continue;
    const cleanPath = v.trim().replace(/\/+$/, '');
    if (/^\/(?:thread|chat)\/[^/\s?#]+/i.test(cleanPath)) {
      out[key] = cleanPath;
    }
  }
  return out;
}

export function normalizeConfig(raw) {
  const merged = deepMerge(DEFAULT_CONFIG, raw || {});
  // Enforce loopback-only bind host for security
  merged.host = '127.0.0.1';
  merged.port = Number.isInteger(Number(merged.port)) && Number(merged.port) >= 0 && Number(merged.port) <= 65535
    ? Number(merged.port)
    : DEFAULT_CONFIG.port;
  merged.boundSideChat = String(merged.boundSideChat ?? DEFAULT_CONFIG.boundSideChat).trim() || DEFAULT_CONFIG.boundSideChat;
  merged.strictSideChat = Boolean(merged.strictSideChat);
  merged.boundThreadPaths = normalizeBoundThreadPaths(merged.boundThreadPaths);

  if (!isPlainObject(merged.museDesktop)) {
    merged.museDesktop = cloneJson(DEFAULT_CONFIG.museDesktop);
  }
  merged.museDesktop.enabled = Boolean(merged.museDesktop.enabled);
  const cdpPortNum = Number(merged.museDesktop.cdpPort);
  merged.museDesktop.cdpPort =
    Number.isInteger(cdpPortNum) && cdpPortNum >= 1024 && cdpPortNum <= 65535
      ? cdpPortNum
      : DEFAULT_CONFIG.museDesktop.cdpPort;
  merged.museDesktop.pollIntervalMs = Math.max(
    500,
    Number(merged.museDesktop.pollIntervalMs) || DEFAULT_CONFIG.museDesktop.pollIntervalMs
  );
  merged.museDesktop.autoSwitchSideChat = Boolean(merged.museDesktop.autoSwitchSideChat);
  merged.museDesktop.preferOverExtension = Boolean(merged.museDesktop.preferOverExtension);

  merged.forward.maxRounds = Math.max(1, Math.min(50, Number(merged.forward.maxRounds) || DEFAULT_CONFIG.forward.maxRounds));
  merged.forward.perTurnTimeoutMs = Math.max(1000, Number(merged.forward.perTurnTimeoutMs) || DEFAULT_CONFIG.forward.perTurnTimeoutMs);
  merged.forward.totalSessionTimeoutMs = Math.max(1000, Number(merged.forward.totalSessionTimeoutMs) || DEFAULT_CONFIG.forward.totalSessionTimeoutMs);
  merged.forward.quiescenceMs = Math.max(200, Number(merged.forward.quiescenceMs) || DEFAULT_CONFIG.forward.quiescenceMs);
  merged.forward.toolQuiescenceMs = Math.max(200, Number(merged.forward.toolQuiescenceMs) || DEFAULT_CONFIG.forward.toolQuiescenceMs);
  merged.forward.sendCooldownMs = Math.max(0, Number(merged.forward.sendCooldownMs ?? DEFAULT_CONFIG.forward.sendCooldownMs));
  merged.forward.doneSentinel = String(merged.forward.doneSentinel ?? DEFAULT_CONFIG.forward.doneSentinel);

  merged.reverse.enabled = Boolean(merged.reverse.enabled);
  merged.reverse.allowUserSlashCommand = Boolean(merged.reverse.allowUserSlashCommand);
  merged.reverse.allowMuseDelegated = Boolean(merged.reverse.allowMuseDelegated);
  merged.reverse.slashPrefix = String(merged.reverse.slashPrefix || '/agy').trim();
  merged.reverse.maxConcurrent = Math.max(1, Number(merged.reverse.maxConcurrent) || 1);
  merged.reverse.timeoutMs = Math.max(1000, Number(merged.reverse.timeoutMs) || DEFAULT_CONFIG.reverse.timeoutMs);
  merged.reverse.statusUpdateIntervalMs = Math.max(500, Number(merged.reverse.statusUpdateIntervalMs) || DEFAULT_CONFIG.reverse.statusUpdateIntervalMs);
  merged.reverse.silentStatusPush = merged.reverse.silentStatusPush !== false;
  merged.reverse.liveTelemetryPush = merged.reverse.liveTelemetryPush !== false;
  merged.reverse.compactAudit = merged.reverse.compactAudit !== false;
  merged.reverse.autoSyncProtocolToMuse = merged.reverse.autoSyncProtocolToMuse !== false;
  merged.reverse.autoCreateSideChat = merged.reverse.autoCreateSideChat !== false;
  merged.reverse.maxReplyChunkChars = Math.max(200, Number(merged.reverse.maxReplyChunkChars) || DEFAULT_CONFIG.reverse.maxReplyChunkChars);
  merged.reverse.executorBackend = ['auto', 'desktop', 'agy-cli'].includes(merged.reverse.executorBackend)
    ? merged.reverse.executorBackend
    : DEFAULT_CONFIG.reverse.executorBackend;
  merged.reverse.allowMuseModeOverride = Boolean(merged.reverse.allowMuseModeOverride);
  merged.reverse.agyMode = ['plan', 'accept-edits', 'auto'].includes(merged.reverse.agyMode)
    ? merged.reverse.agyMode
    : DEFAULT_CONFIG.reverse.agyMode;
  merged.reverse.agySkipPermissions = Boolean(merged.reverse.agySkipPermissions);
  if (!Array.isArray(merged.reverse.allowedWorkspaces)) {
    merged.reverse.allowedWorkspaces = cloneJson(DEFAULT_CONFIG.reverse.allowedWorkspaces);
  }
  if (!isPlainObject(merged.updates)) {
    merged.updates = cloneJson(DEFAULT_CONFIG.updates);
  }
  merged.updates.autoCheck = merged.updates.autoCheck !== false;
  const checkHrs = Number(merged.updates.checkIntervalHours);
  merged.updates.checkIntervalHours =
    Number.isFinite(checkHrs) && checkHrs >= 1 && checkHrs <= 168
      ? Math.round(checkHrs)
      : DEFAULT_CONFIG.updates.checkIntervalHours;
  if (!Array.isArray(merged.extension.allowedOrigins)) {
    merged.extension.allowedOrigins = [];
  }
  return merged;
}

export function loadConfig(homeDir) {
  const paths = ensureBridgeDirs(homeDir);
  const existing = readJsonSafe(paths.configFile);
  const normalized = normalizeConfig(existing);
  if (!existing) {
    writeFileSafe(paths.configFile, `${JSON.stringify(normalized, null, 2)}\n`);
  }
  return normalized;
}

export function saveConfig(homeDir, patchOrConfig, { merge = true } = {}) {
  const paths = ensureBridgeDirs(homeDir);
  const current = merge ? loadConfig(homeDir) : cloneJson(DEFAULT_CONFIG);
  const next = normalizeConfig(merge ? deepMerge(current, patchOrConfig) : patchOrConfig);
  writeFileSafe(paths.configFile, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function loadSelectors(homeDir) {
  const paths = ensureBridgeDirs(homeDir);
  const existing = readJsonSafe(paths.selectorsFile);
  const merged = deepMerge(DEFAULT_SELECTORS, existing || {});
  if (!existing) {
    writeFileSafe(paths.selectorsFile, `${JSON.stringify(merged, null, 2)}\n`);
  }
  return merged;
}

export function saveSelectors(homeDir, patch, { merge = true } = {}) {
  const paths = ensureBridgeDirs(homeDir);
  const current = merge ? loadSelectors(homeDir) : cloneJson(DEFAULT_SELECTORS);
  const next = deepMerge(current, {
    ...patch,
    updatedAt: new Date().toISOString(),
  });
  writeFileSafe(paths.selectorsFile, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function loadState(homeDir) {
  const paths = ensureBridgeDirs(homeDir);
  const existing = readJsonSafe(paths.stateFile);
  const merged = deepMerge(DEFAULT_STATE, existing || {});
  if (!Array.isArray(merged.echoHashes)) merged.echoHashes = [];
  if (!Array.isArray(merged.seenTriggerIds)) merged.seenTriggerIds = [];
  if (!Array.isArray(merged.recentForwardSessions)) merged.recentForwardSessions = [];
  if (!Array.isArray(merged.recentReverseTasks)) merged.recentReverseTasks = [];
  if (!isPlainObject(merged.lastConversationBySideChat)) merged.lastConversationBySideChat = {};
  return merged;
}

export function saveState(homeDir, state) {
  const paths = ensureBridgeDirs(homeDir);
  const payload = {
    killSwitch: Boolean(state.killSwitch),
    killSwitchReason: String(state.killSwitchReason || ''),
    echoHashes: Array.isArray(state.echoHashes) ? state.echoHashes.slice(-500) : [],
    seenTriggerIds: Array.isArray(state.seenTriggerIds) ? state.seenTriggerIds.slice(-1000) : [],
    lastConversationBySideChat: isPlainObject(state.lastConversationBySideChat)
      ? state.lastConversationBySideChat
      : {},
    recentForwardSessions: Array.isArray(state.recentForwardSessions)
      ? state.recentForwardSessions.slice(0, 50)
      : [],
    recentReverseTasks: Array.isArray(state.recentReverseTasks)
      ? state.recentReverseTasks.slice(0, 50)
      : [],
    syncedProtocolVersion: String(state.syncedProtocolVersion || ''),
    syncedProtocolAt: state.syncedProtocolAt || null,
    syncedProtocolSideChat: String(state.syncedProtocolSideChat || ''),
    updatedAt: new Date().toISOString(),
  };
  writeFileSafe(paths.stateFile, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

export function validateWorkspacePath(targetCwd, allowedWorkspaces = []) {
  const raw = String(targetCwd ?? '').trim();
  if (!raw) {
    return { ok: false, error: 'Workspace path (cwd) is empty.' };
  }
  if (raw.includes('\0')) {
    return { ok: false, error: 'Workspace path contains invalid null byte.' };
  }
  if (/^\\\\[.?]\\/.test(raw)) {
    return { ok: false, error: `Windows device paths are forbidden: "${raw}"` };
  }

  const resolvedTarget = path.resolve(raw);
  const roots = Array.isArray(allowedWorkspaces)
    ? allowedWorkspaces.map((r) => String(r ?? '').trim()).filter(Boolean)
    : [];

  if (roots.length === 0) {
    return { ok: false, error: 'No allowedWorkspaces configured; workspace access denied.' };
  }

  const isWin = process.platform === 'win32';
  const normTarget = isWin ? resolvedTarget.toLowerCase() : resolvedTarget;

  for (const root of roots) {
    const resolvedRoot = path.resolve(root);
    const normRoot = isWin ? resolvedRoot.toLowerCase() : resolvedRoot;
    if (normTarget === normRoot) {
      return { ok: true, resolvedPath: resolvedTarget, matchedRoot: resolvedRoot };
    }
    const rel = path.relative(normRoot, normTarget);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return { ok: true, resolvedPath: resolvedTarget, matchedRoot: resolvedRoot };
    }
  }

  return {
    ok: false,
    error: `Workspace path "${resolvedTarget}" is outside allowedWorkspaces (${roots.join(', ')}).`,
  };
}

/**
 * Resolves a workspace path or short folder alias (e.g. "反重力", "Downloads")
 * strictly inside `allowedWorkspaces`. Never permits path traversal or paths outside whitelist.
 */
export function resolveAllowedWorkspace(targetInput, allowedWorkspaces = []) {
  const raw = String(targetInput ?? '').trim();
  if (!raw) {
    return { ok: false, error: 'Workspace path (cwd) is empty.' };
  }
  const direct = validateWorkspacePath(raw, allowedWorkspaces);
  if (direct.ok) {
    return { ...direct, matchedByAlias: false };
  }

  // Allow matching short folder basename or common Chinese/English aliases (without path traversal)
  const roots = Array.isArray(allowedWorkspaces)
    ? allowedWorkspaces.map((r) => String(r ?? '').trim()).filter(Boolean)
    : [];
  const isSimpleAlias = !raw.includes('..') && !raw.includes('/') && !raw.includes('\\') && !raw.includes(':');
  if (isSimpleAlias && roots.length > 0) {
    const cleanedAlias = raw
      .replace(/(?:文件夹|目录|路径|folder|directory|dir)$/i, '')
      .trim()
      .toLowerCase();
    const CJK_WORKSPACE_ALIASES = {
      下载: ['downloads', 'download'],
      download: ['downloads', 'download'],
      downloads: ['downloads', 'download'],
      桌面: ['desktop'],
      desktop: ['desktop'],
      文档: ['documents', 'my documents'],
      我的文档: ['documents', 'my documents'],
      documents: ['documents'],
      图片: ['pictures'],
      视频: ['videos'],
    };
    const candidateNames = new Set([raw.toLowerCase(), cleanedAlias].filter(Boolean));
    for (const mapped of CJK_WORKSPACE_ALIASES[cleanedAlias] || CJK_WORKSPACE_ALIASES[raw.toLowerCase()] || []) {
      candidateNames.add(mapped);
    }

    for (const root of roots) {
      const resolvedRoot = path.resolve(root);
      const base = path.basename(resolvedRoot).toLowerCase();
      if (base && candidateNames.has(base)) {
        return {
          ok: true,
          resolvedPath: resolvedRoot,
          matchedRoot: resolvedRoot,
          matchedByAlias: true,
        };
      }
    }

    // Unique substring match on cleaned alias (e.g. "muse" matching "muse插件")
    if (cleanedAlias.length >= 2) {
      const partialMatches = roots
        .map((r) => path.resolve(r))
        .filter((rp) => path.basename(rp).toLowerCase().includes(cleanedAlias));
      if (partialMatches.length === 1) {
        return {
          ok: true,
          resolvedPath: partialMatches[0],
          matchedRoot: partialMatches[0],
          matchedByAlias: true,
        };
      }
    }
  }

  const labeled = roots
    .map((r) => {
      const rp = path.resolve(r);
      return `${path.basename(rp) || rp} (${rp})`;
    })
    .join(' | ');
  return {
    ok: false,
    error: `${direct.error}${labeled ? ` 可选白名单目录: ${labeled}` : ''}`,
  };
}

export function createConfigStore(homeDir) {
  const paths = ensureBridgeDirs(homeDir);
  const token = loadOrCreateToken(paths.root);
  let config = loadConfig(paths.root);
  let selectors = loadSelectors(paths.root);
  let state = loadState(paths.root);

  return {
    paths,
    getToken() {
      return token;
    },
    getConfig() {
      return cloneJson(config);
    },
    updateConfig(patch) {
      config = saveConfig(paths.root, patch, { merge: true });
      return cloneJson(config);
    },
    getSelectors() {
      return cloneJson(selectors);
    },
    updateSelectors(patch) {
      selectors = saveSelectors(paths.root, patch, { merge: true });
      return cloneJson(selectors);
    },
    getState() {
      return cloneJson(state);
    },
    saveState(nextState) {
      state = saveState(paths.root, nextState);
      return cloneJson(state);
    },
  };
}
