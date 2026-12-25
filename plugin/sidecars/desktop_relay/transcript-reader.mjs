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
    let bestMatch = null;
    let bestLength = -1;
    for (const proj of userProjects) {
      for (const folderPath of proj.folders) {
        const rootKey = normalizePathKey(folderPath);
        const boundary = rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep;
        if (targetKey === rootKey || targetKey.startsWith(boundary)) {
          if (rootKey.length > bestLength) {
            bestLength = rootKey.length;
            bestMatch = proj.id;
          }
        }
      }
    }
    return bestMatch;
  };

  const directMatch = matchBestFolder(cwd);
  if (directMatch) return directMatch;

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

/**
 * Parse Antigravity Desktop `transcript.jsonl` lines (and optional `transcript_full.jsonl`
 * lines when `truncated_fields` includes `"content"`) to extract live tool progress and
 * the final assistant response after `afterStepIndex`.
 *
 * @param {string[]} jsonlLines
 * @param {string[] | null} [fullLines]
 * @param {{ afterStepIndex?: number }} [opts]
 */
export function parseTranscriptReply(jsonlLines, fullLines = null, { afterStepIndex = -1 } = {}) {
  const lines = Array.isArray(jsonlLines) ? jsonlLines : [];
  const toolSteps = [];
  let lastStepIndex = afterStepIndex;
  let lastProgressSummary = '';
  let finalReplyEntry = null;
  let finalReplyLineIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const entry = safeParseJsonLine(lines[i]);
    if (!entry) continue;
    const stepIdx = typeof entry.step_index === 'number' ? entry.step_index : i;
    if (stepIdx > lastStepIndex) {
      lastStepIndex = stepIdx;
    }
    if (stepIdx <= afterStepIndex) {
      continue;
    }

    if (entry.source === 'MODEL' && entry.type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      if (toolCalls.length > 0) {
        const names = toolCalls.map((tc) => tc?.name || 'tool').filter(Boolean);
        toolSteps.push({
          stepIndex: stepIdx,
          tools: names,
          status: entry.status || 'DONE',
        });
        lastProgressSummary = `调用工具: ${names.join(', ')}`;
      } else if (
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

  return {
    replyText: replyText.trim(),
    replyStepIndex,
    usedFullTranscript,
    toolSteps,
    lastStepIndex,
    lastProgressSummary,
  };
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
