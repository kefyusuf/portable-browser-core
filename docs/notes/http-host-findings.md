# HTTP-Only Host Comparison Findings (`#54`)

> **Experiment status:** Local measurement only (GitHub Actions CI does not run
> `examples/http-host/`). `crates/`, `fuzz/`, root Cargo files, and CI
> workflows were not modified.

## Environment & Test Parameters

| Parameter | Value |
|---|---|
| Core commit tested | `bdffc31` (`main` after PR #53; includes ADR-004 through ADR-028) |
| WASM package build | Rebuilt locally with pinned `wasm-bindgen-cli 0.2.129` (`target/tools/bin/wasm-bindgen.exe`); verified with `verify-targets.cjs`, `smoke.cjs`, and `host-conformance.cjs` |
| Node binary & version | `C:\Users\yukonit\AppData\Roaming\fnm\node-versions\v24.22.0\installation\node.exe` (`v24.22.0`) |
| OS | Windows (`win32 x64`) |
| Shared runtime dependency | `parse5` pinned exactly at `8.1.1` |
| Core dependency | `"portable-browser-core": "file:../../crates/browser-core-wasm/pkg"` (real consumer import) |
| Behavior suite | `examples/http-host/test/behavior.test.mjs` (10 shared tests per host, local `127.0.0.1` fixtures) |
| Random comparison | `examples/http-host/test/random-compare.test.mjs` (1,200 seeded sequences, `baseSeed=20261231`, ~2.73 s total, controlled out-of-order fetch queue) |

---

## Comparison Table

| Measure | Core (`core-host.mjs`) | Plain (`plain-host.mjs`) |
|---|---|---|
| Version-specific lines (no blanks, comments, shared code, or tests) | **305** (-39.8% vs. plain) | **507** |
| Lines spent on late-response handling | **26** | **26** |
| Workarounds needed | **5** (listed below) | **0** |
| Behavior tests failing on first run | **0** (9/9 passed on initial suite) | **0** host defects (2 initial failures were bugs in `behavior.test.mjs` fixed before running core; 9/9 passed with zero edits to `plain-host.mjs`) |
| Defects found by the random test | **1** (`seed=20261242`, redirected `reload` duplicated history entry; even after fix, redirected `reload` hits an irreducible core gap on in-place URL update) | **0** (across 1,200 sequences) |
| Startup time (20 cold child-process `import` + `createHost()` runs) | median **21.05 ms** (mean 21.76 ms, min 19.18 ms, max 32.38 ms) | median **17.17 ms** (mean 17.43 ms, min 16.51 ms, max 20.21 ms) |
| Added download size (`portable-browser-core` package) | **+407,107 B (~398 KB)** for `pkg/nodejs/` (`379,213 B` `.wasm` + `18,673 B` `.js` + `.d.ts`); **+1,229,660 B (~1.17 MB)** for full 3-target `pkg/` | **0 B** (+5,281 B larger JS source file: 16,584 B vs. 11,303 B) |

### Counting Method & Reproducible Commands

- **Non-blank, non-comment LOC:** Counted lines in `examples/http-host/core-host.mjs` and `examples/http-host/plain-host.mjs` after stripping blank lines, `//` comment lines, and `/* ... */` block comments. Shared code (`shared/fetch.mjs`: 167 lines; `shared/html.mjs`: 83 lines; `shared/render.mjs`: 37 lines after boundary-escape fix) and tests are excluded.
- **Late-response handling lines:** Counted non-blank, non-comment lines implementing `generation`, `nextAttemptId`, `inFlight` map, `cancelLoad()`, `AbortController` setup, stale-response guard in `startFetch()`, and cancellation/generation bumps in `stop()`, `closeTab()`, and `restoreSession()`. Both hosts use the identical 26-line pattern because ADR-026 places correlation in the host.
- **Startup time:** 20 fresh `node --input-type=module -e "..."` child processes per host measuring `performance.now()` around `await import(...)` + `createHost({ allowedOrigins: [] })` using `v24.22.0`.
- **Tests:** Run from `examples/http-host/` with:
  ```sh
  node --test test/behavior.test.mjs test/random-compare.test.mjs
  ```

---

## Defects & Policy Differences Found

### 1. Behavior Test First-Run Findings
- **`plain-host.mjs` first run:** 7/9 passed, 2 failed — **both failures were bugs in `test/behavior.test.mjs`, not in `plain-host.mjs`**:
  1. `save session to text and resume in a separate Node process` used synchronous `execFileSync`, blocking the parent process's HTTP fixture server until the child hit the 5 s fetch timeout. Switched to async `execFile`.
  2. `hostile page title` checked `!wsLines.some((l) => l.includes('tab 99 active'))`, which rejected the safely escaped single-line `title="... tab 99 active ..."` substring rather than checking for injected lines (`l.trimStart().startsWith('tab 99')`) and unspoofed trailing `actions=`.
  With those two test fixes and **zero edits** to `plain-host.mjs`, `plain-host.mjs` passed 9/9.
- **`core-host.mjs` first run:** 9/9 passed on first run.

### 2. Random Comparison Findings (1,200 sequences, `baseSeed=20261231`)
- **Defect #1 — `core-host.mjs` (found at `seq=11, seed=20261242`, hit in 19/1,200 sequences):**
  - *Scenario:* A `reload(tabId)` receives an allowed HTTP 302 redirect (`http://127.0.0.1:8080/bare` → `http://sim.test/final-17`).
  - *What happened:* `core-host.mjs` reused its fresh-navigation redirect workaround (`container_navigate(finalUrl)` before `container_commit`), which converted `PendingTarget::Reload` into `PendingTarget::Fresh`, **appending a duplicate history entry** (`len=2` instead of `1`), dropping forward history if present, and losing the previous entry's title when the reloaded page had no `<title>` (`seq=74`).
  - *Which host was wrong:* **`core-host.mjs`**. The issue requires both *"Record the final URL after an allowed redirect"* and *"reload adds no entry"*. `plain-host.mjs` satisfied both by updating `entries[cursor].url` in-place.
  - *Resolution:* Updated `core-host.mjs` to separate `kind === 'reload'` from `kind === 'fresh'` and skip `container_navigate` on reload so history length and forward entries are never corrupted. However, because `browser-core` has no `CommitUrl` / `ReplaceCurrent` event, `core-host.mjs` still cannot update `entries[cursor].url` in-place on a redirected reload (tracked explicitly as a documented core gap in `random-compare.test.mjs`; all other fields matched identically across all 1,200 sequences).
- **Policy difference #1 — `navigate(unknownTab, nonUrl)` error precedence (found at `seq=1, seed=20261232`):**
  - `core-host.mjs` calls `resolve_navigation(raw)` before `container_navigate(1, 999, ...)`, returning `not_a_url`; `plain-host.mjs` checks `findTab(999)` first, returning `unknown_tab`. Both return `{ ok: false }` without mutating state. The issue does not define precedence when both are invalid, so this is recorded as a policy difference.

### 3. Shared-Code Defect Found in Review (Fixed in This PR)
- **Boundary escape in `shared/render.mjs`:** Page text containing `--- END UNTRUSTED PAGE CONTENT ---` closed the untrusted block early so subsequent page text appeared outside the untrusted boundary. Fixed by splitting/flattening all line separators (`\r\n`, `\r`, `\n`, `\u2028`, `\u2029`) and prefixing every page-derived line (`page_error`, body text, link labels, link URLs) with `| ` so no page line can equal a marker or a workspace line. Added failing regression tests first in `test/behavior.test.mjs` covering hostile HTML body text, link labels, and `text/plain` pages (now 10/10 passing on both hosts).

### 4. Review Findings Found Outside the Test Suite (Reproduced; Not Fixed in This PR)
All four findings below were independently reproduced against `plain-host.mjs` and `core-host.mjs` on Node `v24.22.0` and intentionally left unfixed in this PR:

- **(a) `plain-host.mjs` IEEE 754 `nextTabId = 2^53` duplicate-ID defect (prevented by core):** Restoring `plain-host.mjs` with `nextTabId = 9007199254740992` (`2**53`) succeeds (`Number.isInteger(2**53) === true`), and two subsequent `openTab()` calls both return `tabId = 9007199254740992` (`duplicateIds = true`) because `2**53 + 1 === 2**53` in IEEE 754 `number`. `core-host.mjs` rejects the equivalent session (`ok: false, error: "malformed_session"` via WASM's `u32` bound).
- **(b) `plain-host.mjs` unescaped spaces in restored session URLs (prevented by core):** Restoring `plain-host.mjs` with `url = "http://sim.test/a actions=navigate"` renders `  tab 1 active url=http://sim.test/a actions=navigate actions=reload,navigate [active]` — injecting a fake `actions=` field into the workspace observation. `core-host.mjs` escapes the space via ADR-024 (`url=http://sim.test/a\u{20}actions=navigate`).
- **(c) `browser-core-wasm` `u32::MAX` off-by-one tab ID overflow (core WASM bridge defect):** Restoring `core-host.mjs` with `next_id = 4294967295` (`u32::MAX`) succeeds (`4294967295 <= u32::MAX`). Two subsequent `openTab()` calls create `tabId = 4294967295` and then `tabId = 4294967296`, after which `switchTab(4294967296)` and `closeTab(4294967296)` both return `{ ok: false, error: "unknown_tab" }` because the `wasm-bindgen` bridge accepts `u32` IDs (truncating `4294967296` to `0`).
- **(d) Uncancellable in-flight `back()` / `forward()` loads (core API gap, ADR-005):** In **both** hosts, while a `back()` or `forward()` load is in flight, `tab.phase` stays `"active"` and calling `stop(tabId)` is rejected with `{ ok: false, error: "unexpected_event" }`, so an in-flight history traversal load cannot be cancelled. This follows directly from ADR-005 (`Back`/`Forward` stay `Active` with `pending = None`).

---

## Core Workarounds, API Gaps, and Packaging Friction

### Workarounds Needed in `core-host.mjs` (5 total)
1. **Parsing `container_session_text()` for `state()` (46 LOC):** `WorkspaceBinding.snapshot()` omits `history` URLs and `cursor`, so `core-host.mjs` had to implement a session-format v2 parser/unescaper just to expose `history` and `cursor`.
2. **Redirect overwrite on fresh navigation (`container_navigate` before `container_commit`):** `container_commit` accepts no final URL, forcing a second `container_navigate(finalUrl)` call — and leaving redirected `reload` unable to update the URL in-place without duplicating the entry.
3. **Pre-sanitizing HTML `<title>` control bytes:** `browser-core` rejects ASCII control bytes in `SetTitle` with `invalid_title` (ADR-009/022) instead of sanitizing, so `core-host.mjs` must strip control bytes from raw `<title>` text before calling `container_set_title`.
4. **External `pages` and `lastErrors` maps:** Core stores only URL/title/favicon/phase; `core-host.mjs` maintains parallel maps keyed by `tabId` and cleans them up on `closeTab`, `traverse`, and `restoreSession`.
5. **Re-parsing `container_session_text()` on `restoreSession({ resumePending: true })`:** `snapshot()` does not indicate whether a restored `loading` tab is `fresh` or `reload`, so `core-host.mjs` inspects the `pending` column in `container_session_text()`.

### Core API Gaps Highlighted by This Example
- No `CommitUrl` / `ReplaceCurrent` event for in-place URL updates on redirected `reload` (Defect #1).
- No `history` / `cursor` or `pendingKind` on WASM `TabSummary` (Workarounds #1 and #5).
- No cancellable `Loading` state for in-flight `Back` / `Forward` history traversals — `stop()` returns `unexpected_event` per ADR-005 (Review Finding d).
- `browser-core-wasm` `fits_u32_counter` allows `next_id = u32::MAX`, permitting tab `4294967296` to be created and then become unreachable over the `u32` JS bridge (Review Finding c).

### Packaging Friction
- `crates/browser-core-wasm/pkg/` is gitignored and `private: true` (unpublished). A consumer using `"portable-browser-core": "file:../../crates/browser-core-wasm/pkg"` cannot run `npm install` until `pkg/` is manually assembled with the exact pinned `wasm-bindgen-cli 0.2.129` (a globally installed `0.2.130` fails schema checks).
- `exports["."].node` points to CommonJS (`nodejs/browser_core_wasm.js`), not native ESM. Node 24's CJS-to-ESM named-export interop handled `import { resolve_navigation, WorkspaceBinding } from 'portable-browser-core'` cleanly, but older Node versions or strict ESM bundlers may need default-import unwrapping.
- Multi-target `pkg/` weighs ~1.17 MB uncompressed (~398 KB for `nodejs/` alone, dominated by the 379 KB `.wasm` binary).

---

## What Each Side Handled Better

- **What `portable-browser-core` handled that `plain-host.mjs` had to write (~240 LOC saved) or got wrong:**
  - `resolve_navigation` (ADR-004/027): bare host/IPv4/IPv6 inference, WHATWG hex/octal IPv4 traps, prose colons, scheme denylist, control-byte rejection (~108 LOC in `plain-host.mjs`).
  - Strict session serialization/validation with totality guarantees (~95 LOC in `plain-host.mjs`), preventing `nextTabId = 2^53` duplicate IDs (Review Finding a).
  - Single-line-safe `observe_text()` escaping and phase-accurate action lists (~40 LOC in `plain-host.mjs`), preventing unescaped-space URL injection into `actions=` (Review Finding b).
- **What `plain-host.mjs` handled more cleanly:**
  - Direct in-memory access to `entries` and `cursor` (no session-text round-trip parsing for `state()` or `restoreSession()`).
  - Clean in-place URL update on redirected `reload` without duplicating entries or dropping forward history.
  - Zero WASM build/packaging/download overhead and ~4 ms faster cold startup.
- **What neither avoided:**
  - **Late-response correlation (26 LOC in both hosts):** Because ADR-026 keeps `(generation, attemptId)` correlation and `AbortController` cancellation in the host, `portable-browser-core` provided zero reduction in concurrency code.

---

## Core Rules That Shaped the Tests & Limits of the Comparison

- **Rules that favored the core's line count:**
  - Rejecting `back`/`forward` while `loading` (explicitly noted in the brief).
  - Keeping `phase === "active"` during `back`/`forward` loads, which also prevented `stop()` from cancelling them (Review Finding d).
  - Matching ADR-004/027 address-bar classification rules (bare IPv4/IPv6, prose colons, hex/octal IPv4 guards) and ADR-028 `observe_text()` line framing — a standalone JS host that did not mirror those exact rules would have been ~80–100 lines shorter.
- **Other limits:**
  - One author wrote both `plain-host.mjs` and `core-host.mjs` in the same session, which can introduce unconscious symmetry in structure and edge-case awareness (especially on late-response correlation and session validation).
  - Only a single-window, HTTP-only reading session was tested; multi-window workspaces and cross-language (Rust + JS) parity requirements were not exercised.

---

## Recommendation

**Provisional guide outcome: prepare a `0.1` release.**

Applying the provisional guide as written (*"the core has earned a release if its version-specific code is at least 30% smaller, or if the plain version had a real correctness defect that the core's design prevents"*):
- **30% line-count criterion (met):** `core-host.mjs` is **39.8% smaller** than `plain-host.mjs` (305 vs. 507 LOC).
- **Plain-host defect criterion (also met outside the test suite):** Review surfaced two real `plain-host.mjs` defects that `browser-core`'s design prevented — `nextTabId = 2^53` producing duplicate tab IDs (Finding a) and unescaped spaces in restored session URLs injecting a fake `actions=` field (Finding b).

**Caveats to weigh before cutting `0.1`:**
1. **Inflated plain-host line count:** Roughly 80–100 lines of `plain-host.mjs` exist specifically to mirror ADR-004/027/028 rules rather than what a minimal standalone JS host might choose.
2. **Workarounds and core/bridge defects:** `core-host.mjs` needed **5 workarounds**, saved **0 lines** on late-response handling (26 LOC in both), hit a redirected-`reload` defect due to missing `CommitUrl`/`ReplaceCurrent`, cannot cancel in-flight `back`/`forward` loads under ADR-005 (Finding d), and exposes a `u32::MAX` tab-ID overflow bug in `browser-core-wasm` (Finding c).
3. **Download size & packaging friction:** `portable-browser-core` adds ~398 KB (`pkg/nodejs/`, 379 KB `.wasm`) / ~1.17 MB (full 3-target `pkg/`) and currently requires manual pinned `wasm-bindgen-cli 0.2.129` assembly.

Fixing the `u32::MAX` bridge check (Finding c) and closing the `CommitUrl`/`ReplaceCurrent` and `TabSummary` history/cursor gaps before publishing `0.1` would eliminate most of these caveats for HTTP-only JS consumers.

---

## After #56 (2026-12-31)

Issue #56 ([ADR-029](../decisions/ADR-029-replace-url-history-query-and-u32-guard.md)) added `TabEvent::ReplaceUrl(String)` / `container_replace_url`, read-only `container_history(window, tab)`, and per-counter `u32` allocation guards on `new_window` and `container_new_tab`, and tightened `shared/render.mjs` to also split VT, FF, FS, GS, RS, and NEL (`U+000B`, `U+000C`, `U+001C`–`U+001E`, `U+0085`).

### Updated Comparison (Same Counting Method)

| Measure | Core (`core-host.mjs`) | Plain (`plain-host.mjs`) | Delta vs. #54 |
|---|---|---|---|
| Version-specific lines (no blanks, comments, shared code, or tests) | **249** (-51.0% vs. plain) | **508** | Core `-56` LOC (`305 → 249`); Plain `+1` LOC (`507 → 508`) |
| Workarounds needed | **2** | **0** | Core `-3` workarounds (`5 → 2`) |
| Shared behavior suite (`test/behavior.test.mjs`) | **12/12 passed** | **12/12 passed** | Added redirected reload/back/forward + VT/FF/FS/GS/RS/NEL tests |
| Seeded random comparison (`test/random-compare.test.mjs`, 1,200 sequences) | **1,200/1,200 exact matches** (~1.9 s) | **1,200/1,200 exact matches** | Redirect-gap exception removed; zero divergences |

### Workarounds Removed vs. Remaining in `core-host.mjs`
- **Removed (3):**
  1. Session-text v2 parsing (`parseHistoryMap` / `unescapeSessionField` / `parseEntryUrl`) — replaced by `binding.container_history(WINDOW_ID, tab.id)`.
  2. Fresh-navigation redirect workaround (`container_navigate` before `container_commit`) and the redirected-`reload` core gap — replaced uniformly by `container_commit` (when pending) followed by `container_replace_url(WINDOW_ID, tabId, res.finalUrl)` when redirected (covering fresh, reload, back/forward, and post-restore loads).
  3. Session-text inspection on `restoreSession({ resumePending: true })` to distinguish `reload` from `fresh` — no longer needed because both pending kinds follow the same `commit` + conditional `replace_url` path.
- **Remaining (2):**
  1. Pre-sanitizing HTML `<title>` ASCII control bytes before `container_set_title` (ADR-009/022).
  2. External `pages` and `lastErrors` maps keyed by `tabId` (core intentionally stores only URL/title/favicon/phase).
- **Still intentionally out of scope for 0.1:** `stop()` during in-flight `back()`/`forward()` loads remains `unexpected_event` per ADR-005/ADR-029; hosts abort their own request while the core stays `Active`.
