# ADR-023 — Container routing and parser/snapshot invariants

**Status:** Accepted (issue #29).

## Context

An industry-norm audit identified three invariant gaps at the container and parser boundaries:

1. `ContainerEvent::Tab(id, TabEvent::SetTitle | SetFavicon)` delegated straight to `TabMachine::handle`, bypassing `ContainerEvent::SetTitle` / `SetFavicon`'s ASCII control-byte and ADR-022 empty-string checks and breaking save → restore round-trip guarantees.
2. `TabContainer::from_session_text` and `Workspace::from_workspace_text` accepted `next_id == 0` and `id == 0` (violating 1-based sequential identities), and `new_tab` / `new_window` performed unchecked `self.next_id += 1` (panicking in debug or wrapping to `0` in release when restored with `next_id == u64::MAX`).
3. `TabMachine::from_snapshot` accepted non-empty `entries` with `cursor: None`, producing an inconsistent `Active` phase with `current_url: None`.

## Decision

- **Single validation path at the container boundary.** `TabContainer::route` delegates `TabEvent::SetTitle` and `TabEvent::SetFavicon` to `set_title` / `set_favicon`, so all container-level paths enforce the ADR-022 empty-string and ASCII control-byte rules identically. Directly-driven `TabMachine` users remain unaffected per ADR-022.
- **1-based IDs and total counter exhaustion.** `from_session_text` and `from_workspace_text` reject `next_id == 0` and any slot/window `id == 0`. `TabContainer::new_tab` and `Workspace::new_window` advance `next_id` with `checked_add(1)`; at `u64::MAX`, they return `ContainerNoOpReason::IdSpaceExhausted` (`"id_space_exhausted"`) / `WorkspaceNoOpReason::IdSpaceExhausted` (`"id_space_exhausted"`) without mutating state or panicking.
- **Snapshot cursor/entries biconditional.** `TabMachine::from_snapshot` rejects `!entries.is_empty() && cursor.is_none()` with `SnapshotError`, enforcing `cursor.is_some() == !entries.is_empty()`.

## Explicitly out of scope

Machine-level string validation for direct `TabMachine` callers, session format version bumps, and JS bridge ID width policy (handled in #31).
