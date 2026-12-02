import { spawn, execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_AGY_PATH = path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
export const DEFAULT_CWD = path.join(os.homedir(), 'Downloads');
export const DEFAULT_TIMEOUT_MS = 600000;

const ALLOWED_MODES = new Set(['plan', 'accept-edits', 'auto']);

const AUTH_ERROR_PATTERNS = [
  /please sign in/i,
  /launch the cli without arguments to sign in/i,
  /not signed in/i,
  /authentication required/i,
  /unauthenticated/i,
  /login required/i,
  /oauth.*expired/i,
];

/**
 * Resolve a filesystem path cleanly, dereferencing symlinks if the path (or an ancestor) exists.
 */
function resolveRealPath(inputPath) {
  const resolved = path.resolve(String(inputPath));
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // Walk up until we find an existing ancestor so symlinks/case on existing prefix are resolved.
    const parts = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      parts.unshift(path.basename(current));
      current = parent;
      try {
        const realBase = fs.realpathSync.native(current);
        return path.join(realBase, ...parts);
      } catch {
        // continue walking up
      }
    }
  }
}

function normalizeForComparison(p) {
  const resolved = path.resolve(p);
  const trimmed =
    resolved.length > 3 && (resolved.endsWith('\\') || resolved.endsWith('/'))
      ? resolved.replace(/[\\/]+$/, '')
      : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Validate that targetCwd is within at least one allowed workspace root.
 * Checks case-insensitively on Windows and enforces strict directory boundary
 * (prevents prefix attacks like Downloads vs DownloadsEvil and .. traversal).
 *
 * @param {string} targetCwd
 * @param {string[]} allowedWorkspaces
 * @returns {{ ok: boolean, resolvedPath: string | null, matchedRoot?: string, error?: string }}
 */
export function validateWorkspacePath(targetCwd, allowedWorkspaces = []) {
  if (!targetCwd || typeof targetCwd !== 'string' || !targetCwd.trim()) {
    return { ok: false, resolvedPath: null, error: '目标工作目录不能为空' };
  }
  if (targetCwd.includes('\0')) {
    return { ok: false, resolvedPath: null, error: '工作目录包含非法空字符' };
  }
  if (/^\\\\[?.]\\/.test(targetCwd)) {
    return { ok: false, resolvedPath: null, error: '不允许使用 Windows 设备路径前缀' };
  }
  if (!Array.isArray(allowedWorkspaces) || allowedWorkspaces.length === 0) {
    return {
      ok: false,
      resolvedPath: null,
      error: '未配置允许的工作区目录 (allowedWorkspaces)',
    };
  }

  const resolvedTarget = resolveRealPath(targetCwd.trim());
  const normalizedTarget = normalizeForComparison(resolvedTarget);

  for (const rawRoot of allowedWorkspaces) {
    if (!rawRoot || typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const resolvedRoot = resolveRealPath(rawRoot.trim());
    const normalizedRoot = normalizeForComparison(resolvedRoot);
    const boundaryPrefix = normalizedRoot.endsWith(path.sep)
      ? normalizedRoot
      : normalizedRoot + path.sep;

    if (
      normalizedTarget === normalizedRoot ||
      normalizedTarget.startsWith(boundaryPrefix)
    ) {
      return {
        ok: true,
        resolvedPath: resolvedTarget,
        matchedRoot: resolvedRoot,
      };
    }
  }

  return {
    ok: false,
    resolvedPath: resolvedTarget,
    error: `工作目录不在允许范围内: ${resolvedTarget}`,
  };
}

function normalizeProxyUrl(value, defaultScheme = 'http') {
  const trimmed = String(value || '').trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  return `${defaultScheme}://${trimmed}`;
}

/**
 * Parse Windows Registry `ProxyServer` value.
 * Supports both simple `127.0.0.1:7890` / `http://127.0.0.1:7890` and
 * per-protocol `http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892`.
 *
 * @param {string} raw
 * @returns {{ httpProxy: string | null, httpsProxy: string | null } | null}
 */
export function parseProxyServer(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;

  if (trimmed.includes('=')) {
    const map = {};
    for (const entry of trimmed.split(';')) {
      const idx = entry.indexOf('=');
      if (idx <= 0) continue;
      const proto = entry.slice(0, idx).trim().toLowerCase();
      const addr = entry.slice(idx + 1).trim();
      if (proto && addr) {
        map[proto] = addr;
      }
    }
    const rawHttp = map.http ? normalizeProxyUrl(map.http, 'http') : null;
    const rawHttps = map.https ? normalizeProxyUrl(map.https, 'http') : null;
    const rawSocks = map.socks ? normalizeProxyUrl(map.socks, 'socks5') : null;
    const httpProxy = rawHttp || rawHttps || rawSocks;
    const httpsProxy = rawHttps || rawHttp || rawSocks;
    if (!httpProxy && !httpsProxy) return null;
    return { httpProxy, httpsProxy };
  }

  const normalized = normalizeProxyUrl(trimmed, 'http');
  if (!normalized) return null;
  return { httpProxy: normalized, httpsProxy: normalized };
}

function mergeNoProxy(...values) {
  const result = [];
  const seen = new Set();
  const add = (token) => {
    const t = String(token || '').trim();
    if (!t) return;
    const key = t.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(t);
    }
  };
  for (const val of values) {
    if (!val) continue;
    for (const part of String(val).split(',')) {
      add(part);
    }
  }
  add('127.0.0.1');
  add('localhost');
  return result.join(',');
}

/**
 * Safely query Windows System Proxy from HKCU Internet Settings.
 * Returns null on non-Windows, when disabled, or on any error (never throws).
 *
 * @returns {{ httpProxy: string | null, httpsProxy: string | null } | null}
 */
export function detectWindowsSystemProxy() {
  if (process.platform !== 'win32') return null;
  try {
    const output = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      {
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const enableMatch = output.match(/^\s*ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/m);
    if (!enableMatch || parseInt(enableMatch[1], 16) !== 1) {
      return null;
    }
    const serverMatch = output.match(/^\s*ProxyServer\s+REG_SZ\s+(.+?)\r?$/m);
    if (!serverMatch) return null;
    return parseProxyServer(serverMatch[1]);
  } catch {
    return null;
  }
}

/**
 * Build a clean environment without injected Antigravity session env vars
 * so standalone agy.exe runs independently of any parent Antigravity session.
 * Also injects Windows System Proxy when HTTP_PROXY/HTTPS_PROXY are unset,
 * while guaranteeing loopback bypass in NO_PROXY/no_proxy.
 */
export function buildCleanEnv(baseEnv = process.env, { detectProxy = true, systemProxy } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (/^(ANTIGRAVITY|AGY)_/i.test(k) || /^(ANTIGRAVITY|AGY)$/i.test(k)) {
      continue;
    }
    env[k] = v;
  }

  const hasExplicitProxy = Boolean(
    (env.HTTPS_PROXY && String(env.HTTPS_PROXY).trim()) ||
      (env.https_proxy && String(env.https_proxy).trim()) ||
      (env.HTTP_PROXY && String(env.HTTP_PROXY).trim()) ||
      (env.http_proxy && String(env.http_proxy).trim()),
  );

  if (!hasExplicitProxy) {
    const detected =
      systemProxy !== undefined
        ? systemProxy
        : detectProxy
          ? detectWindowsSystemProxy()
          : null;
    if (detected) {
      if (detected.httpProxy) env.HTTP_PROXY = detected.httpProxy;
      if (detected.httpsProxy) env.HTTPS_PROXY = detected.httpsProxy;
    }
  }

  const hasAnyProxy = Boolean(
    env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy,
  );
  if (hasAnyProxy) {
    const mergedNoProxy = mergeNoProxy(env.NO_PROXY, env.no_proxy);
    env.NO_PROXY = mergedNoProxy;
    env.no_proxy = mergedNoProxy;
  }

  return env;
}

export function isAuthErrorText(text) {
  if (!text) return false;
  return AUTH_ERROR_PATTERNS.some((re) => re.test(text));
}

/**
 * Kill a child process and its entire process tree cleanly on Windows or Unix.
 */
export function killProcessTree(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.killed) {
      resolve(false);
      return;
    }
    const pid = child.pid;
    if (!pid) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve(true);
      return;
    }

    if (process.platform === 'win32') {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 5000 },
        (err) => {
          if (err && child.exitCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
          resolve(true);
        },
      );
    } else {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        resolve(true);
      }, 1500).unref();
    }
  });
}

