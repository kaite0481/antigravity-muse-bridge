/**
 * Shared types, Frosted Graphite CSS tokens, theme lifecycle, clipboard, and live chat bubble renderer.
 * Adapted from poliucode/antigravity-codex-mcp (MIT License).
 */

import {
  applyDocumentTheme,
  applyHostStyleVariables,
  type App,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { getLang, t } from "./i18n.js";
import { ICONS } from "./icons.js";
import { decodeBase64Utf8, renderCodeBlockHtml, renderLightMarkdown } from "./markdown.js";

export interface ExtensionState {
  connected?: boolean;
  extensionId?: string;
  tabId?: number | string;
  url?: string;
  title?: string;
  sideChatName?: string;
  sideChatMatched?: boolean;
  calibrated?: boolean;
  busy?: boolean;
  transport?: string;
  lastSeenAt?: string;
}

export interface UpdateAssetInfo {
  name?: string;
  url?: string;
  size?: number;
  sha256?: string | null;
}

export interface UpdateState {
  status?: "idle" | "checking" | "up_to_date" | "available" | "downloading" | "verifying" | "installing" | "error" | string;
  currentVersion?: string;
  latestVersion?: string | null;
  hasUpdate?: boolean;
  releaseTag?: string | null;
  releaseName?: string | null;
  releaseUrl?: string;
  releaseNotes?: string;
  publishedAt?: string | null;
  installerAsset?: UpdateAssetInfo | null;
  checkedAt?: string | null;
  progress?: number;
  message?: string;
  error?: string | null;
  targetInstallDir?: string;
  upgradeLogFile?: string | null;
}

export interface DesktopRelayState {
  connected?: boolean;
  version?: string;
  pid?: number;
  lsAddress?: string;
  projectId?: string;
  hasAgentApi?: boolean;
  lastSeenAt?: string;
}

export interface AgyHealthState {
  ok?: boolean;
  installed?: boolean;
  authenticated?: boolean;
  version?: string | null;
  agyPath?: string | null;
  message?: string;
}

export interface ForwardTurn {
  taskId?: string;
  round?: number;
  prompt?: string;
  formattedPrompt?: string;
  sentAt?: string;
  status?: string;
  elapsedMs?: number;
  error?: string | null;
  reply?: {
    ok?: boolean;
    taskId?: string;
    done?: boolean;
    reason?: string;
    content?: string;
    codeBlocks?: Array<{ lang?: string; code?: string } | string>;
    quickReplies?: string[];
    elapsedMs?: number;
    messageId?: string | null;
    error?: string;
  } | null;
}

export interface ForwardSession {
  sessionId?: string;
  id?: string;
  status?: string;
  round?: number;
  maxRounds?: number;
  startedAt?: string;
  updatedAt?: string;
  history?: ForwardTurn[];
  turns?: ForwardTurn[];
}

export interface ReverseTask {
  taskId?: string;
  id?: string;
  source?: string;
  status?: string;
  mode?: string;
  cwd?: string;
  prompt?: string;
  output?: string;
  lastProgress?: string;
  durationMs?: number;
  startedAt?: string;
  updatedAt?: string;
  conversationId?: string;
  error?: string;
}

export interface BridgeConfig {
  boundSideChat?: string;
  strictSideChat?: boolean;
  forward?: {
    maxRounds?: number;
    perTurnTimeoutMs?: number;
    totalSessionTimeoutMs?: number;
    quiescenceMs?: number;
    toolQuiescenceMs?: number;
    sendCooldownMs?: number;
    doneSentinel?: string;
  };
  reverse?: {
    enabled?: boolean;
    allowUserSlashCommand?: boolean;
    allowMuseDelegated?: boolean;
    allowMuseModeOverride?: boolean;
    slashPrefix?: string;
    executorBackend?: "auto" | "desktop" | "agy-cli";
    agyMode?: "plan" | "accept-edits" | "auto";
    agyModel?: string;
    silentStatusPush?: boolean;
    defaultCwd?: string;
    allowedWorkspaces?: string[];
  };
  ui?: {
    cleanChatMode?: boolean;
    showFloatingPill?: boolean;
    hideResultMessages?: boolean;
  };
  updates?: {
    autoCheck?: boolean;
    checkIntervalHours?: number;
  };
}

export interface BridgeStatus {
  version?: string;
  lockState?: "IDLE" | "FORWARD_BUSY" | "REVERSE_BUSY" | "ABORTED" | string;
  killSwitch?: boolean;
  killSwitchReason?: string;
  extension?: ExtensionState;
  update?: UpdateState;
  desktopRelay?: DesktopRelayState;
  activeBackend?: "desktop" | "agy-cli" | string;
  agyHealth?: AgyHealthState;
  activeForwardSession?: ForwardSession | null;
  activeReverseTask?: ReverseTask | null;
  recentForwardSessions?: ForwardSession[];
  recentReverseTasks?: ReverseTask[];
  stats?: Record<string, any>;
  config?: BridgeConfig;
}

export interface TelemetryDaily7d {
  date: string;
  forward?: number;
  reverse?: number;
  errors?: number;
}

export interface TelemetryTimelineItem {
  direction?: "forward" | "reverse" | string;
  kind?: "forward" | "reverse" | string;
  id?: string;
  taskId?: string;
  sessionId?: string;
  round?: number;
  maxRounds?: number;
  source?: string;
  status?: string;
  mode?: string;
  cwd?: string;
  prompt?: string;
  output?: string;
  reply?: string;
  latencyMs?: number;
  durationMs?: number;
  elapsedMs?: number;
  ts?: string;
  startedAt?: string;
  error?: string | null;
}

export interface TelemetryData {
  ok?: boolean;
  kpis?: {
    totalForwardRounds?: number;
    forwardCompleted?: number;
    forwardFailed?: number;
    totalReverseTasks?: number;
    reverseCompleted?: number;
    reverseFailed?: number;
    avgLatencyMs?: number;
    echoSuppressed?: number;
    successRate?: number;
  };
  daily7d?: TelemetryDaily7d[];
  timeline?: TelemetryTimelineItem[];
}

export interface MuseChatMessage {
  id?: string;
  messageId?: string;
  role?: string;
  sender?: string;
  text?: string;
  content?: string;
  codeBlocks?: Array<{ lang?: string; code?: string } | string>;
  quickReplies?: string[];
  ts?: string;
  timestamp?: string;
}

export interface LogEntry {
  id?: string;
  ts?: string;
  timestamp?: string;
  level?: string;
  category?: string;
  scope?: string;
  message?: string;
  msg?: string;
  data?: unknown;
}

export interface AppSnapshotPayload {
  ok: boolean;
  daemonOffline?: boolean;
  error?: string;
  status?: BridgeStatus;
  telemetry?: TelemetryData;
  history?: MuseChatMessage[] | { ok?: boolean; messages?: MuseChatMessage[] };
}

export interface ForwardCardPayload {
  ok?: boolean;
  sessionId?: string;
  taskId?: string;
  round?: number;
  maxRounds?: number;
  status?: string;
  prompt?: string;
  error?: string;
  reply?: {
    ok?: boolean;
    taskId?: string;
    done?: boolean;
    reason?: string;
    content?: string;
    codeBlocks?: Array<{ lang?: string; code?: string } | string>;
    quickReplies?: string[];
    elapsedMs?: number;
    messageId?: string | null;
    error?: string;
  };
  // Flattened wait_response fields:
  done?: boolean;
  reason?: string;
  content?: string;
  codeBlocks?: Array<{ lang?: string; code?: string } | string>;
  quickReplies?: string[];
  elapsedMs?: number;
  messageId?: string | null;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatDuration(ms?: number | null): string {
  if (ms === undefined || ms === null || Number.isNaN(Number(ms))) return "—";
  const n = Number(ms);
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

export function formatClockTime(timestamp?: string | null): string {
  if (!timestamp) return "";
  const iso = String(timestamp).match(/T(\d\d:\d\d:\d\d)/)?.[1];
  if (iso) return iso;
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return String(timestamp);
  return d.toLocaleTimeString("zh-CN", { hour12: false });
}

export function applyThemeFromContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  requestAnimationFrame(() => {
    document.documentElement.dataset.ready = "1";
  });
}

export function bindThemeLifecycle(app: App, onAfterChange?: () => void): void {
  app.onhostcontextchanged = (ctx) => {
    applyThemeFromContext(ctx);
    onAfterChange?.();
  };
}

export function extractStructuredPayload<T = Record<string, any>>(toolResult: any): T | null {
  if (!toolResult) return null;
  if (toolResult.structuredContent && typeof toolResult.structuredContent === "object") {
    return toolResult.structuredContent as T;
  }
  const textBlock = Array.isArray(toolResult.content)
    ? toolResult.content.find((item: any) => item?.type === "text" && typeof item.text === "string")
    : null;
  if (!textBlock) return null;
  const raw: string = textBlock.text;
  const braceIdx = raw.indexOf("{");
  if (braceIdx === -1) return null;
  try {
    return JSON.parse(raw.slice(braceIdx)) as T;
  } catch {
    return null;
  }
}

export function normalizeHistoryList(
  raw: MuseChatMessage[] | { messages?: MuseChatMessage[] } | undefined | null,
): MuseChatMessage[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.messages)) return raw.messages;
  return [];
}

