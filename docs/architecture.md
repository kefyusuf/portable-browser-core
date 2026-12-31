# Architecture

The repository is a **platform-independent browser decision core for agents
and LLMs** (ADR-019): it resolves commands into deterministic decisions and
effect *requests* — it owns no OS APIs, no UI, no WebView, no filesystem, no
networking. Hosts execute; the core decides. Whether the host runs it
headless or as a full browser is the host's choice — the contract is
identical. Every layer is pure, synchronous, and deterministic: the same
event sequence over the same initial state yields identical states and
effects on every platform.

Because an agent reads state every step, the core provides
`Workspace::observe_text()` (ADR-019, amended by ADR-024 and ADR-028): a deterministic,
compact, single-line-safe projection with phase-accurate agent-owned per-tab action lists
and `[active]` markers — the observation is the agent's eyes.

## Crates & layout

```
crates/
  browser-core/        The pure decision core (runtime dependency: url only)
    src/navigation.rs  M1 / ADR-027  address-bar input → Url | Search | Rejection
    src/tab.rs         M2            TabMachine — per-tab lifecycle + session history
    src/container.rs   M3–M6         TabContainer — ordered tab set, titles/favicons,
                                     session format v2
    src/workspace.rs   M7/M15/M17    Workspace — ordered window set, reordering,
                                     workspace session v1, observe_text()
  browser-core-wasm/   The JS/TS bridge (wasm-bindgen; the only crate allowed
                       host dependencies)
fuzz/                  Standalone cargo-fuzz crate outside the workspace (ADR-021)
examples/
  agent-loop.cjs       Deterministic Node agent-loop example over the npm package
```

## Layer diagram

```
Workspace (M7/M15)
  └── ordered TabContainers (M3–M6)
        └── TabMachine (M2)
              └── consumes targets resolved by resolve_navigation (M1)
```

Each layer is total over its events: every (event, state) combination
returns a reasoned outcome — invalid combinations are no-ops with reasons
(`unexpected_event`, `at_boundary`, `unknown_tab`, `index_out_of_range`,
`invalid_title`, `invalid_favicon`, `nothing_to_reload`, `nothing_to_title`,
`nothing_to_favicon`, `unknown_window`, `id_space_exhausted`), never panics.
Routing is id-addressed at every level, so background tabs and windows receive
load reports while something else is visible.

## Core API surface

| Layer | Entry points | Notes |
|---|---|---|
| Navigation (M1 / ADR-027) | `resolve_navigation(&str) -> NavigationDecision` | `Url(String)` is a decision, **not** authorization |
| Tab (M2 / ADR-029) | `TabMachine::handle(TabEvent) -> TabOutcome`, `history()`, `snapshot()`/`from_snapshot()` | `Navigate`/`Commit`/`Fail`/`Stop`/`Back`/`Forward`/`Reload`/`SetTitle`/`SetFavicon`/`ReplaceUrl`; `SnapshotError` implements `Display` + `Error` |
| Container (M3–M6 / ADR-023, ADR-029) | `TabContainer::handle(ContainerEvent)`, `tab_history()`, `to_session_text()`/`from_session_text()` | events address tabs by id; titles/favicons are per history entry (ADR-014/015); `SessionParseError` implements `Display` + `Error` |
| Workspace (M7/M15/M17/ADR-029) | `Workspace::handle(WorkspaceEvent)`, `tab_history()`, `container_next_id()`, `observe_text()`, `to_workspace_text()`/`from_workspace_text()` | `MoveWindow` (ADR-018); single-line-safe `observe_text()` (ADR-019/024/028); embeds container sessions verbatim (ADR-012); error types implement `Display` + `Error` |

Outcomes carry at most one effect request: `TabEffect::StartLoad(url)` — a
request the host executes under its own network policy. A returned URL is
never an authorization (ADR-004).

## JS bridge (M8, M10, M13, M14, ADR-025, ADR-029)

`crates/browser-core-wasm` exposes the same semantics over wasm-bindgen with
the Rust names verbatim (`resolve_navigation`, `WorkspaceBinding`,
`new_window`, `move_window`, `container_navigate`, `container_replace_url`,
`container_history`, …). Event methods are total: invalid events return
`{ noop }` results and never throw. `new_window` and `container_new_tab` guard
their respective `next_id` counters against `u32::MAX` (returning
`noop: "id_space_exhausted"` without mutating state, ADR-029). Query and
session boundary methods (`container_history`, `container_session_text`,
`container_set_session_text`, `workspace_set_session_text`) throw JS `Error`
instances with stable error code messages (`"unknown_window"`, `"unknown_tab"`,
`"malformed_session"`, `"malformed_workspace"`, `"id_out_of_range"`) and
enforce `u32` ID bounds on import. The npm package assembles three release glue
flavors (`nodejs`, `bundler`, `web`) with explicit ESM/CJS sub-manifests, typed
TypeScript snapshot and history interfaces, and an `exports` map (ADR-016/017).

## Session & observation formats

See [docs/session-format.md](session-format.md) for the complete grammar,
escaping table, and validation invariants:

- Container v2 (`browser-core-session\t2`): per-tab lines with
  `url[~title[~favicon]]` entries; readers also accept legacy v1 (mapping a
  v1 tab-level title onto the current entry per ADR-014; empty payloads read
  as absent per ADR-022). (ADR-009, ADR-014, ADR-015.)
- Workspace v1 (`browser-core-workspace\t1`): a header plus per-window
  embedded container blocks verbatim. (ADR-012.)
- Observation text (`Workspace::observe_text()`): single-line-safe prompt
  projection with `[active]` markers and phase-accurate agent-owned `actions=` lists
  (ADR-019, ADR-024, ADR-028).

Both are validated and total: malformed input yields `malformed_session` /
`malformed_workspace`, never a panic. Writers emit v2 / v1 respectively.

## Verification

Local (Rust 1.98.1, pinned in `rust-toolchain.toml`):

```sh
cargo fmt --all -- --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked
cargo deny check
cargo deny --manifest-path fuzz/Cargo.toml check
rustup target add wasm32-unknown-unknown --toolchain 1.98.1
cargo check --workspace --locked --target wasm32-unknown-unknown
```

CI (`.github/workflows/core-ci.yml`) runs the same gates on Linux, macOS,
and Windows; Ubuntu additionally runs `rustdoc`, builds the release cdylib,
runs the Node `wasm-bindgen-test` suite, assembles the npm package, verifies
its structure and TypeScript declarations, runs `smoke.cjs`,
`host-conformance.cjs`, and `examples/agent-loop.cjs`, runs `cargo-deny`
(workspace + `fuzz/`), and runs bounded `cargo-fuzz` campaigns under a
pinned nightly. A weekly scheduled workflow (`.github/workflows/supply-chain.yml`)
audits dependencies proactively. Golden fixtures pin exact bytes and views
per step; count drift guards protect every fixture file.

## Decision records

[ADR-004 through ADR-030](decisions/README.md) under `docs/decisions/` capture
every accepted policy, each with its milestone or issue evidence. New work
starts docs-first: milestone/issue + ADR when semantics change, maintainer
acceptance, then implementation with golden/conformance tests and
revision-bound CI evidence.
