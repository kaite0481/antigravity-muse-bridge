# Changelog

All notable changes to **Antigravity ↔ Muse Bridge** are documented here.

## [3.3.4] - 2026-12-31

### Fixed
- **Detached Windows In-Place Self-Upgrade Launcher (`daemon/updater.mjs`)**:
  - Replaced detached `powershell.exe` upgrade spawning (which could stall on Windows when launched with `detached: true` + hidden console handles from a headless daemon) with a pure-GUI `wscript.exe` UTF-16 LE BOM (`run-upgrade.vbs`) launcher that supports arbitrary Unicode/Chinese paths, executes the SHA-256-verified `.exe` silently outside the daemon process tree, and cleans up the temporary installer afterward.
- **Deterministic CI Sync-Lock Test (`tests/daemon.test.mjs`)**:
  - Fixed a 20ms lock-release race in the `v3.3.1` `/agy sync` test that could intermittently return `409` on slower GitHub Actions runners.

## [3.3.3] - 2026-12-31

### Changed
- **Zero-Noise Antigravity Chat Bubbles — Invisible Native Plugin Rules (`plugin/rules/AGENTS.md`, `plugin/sidecars/desktop_relay/relay.mjs` v2.4.0)**:
  - Moved the entire `[远程交互协议]` (non-blocking remote options, 5+ options without truncation, `问题 1/N ~ N/N` multi-question wizard, custom-input guidance) and `[强制指定工作目录]` specification out of visible user chat bubbles and into Antigravity's native hidden plugin rule file (`plugin/rules/AGENTS.md`, strictly scoped to `[Muse]` conversations so ordinary local Desktop sessions remain unaffected).
  - Trimmed visible messages sent from Muse to Antigravity down to an ultra-clean `[Muse] <prompt>` prefix (~6 chars instead of ~280 chars), appending a compact `[Muse · cwd=<PATH>]` tag only on the first turn of a new conversation or when the working directory actually changes (`lastAnnouncedCwdByConv`), saving ~250 tokens per turn while giving the protocol higher system-rule priority.

### Fixed
- **Duplicate Custom-Input Button Deduplication (`extension/clean-chat.js`, `shared/protocol.mjs`)**:
  - Updated Muse memory bootstrap rules and real-time `[Muse呈现提示]` micro-hints to avoid appending a second `其他（自定义输入）` button when the option list already includes one, and enhanced `syncCustomOptionInput()` in `clean-chat.js` to visually deduplicate any adjacent duplicate custom-input buttons on both active and completed cards.

## [3.3.2] - 2026-12-31

### Added
- **In-Dashboard Auto-Update Checker & One-Click Verified Upgrade (`daemon/updater.mjs`, `daemon/server.mjs`, `mcp/mcp-stdio.mjs`, `ui/src/dashboard.ts`, `dashboard/*`, `shared/config.mjs`)**:
  - Added pure-Node `BridgeUpdater` (`daemon/updater.mjs`) that automatically checks GitHub Releases (`kaite0481/antigravity-muse-bridge`) on startup and every 6 hours (with Windows System Proxy / PAC fallback via PowerShell `.NET` when direct Node `fetch` cannot reach GitHub).
  - Enforces strict supply-chain verification before running any upgrade: HTTPS GitHub host allowlist, Windows PE header (`MZ`) check, and mandatory **SHA-256 verification** against both the GitHub Release asset `digest` and `SHA256SUMS.txt` (mismatched or unverified binaries are immediately deleted and rejected).
  - Added a sleek version/update pill right in the top bar of **「Muse 协同大盘」** (and the browser fallback console) showing `vX.Y.Z · 最新` or pulsing **`● 新版 vX.Y.Z · 升级`** when a newer release is available, opening a native `<dialog>` upgrade modal with Markdown release notes, live download/verification progress bar, and an optional **auto-restart Antigravity Desktop** checkbox (`--restart-antigravity`).
  - Added `POST /api/v1/control/check-update`, `POST /api/v1/control/apply-update`, `updates.autoCheck` config toggle in「系统控制」, and `muse_app_control` actions (`check_update`, `apply_update`, `sync_protocol`).
  - Improved **「4 节点链路健康度」** to display `Muse 桌面直连 & 旁聊` dynamically when Muse Desktop CDP is active, and expanded automated test coverage to **60/60 passing tests**.

## [3.3.1] - 2026-12-31