export function renderLangButton(): string {
  const lang = getLang();
  return `<button type="button" class="btn btn-subtle" data-toggle-lang aria-label="Switch language">${ICONS.globe}<span>${lang === "zh" ? "EN" : "中文"}</span></button>`;
}

export function triggerButtonSpin(button: HTMLElement | null): void {
  if (!button) return;
  button.classList.remove("spin-once");
  void button.offsetWidth;
  button.classList.add("spin-once");
}

export function flashCopyButton(button: HTMLElement | null): void {
  if (!button) return;
  const prevHtml = button.innerHTML;
  button.innerHTML = `<span class="pop-in inline-icon" style="color:var(--fg-ok);">${ICONS.check}</span><span>${escapeHtml(t("copiedShort"))}</span>`;
  window.setTimeout(() => {
    if (button.isConnected) button.innerHTML = prevHtml;
  }, 1400);
}

let toastTimer: number | undefined;

export function showToast(message: string, persist = false): void {
  let toast = document.getElementById("fg-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "fg-toast";
    toast.setAttribute("role", "status");
    document.body.append(toast);
  }
  window.clearTimeout(toastTimer);
  toast.hidden = false;
  toast.textContent = message;
  if (!persist) toastTimer = window.setTimeout(() => { toast.hidden = true; }, 3000);
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // Embedded hosts can deny clipboard API access.
  }
  const focused = document.activeElement;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.style.cssText = "position:fixed;opacity:0";
  document.body.append(field);
  field.select();
  try {
    if (!document.execCommand("copy")) throw new Error("Clipboard unavailable");
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

export async function copyWithFeedback(text: string, label: string, button?: HTMLElement | null): Promise<void> {
  try {
    await copyText(text);
    if (button) flashCopyButton(button);
    showToast(t("copied", { label }));
  } catch {
    showToast(t("clipboardUnavailable", { label, value: text }), true);
  }
}

export function handleDelegatedCopyClick(button: HTMLButtonElement): boolean {
  const b64 = button.dataset.copyB64;
  if (b64 !== undefined) {
    const text = decodeBase64Utf8(b64);
    void copyWithFeedback(text, t("copyCode"), button);
    return true;
  }
  return false;
}

export type ChatBubbleKind = "antigravity" | "muse" | "user" | "bridge";

export function classifyChatMessage(msg: MuseChatMessage): {
  kind: ChatBubbleKind;
  badge: string;
  body: string;
  tag?: string;
} {
  const raw = String(msg.content ?? msg.text ?? "").trim();
  const role = String(msg.role || msg.sender || "").toLowerCase();

  if (raw.startsWith("[AGY-TASK")) {
    const m = raw.match(/^(\[AGY-TASK[^\]]*\])\s*([\s\S]*)$/);
    return {
      kind: "antigravity",
      badge: t("roleAntigravity"),
      tag: m?.[1],
      body: (m?.[2] ?? raw).trim(),
    };
  }
  if (
    raw.startsWith("[AGY-STATUS") ||
    raw.startsWith("[AGY-RESULT") ||
    raw.startsWith("[AGY-ERR")
  ) {
    const m = raw.match(/^(\[AGY-(?:STATUS|RESULT|ERR)[^\]]*\])\s*([\s\S]*)$/);
    return {
      kind: "bridge",
      badge: t("roleBridge"),
      tag: m?.[1],
      body: (m?.[2] ?? raw).trim(),
    };
  }
  if (role.includes("assistant") || role.includes("muse") || role.includes("silvia")) {
    return { kind: "muse", badge: t("roleMuse"), body: raw };
  }
  return { kind: "user", badge: t("roleUser"), body: raw };
}

