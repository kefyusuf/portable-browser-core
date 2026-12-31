# Portable Browser Core

A platform-independent browser decision core for **agents and LLMs**:
deterministic navigation resolution, per-tab lifecycle and history, a tab
strip with session persistence, and a window set — pure and synchronous in
Rust, bridged to JavaScript/TypeScript via WASM. Whether the host runs it
headless or as a full browser is the host's choice; the core returns decisions
and effect requests, hosts execute and correlate engine callbacks
(ADR-004, ADR-026). The agent's eyes are the observation text
(`observe_text()`, ADR-019, ADR-024, ADR-028).

**Status:** `0.1.0` npm package (`portable-browser-core`) prepared (`ADR-004`–`ADR-030`). Navigation core, tab machine, tab strip, sessions, window set, JS/WASM bridge (`nodejs`/`bundler`/`web` with `./web` and `./bundler` subpaths), observation hardening, synthetic async-host conformance, supply-chain CI, property testing, fuzzing, and CI tarball verification are accepted and CI-verified. Rust crates remain `publish = false` (git dependency); see [ADR-030](docs/decisions/ADR-030-npm-publishing-policy.md).

## Quick start

### JavaScript / TypeScript (`portable-browser-core` on npm)

```sh
npm install portable-browser-core
```

```js
// Node.js (ESM `import` or CommonJS `require`):
import { resolve_navigation, WorkspaceBinding } from 'portable-browser-core';

const decision = resolve_navigation('example.com'); // { kind: 'url', value: 'https://example.com/', reason: null }
const workspace = new WorkspaceBinding();
workspace.new_window();
const loading = workspace.container_new_tab(1, decision.value); // loading.effect -> { type: 'start_load', url: ... }
workspace.container_commit(1, 1);
console.log(workspace.observe_text());
```

> In browsers and bundlers such as Vite or esbuild, import
> `portable-browser-core/web` and call `await init()` once before invoking
> exports (the main entry resolves to the same `web` build in browsers) — see
> [docs/webview-integration.md](docs/webview-integration.md).

### Rust (`browser-core`, git dependency)

Both Rust crates stay `publish = false` on crates.io (ADR-030). Depend on a
release tag via Git in `Cargo.toml`:

```toml
[dependencies]
browser-core = { git = "https://github.com/kefyusuf/portable-browser-core", tag = "v0.1.0" }
```

```rust
use browser_core::{
    resolve_navigation, ContainerEvent, NavigationDecision, TabEffect, TabEvent, Workspace,
    WorkspaceEvent,
};

let decision = resolve_navigation("example.com");
let NavigationDecision::Url(url) = decision else {
    unreachable!("bare hostname resolves to https URL");
};

let mut workspace = Workspace::new();
workspace.handle(WorkspaceEvent::NewWindow);
let opened = workspace.handle(WorkspaceEvent::Container(
    1,
    ContainerEvent::NewTab(Some(url)),
));
assert_eq!(opened.effect, TabEffect::StartLoad("https://example.com/".into()));

// Host executes the load and reports completion back to the core:
workspace.handle(WorkspaceEvent::Container(1, ContainerEvent::Tab(1, TabEvent::Commit)));
println!("{}", workspace.observe_text());

// Pure session round-trip (host owns storage I/O):
let saved = workspace.to_workspace_text();
let restored = Workspace::from_workspace_text(&saved)?;
assert_eq!(restored, workspace);
```

## Documentation

| Document | Contents |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Crate map, layer diagram, API surface, verification gates |
| [docs/webview-integration.md](docs/webview-integration.md) | Observe → decide → act → execute loop, async host correlation (ADR-026), `web/` init |
| [docs/session-format.md](docs/session-format.md) | Container v2 / legacy v1, workspace v1, escaping, invariants, and `observe_text()` grammar |
| [docs/decisions/README.md](docs/decisions/README.md) | Index of all Architecture Decision Records (`ADR-004`–`ADR-030`) |
| [docs/releasing.md](docs/releasing.md) | Maintainer npm release checklist (CI tarball handoff, ADR-030) |
| [examples/agent-loop.cjs](examples/agent-loop.cjs) | Runnable deterministic Node agent-loop example |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Toolchain, verification gates, ADR/PR workflow, dependency policy |
| [SECURITY.md](SECURITY.md) | Private vulnerability reporting, in-scope surfaces, totality contract |
| [CHANGELOG.md](CHANGELOG.md) | Full milestone and hardening history |

## Frozen boundary

- Core (`crates/browser-core`): deterministic input → decision/effect request. No OS APIs, WebView, browser UI, networking, filesystem, clocks, randomness, or persistence I/O (ADR-004).
- Host execution (network fetches, redirects, WebView rendering, load-attempt correlation, and session storage I/O) always stays outside the core (ADR-004, ADR-026).

## Navigation API