### Added
- **Zero-Config Brand-New User Onboarding — Auto-Create `AGY-Bridge` & Auto-Write Muse Permanent `记忆` (`shared/protocol.mjs`, `shared/config.mjs`, `daemon/server.mjs`, `daemon/ws-hub.mjs`, `daemon/muse-desktop-cdp.mjs`, `extension/dom-engine.js`, `extension/content.js`, `extension/clean-chat.js`, `dashboard/*`)**:
  - On first connect to Meta Muse Desktop/Web, if `AGY-Bridge` does not yet exist in the sidebar and no thread is bound, the bridge automatically clicks Muse's new side-chat compose button (`[data-testid="hatch-chat-compose"]`), sends a compact `~680`-char `v3.3.1` memory bootstrap directive (`buildMuseMemoryBootstrapPrompt()`), learns the new `/thread/<uuid>`, and renames the sidebar row to **`AGY-Bridge`** (`更多对话操作` → `重命名` → `input[aria-label="聊天名称"]` → `button[aria-label="保存这个聊天的新名称"]`) — strictly never duplicating an existing `AGY-Bridge` or disturbing `主聊天`.
  - Instructs Muse to create/update **only** an independent section (`Antigravity Bridge 协议 v3.3.1`) inside Muse's persistent **「记忆」** while strictly leaving **「人设」** and all other personal memories untouched; persists `syncedProtocolVersion` / `syncedAt` / `syncedSideChat` and exposes manual re-sync via `/agy sync`, the 3D capsule drawer status bar, Dashboard (`🧠 一键写入/更新 Muse 记忆`), and `POST /api/v1/control/sync-protocol`.
- **Remote Interactive Options, Custom Input, 5+ Options / Multi-Question Wizard & Safe Approval Alerts (`plugin/sidecars/desktop_relay/relay.mjs` v2.3.0, `transcript-reader.mjs`, `daemon/reverse-manager.mjs`, `extension/clean-chat.js`)**:
  - Added `[远程交互协议]` in Desktop Relay so remote Antigravity turns render options as clean numbered text instead of blocking on unreachable Desktop `ask_question` popups, supporting 5+ options without truncation and step-by-step multi-question wizards (`问题 1/N` ~ `问题 N/N` + one-shot reply).
  - Added real-time `transcript.jsonl` watching to immediately forward unresolved native `ask_question` prompts (`[AGY-STATUS] ❓`, up to 16 options + numbered `其他（自定义输入）`) and non-bypassing permission-wait notifications (`[AGY-STATUS] 🔔`, alert-only) even while `silentStatusPush: true`.
  - Mounted an inline desktop custom-input bar (`其他（输入自定义回答，回车发送）` + `发送`) inside `extension/clean-chat.js` on the latest active option card (hiding duplicate placeholder buttons, auto-clearing on reply, and never mounting in `主聊天`), plus real-time 1-line `[Muse呈现提示: ...]` micro-hints (`detectRemoteOptionsHint()`) when options appear so remote interaction works even if Muse memory is disabled.
- **Compact 1-Line Execution Audit & Chinese Workspace Folder Aliases (`daemon/reverse-manager.mjs`, `shared/config.mjs`, `transcript-reader.mjs`, `relay.mjs`)**:
  - Enabled `reverse.compactAudit: true` by default: clean read-only runs append a single-line `[审计 <shortId> · IDLE · <secs> · <cwdBase> · <tools>工具/<cmds>命令/0改文件]`, automatically expanding to the full multi-line `[真实执行审计 · transcript.jsonl 底层核验]` whenever files are modified, a command fails, or other `[Muse]` conversations are running.
  - Added Chinese folder aliases (`下载` / `下载文件夹` / `下载目录` → `Downloads`, `桌面` → `Desktop`, `文档` → `Documents`) in `resolveAllowedWorkspace()`, project-name tiebreaker/fallback in `resolveProjectIdForCwd()`, and `[强制指定工作目录: ...]` directive in Desktop Relay so switching folders from Muse is never stuck on the default workspace.
- **Installer Automatic Antigravity Desktop Restart (`installer/MuseBridgeInstaller.cs`)**:
  - Automatically detects running `Antigravity.exe` after install/upgrade and prompts GUI users to gracefully restart Antigravity Desktop once (`CloseMainWindow()` → clean exit → relaunch; also available in CLI via `--restart-antigravity`), preventing newly created `[Muse]` sidebar entries from becoming unclickable after hot-reinstalling the plugin while Desktop is open.