function runExecFile(file, args, { timeoutMs = 8000, cwd, env } = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd,
        env,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const exitCode =
          error && typeof error.code === 'number'
            ? error.code
            : error
              ? 1
              : 0;
        resolve({
          exitCode,
          timedOut: Boolean(error?.killed && error?.signal),
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: error ? error.message : null,
        });
      },
    );
  });
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        if (part && typeof part.content === 'string') return part.content;
        if (part && typeof part.response === 'string') return part.response;
        return '';
      })
      .filter(Boolean)
      .join('');
  }
  if (content && typeof content === 'object') {
    if (typeof content.response === 'string') return content.response;
    if (typeof content.output === 'string') return content.output;
    if (typeof content.text === 'string') return content.text;
    if (content.content !== undefined) return extractTextFromContent(content.content);
  }
  return '';
}

/**
 * Parse a single NDJSON line emitted by `agy.exe --output-format stream-json`.
 * Supports both real agy.exe v1.5+ nested envelopes (`step_update`, `result`, `init`)
 * and flat/top-level event shapes without duplicating streamed deltas and final text.
 */
export function parseStreamJsonEvent(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return null;
  }
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  const eventType = String(obj.type || obj.event || obj.kind || '').toLowerCase();
  const stepObj = obj.step_update && typeof obj.step_update === 'object' ? obj.step_update : null;
  const resultObj = obj.result && typeof obj.result === 'object' ? obj.result : null;
  const initObj = obj.init && typeof obj.init === 'object' ? obj.init : null;

  const conversationId =
    obj.conversationId ||
    obj.conversation_id ||
    stepObj?.conversation_id ||
    stepObj?.conversationId ||
    resultObj?.conversation_id ||
    resultObj?.conversationId ||
    initObj?.conversation_id ||
    initObj?.conversationId ||
    obj.sessionId ||
    obj.session_id ||
    obj.data?.conversationId ||
    obj.data?.conversation_id ||
    obj.metadata?.conversationId ||
    null;

  let progress = null;
  let deltaText = '';
  let finalText = '';
  let assistantMessage = '';
  let errorText = '';

  if (eventType === 'init' || eventType === 'session_init' || eventType === 'start') {
    progress = {
      type: 'init',
      summary: conversationId
        ? `Antigravity 会话已启动 (${conversationId.slice(0, 8)})`
        : 'Antigravity 会话已启动',
      raw: obj,
    };
  } else if (
    eventType === 'tool_use' ||
    eventType === 'tool_call' ||
    eventType === 'tool_start' ||
    obj.tool_call ||
    obj.toolCall
  ) {
    const toolName =
      obj.tool_name ||
      obj.toolName ||
      obj.name ||
      obj.tool_call?.name ||
      obj.toolCall?.name ||
      'tool';
    progress = {
      type: 'tool',
      summary: `调用工具: ${toolName}`,
      raw: obj,
    };
  } else if (eventType === 'tool_result' || eventType === 'tool_end') {
    const toolName = obj.tool_name || obj.toolName || obj.name || 'tool';
    const failed = Boolean(obj.is_error || obj.isError || obj.error);
    progress = {
      type: failed ? 'warning' : 'tool',
      summary: failed ? `工具执行失败: ${toolName}` : `工具完成: ${toolName}`,
      raw: obj,
    };
  } else if (
    eventType === 'result' ||
    eventType === 'final' ||
    eventType === 'done' ||
    eventType === 'turn_complete'
  ) {
    finalText =
      extractTextFromContent(resultObj) ||
      extractTextFromContent(obj.result) ||
      extractTextFromContent(obj.output) ||
      extractTextFromContent(obj.response) ||
      extractTextFromContent(obj.text) ||
      extractTextFromContent(obj.message?.content);

    const resultStatus = String(resultObj?.status || obj.status || '').toUpperCase();
    const statusFailed = Boolean(
      resultStatus &&
        !['SUCCESS', 'OK', 'COMPLETED', 'DONE'].includes(resultStatus),
    );
    const deniedActions = Array.isArray(resultObj?.denied_actions)
      ? resultObj.denied_actions
      : Array.isArray(obj.denied_actions)
        ? obj.denied_actions
        : [];
    const rawErr = resultObj?.error ?? obj.error;
    if (obj.is_error || resultObj?.is_error || rawErr || statusFailed) {
      errorText =
        (typeof rawErr === 'string' ? rawErr : rawErr?.message) ||
        resultObj?.message ||
        (statusFailed ? `Antigravity 返回状态: ${resultStatus}` : '') ||
        finalText;
    } else if (!finalText && deniedActions.length > 0) {
      const deniedSummary = deniedActions
        .map((a) => a?.display_name || a?.action || 'unknown')
        .join(', ');
      errorText = `工具权限被 headless 模式自动拒绝 (${deniedSummary})；请启用 agySkipPermissions 或将 agyMode 设为 auto`;
    }

    progress = {
      type: errorText ? 'warning' : 'output',
      summary: errorText
        ? `执行结束(错误): ${String(errorText).slice(0, 120)}`
        : finalText
          ? `生成完成 (${finalText.trim().length} 字符)`
          : '任务执行结束',
      raw: obj,
    };
  } else if (eventType === 'error') {
    errorText =
      (typeof obj.error === 'string' ? obj.error : obj.error?.message) ||
      obj.message ||
      'Antigravity 执行出错';
    progress = {
      type: 'warning',
      summary: `错误: ${String(errorText).slice(0, 120)}`,
      raw: obj,
    };
  } else if (
    eventType === 'delta' ||
    eventType === 'text_delta' ||
    eventType === 'content_block_delta' ||
    eventType === 'output_delta'
  ) {
    deltaText =
      extractTextFromContent(obj.delta?.text ?? obj.delta) ||
      extractTextFromContent(obj.text_delta ?? obj.text);
  } else if (eventType === 'assistant' || eventType === 'message' || eventType === 'planner_response') {
    const role = String(obj.role || obj.message?.role || '').toLowerCase();
    if (!role || role === 'assistant' || role === 'model') {
      assistantMessage =
        extractTextFromContent(obj.message?.content) ||
        extractTextFromContent(obj.content) ||
        extractTextFromContent(obj.text);
      if (assistantMessage) {
        progress = {
          type: 'output',
          summary: `收到回复片段 (${assistantMessage.length} 字符)`,
          raw: obj,
        };
      }
    }
  } else if (eventType === 'step_update' || eventType === 'status' || eventType === 'thinking') {
    const step = stepObj || obj;
    const stepType = String(step.step_type || step.stepType || '').toLowerCase();
    const stepState = String(step.state || step.status || '').toUpperCase();
    const isAgentTextStep =
      !stepType ||
      stepType === 'agent_response' ||
      stepType === 'planner_response' ||
      stepType === 'assistant';

    const rawDelta =
      typeof step.text_delta === 'string'
        ? step.text_delta
        : typeof step.textDelta === 'string'
          ? step.textDelta
          : '';
    if (rawDelta && isAgentTextStep) {
      deltaText = rawDelta;
    }

    if (step.error) {
      errorText = typeof step.error === 'string' ? step.error : step.error?.message || String(step.error);
    }

    const stepText = isAgentTextStep
      ? extractTextFromContent(step.response) ||
        extractTextFromContent(step.text) ||
        extractTextFromContent(step.content)
      : '';
    const toolCalls = step.tool_calls || step.toolCalls;
    const toolName = step.tool_name || step.toolName || step.tool_call?.name || step.toolCall?.name;

    if (errorText) {
      progress = {
        type: 'warning',
        summary: `步骤出错 (${stepType || 'step'}): ${String(errorText).slice(0, 120)}`,
        raw: obj,
      };
    } else if (Array.isArray(toolCalls) && toolCalls.length > 0) {
      const names = toolCalls.map((tc) => tc.name || 'tool').join(', ');
      progress = {
        type: 'tool',
        summary: `执行步骤工具: ${names}`,
        raw: obj,
      };
    } else if (toolName) {
      progress = {
        type: 'tool',
        summary: `调用工具: ${toolName}${stepState ? ` (${stepState})` : ''}`,
        raw: obj,
      };
    } else if (stepText) {
      assistantMessage = stepText;
      progress = {
        type: 'status',
        summary: `更新进度 (${stepText.length} 字符)`,
        raw: obj,
      };
    } else if (rawDelta && isAgentTextStep) {
      if (stepState === 'DONE') {
        progress = {
          type: 'output',
          summary: '回复输出完成',
          raw: obj,
        };
      }
    } else if (stepType && stepType !== 'user_input') {
      progress = {
        type: stepType === 'agent_response' ? 'status' : 'tool',
        summary: `状态: ${stepType}${stepState ? ` (${stepState})` : ''}`,
        raw: obj,
      };
    } else if (stepState && stepType !== 'user_input') {
      progress = {
        type: 'status',
        summary: `状态: ${stepState}`,
        raw: obj,
      };
    }
  } else {
    // Generic fallback for unknown event types carrying text
    const fallbackText =
      extractTextFromContent(obj.result) ||
      extractTextFromContent(obj.text) ||
      extractTextFromContent(obj.message?.content);
    if (fallbackText) {
      assistantMessage = fallbackText;
    }
  }

  return {
    eventType,
    conversationId,
    progress,
    deltaText,
    finalText,
    assistantMessage,
    errorText,
    raw: obj,
  };
}

