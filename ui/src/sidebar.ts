/**
 * Sidebar (`aux_pane` — "Muse 协同") native MCP App for Antigravity Desktop 2.0.
 * Features: 36px 7-state ParticleOrb, live Antigravity <-> Muse chat feed,
 * inline composer, and prominent Kill Switch / Abort button.
 */

import { App } from "@modelcontextprotocol/ext-apps";
import { onLangChange, t, toggleLang } from "./i18n.js";
import { ICONS } from "./icons.js";
import { ParticleOrb, resolveBridgeOrbPhase, type OrbState } from "./particle-orb.js";
import {
  applyThemeFromContext,
  bindThemeLifecycle,
  type AppSnapshotPayload,
  type BridgeStatus,
  escapeHtml,
  extractStructuredPayload,
  formatDuration,
  FROSTED_BASE_CSS,
  handleDelegatedCopyClick,
  type MuseChatMessage,
  normalizeHistoryList,
  renderChatFeedHtml,
  renderLangButton,
  showToast,
} from "./shared.js";

const SIDEBAR_CSS = `
${FROSTED_BASE_CSS}
html, body { height: 100%; }
body { padding: 8px; display: flex; flex-direction: column; }
#app { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.sb-layout {
  flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 8px;
}
.sb-top { padding: 10px 12px; display: grid; gap: 8px; flex: none; }
.sb-top-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.sb-hero { display: flex; align-items: center; gap: 10px; min-width: 0; }
.sb-orb { width: 36px; height: 36px; flex: none; display: grid; place-items: center; }
.sb-info { flex: 1; min-width: 0; display: grid; gap: 2px; }
.sb-title { font-size: 13px; font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sb-sub { font-size: 11px; color: var(--fg-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sb-pills { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }

.sb-progress {
  display: grid; gap: 4px; padding: 7px 9px; border-radius: 9px;
  background: var(--fg-surface-2); border: 1px solid var(--fg-border);
}
.sb-prog-track { height: 5px; border-radius: 999px; background: var(--fg-bg); overflow: hidden; }
.sb-prog-fill { height: 100%; border-radius: 999px; background: var(--fg-accent); transition: width 240ms ease; }

.sb-chat-card {
  flex: 1; min-height: 180px; display: flex; flex-direction: column; overflow: hidden;
}
.sb-chat-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 8px 12px; border-bottom: 1px solid var(--fg-border);
  font-size: 12px; font-weight: 650; flex: none;
}
.sb-chat-scroll {
  flex: 1; min-height: 0; overflow-y: auto; padding: 10px;
}
.sb-empty {
  padding: 20px 10px; text-align: center; font-size: 12px; color: var(--fg-muted);
}

.sb-composer {
  flex: none; padding: 9px 10px; display: grid; gap: 7px;
}
.sb-textarea {
  width: 100%; resize: vertical; min-height: 48px; max-height: 130px;
  border-radius: 9px; border: 1px solid var(--fg-border);
  background: var(--fg-bg); color: var(--fg-text);
  padding: 7px 9px; font: 12.5px/1.45 var(--fg-sans); outline: none;
}
.sb-textarea:focus { border-color: var(--fg-accent); }
.sb-composer-actions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: space-between; align-items: center; }
`;

const style = document.createElement("style");
style.textContent = SIDEBAR_CSS;
document.head.append(style);

const root = document.getElementById("app") as HTMLDivElement;
const app = new App({ name: "Muse 协同", version: "2.0.0" }, {});

let latestSnapshot: AppSnapshotPayload | null = null;
let orb: ParticleOrb | null = null;
let pollInFlight = false;
let lastChatSig = "";
let lastBannerSig = "";
let composerDraft = "";
let isSending = false;
let cleanMode = true;

function lockBadge(status?: BridgeStatus): { cls: string; text: string } {
  if (status?.killSwitch) return { cls: "pill-err", text: t("statusKill") };
  const lock = String(status?.lockState || "IDLE").toUpperCase();
  if (lock === "FORWARD_BUSY") return { cls: "pill-run", text: t("statusForward") };
  if (lock === "REVERSE_BUSY") return { cls: "pill-info", text: t("statusReverse") };
  if (lock === "ABORTED") return { cls: "pill-err", text: t("statusAborted") };
  return { cls: "pill-ok", text: t("statusIdle") };
}

