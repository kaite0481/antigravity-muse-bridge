import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function normalizePathKey(p) {
  const resolved = path.resolve(String(p));
  const trimmed =
    resolved.length > 3 && (resolved.endsWith('\\') || resolved.endsWith('/'))
      ? resolved.replace(/[\\/]+$/, '')
      : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Build CLI arguments for `language_server agentapi send-message`.
 * Defaults to `--as-user` so messages delivered into newly created idle
 * conversations appear as genuine interactive user turns (sidecars only).
 */
export function buildAgentApiSendArgs(conversationId, content, { asUser = true, model = '' } = {}) {
  const args = ['agentapi', 'send-message'];
  if (asUser) {
    args.push('--as-user');
    const cleanModel = String(model || '').trim();
    if (cleanModel) {
      args.push(`--model=${cleanModel}`);
    }
  }
  args.push(String(conversationId), String(content));
  return args;
}

function folderUriToFsPath(uri) {
  if (!uri || typeof uri !== 'string') return null;
  const trimmed = uri.trim();
  if (!trimmed) return null;
  try {
    if (trimmed.toLowerCase().startsWith('file://')) {
      return fileURLToPath(trimmed);
    }
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Resolve an Antigravity Desktop projectId matching `cwd` by scanning
 * `~/.gemini/config/projects/*.json`. Picks the deepest matching folder root
 * (case-insensitive on Windows), never returning hidden sidecar or
 * `default-cli-project` IDs.
 *
 * Priority:
 *   1. Deepest real user project folder matching `cwd`
 *   2. Deepest real user project folder matching `opts.fallbackCwd`
 *   3. `fallbackId` only if it is NOT a sidecar or `default-cli-project`
 *   4. First real user project with workspace folders (preferring non-IDE dirs, newest mtime)
 *   5. `null` (omit projectId rather than binding to a hidden sidecar project)
 */
export function resolveProjectIdForCwd(cwd, projectsDir, fallbackId = null, opts = {}) {
  if (!projectsDir) return fallbackId || null;
  let files;
  try {
    files = fs.readdirSync(projectsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return fallbackId || null;
  }

  const sidecarIds = new Set(['default-cli-project']);
  const userProjects = [];

  for (const file of files) {
    const fullPath = path.join(projectsDir, file);
    let parsed;
    let mtimeMs = 0;
    try {
      parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      mtimeMs = fs.statSync(fullPath).mtimeMs || 0;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id) continue;
    if (Boolean(parsed.sidecar) || parsed.id === 'default-cli-project') {
      sidecarIds.add(parsed.id);
      continue;
    }
    const resources = parsed.projectResources?.resources;
    const folders = [];
    if (Array.isArray(resources)) {
      for (const res of resources) {
        const folderPath = folderUriToFsPath(res?.folderUri || res?.uri);
        if (folderPath) folders.push(folderPath);
      }
    }
    userProjects.push({
      id: parsed.id,
      name: String(parsed.name || ''),
      folders,
      mtimeMs,
    });
  }

  const matchBestFolder = (targetCwd) => {
    if (!targetCwd) return null;
    const targetKey = normalizePathKey(targetCwd);
    const targetBase = path.basename(path.resolve(String(targetCwd))).toLowerCase();
    let bestMatch = null;
    let bestLength = -1;
    let bestNameMatch = false;
    for (const proj of userProjects) {
      const projNameMatches = Boolean(targetBase && proj.name && proj.name.trim().toLowerCase() === targetBase);
      for (const folderPath of proj.folders) {
        const rootKey = normalizePathKey(folderPath);
        const boundary = rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep;
        if (targetKey === rootKey || targetKey.startsWith(boundary)) {
          if (rootKey.length > bestLength || (rootKey.length === bestLength && projNameMatches && !bestNameMatch)) {
            bestLength = rootKey.length;
            bestMatch = proj.id;
            bestNameMatch = projNameMatches;
          }
        }
      }
    }
    return bestMatch;
  };

  const matchByProjectName = (targetCwd) => {
    if (!targetCwd) return null;
    const targetBase = path.basename(path.resolve(String(targetCwd))).toLowerCase();
    if (!targetBase) return null;
    const exact = userProjects.find((p) => p.name && p.name.trim().toLowerCase() === targetBase);
    return exact ? exact.id : null;
  };

  const directMatch = matchBestFolder(cwd);
  if (directMatch) return directMatch;

  const nameMatch = matchByProjectName(cwd);
  if (nameMatch) return nameMatch;

  const fallbackCwd = opts && typeof opts.fallbackCwd === 'string' ? opts.fallbackCwd : '';
  const fallbackCwdMatch = matchBestFolder(fallbackCwd);
  if (fallbackCwdMatch) return fallbackCwdMatch;

  if (fallbackId && !sidecarIds.has(fallbackId)) {
    return fallbackId;
  }

  const withFolders = userProjects.filter((p) => p.folders.length > 0);
  if (withFolders.length > 0) {
    const nonIde = withFolders.filter((p) =>
      !p.folders.some((f) => /programs[\\/]+antigravity(\s+ide)?$/i.test(f))
    );
    const pool = nonIde.length > 0 ? nonIde : withFolders;
    pool.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return pool[0].id;
  }

  return null;
}

function safeParseJsonLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function findFullLineContent(fullLines, targetStepIndex, fallbackLineIdx) {
  if (!Array.isArray(fullLines) || fullLines.length === 0) return null;

  // Fast path: same line index
  if (fallbackLineIdx >= 0 && fallbackLineIdx < fullLines.length) {
    const direct = safeParseJsonLine(fullLines[fallbackLineIdx]);
    if (
      direct &&
      (targetStepIndex === undefined || direct.step_index === targetStepIndex) &&
      typeof direct.content === 'string'
    ) {
      return direct.content;
    }
  }

  // Fallback scan by step_index
  if (targetStepIndex !== undefined) {
    for (let i = fullLines.length - 1; i >= 0; i -= 1) {
      const entry = safeParseJsonLine(fullLines[i]);
      if (entry && entry.step_index === targetStepIndex && typeof entry.content === 'string') {
        return entry.content;
      }
    }
  }
  return null;
}

const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(x-antigravity-csrf-token|authorization|token|password|secret|apikey|api_key)\s*[:=]\s*['"]?[^\s'",;}{)]{4,}/gi,
  /gh[pousr]_[A-Za-z0-9_]{12,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
];

function redactAuditText(input, maxLen = 140) {
  let str = String(input ?? '').replace(/\s+/g, ' ').trim();
  if (!str) return '';
  for (const re of SECRET_PATTERNS) {
    str = str.replace(re, '[REDACTED]');
  }
  if (str.length > maxLen) {
    return `${str.slice(0, maxLen - 1)}…`;
  }
  return str;
}

function unwrapArgValue(val) {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'string') {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
      return parsed;
    } catch {
      return trimmed;
    }
  }
  // Handle Antigravity truncated JSON-quoted strings (e.g. "\"$pyScript = ...\n...")
  if (trimmed.startsWith('"') && !trimmed.endsWith('"')) {
    return trimmed
      .slice(1)
      .replace(/\\n/g, ' ')
      .replace(/\\r/g, '')
      .replace(/\\t/g, ' ')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function shortenPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  const parts = s.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return s;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

const SHELL_TOOL_NAMES = new Set([
  'run_command',
  'run_in_terminal',
  'execute_command',
  'bash',
  'shell',
  'mcp_agy-fast_fast_run_checks',
]);

const WRITE_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'mcp_agy-fast_fast_apply_edits',
]);

const READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'mcp_agy-fast_fast_read_slices',
  'mcp_agy-fast_fast_quick_outline',
]);

const NOISE_TOOL_NAMES = new Set(['update_focus', 'update_steps']);

function parseAskQuestionPayload(args) {
  const raw = unwrapArgValue(args?.questions);
  let list = Array.isArray(raw) ? raw : null;
  if (!list && typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = null;
    }
  }
  if (!Array.isArray(list) || list.length === 0) return [];
  return list
    .filter((q) => q && typeof q === 'object')
    .map((q) => ({
      question: redactAuditText(q.question || '', 260),
      options: Array.isArray(q.options)
        ? q.options.map((opt) => redactAuditText(opt, 140)).filter(Boolean).slice(0, 16)
        : [],
      isMultiSelect: Boolean(q.is_multi_select || q.isMultiSelect),
    }))
    .filter((q) => q.question || q.options.length > 0);
}

