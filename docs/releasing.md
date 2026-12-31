# Releasing `portable-browser-core`

Per [ADR-030](decisions/ADR-030-npm-publishing-policy.md), releases are
published to npm **only** (under the name `portable-browser-core`) by the
maintainer from the exact tarball built and tested by CI. No npm token is
stored in the repository, and both Rust crates remain `publish = false`.

## Release checklist (`0.1.0` and subsequent `0.x` releases)

1. **Refresh third-party notices if dependencies or the toolchain changed.**
   - Whenever `Cargo.lock` or the pinned Rust toolchain (`rust-toolchain.toml`) changes, refresh `crates/browser-core-wasm/npm/THIRD-PARTY-NOTICES.txt` from both sources:
     - Workspace runtime dependencies via `cargo tree -p browser-core-wasm --locked --target wasm32-unknown-unknown -e normal` (excluding build-time-only proc-macro crates), copying license texts from the crate sources.
     - The Rust standard library (`core`, `alloc`, `std`, `compiler_builtins`) and any std-bundled crates whose `/rust/deps/` paths appear in the release `.wasm` binary, copying texts from `share/doc/rust/COPYRIGHT-library.html` and `share/doc/rust/licenses/` under `rustc --print sysroot`.

2. **Confirm `main` is green.**
   - Ensure the release commit on `main` has all 5 jobs in `.github/workflows/core-ci.yml` passing (`Rust / ubuntu-latest`, `Rust / macos-latest`, `Rust / windows-latest`, `Cargo deny`, `Cargo fuzz`).
   - Confirm `CHANGELOG.md` has the target version heading (no leftover `Unreleased` items intended for this release) and `crates/browser-core-wasm/npm/package.json` carries the matching `"version"`.

3. **Download the CI tarball from that exact `main` run.**
   - Download the `portable-browser-core-npm-tarball` artifact from the green `main` workflow run (e.g., via the Actions UI or `gh run download <run-id> -n portable-browser-core-npm-tarball`).
   - Verify the downloaded file is `portable-browser-core-<version>.tgz` and record its SHA-256 checksum.

4. **Dry-run publish.**
   ```sh
   npm publish --dry-run ./portable-browser-core-0.1.0.tgz
   ```
   Confirm the listed files include `package.json`, `README.md`, `LICENSE`, `THIRD-PARTY-NOTICES.txt`, and all three target directories (`nodejs/`, `bundler/`, `web/`).

5. **Publish to npm.**
   ```sh
   npm publish ./portable-browser-core-0.1.0.tgz
   ```

6. **Verify an install from the npm registry.**
   In a fresh temporary directory outside this repository:
   ```sh
   npm init -y
   npm install portable-browser-core@0.1.0
   node -e "const { resolve_navigation, WorkspaceBinding } = require('portable-browser-core'); console.log(resolve_navigation('example.com').value);"
   node --input-type=module -e "import { resolve_navigation } from 'portable-browser-core'; console.log(resolve_navigation('example.com').value);"
   ```
   Remove the temporary directory afterwards.

7. **Tag and create the GitHub Release.**
   - Create and push an annotated git tag on the exact `main` commit that produced the published tarball:
     ```sh
     git tag -a v0.1.0 <main-commit-sha> -m "portable-browser-core v0.1.0"
     git push origin v0.1.0
     ```
   - Create the GitHub Release for `v0.1.0` with notes matching `CHANGELOG.md`, linking the green `main` CI run and the npm package version.