export function renderChatMessageHtml(
  msg: MuseChatMessage,
  options?: { cleanMode?: boolean },
): string {
  const cleanMode = options?.cleanMode !== false;
  const cls = classifyChatMessage(msg);
  const time = formatClockTime(msg.ts || msg.timestamp);
  const quickReplies = Array.isArray(msg.quickReplies) ? msg.quickReplies.filter(Boolean) : [];

  // In clean mode, suppress intermediate [AGY-STATUS] chatter completely
  if (cleanMode && cls.kind === "bridge" && cls.tag?.startsWith("[AGY-STATUS")) {
    return "";
  }

  let bodyHtml = "";
  if (cls.kind === "bridge") {
    const isErr = Boolean(cls.tag?.startsWith("[AGY-ERR"));
    if (cleanMode && !isErr) {
      bodyHtml = `<details class="agy-inline-chip agy-result-chip">
        <summary>${escapeHtml(cls.tag?.startsWith("[AGY-RESULT") ? "✦ 执行报告已收拢 · 展开查看" : "✦ 协议消息 · 展开查看")}</summary>
        <div class="agy-chip-body">${renderLightMarkdown(cls.body)}</div>
      </details>`;
    } else {
      bodyHtml = `<pre class="detail-pre chat-bridge-pre">${escapeHtml(cls.body)}</pre>`;
    }
  } else if (cleanMode && cls.kind === "muse") {
    // Collapse fenced agy-cmd blocks into sleek inline chips while keeping natural prose crisp
    const cmdSnippets: string[] = [];
    const prose = cls.body
      .replace(/```[ \t]*agy-cmd\b[\s\S]*?```/gi, (match) => {
        cmdSnippets.push(match.replace(/^```[ \t]*agy-cmd[ \t]*\r?\n?/i, "").replace(/```$/, "").trim());
        return "";
      })
      .replace(/\[AGY-DONE\]\s*$/gi, "")
      .trim();
    const proseHtml = prose ? renderLightMarkdown(prose) : "";
    const cmdChips = cmdSnippets
      .map(
        (code) => `<details class="agy-inline-chip">
          <summary>⚡ 已触发 Antigravity 指令 · 查看原码</summary>
          <div class="agy-chip-body"><pre class="detail-pre chat-bridge-pre">${escapeHtml(code)}</pre></div>
        </details>`,
      )
      .join("");
    bodyHtml = `${proseHtml}${cmdChips}`;
    if (!bodyHtml) return "";
  } else {
    bodyHtml = renderLightMarkdown(cls.body);
  }

  // Render extra extracted codeBlocks only if body had no fenced ``` blocks already
  const hasFences = cls.body.includes("```");
  const extraBlocks = !cleanMode && !hasFences && Array.isArray(msg.codeBlocks) && msg.codeBlocks.length > 0
    ? msg.codeBlocks
        .map((blk) => {
          if (typeof blk === "string") return renderCodeBlockHtml("text", blk);
          return renderCodeBlockHtml(blk.lang || "text", blk.code || "");
        })
        .join("")
    : "";

  const chipsHtml = quickReplies.length
    ? `<div class="chat-chips">${quickReplies
        .map((q) => `<span class="pill chat-quick-chip">${escapeHtml(q)}</span>`)
        .join("")}</div>`
    : "";

  return `<article class="chat-bubble chat-${cls.kind}">
    <header class="chat-bubble-head">
      <div class="controls">
        <span class="chat-role">${escapeHtml(cls.badge)}</span>
        ${cls.tag && !cleanMode ? `<span class="pill pill-mono">${escapeHtml(cls.tag)}</span>` : ""}
      </div>
      ${time ? `<time class="mono tabular subtle" style="font-size:10.5px;">${escapeHtml(time)}</time>` : ""}
    </header>
    <div class="chat-bubble-body">${bodyHtml}${extraBlocks}</div>
    ${chipsHtml}
  </article>`;
}