`browser_core::resolve_navigation(&str) -> NavigationDecision`

The result is exactly one of `Url(String)`, `Search(String)`, or `Rejection(RejectionReason)`. URL resolution **does not load or navigate** to the URL. Search resolution returns a query, not a search-engine URL (ADR-004, ADR-027).

## License

MIT — see [LICENSE](LICENSE).

## Verify

Requires Rust 1.98.1 (pinned in `rust-toolchain.toml`). From repository root:

```sh
cargo fmt --all -- --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked
cargo deny check
cargo deny --manifest-path fuzz/Cargo.toml check
rustup target add wasm32-unknown-unknown
cargo check --workspace --locked --target wasm32-unknown-unknown
```

The `Cargo.lock` file is checked in. CI uses `--locked` to reject unrecorded dependency resolution changes. CI runs on Linux, macOS, and Windows, with Ubuntu additionally verifying `rustdoc`, release WASM assembly, `wasm-bindgen-test`, `verify-targets.cjs`, `smoke.cjs`, `host-conformance.cjs`, `examples/agent-loop.cjs`, `cargo deny check` (workspace + `fuzz/`), and bounded `cargo-fuzz` campaigns under a pinned nightly. A weekly scheduled workflow (`.github/workflows/supply-chain.yml`) runs `cargo-deny` proactively. See [docs/architecture.md](docs/architecture.md).

## Milestones

- **M0:** Boundaries and repository bootstrap — reconstructed from recorded decisions (no claim of binary/hash equivalence with any prior unmounted archive).
- **M1:** Navigation resolver and deterministic golden cases — **DONE** (accepted and merged 2026-10-25).
- **M2:** Tab state machine — **DONE** (accepted and merged 2026-10-25; PR #2, head `fb1a22c`).
- **M3:** Tab container — **DONE** (accepted and merged 2026-10-26; PR #3, head `8afca7f`).
- **M4:** Tab reordering — **DONE** (accepted and merged 2026-10-27; PR #4, head `81d5b72`).
- **M5:** Host-reported tab titles — **DONE** (accepted and merged 2026-10-27; PR #5, head `69fab1f`).
- **M6:** Session persistence — **DONE** (accepted and merged 2026-10-27; PR #6, head `d4dd983`).
- **M7:** Window set (workspace) — **DONE** (accepted and merged 2026-10-27; PR #7, head `caa01b9`).
- **M8:** WASM host binding — **DONE** (accepted and merged 2026-10-27; PR #8, head `fec6208`).
- **M9:** Workspace session format — **DONE** (accepted and merged 2026-10-27; PR #9, head `f97e108`).
- **M10:** Workspace session over the JS bridge — **DONE** (accepted and merged 2026-10-27; PR #10, head `1a4a83b`).
- **M11:** Per-history-entry titles — **DONE** (accepted and merged 2026-10-27; PR #11, head `b32dcdb`).
- **M12:** Per-entry favicons — **DONE** (accepted and merged 2026-10-27; PR #12, head `62f0cbf`).
- **M13:** npm packaging (preparation) — **DONE** (accepted and merged 2026-10-27; PR #13, head `c45be01`).
- **M14:** Browser target outputs — **DONE** (accepted and merged 2026-10-27; PR #14, head `df83d62`).
- **M15:** Window reordering — **DONE** (accepted and merged 2026-10-29; PR #15, head `4afe22d`).
- **M16:** Documentation consolidation — **DONE** (accepted and merged 2026-10-29; PR #16, head `c642b29`).
- **M17:** Agentic purpose and observation text — **DONE** (accepted and merged 2026-10-29; PR #17, head `e9afe27`).
- **M18:** Agent loop example — **DONE** (accepted and merged 2026-10-31; PR #18, head `faa4b0e`).
- **M19:** License and WebView integration guide — **DONE** (accepted and merged 2026-10-31; PR #19, head `03bed58`).
- **M20:** Industry-norm alignment (community files, supply-chain CI, workspace inheritance, packaging manifest norms) — **DONE** (accepted and merged 2026-11-16; PR #20, head `8ef1b89`).
- **M21:** Fuzz targets (`cargo-fuzz` over the three text surfaces) — **DONE** (accepted and merged 2026-11-16; PR #24, head `0e27262`).
- **M22:** Empty title/favicon ruling (ADR-022) — **DONE** (accepted and merged 2026-11-16; PR #25, head `05dbb73`).
- **Post-M22 Hardening & Conformance (#27–#37):** Supply-chain refresh, parser totality & container invariants (ADR-023), observation hardening (ADR-024), WASM error/parity/types & release packaging (ADR-025), async-host lifecycle correlation & Rust/JS conformance suites (ADR-026), Rust API/perf/`proptest`/doctests, and URL edge-case rulings (ADR-027) — **DONE** (merged 2026-12-30; PRs #38–#48).
