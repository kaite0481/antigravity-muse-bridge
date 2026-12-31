/**
 * Global Dashboard (`dashboard.html` — "Muse 协同大盘") native MCP App.
 * Frosted Graphite Bento layout with 4 tabs:
 * 1. Overview (4 KPIs, 40px ParticleOrb Hero, 7-day chart, 4-node health)
 * 2. Live Chat (Full-height Antigravity <-> Meta Muse split chat + composer + prompt templates)
 * 3. Timeline & Logs (Unified forward/reverse timeline + audit logs)
 * 4. Controls & Config (Kill Switch / Abort / Reset, DOM Calibration, Safety & Backend Config)
 */

import { App } from "@modelcontextprotocol/ext-apps";
import { onLangChange, t, toggleLang } from "./i18n.js";
import { ICONS } from "./icons.js";
import { renderLightMarkdown } from "./markdown.js";
import { ParticleOrb, resolveBridgeOrbPhase, type OrbState } from "./particle-orb.js";
import {
  applyThemeFromContext,
  bindThemeLifecycle,
  type AppSnapshotPayload,
  type BridgeConfig,
  type BridgeStatus,
  copyWithFeedback,
  escapeHtml,
  extractStructuredPayload,
  formatClockTime,
  formatDuration,
  FROSTED_BASE_CSS,
  handleDelegatedCopyClick,
  type LogEntry,
  normalizeHistoryList,
  renderChatFeedHtml,
  renderLangButton,
  showToast,
  type TelemetryDaily7d,
  type TelemetryTimelineItem,
  triggerButtonSpin,
  type UpdateState,
} from "./shared.js";

const DASHBOARD_CSS = `
${FROSTED_BASE_CSS}
body { padding: clamp(10px, 2vw, 18px); }
.dash-wrap { container-type: inline-size; max-width: 1140px; margin: 0 auto; display: grid; gap: 12px; }
.dash-wrap h1, .dash-wrap h2, .dash-wrap h3, .dash-wrap p { margin: 0; }

.topbar-inner { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 12px 15px; }
.brand { display: flex; align-items: center; gap: 9px; }
.brand h1 { font-size: 15.5px; font-weight: 700; letter-spacing: -0.01em; }
.topbar-tabs { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 15px; border-top: 1px solid var(--fg-border); overflow-x: auto; }
.nav-tabs { display: flex; gap: 18px; white-space: nowrap; }
.nav-tab {
  position: relative; display: inline-flex; align-items: center; gap: 6px;
  padding: 9px 2px; border: 0; background: transparent;
  color: var(--fg-muted); font: 550 12.5px/1.2 var(--fg-sans); cursor: pointer;
}
.nav-tab:hover { color: var(--fg-text); }
.nav-tab[aria-selected="true"] { color: var(--fg-text); font-weight: 650; }
.nav-tab[aria-selected="true"]::after {
  content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px;
  border-radius: 2px; background: var(--fg-accent);
}

.tab-panel { display: grid; gap: 12px; min-width: 0; }
.tab-panel[hidden] { display: none !important; }

.section { display: grid; gap: 11px; padding: 14px 15px; }
.section-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
.section-title { display: inline-flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 650; }

.kpi-grid { display: grid; gap: 10px; grid-template-columns: repeat(4, minmax(0, 1fr)); }
.kpi-card { display: grid; align-content: start; gap: 4px; padding: 13px 14px; }
.kpi-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.kpi-card h2 { color: var(--fg-muted); font-size: 11.5px; font-weight: 600; }
.kpi-icon { color: var(--fg-muted); opacity: 0.55; }
.kpi-value { font: 700 20px/1.2 var(--fg-mono); overflow-wrap: anywhere; padding-top: 2px; }
.kpi-foot { font-size: 11.5px; color: var(--fg-subtle); }

.bento { display: grid; gap: 12px; grid-template-columns: minmax(0, 7fr) minmax(0, 5fr); align-items: stretch; }
.bento-col { display: grid; gap: 12px; min-width: 0; align-content: start; }

.orb-hero { display: grid; gap: 10px; padding: 14px 15px; }
.orb-hero-top { display: flex; align-items: center; gap: 12px; }
.orb-canvas-wrap { width: 42px; height: 42px; flex: none; display: grid; place-items: center; }
.orb-info { flex: 1; min-width: 0; display: grid; gap: 3px; }
.orb-title { font-size: 14px; font-weight: 650; }
.orb-sub { font-size: 11.5px; color: var(--fg-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.chart-stage { position: relative; display: flex; flex-direction: column; padding: 14px 0 2px; min-height: 168px; }
.chart-bars { flex: 1; display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px; align-items: end; }
.chart-col { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 5px; height: 100%; }
.chart-val { font-size: 11px; color: var(--fg-subtle); }
.chart-bar-wrap { width: 100%; flex: 1; min-height: 100px; display: flex; align-items: flex-end; justify-content: center; gap: 3px; }
.chart-bar-fwd, .chart-bar-rev {
  width: 12px; border-radius: 5px 5px 2px 2px; transition: height 240ms ease;
}
.chart-bar-fwd { background: var(--fg-bar-1); }
.chart-bar-rev { background: var(--fg-bar-2); }
.chart-day { font-size: 11px; color: var(--fg-subtle); }
.chart-tooltip {
  position: absolute; bottom: calc(100% + 4px); left: 50%; transform: translateX(-50%);
  opacity: 0; pointer-events: none; z-index: 20; white-space: nowrap;
  padding: 5px 9px; border-radius: 8px; font-size: 11px;
  background: var(--fg-surface); border: 1px solid var(--fg-border-strong); box-shadow: var(--fg-shadow);
}
.chart-col:hover .chart-tooltip { opacity: 1; }

.health-grid { display: grid; gap: 8px; }
.health-node {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 9px 11px; border-radius: var(--fg-radius-sm);
  border: 1px solid var(--fg-border); background: var(--fg-surface-2); font-size: 12px;
}

/* Live Chat Tab */
.chat-split { display: grid; gap: 12px; grid-template-columns: minmax(0, 7fr) minmax(0, 5fr); align-items: start; }
.chat-panel { display: flex; flex-direction: column; height: 560px; overflow: hidden; }
.chat-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 12px; }
.chat-compose { padding: 10px 12px; border-top: 1px solid var(--fg-border); display: grid; gap: 8px; background: var(--fg-surface-soft); }
.chat-compose textarea, .field-input, .field-select, .field-textarea {
  width: 100%; border-radius: 9px; border: 1px solid var(--fg-border);
  background: var(--fg-bg); color: var(--fg-text); padding: 7px 10px;
  font: 12.5px/1.45 var(--fg-sans); outline: none;
}
.chat-compose textarea:focus, .field-input:focus, .field-select:focus, .field-textarea:focus {
  border-color: var(--fg-accent);
}

/* Timeline & Logs */
.filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.filters input { flex: 1 1 180px; }
.tl-list, .logs-list { display: grid; gap: 8px; }
.tl-row {
  padding: 10px 12px; border-radius: var(--fg-radius-sm);
  border: 1px solid var(--fg-border); background: var(--fg-surface-2);
}
.tl-row summary { cursor: pointer; list-style: none; }
.tl-row summary::-webkit-details-marker { display: none; }
.tl-body { margin-top: 9px; padding-top: 9px; border-top: 1px solid var(--fg-border); display: grid; gap: 8px; }

.log-item {
  display: grid; grid-template-columns: 72px 74px 1fr; gap: 8px;
  padding: 6px 9px; border-radius: 8px; border: 1px solid var(--fg-border);
  background: var(--fg-surface-2); font-size: 11.5px; font-family: var(--fg-mono);
}
.log-err { border-color: color-mix(in srgb, var(--fg-err) 35%, var(--fg-border)); color: var(--fg-err); }

/* Controls & Config */
.ctrl-grid { display: grid; gap: 12px; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
.form-grid { display: grid; gap: 10px; }
.form-row-2 { display: grid; gap: 10px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.field-label { display: grid; gap: 4px; font-size: 11.5px; color: var(--fg-muted); font-weight: 600; }
.check-row { display: flex; align-items: center; gap: 7px; font-size: 12px; color: var(--fg-text); cursor: pointer; }
.pre-scroll { max-height: 240px; overflow: auto; }
.dom-collapsible { align-self: start; }
.dom-collapsible > summary {
  list-style: none; cursor: pointer; user-select: none;
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.dom-collapsible > summary::-webkit-details-marker { display: none; }
.dom-chevron { color: var(--fg-muted); font-size: 12px; transition: transform 160ms ease; display: inline-block; }
.dom-collapsible[open] .dom-chevron { transform: rotate(90deg); }
.dom-body { display: grid; gap: 10px; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--fg-border); }
.dom-hint { margin: 0; font-size: 11.5px; color: var(--fg-muted); line-height: 1.45; }

/* Auto-update pill & native <dialog> modal */
.upd-btn { gap: 6px; font-weight: 560; }
.upd-btn-available {
  border-color: color-mix(in srgb, var(--fg-accent) 46%, var(--fg-border));
  background: color-mix(in srgb, var(--fg-accent) 13%, var(--fg-surface));
  color: var(--fg-accent);
  font-weight: 640;
}
.upd-btn-available:hover {
  background: color-mix(in srgb, var(--fg-accent) 20%, var(--fg-surface));
}
.upd-btn-busy {
  border-color: color-mix(in srgb, var(--fg-ok) 40%, var(--fg-border));
  color: var(--fg-ok);
}
dialog.upd-dialog {
  padding: 0;
  border: 1px solid var(--fg-border-strong);
  border-radius: 16px;
  background: var(--fg-surface);
  color: var(--fg-text);
  box-shadow: 0 22px 60px rgba(0, 0, 0, 0.28);
  width: min(540px, calc(100vw - 28px));
  max-height: min(82vh, 640px);
  margin: auto;
  overflow: hidden;
}
dialog.upd-dialog[open] {
  display: flex;
  flex-direction: column;
}
dialog.upd-dialog:modal {
  overscroll-behavior: contain;
}
dialog.upd-dialog::backdrop {
  background: rgba(12, 14, 20, 0.45);
  backdrop-filter: blur(4px);
  overflow: hidden;
  overscroll-behavior: contain;
}
.upd-dlg-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 14px 16px; border-bottom: 1px solid var(--fg-border);
}
.upd-dlg-head h1 { font-size: 15px; font-weight: 700; display: inline-flex; align-items: center; gap: 7px; margin: 0; }
.upd-dlg-body {
  padding: 14px 16px; display: grid; gap: 11px; overflow-y: auto; flex: 1; min-height: 0;
}
.upd-meta-row { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; font-size: 12px; }
.upd-notes {
  border: 1px solid var(--fg-border); border-radius: 10px; background: var(--fg-surface-2);
  padding: 11px 13px; max-height: 220px; overflow-y: auto; font-size: 12.5px; line-height: 1.55;
}
.upd-progress-wrap { display: grid; gap: 6px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--fg-border); background: var(--fg-surface-2); }
.upd-progress-track { height: 7px; border-radius: 999px; background: color-mix(in srgb, var(--fg-muted) 18%, transparent); overflow: hidden; }
.upd-progress-bar { height: 100%; border-radius: 999px; background: var(--fg-accent); transition: width 220ms ease; }
.upd-sha-note { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--fg-muted); }
.upd-dlg-foot {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px;
  padding: 12px 16px; border-top: 1px solid var(--fg-border); background: var(--fg-surface-soft);
}

@container (max-width: 760px) {
  .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .bento, .chat-split, .ctrl-grid, .form-row-2 { grid-template-columns: 1fr; }
}
`;

