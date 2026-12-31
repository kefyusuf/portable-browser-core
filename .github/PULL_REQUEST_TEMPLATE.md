## What

<!-- One paragraph: what this PR delivers. -->

## Issue / Milestone / ADR

- Issue: `Closes #<n>` (or state why none)
- Milestone (if applicable): `docs/milestones/M<N>-*.md`
- ADR (if semantics changed): `docs/decisions/ADR-*` (link) — or state "no ADR — no semantics"

## Evidence gate

- [ ] All acceptance criteria in the issue / milestone document are checked
- [ ] `cargo fmt --all -- --check` green on the exact head
- [ ] `cargo test --workspace --locked` green on the exact head
- [ ] `cargo clippy --workspace --all-targets --locked -- -D warnings` green on the exact head
- [ ] `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked` green on the exact head
- [ ] `cargo deny check` and `cargo deny --manifest-path fuzz/Cargo.toml check` green on the exact head
- [ ] CI run on the exact head is green (link the run)
- [ ] `CHANGELOG.md` entry added; generated outputs (`pkg/`) not committed

<!-- Acceptance is the maintainer's act: record the acceptance and CI run in the milestone document and the PR evidence comment before marking the milestone done. -->
