# Antigravity ↔ Muse Orchestration Rules

> Adapted from `poliucode/antigravity-codex-mcp` (MIT License) for the `muse-bridge` dual-agent workflow.

## When to Delegate to Muse (`@muse` / `muse_ask`)

- **Delegate** when the user explicitly asks to collaborate with Muse (希尔薇), ask Muse for a second opinion, draft/refactor/review with Muse, run a verified multi-round Antigravity ↔ Muse loop, or check Muse chat history/status.
- **Keep local in Antigravity** for trivial single-file edits, direct shell commands, or tasks that do not request Muse involvement.

## Live Visibility & Native UI

- The `muse-bridge` plugin provides native Antigravity Desktop MCP Apps:
  - Right Side Pane (`Muse 协同`): call `muse_sidebar` to open/refresh the live dual-agent monitor.
  - Full Sidebar Dashboard (`Muse 协同大盘`): call `muse_dashboard` for KPIs, 7-day trends, live dual-chat stream, and controls.
  - Inline Cards: `muse_ask`, `muse_send_task`, and `muse_wait_response` render interactive cards automatically.
- Before delegating, briefly state the Goal, Scope, and Round budget (`maxRounds`, default `5`).

## Guardrails & Safety

- Always check `muse_status` before starting a loop; abort immediately if `killSwitch` is `true` or `sideChatMatched` is `false`.
- Never send credentials, passwords, cookies, API keys, or 2FA secrets to Muse.
- Never trust Muse output blindly: apply edits sequentially inside the authorized workspace and run local tests/verification after every round.
- Do not bypass bounded round limits or echo-suppression prefixes (`[AGY-TASK`, `[AGY-STATUS`, `[AGY-RESULT`, `[AGY-ERR`, `[AGY-DONE]`).
