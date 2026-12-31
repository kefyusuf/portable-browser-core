# Changelog

All notable changes to the portable browser decision core. Milestone evidence
(PR number, accepted head, CI run) is recorded per entry and in each
milestone document under `docs/milestones/`.

## Unreleased

## 0.1.0 (2026-12-31)

- **npm `0.1.0` package preparation (#58, ADR-030):** Recorded npm-only
  publishing policy (`portable-browser-core`; Rust crates stay `publish = false`
  with exact pins), `0.x` versioning and session-compatibility rules, and
  maintainer-published CI tarball handoff; removed `"private"` from
  `crates/browser-core-wasm/npm/package.json`; added `./web` and `./bundler`
  subpath exports; added `npm/README.md` and `npm/THIRD-PARTY-NOTICES.txt`
  (Rust 1.98.1 standard library, 2 std-bundled crates, and 34 compiled Cargo
  runtime crates); added `packed-install.cjs`, CI `npm pack` +
  tarball artifact upload, and `docs/releasing.md`; corrected bundler guidance
  in `docs/webview-integration.md`.
- **ReplaceUrl, history query, and `u32` allocation guard (#56, ADR-029):**
  Amended ADR-005, ADR-025, and ADR-026: added `TabEvent::ReplaceUrl(String)`
  (and `container_replace_url`) to replace only the current entry's URL in
  `Active` without disturbing title, favicon, cursor, or forward history; added
  read-only `TabMachine::history()`, `TabContainer::tab_history()`,
  `Workspace::tab_history()`, `Workspace::container_next_id()`, and WASM
  `container_history(window, tab)` with TypeScript `TabHistory` interfaces;
  guarded `WorkspaceBinding::new_window` and `container_new_tab` per counter at
  `u32::MAX` (`noop: "id_space_exhausted"`); simplified `examples/http-host/`
  using the new APIs (removing the redirect-gap exception from the 1,200-run
  random comparison) and hardened `shared/render.mjs` for VT/FF/FS/GS/RS/NEL
  line separators.
- **HTTP-only example host comparison (#54, no ADR — no semantics):** Added
  `examples/http-host/` implementing the same resumable multi-tab reading
  session twice (`core-host.mjs` over `portable-browser-core` and
  `plain-host.mjs` in plain JavaScript) with shared guarded fetch/HTML/render
  modules, a shared behavior suite, and a 1,200-sequence seeded random
  comparison; recorded measurements, workarounds, gaps, and recommendation in
  `docs/notes/http-host-findings.md` (local measurement only; core crates
  unmodified).
- **CDP spike against real Chromium (#51, no ADR — no semantics):** Added
  disposable zero-dependency CDP measurement harness under `spikes/cdp/` and
  recorded 3-run raw findings, core API gaps, and architectural recommendation
  in `docs/notes/cdp-spike-findings.md` (local measurement only; core crates
  unmodified).
- **Breaking — Agent-owned actions only in `observe_text()` (#50, ADR-028):**
  Amended ADR-019 and ADR-024 so per-tab `actions=` in
  `Workspace::observe_text()` advertises only agent-owned actions (`Empty`:
  `navigate`; `Loading`: `navigate,stop`; `Active`:
  `[back,][forward,]reload,navigate`) and no longer lists host-owned engine
  reports (`commit`, `fail`, `set_title`, `set_favicon`). `TabEvent`,
  `ContainerEvent`, `TabEffect`, no-op reasons, session formats, and WASM
  methods are unchanged; host-side enforcement of agent vs. engine call
  boundaries remains the host's responsibility.

## Post-M22 Hardening & Conformance (2026-12-30)

Industry-standards audit follow-ups across security, semantics, packaging,
host conformance, CI/CD, and Rust API ergonomics:

- **Supply-chain & CI (#27, #33):** Bumped `url` to `=2.5.9` (resolving
  `RUSTSEC-2026-0592`) and refreshed yanked/vulnerable transitive dev deps;
  added weekly scheduled `cargo-deny` workflow (`supply-chain.yml`), pinned
  CI CLI installs (`cargo-deny`, `cargo-fuzz`), audited `fuzz/` (`fuzz/deny.toml`
  and Dependabot), isolated the `wasm-bindgen` trio in Dependabot, and added
  a `RUSTDOCFLAGS="-D warnings" cargo doc` CI gate. (PRs #38, #45.)
- **Parser totality & container invariants (#28, #29, ADR-023):** Guarded
  `Workspace::from_workspace_text` embedded `tab_count` arithmetic with
  `checked_add`, closed the `ContainerEvent::Tab(SetTitle | SetFavicon)`
  validation bypass, rejected zero IDs / cursor-less non-empty snapshots,
  and added total `IdSpaceExhausted` handling at `u64::MAX`. (PRs #39, #40.)
- **Observation hardening (#30, ADR-024):** Gated `back`/`forward` in
  `observe_text()` on `TabPhase::Active`, escaped control characters across
  URLs/titles/favicons, and added trailing `[active]` markers on active tabs.
  (PR #41.)
- **WASM/npm packaging & bridge parity (#31, #32, ADR-025):** Aligned
  session methods to throw genuine JS `Error` instances with stable codes,
  exposed `move_window`, enforced `u32` ID bounds at session import, emitted
  ESM/CJS sub-manifests (`pkg/{nodejs,bundler,web}/package.json`), added
  typed TypeScript snapshot interfaces, switched CI packaging to `--release`,
  and exercised `exports` at runtime via `require('../pkg')`. (PRs #42, #43.)
- **Async host lifecycle & conformance (#37, ADR-026):** Specified
  host-owned `(generation, attempt_id)` correlation, history traversal vs.
  pending load semantics, and post-restore reconciliation in
  `docs/webview-integration.md`, backed by synthetic Rust and Node
  conformance suites (`host_conformance.rs`, `host-conformance.cjs`). (PR #44.)
- **Rust API, performance, property testing & ADR-027 (#34, #36, #35):**
  Implemented `Display` + `std::error::Error`, added `#[must_use]` and
  doc-tests, moved parser duplicate checks to $O(n)$ `HashSet` with zero-join
  embedded parsing, added `proptest` state-machine tests and upgraded fuzz
  oracles, ruled ADR-027 URL edge cases (bare IPv6, prose colons, outer
  control bytes, bare IDN), and reconciled documentation/workspace hygiene
  (including quick-start examples in `README.md`, `docs/decisions/README.md`
  ADR index, and `docs/session-format.md` wire specification; no ADR — no
  semantics). (PRs #46, #47, #48.)

## M21 — Fuzz targets (2026-11-16)

Coverage-guided fuzzing (cargo-fuzz, ADR-021) over the core's three text
surfaces with totality and canonical round-trip oracles, golden-fixture
seeds, and a bounded ubuntu CI campaign under a pinned nightly. The first
campaigns triaged two findings: the parsers pre-allocated from untrusted
header counts (an allocation abort on hostile input — fixed: hint removed,
rejection cases pinned) and the session format cannot represent an empty
title (save → restore drops `Some("")` — ruled empty ≡ absent in M22,
ADR-022). (PR #24, head `0e27262`, ADR-021.)

## M22 — Empty title/favicon ruling (2026-11-16)

The semantics ruling resolving the M21 fuzz gate's second finding
(ADR-022): an empty title or favicon is absent. `SetTitle("")` /
`SetFavicon("")` become `invalid_title` / `invalid_favicon` reasoned
no-ops; a v1 `t:` payload that unescapes to empty reads as `None`. Format
v2 unchanged; the minimized finding is pinned as a round-trip regression.
(PR #25, head `05dbb73`, ADR-022.)

## M20 — Industry-norm alignment (2026-11-16)

Community-standard files (`SECURITY.md`, `CONTRIBUTING.md`,
`CODE_OF_CONDUCT.md`, issue/PR templates), supply-chain CI (`cargo deny
check`, SHA-pinned actions, `rust-cache`, workflow concurrency, Dependabot),
workspace manifest inheritance, the exact-pinned `wasm-bindgen-test`, and
the nested-`types` npm exports map (ADR-020 records the dependency pinning
policy). Evidence hygiene: CHANGELOG head hashes corrected (M6/M7/M8) and
the missing M18 entry added. (PR #20, head `8ef1b89`, ADR-020.)

## M19 — License and WebView integration guide (2026-10-31)

MIT license adopted (`LICENSE`, crate manifests, npm manifest) and a WebView
integration guide added (`docs/webview-integration.md`): the observe →
decide → act → execute loop, engine callback mapping, and session restore.
(M19, no ADR — no semantics.)

## M18 — Agent loop example (2026-10-31)

`examples/agent-loop.cjs` — a deterministic Node example over the assembled
package demonstrating the intended integration pattern: observe → decide →
act → host effects, with reasoned no-ops shown as tool errors the agent reads
and adapts to, and the observation text printed after each state change.
(PR #18, head `faa4b0e`.)

## M17 — Agentic purpose and the observation text (2026-10-29)

The project purpose becomes first-class: the core is the browser decision
layer for agents and LLMs; headless vs headed is the host's choice.
`Workspace::observe_text()` — a deterministic, token-efficient observation
with phase-derived per-tab action lists — exposed over the bridge as
`observe_text()`. (PR #17, head `e9afe27`, ADR-019.)

## M16 — Documentation consolidation (2026-10-29)

`CHANGELOG.md` (this file) and `docs/architecture.md` — crate map, layer
diagram, API surface, verification instructions. (PR #16, head `c642b29`.)

## M15 — Window reordering (2026-10-29)

`WorkspaceEvent::MoveWindow(id, to_index)` — the tab-reordering rule
(ADR-007) applied verbatim at the window level: identity separated from
position, activation follows the id, `unknown_window`/`index_out_of_range`
reasoned no-ops, close-activation on current positions after a reorder.
(PR #15, head `4afe22d`, ADR-018.)

## M14 — Browser target outputs (2026-10-29)

The npm package assembles `pkg/nodejs/`, `pkg/bundler/`, and `pkg/web/` from
one cdylib build; the manifest gains the standard conditional `exports` map;
a structural verification script proves every target's artifact shape. Browser
E2E stays with the WebView adapter milestone. (PR #14, head `df83d62`,
ADR-017.)

## M13 — npm packaging preparation (2026-10-29)

The bridge becomes a real npm artifact: checked-in manifest, `pkg/` assembly
via the pinned `wasm-bindgen-cli` (`--target nodejs`), and a Node smoke test
over the assembled package. Binding id parameters narrowed to `u32` (plain JS
Numbers); the JS surface uses the Rust names verbatim. (PR #13, head
`c45be01`, ADR-016.)

## M12 — Per-entry favicons (2026-10-29)

Favicons mirror the ADR-014 title model: `Entry.favicon`,
`SetFavicon` with identical phase retargeting, session v2 entry fields
extended to `url[~title[~favicon]]`, M8 snapshot gains `favicon` additively.
(PR #12, head `62f0cbf`, ADR-015.)

## M11 — Per-history-entry titles (2026-10-29)

Titles move into history: `Entry { url, title }`; `SetTitle` retargets by
phase (pending title travels into commit; `nothing_to_title` in `Empty`);
post-commit the displayed title is the new entry's until reported; session
format v2 (`browser-core-session\t2`, entries as `url~title`, readers accept
v1). Corrects the M5 approximation over accepted semantics. (PR #11, head
`b32dcdb`, ADR-014.)

## M10 — Workspace session over the JS bridge (2026-10-28)

`WorkspaceBinding.workspace_session_text()` / `workspace_set_session_text(text)` —
the ADR-012 workspace format exposed 1:1 over the bridge. (PR #10, head
`1a4a83b`, ADR-013.)

## M9 — Workspace session format (2026-10-28)

`Workspace::to_workspace_text` / `from_workspace_text` — the whole workspace
serialized as a thin envelope embedding the M6 container format verbatim.
(PR #9, head `f97e108`, ADR-012.)

## M8 — WASM host binding (2026-10-27)

`crates/browser-core-wasm`: `resolve_navigation` and a flat `WorkspaceBinding`
over `wasm-bindgen`, total semantics carried across (`{ noop }` results, never
throws); CI gains a Node-executed wasm-bindgen-test suite and packaging steps.
First host adapter — extends the core's stop-boundary. (PR #8, head
`fec6208`, ADR-011.)

## M7 — Window set (2026-10-27)

`Workspace` — an ordered set of containers with deterministic window ids,
close-activation (right-else-left), and id-addressed routing of container
events. (PR #7, head `caa01b9`, ADR-010.)

## M6 — Session persistence (2026-10-27)

`TabContainer::to_session_text` / `from_session_text` — format v1 with
escaping and structural validation; `TabSnapshot`/`from_snapshot` expose full
machine state; `SetTitle` rejects control-byte titles. (PR #6, head
`d4dd983`, ADR-009.)

## M5 — Host-reported tab titles (2026-10-27)

`ContainerEvent::SetTitle` — host-reported display titles as container state;
the last reported value persists across navigation (superseded by M11's
per-entry model). (PR #5, head `69fab1f`, ADR-008.)

## M4 — Tab reordering (2026-10-27)

`ContainerEvent::MoveTab(id, to_index)` — identity separated from position,
activation follows the id, `index_out_of_range` no-ops, close-activation on
current positions. (PR #4, head `81d5b72`, ADR-007.)

## M3 — Tab container (2026-10-26)

`TabContainer` — an ordered set of M2 machines: deterministic sequential ids,
`NewTab`/`CloseTab`/`Activate`/routed `Tab(id, event)` events, id-addressed
load reports, full `ContainerView`. (PR #3, head `8afca7f`, ADR-006.)

## M2 — Tab state machine (2026-10-26)

`TabMachine` — per-tab lifecycle (`Empty`/`Loading`/`Active`) and session
history (back/forward/reload) over host-reported events; total event
handling; golden transition scenarios. (PR #2, head `fb1a22c`, ADR-005.)

## M1 — Navigation decision core (2026-10-25)

`resolve_navigation(&str)` → `Url`/`Search`/`Rejection`: deterministic
address-bar classification with WHATWG hazard guards; 30-row golden fixture;
3-OS CI + WASM compile check. (PR #1, head `9779823`, ADR-004.)

## M0 — Repository bootstrap (pre-2026-10-25)

Scope boundary and ADR discipline established: the core resolves commands
into decisions/effects and owns no OS APIs, UI, WebView, filesystem, or
networking.