export class AgyCliExecutor {
  constructor(options = {}) {
    this.agyPath = options.agyPath || DEFAULT_AGY_PATH;
    this.defaultCwd = options.defaultCwd || DEFAULT_CWD;
    this.allowedWorkspaces =
      Array.isArray(options.allowedWorkspaces) && options.allowedWorkspaces.length > 0
        ? options.allowedWorkspaces
        : [this.defaultCwd];
    this.agyMode = options.agyMode || 'accept-edits';
    this.agyModel = options.agyModel || '';
    this.agySkipPermissions = Boolean(
      options.agySkipPermissions ?? options.skipPermissions ?? false,
    );
    this.defaultTimeoutMs = Number(options.defaultTimeoutMs || DEFAULT_TIMEOUT_MS);
    this.activeTasks = new Map();
  }

  async checkHealth() {
    if (!fs.existsSync(this.agyPath)) {
      return {
        ok: false,
        installed: false,
        authenticated: false,
        version: null,
        agyPath: this.agyPath,
        message: `未找到 agy.exe (${this.agyPath})，请确认已安装 Antigravity CLI`,
      };
    }

    const env = buildCleanEnv();
    const verRes = await runExecFile(this.agyPath, ['--version'], {
      timeoutMs: 5000,
      env,
    });
    const version = (verRes.stdout || verRes.stderr || '').trim().split(/\r?\n/)[0] || null;

    const modelsRes = await runExecFile(this.agyPath, ['models'], {
      timeoutMs: 12000,
      env,
    });
    const combined = `${modelsRes.stdout}\n${modelsRes.stderr}`.trim();

    if (isAuthErrorText(combined)) {
      return {
        ok: false,
        installed: true,
        authenticated: false,
        version,
        agyPath: this.agyPath,
        message: `agy.exe 尚未登录，请在终端运行 ${this.agyPath} 完成一次授权登录`,
      };
    }

    if (modelsRes.exitCode === 0) {
      return {
        ok: true,
        installed: true,
        authenticated: true,
        version,
        agyPath: this.agyPath,
        message: `agy.exe ${version ? `v${version} ` : ''}已安装并登录就绪`,
      };
    }

    return {
      ok: false,
      installed: true,
      authenticated: false,
      version,
      agyPath: this.agyPath,
      message: modelsRes.timedOut
        ? `agy.exe 健康检查超时，请手动运行 ${this.agyPath} 检查状态`
        : `agy.exe 检查失败 (exit ${modelsRes.exitCode}): ${combined.slice(0, 200)}`,
    };
  }

