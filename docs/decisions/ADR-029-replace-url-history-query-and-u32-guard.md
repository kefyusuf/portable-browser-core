# ADR-029 — `ReplaceUrl`, read-only history query, and `u32` allocation guard

**Status:** Accepted (issue #56, amending ADR-005, ADR-025, and ADR-026).

## Context

The HTTP-only host comparison (#54, `docs/notes/http-host-findings.md`) surfaced
three concrete gaps before preparing a `0.1` release:

1. **Redirects on committed or in-flight loads:** Under ADR-005 and ADR-026, a
   host had no clean way to record a final redirected URL without either
   rewriting a pending load with `Navigate` (which destroys reload semantics
   and truncates forward history on commit) or failing to update the URL on
   redirected reloads, back/forward traversals, and post-restore loads.
2. **History inspection through the JS bridge:** `TabSummary` intentionally
   omits full history to keep per-event snapshots compact, but hosts that
   inspect or assert tab history had to parse `container_session_text()`
   manually.
3. **`u32` ID overflow on live allocation in `browser-core-wasm`:** ADR-025
   validated `next_id <= u32::MAX` on session import, but did not guard
   subsequent `new_window` or `container_new_tab` calls. Starting from
   `next_id = u32::MAX` (`4_294_967_295`), one allocation produced tab/window
   ID `4_294_967_295` and advanced `next_id` to `4_294_967_296` (failing
   re-import), or if allowed to continue would emit an ID `> u32::MAX` that
   silently truncated when passed back across the `u32` JS bridge.

## Decision

### 1. `TabEvent::ReplaceUrl(String)` (amends ADR-005 and ADR-026)

- **Semantics:**
  - In `TabPhase::Active`: replaces **only** the `url` of the history entry at
    the current cursor. History length, cursor position, all other entries
    (including forward entries), and the current entry's `title` and `favicon`
    remain unchanged. Effect is always `TabEffect::None`.
  - In `TabPhase::Loading` or `TabPhase::Empty`: no-op with
    `NoOpReason::UnexpectedEvent` and `TabEffect::None`.
  - **No URL validation:** consistent with `TabEvent::Navigate`, `ReplaceUrl`
    does not re-parse or validate the URL string. Hosts own URL resolution,
    redirect allowlists, and SSRF policy (ADR-004).
- **Why `ReplaceUrl` instead of a URL argument on `Commit`:**
  - `Commit` is invalid while a `Back` or `Forward` load is running, because
    ADR-005 moves the cursor immediately and leaves the tab in `TabPhase::Active`
    with `pending = None` (and the same applies to post-restore loads of
    already-committed `Active` tabs).
  - Adding a URL argument to `Commit` would only cover `Fresh` and `Reload`
    loads and would be a breaking change to `TabEvent::Commit` and
    `container_commit`.
  - `ReplaceUrl` covers **every** redirect case uniformly while leaving
    `Commit` unchanged:
    - Fresh navigation redirect: `Commit`, then `ReplaceUrl(final_url)` if
      `final_url != requested_url`.
    - Reload redirect: `Commit`, then `ReplaceUrl(final_url)` if
      `final_url != requested_url`.
    - Back / Forward redirect: `ReplaceUrl(final_url)` if
      `final_url != entry_url` (no `Commit`).
    - Post-restore `Active` load redirect: `ReplaceUrl(final_url)` if
      `final_url != entry_url` (no `Commit`).
- **Host-report event:** `ReplaceUrl` is a host-reported engine fact, not an
  agent-owned action, so it is never advertised in `observe_text()`'s
  `actions=` field (consistent with ADR-028).
- **Bridge exposure:** `WorkspaceBinding::container_replace_url(window: u32, tab: u32, url: &str) -> WorkspaceSnapshot`
  delegates to `ContainerEvent::Tab(tab, TabEvent::ReplaceUrl(url))` and
  follows the total event-method contract (returns a snapshot with `noop`,
  never throws).

### 2. Read-only history query and `next_id` accessors (amends ADR-025)

- **`browser-core`:**
  - `TabContainer::tab_history(&self, tab: u64) -> Option<TabHistory>` and
    `Workspace::tab_history(&self, window: u64, tab: u64) -> Result<TabHistory, TabHistoryError>`
    return a read-only `TabHistory { entries: Vec<EntrySnapshot>, cursor: Option<usize> }`
    (oldest first) without exposing `TabMachine` internals.
  - `Workspace::container_next_id(&self, window: u64) -> Option<u64>` returns
    the addressed window container's `next_id` counter.
  - Internal `u64` IDs and v1/v2 session text formats are unchanged.
- **`browser-core-wasm`:**
  - `WorkspaceBinding::container_history(window: u32, tab: u32) -> TabHistory`
    returns `{ entries: { url, title, favicon }[], cursor: number | null }`
    (oldest first) with matching TypeScript interfaces (`TabHistoryEntry`,
    `TabHistory`).
  - Follows the ADR-025 query/session error contract: throws a JS `Error` with
    message `"unknown_window"` or `"unknown_tab"` without mutating state.
  - `TabSummary` in `WorkspaceSnapshot` is unchanged; history is fetched on
    demand via `container_history`.

### 3. `u32` allocation guard in `browser-core-wasm` (amends ADR-025)

- Before delegating `new_window()` to `browser-core`, `WorkspaceBinding`
  checks `self.workspace.next_id()`. If it is `>= u64::from(u32::MAX)`, the
  bridge returns the current snapshot with `noop: "id_space_exhausted"` and
  `effect: { type: "none" }` without mutating state.
- Before delegating `container_new_tab(window, initial)` to `browser-core`,
  `WorkspaceBinding` looks up `self.workspace.container_next_id(u64::from(window))`.
  - If the window does not exist, it delegates normally so the call still
    reports `noop: "unknown_window"`.
  - If that window's `next_id >= u64::from(u32::MAX)`, the bridge returns the
    current snapshot with `noop: "id_space_exhausted"` and
    `effect: { type: "none" }` without mutating state.
- **Per-counter isolation:** Each call checks only the counter it would
  consume, never `max_container_next_id()`. Exhausting tab IDs in one window
  does not block tab creation in another window or window creation in the
  workspace.
- **Boundary invariant:** With `next_id = u32::MAX - 1` (`4_294_967_294`),
  one more allocation succeeds (assigning ID `4_294_967_294` and advancing
  `next_id` to `u32::MAX`), the next allocation is refused with
  `id_space_exhausted`, and the resulting session text still satisfies
  `fits_u32_counter` (`<= u32::MAX`) on restore.

### 4. `stop` during `Back` / `Forward` remains unsupported in 0.1

Under ADR-005, `Back` and `Forward` move the cursor immediately and keep the
tab in `TabPhase::Active` with `pending = None`, so `TabEvent::Stop` returns
`UnexpectedEvent`. Changing `Back`/`Forward` to enter `Loading` would alter
ADR-005's core state machine and session model and is deferred past `0.1`.
Hosts that need to cancel an in-flight history traversal load abort their own
network/engine request and drop its late callbacks; the core continues to
report the tab as `Active` at the moved cursor.

## Explicitly out of scope

Changing `TabEvent::Commit`, adding `PendingSnapshot` variants for history
traversal, making `Stop` valid during `Back`/`Forward`, widening JS bridge IDs
to `BigInt` (`u64`), changing session text formats, or adding history arrays
to `TabSummary`.

## Evidence gate

- `browser-core` golden tests (`tests/tab_golden.rs`, `tests/golden/tab_transitions.tsv`)
  and property tests (`tests/property_state_machine.rs`) covering `ReplaceUrl`
  in all phases, history preservation, verbatim URLs, and read-only accessors.
- `browser-core-wasm` Node tests (`tests/node.rs`) and assembled-package smoke
  tests (`tests/smoke.cjs`) covering `container_replace_url`,
  `container_history`, and `u32::MAX - 1` boundary + restore + cross-window
  isolation for both windows and tabs.
- `examples/http-host/` shared behavior suite and 1,200-sequence seeded random
  comparison passing with zero redirect-gap exceptions.
- All 5 CI jobs green on the exact PR head.