const style = document.createElement("style");
style.textContent = DASHBOARD_CSS;
document.head.append(style);

const root = document.getElementById("app") as HTMLDivElement;
const app = new App({ name: "Muse 协同大盘", version: "3.3.2" }, {});

type TabId = "overview" | "chat" | "timeline" | "controls";
type TimelineFilter = "all" | "forward" | "reverse" | "error";

let activeTab: TabId = "overview";
let autoRefresh = true;
let snapshot: AppSnapshotPayload | null = null;
let logs: LogEntry[] = [];
let timelineFilter: TimelineFilter = "all";
let searchQuery = "";
let pollInFlight = false;
let logsInFlight = false;
let orb: ParticleOrb | null = null;
let composerDraft = "";
let domSnapshotResult: { snapshot?: unknown; suggestedSelectors?: Record<string, string> } | null = null;
let lastChatSig = "";
let configFormInitialized = false;
let selectorsFormInitialized = false;
let domDetailsOpen = false;
let cleanMode = true;
let updateCheckInFlight = false;
let updateApplyInFlight = false;
let updateRestartAntigravity = true;
let upgradingToVersion: string | null = null;
let lastNotifiedUpdateVersion = "";

const SILVIA_PROMPT_TEMPLATE = `【系统协作协议：本机 Antigravity 远程代理】
你现在连接着我 Windows 电脑上的 Antigravity Bridge（仅在当前 AGY-Bridge 旁聊生效）。
当我在手机或网页端用自然语言让你“检查电脑项目 / 改代码 / 跑测试 / 看文件”时，请不要编造本机结果，而是输出一个标准封闭的 \`agy-cmd\` JSON 代码块来唤醒本机 Antigravity：

\`\`\`agy-cmd
{
  "action": "run",
  "prompt": "具体清晰地描述要让电脑上 Antigravity 执行的任务",
  "mode": "auto"
}
\`\`\`

规则：
1. 每次只输出一个封闭的 \`\`\`agy-cmd\`\`\` 代码块，并等待系统自动回传 [AGY-STATUS] 与 [AGY-RESULT] 后再向我汇报。
2. 如果我发的消息本身以 /agy 开头，说明本地桥接已直接接管，你无需再重复输出 agy-cmd。
3. 严禁将 [AGY-TASK、[AGY-STATUS、[AGY-RESULT、[AGY-ERR 开头的消息再次转成 agy-cmd。`;