function mountShell(): void {
  orb?.destroy();
  orb = null;
  lastChatSig = "";
  lastBannerSig = "";

  const canMessageHost = Boolean(app.getHostCapabilities()?.message);

  root.innerHTML = `
    <div class="sb-layout">
      <section class="fg-shell sb-top" id="sb-top-card">
        <div class="sb-top-row">
          <div class="sb-hero">
            <div class="sb-orb"><canvas id="sb-orb-canvas" aria-hidden="true"></canvas></div>
            <div class="sb-info">
              <div class="sb-title" id="sb-title">${escapeHtml(t("orbIdle"))}</div>
              <div class="sb-sub" id="sb-sub">${escapeHtml(t("orbIdleSub"))}</div>
            </div>
          </div>
          <div class="controls">
            <button type="button" class="btn btn-xs" id="sb-new-conv-btn" title="${escapeHtml(t("newConversation"))}">${ICONS.spark}<span>${escapeHtml(t("newConvShort"))}</span></button>
            <button type="button" class="btn btn-danger btn-xs" id="sb-abort-btn">${ICONS.stop}<span>${escapeHtml(t("abortStop"))}</span></button>
            ${renderLangButton()}
          </div>
        </div>
        <div class="sb-pills" id="sb-pills"></div>
        <div id="sb-active-box"></div>
      </section>

      <section class="fg-shell sb-chat-card">
        <header class="sb-chat-head">
          <span>${ICONS.message} ${escapeHtml(t("liveChatTitle"))}</span>
          <div class="controls">
            <button type="button" class="btn btn-subtle btn-xs" id="sb-clean-toggle" aria-pressed="${cleanMode}">${escapeHtml(cleanMode ? `✦ ${t("cleanModeOn")}` : t("cleanModeOff"))}</button>
            <button type="button" class="btn btn-subtle btn-xs" id="sb-refresh-btn">${ICONS.refresh}</button>
          </div>
        </header>
        <div class="sb-chat-scroll" id="sb-chat-scroll">
          <div class="sb-empty">${escapeHtml(t("orbIdleSub"))}</div>
        </div>
      </section>

      <section class="fg-shell sb-composer">
        <textarea class="sb-textarea" id="sb-input" placeholder="${escapeHtml(t("composerPlaceholder"))}">${escapeHtml(composerDraft)}</textarea>
        <div class="sb-composer-actions">
          <div class="controls">
            <button type="button" class="btn btn-primary btn-xs" id="sb-send-muse">${ICONS.send}<span>${escapeHtml(t("sendToMuse"))}</span></button>
            ${
              canMessageHost
                ? `<button type="button" class="btn btn-xs" id="sb-send-desktop">${ICONS.bolt}<span>${escapeHtml(t("runInNewDesktop"))}</span></button>`
                : `<button type="button" class="btn btn-xs" id="sb-send-reverse">${ICONS.bolt}<span>${escapeHtml(t("runReverseLocal"))}</span></button>`
            }
          </div>
          <span class="subtle mono" style="font-size:10.5px;" id="sb-sync-time"></span>
        </div>
      </section>
    </div>
  `;

  const canvas = document.getElementById("sb-orb-canvas") as HTMLCanvasElement | null;
  if (canvas) {
    try {
      orb = new ParticleOrb(canvas, 36, 26);
    } catch {
      orb = null;
    }
  }

  const input = document.getElementById("sb-input") as HTMLTextAreaElement | null;
  input?.addEventListener("input", () => {
    composerDraft = input.value;
  });

  renderSnapshot(true);
}

