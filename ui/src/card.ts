/**
 * Inline Chat Card (`card.html`) for `muse_ask`, `muse_send_task`, and `muse_wait_response`.
 * Displays live elapsed pulsing state on `ontoolinput`, and round badge, latency,
 * finish reason, Markdown reply, copyable code blocks, and quick-reply pills on `ontoolresult`.
 */

import { App } from "@modelcontextprotocol/ext-apps";
import { onLangChange, t, toggleLang } from "./i18n.js";
import { ICONS } from "./icons.js";
import { renderCodeBlockHtml, renderLightMarkdown } from "./markdown.js";
import {
  applyThemeFromContext,
  bindThemeLifecycle,
  copyWithFeedback,
  escapeHtml,
  extractStructuredPayload,
  type ForwardCardPayload,
  formatDuration,
  FROSTED_BASE_CSS,
  handleDelegatedCopyClick,
  renderLangButton,
} from "./shared.js";

const CARD_CSS = `
${FROSTED_BASE_CSS}
body { background: transparent; padding: 3px; }
.card-shell { overflow: hidden; border-radius: 15px; }
.card-body { display: grid; gap: 10px; padding: 12px 14px; }
.card-top { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px 10px; }
.brand-mark { display: inline-flex; align-items: center; gap: 6px; font-weight: 700; letter-spacing: .035em; font-size: 11.5px; }
.card-right { font-size: 11.5px; color: var(--fg-muted); }
.prompt-line { color: var(--fg-muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 2px 0; }
.card-details { border-top: 1px solid var(--fg-border); padding-top: 9px; }
.card-details > summary { cursor: pointer; font-weight: 600; font-size: 12px; color: var(--fg-muted); user-select: none; }
.card-details[open] > summary { color: var(--fg-text); }
.detail-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px; margin: 9px 0; }
.card-meta { margin: 0; display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 12px; font-size: 12px; }
.card-meta dt { color: var(--fg-subtle); }
.card-meta dd { margin: 0; overflow-wrap: anywhere; }
.reply-preview { max-height: 320px; overflow-y: auto; }
`;

const root = document.getElementById("app") as HTMLDivElement;
const style = document.createElement("style");
style.textContent = CARD_CSS;
document.head.append(style);

interface CallInput {
  sessionId?: string;
  taskId?: string;
  prompt?: string;
  maxRounds?: number;
}

type CardState =
  | { kind: "idle" }
  | { kind: "loading"; args: CallInput }
  | { kind: "result"; raw: Parameters<NonNullable<App["ontoolresult"]>>[0] }
  | { kind: "cancelled"; reason?: string };

let state: CardState = { kind: "idle" };
let lastInputArgs: CallInput = {};
let lastReplyText = "";
let activeTabIndex = 0;
let detailsOpen = true;
let activeTimer: number | undefined;
let elapsedOrigin = 0;

const app = new App({ name: "Muse Bridge Card", version: "2.0.0" }, {});

function statusLabel(status: "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED"): string {
  if (status === "RUNNING") return t("cardRunning");
  if (status === "COMPLETED") return t("cardCompleted");
  if (status === "FAILED") return t("cardFailed");
  return t("cardCancelled");
}

function renderCard(
  status: "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED",
  roundBadge: string,
  reasonBadge: string,
  elapsedHtml: string,
  bodyHtml: string,
): void {
  const isRunning = status === "RUNNING";
  const statusClass = isRunning ? "pill-run" : status === "COMPLETED" ? "pill-ok" : "pill-err";

  root.innerHTML = `
    <div class="fg-shell card-shell ${isRunning ? "fg-live-glow" : ""}">
      <div class="card-body">
        <div class="card-top">
          <div class="controls">
            <span class="brand-mark">${ICONS.bridgeMark} ${escapeHtml(t("cardBrand"))}</span>
            <span class="pill ${statusClass}"><span class="dot ${isRunning ? "dot-pulse" : ""}"></span>${escapeHtml(statusLabel(status))}</span>
            ${roundBadge ? `<span class="pill pill-mono">${escapeHtml(roundBadge)}</span>` : ""}
            ${reasonBadge ? `<span class="pill pill-info">${escapeHtml(reasonBadge)}</span>` : ""}
          </div>
          <div class="controls card-right mono tabular">
            <span>${elapsedHtml}</span>
            ${renderLangButton()}
          </div>
        </div>
        ${bodyHtml}
      </div>
    </div>`;
}