export function formatPendingQuestionForMuse(pendingQuestion) {
  if (!pendingQuestion || !Array.isArray(pendingQuestion.questions) || pendingQuestion.questions.length === 0) {
    return '';
  }
  const total = pendingQuestion.questions.length;
  const lines = [
    total > 1
      ? `❓ Antigravity 正在等待你的选择（共 ${total} 题，请逐题用选项卡片引导或一次回复全部答案，每题均支持自定义输入）：`
      : '❓ Antigravity 正在等待你的选择（请展示全部选项并附带“其他（自定义输入）”）：',
  ];
  pendingQuestion.questions.forEach((q, idx) => {
    const tag = q.isMultiSelect ? '（可多选）' : '（单选）';
    const prefix = total > 1 ? `问题 ${idx + 1}/${total}：` : '';
    lines.push(`${prefix}${q.question || '请选择：'}${tag}`);
    q.options.forEach((opt, oi) => {
      lines.push(`  ${oi + 1}. ${opt}`);
    });
    lines.push(`  ${q.options.length + 1}. 其他（自定义输入）`);
  });
  return lines.join('\n');
}

function summarizeToolCall(tc, stepIndex, createdAt) {
  const name = String(tc?.name || 'tool').trim();
  const args = tc && typeof tc.args === 'object' && tc.args ? tc.args : {};
  let category = 'other';
  let target = '';
  let command = '';
  const touchedPaths = [];

  if (SHELL_TOOL_NAMES.has(name)) {
    category = 'command';
    const cmdLine = unwrapArgValue(args.CommandLine ?? args.command ?? args.cmd);
    const summary = unwrapArgValue(args.toolSummary ?? args.summary);
    if (name === 'mcp_agy-fast_fast_run_checks') {
      const cmds = unwrapArgValue(args.commands);
      const list = Array.isArray(cmds)
        ? cmds.map((c) => c?.name || c?.command).filter(Boolean).join('; ')
        : String(cmds || summary || 'checks');
      command = redactAuditText(list, 120);
      target = command;
    } else {
      command = redactAuditText(typeof cmdLine === 'string' ? cmdLine : JSON.stringify(cmdLine || ''), 120);
      target = summary && typeof summary === 'string'
        ? `${redactAuditText(summary, 50)}: ${redactAuditText(command, 90)}`
        : command;
    }
  } else if (WRITE_TOOL_NAMES.has(name)) {
    category = 'write';
    const singlePath = unwrapArgValue(args.Path ?? args.path ?? args.TargetFile);
    if (typeof singlePath === 'string' && singlePath.trim()) {
      const sp = shortenPath(singlePath);
      touchedPaths.push(sp);
      target = sp;
    } else if (name === 'mcp_agy-fast_fast_apply_edits') {
      const edits = unwrapArgValue(args.edits);
      if (Array.isArray(edits)) {
        for (const e of edits) {
          if (e?.path) touchedPaths.push(shortenPath(e.path));
        }
      }
      target = touchedPaths.slice(0, 4).join(', ') || redactAuditText(unwrapArgValue(args.toolSummary), 80);
    }
  } else if (READ_TOOL_NAMES.has(name)) {
    category = 'read';
    const p = unwrapArgValue(args.Path ?? args.path ?? args.AbsolutePath);
    if (typeof p === 'string' && p.trim()) {
      target = shortenPath(p);
    } else {
      const paths = unwrapArgValue(args.paths);
      if (Array.isArray(paths)) {
        target = paths.slice(0, 3).map((x) => shortenPath(x)).join(', ');
      } else {
        target = redactAuditText(unwrapArgValue(args.toolSummary), 80);
      }
    }
  } else if (name === 'mcp_agy-fast_fast_batch_search' || name.includes('search')) {
    category = 'search';
    const q = unwrapArgValue(args.query ?? args.Query ?? args.toolSummary);
    target = redactAuditText(typeof q === 'string' ? q : JSON.stringify(q || ''), 80);
  } else if (NOISE_TOOL_NAMES.has(name)) {
    category = 'meta';
    target = redactAuditText(unwrapArgValue(args.focus), 60);
  } else {
    const summary = unwrapArgValue(args.toolSummary ?? args.Prompt ?? args.Role ?? args.Path ?? args.url);
    target = redactAuditText(typeof summary === 'string' ? summary : '', 80);
  }

  return {
    stepIndex,
    ts: createdAt || null,
    name,
    category,
    target,
    command,
    touchedPaths,
    exitCode: null,
    status: 'CALLED',
  };
}