function renderSnapshot(force = false): void {
  const snap = latestSnapshot;
  const topCard = document.getElementById("sb-top-card");
  const titleEl = document.getElementById("sb-title");
  const subEl = document.getElementById("sb-sub");
  const pillsEl = document.getElementById("sb-pills");
  const activeBox = document.getElementById("sb-active-box");
  const chatScroll = document.getElementById("sb-chat-scroll");
  const syncTime = document.getElementById("sb-sync-time");

  if (!snap) return;

  if (!snap.ok && snap.daemonOffline) {
    orb?.setState("failed");
    topCard?.classList.remove("fg-live-glow");
    if (titleEl) titleEl.textContent = t("daemonOffline");
    if (subEl) subEl.textContent = snap.error || t("daemonOfflineBanner");
    if (pillsEl) {
      pillsEl.innerHTML = `<span class="pill pill-err"><span class="dot"></span>${escapeHtml(t("daemonOffline"))}</span>`;
    }
    if (activeBox) {
      activeBox.innerHTML = `<div class="offline-banner">${escapeHtml(t("daemonOfflineBanner"))}</div>`;
    }
    return;
  }

  const status = snap.status || {};
  const ext = status.extension || {};
  const relay = status.desktopRelay || {};
  const activeFwd = status.activeForwardSession || null;
  const activeRev = status.activeReverseTask || null;
  const isBusy = status.lockState === "FORWARD_BUSY" || status.lockState === "REVERSE_BUSY";

  topCard?.classList.toggle("fg-live-glow", isBusy);

  let phase: OrbState = resolveBridgeOrbPhase(status.lockState, status.activeBackend);
  if (!ext.connected && status.lockState === "IDLE") {
    phase = "connecting";
  }
  orb?.setState(phase);

  if (titleEl) {
    if (status.lockState === "FORWARD_BUSY") {
      const started = activeFwd?.updatedAt || activeFwd?.startedAt;
      const elapsed = started ? formatDuration(Date.now() - Date.parse(started)) : "…";
      titleEl.textContent = t("orbForward", { time: elapsed });
    } else if (status.lockState === "REVERSE_BUSY") {
      const started = activeRev?.startedAt;
      const elapsed = started ? formatDuration(Date.now() - Date.parse(started)) : "…";
      titleEl.textContent = t("orbReverse", { time: elapsed });
    } else if (status.lockState === "ABORTED" || status.killSwitch) {
      titleEl.textContent = t("orbFailed");
    } else {
      titleEl.textContent = t("orbIdle");
    }
  }

  if (subEl) {
    const sideName = ext.sideChatName || status.config?.boundSideChat || "AGY-Bridge";
    subEl.textContent = ext.connected
      ? `${ext.sideChatMatched ? t("sideChatMatched", { name: sideName }) : t("sideChatMismatch")} · ${status.activeBackend || "agy-cli"}`
      : t("extDisconnected");
  }

  const lb = lockBadge(status);
  const bannerSig = JSON.stringify([
    lb.text,
    ext.connected,
    ext.sideChatMatched,
    relay.connected,
    activeFwd?.sessionId,
    activeFwd?.round,
    activeFwd?.maxRounds,
    activeRev?.taskId,
    activeRev?.lastProgress,
  ]);

  if (force || bannerSig !== lastBannerSig) {
    lastBannerSig = bannerSig;
    if (pillsEl) {
      pillsEl.innerHTML = `
        <span class="pill ${lb.cls}"><span class="dot ${isBusy ? "dot-pulse" : ""}"></span>${escapeHtml(lb.text)}</span>
        <span class="pill ${ext.connected ? "pill-ok" : "pill-err"}"><span class="dot"></span>${escapeHtml(ext.connected ? t("extConnected") : t("extDisconnected"))}</span>
        <span class="pill ${relay.connected ? "pill-ok" : ""}"><span class="dot"></span>${escapeHtml(relay.connected ? t("relayConnected") : t("relayDisconnected"))}</span>
      `;
    }

    if (activeBox) {
      if (activeFwd) {
        const round = Number(activeFwd.round || 0);
        const maxR = Math.max(1, Number(activeFwd.maxRounds || 5));
        const pct = Math.min(100, Math.round((round / maxR) * 100));
        activeBox.innerHTML = `<div class="sb-progress">
          <div class="sb-top-row" style="font-size:11px;">
            <span class="mono">${escapeHtml(activeFwd.sessionId || "")}</span>
            <span class="mono">R${round}/${maxR}</span>
          </div>
          <div class="sb-prog-track"><div class="sb-prog-fill" style="width:${pct}%"></div></div>
        </div>`;
      } else if (activeRev) {
        activeBox.innerHTML = `<div class="sb-progress">
          <div class="sb-top-row" style="font-size:11px;">
            <span class="mono">${escapeHtml(activeRev.taskId || "")}</span>
            <span class="mono">${escapeHtml(activeRev.mode || "accept-edits")}</span>
          </div>
          <div class="sb-sub">${escapeHtml(activeRev.lastProgress || activeRev.prompt || "")}</div>
        </div>`;
      } else {
        activeBox.innerHTML = "";
      }
    }
  }

  const messages: MuseChatMessage[] = normalizeHistoryList(snap.history);
  const chatSig = `${cleanMode ? 1 : 0}|` + JSON.stringify(
    messages.map((m) => [m.id || m.messageId, m.role, m.content || m.text, m.ts || m.timestamp]),
  );

  if (chatScroll && (force || chatSig !== lastChatSig)) {
    const wasAtBottom =
      chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 48;
    const isFirstPaint = lastChatSig === "";
    lastChatSig = chatSig;

    if (messages.length === 0) {
      const boundName = status.config?.boundSideChat || "AGY-Bridge";
      chatScroll.innerHTML = `<div class="sb-empty">${escapeHtml(t("liveChatEmpty", { name: boundName }))}</div>`;
    } else {
      chatScroll.innerHTML = renderChatFeedHtml(messages, { cleanMode });
      if (isFirstPaint || wasAtBottom) {
        chatScroll.scrollTop = chatScroll.scrollHeight;
      }
    }
  }

  if (syncTime) {
    syncTime.textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  }
}

async function pollSnapshot(force = false): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const res = await app.callServerTool({ name: "muse_app_snapshot", arguments: {} });
    const data = extractStructuredPayload<AppSnapshotPayload>(res);
    if (data) {
      latestSnapshot = data;
      renderSnapshot(force);
    }
  } catch {
    // Ignore transient poll errors
  } finally {
    pollInFlight = false;
  }
}