function startTimer(elapsed = 0): void {
  window.clearInterval(activeTimer);
  const clock = document.getElementById("live-elapsed");
  if (!clock) return;
  elapsedOrigin = performance.now() - elapsed;
  activeTimer = window.setInterval(() => {
    const el = document.getElementById("live-elapsed");
    if (el) el.textContent = formatDuration(performance.now() - elapsedOrigin);
  }, 200);
}

function renderLoading(args: CallInput): void {
  state = { kind: "loading", args };
  lastInputArgs = args;
  const prompt = escapeHtml(args.prompt || "");
  const roundBadge = args.maxRounds ? `R?/${args.maxRounds}` : "";
  renderCard(
    "RUNNING",
    roundBadge,
    "",
    '<span id="live-elapsed">0ms</span>',
    prompt ? `<div class="prompt-line" title="${prompt}">${prompt}</div>` : "",
  );
  startTimer(0);
}

function renderResult(result: Parameters<NonNullable<App["ontoolresult"]>>[0]): void {
  state = { kind: "result", raw: result };
  window.clearInterval(activeTimer);

  const data = extractStructuredPayload<ForwardCardPayload>(result) || {};
  const reply = data.reply || data;
  const firstText = result.content?.find((block) => block.type === "text")?.text || "";
  const output = String(reply.content || (data.ok === false ? data.error : "") || firstText || "").trim();
  lastReplyText = output;

  const isErr = Boolean(result.isError || data.ok === false || reply.error);
  const status = isErr ? "FAILED" : data.status === "sent" ? "RUNNING" : "COMPLETED";
  const roundBadge =
    data.round !== undefined ? `R${data.round}/${data.maxRounds || 5}` : "";
  const reasonBadge = reply.reason || (reply.done ? "[AGY-DONE]" : "");
  const elapsed = formatDuration(reply.elapsedMs);
  const codeBlocks = Array.isArray(reply.codeBlocks) ? reply.codeBlocks : [];
  const quickReplies = Array.isArray(reply.quickReplies) ? reply.quickReplies.filter(Boolean) : [];
  const canContinue = Boolean(app.getHostCapabilities()?.message);

  const tabLabels = [
    t("tabReply"),
    t("tabCode", { n: codeBlocks.length }),
    t("tabMeta"),
  ];

  const codeTabHtml = codeBlocks.length
    ? `<div style="display:grid;gap:8px;">${codeBlocks
        .map((blk) =>
          typeof blk === "string"
            ? renderCodeBlockHtml("text", blk)
            : renderCodeBlockHtml(blk.lang || "text", blk.code || ""),
        )
        .join("")}</div>`
    : `<span class="muted">${escapeHtml(t("noCodeBlocks"))}</span>`;

  const bodyHtml = `
    ${data.error || reply.error ? `<div class="err-box">${escapeHtml(data.error || reply.error)}</div>` : ""}
    ${
      quickReplies.length
        ? `<div class="chat-chips">${quickReplies
            .map((q) => `<span class="pill chat-quick-chip">${escapeHtml(q)}</span>`)
            .join("")}</div>`
        : ""
    }
    <details class="card-details" id="card-details" ${detailsOpen ? "open" : ""}>
      <summary>${escapeHtml(t("details"))}</summary>
      <div class="detail-head">
        <div class="segmented" role="tablist">
          ${tabLabels
            .map(
              (label, i) => `<button type="button" class="seg-btn" role="tab" id="ctab-${i}" data-tab-idx="${i}" aria-selected="${i === activeTabIndex}">${escapeHtml(label)}</button>`,
            )
            .join("")}
        </div>
        <div class="controls">
          ${output ? `<button type="button" class="btn btn-subtle btn-xs" id="copy-reply">${ICONS.copy}<span>${escapeHtml(t("copyReply"))}</span></button>` : ""}
          ${canContinue && output ? `<button type="button" class="btn btn-xs" id="continue-chat">${ICONS.message}<span>${escapeHtml(t("continueInChat"))}</span></button>` : ""}
        </div>
      </div>
      <div id="cpanel-0" class="reply-preview" ${activeTabIndex !== 0 ? "hidden" : ""}>
        ${output ? renderLightMarkdown(output) : `<span class="muted">${escapeHtml(t("noOutput"))}</span>`}
      </div>
      <div id="cpanel-1" ${activeTabIndex !== 1 ? "hidden" : ""}>
        ${codeTabHtml}
      </div>
      <div id="cpanel-2" ${activeTabIndex !== 2 ? "hidden" : ""}>
        <dl class="card-meta">
          <dt>${escapeHtml(t("metaRound"))}</dt><dd class="mono">${escapeHtml(roundBadge || "—")}</dd>
          <dt>${escapeHtml(t("metaReason"))}</dt><dd class="mono">${escapeHtml(reasonBadge || "—")}</dd>
          <dt>${escapeHtml(t("metaSession"))}</dt><dd class="mono">${escapeHtml(data.sessionId || lastInputArgs.sessionId || "—")}</dd>
          <dt>${escapeHtml(t("metaTask"))}</dt><dd class="mono">${escapeHtml(data.taskId || reply.taskId || lastInputArgs.taskId || "—")}</dd>
          <dt>${escapeHtml(t("metaMessageId"))}</dt><dd class="mono">${escapeHtml(reply.messageId || "—")}</dd>
        </dl>
      </div>
    </details>`;

  renderCard(status, roundBadge, reasonBadge, elapsed, bodyHtml);
}

