# ADR-025 — WASM bridge error contract, `move_window` parity, and `u32` ID boundary

**Status:** Accepted (issue #31, refining ADR-011, ADR-016, ADR-018). Amended by [ADR-029](ADR-029-replace-url-history-query-and-u32-guard.md) (adds `container_history` query and per-counter `u32` allocation guard).

## Context

Review of `crates/browser-core-wasm` identified three contract gaps:

1. **Error contract mismatch:** `container_session_text`, `container_set_session_text`, and `workspace_set_session_text` returned `Result<_, JsValue>`, which `wasm-bindgen` translates into a JS `throw` (and threw primitive strings rather than `Error` instances), contradicting doc comments claiming `"never throws"`.
2. **Missing `move_window` parity:** M15 added `WorkspaceEvent::MoveWindow` to `browser-core`, and `container_move_tab` existed on `WorkspaceBinding`, but `move_window` was not exposed.
3. **Silent `u32` truncation on large session IDs:** ADR-016 narrowed JS bridge ID parameters to `u32` (plain JS Numbers), while `browser-core` stores `u64` IDs and snapshots serialized them as `f64`. Restoring a session containing IDs `> u32::MAX` would emit large IDs in `snapshot()` that silently truncated modulo `2^32` when passed back into `WorkspaceBinding` methods.

## Decision

- **Clear event vs. session error boundary.**
  - All **event methods** (`new_window`, `close_window`, `activate_window`, `move_window`, `container_*`) remain total: they return a full snapshot with `{ noop }` and never throw.
  - **Session boundary methods** (`container_session_text`, `container_set_session_text`, `workspace_set_session_text`) throw genuine JS `Error` instances (`js_sys::Error::new(code)`) whose `.message` is a stable error code (`"unknown_window"`, `"malformed_session"`, `"malformed_workspace"`, or `"id_out_of_range"`), keeping happy-path return types ergonomic (`string` / snapshot) while eliminating primitive-string throws and misleading docstrings.
- **Window reordering parity.** `WorkspaceBinding::move_window(window: u32, to_index: usize) -> JsValue` delegates directly to `WorkspaceEvent::MoveWindow`.
- **Enforced `u32` ID boundary at JS session import.** `container_set_session_text` and `workspace_set_session_text` validate that every workspace/container `next_id` counter fits within `u32::MAX` (`<= 4_294_967_295`) before mutating state, throwing `Error("id_out_of_range")` otherwise. Because `id < next_id` is enforced by `browser-core`, no live ID emitted by `snapshot()` can silently truncate on subsequent bridge calls.

## Explicitly out of scope

Switching bridge ID parameters to `BigInt` (`u64`), changing `browser-core`'s internal `u64` ID width, or adding camelCase aliases.