async function sendToMuse(): Promise<void> {
  const prompt = composerDraft.trim();
  if (!prompt || isSending) return;
  const btn = document.getElementById("sb-send-muse") as HTMLButtonElement | null;
  const input = document.getElementById("sb-input") as HTMLTextAreaElement | null;
  isSending = true;
  if (btn) btn.disabled = true;
  try {
    const res = await app.callServerTool({
      name: "muse_app_send",
      arguments: { prompt, waitForReply: false },
    });
    const payload = extractStructuredPayload<{ ok?: boolean; error?: string }>(res);
    if (res.isError || payload?.ok === false) {
      showToast(payload?.error || "Send failed", true);
      return;
    }
    composerDraft = "";
    if (input) input.value = "";
    showToast(t("sentToMuseToast"));
    await pollSnapshot(true);
  } catch (err: any) {
    showToast(err?.message || "Send failed", true);
  } finally {
    isSending = false;
    if (btn) btn.disabled = false;
  }
}

async function runInNewDesktopChat(): Promise<void> {
  const prompt = composerDraft.trim();
  if (!prompt || isSending) return;
  if (!app.getHostCapabilities()?.message) return;
  isSending = true;
  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: prompt }],
      _meta: { "com.google.antigravity/message": { target: "new" } },
    } as any);
    composerDraft = "";
    const input = document.getElementById("sb-input") as HTMLTextAreaElement | null;
    if (input) input.value = "";
    showToast(t("dispatchedToast"));
  } catch (err: any) {
    showToast(err?.message || "sendMessage failed", true);
  } finally {
    isSending = false;
  }
}

async function runReverseLocal(): Promise<void> {
  const prompt = composerDraft.trim();
  if (!prompt || isSending) return;
  isSending = true;
  try {
    const res = await app.callServerTool({
      name: "muse_app_reverse",
      arguments: { prompt },
    });
    const payload = extractStructuredPayload<{ ok?: boolean; error?: string }>(res);
    if (res.isError || payload?.ok === false) {
      showToast(payload?.error || "Dispatch failed", true);
      return;
    }
    composerDraft = "";
    const input = document.getElementById("sb-input") as HTMLTextAreaElement | null;
    if (input) input.value = "";
    showToast(t("dispatchedToast"));
    await pollSnapshot(true);
  } catch (err: any) {
    showToast(err?.message || "Dispatch failed", true);
  } finally {
    isSending = false;
  }
}

root.addEventListener("click", async (event) => {
  const button = (event.target as HTMLElement).closest("button");
  if (!button) return;

  if (handleDelegatedCopyClick(button)) return;

  if (button.hasAttribute("data-toggle-lang")) {
    toggleLang();
    return;
  }
  if (button.id === "sb-refresh-btn") {
    await pollSnapshot(true);
    return;
  }
  if (button.id === "sb-clean-toggle") {
    cleanMode = !cleanMode;
    button.setAttribute("aria-pressed", String(cleanMode));
    button.textContent = cleanMode ? `✦ ${t("cleanModeOn")}` : t("cleanModeOff");
    renderSnapshot(true);
    return;
  }
  if (button.id === "sb-new-conv-btn") {
    button.disabled = true;
    try {
      const res = await app.callServerTool({ name: "muse_app_control", arguments: { action: "new_conversation" } });
      const payload = extractStructuredPayload<{ message?: string }>(res);
      showToast(payload?.message || t("newConversationToast"));
      await pollSnapshot(true);
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (button.id === "sb-abort-btn") {
    button.disabled = true;
    try {
      await app.callServerTool({ name: "muse_app_control", arguments: { action: "abort" } });
      showToast(t("abortedToast"));
      await pollSnapshot(true);
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (button.id === "sb-send-muse") {
    await sendToMuse();
    return;
  }
  if (button.id === "sb-send-desktop") {
    await runInNewDesktopChat();
    return;
  }
  if (button.id === "sb-send-reverse") {
    await runReverseLocal();
  }
});

onLangChange(() => mountShell());

window.setInterval(() => {
  if (!document.hidden) void pollSnapshot();
}, 2000);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void pollSnapshot();
});

// Register all host handlers BEFORE app.connect() per SEP-1865 lifecycle
app.ontoolinput = () => {
  orb?.setState("connecting");
};

app.ontoolresult = (result) => {
  const data = extractStructuredPayload<AppSnapshotPayload>(result);
  if (data) {
    latestSnapshot = data;
    renderSnapshot(true);
  }
};

app.ontoolcancelled = () => {
  orb?.setState("failed");
};

bindThemeLifecycle(app, () => orb?.redraw());

mountShell();
await app.connect();
applyThemeFromContext(app.getHostContext());
// Re-mount once hostCapabilities (e.g. message capability) are known after connect
mountShell();
orb?.redraw();
void pollSnapshot(true);