const SLASH_CHEATSHEET = `/agy <任务描述>   （支持 /agy计算1+1 免空格）
/agy cwd="C:\\Users\\<YourUser>\\Downloads" mode=auto <任务>
/agy new <开启全新 Antigravity 对话执行>
/agy status   |   /agy stop   |   /agy reset   |   /agy help`;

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
  configFormInitialized = false;
  selectorsFormInitialized = false;

  const tabs: { id: TabId; icon: string; label: string }[] = [
    { id: "overview", icon: ICONS.overview, label: t("tabOverview") },
    { id: "chat", icon: ICONS.message, label: t("tabChat") },
    { id: "timeline", icon: ICONS.history, label: t("tabTimeline") },
    { id: "controls", icon: ICONS.sliders, label: t("tabControls") },
  ];

  const canMessageHost = Boolean(app.getHostCapabilities()?.message);

  root.innerHTML = `
    <div class="dash-wrap">
      <header class="fg-shell">
        <div class="topbar-inner">
          <div class="brand">
            ${ICONS.bridgeMark}
            <h1>${escapeHtml(t("appTitle"))}</h1>
            <span class="pill" id="dash-lock-pill">${escapeHtml(t("statusIdle"))}</span>
            <span class="pill" id="dash-backend-pill">agy-cli</span>
          </div>
          <div class="controls">
            <button type="button" class="btn btn-subtle upd-btn" id="dash-update-btn" title="${escapeHtml(t("updateRecheck"))}">
              ${ICONS.upgrade}<span>v—</span>
            </button>
            <button type="button" class="btn btn-subtle" id="dash-auto-btn" aria-pressed="${autoRefresh}">
              <span class="dot ${autoRefresh ? "dot-pulse" : ""}" style="color:${autoRefresh ? "var(--fg-ok)" : "var(--fg-subtle)"}"></span>
              <span>${escapeHtml(autoRefresh ? t("autoOn") : t("autoOff"))}</span>
            </button>
            <button type="button" class="btn" id="dash-refresh-btn">${ICONS.refresh}<span>${escapeHtml(t("refresh"))}</span></button>
            <button type="button" class="btn btn-danger" id="dash-kill-btn">${ICONS.stop}<span>${escapeHtml(t("abortStop"))}</span></button>
            ${renderLangButton()}
          </div>
        </div>
        <div class="topbar-tabs">
          <div class="nav-tabs" role="tablist">
            ${tabs
              .map(
                (tab) => `<button type="button" class="nav-tab" role="tab" data-nav-tab="${tab.id}" aria-selected="${activeTab === tab.id}">${tab.icon}<span>${escapeHtml(tab.label)}</span></button>`,
              )
              .join("")}
          </div>
        </div>
      </header>

      <div id="dash-offline-box"></div>

      <!-- TAB 1: OVERVIEW -->
      <section class="tab-panel" id="panel-overview" ${activeTab !== "overview" ? "hidden" : ""}>
        <div class="kpi-grid" id="ov-kpis"></div>
        <div class="bento">
          <div class="bento-col">
            <article class="fg-shell orb-hero" id="ov-orb-card">
              <div class="orb-hero-top">
                <div class="orb-canvas-wrap"><canvas id="dash-orb-canvas" aria-hidden="true"></canvas></div>
                <div class="orb-info">
                  <div class="orb-title" id="ov-orb-title">${escapeHtml(t("orbIdle"))}</div>
                  <div class="orb-sub" id="ov-orb-sub">${escapeHtml(t("orbIdleSub"))}</div>
                </div>
              </div>
              <div id="ov-orb-detail"></div>
            </article>
            <article class="fg-shell section">
              <div class="section-head">
                <span class="section-title">${ICONS.chart}<span>${escapeHtml(t("chartTitle"))}</span></span>
                <div class="controls" style="font-size:11px;">
                  <span class="pill" style="color:var(--fg-bar-1)">${escapeHtml(t("chartLegendFwd"))}</span>
                  <span class="pill" style="color:var(--fg-bar-2)">${escapeHtml(t("chartLegendRev"))}</span>
                </div>
              </div>
              <div id="ov-chart"></div>
            </article>
          </div>
          <div class="bento-col">
            <article class="fg-shell section">
              <div class="section-head">
                <span class="section-title">${ICONS.shield}<span>${escapeHtml(t("healthTitle"))}</span></span>
              </div>
              <div class="health-grid" id="ov-health"></div>
            </article>
          </div>
        </div>
      </section>

      <!-- TAB 2: LIVE CHAT -->
      <section class="tab-panel" id="panel-chat" ${activeTab !== "chat" ? "hidden" : ""}>
        <div class="chat-split">
          <article class="fg-shell chat-panel">
            <header class="section-head" style="padding:11px 14px;border-bottom:1px solid var(--fg-border);">
              <span class="section-title">${ICONS.message}<span>${escapeHtml(t("liveChatTitle"))}</span></span>
              <div class="controls">
                <button type="button" class="btn btn-subtle btn-xs" id="dash-clean-toggle" aria-pressed="${cleanMode}">${escapeHtml(cleanMode ? `✦ ${t("cleanModeOn")}` : t("cleanModeOff"))}</button>
                <button type="button" class="btn btn-subtle btn-xs" id="chat-refresh-btn">${ICONS.refresh}</button>
              </div>
            </header>
            <div class="chat-scroll" id="dash-chat-scroll"></div>
            <div class="chat-compose">
              <textarea id="dash-composer" rows="2" placeholder="${escapeHtml(t("composerPlaceholder"))}">${escapeHtml(composerDraft)}</textarea>
              <div class="controls" style="justify-content:space-between;">
                <div class="controls">
                  <button type="button" class="btn btn-primary" id="dash-send-muse">${ICONS.send}<span>${escapeHtml(t("sendToMuse"))}</span></button>
                  <button type="button" class="btn" id="dash-send-reverse">${ICONS.bolt}<span>${escapeHtml(t("runReverseLocal"))}</span></button>
                  ${canMessageHost ? `<button type="button" class="btn" id="dash-send-desktop">${escapeHtml(t("runInNewDesktop"))}</button>` : ""}
                </div>
              </div>
            </div>
          </article>

          <div class="bento-col">
            <article class="fg-shell section">
              <div class="section-head">
                <span class="section-title">${ICONS.bolt}<span>${escapeHtml(t("activeSessionTitle"))}</span></span>
              </div>
              <div id="chat-active-session"></div>
            </article>
            <article class="fg-shell section">
              <div class="section-head">
                <span class="section-title">${ICONS.copy}<span>${escapeHtml(t("slashTitle"))}</span></span>
                <button type="button" class="btn btn-xs" id="copy-slash-btn">${ICONS.copy}<span>${escapeHtml(t("copyTemplate"))}</span></button>
              </div>
              <pre class="detail-pre">${escapeHtml(SLASH_CHEATSHEET)}</pre>
            </article>
            <article class="fg-shell section">
              <div class="section-head">
                <span class="section-title">${ICONS.spark}<span>${escapeHtml(t("templateTitle"))}</span></span>
                <button type="button" class="btn btn-xs" id="copy-silvia-btn">${ICONS.copy}<span>${escapeHtml(t("copyTemplate"))}</span></button>
              </div>
              <pre class="detail-pre pre-scroll">${escapeHtml(SILVIA_PROMPT_TEMPLATE)}</pre>
            </article>
          </div>
        </div>
      </section>

      <!-- TAB 3: TIMELINE & LOGS -->
      <section class="tab-panel" id="panel-timeline" ${activeTab !== "timeline" ? "hidden" : ""}>
        <article class="fg-shell section">
          <div class="section-head">
            <span class="section-title">${ICONS.history}<span>${escapeHtml(t("timelineTitle"))}</span></span>
            <div class="segmented" role="group">
              ${(["all", "forward", "reverse", "error"] as TimelineFilter[])
                .map((f) => {
                  const labelKey =
                    f === "all" ? "filterAll" : f === "forward" ? "filterForward" : f === "reverse" ? "filterReverse" : "filterError";
                  return `<button type="button" class="seg-btn" data-tl-filter="${f}" aria-selected="${timelineFilter === f}">${escapeHtml(t(labelKey))}</button>`;
                })
                .join("")}
            </div>
          </div>
          <div class="filters">
            <input type="search" id="tl-search" value="${escapeHtml(searchQuery)}" placeholder="${escapeHtml(t("searchPlaceholder"))}" />
          </div>
          <div class="tl-list" id="tl-list"></div>
        </article>

        <article class="fg-shell section">
          <div class="section-head">
            <span class="section-title">${ICONS.terminal}<span>${escapeHtml(t("logsTitle"))}</span></span>
            <button type="button" class="btn btn-xs" id="logs-refresh-btn">${ICONS.refresh}<span>${escapeHtml(t("refresh"))}</span></button>
          </div>
          <div class="logs-list" id="logs-list"></div>
        </article>
      </section>

      <!-- TAB 4: CONTROLS & CONFIG -->
      <section class="tab-panel" id="panel-controls" ${activeTab !== "controls" ? "hidden" : ""}>
        <article class="fg-shell section">
          <div class="section-head">
            <span class="section-title">${ICONS.stop}<span>紧急控制与会话管理 (Emergency & Session Controls)</span></span>
            <div class="controls">
              <button type="button" class="btn btn-primary" id="ctrl-new-conv">${ICONS.spark}<span>${escapeHtml(t("newConversation"))}</span></button>
              <button type="button" class="btn" id="ctrl-clear-ctx">${ICONS.refresh}<span>${escapeHtml(t("clearContext"))}</span></button>
              <button type="button" class="btn btn-danger-solid" id="ctrl-kill-on">${escapeHtml(t("killSwitchOn"))}</button>
              <button type="button" class="btn" id="ctrl-kill-off">${escapeHtml(t("killSwitchOff"))}</button>
              <button type="button" class="btn btn-danger" id="ctrl-abort">${escapeHtml(t("abortTask"))}</button>
              <button type="button" class="btn" id="ctrl-reset">${escapeHtml(t("resetLock"))}</button>
            </div>
          </div>
        </article>

        <div class="ctrl-grid">
          <article class="fg-shell section">
            <div class="section-head">
              <span class="section-title">${ICONS.sliders}<span>${escapeHtml(t("configTitle"))}</span></span>
              <button type="button" class="btn btn-primary btn-xs" id="cfg-save-btn">${escapeHtml(t("configSave"))}</button>
            </div>
            <div class="form-grid">
              <div class="form-row-2">
                <label class="field-label">${escapeHtml(t("cfgBoundSideChat"))}<input class="field-input" id="dcfg-boundSideChat" /></label>
                <label class="field-label">${escapeHtml(t("cfgMaxRounds"))}<input class="field-input mono" type="number" min="1" max="50" id="dcfg-maxRounds" /></label>
              </div>
              <div class="form-row-2">
                <label class="field-label">${escapeHtml(t("cfgBackend"))}
                  <select class="field-select" id="dcfg-executorBackend">
                    <option value="auto">auto (Desktop Relay 优先)</option>
                    <option value="desktop">desktop (仅 Desktop Relay)</option>
                    <option value="agy-cli">agy-cli (仅 agy.exe CLI)</option>
                  </select>
                </label>
                <label class="field-label">${escapeHtml(t("cfgAgyMode"))}
                  <select class="field-select" id="dcfg-agyMode">
                    <option value="plan">plan</option>
                    <option value="accept-edits">accept-edits</option>
                    <option value="auto">auto</option>
                  </select>
                </label>
              </div>
              <label class="check-row"><input type="checkbox" id="dcfg-strictSideChat" /><span>${escapeHtml(t("cfgStrictSideChat"))}</span></label>
              <label class="check-row"><input type="checkbox" id="dcfg-allowMuseModeOverride" /><span>${escapeHtml(t("cfgAllowMuseModeOverride"))}</span></label>
              <label class="check-row"><input type="checkbox" id="dcfg-silentStatusPush" /><span>${escapeHtml(t("cfgSilentStatusPush"))}</span></label>
              <label class="check-row"><input type="checkbox" id="dcfg-cleanChatMode" /><span>${escapeHtml(t("cfgCleanChatMode"))}</span></label>
              <label class="check-row"><input type="checkbox" id="dcfg-autoCheckUpdates" /><span>${escapeHtml(t("cfgAutoCheckUpdates"))}</span></label>
              <label class="field-label">${escapeHtml(t("cfgDefaultCwd"))}<input class="field-input mono" id="dcfg-defaultCwd" placeholder="D:\\Projects\\my-app" /></label>
              <label class="field-label">${escapeHtml(t("cfgAllowedWorkspaces"))}<textarea class="field-textarea mono" rows="3" id="dcfg-allowedWorkspaces"></textarea></label>
            </div>
          </article>

          <details class="fg-shell section dom-collapsible" id="dom-details" ${domDetailsOpen ? "open" : ""}>
            <summary>
              <span class="section-title">${ICONS.target}<span>${escapeHtml(t("domTitle"))}</span><span class="pill">${escapeHtml(t("domAdvancedBadge"))}</span></span>
              <span class="dom-chevron" aria-hidden="true">▸</span>
            </summary>
            <div class="dom-body">
              <p class="dom-hint">${escapeHtml(t("domAdvancedHint"))}</p>
              <div class="controls">
                <button type="button" class="btn btn-primary btn-xs" id="dom-inspect-btn">${escapeHtml(t("domInspect"))}</button>
                <button type="button" class="btn btn-xs" id="dom-picker-btn">${escapeHtml(t("domPicker"))}</button>
              </div>
              <div class="form-grid" id="dom-form">
                <div class="form-row-2">
                  <label class="field-label">input<input class="field-input mono" id="dsel-input" /></label>
                  <label class="field-label">sendButton<input class="field-input mono" id="dsel-sendButton" /></label>
                  <label class="field-label">messageList<input class="field-input mono" id="dsel-messageList" /></label>
                  <label class="field-label">messageItem<input class="field-input mono" id="dsel-messageItem" /></label>
                  <label class="field-label">stopButton<input class="field-input mono" id="dsel-stopButton" /></label>
                  <label class="field-label">sideChatTitle<input class="field-input mono" id="dsel-sideChatTitle" /></label>
                </div>
                <div class="controls">
                  <button type="button" class="btn btn-primary" id="dom-save-btn">${escapeHtml(t("domSave"))}</button>
                  <button type="button" class="btn" id="dom-apply-btn" hidden>${escapeHtml(t("domApplySuggested"))}</button>
                </div>
                <div class="field-label">${escapeHtml(t("domSnapshotLabel"))}</div>
                <pre class="detail-pre pre-scroll" id="dom-snap-pre">${escapeHtml(t("domNoSnapshot"))}</pre>
              </div>
            </div>
          </details>
        </div>
      </section>

      <dialog id="dash-update-dialog" class="upd-dialog" closedby="any" aria-labelledby="upd-dlg-title">
        <div class="upd-dlg-head">
          <h1 id="upd-dlg-title">${ICONS.upgrade}<span>${escapeHtml(t("updateModalTitleLatest", { ver: "—" }))}</span></h1>
          <form method="dialog"><button type="submit" value="cancel" class="btn btn-subtle btn-xs" aria-label="${escapeHtml(t("updateClose"))}">✕</button></form>
        </div>
        <div class="upd-dlg-body" id="upd-dlg-body"></div>
        <div class="upd-dlg-foot">
          <button type="button" class="btn btn-xs" id="upd-dlg-recheck">${ICONS.refresh}<span>${escapeHtml(t("updateRecheck"))}</span></button>
          <div class="controls">
            <form method="dialog"><button type="submit" value="cancel" class="btn" autofocus>${escapeHtml(t("updateClose"))}</button></form>
            <button type="button" class="btn btn-primary" id="upd-dlg-apply" hidden>${ICONS.upgrade}<span>${escapeHtml(t("updateUpgradeNow"))}</span></button>
          </div>
        </div>
      </dialog>
    </div>
  `;

  const updDialog = document.getElementById("dash-update-dialog") as HTMLDialogElement | null;
  if (updDialog) {
    updDialog.addEventListener("close", () => {
      updDialog.returnValue = "";
    });
    // Modern Web Guidance light-dismiss fallback when `closedby` is unsupported
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const outside = (e: PointerEvent) => {
        const r = updDialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      updDialog.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e);
      });
      updDialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e)) updDialog.close();
      });
    }
  }

  const canvas = document.getElementById("dash-orb-canvas") as HTMLCanvasElement | null;
  if (canvas) {
    try {
      orb = new ParticleOrb(canvas, 40, 28);
    } catch {
      orb = null;
    }
  }

  document.getElementById("dash-composer")?.addEventListener("input", (e) => {
    composerDraft = (e.target as HTMLTextAreaElement).value;
  });
  document.getElementById("tl-search")?.addEventListener("input", (e) => {
    searchQuery = (e.target as HTMLInputElement).value.trim();
    renderTimelineAndLogs();
  });
  document.getElementById("dom-details")?.addEventListener("toggle", (e) => {
    domDetailsOpen = (e.currentTarget as HTMLDetailsElement).open;
  });

  renderAll(true);
}