  _buildArgs({ prompt, cwd, mode, model, conversationId, timeoutMs, skipPermissions }) {
    const args = ['-p', String(prompt), '--output-format', 'stream-json'];
    const effectiveMode = String(mode || this.agyMode || 'accept-edits').trim();
    const effectiveSkip =
      skipPermissions !== undefined ? Boolean(skipPermissions) : this.agySkipPermissions;

    if (effectiveMode === 'plan') {
      // Plan mode stays strictly read-only: NEVER pass --dangerously-skip-permissions
      args.push('--mode', 'plan');
    } else if (effectiveMode === 'dangerously-skip-permissions') {
      args.push('--mode', 'accept-edits', '--dangerously-skip-permissions');
    } else if (effectiveMode === 'auto') {
      // On Windows without Win11 24H2 Aug-2026 sandbox support, `--mode auto` falls back
      // to `request-review` and auto-denies headless tools; enable --dangerously-skip-permissions
      // unless explicitly disabled on the call (`skipPermissions: false`).
      if (skipPermissions === false) {
        args.push('--mode', 'auto');
      } else {
        args.push('--mode', 'accept-edits', '--dangerously-skip-permissions');
      }
    } else if (effectiveMode === 'sandbox') {
      args.push('--mode', 'accept-edits', '--sandbox');
      if (effectiveSkip) {
        args.push('--dangerously-skip-permissions');
      }
    } else if (ALLOWED_MODES.has(effectiveMode)) {
      args.push('--mode', effectiveMode);
      if (effectiveSkip) {
        args.push('--dangerously-skip-permissions');
      }
    } else {
      args.push('--mode', 'accept-edits');
      if (effectiveSkip) {
        args.push('--dangerously-skip-permissions');
      }
    }

    const timeoutSec = Math.max(5, Math.ceil(timeoutMs / 1000));
    args.push('--print-timeout', `${timeoutSec}s`);
    args.push('--add-dir', cwd);

    const effectiveModel = String(model || this.agyModel || '').trim();
    if (effectiveModel) {
      args.push('--model', effectiveModel);
    }

    if (conversationId && String(conversationId).trim()) {
      args.push('--conversation', String(conversationId).trim());
    }

    return args;
  }

