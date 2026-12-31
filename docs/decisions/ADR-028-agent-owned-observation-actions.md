# ADR-028 — Agent-owned actions only in `observe_text()`

**Status:** Accepted (issue #50, amending ADR-019 and ADR-024).

## Context

Under ADR-019 (and retained under ADR-024 while gating `back`/`forward` on
`TabPhase::Active`), `Workspace::observe_text()` listed `commit`, `fail`,
`set_title`, and `set_favicon` in each tab's `actions=` field. However, per
ADR-005 and ADR-026, those four events are **host-owned factual reports** of
what the underlying engine actually observed — never agent decisions.

Advertising host reports in `actions=` tells an LLM agent that it may invoke
them next. An agent that picks `commit` or `set_title` records state that
never happened (for example, committing a page that was never loaded or
fabricating page metadata).

## Decision

- **`actions=` advertises only agent-owned tab actions, in fixed order:**

  | Phase | `actions=` |
  |---|---|
  | `Empty` | `navigate` |
  | `Loading` | `navigate,stop` |
  | `Active` | `[back,][forward,]reload,navigate` |

  `back` and `forward` appear only when `can_back` / `can_forward` is true in
  `TabPhase::Active` (preserving ADR-024).
- **Host reports are excluded from `actions=`.** `commit`, `fail`, `set_title`,
  and `set_favicon` are never emitted in `observe_text()`'s `actions=` field.
- **Observation contract, not an authorization boundary.** Excluding host
  reports from `actions=` is strictly an observation-projection contract so
  agents are not prompted to emit engine reports. It is **not** an
  access-control or authorization mechanism. `TabEvent`, `ContainerEvent`,
  `TabEffect`, no-op reasons, session formats, and all `WorkspaceBinding` WASM
  methods remain unchanged because hosts still report engine outcomes through
  those APIs. Preventing an agent from directly invoking host-report methods
  belongs to the host/tool layer that mediates agent calls (consistent with
  ADR-004 and ADR-026).
- **Breaking observation output change.** Consumers parsing or golden-matching
  exact `actions=` strings from `observe_text()` must update to the new lists.
  The ADR-004 boundary, determinism, totality, and session formats are
  unaffected.

## Explicitly out of scope

Splitting host reports and agent actions into separate Rust types or WASM
bindings, enforcing host-side authorization inside `browser-core`, adding
`activate` or container/window-level actions to `actions=`, and page-content
observation.

## Evidence gate

- Golden tests in `crates/browser-core/tests/observation_golden.rs` pinning
  exact `observe_text()` bytes for `Empty`, `Loading`, and all four `Active`
  `back`/`forward` combinations (`neither`, `back` only, `forward` only, both).
- Property tests in `crates/browser-core/tests/property_state_machine.rs`
  asserting exact allowed `actions=` per tab state, rejecting any advertised
  host-report action, proving every advertised action is legal, and verifying
  trailing-field parsing against spoofed `actions=` substrings in titles and
  favicons.
- Node WASM binding tests in `crates/browser-core-wasm/tests/node.rs` asserting
  exact `observe_text()` bytes across all phases and history combinations.
- Existing Rust and Node conformance suites (`host_conformance.rs`,
  `host-conformance.cjs`) passing unmodified to prove host-report APIs remain
  intact.
- All 5 CI jobs green on the exact PR head.