function renderAll(force = false): void {
  const snap = snapshot;
  const offlineBox = document.getElementById("dash-offline-box");
  if (!snap) return;

  if (!snap.ok && snap.daemonOffline) {
    orb?.setState("failed");
    if (offlineBox) {
      offlineBox.innerHTML = `<div class="offline-banner">${escapeHtml(t("daemonOfflineBanner"))} (${escapeHtml(snap.error || "")})</div>`;
    }
    const lp = document.getElementById("dash-lock-pill");
    if (lp) {
      lp.className = "pill pill-err";
      lp.textContent = t("daemonOffline");
    }
    return;
  }

  if (offlineBox) offlineBox.innerHTML = "";

  const status = snap.status || {};
  const telemetry = snap.telemetry || {};
  const kpis = telemetry.kpis || {};
  const ext = status.extension || {};
  const relay = status.desktopRelay || {};
  const agy = status.agyHealth || {};

  // Header pills
  const lb = lockBadge(status);
  const lockPill = document.getElementById("dash-lock-pill");
  if (lockPill) {
    lockPill.className = `pill ${lb.cls}`;
    lockPill.textContent = lb.text;
  }
  const backendPill = document.getElementById("dash-backend-pill");
  if (backendPill) {
    backendPill.className = `pill ${status.activeBackend === "desktop" ? "pill-ok" : "pill-mono"}`;
    backendPill.textContent = status.activeBackend || "agy-cli";
  }

  renderUpdateUi(status.update, status.version);

  // Overview KPIs
  const kpiEl = document.getElementById("ov-kpis");
  if (kpiEl) {
    const fwdTotal = kpis.totalForwardRounds ?? status.stats?.forwardTasksSent ?? 0;
    const revTotal = kpis.totalReverseTasks ?? status.stats?.reverseTasksReceived ?? 0;
    const avgMs = kpis.avgLatencyMs ?? 0;
    const rate = kpis.successRate ?? 100;
    const echoCount = kpis.echoSuppressed ?? status.stats?.echoSuppressed ?? 0;

    kpiEl.innerHTML = `
      <article class="fg-shell kpi-card">
        <div class="kpi-head"><h2>${escapeHtml(t("kpiForward"))}</h2><span class="kpi-icon">${ICONS.message}</span></div>
        <div class="kpi-value tabular">${Number(fwdTotal)}</div>
        <div class="kpi-foot">${escapeHtml(t("kpiForwardFoot", { completed: kpis.forwardCompleted ?? 0, failed: kpis.forwardFailed ?? 0 }))}</div>
      </article>
      <article class="fg-shell kpi-card">
        <div class="kpi-head"><h2>${escapeHtml(t("kpiReverse"))}</h2><span class="kpi-icon">${ICONS.bolt}</span></div>
        <div class="kpi-value tabular">${Number(revTotal)}</div>
        <div class="kpi-foot">${escapeHtml(t("kpiReverseFoot", { completed: kpis.reverseCompleted ?? 0, failed: kpis.reverseFailed ?? 0 }))}</div>
      </article>
      <article class="fg-shell kpi-card">
        <div class="kpi-head"><h2>${escapeHtml(t("kpiLatency"))}</h2><span class="kpi-icon">${ICONS.clock}</span></div>
        <div class="kpi-value tabular">${escapeHtml(avgMs > 0 ? formatDuration(avgMs) : "—")}</div>
        <div class="kpi-foot">${escapeHtml(t("kpiLatencyFoot"))}</div>
      </article>
      <article class="fg-shell kpi-card">
        <div class="kpi-head"><h2>${escapeHtml(t("kpiSuccess"))}</h2><span class="kpi-icon">${ICONS.gauge}</span></div>
        <div class="kpi-value tabular">${Number(rate).toFixed(0)}%</div>
        <div class="kpi-foot">${escapeHtml(t("kpiSuccessFoot", { echo: echoCount, rate }))}</div>
      </article>
    `;
  }

  // Overview Orb Hero
  const orbCard = document.getElementById("ov-orb-card");
  const orbTitle = document.getElementById("ov-orb-title");
  const orbSub = document.getElementById("ov-orb-sub");
  const orbDetail = document.getElementById("ov-orb-detail");
  const isBusy = status.lockState === "FORWARD_BUSY" || status.lockState === "REVERSE_BUSY";
  const phase: OrbState = resolveBridgeOrbPhase(status.lockState, status.activeBackend);
  orb?.setState(phase);
  orbCard?.classList.toggle("fg-live-glow", isBusy);

  if (orbTitle) {
    if (status.lockState === "FORWARD_BUSY") {
      orbTitle.textContent = t("orbForward", { time: formatDuration(Date.now() - Date.parse(status.activeForwardSession?.updatedAt || status.activeForwardSession?.startedAt || "")) });
    } else if (status.lockState === "REVERSE_BUSY") {
      orbTitle.textContent = t("orbReverse", { time: formatDuration(Date.now() - Date.parse(status.activeReverseTask?.startedAt || "")) });
    } else {
      orbTitle.textContent = t("orbIdle");
    }
  }
  if (orbSub) {
    orbSub.textContent = `${t("activeBackendLabel")}: ${status.activeBackend || "agy-cli"} · ${ext.sideChatName || status.config?.boundSideChat || "AGY-Bridge"}`;
  }
  if (orbDetail) {
    const activeRev = status.activeReverseTask;
    const activeFwd = status.activeForwardSession;
    if (activeFwd) {
      orbDetail.innerHTML = `<div class="pill pill-run">Session ${escapeHtml(activeFwd.sessionId || "")} · R${activeFwd.round || 0}/${activeFwd.maxRounds || 5}</div>`;
    } else if (activeRev) {
      orbDetail.innerHTML = `<div class="pill pill-info">${escapeHtml(activeRev.taskId || "")} · ${escapeHtml(activeRev.lastProgress || activeRev.prompt || "")}</div>`;
    } else {
      orbDetail.innerHTML = "";
    }
  }

  // Overview 7-Day Chart
  const chartEl = document.getElementById("ov-chart");
  if (chartEl) {
    const days: TelemetryDaily7d[] = Array.isArray(telemetry.daily7d) ? telemetry.daily7d : [];
    if (days.length === 0) {
      chartEl.innerHTML = `<div class="muted">${escapeHtml(t("chartEmpty"))}</div>`;
    } else {
      const maxVal = Math.max(1, ...days.map((d) => Math.max(d.forward || 0, d.reverse || 0)));
      chartEl.innerHTML = `<div class="chart-stage"><div class="chart-bars">${days
        .map((d) => {
          const fwd = d.forward || 0;
          const rev = d.reverse || 0;
          const err = d.errors || 0;
          const fwdH = fwd > 0 ? Math.max(6, Math.round((fwd / maxVal) * 92)) : 3;
          const revH = rev > 0 ? Math.max(6, Math.round((rev / maxVal) * 92)) : 3;
          const tip = t("chartTooltip", { date: d.date, fwd, rev, err });
          return `<div class="chart-col">
            <div class="chart-tooltip">${escapeHtml(tip)}</div>
            <span class="chart-val mono tabular">${fwd + rev}</span>
            <div class="chart-bar-wrap">
              <div class="chart-bar-fwd" style="height:${fwdH}px;opacity:${fwd > 0 ? 1 : 0.25}"></div>
              <div class="chart-bar-rev" style="height:${revH}px;opacity:${rev > 0 ? 1 : 0.25}"></div>
            </div>
            <span class="chart-day mono">${escapeHtml(d.date.slice(5))}</span>
          </div>`;
        })
        .join("")}</div></div>`;
    }
  }

  // Overview 4-node health
  const healthEl = document.getElementById("ov-health");
  if (healthEl) {
    const sideName = ext.sideChatName || status.config?.boundSideChat || "AGY-Bridge";
    const museNodeLabel = ext.transport === "muse-desktop-cdp" ? t("nodeMuseDesktop") : t("nodeExtension");
    healthEl.innerHTML = `
      <div class="health-node">
        <span>${escapeHtml(t("nodeDaemon"))}</span>
        <span class="pill pill-ok"><span class="dot"></span>${escapeHtml(t("online"))}${status.version ? ` (v${escapeHtml(status.version)})` : ""}</span>
      </div>
      <div class="health-node">
        <span>${escapeHtml(museNodeLabel)} (${escapeHtml(sideName)})</span>
        <span class="pill ${ext.connected && ext.sideChatMatched ? "pill-ok" : ext.connected ? "pill-run" : "pill-err"}">
          <span class="dot"></span>${escapeHtml(ext.connected ? `${ext.sideChatMatched ? t("matched") : t("unmatched")} · ${ext.calibrated ? t("calibrated") : t("uncalibrated")}` : t("offline"))}
        </span>
      </div>
      <div class="health-node">
        <span>${escapeHtml(t("nodeRelay"))}</span>
        <span class="pill ${relay.connected ? "pill-ok" : ""}">
          <span class="dot"></span>${escapeHtml(relay.connected ? `${t("online")} (${relay.hasAgentApi ? "Agent API" : "Relay"})` : t("offline"))}
        </span>
      </div>
      <div class="health-node">
        <span>${escapeHtml(t("nodeAgy"))}</span>
        <span class="pill ${agy.authenticated ? "pill-ok" : "pill-run"}">
          <span class="dot"></span>${escapeHtml(agy.authenticated ? `${t("authenticated")} (${agy.version || ""})` : t("unauthenticated"))}
        </span>
      </div>
    `;
  }

  // Live Chat Tab
  const chatScroll = document.getElementById("dash-chat-scroll");
  const messages = normalizeHistoryList(snap.history);
  const chatSig = `${cleanMode ? 1 : 0}|` + JSON.stringify(
    messages.map((m) => [m.id || m.messageId, m.role, m.content || m.text, m.ts || m.timestamp]),
  );
  if (chatScroll && (force || chatSig !== lastChatSig)) {
    const atBottom = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 56;
    const first = lastChatSig === "";
    lastChatSig = chatSig;
    if (messages.length === 0) {
      chatScroll.innerHTML = `<div class="muted" style="padding:18px;text-align:center;">${escapeHtml(t("liveChatEmpty", { name: status.config?.boundSideChat || "AGY-Bridge" }))}</div>`;
    } else {
      chatScroll.innerHTML = renderChatFeedHtml(messages, { cleanMode });
      if (first || atBottom) chatScroll.scrollTop = chatScroll.scrollHeight;
    }
  }

  const activeSessionEl = document.getElementById("chat-active-session");
  if (activeSessionEl) {
    const activeFwd = status.activeForwardSession;
    if (activeFwd) {
      const turns = activeFwd.history || activeFwd.turns || [];
      const lastTurn = turns[turns.length - 1];
      activeSessionEl.innerHTML = `
        <div class="controls" style="justify-content:space-between;">
          <span class="pill pill-mono">${escapeHtml(activeFwd.sessionId || "")}</span>
          <span class="pill pill-run">R${activeFwd.round || 0}/${activeFwd.maxRounds || 5}</span>
        </div>
        ${lastTurn?.prompt ? `<pre class="detail-pre">${escapeHtml(lastTurn.prompt)}</pre>` : ""}
      `;
    } else {
      activeSessionEl.innerHTML = `<div class="muted">${escapeHtml(t("noActiveSession"))}</div>`;
    }
  }

  // Populate config form once (or when empty)
  if (!configFormInitialized && status.config) {
    populateConfigForm(status.config);
    configFormInitialized = true;
  }
  if (!selectorsFormInitialized) {
    selectorsFormInitialized = true;
  }

  renderTimelineAndLogs();
}