  startTask({
    taskId,
    prompt,
    cwd,
    mode,
    model,
    conversationId,
    timeoutMs,
    skipPermissions,
    onProgress,
  } = {}) {
    const effectiveTaskId = taskId || `agy-${crypto.randomUUID().slice(0, 8)}`;
    const startedAt = Date.now();
    const emitProgress = (evt) => {
      if (typeof onProgress === 'function') {
        try {
          onProgress(evt);
        } catch {
          // never let progress callback crash executor
        }
      }
    };

    if (!prompt || !String(prompt).trim()) {
      return {
        taskId: effectiveTaskId,
        abort: () => false,
        promise: Promise.resolve({
          ok: false,
          status: 'error',
          output: '',
          conversationId: conversationId || null,
          exitCode: -1,
          durationMs: 0,
          error: '任务提示词 (prompt) 不能为空',
        }),
      };
    }

    if (!fs.existsSync(this.agyPath)) {
      return {
        taskId: effectiveTaskId,
        abort: () => false,
        promise: Promise.resolve({
          ok: false,
          status: 'error',
          output: '',
          conversationId: conversationId || null,
          exitCode: -1,
          durationMs: 0,
          error: `未找到 agy.exe: ${this.agyPath}`,
        }),
      };
    }

    const validation = validateWorkspacePath(
      cwd || this.defaultCwd,
      this.allowedWorkspaces,
    );
    if (!validation.ok) {
      return {
        taskId: effectiveTaskId,
        abort: () => false,
        promise: Promise.resolve({
          ok: false,
          status: 'error',
          output: '',
          conversationId: conversationId || null,
          exitCode: -1,
          durationMs: 0,
          error: validation.error,
        }),
      };
    }

    const resolvedCwd = validation.resolvedPath;
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      return {
        taskId: effectiveTaskId,
        abort: () => false,
        promise: Promise.resolve({
          ok: false,
          status: 'error',
          output: '',
          conversationId: conversationId || null,
          exitCode: -1,
          durationMs: 0,
          error: `工作目录不存在或不是文件夹: ${resolvedCwd}`,
        }),
      };
    }