- **Expanded Automated Verification**: Increased test suite to **59/59 passing tests** covering auto-onboarding, protocol memory sync, remote option cards, inline custom-input box, 5+ option / multi-question detection, compact audit auto-expand, Chinese folder aliases, and installer checks.

## [3.3.0] - 2026-12-31

### Added
- **Mid-Run Steering into Running Antigravity Conversation (`plugin/sidecars/desktop_relay/relay.mjs` v2.2.0, `daemon/reverse-manager.mjs`, `daemon/ws-hub.mjs`, `daemon/server.mjs`)**:
  - Added `daemon.desktop_steer` RPC so follow-up constraints or corrections sent while Antigravity is actively running (`REVERSE_BUSY`) are injected directly into the **same running conversation** via `agentapi send-message --as-user` without rejecting, aborting, or opening a duplicate conversation.
  - Captures pre-steer `replyAfterStepIndex` before injecting so the active poll loop extends cleanly and never prematurely resolves with stale pre-steer output.
- **Honest Soft-Stop with Ground-Truth `GetConversation` Verification (`daemon.desktop_stop`)**:
  - `/agy stop` and `agy-cmd {"action":"stop"}` now inject a high-priority urgent stop directive into active `[Muse]` conversations, poll `GetConversation` to verify actual `RUN_STATE_IDLE` transition, and **never falsely report stopped** if Antigravity is still `RUN_STATE_RUNNING` (reporting the exact running tool/command instead).
  - Strictly isolates non-`[Muse]` developer conversations via client-side `isMuseReverseConversation()` filtering (`muse-bridge` + `reverse` tags or `[Muse]` title prefix).
  - Ordinary `/agy stop` releases back to `IDLE` without trapping Muse in an `ABORTED` lock requiring a destructive `reset`, and preserves the bound conversation.
- **Full Ground-Truth Monitoring & Real Execution Audit (`transcript-reader.mjs`, `daemon.desktop_inspect`, `GET /api/v1/reverse/inspect`)**:
  - Parses real tool calls, shell commands (unwrapping JSON-quoted & truncated args with secret redaction), exit codes, and modified files directly from on-disk `transcript.jsonl`.
  - Automatically appends a compact `[真实执行审计 · transcript.jsonl 底层核验]` block to every `[AGY-RESULT]`, pushes live ground-truth tool progress when Muse is idle, and adds `/agy inspect` / `agy-cmd {"action":"inspect"}` + `GET /api/v1/reverse/inspect` for instant live inspection of all `[Muse]` conversations.
- **Workspace Directory Selection via Muse (`shared/config.mjs`, `daemon/reverse-manager.mjs`, `extension/protocol-parser.js`)**:
  - Added `resolveAllowedWorkspace()` supporting both full paths and short folder aliases (e.g., `/agy cwd 反重力` or `{"action":"cwd","cwd":"Downloads"}`) strictly within `allowedWorkspaces`, switching active working directory while staying in the exact same conversation.
  - Updated `extension/clean-chat.js` and `dashboard/index.html` Muse prompt templates for `inspect`, `cwd`, `new`, and `steer`.

### Fixed
- **Strict Sticky Conversation Binding (Eliminated All 5 Unwanted New-Conversation Triggers)**:
  - Removed automatic conversation clearing on `ext.page_loaded`, `/agy reset`, task `aborted`/`error`/`timeout`, and `mode` or `cwd` changes; a new Antigravity conversation is now opened **only** when explicitly requested (`/agy new`, `{"action":"new"}`, `"newConversation": true`) or when the bound conversation was deleted in Desktop.
