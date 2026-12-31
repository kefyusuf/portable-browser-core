# Architecture Decision Records (ADRs)

Every semantic or tooling policy in `portable-browser-core` is recorded here
before or alongside implementation. Next available number: **`ADR-031`**.

| ADR | Title | Status | Scope / Relationships |
|---|---|---|---|
| [ADR-004](ADR-004-navigation-resolution-policy.md) | M1 navigation resolution | Accepted | Frozen core boundary (no I/O, no OS APIs); amended by ADR-027 |
| [ADR-005](ADR-005-tab-state-machine.md) | M2 tab state machine | Accepted | Per-tab lifecycle & history; qualified by ADR-026, amended by ADR-029 |
| [ADR-006](ADR-006-tab-container.md) | M3 tab container | Accepted | Ordered tab strip, sequential 1-based IDs, close-activation policy |
| [ADR-007](ADR-007-tab-reordering.md) | M4 tab reordering | Accepted | `MoveTab` — identity separated from strip position |
| [ADR-008](ADR-008-tab-titles.md) | M5 host-reported tab titles | Superseded | Superseded by ADR-014 (per-history-entry titles) |
| [ADR-009](ADR-009-session-persistence.md) | M6 session persistence | Accepted | Container session text format v1; extended to v2 by ADR-014/015, hardened by ADR-022/023 |
| [ADR-010](ADR-010-workspace.md) | M7 workspace (window set) | Accepted | Ordered window set over `TabContainer`s |
| [ADR-011](ADR-011-wasm-binding.md) | M8 WASM host binding | Accepted | Thin `browser-core-wasm` bridge; refined by ADR-016, ADR-025 |
| [ADR-012](ADR-012-workspace-session.md) | M9 workspace session format | Accepted | Workspace envelope v1 embedding container blocks verbatim |
| [ADR-013](ADR-013-workspace-binding-session.md) | M10 workspace session over JS bridge | Accepted | `workspace_session_text` / `workspace_set_session_text` |
| [ADR-014](ADR-014-per-entry-titles.md) | M11 per-history-entry titles | Accepted | Supersedes ADR-008; introduces container session format v2 (`url~title`) |
| [ADR-015](ADR-015-entry-favicons.md) | M12 per-entry favicons | Accepted | Extends v2 entries to `url[~title[~favicon]]` |
| [ADR-016](ADR-016-npm-packaging.md) | M13 npm packaging (preparation) | Accepted | `wasm-bindgen-cli`, snake_case JS names, `u32` ID params; publishing policy set in ADR-030 |
| [ADR-017](ADR-017-browser-targets.md) | M14 browser target outputs | Accepted | `nodejs`, `bundler`, `web` targets + `exports` map; subpath exports added in ADR-030 |
| [ADR-018](ADR-018-window-reordering.md) | M15 window reordering | Accepted | `MoveWindow` in core; bridge parity added in ADR-025 |
| [ADR-019](ADR-019-agentic-observation.md) | M17 agentic purpose & observation text | Accepted | `Workspace::observe_text()`; amended by ADR-024, ADR-028 |
| [ADR-020](ADR-020-dependency-pinning.md) | M20 dependency pinning policy | Accepted | Exact pins while unpublished, `wasm-bindgen` trio lockstep; crates stay unpublished per ADR-030 |
| [ADR-021](ADR-021-fuzz-tooling.md) | M21 fuzz tooling and surfaces | Accepted | Standalone `fuzz/` crate, pinned nightly, 3 text-surface harnesses |
| [ADR-022](ADR-022-empty-title-ruling.md) | M22 empty title and favicon ≡ absent | Accepted | Empty title/favicon rejected as reasoned no-ops; legacy empty `t:` reads as `None` |
| [ADR-023](ADR-023-container-and-snapshot-invariants.md) | Container routing & parser/snapshot invariants | Accepted | Closes `ContainerEvent::Tab` bypass, rejects 0 IDs & cursorless entries, adds `IdSpaceExhausted` |
| [ADR-024](ADR-024-observation-hardening.md) | Observation action accuracy, escaping & active tab | Accepted | Amends ADR-019: gates `back`/`forward` on `Active`, escapes control chars, adds `[active]` tab marker; amended by ADR-028 |
| [ADR-025](ADR-025-wasm-bridge-contract.md) | WASM bridge error contract, `move_window` & `u32` bounds | Accepted | Refines ADR-011/016/018: session methods throw JS `Error`, adds `move_window`, enforces `u32` bounds on import; amended by ADR-029 |
| [ADR-026](ADR-026-host-lifecycle-correlation.md) | Host-owned lifecycle correlation & async conformance | Accepted | Qualifies ADR-005/009: host `(generation, attempt_id)` correlation, history traversal vs pending loads, post-restore lifecycle; amended by ADR-029 |
| [ADR-027](ADR-027-navigation-edge-cases.md) | Navigation classification edge-case rulings | Accepted | Amends ADR-004: bare IPv6, multi-word prose colons, outer ASCII control bytes, bare IDN policy |
| [ADR-028](ADR-028-agent-owned-observation-actions.md) | Agent-owned actions only in `observe_text()` | Accepted | Amends ADR-019/024: excludes host reports (`commit`, `fail`, `set_title`, `set_favicon`) from `actions=` |
| [ADR-029](ADR-029-replace-url-history-query-and-u32-guard.md) | `ReplaceUrl`, history query & `u32` allocation guard | Accepted | Amends ADR-005/025/026: adds `TabEvent::ReplaceUrl`, `container_history`, and per-counter `u32` allocation guard |
| [ADR-030](ADR-030-npm-publishing-policy.md) | npm publishing policy (`0.x`) | Accepted | Amends ADR-016/017/020: npm-only `portable-browser-core`, `0.x` versioning, CI tarball handoff, `./web` and `./bundler` subpaths |