function populateConfigForm(cfg: BridgeConfig): void {
  const setVal = (id: string, val: string) => {
    const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
    if (el) el.value = val;
  };
  const setChk = (id: string, val: boolean) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (el) el.checked = val;
  };

  setVal("dcfg-boundSideChat", cfg.boundSideChat || "AGY-Bridge");
  setChk("dcfg-strictSideChat", cfg.strictSideChat !== false);
  setVal("dcfg-maxRounds", String(cfg.forward?.maxRounds ?? 5));
  setVal("dcfg-executorBackend", cfg.reverse?.executorBackend || "auto");
  setVal("dcfg-agyMode", cfg.reverse?.agyMode || "accept-edits");
  setChk("dcfg-allowMuseModeOverride", Boolean(cfg.reverse?.allowMuseModeOverride));
  setChk("dcfg-silentStatusPush", cfg.reverse?.silentStatusPush !== false);
  setChk("dcfg-cleanChatMode", cfg.ui?.cleanChatMode !== false);
  setChk("dcfg-autoCheckUpdates", cfg.updates?.autoCheck !== false);
  setVal("dcfg-defaultCwd", cfg.reverse?.defaultCwd || "");
  setVal(
    "dcfg-allowedWorkspaces",
    Array.isArray(cfg.reverse?.allowedWorkspaces) ? cfg.reverse.allowedWorkspaces.join("\n") : "",
  );
}

