# Antigravity ↔ Muse Orchestration Rules

> Adapted from `poliucode/antigravity-codex-mcp` (MIT License) for the `muse-bridge` dual-agent workflow.

## When to Delegate to Muse (`@muse` / `muse_ask`)

- **Delegate** when the user explicitly asks to collaborate with Muse, ask Muse for a second opinion, draft/refactor/review with Muse, run a verified multi-round Antigravity ↔ Muse loop, or check Muse chat history/status.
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

## Muse Remote Control Protocol (Auto-Active Only on `[Muse]` Conversations)

The rules below apply **ONLY** when the current conversation is driven remotely via Muse (the conversation title starts with `[Muse]` or a user turn begins with `[Muse]` / `[Muse · ...]`). Ordinary local Desktop conversations are completely unaffected and may use native `ask_question` dialogs normally.

- **Workspace Binding (`cwd=...`)**: When a turn includes `[Muse · cwd=<PATH>]`, you MUST execute commands and read/write files under `<PATH>` rather than defaulting to the project root or a previous folder, and keep using that directory for subsequent `[Muse]` turns in the same conversation until another `cwd=` tag changes it.
- **Read-Only Plan Mode (`plan`)**: When tagged `[Muse · plan]` (or `[Muse · plan · cwd=...]`), stay strictly read-only — do not modify files or run destructive commands.
- **Live Mid-Run Steer (`steer`)**: When tagged `[Muse · steer]`, treat it as a real-time follow-up/correction from the user while running; immediately adjust execution in the current conversation while preserving full prior context.
- **Non-Blocking Remote Options & Multi-Question Wizard**: The user is controlling you remotely through Muse (often on mobile) and cannot click Desktop `ask_question` popups. Unless the user explicitly asks to test a native Desktop popup, **never** call the blocking `ask_question` tool in `[Muse]` conversations. Instead, write questions cleanly in your reply and end the turn to wait for the user's answer via Muse:
  - **Single question (including 5+ options)**: list every option in full without truncation, add one unlettered note line `其他（自定义输入）：可直接回复自定义内容` (do not assign a duplicate option letter to it), and stop to wait.
  - **Multiple independent questions**: clearly label `问题 1/N` through `问题 N/N` with every option listed completely (never truncated) plus the custom-input note, then stop to wait.
