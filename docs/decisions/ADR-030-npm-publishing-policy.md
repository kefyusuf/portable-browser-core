# ADR-030 — npm publishing policy (`0.x`)

**Status:** Accepted (issue #58, amending ADR-016, ADR-017, and ADR-020).

## Context

ADR-016 and ADR-017 prepared the multi-target npm artifact layout under
`crates/browser-core-wasm/npm/package.json` with `"private": true`, leaving
registry selection, versioning rules, and publishing mechanics open. ADR-020
kept exact manifest pins while `publish = false`.

Before shipping `0.1.0`, four concrete findings shaped the publishing policy:

1. **JavaScript / npm is the target consumer surface.** Nobody has requested a
   crates.io release, and the crate name `browser-core` is already taken on
   crates.io.
2. **Common bundlers do not set the `"bundler"` export condition.** Testing
   against Vite 8.4.6 and esbuild showed that importing the package root `"."`
   resolves to the `"default"` condition (`web/`), which requires explicit
   `await init()` rather than auto-initialization.
3. **Third-party Rust crates are compiled into the `.wasm` binary.** Distributing
   the `.wasm` artifact on npm requires shipping `LICENSE` and third-party
   license notices alongside the package.
4. **Tarball verification and artifact provenance.** Testing only the assembled
   `pkg/` directory does not catch packaging defects (such as missing `files`
   entries, broken subpath exports, or `"private": true`).

## Decision

- **npm only, under the unscoped name `portable-browser-core`.**
  - `crates/browser-core-wasm/npm/package.json` removes `"private": true` and
    publishes to npm as `portable-browser-core` (`0.1.0`).
  - Both Rust crates (`browser-core` and `browser-core-wasm`) remain
    `publish = false` and retain exact manifest pins per ADR-020. Rust
    consumers can depend on the repository directly via a Cargo `git`
    dependency pinned to a release tag (for example `tag = "v0.1.0"`).
- **Versioning for `0.x`:**
  - A **minor** release (`0.Y.0`) may introduce breaking API or observation
    changes, and `CHANGELOG.md` must explicitly mark them as breaking.
  - A **patch** release (`0.Y.Z`) must not introduce breaking API changes.
  - **Session compatibility:** session text (`browser-core-session` and
    `browser-core-workspace`) written by an older release remains readable by
    newer `0.x` releases unless `CHANGELOG.md` explicitly records a breaking
    format change.
- **Maintainer-published CI tarball (no npm token in the repository):**
  - CI assembles `crates/browser-core-wasm/pkg/` (including `README.md`,
    `LICENSE`, and `THIRD-PARTY-NOTICES.txt`), packs the tarball with
    `npm pack`, installs and verifies that exact tarball in a fresh temporary
    directory outside the repository (`packed-install.cjs`), and uploads the
    tarball as a workflow artifact.
  - No publish workflow runs in CI and no npm token or secret is stored in the
    repository. The maintainer downloads the verified tarball from the green
    `main` CI run, runs `npm publish --dry-run` and `npm publish` manually,
    verifies an install from the registry, and then creates the `v0.x.y` git
    tag and GitHub release.
- **Explicit subpath exports (`./web` and `./bundler`):**
  - `"."` retains its existing resolution (`node` → `./nodejs/`, `bundler` →
    `./bundler/`, `default` → `./web/`) so Node receives the CommonJS `nodejs/`
    build and browsers/bundlers that do not set `"bundler"` receive `web/`.
  - `"./web"` and `"./bundler"` are added as explicit subpath exports (each
    with `types` and `default` conditions) so browser/Vite users can import
    `portable-browser-core/web` explicitly and bundlers with native WASM ESM
    support can opt into `portable-browser-core/bundler` explicitly.
  - Documentation must never claim that bundlers auto-initialize the default
    import.

## Explicitly out of scope

Publishing Rust crates to crates.io, automated CI publishing, npm provenance
attestations, removing the `bundler/` target, or changing `crates/*/src`.

## Evidence gate

- `crates/browser-core-wasm/tests/verify-targets.cjs` verifies `container_replace_url`,
  `container_history`, and the `./web` and `./bundler` exports.
- `crates/browser-core-wasm/tests/packed-install.cjs` installs the `npm pack`
  tarball into a fresh temporary directory outside the repository and verifies
  ESM `import`, CommonJS `require`, `./web` and `./bundler` resolution,
  presence of `README.md`, `LICENSE`, and `THIRD-PARTY-NOTICES.txt`, and
  absence of `"private"`.
- CI runs `npm pack`, executes `packed-install.cjs` against the tarball, and
  uploads that exact tarball as a workflow artifact.
- Local verification confirms every `npm/README.md` code sample against the
  installed tarball and runs a real Vite browser build using
  `portable-browser-core/web` + `await init()`.
- All `AGENTS.md` gates and all 5 CI jobs pass on the exact PR head.