function extractUserInputPreview(content) {
  const raw = String(content || '').trim();
  if (!raw) return '';
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const inner = (m ? m[1] : raw).replace(/\s+/g, ' ').trim();
  return redactAuditText(inner, 120);
}

/**
 * Parse Antigravity Desktop `transcript.jsonl` lines (and optional `transcript_full.jsonl`
 * lines when `truncated_fields` includes `"content"`) to extract live tool progress,
 * ground-truth execution audit, and the final assistant response after `afterStepIndex`.
 *
 * @param {string[]} jsonlLines
 * @param {string[] | null} [fullLines]
 * @param {{ afterStepIndex?: number, auditAfterStepIndex?: number }} [opts]
 */
export function parseTranscriptReply(
  jsonlLines,
  fullLines = null,
  { afterStepIndex = -1, auditAfterStepIndex = undefined } = {},
) {
  const lines = Array.isArray(jsonlLines) ? jsonlLines : [];
  const auditFloor = typeof auditAfterStepIndex === 'number' ? auditAfterStepIndex : afterStepIndex;

  const toolSteps = [];
  const allActions = [];
  const pendingResultQueue = [];
  const filesTouchedSet = new Set();
  let filesReadCount = 0;
  let lastStepIndex = Math.max(afterStepIndex, auditFloor);
  let lastProgressSummary = '';
  let finalReplyEntry = null;
  let finalReplyLineIdx = -1;
  let lastUserInput = '';
  let lastActivityAt = null;
  let lastThinkingPreview = '';
  let lastAskQuestionCall = null;

  for (let i = 0; i < lines.length; i += 1) {
    const entry = safeParseJsonLine(lines[i]);
    if (!entry) continue;
    const stepIdx = typeof entry.step_index === 'number' ? entry.step_index : i;
    if (stepIdx > lastStepIndex) {
      lastStepIndex = stepIdx;
    }
    if (entry.created_at) {
      lastActivityAt = entry.created_at;
    }
    if (entry.type === 'USER_INPUT' && typeof entry.content === 'string') {
      const preview = extractUserInputPreview(entry.content);
      if (preview) lastUserInput = preview;
    }

    const inAuditWindow = stepIdx > auditFloor;
    const inReplyWindow = stepIdx > afterStepIndex;

    if (inAuditWindow && entry.source === 'MODEL' && entry.type === 'GENERIC') {
      // Correlate tool output back to the earliest pending non-meta/any tool call
      const pending = pendingResultQueue.shift();
      if (pending) {
        if (typeof entry.exit_code === 'number') {
          pending.exitCode = entry.exit_code;
        }
        pending.status = entry.status || 'DONE';
      }
      continue;
    }

    if (entry.source === 'MODEL' && entry.type === 'PLANNER_RESPONSE') {
      if (inAuditWindow && typeof entry.thinking === 'string' && entry.thinking.trim()) {
        lastThinkingPreview = redactAuditText(entry.thinking, 120);
      }
      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      if (toolCalls.length > 0) {
        if (inAuditWindow) {
          const names = toolCalls.map((tc) => tc?.name || 'tool').filter(Boolean);
          const summarized = toolCalls.map((tc) => summarizeToolCall(tc, stepIdx, entry.created_at));
          const significant = summarized.filter((a) => a.category !== 'meta');

          for (const act of summarized) {
            pendingResultQueue.push(act);
            if (act.name === 'ask_question') {
              const rawTc = toolCalls.find((tc) => tc?.name === 'ask_question');
              const parsedQs = parseAskQuestionPayload(rawTc?.args || {});
              act.askQuestions = parsedQs;
              lastAskQuestionCall = act;
            }
            if (act.category !== 'meta') {
              allActions.push(act);
              if (act.category === 'read') filesReadCount += 1;
              for (const fp of act.touchedPaths) {
                if (fp) filesTouchedSet.add(fp);
              }
            }
          }

          toolSteps.push({
            stepIndex: stepIdx,
            tools: names,
            status: entry.status || 'DONE',
            details: significant.map((a) => (a.target ? `${a.name}(${a.target})` : a.name)),
          });

          const lastSig = significant[significant.length - 1] || summarized[summarized.length - 1];
          if (lastSig && lastSig.category !== 'meta' && lastSig.target) {
            lastProgressSummary = `${lastSig.name}: ${lastSig.target}`;
          } else {
            lastProgressSummary = `调用工具: ${names.join(', ')}`;
          }
        }
      } else if (
        inReplyWindow &&
        entry.status === 'DONE' &&
        typeof entry.content === 'string' &&
        entry.content.trim().length > 0
      ) {
        finalReplyEntry = entry;
        finalReplyLineIdx = i;
      }
    }
  }

  let replyText = '';
  let replyStepIndex = null;
  let usedFullTranscript = false;

  if (finalReplyEntry) {
    replyText = finalReplyEntry.content;
    replyStepIndex =
      typeof finalReplyEntry.step_index === 'number'
        ? finalReplyEntry.step_index
        : finalReplyLineIdx;

    const truncated = Array.isArray(finalReplyEntry.truncated_fields)
      ? finalReplyEntry.truncated_fields
      : [];
    if (truncated.includes('content')) {
      const fullContent = findFullLineContent(fullLines, replyStepIndex, finalReplyLineIdx);
      if (typeof fullContent === 'string' && fullContent.length > 0) {
        replyText = fullContent;
        usedFullTranscript = true;
      }
    }
  }

  const commandsRun = allActions
    .filter((a) => a.category === 'command')
    .map((a) => ({
      stepIndex: a.stepIndex,
      tool: a.name,
      command: a.command || a.target,
      exitCode: a.exitCode,
      status: a.status,
      ts: a.ts,
    }));

  const recentActions = allActions.slice(-12).map((a) => ({
    stepIndex: a.stepIndex,
    name: a.name,
    category: a.category,
    target: a.target,
    exitCode: a.exitCode,
    status: a.status,
    ts: a.ts,
  }));

  const audit = {
    totalToolCalls: allActions.length,
    commandsRun: commandsRun.slice(-12),
    totalCommandsRun: commandsRun.length,
    filesTouched: Array.from(filesTouchedSet).slice(0, 20),
    filesReadCount,
    recentActions,
    lastUserInput,
    lastActivityAt,
    lastThinkingPreview,
    lastActionSummary:
      recentActions.length > 0
        ? formatSingleAction(recentActions[recentActions.length - 1])
        : lastProgressSummary || '',
  };

  const pendingTools = pendingResultQueue
    .filter((act) => act.category !== 'meta' && act.status === 'CALLED')
    .map((act) => ({
      stepIndex: act.stepIndex,
      ts: act.ts,
      name: act.name,
      category: act.category,
      target: act.target,
      command: act.command,
      ...(Array.isArray(act.askQuestions) && act.askQuestions.length > 0
        ? { questions: act.askQuestions }
        : {}),
    }));

  const pendingAsk =
    lastAskQuestionCall && lastAskQuestionCall.status === 'CALLED' && Array.isArray(lastAskQuestionCall.askQuestions) && lastAskQuestionCall.askQuestions.length > 0
      ? {
          stepIndex: lastAskQuestionCall.stepIndex,
          ts: lastAskQuestionCall.ts,
          questions: lastAskQuestionCall.askQuestions,
        }
      : null;

  return {
    replyText: replyText.trim(),
    replyStepIndex,
    usedFullTranscript,
    toolSteps,
    lastStepIndex,
    lastProgressSummary,
    audit,
    pendingQuestion: pendingAsk,
    pendingTools,
  };
}