function renderUpdateUi(upd?: UpdateState, daemonVersion?: string): void {
  const curVer = upd?.currentVersion || daemonVersion || "3.3.2";
  const st = upd?.status || "idle";
  const hasUpdate = Boolean(upd?.hasUpdate && upd?.latestVersion);
  const busy = st === "downloading" || st === "verifying" || st === "installing";

  if (upgradingToVersion && curVer === upgradingToVersion && !busy) {
    const finishedVer = upgradingToVersion;
    upgradingToVersion = null;
    showToast(t("updateUpgradedToast", { ver: finishedVer }));
  }
  if (hasUpdate && upd?.latestVersion && upd.latestVersion !== lastNotifiedUpdateVersion && !busy) {
    lastNotifiedUpdateVersion = upd.latestVersion;
  }

  const btn = document.getElementById("dash-update-btn") as HTMLButtonElement | null;
  if (btn) {
    btn.classList.remove("upd-btn-available", "upd-btn-busy");
    if (st === "checking" || updateCheckInFlight) {
      btn.innerHTML = `${ICONS.refresh}<span>${escapeHtml(t("updateChecking"))}</span>`;
      btn.title = t("updateChecking");
    } else if (st === "downloading") {
      btn.classList.add("upd-btn-busy");
      btn.innerHTML = `<span class="dot dot-pulse" style="color:var(--fg-ok)"></span><span>${escapeHtml(t("updateDownloading", { pct: Math.round(upd?.progress || 0) }))}</span>`;
      btn.title = upd?.message || t("updateDownloading", { pct: Math.round(upd?.progress || 0) });
    } else if (st === "verifying") {
      btn.classList.add("upd-btn-busy");
      btn.innerHTML = `<span class="dot dot-pulse" style="color:var(--fg-ok)"></span><span>${escapeHtml(t("updateVerifying"))}</span>`;
      btn.title = upd?.message || t("updateVerifying");
    } else if (st === "installing") {
      btn.classList.add("upd-btn-busy");
      btn.innerHTML = `<span class="dot dot-pulse" style="color:var(--fg-ok)"></span><span>${escapeHtml(t("updateInstalling"))}</span>`;
      btn.title = upd?.message || t("updateInstalling");
    } else if (hasUpdate && upd?.latestVersion) {
      btn.classList.add("upd-btn-available");
      btn.innerHTML = `<span class="dot dot-pulse" style="color:var(--fg-accent)"></span><span>${escapeHtml(t("updateAvailable", { ver: upd.latestVersion }))}</span>`;
      btn.title = upd.message || t("updateAvailable", { ver: upd.latestVersion });
    } else if (st === "error") {
      btn.innerHTML = `${ICONS.upgrade}<span>${escapeHtml(t("updateError", { ver: curVer }))}</span>`;
      btn.title = upd?.error || upd?.message || t("updateRecheck");
    } else {
      btn.innerHTML = `${ICONS.upgrade}<span>${escapeHtml(t("updateUpToDate", { ver: curVer }))}</span>`;
      btn.title = upd?.message || t("updateUpToDate", { ver: curVer });
    }
  }

  const dialog = document.getElementById("dash-update-dialog") as HTMLDialogElement | null;
  if (dialog && dialog.open) {
    renderUpdateDialogContent(upd, curVer);
  }
}

function renderUpdateDialogContent(upd?: UpdateState, fallbackVer = "3.3.2"): void {
  const curVer = upd?.currentVersion || fallbackVer;
  const st = upd?.status || "idle";
  const hasUpdate = Boolean(upd?.hasUpdate && upd?.latestVersion);
  const busy = st === "downloading" || st === "verifying" || st === "installing" || updateApplyInFlight;

  const titleEl = document.getElementById("upd-dlg-title");
  if (titleEl) {
    const titleText = hasUpdate && upd?.latestVersion
      ? t("updateModalTitle", { ver: upd.latestVersion })
      : t("updateModalTitleLatest", { ver: curVer });
    titleEl.innerHTML = `${ICONS.upgrade}<span>${escapeHtml(titleText)}</span>`;
  }

  const bodyEl = document.getElementById("upd-dlg-body");
  if (bodyEl) {
    const sizeText = upd?.installerAsset?.size
      ? `${(upd.installerAsset.size / (1024 * 1024)).toFixed(2)} MiB`
      : "";
    const pubDate = upd?.publishedAt ? upd.publishedAt.slice(0, 10) : "";
    const notesHtml = upd?.releaseNotes
      ? renderLightMarkdown(upd.releaseNotes)
      : `<div class="muted">${escapeHtml(t("updateNoNotes"))}</div>`;

    bodyEl.innerHTML = `
      <div class="upd-meta-row">
        <span class="pill ${hasUpdate ? "pill-run" : "pill-ok"}">${escapeHtml(
          hasUpdate && upd?.latestVersion
            ? t("updateModalMeta", { cur: curVer, latest: upd.latestVersion })
            : t("updateUpToDate", { ver: curVer }),
        )}</span>
        ${sizeText ? `<span class="pill pill-mono">${escapeHtml(sizeText)}</span>` : ""}
        ${pubDate ? `<span class="pill pill-mono">${escapeHtml(pubDate)}</span>` : ""}
      </div>
      ${!hasUpdate && st !== "error" ? `<p class="dom-hint">${escapeHtml(t("updateModalLatestHint"))}</p>` : ""}
      ${st === "error" && upd?.error ? `<div class="offline-banner">${escapeHtml(upd.error)}</div>` : ""}
      ${busy ? `
        <div class="upd-progress-wrap">
          <div style="font-size:12px;font-weight:600;">${escapeHtml(upd?.message || t("updateInstalling"))}</div>
          <div class="upd-progress-track"><div class="upd-progress-bar" style="width:${Math.max(8, Math.min(100, Number(upd?.progress || 15)))}%"></div></div>
        </div>
      ` : ""}
      ${hasUpdate ? `
        <div class="field-label">${escapeHtml(t("updateNotesTitle"))}</div>
        <div class="upd-notes md-body">${notesHtml}</div>
        <label class="check-row">
          <input type="checkbox" id="upd-dlg-restart-chk" ${updateRestartAntigravity ? "checked" : ""} ${busy ? "disabled" : ""} />
          <span>${escapeHtml(t("updateRestartAgyLabel"))}</span>
        </label>
        <div class="upd-sha-note">${ICONS.shield}<span>${escapeHtml(t("updateShaNote"))}</span></div>
      ` : ""}
    `;
    const chk = document.getElementById("upd-dlg-restart-chk") as HTMLInputElement | null;
    if (chk) {
      chk.addEventListener("change", () => {
        updateRestartAntigravity = chk.checked;
      });
    }
  }

  const applyBtn = document.getElementById("upd-dlg-apply") as HTMLButtonElement | null;
  if (applyBtn) {
    applyBtn.hidden = !hasUpdate;
    applyBtn.disabled = busy || !upd?.installerAsset;
  }
  const recheckBtn = document.getElementById("upd-dlg-recheck") as HTMLButtonElement | null;
  if (recheckBtn) {
    recheckBtn.disabled = busy || updateCheckInFlight;
  }
}

