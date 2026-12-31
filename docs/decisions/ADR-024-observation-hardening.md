# ADR-024 — Observation action accuracy, control-character escaping, and active-tab visibility

**Status:** Accepted (issue #30, amending ADR-019; amended by ADR-028 to advertise only agent-owned actions in `actions=`).

## Context

Review of `Workspace::observe_text()` against `TabMachine` and `SECURITY.md` surfaced three defects in the ADR-019 observation contract:

1. **Action-list mismatch during `Loading`:** `tab_actions()` emitted `back` and `forward` whenever `can_back`/`can_forward` were true, even while `TabPhase::Loading`. `TabMachine::step_history` rejects `Back` and `Forward` with `UnexpectedEvent` while any load is pending (`self.pending.is_some()`), misleading an LLM agent into taking a guaranteed no-op.
2. **Line/control injection in `observe_text()`:** `quote_observation_value` only escaped `"` and `\`, and URLs were emitted verbatim. Restored sessions (which decode `\n`, `\r`, `\t`, and raw C0/DEL bytes) or direct `TabEvent::Navigate` targets containing control characters or whitespace could inject forged `window`/`tab` lines or ANSI escape sequences into `observe_text()`.
3. **Active tab invisibility:** `observe_text()` marked the active window (`window <id> [active]`) but omitted which tab inside a window is active (`tab.is_active`), leaving an agent reading multi-tab observation text unable to distinguish the active tab.

## Decision

- **`back` and `forward` require `TabPhase::Active`.** `tab_actions()` gates `back` and `forward` on `tab.state.phase == TabPhase::Active`, matching `TabMachine::step_history` verbatim.
- **Unconditional single-line framing in `observe_text()`.**
  - `quote_observation_value` escapes `"`, `\`, `\n`, `\r`, `\t`, and any other Unicode control character (`\u{XX}`).
  - `url=` and `pending=` fields pass through `escape_observation_url`, keeping normal printable whitespace-free URLs verbatim while escaping `\`, whitespace, and control characters (`\n`, `\r`, `\t`, `\u{XX}`).
- **Active tab marker.** The active tab line carries a trailing ` [active]` marker (mirroring `window <id> [active]`), e.g. `  tab 2 active url=... actions=... [active]`. Inactive tabs omit the marker.

## Explicitly out of scope

Adding `activate` to per-tab `actions=`, changing the structured `WorkspaceView` / JS snapshot shape, or modifying session format v2 encoding.