export function formatSingleAction(act) {
  if (!act) return '';
  const exitPart = typeof act.exitCode === 'number' ? ` [exit=${act.exitCode}]` : '';
  const targetPart = act.target ? `(${act.target})` : '';
  return `${act.name}${targetPart}${exitPart}`;
}

export function formatGroundTruthAudit(
  audit,
  {
    conversationId = null,
    runState = 'RUN_STATE_IDLE',
    durationMs = 0,
    cwd = '',
    otherRunningConversations = [],
  } = {},
) {
  const shortId = conversationId ? String(conversationId).slice(0, 8) : '-';
  const secs = durationMs > 0 ? `${Math.round(durationMs / 1000)}s` : '-';
  const a = audit || {};
  const lines = [];

  lines.push(
    `---`,
    `[真实执行审计 · transcript.jsonl 底层核验]`,
    `- 会话: ${shortId} | 桌面真实状态: ${runState} | 耗时: ${secs}${cwd ? ` | 工作目录: ${cwd}` : ''}`,
    `- 工具调用: 共 ${a.totalToolCalls || 0} 次（命令 ${a.totalCommandsRun || 0} 次 · 读取 ${a.filesReadCount || 0} 次 · 写入/修改 ${(a.filesTouched || []).length} 个文件）`,
  );

  if (Array.isArray(a.commandsRun) && a.commandsRun.length > 0) {
    const cmdList = a.commandsRun
      .slice(-5)
      .map((c) => {
        const exitStr = typeof c.exitCode === 'number' ? `exit=${c.exitCode}` : c.status || 'ran';
        return `\`${redactAuditText(c.command, 90)}\` (${exitStr})`;
      })
      .join(' ; ');
    lines.push(`- 实际执行命令: ${cmdList}`);
  } else {
    lines.push(`- 实际执行命令: 无（未运行终端/系统命令）`);
  }

  if (Array.isArray(a.filesTouched) && a.filesTouched.length > 0) {
    lines.push(`- 实际修改/写入文件: ${a.filesTouched.slice(0, 8).join(', ')}`);
  } else {
    lines.push(`- 实际修改/写入文件: 无（只读，未改动任何文件）`);
  }

  if (Array.isArray(otherRunningConversations) && otherRunningConversations.length > 0) {
    const others = otherRunningConversations
      .map((c) => `${String(c.conversationId || c.id || '').slice(0, 8)}「${redactAuditText(c.title || c.summary || '未命名', 28)}」(${c.runState}${c.lastAction ? `, 最近: ${redactAuditText(c.lastAction, 48)}` : ''})`)
      .join('；');
    lines.push(`- ⚠️ 警告：检测到桌面端另有 ${otherRunningConversations.length} 个 [Muse] 对话仍在后台运行: ${others}`);
  }

  return lines.join('\n');
}

