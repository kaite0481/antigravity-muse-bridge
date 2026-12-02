---
name: muse-loop
description: >-
  Run a safe, verified, bounded autonomous loop delegating coding, writing, or
  refactoring tasks from Antigravity Desktop to the user's logged-in Meta Muse
  agent (希尔薇) via the local Muse Bridge MCP Apps & tools (`muse_sidebar`,
  `muse_dashboard`, `muse_ask`, `@muse` subagent). Use whenever the user asks
  Antigravity to collaborate with Muse, open the Muse monitor, or iterate with
  Muse until local verification passes.
---

# Muse Verified Automation Loop (`muse-loop` v2.0)

Drive **Goal 1 (Antigravity ↔ Muse)** natively inside Antigravity Desktop with live Frosted Graphite monitoring, strict `旁聊` isolation, mandatory local verification, and hard anti-loop guardrails.

## Native MCP Apps & Tools

- **UI Entrypoints**:
  - `muse_sidebar` — Open/refresh the right-hand **`Muse 协同`** side pane (`aux_pane`, live orb + dual chat + quick composer + abort/kill-switch).
  - `muse_dashboard` — Open the full-page **`Muse 协同大盘`** (`global` sidebar view: KPIs, 7-day trend, live Antigravity ↔ Muse chat, timeline, config & DOM calibration).
- **Forward Loop Tools (render inline cards automatically)**:
  - `muse_ask` — Send a task to the bound Muse `旁聊` and wait for completion (`waitForReply: true`).
  - `muse_send_task` + `muse_wait_response` — Two-step send and wait with explicit `taskId`.
- **Inspection & Control**:
  - `muse_status`, `muse_inspect_dom`, `muse_get_history`, `muse_loop_state`, `muse_abort`, `muse_reset`.
- **Subagent**: You may also delegate the end-to-end loop to the bundled **`@muse`** plugin subagent (`agents/muse.md`).

---

## Step-by-Step Verified Loop Procedure

### 1. Pre-Flight Check & Live Pane (REQUIRED)

1. Call `muse_status` (and optionally `muse_sidebar` with `{}` so the user sees live progress in the side pane).
2. If the daemon is offline, instruct the user to run `scripts\start-daemon.ps1` (or `启动桥接服务.bat`) and stop.
3. If `killSwitch === true`, **STOP immediately** and confirm with the user before calling `muse_reset`.
4. Verify `extension.connected === true`, `extension.sideChatMatched === true` (bound `旁聊`, default `AGY-Bridge`), and `lockState === "IDLE"`. Never touch `主聊天`.
5. If `extension.calibrated === false`, call `muse_inspect_dom` once or guide the user to run click-to-pick calibration.

### 2. Scope a Structured Task Brief

Include in every prompt sent to Muse:
- **Goal**: exact deliverable and acceptance criteria.
- **Scope**: target file paths and constraints.
- **Format**: fenced code blocks with language tags and file paths.
- Keep `appendDoneSentinel: true` (default) so Muse finishes with `[AGY-DONE]` for fast completion detection.
- **Never** include passwords, API keys, OAuth tokens, or 2FA secrets.

### 3. Execute Round N (`muse_ask`)

1. Call `muse_ask({ prompt, sessionId (Round 2+), maxRounds: 5, timeoutMs: 300000 })`.
2. Inspect `reply.content`, `reply.codeBlocks`, `reply.quickReplies`, and `reply.reason`.
3. Stop immediately if `aborted`, `timeout`, or `killSwitch` triggered.

### 4. Local Application & Mandatory Verification

1. Review Muse's output critically against the local codebase.
2. Apply changes locally within the authorized workspace.
3. Run local tests, type-check, build, or lint and record exact exit codes + concise error output.

### 5. Finish or Iterate (Bounded)

- **PASS**: Close the session with `muse_loop_state({ closeSessionId: sessionId })` and summarize rounds used, changed files, and test proof.
- **FAIL & `round < maxRounds`**: Send ONLY the exact failure logs/diffs in Round `N+1` using the **same `sessionId`**.
- **STOP CONDITIONS**: `round >= maxRounds`, identical error twice with no progress, timeout, or `killSwitch`.

---

## Emergency Stop & Desktop Reverse Conversations

- Stop immediately anytime via `muse_abort({ enableKillSwitch: true })`, the `Muse 协同` side pane, the Edge extension popup, `http://127.0.0.1:18790/`, or `/agy stop` in Muse.
- For **Goal 2 (Phone/Web Muse → Antigravity Desktop)**, enabling the bundled `muse-bridge/desktop_relay` sidecar in `[Automations](sidecar://dashboard)` makes remote `/agy` tasks appear as **real visible conversations in Antigravity Desktop's left sidebar** (falling back automatically to `agy.exe` when Desktop is closed).