export function renderChatFeedHtml(
  messages: MuseChatMessage[],
  options?: { cleanMode?: boolean },
): string {
  const cleanMode = options?.cleanMode !== false;
  let suppressedCount = 0;
  const rendered: string[] = [];
  for (const msg of messages) {
    const html = renderChatMessageHtml(msg, { cleanMode });
    if (html) rendered.push(html);
    else suppressedCount += 1;
  }
  const summaryNote =
    cleanMode && suppressedCount > 0
      ? `<div class="chat-hidden-note">✦ ${escapeHtml(t("chatHiddenSummary", { n: suppressedCount }))}</div>`
      : "";
  return `${summaryNote}<div class="chat-feed">${rendered.join("")}</div>`;
}

export function buildNewChatCapabilityButton(app: App): boolean {
  return Boolean(app.getHostCapabilities()?.message);
}

export const FROSTED_BASE_CSS = `
:root {
  --fg-bg: #f5f7fa;
  --fg-surface: #ffffff;
  --fg-surface-2: #f8fafc;
  --fg-surface-soft: #fafbfd;
  --fg-text: var(--color-text-primary, #0f172a);
  --fg-muted: var(--color-text-secondary, #64748b);
  --fg-subtle: var(--color-text-tertiary, #94a3b8);
  --fg-border: rgba(15, 23, 42, 0.08);
  --fg-border-strong: rgba(15, 23, 42, 0.15);
  --fg-accent: #2563eb;
  --fg-accent-ink: #ffffff;
  --fg-ok: #059669;
  --fg-warn: #d97706;
  --fg-err: #dc2626;
  --fg-info: #0284c7;
  --fg-bar-1: #2563eb;
  --fg-bar-2: #10b981;
  --fg-shadow: 0 1px 2px rgba(15, 23, 42, 0.035), 0 6px 18px rgba(15, 23, 42, 0.035);
  --fg-radius: 14px;
  --fg-radius-sm: 10px;
  --fg-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  --fg-sans: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  --fg-scroll-thumb: rgba(15, 23, 42, 0.14);
  --fg-scroll-thumb-hover: rgba(15, 23, 42, 0.28);
}
[data-theme="dark"] {
  --fg-bg: #0f1217;
  --fg-surface: #161a22;
  --fg-surface-2: #1d222c;
  --fg-surface-soft: #1a1f28;
  --fg-text: var(--color-text-primary, #f1f5f9);
  --fg-muted: var(--color-text-secondary, #94a3b8);
  --fg-subtle: var(--color-text-tertiary, #64748b);
  --fg-border: rgba(226, 232, 240, 0.085);
  --fg-border-strong: rgba(226, 232, 240, 0.17);
  --fg-accent: #60a5fa;
  --fg-accent-ink: #0b1120;
  --fg-ok: #34d399;
  --fg-warn: #fbbf24;
  --fg-err: #f87171;
  --fg-info: #38bdf8;
  --fg-bar-1: #60a5fa;
  --fg-bar-2: #34d399;
  --fg-shadow: 0 1px 0 rgba(255, 255, 255, 0.06) inset, 0 10px 28px rgba(0, 0, 0, 0.34);
  --fg-scroll-thumb: rgba(226, 232, 240, 0.16);
  --fg-scroll-thumb-hover: rgba(226, 232, 240, 0.30);
}
* { box-sizing: border-box; scrollbar-width: thin; scrollbar-color: var(--fg-scroll-thumb) transparent; }
html:not([data-ready="1"]) *, html:not([data-ready="1"]) *::before, html:not([data-ready="1"]) *::after { transition: none !important; }
*::-webkit-scrollbar { width: 6px; height: 6px; }
*::-webkit-scrollbar-track { background: transparent; }
*::-webkit-scrollbar-thumb { background: var(--fg-scroll-thumb); border-radius: 999px; }
*::-webkit-scrollbar-thumb:hover { background: var(--fg-scroll-thumb-hover); }
*::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
*::-webkit-scrollbar-corner { background: transparent; }
html, body {
  margin: 0; padding: 0;
  background: var(--fg-bg); color: var(--fg-text);
  font: 13px/1.5 var(--fg-sans);
  -webkit-font-smoothing: antialiased;
}
.mono { font-family: var(--fg-mono); }
.tabular { font-variant-numeric: tabular-nums; }
.muted { color: var(--fg-muted); }
.subtle { color: var(--fg-subtle); }
.brand-logo { width: 20px; height: 20px; color: var(--fg-accent); flex: none; }
.icon-xs { width: 13px; height: 13px; flex: none; display: inline-block; }
.icon-sm { width: 14px; height: 14px; flex: none; display: inline-block; }
.icon-md { width: 15px; height: 15px; flex: none; display: inline-block; }
.inline-icon { display: inline-flex; align-items: center; }

.fg-shell {
  background: var(--fg-surface);
  border: 1px solid var(--fg-border);
  border-radius: var(--fg-radius);
  box-shadow: var(--fg-shadow);
  min-width: 0;
  transition: transform 180ms cubic-bezier(.22,1,.36,1), border-color 180ms ease, box-shadow 180ms ease;
}
.fg-live-glow {
  border-color: color-mix(in srgb, var(--fg-accent) 34%, var(--fg-border));
  box-shadow: var(--fg-shadow), 0 0 0 1px color-mix(in srgb, var(--fg-accent) 14%, transparent);
}
.spin-once svg { animation: fg-spin360 560ms cubic-bezier(.34,1.3,.64,1); }
@keyframes fg-spin360 { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.pop-in { animation: fg-popin 240ms cubic-bezier(.22,1.4,.36,1); }
@keyframes fg-popin { from { transform: scale(0.7); opacity: 0; } to { transform: scale(1); opacity: 1; } }

.controls { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }

.pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 2px 9px; border-radius: 999px;
  font-size: 11px; font-weight: 550; line-height: 1.5;
  background: var(--fg-surface-soft);
  border: 1px solid var(--fg-border);
  color: var(--fg-muted);
  white-space: nowrap;
}
.pill-mono { font-family: var(--fg-mono); color: var(--fg-text); }
.pill-run { color: var(--fg-warn); background: color-mix(in srgb, var(--fg-warn) 12%, transparent); border-color: color-mix(in srgb, var(--fg-warn) 26%, transparent); }
.pill-ok { color: var(--fg-ok); background: color-mix(in srgb, var(--fg-ok) 12%, transparent); border-color: color-mix(in srgb, var(--fg-ok) 26%, transparent); }
.pill-err { color: var(--fg-err); background: color-mix(in srgb, var(--fg-err) 12%, transparent); border-color: color-mix(in srgb, var(--fg-err) 26%, transparent); }
.pill-info { color: var(--fg-info); background: color-mix(in srgb, var(--fg-info) 12%, transparent); border-color: color-mix(in srgb, var(--fg-info) 26%, transparent); }

.dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; }
.dot-pulse { animation: fg-pulse 1.6s ease-in-out infinite; }
@keyframes fg-pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: .4; transform: scale(.82); } }

.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  padding: 5px 10px; border-radius: 9px;
  border: 1px solid var(--fg-border);
  background: var(--fg-surface); color: var(--fg-text);
  font: 550 12px/1.2 var(--fg-sans);
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease, opacity 140ms ease, transform 120ms ease;
}
.btn:hover:not(:disabled) { background: var(--fg-surface-2); border-color: var(--fg-border-strong); }
.btn:active:not(:disabled) { transform: scale(0.98); }
.btn:disabled { opacity: 0.5; cursor: default; }
.btn-xs { padding: 2px 7px; font-size: 11px; border-radius: 7px; }
.btn-subtle { background: transparent; color: var(--fg-muted); }
.btn-subtle:hover:not(:disabled) { background: var(--fg-surface-2); color: var(--fg-text); }
.btn-primary {
  background: var(--fg-accent); color: var(--fg-accent-ink); border-color: transparent;
}
.btn-primary:hover:not(:disabled) { filter: brightness(1.06); background: var(--fg-accent); }
.btn-danger {
  color: var(--fg-err); background: color-mix(in srgb, var(--fg-err) 10%, transparent);
  border-color: color-mix(in srgb, var(--fg-err) 28%, transparent);
}
.btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--fg-err) 18%, transparent); }
.btn-danger-solid {
  background: var(--fg-err); color: #fff; border-color: transparent;
}

.segmented {
  display: inline-flex; align-items: center; gap: 2px;
  padding: 3px; border-radius: 10px;
  background: var(--fg-surface-2); border: 1px solid var(--fg-border);
}
.seg-btn {
  padding: 4px 10px; border-radius: 7px; border: 0;
  background: transparent; color: var(--fg-muted);
  font: 550 12px/1.2 var(--fg-sans); cursor: pointer;
}
.seg-btn[aria-selected="true"] {
  background: var(--fg-surface); color: var(--fg-text);
  box-shadow: 0 1px 2px rgba(0,0,0,0.08);
}

.detail-pre {
  margin: 0; padding: 9px 11px; border-radius: var(--fg-radius-sm);
  background: var(--fg-surface-2); border: 1px solid var(--fg-border);
  font: 11.5px/1.5 var(--fg-mono); overflow-x: auto; white-space: pre-wrap; overflow-wrap: anywhere;
}
.md-code-block {
  border: 1px solid var(--fg-border); border-radius: var(--fg-radius-sm);
  overflow: hidden; background: var(--fg-bg);
}
.md-code-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 4px 9px; background: var(--fg-surface-2); border-bottom: 1px solid var(--fg-border);
  font-size: 11px;
}
.md-pre { border: 0; border-radius: 0; background: transparent; }

.md-body {
  font-size: 12.5px; line-height: 1.55; color: var(--fg-text);
  display: grid; gap: 6px;
}
.md-body p, .md-body ul { margin: 0; }
.md-body ul { padding-left: 18px; display: grid; gap: 2px; color: var(--fg-muted); }
.md-h { font-weight: 650; font-size: 12.5px; color: var(--fg-text); }
.md-code {
  font-family: var(--fg-mono); font-size: 11.5px;
  padding: 1px 5px; border-radius: 5px;
  background: var(--fg-surface); border: 1px solid var(--fg-border);
}

/* Live Antigravity <-> Muse Chat Bubbles */
.chat-feed { display: grid; gap: 8px; align-content: start; }
.chat-bubble {
  display: grid; gap: 6px; padding: 9px 11px;
  border-radius: 11px; border: 1px solid var(--fg-border);
  background: var(--fg-surface-2); min-width: 0;
}
.chat-antigravity {
  border-color: color-mix(in srgb, var(--fg-accent) 30%, var(--fg-border));
  background: color-mix(in srgb, var(--fg-accent) 6%, var(--fg-surface-2));
}
.chat-muse {
  border-color: color-mix(in srgb, var(--fg-ok) 24%, var(--fg-border));
}
.chat-user {
  border-color: color-mix(in srgb, var(--fg-info) 26%, var(--fg-border));
}
.chat-bridge {
  padding: 6px 10px;
  background: var(--fg-surface-soft);
  border-style: dashed;
}
.chat-bubble-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.chat-role { font-size: 11px; font-weight: 700; color: var(--fg-muted); }
.chat-antigravity .chat-role { color: var(--fg-accent); }
.chat-muse .chat-role { color: var(--fg-ok); }
.chat-user .chat-role { color: var(--fg-info); }
.chat-bubble-body { display: grid; gap: 6px; min-width: 0; }
.chat-bridge-pre { padding: 6px 8px; font-size: 11px; color: var(--fg-muted); }
.chat-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.chat-quick-chip { border-style: dashed; font-size: 11px; }
.chat-hidden-note {
  text-align: center; font-size: 11px; color: var(--fg-muted);
  padding: 4px 10px; margin-bottom: 8px; border-radius: 999px;
  border: 1px dashed var(--fg-border-strong); background: var(--fg-surface-soft);
}
.agy-inline-chip {
  border: 1px solid var(--fg-border); border-radius: 10px;
  background: var(--fg-surface); padding: 6px 10px;
}
.agy-inline-chip > summary {
  cursor: pointer; font-size: 11.5px; font-weight: 550; color: var(--fg-muted);
  user-select: none; list-style: none; display: flex; align-items: center; gap: 6px;
}
.agy-inline-chip > summary::-webkit-details-marker { display: none; }
.agy-inline-chip[open] > summary { color: var(--fg-text); margin-bottom: 6px; }
.agy-result-chip {
  border-color: color-mix(in srgb, var(--fg-ok) 24%, var(--fg-border));
  background: color-mix(in srgb, var(--fg-ok) 4%, var(--fg-surface));
}
.agy-chip-body { padding-top: 6px; border-top: 1px solid var(--fg-border); }

.offline-banner {
  padding: 10px 12px; border-radius: var(--fg-radius-sm);
  border: 1px solid color-mix(in srgb, var(--fg-warn) 36%, transparent);
  background: color-mix(in srgb, var(--fg-warn) 10%, transparent);
  color: var(--fg-text); font-size: 12px;
}
.err-box {
  padding: 8px 10px; border-radius: var(--fg-radius-sm);
  color: var(--fg-err);
  background: color-mix(in srgb, var(--fg-err) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--fg-err) 22%, transparent);
  font-size: 12px; overflow-wrap: anywhere;
}

#fg-toast {
  position: fixed; right: 14px; bottom: 14px; z-index: 50;
  padding: 7px 12px; border-radius: 10px;
  background: var(--fg-text); color: var(--fg-bg);
  font-size: 12px; font-weight: 550; box-shadow: 0 8px 24px rgba(0,0,0,0.22);
}
`;