    const effectiveTimeoutMs = Math.max(
      5000,
      Number(timeoutMs || this.defaultTimeoutMs || DEFAULT_TIMEOUT_MS),
    );
    const args = this._buildArgs({
      prompt,
      cwd: resolvedCwd,
      mode,
      model,
      conversationId,
      timeoutMs: effectiveTimeoutMs,
      skipPermissions,
    });

    const child = spawn(this.agyPath, args, {
      cwd: resolvedCwd,
      env: buildCleanEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let settled = false;
    let aborted = false;
    let timedOut = false;
    let authRequired = false;
    let capturedConversationId = conversationId || null;
    let stdoutBuffer = '';
    let stderrText = '';
    let nonJsonStdout = [];
    let streamedDeltaText = '';
    let lastAssistantMessage = '';
    let finalResultText = '';
    let parsedErrorText = '';
    let hardTimer = null;

    const cleanup = () => {
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      this.activeTasks.delete(effectiveTaskId);
    };

    const abort = () => {
      if (settled || aborted) return false;
      aborted = true;
      emitProgress({
        type: 'warning',
        summary: `正在中止任务 ${effectiveTaskId}...`,
      });
      void killProcessTree(child);
      return true;
    };

    this.activeTasks.set(effectiveTaskId, { child, abort, startedAt });

    emitProgress({
      type: 'init',
      summary: `启动 agy.exe (cwd: ${resolvedCwd})`,
    });

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (isAuthErrorText(trimmed)) {
        authRequired = true;
      }
      const parsed = parseStreamJsonEvent(trimmed);
      if (!parsed) {
        nonJsonStdout.push(trimmed);
        return;
      }
      if (parsed.conversationId) {
        capturedConversationId = parsed.conversationId;
      }
      if (parsed.deltaText) {
        streamedDeltaText += parsed.deltaText;
      }
      if (parsed.assistantMessage) {
        lastAssistantMessage = parsed.assistantMessage;
      }
      if (parsed.finalText) {
        finalResultText = parsed.finalText;
      }
      if (parsed.errorText) {
        parsedErrorText = parsed.errorText;
        if (isAuthErrorText(parsed.errorText)) {
          authRequired = true;
        }
      }
      if (parsed.progress) {
        emitProgress(parsed.progress);
      }
    };

    const promise = new Promise((resolve) => {
      const finish = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      // Give --print-timeout a 3s grace window to exit cleanly before hard kill
      hardTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        emitProgress({
          type: 'warning',
          summary: `任务超时 (${Math.round(effectiveTimeoutMs / 1000)}s)，强制终止进程树`,
        });
        void killProcessTree(child);
      }, effectiveTimeoutMs + 3000);
      hardTimer.unref?.();

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) {
          processLine(line);
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderrText += chunk;
        if (isAuthErrorText(chunk)) {
          authRequired = true;
        }
      });

      child.on('error', (err) => {
        finish({
          ok: false,
          status: 'error',
          output: '',
          conversationId: capturedConversationId,
          exitCode: -1,
          durationMs: Date.now() - startedAt,
          error: `无法启动 agy.exe: ${err.message}`,
        });
      });

      child.on('close', (code) => {
        if (stdoutBuffer.trim()) {
          processLine(stdoutBuffer);
          stdoutBuffer = '';
        }

        const durationMs = Date.now() - startedAt;
        const exitCode = typeof code === 'number' ? code : -1;
        const bestOutput = (
          finalResultText ||
          lastAssistantMessage ||
          streamedDeltaText ||
          nonJsonStdout.join('\n')
        ).trim();

        if (aborted) {
          finish({
            ok: false,
            status: 'aborted',
            output: bestOutput,
            conversationId: capturedConversationId,
            exitCode,
            durationMs,
            error: '任务已被用户中止',
          });
          return;
        }

        if (timedOut) {
          finish({
            ok: false,
            status: 'timeout',
            output: bestOutput,
            conversationId: capturedConversationId,
            exitCode,
            durationMs,
            error: `任务执行超时 (${Math.round(effectiveTimeoutMs / 1000)}s)`,
          });
          return;
        }

        if (authRequired || isAuthErrorText(stderrText) || isAuthErrorText(bestOutput)) {
          finish({
            ok: false,
            status: 'auth_required',
            output: bestOutput,
            conversationId: capturedConversationId,
            exitCode,
            durationMs,
            error: `agy.exe 尚未登录，请先在 PC 终端运行 ${this.agyPath} 完成一次 Google 账号授权登录`,
          });
          return;
        }

        if (exitCode === 0 && !parsedErrorText) {
          finish({
            ok: true,
            status: 'completed',
            output: bestOutput,
            conversationId: capturedConversationId,
            exitCode,
            durationMs,
          });
          return;
        }

        finish({
          ok: false,
          status: 'error',
          output: bestOutput,
          conversationId: capturedConversationId,
          exitCode,
          durationMs,
          error:
            parsedErrorText ||
            stderrText.trim().slice(0, 600) ||
            `agy.exe 异常退出 (exitCode=${exitCode})`,
        });
      });
    });

    return {
      taskId: effectiveTaskId,
      promise,
      abort,
    };
  }

  abortTask(taskId) {
    const entry = this.activeTasks.get(taskId);
    if (!entry) return false;
    return entry.abort();
  }

  abortAll() {
    let count = 0;
    for (const entry of [...this.activeTasks.values()]) {
      if (entry.abort()) count += 1;
    }
    return count;
  }
}
