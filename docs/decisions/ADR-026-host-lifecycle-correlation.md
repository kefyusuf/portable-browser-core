# ADR-026 — Host-owned navigation lifecycle correlation and asynchronous conformance

**Status:** Accepted (issue #37, qualifying ADR-005, ADR-009, ADR-019). Amended by [ADR-029](ADR-029-replace-url-history-query-and-u32-guard.md) (defines redirect recording via `TabEvent::ReplaceUrl`).

## Context

`browser-core` is intentionally a pure, deterministic bookkeeping core (ADR-004). ADR-005 defines last-pending-wins navigation (`Navigate`, `Commit`, `Fail`, `Stop`, `Back`, `Forward`, `Reload`) addressed by `(window_id, tab_id)`. Real browser and WebView engines deliver load completion, failure, cancellation, title, and favicon callbacks asynchronously and can emit delayed, out-of-order, or duplicate events after a tab has started a newer navigation, been closed, or had its workspace restored from session text.

Tab identity alone does not identify an individual load attempt. This ADR records where load-attempt correlation lives and defines the host adapter lifecycle contract required for safe asynchronous integration.

## Decision

### 1. Load-attempt correlation belongs to the host adapter, not the core

Accepted M2/ADR-005 core events and effects (`TabEvent`, `TabEffect::StartLoad(String)`) remain unchanged, pure, synchronous, and free of host-assigned correlation IDs.

- **Why:** Correlation IDs are a host-runtime concurrency concern tied to engine handles, cancellation tokens, and IPC queues. Keeping them in the host adapter preserves M2 determinism, session format stability (v2), and zero-overhead synchronous callers while making host concurrency explicit.
- **Host mechanism:** A host adapter maintains a monotonic `generation: u64` (bumped on session restore) and a monotonic `attempt_id: u64` per active load attempt keyed by `(window_id, tab_id)`. Every engine callback is tagged with the `(generation, attempt_id)` captured when the engine load was launched; any callback whose tag does not match the tab's currently active attempt is dropped before consulting the core.

### 2. Event ordering, cancellation, and callback disposition

- **Single serialized core loop:** All mutations to `Workspace` / `WorkspaceBinding` occur on one logical actor/thread. Effects returned by the core (`TabEffect::StartLoad(url)`) are handed to the engine asynchronously; engine callbacks re-enter the serialized loop through the correlation filter.
- **Overlapping loads (superseded attempts):** Because ADR-005 is last-pending-wins, a second `Navigate(url2)` while `url1` is `Loading` overwrites the pending target and returns `StartLoad(url2)`. The host adapter MUST immediately supersede `attempt_1` with `attempt_2` (cancelling `attempt_1` in the engine) and drop all subsequent `commit`, `fail`, `stop`, `title`, and `favicon` callbacks belonging to `attempt_1`. Without host correlation, a late `commit` from `attempt_1` would falsely commit `url2`.
- **Cancellation (`Stop`):** When the agent or user cancels a load, the host submits `TabEvent::Stop`, clears the active `attempt_id`, and aborts the engine load. Late engine failure/abort callbacks for the cancelled attempt are dropped by the host (and rejected as `UnexpectedEvent` if ever sent to the core).
- **Duplicate terminal callbacks:** Once an attempt delivers `Commit` or `Fail`, the host transitions the attempt from pending to settled (clearing its pending `attempt_id`). Duplicate terminal reports are dropped by the host (and independently produce `UnexpectedEvent` in the core).
- **Redirect policy ownership:** Per ADR-004, the host owns HTTP/meta/JS redirects, scheme/SSRF policy, and final URL validation. If the host allows a redirect and does not submit a separate `Navigate`, `Commit` commits the requested target URL; if the host wants the final redirected URL recorded, it resolves and submits it per host policy.
- **Title and favicon attribution:** While a tab is `Loading`, the host only forwards `SetTitle` / `SetFavicon` belonging to the currently active pending `attempt_id` (so metadata travels into the pending entry at `Commit`). While `Active`, the host only forwards metadata belonging to the currently active committed document generation/attempt. Stale metadata from superseded attempts is dropped.

### 3. History traversal (`Back` / `Forward`) vs. fresh navigation and reload

M2 distinguishes history traversal from pending loads:

| Event | Resulting core phase | Effect emitted | Expected host callback handling |
|---|---|---|---|
| `Navigate(url)` | `Loading` (`Fresh`) | `StartLoad(url)` | Track as **pending load**; report `Commit` / `Fail` / `Stop`. |
| `Reload` | `Loading` (`Reload`) | `StartLoad(current_url)` | Track as **pending load**; report `Commit` / `Fail` / `Stop`. |
| `Back` / `Forward` | `Active` (cursor moved immediately, `pending = None`) | `StartLoad(target_url)` | Track as **history traversal load**; do **not** send `Commit` on completion or `Fail` on load error. |

When a history traversal load **fails** in the engine, the core remains `Active` at the moved cursor (the history entry still exists). The host renders its own error UI or initiates recovery (e.g., `Reload` or another traversal) without emitting `Fail` (which would be an `UnexpectedEvent` no-op).

### 4. Close/reopen and post-session-restore lifecycle

- **Close/reopen:** Closing a tab or window immediately drops its correlation entry and cancels any engine work. Because core IDs are sequential and never reused, late callbacks for closed IDs are dropped by the host and would also yield `UnknownTab` / `UnknownWindow` in the core.
- **Session restore:** Restoring via `from_workspace_text` / `workspace_set_session_text` (or container-level restore) replaces core state synchronously while all persistence I/O remains outside the core. The host MUST:
  1. Increment `generation` and cancel/invalidate all pre-restore engine operations and callback tokens.
  2. Reconcile restored tabs whose phase is `Loading` (which have no surviving engine operation after restart) using one of two explicit host policies:
     - **Resume:** Launch a fresh engine load for `tab.pending_url` bound to a new `(generation, attempt_id)` so completion reports `Commit`/`Fail` normally.
     - **Settle/Abort:** Immediately submit `TabEvent::Stop` so the tab settles to `Active` (last committed entry) or `Empty` before handing `observe_text()` to the agent.
  3. Load restored `Active` tabs' `current_url` (eagerly or lazily) as non-pending restore loads (no `Commit` emitted on completion).

## Explicitly out of scope

Adding correlation tokens to `TabEvent` / `TabEffect` (a breaking core schema change), implementing a real WebView/Chromium/Playwright adapter, networking, DOM access, or adding clocks/randomness to `browser-core`.

## Evidence gate

Deterministic synthetic asynchronous-host conformance tests in both Rust (`crates/browser-core/tests/host_conformance.rs`) and Node over the assembled npm package (`crates/browser-core-wasm/tests/host-conformance.cjs`, executed in CI), covering overlapping loads, cancellation, delayed/duplicate reports, history traversal (success and failure), close/reopen, and session restore (both resume and settle policies).
