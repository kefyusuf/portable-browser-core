# Agent Guide — `portable-browser-core`

## Architectural boundaries (non-negotiable)

- `crates/browser-core`: pure, synchronous, deterministic decision core (ADR-004). No OS APIs, WebView, UI, networking, filesystem, clocks, randomness, or `unsafe` code.
- `crates/browser-core-wasm`: thin, decision-free `wasm-bindgen` bridge (ADR-011, ADR-025). Every decision belongs in `browser-core`.
- `fuzz/`: standalone `cargo-fuzz` crate kept outside the workspace so `libfuzzer-sys` never enters root `Cargo.lock` (ADR-021).
- Never commit generated outputs (`crates/browser-core-wasm/pkg/`, `target/`, `fuzz/artifacts/`, `fuzz/coverage/`).

## Toolchain & local verification gates

Toolchain is pinned in `rust-toolchain.toml` (`1.98.1`). Run from the repository root:

```sh
cargo fmt --all -- --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked
cargo deny check
cargo deny --manifest-path fuzz/Cargo.toml check
cargo check --workspace --locked --target wasm32-unknown-unknown
cargo build -p browser-core-wasm --release --locked --target wasm32-unknown-unknown
```

## CI gates (`.github/workflows/core-ci.yml`)

Every PR must pass all 5 jobs on the exact head before merging:
1. `Rust / ubuntu-latest` — fmt, test (integration + proptest + doctests), clippy `-D warnings`, rustdoc `-D warnings`, wasm32 check, release cdylib build, Node `wasm-bindgen-test`, multi-target npm assembly (`nodejs`, `bundler`, `web` with ESM/CJS sub-manifests), `verify-targets.cjs`, `smoke.cjs`, `host-conformance.cjs`, and `examples/agent-loop.cjs`.
2. `Rust / macos-latest` — fmt, test, clippy.
3. `Rust / windows-latest` — fmt, test, clippy.
4. `Cargo deny` — workspace (`deny.toml`) and fuzz crate (`fuzz/deny.toml`).
5. `Cargo fuzz` — 60s bounded campaigns on `resolve_navigation`, `from_session_text`, and `from_workspace_text` under pinned nightly.

## Dependency & ADR discipline

- Exact manifest pins while `publish = false` (ADR-020). The `wasm-bindgen` trio (`wasm-bindgen`, `wasm-bindgen-test`, and CI's `wasm-bindgen-cli`) moves in lockstep (`0.2.N` ↔ `0.3.(N-50)` ↔ `0.2.N`).
- Any semantics change requires an ADR under `docs/decisions/` (next available: `ADR-031`) before or alongside implementation; non-semantic changes record `"no ADR — no semantics"`.