- **Muse Desktop Background-Window Composer & Busy-State Reliability (`extension/dom-engine.js`, `extension/content.js`)**:
  - Updated `isVisibleElement()` / `findComposerElements()` to inspect ancestor `aria-hidden="true"` and `pointer-events: none` (preventing Muse's permanently-mounted hidden `hatch-composer-stop-button` from causing false `busy: true` locks) and exclude microphone/stop buttons from `type="submit"` fallback matching.
  - Hardened `injectTextIntoMuse()` with submission-clear polling so background/minimized Electron windows reliably wait for React to unlock the Send button and confirm delivery.
- **Comprehensive v3.3.0 Test Coverage**: Expanded automated suite to **56/56 passing tests**.

## [3.2.0] - 2026-12-26

### Fixed
- **Two-Step Desktop Relay Conversation Creation (`plugin/sidecars/desktop_relay/relay.mjs`, `transcript-reader.mjs`)**:
  - Switched fresh Desktop conversation creation from single-shot `CreateConversation(prompt)` to a two-step flow: register a clean empty idle conversation first, settle briefly (`350ms`), then send the initial user turn via `agentapi send-message --as-user` (with automatic flag fallback and clean shell rollback on error), preventing freshly created unread `[Muse]` entries from getting stuck unopenable in Antigravity Desktop's sidebar.
  - Exported `buildAgentApiSendArgs()` helper and bumped relay handshake version to `2.1.0`.

### Changed
- **3D Living Split-Capsule UI (`extension/clean-chat.js`) — Iridescent Opal × Pearl-White Ceramic**:
  - Replaced the flat bar above Muse's composer with a photorealistic 3D raytraced ceramic two-half capsule (`96×37px`, embedded 3× Retina PNG sprites): **Iridescent Aurora-Opal Ceramic** left half featuring the raised 3D rainbow Antigravity `A` + **Pearl Warm-White Porcelain** right half featuring the raised 3D electric-blue Meta Muse `m`, sharing identical curved studio softbox highlights and a brushed silver center collar.
  - Added organic, photosensitive-safe living personality (gentle 4.6s breathing, 9.5s ambient sheen sweep, cursor 3D curiosity tilt & eager micro-parting, `+1` swallow gulp bounce on newly hidden messages, drag velocity lean + magnetic edge snap with `localStorage` persistence, live orbiting status/timer/count badge, and completion celebration hop; all animations honor `prefers-reduced-motion: reduce`).
  - Upgraded the open sequence to a two-stage crack-and-unfurl WAAPI animation pivoting from the center mouths into poised `+15° / -15°` ears (`-15° / +15°` upward flip when bottom-docked), revealing a soft 6-layer holographic aurora energy bridge with an integrated frosted-glass status/control pill (`已收纳 N 条`, `停止`, `纯净 / 原码`, `✕`) and an uncluttered report dialog card directly underneath.
  - Exported `computeCapsuleDockLayout()` & `CAPSULE_SPRITES` and updated unit tests covering both relay args and 3D capsule docking/sprite guardrails.

## [3.1.0] - 2026-12-26

### Added
- **Clean Chat Mode & Muse-Native Adaptive Floating Capsule (`extension/clean-chat.js`)**:
  - Visually hides bridge protocol noise (`agy-cmd` fenced/split-header code cards, standalone `[AGY-DONE]` lines, `[AGY-STATUS]`, `[AGY-RESULT]` walls, `[AGY-ERR]`, `[AGY-TASK]`) from human readers on Meta Muse Desktop & Web via pure CSS markers (`html[data-agy-clean="1"]`), keeping underlying DOM & protocol payloads 100% intact for Muse reasoning and EchoGuard.
  - Preserves semantic message role via `data-agy-role` caching and isolates all injected UI with `data-agy-ui="1"` inside `extension/dom-engine.js` so hidden messages never break extraction and pill buttons never interfere with Muse DOM heuristics.
  - Mounts a sleek adaptive light/dark frosted-glass capsule centered above Muse's composer showing live task state, elapsed timer, 1-click stop button, Pure/Raw mode switch, and a slide-up formatted report drawer with 1-click copy.
- **Silent Intermediate Status Push (`reverse.silentStatusPush: true` default + `daemon.bridge_activity`)**:
  - Suppresses `Accepted` and intermediate `[AGY-STATUS]` tool-progress chat bubbles at the daemon source (purifying Mobile Muse and saving context tokens) while still delivering final `[AGY-RESULT]` to Muse and streaming live step progress to the floating capsule over CDP/WS.
- **Holistic UI Polish Across All Surfaces**:
  - Added Clean/Raw mode toggles & sleek collapsible report/command chips to Antigravity native `Muse 协同` sidebar & `Muse 协同大盘` (`ui/src/shared.ts`, `sidebar.ts`, `dashboard.ts`, `card.ts`, `i18n.ts`).
  - Added `defaultCwd`, `silentStatusPush`, and `ui.cleanChatMode` settings in the MCP App Dashboard, legacy web dashboard (`dashboard/index.html`, `app.js`), and Edge extension popup (`popup.html`, `popup.js`).
  - Added unit tests for `clean-chat.js`, `silentStatusPush` + `daemon.bridge_activity`, and CDP `clean-chat.js` bundling (51/51 tests).

## [3.0.2] - 2026-12-24

### Fixed
- **Generic Meta Muse Naming & Custom Agent Persona Recognition (`extension/dom-engine.js`)**:
  - Removed a hardcoded personal custom agent name from all source files, UI strings, plugin manifests, docs, and tests; standardized on official **Meta Muse** / **Muse**.
  - Upgraded `<span class="sr-only">` speaker-prefix detection in `dom-engine.js` with a generic `^[^：:\r\n]{1,32}\s*[：:]\s*$` matcher so default `Muse：`, `Assistant:`, and any user's custom persona name are accurately recognized and stripped as `assistant` (while keeping `你：`/`You:` as `user`).
  - Added regression unit test in `tests/extension-logic.test.mjs` (49/49 tests).

### Changed
- **Default-Collapsed DOM Calibration Drawer (`ui/src/dashboard.ts`, `ui/src/i18n.ts`, `dashboard/index.html`)**:
  - Moved Safety & Runtime Config first in the System Control tab and wrapped 「DOM 校准与探测」 in a default-collapsed `<details>` drawer labeled **高级 / 故障排查**, keeping all calibration controls available without cluttering daily use.

## [3.0.1] - 2026-12-24

### Fixed
- **Desktop Relay Hidden Sidecar Project Bug (`plugin/sidecars/desktop_relay/transcript-reader.mjs`, `relay.mjs`)**:
  - Previously, when Muse passed a `cwd` without a matching Antigravity project JSON (for example `C:\Users\<User>\Downloads`), `resolveProjectIdForCwd()` fell back to the sidecar's own `ANTIGRAVITY_PROJECT_ID` (`muse-bridge/desktop_relay`), creating conversations in the hidden sidecar project that could not be opened properly from the Desktop sidebar.
  - `resolveProjectIdForCwd()` now strictly excludes projects marked with `"sidecar"` and `default-cli-project`, falls back to the bridge config's `reverse.defaultCwd` project match, then to the most recent real user workspace project (non-IDE install directory preferred), and otherwise omits `projectId`.
  - Added regression test coverage in `tests/agy-integration.test.mjs` (48/48 tests).

## [3.0.0] - 2026-12-24

### Added
- **Native Muse Desktop CDP Direct Bridge (`daemon/muse-desktop-cdp.mjs` + `daemon/ws-hub.mjs` + `daemon/server.mjs`)**:
  - Connects directly to the official Meta Muse Windows desktop app (`Facebook.Muse` / `Muse.Root.exe`, WebView2 on `127.0.0.1:9229`) via Chrome DevTools Protocol using pure Node.js built-ins (zero extra npm dependencies).
  - Injects the battle-tested `protocol-parser.js` + `dom-engine.js` + `content.js` engine via `Page.addScriptToEvaluateOnNewDocument` + `Runtime.evaluate` with an isolated CDP shim (`__AGY_BRIDGE_RUNTIME__` / `__AGY_BRIDGE_STORAGE__` + `__agyMuseCdpEmit` binding) without mutating `window.chrome`.
  - **Dual-Transport Priority & Seamless Failover**: prefers `muse-desktop-cdp` when online (`museDesktop.preferOverExtension: true`), suppresses duplicate `reverse_trigger`/`task_progress`/`task_complete`/`page_loaded` events from any standby Edge tab, and automatically fails over to Edge MV3 extension if Muse Desktop closes.
  - **Automated Side-Chat Switching**: added `findSideChatRow()` / `switchToSideChat()` in `extension/dom-engine.js`, `switch_side_chat` command + `autoSwitchSideChat` support in `extension/content.js`, and `POST /api/v1/forward/switch-sidechat` (alias `/api/v1/muse/switch-sidechat`).
- **One-Click Muse Desktop CDP Policy Helpers & v3.0 Installer (`scripts/enable-muse-desktop-cdp.ps1`, `scripts/disable-muse-desktop-cdp.ps1`, `installer/MuseBridgeInstaller.cs`)**:
  - Scoped strictly to `HKLM\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments\Muse.Root.exe = --remote-debugging-port=9229` (zero impact on other WebView2 apps; instant rollback via `disable-muse-desktop-cdp.ps1`).
  - Upgraded standalone `.exe` installer to `v3.0.0` with a live **「Muse 桌面直连」** status card, **「🖥️ 启用 Muse 桌面直连」** button (self-elevating UAC helper), **「🌐 备选：Edge 扩展」** button, and CLI flags (`--enable-desktop-cdp`, `--disable-desktop-cdp`, `--apply-desktop-cdp-policy`, `--remove-desktop-cdp-policy`, `--cdp-port`).
- **Dedicated CDP Automated Test Suite (`tests/muse-desktop-cdp.test.mjs`)**:
  - Verifies DOM `data-message-role` / `hatch-thread-row` / `switchToSideChat`, clean shim wrapping (no `window.chrome` mutation, no `hasFocus`), full mock CDP handshake, bidirectional RPC, standby Edge dedup, and automatic failover.

### Changed
- Added `museDesktop` configuration schema (`enabled`, `cdpPort`, `pollIntervalMs`, `autoSwitchSideChat`, `preferOverExtension`) in `shared/config.mjs` with live hot-reconfigure via `PUT /api/v1/config`.
- Added explicit `data-message-role` role detection in `extension/dom-engine.js` and replaced direct `chrome.runtime` / `chrome.storage.local` calls in `extension/content.js` with `BRIDGE_RUNTIME` / `BRIDGE_STORAGE` adapters plus `__AGY_BRIDGE_TEARDOWN__` clean re-injection hook.

## [2.2.0] - 2026-12-24

### Added
- **Standalone Windows GUI/CLI Installer (`installer/MuseBridgeInstaller.cs` + `installer/installer.manifest` + `scripts/build-installer.ps1`)**:
  - Compiled natively with the built-in 64-bit Windows .NET Framework 4.8 C# compiler (`csc.exe`, strict C# 5.0, `asInvoker`, Per-Monitor V2 DPI aware, multi-size PNG-in-ICO icon generated from `assets/logo.png`).
  - Dark Frosted-Graphite WinForms GUI featuring 4 live status cards (Node.js, Bridge Daemon, Antigravity Plugin, Autostart), custom install directory picker, autostart / open-Edge / purge-data checkboxes, progress bar, real-time log box, and 5 actions (**一键安装 / 升级修复**, **打开 Edge 加载扩展**, **添加工作区白名单**, **打开控制台**, **一键彻底卸载**).
  - Full headless CLI automation flags: `--version`, `--status` (JSON), `--self-test-gui`, `--install` (`--install-dir`, `--skip-autostart`, `--no-browser`, `--no-auto-node`, `--quiet`, `--log-file`), and `--uninstall` (`--purge-data`).
  - Embeds the entire clean runtime payload (source, `ui/dist/*.html`, `node_modules/ws`, strictly excluding `local-pair.json`, tokens, logs, and nested archives), auto-installs Node.js >= 22 LTS via `winget` when missing, validates the installed plugin with `agy.exe plugin validate --strict`, starts the daemon, writes UTF-8 no-BOM `extension/local-pair.json`, and copies the extension path to the Windows clipboard.
  - Safe clean uninstall with retry-based deletion, protected-path & `.git` repo guards, and optional `--purge-data` to preserve or remove `%USERPROFILE%\.antigravity-muse-bridge`.
- **CI Build Verification & Installer Regression Test**:
  - Updated `.github/workflows/ci.yml` to build `antigravity-muse-bridge-installer.exe` and verify `--version` and `--self-test-gui` on `windows-latest`.
  - Added installer metadata, `asInvoker` manifest, clean-path hygiene, and version-sync checks to `tests/agy-integration.test.mjs` (44/44 tests).

### Changed
- Updated `README.md` Quick Start to mirror standalone-installer best practices: **Option A** standalone `.exe` (with transparent Windows SmartScreen / unsigned C# / strict AV note), **Option B** zero-binary 1-line PowerShell / portable zip fallback, and **Option C** build from source, plus a clear warning not to ask Antigravity's own agent to restart itself mid-chat.

## [2.1.0] - 2026-12-17

### Added
- **Zero-Paste Token Auto-Pairing (`extension/local-pair.json` + `background.js`)**:
  - `deploy-new-pc.ps1` and `toolbox.ps1` automatically write a git-ignored `extension/local-pair.json` for the local Edge extension; on initial load (or `4003` token mismatch), `background.js` reads it privately via `chrome.runtime.getURL('local-pair.json')` (never exposed in `web_accessible_resources`) and pairs with the local Daemon with zero manual token pasting.
  - `deploy-new-pc.ps1` copies the `extension` folder path directly into the Windows clipboard (1-second `Ctrl+V` + Enter when loading unpacked extension), auto-installs Node.js 22+ via `winget` without interactive `Y/n` prompts (`-NoAutoInstallNode` opt-out), cleanly stops older daemon processes on upgrade, and auto-opens Edge tabs immediately.
- **1-Line Online Windows Installer (`scripts/web-install.ps1`)**:
  - Pure PowerShell 5.1 script (`irm https://raw.githubusercontent.com/kaite0481/antigravity-muse-bridge/main/scripts/web-install.ps1 | iex`) that fetches the latest portable release zip (with automatic `main.zip` fallback), updates files safely while preserving `%USERPROFILE%\.antigravity-muse-bridge`, and invokes `scripts\deploy-new-pc.ps1`.
- **6-Layer SideChat Detection & Persistent URL Binding (`shared/protocol.mjs`, `shared/config.mjs`, `daemon/ws-hub.mjs`, `extension/dom-engine.js`, `extension/content.js`, `extension/popup.*`)**:
  - Added `[data-testid="hatch-chat-switcher-trigger"]` detector (stripping `.sr-only` accessibility labels), collapsed-sidebar `a[href]` thread lookup, top-bar text scan, and persistent `boundThreadPaths` URL fallback.
  - Added auto-learning `ext.bound_thread_learned` WS sync and popup **「📌 绑定当前页为旁聊」** button, plus real-time extension action badges (`ON` green / `!` amber / `OFF` red / `STOP` red) and Daemon logs on side-chat match transitions.

### Fixed
- **Streaming `agy-cmd` Swallow Fix (`extension/protocol-parser.js`)**: Fixed a critical race where live `muse.ai` streamed incomplete `agy-cmd` JSON while `isBusy === false` and caused `detectReverseTriggers` to permanently mark the trailing assistant DOM ID as seen on the first tick before closing backticks arrived; trailing assistant messages now stay eligible until finalized by a subsequent message, while `processedTriggers` deduplicates each block precisely and startup `seedWatermark` continues blocking history replay.
- **Chinese Date Suffixes & Thread Watermark Stability (`extension/dom-engine.js`, `extension/content.js`)**: Stripped `12月3日`, `2026年12月3日`, `12/3`, `2026-12-03` suffixes in `cleanSideChatName()`, switched `content.js` thread identity keys to stable `/thread/...` paths, fixed `{ list: listEl, items }` destructuring bug, preserved `persistedSeenIds` across `seedWatermark()`, fixed scrollback prepend handling without swallowing tail messages, and raised throttled post-hydration `isBulkHistoryJump` threshold to `>= 12`.
- **MV3 Reliability, Zombie WS Healing & Right-Sidebar Isolation (`extension/background.js`, `daemon/ws-hub.mjs`, `plugin/sidecars/desktop_relay/relay.mjs`)**: Added idempotent `ensureInitialized()` barrier in `background.js`, 120s-TTL `pendingOutbox` queue, 20s content keepalive heartbeats, 30s alarm watchdog, zombie WS termination (`> 60s` / `> 65s` idle), 5x transient trigger retry with rollback, `popup.save_settings` Daemon `PUT /api/v1/config` sync, `<aside>`/`<nav>` exclusion in `detectBusyState()`, and increased `desktop_relay` cold-start idle grace from `4s` to `15s`.

## [2.0.0] - 2026-12-03

### Added
- **Native Antigravity Desktop 3-View MCP Apps (`ui/src/*` → `ui/dist/*.html`)**:
  - Frosted Graphite light/dark auto-themed UI adapted from MIT `poliucode/antigravity-codex-mcp`:
    - Right Side Pane (`aux_pane` ·「Muse 协同」): 7-state particle orb, live Antigravity ↔ Muse chat feed, inline composer, quick New Chat & Abort controls.
    - Left Sidebar Full-Page Monitor (`global` ·「Muse 协同大盘」): 4 KPIs, 7-day trend chart, split dual-model chat viewer, unified timeline & logs, DOM calibration, and safety config.
    - Inline Chat Cards (`card.html`) attached to `muse_ask` / `muse_send_task` / `muse_wait_response`.
  - Zero-token-burn `visibility: ["app"]` MCP tools (`muse_app_snapshot`, `muse_app_logs`, `muse_app_send`, `muse_app_reverse`, `muse_app_control`, `muse_app_config`, `muse_app_inspect_dom`).
- **First-Class Plugin Subagent & Orchestration Bundle (`plugin/`)**:
  - `agents/muse.md` (`muse` subagent), `rules/AGENTS.md`, `skills/muse-loop/SKILL.md`, `assets/logo.svg`, passing `agy.exe plugin validate --strict` with 0 errors and 0 warnings.
- **Visible Desktop Reverse Conversations (`plugin/sidecars/desktop_relay/`)**:
  - Managed Antigravity Sidecar connecting to `/ws/desktop-relay`, creating visible conversations in Antigravity Desktop's `Conversations` sidebar via `ConversationService/CreateConversation`, reading `transcript.jsonl` / `transcript_full.jsonl`, and automatically falling back to `agy.exe` CLI when Desktop is closed.
  - Pre-flight & mid-poll deleted-conversation detection that auto-creates a fresh visible conversation instead of hanging in `REVERSE_BUSY`.
- **Session Context Management & Zero-Replay Guards**:
  - `POST /api/v1/control/clear-context` & `POST /api/v1/control/new-conversation` (exposed in「系统控制」and「Muse 协同」side pane), creating an empty idle visible Desktop conversation on demand (0 LLM tokens).
  - Persistent `seenTriggerIds` in Daemon `state.json` + Edge `chrome.storage.local` + Quiescent SPA Hydration Barrier + `ext.page_loaded` auto-context reset so opening/refreshing Muse never replays historical messages.
- **Extension Support Author & Interactive Pixel Pet Playground (`extension/popup.*`, `extension/pixel-pets.js`)**:
  - Subtle `♥ 支持作者` header pill button + frosted dark glass Support Author view (pure local MV3 CSP Canvas) featuring WeChat QR code, interactive mood pills, and 6 clickable pixel pets on a rainbow runway.
- **Zero-AI Turnkey Windows Installer & 9-in-1 Toolbox**:
  - Upgraded `一键部署到新电脑.bat` + `scripts/deploy-new-pc.ps1`: auto-detects Node.js >= 22 LTS with one-confirm `winget` installation & live PATH refresh, fast ready-check by default (`-RunTests` opt-in), auto-copies the local Bearer Token to Windows clipboard, and offers one-key opening of `edge://extensions` + `https://muse.ai/`.
  - Added `管理工具箱.bat` + `scripts/toolbox.ps1` (UTF-8 with BOM for crisp Windows PowerShell 5.1 Chinese UI): 1–9 interactive menu for one-click deploy/repair, Token copy + Edge launch, 10-point `doctor`, start/restart/stop daemon, GUI folder picker to add `allowedWorkspaces` (with live hot-push via `PUT /api/v1/config`), `agy.exe` login, Dashboard launch, autostart uninstall, and automated test execution.
  - Added `.gitattributes` enforcing CRLF for `.bat`/`.ps1`/`.vbs` and LF for `plugin/**`; full UTF-8 Chinese/space folder path support across `mcp/mcp-stdio.mjs` and `daemon/server.mjs`, dynamic `os.homedir()` defaults, and automatic Windows System Proxy inheritance for `agy.exe` with `NO_PROXY=127.0.0.1,localhost`.

### Fixed
- Fixed live `https://muse.ai/` DOM role classification (bare UUID user bubbles + `"你：\n"` SR-only prefix stripping), split-header code-block language folding (`python` / `agy-cmd`), and spatial/size guards preventing right-sidebar task cards from triggering false `busy: true`.
- Fixed repeated identical `/agy` commands being dropped by content-hash watermarking, added 20s user-`/agy` suppression of redundant Muse `agy-cmd` echoes, prevented Muse from downgrading `agyMode` to `plan` (`allowMuseModeOverride: false`), and added CJK no-space `/agy计算...` support.
- Fixed non-blocking `GET /api/v1/status` (`agyHealth` stale-while-revalidate) so MCP App polling never times out.
- Fixed `saveState()` preserving `seenTriggerIds` across daemon restarts.
- Fixed throttled background-tab race where a mobile `/agy` + instant Muse reply arriving in the same tick could be misclassified as a bulk history jump, while preserving scrollback prepend and brand-new empty side-chat hydration safety.
- Enforced `allowedWorkspaces` boundary validation on `POST /api/v1/control/new-conversation`, explicit `newConversation` forwarding in `ReverseManager`, `Shell.Application` headless fallback in `start-daemon.ps1`, and explicit Node.js `>= 22` built-in WebSocket check in `desktop_relay/relay.mjs`.