function rerenderState(): void {
  if (state.kind === "loading") {
    const elapsed = performance.now() - elapsedOrigin;
    renderLoading(state.args);
    startTimer(elapsed);
  } else if (state.kind === "result") {
    renderResult(state.raw);
  } else if (state.kind === "cancelled") {
    renderCard("CANCELLED", "", "", "", state.reason ? `<div class="err-box">${escapeHtml(state.reason)}</div>` : "");
  }
}

root.addEventListener(
  "toggle",
  (event) => {
    const target = event.target as HTMLDetailsElement;
    if (target.id === "card-details") detailsOpen = target.open;
  },
  true,
);

root.addEventListener("click", async (event) => {
  const button = (event.target as HTMLElement).closest("button");
  if (!button) return;

  if (handleDelegatedCopyClick(button)) return;

  if (button.hasAttribute("data-toggle-lang")) {
    toggleLang();
    return;
  }
  if (button.id === "copy-reply") {
    await copyWithFeedback(lastReplyText, t("copyReply"), button);
    return;
  }
  if (button.id === "continue-chat" && lastReplyText && app.getHostCapabilities()?.message) {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: `基于 Muse 的回复继续：\n\n${lastReplyText.slice(0, 2000)}` }],
    } as any);
    return;
  }
  if (button.getAttribute("role") === "tab") {
    activeTabIndex = Number(button.dataset.tabIdx || 0);
    root.querySelectorAll<HTMLButtonElement>('[role="tab"]').forEach((tab, idx) => {
      const selected = idx === activeTabIndex;
      tab.setAttribute("aria-selected", String(selected));
      const panel = document.getElementById(`cpanel-${idx}`);
      if (panel) panel.hidden = !selected;
    });
  }
});

onLangChange(() => rerenderState());

// Register all lifecycle handlers BEFORE app.connect()
app.ontoolinput = ({ arguments: args }) => renderLoading((args || {}) as CallInput);
app.ontoolresult = renderResult;
app.ontoolcancelled = ({ reason }) => {
  state = { kind: "cancelled", reason };
  window.clearInterval(activeTimer);
  renderCard("CANCELLED", "", "", "", reason ? `<div class="err-box">${escapeHtml(reason)}</div>` : "");
};
bindThemeLifecycle(app);

await app.connect();
applyThemeFromContext(app.getHostContext());