function openUpdateDialog(): void {
  const dialog = document.getElementById("dash-update-dialog") as HTMLDialogElement | null;
  if (!dialog) return;
  renderUpdateDialogContent(snapshot?.status?.update, snapshot?.status?.version || "3.3.2");
  if (!dialog.open) dialog.showModal();
}

async function runUpdateCheck({ openModalOnAvailable = true, toastIfUpToDate = true } = {}): Promise<void> {
  if (updateCheckInFlight) return;
  updateCheckInFlight = true;
  renderUpdateUi(snapshot?.status?.update, snapshot?.status?.version);
  try {
    const res = await app.callServerTool({ name: "muse_app_control", arguments: { action: "check_update", force: true } });
    const data = extractStructuredPayload<{ ok?: boolean; update?: UpdateState; error?: string }>(res);
    const upd = data?.update;
    if (upd && snapshot?.status) {
      snapshot.status.update = upd;
    }
    renderUpdateUi(upd, snapshot?.status?.version);
    if (upd?.hasUpdate && upd.latestVersion) {
      if (openModalOnAvailable) {
        openUpdateDialog();
      } else {
        showToast(t("updateFoundToast", { ver: upd.latestVersion }));
      }
    } else if (upd?.status === "error" || data?.ok === false) {
      showToast(t("updateFailedToast", { err: upd?.error || data?.error || "Network error" }), true);
    } else if (toastIfUpToDate) {
      showToast(t("updateUpToDateToast", { ver: upd?.currentVersion || snapshot?.status?.version || "3.3.2" }));
    }
  } finally {
    updateCheckInFlight = false;
    await pollSnapshot(true);
  }
}