export function formatLiveTelemetrySummary(
  audit,
  { conversationId = null, runState = 'RUN_STATE_RUNNING', elapsedMs = 0 } = {},
) {
  const shortId = conversationId ? String(conversationId).slice(0, 8) : '-';
  const secs = Math.max(0, Math.round(elapsedMs / 1000));
  const a = audit || {};
  const recent = Array.isArray(a.recentActions) ? a.recentActions.slice(-3) : [];
  const actionsStr =
    recent.length > 0
      ? recent.map((act) => formatSingleAction(act)).join(' → ')
      : a.lastActionSummary || '思考/规划中';
  return `会话 ${shortId} | 真实状态=${runState} | 已运行 ${secs}s | 累计 ${a.totalToolCalls || 0} 次工具（命令 ${a.totalCommandsRun || 0} · 写文件 ${(a.filesTouched || []).length}）| 最近轨迹: ${actionsStr}`;
}

/**
 * Read a Desktop conversation's on-disk `transcript.jsonl` (lazily reading
 * `transcript_full.jsonl` only if the final reply has `truncated_fields: ["content"]`).
 */
export function readConversationTranscript(appDataDir, conversationId, opts = {}) {
  const logsDir = path.join(
    appDataDir,
    'brain',
    String(conversationId),
    '.system_generated',
    'logs',
  );
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');

  if (!fs.existsSync(compactPath)) {
    return {
      exists: false,
      replyText: '',
      replyStepIndex: null,
      usedFullTranscript: false,
      toolSteps: [],
      lastStepIndex: opts.afterStepIndex ?? -1,
      lastProgressSummary: '',
      pendingQuestion: null,
      pendingTools: [],
      audit: {
        totalToolCalls: 0,
        commandsRun: [],
        totalCommandsRun: 0,
        filesTouched: [],
        filesReadCount: 0,
        recentActions: [],
        lastUserInput: '',
        lastActivityAt: null,
        lastThinkingPreview: '',
        lastActionSummary: '',
      },
    };
  }

  const compactLines = fs.readFileSync(compactPath, 'utf8').split(/\r?\n/);
  const firstPass = parseTranscriptReply(compactLines, null, opts);

  if (firstPass.replyStepIndex !== null) {
    // Check if the chosen line was truncated and full transcript exists
    const matchingLine = compactLines
      .map((l) => safeParseJsonLine(l))
      .find((e) => e && e.step_index === firstPass.replyStepIndex);
    const needsFull =
      Array.isArray(matchingLine?.truncated_fields) &&
      matchingLine.truncated_fields.includes('content');
    if (needsFull && fs.existsSync(fullPath)) {
      const fullLines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
      const secondPass = parseTranscriptReply(compactLines, fullLines, opts);
      return { exists: true, ...secondPass };
    }
  }

  return { exists: true, ...firstPass };
}
