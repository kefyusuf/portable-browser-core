# HTTP-Only Example Host Comparison (`#54`)

A small, resumable, multi-tab HTTP-only reading session built twice behind the
same interface to measure what `portable-browser-core` is worth when no browser
engine owns history:

- `core-host.mjs` — tab/history/session/observation state via the
  `portable-browser-core` WASM npm package (`file:../../crates/browser-core-wasm/pkg`).
- `plain-host.mjs` — equivalent state in plain JavaScript with its own text
  session format.
- `shared/` — shared guarded HTTP fetch, HTML-to-text/links extraction
  (`parse5`), and page rendering.

> **Example & Security Notice:** This is a measurement example, **not** a
> production crawler or hardened sandbox. The shared `allowedOrigins` allowlist
> only restricts URL origins; **an origin allowlist is not full SSRF
> protection** (it does not prevent DNS rebinding, private-IP resolution behind
> allowed hostnames, or host-network pivoting).

## Prerequisites

1. Build `crates/browser-core-wasm/pkg/` with the pinned `wasm-bindgen-cli`
   `0.2.129` (see `.github/workflows/core-ci.yml`).
2. Install example dependencies:

```sh
cd examples/http-host
npm install
```

## Running the Tests

```sh
# Shared behavior suite against both hosts (or pass HOST=plain / HOST=core):
npm run test:behavior

# Seeded random state-machine comparison (1,000+ sequences with controlled fetch):
npm run test:random

# Both suites:
npm test
```

## Limits

- No JavaScript execution, forms, cookies/login, CLI, MCP, or daemon.
- Local `127.0.0.1` test fixtures only; CI does not run this example.
- Findings and measurements are recorded in
  [docs/notes/http-host-findings.md](../../docs/notes/http-host-findings.md).