function renderTimelineAndLogs(): void {
  const tlEl = document.getElementById("tl-list");
  if (tlEl) {
    const rawItems: TelemetryTimelineItem[] = Array.isArray(snapshot?.telemetry?.timeline)
      ? snapshot.telemetry.timeline
      : [];
    const q = searchQuery.toLowerCase();
    const filtered = rawItems.filter((item) => {
      const dir = String(item.direction || item.kind || "").toLowerCase();
      const st = String(item.status || "").toLowerCase();
      if (timelineFilter === "forward" && dir !== "forward") return false;
      if (timelineFilter === "reverse" && dir !== "reverse") return false;
      if (timelineFilter === "error" && !["error", "failed", "timeout", "aborted", "auth_required"].includes(st)) {
        return false;
      }
      if (q) {
        const hay = `${item.id || ""} ${item.prompt || ""} ${item.output || ""} ${item.cwd || ""} ${item.status || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      tlEl.innerHTML = `<div class="muted">${escapeHtml(t("timelineEmpty"))}</div>`;
    } else {
      tlEl.innerHTML = filtered
        .slice(0, 40)
        .map((item) => {
          const dir = item.direction || item.kind || "forward";
          const isErr = ["error", "failed", "timeout", "aborted", "auth_required"].includes(String(item.status || "").toLowerCase());
          const lat = formatDuration(item.latencyMs ?? item.durationMs ?? item.elapsedMs);
          return `<details class="tl-row">
            <summary>
              <div class="controls" style="justify-content:space-between;">
                <div class="controls">
                  <span class="pill ${dir === "forward" ? "pill-info" : "pill-ok"}">${escapeHtml(dir)}</span>
                  <span class="pill ${isErr ? "pill-err" : ""}">${escapeHtml(item.status || "ok")}</span>
                  <span class="mono">${escapeHtml(item.id || item.taskId || "")}</span>
                  ${item.round !== undefined ? `<span class="pill pill-mono">R${item.round}/${item.maxRounds || 5}</span>` : ""}
                </div>
                <div class="controls mono subtle" style="font-size:11px;">
                  <span>${escapeHtml(lat)}</span>
                  <span>${escapeHtml(formatClockTime(item.ts || item.startedAt))}</span>
                </div>
              </div>
              <div class="muted" style="margin-top:4px;font-size:12px;">${escapeHtml((item.prompt || "").slice(0, 140))}</div>
            </summary>
            <div class="tl-body">
              ${item.error ? `<div class="err-box">${escapeHtml(item.error)}</div>` : ""}
              ${item.output ? renderLightMarkdown(item.output) : ""}
            </div>
          </details>`;
        })
        .join("");
    }
  }

  const logsEl = document.getElementById("logs-list");
  if (logsEl) {
    if (logs.length === 0) {
      logsEl.innerHTML = `<div class="muted">${escapeHtml(t("logsEmpty"))}</div>`;
    } else {
      logsEl.innerHTML = logs
        .slice(-80)
        .reverse()
        .map((entry) => {
          const lvl = String(entry.level || "info").toLowerCase();
          return `<div class="log-item ${lvl === "error" ? "log-err" : ""}">
            <span class="subtle">${escapeHtml(formatClockTime(entry.ts || entry.timestamp))}</span>
            <span>[${escapeHtml(entry.category || entry.scope || "bridge")}]</span>
            <span>${escapeHtml(entry.message || entry.msg || "")}</span>
          </div>`;
        })
        .join("");
    }
  }
}

async function pollSnapshot(force = false): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const res = await app.callServerTool({ name: "muse_app_snapshot", arguments: {} });
    const data = extractStructuredPayload<AppSnapshotPayload>(res);
    if (data) {
      snapshot = data;
      renderAll(force);
    }
  } catch {
    // Ignore transient poll errors
  } finally {
    pollInFlight = false;
  }
}

async function fetchLogs(): Promise<void> {
  if (logsInFlight) return;
  logsInFlight = true;
  try {
    const res = await app.callServerTool({ name: "muse_app_logs", arguments: { limit: 100 } });
    const data = extractStructuredPayload<{ ok?: boolean; logs?: LogEntry[] }>(res);
    if (data && Array.isArray(data.logs)) {
      logs = data.logs;
      renderTimelineAndLogs();
    }
  } catch {
    // Ignore transient errors
  } finally {
    logsInFlight = false;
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

  const navTab = button.dataset.navTab as TabId | undefined;
  if (navTab) {
    activeTab = navTab;
    root.querySelectorAll<HTMLButtonElement>("[data-nav-tab]").forEach((btn) => {
      btn.setAttribute("aria-selected", String(btn.dataset.navTab === activeTab));
    });
    (["overview", "chat", "timeline", "controls"] as TabId[]).forEach((id) => {
      const panel = document.getElementById(`panel-${id}`);
      if (panel) panel.hidden = id !== activeTab;
    });
    if (activeTab === "timeline") void fetchLogs();
    if (activeTab === "overview") orb?.redraw();
    return;
  }

  const tlFilter = button.dataset.tlFilter as TimelineFilter | undefined;
  if (tlFilter) {
    timelineFilter = tlFilter;
    root.querySelectorAll<HTMLButtonElement>("[data-tl-filter]").forEach((btn) => {
      btn.setAttribute("aria-selected", String(btn.dataset.tlFilter === timelineFilter));
    });
    renderTimelineAndLogs();
    return;
  }

  if (button.id === "dash-update-btn") {
    const upd = snapshot?.status?.update;
    if (upd?.hasUpdate || upd?.status === "downloading" || upd?.status === "verifying" || upd?.status === "installing") {
      openUpdateDialog();
    } else {
      triggerButtonSpin(button);
      await runUpdateCheck({ openModalOnAvailable: true, toastIfUpToDate: true });
    }
    return;
  }
  if (button.id === "upd-dlg-recheck") {
    triggerButtonSpin(button);
    await runUpdateCheck({ openModalOnAvailable: true, toastIfUpToDate: true });
    return;
  }
  if (button.id === "upd-dlg-apply") {
    if (updateApplyInFlight) return;
    updateApplyInFlight = true;
    const updBefore = snapshot?.status?.update;
    upgradingToVersion = updBefore?.latestVersion || null;
    renderUpdateDialogContent(updBefore, snapshot?.status?.version || "3.3.2");
    try {
      const res = await app.callServerTool({
        name: "muse_app_control",
        arguments: { action: "apply_update", restartAntigravity: updateRestartAntigravity },
      });
      const data = extractStructuredPayload<{ ok?: boolean; message?: string; error?: string; update?: UpdateState }>(res);
      if (data?.update && snapshot?.status) {
        snapshot.status.update = data.update;
      }
      if (res.isError || data?.ok === false) {
        upgradingToVersion = null;
        showToast(t("updateFailedToast", { err: data?.error || "Upgrade failed" }), true);
      } else {
        showToast(data?.message || t("updateInstalling"));
      }
      renderUpdateUi(snapshot?.status?.update, snapshot?.status?.version);
    } finally {
      updateApplyInFlight = false;
      await pollSnapshot(true);
    }
    return;
  }
  if (button.id === "dash-auto-btn") {
    autoRefresh = !autoRefresh;
    mountShell();
    return;
  }
  if (button.id === "dash-clean-toggle") {
    cleanMode = !cleanMode;
    button.setAttribute("aria-pressed", String(cleanMode));
    button.textContent = cleanMode ? `✦ ${t("cleanModeOn")}` : t("cleanModeOff");
    renderAll(true);
    return;
  }
  if (button.id === "dash-refresh-btn" || button.id === "chat-refresh-btn") {
    triggerButtonSpin(button);
    await pollSnapshot(true);
    return;
  }
  if (button.id === "logs-refresh-btn") {
    triggerButtonSpin(button);
    await fetchLogs();
    return;
  }
  if (button.id === "copy-slash-btn") {
    await copyWithFeedback(SLASH_CHEATSHEET, t("slashTitle"), button);
    return;
  }
  if (button.id === "copy-silvia-btn") {
    await copyWithFeedback(SILVIA_PROMPT_TEMPLATE, t("templateTitle"), button);
    return;
  }

  // Control actions
  const ctrlMap: Record<string, { action: string; toast: string }> = {
    "dash-kill-btn": { action: "abort", toast: t("abortedToast") },
    "ctrl-kill-on": { action: "kill_on", toast: t("killOnToast") },
    "ctrl-kill-off": { action: "kill_off", toast: t("killOffToast") },
    "ctrl-abort": { action: "abort", toast: t("abortedToast") },
    "ctrl-reset": { action: "reset", toast: t("resetToast") },
    "ctrl-clear-ctx": { action: "clear_context", toast: t("clearContextToast") },
    "ctrl-new-conv": { action: "new_conversation", toast: t("newConversationToast") },
  };
  if (ctrlMap[button.id]) {
    button.disabled = true;
    try {
      const res = await app.callServerTool({ name: "muse_app_control", arguments: { action: ctrlMap[button.id].action } });
      const payload = extractStructuredPayload<{ message?: string }>(res);
      showToast(payload?.message || ctrlMap[button.id].toast);
      await pollSnapshot(true);
    } finally {
      button.disabled = false;
    }
    return;
  }

  // Chat composer actions
  if (button.id === "dash-send-muse") {
    const prompt = composerDraft.trim();
    if (!prompt) return;
    button.disabled = true;
    try {
      const res = await app.callServerTool({ name: "muse_app_send", arguments: { prompt, waitForReply: false } });
      const payload = extractStructuredPayload<{ ok?: boolean; error?: string }>(res);
      if (res.isError || payload?.ok === false) {
        showToast(payload?.error || "Send failed", true);
        return;
      }
      composerDraft = "";
      const ta = document.getElementById("dash-composer") as HTMLTextAreaElement | null;
      if (ta) ta.value = "";
      showToast(t("sentToMuseToast"));
      await pollSnapshot(true);
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (button.id === "dash-send-reverse") {
    const prompt = composerDraft.trim();
    if (!prompt) return;
    button.disabled = true;
    try {
      const res = await app.callServerTool({ name: "muse_app_reverse", arguments: { prompt } });
      const payload = extractStructuredPayload<{ ok?: boolean; error?: string }>(res);
      if (res.isError || payload?.ok === false) {
        showToast(payload?.error || "Dispatch failed", true);
        return;
      }
      composerDraft = "";
      const ta = document.getElementById("dash-composer") as HTMLTextAreaElement | null;
      if (ta) ta.value = "";
      showToast(t("dispatchedToast"));
      await pollSnapshot(true);
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (button.id === "dash-send-desktop" && app.getHostCapabilities()?.message) {
    const prompt = composerDraft.trim();
    if (!prompt) return;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: prompt }],
      _meta: { "com.google.antigravity/message": { target: "new" } },
    } as any);
    composerDraft = "";
    const ta = document.getElementById("dash-composer") as HTMLTextAreaElement | null;
    if (ta) ta.value = "";
    showToast(t("dispatchedToast"));
    return;
  }

  // DOM Calibration
  if (button.id === "dom-inspect-btn") {
    button.disabled = true;
    try {
      const res = await app.callServerTool({ name: "muse_app_inspect_dom", arguments: { action: "inspect" } });
      const data = extractStructuredPayload<any>(res);
      domSnapshotResult = data;
      const pre = document.getElementById("dom-snap-pre");
      if (pre) pre.textContent = JSON.stringify(data || {}, null, 2);
      const applyBtn = document.getElementById("dom-apply-btn") as HTMLButtonElement | null;
      if (applyBtn) applyBtn.hidden = !(data?.suggestedSelectors && Object.keys(data.suggestedSelectors).length);
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (button.id === "dom-picker-btn") {
    button.disabled = true;
    try {
      await app.callServerTool({ name: "muse_app_inspect_dom", arguments: { action: "picker" } });
      showToast("已触发 Edge 扩展点选校准");
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (button.id === "dom-apply-btn" && domSnapshotResult?.suggestedSelectors) {
    for (const key of ["input", "sendButton", "messageList", "messageItem", "stopButton", "sideChatTitle"]) {
      const el = document.getElementById(`dsel-${key}`) as HTMLInputElement | null;
      if (el && domSnapshotResult.suggestedSelectors[key]) {
        el.value = domSnapshotResult.suggestedSelectors[key];
      }
    }
    showToast("已填入建议选择器");
    return;
  }
  if (button.id === "dom-save-btn") {
    const selectors: Record<string, string> = {};
    for (const key of ["input", "sendButton", "messageList", "messageItem", "stopButton", "sideChatTitle"]) {
      const el = document.getElementById(`dsel-${key}`) as HTMLInputElement | null;
      if (el) selectors[key] = el.value.trim();
    }
    await app.callServerTool({ name: "muse_app_inspect_dom", arguments: { action: "save", selectors } });
    showToast("选择器已保存");
    return;
  }

  // Save Config
  if (button.id === "cfg-save-btn") {
    const getVal = (id: string) => (document.getElementById(id) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null)?.value ?? "";
    const getChk = (id: string) => Boolean((document.getElementById(id) as HTMLInputElement | null)?.checked);
    const patch: BridgeConfig = {
      boundSideChat: getVal("dcfg-boundSideChat").trim() || "AGY-Bridge",
      strictSideChat: getChk("dcfg-strictSideChat"),
      forward: {
        maxRounds: Math.max(1, Number(getVal("dcfg-maxRounds")) || 5),
      },
      reverse: {
        executorBackend: (getVal("dcfg-executorBackend") as any) || "auto",
        agyMode: (getVal("dcfg-agyMode") as any) || "accept-edits",
        allowMuseModeOverride: getChk("dcfg-allowMuseModeOverride"),
        silentStatusPush: getChk("dcfg-silentStatusPush"),
        defaultCwd: getVal("dcfg-defaultCwd").trim(),
        allowedWorkspaces: getVal("dcfg-allowedWorkspaces")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      },
      ui: {
        cleanChatMode: getChk("dcfg-cleanChatMode"),
      },
      updates: {
        autoCheck: getChk("dcfg-autoCheckUpdates"),
      },
    };
    button.disabled = true;
    try {
      const res = await app.callServerTool({ name: "muse_app_config", arguments: { patch } });
      const data = extractStructuredPayload<{ ok?: boolean; config?: BridgeConfig; error?: string }>(res);
      if (res.isError || data?.ok === false) {
        showToast(data?.error || "Save failed", true);
        return;
      }
      if (data?.config) populateConfigForm(data.config);
      showToast(t("configSaved"));
      await pollSnapshot(true);
    } finally {
      button.disabled = false;
    }
  }
});

onLangChange(() => mountShell());

window.setInterval(() => {
  if (!autoRefresh || document.hidden) return;
  void pollSnapshot();
  if (activeTab === "timeline") void fetchLogs();
}, 2500);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && autoRefresh) void pollSnapshot();
});

// Register all lifecycle handlers BEFORE app.connect()
app.ontoolinput = () => {
  orb?.setState("connecting");
};

app.ontoolresult = (result) => {
  const data = extractStructuredPayload<AppSnapshotPayload>(result);
  if (data) {
    snapshot = data;
    renderAll(true);
  }
};

app.ontoolcancelled = () => {
  orb?.setState("failed");
};

bindThemeLifecycle(app, () => orb?.redraw());

mountShell();
await app.connect();
applyThemeFromContext(app.getHostContext());
mountShell();
orb?.redraw();
void pollSnapshot(true);
