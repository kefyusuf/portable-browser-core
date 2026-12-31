# CDP Spike Findings — Validating `browser-core` Against Real Chromium (#51)

> **Experiment status:** Local measurement only (GitHub Actions CI does not run
> the CDP spike). `crates/`, `fuzz/`, `Cargo.toml`, `Cargo.lock`, and CI
> workflows were not modified.

## Environment & Test Parameters

| Parameter | Value |
|---|---|
| Core commit tested | `4ade97b53c7e0aa23d4bedef3f365fb5120c0069` (includes PR #52 / `e9426e2` / ADR-028) |
| WASM package build | Rebuilt locally with pinned `wasm-bindgen-cli 0.2.129` (`target/tools/bin/wasm-bindgen.exe`); verified with `verify-targets.cjs`, `smoke.cjs`, and `host-conformance.cjs` |
| Chrome | `Chrome/159.0.8154.113` (`@d5259508ce2741a8a95a777bc5322901f84ffbf2`) |
| Node binary & version | `C:\Users\yukonit\AppData\Roaming\fnm\node-versions\v24.22.0\installation\node.exe` (`v24.22.0`), identical across all 3 runs |
| OS | Windows (`win32 x64`) |
| Harness & fixtures | `spikes/cdp/*.cjs` (zero npm deps; built-in `WebSocket`, `http`, `child_process`; local `127.0.0.1` fixtures only; isolated temp `--user-data-dir` + `--remote-debugging-port=0`) |
| Scenario execution order | `1, 2, 7, 3, 6, 4, 5` |
| Repeatability | **3 full runs**, `consistentAcrossRuns = true` (zero differences in match/mismatch outcomes, lengths, cursors, or classifications across runs 1–3) |

### Normalization Rule (`about:blank`)

Fresh Chromium page targets created with `Target.createTarget({ url: "about:blank" })`
start with an initial `about:blank` entry at raw index `0` that `browser-core`
does not model. Every scenario applies the same normalization rule before
comparing against core state:

- If `raw.entries.length > 0 && raw.entries[0].url === "about:blank"`, drop
  index `0` and shift `currentIndex` by `-1` (`0 -> null` when no other entry
  exists).
- Full raw Chromium entries and indices are preserved below alongside
  normalized values.
- Comparison checks **four** fields on every step: `currentUrl`,
  `historyLength`, `cursor`, and the **full `entries` URL list**.

---

## Summary Table

All URLs below are relative to the local fixture server `BASE` (Run 1:
`http://127.0.0.1:54449`).

| Scenario | Variant | Core state (`url`, `len`, `cursor`, `entries`) | Chromium normalized (`url`, `len`, `cursor`, `entries`) | Classification | Workaround | Needs Chromium history? |
|---|---|---|---|---|---|---|
| **1A.** SPA (`pushState`, `replaceState`, `history.back`) | Plain ADR-026 | `/spa`, `1`, `0`, `[/spa]` | `/spa`, `2`, `0`, `[/spa, /spa/step-2-replaced]` | **Mismatch** | None | N/A |
| **1B.** SPA events-only attempt | `Page.navigatedWithinDocument` only | N/A (cannot classify) | See raw payloads below | **Mismatch** | Impossible from CDP event payloads alone (`pushState` ≡ `replaceState` as `"historyApi"`; `back`/`forward`/`go(-2)` ≡ `#sec2` as `"fragment"`) | No (attempted, failed) |
| **1C.** SPA `pushState`, `back`, `forward`, `go(-2)`, push-after-back, `#sec2` | ID-based history diff | `/spa/branch#sec2`, `3`, `2`, `[/spa, /spa/branch, /spa/branch#sec2]` | `/spa/branch#sec2`, `3`, `2`, `[/spa, /spa/branch, /spa/branch#sec2]` | **Match with adapter** | Match `Page.getNavigationHistory` entries by `id` → `navigate+commit` or `Nx back/forward` (swallowing `StartLoad`) | **Yes** |
| **1D.** `replaceState` (3 positions) | `Back + Navigate + Commit` | First: `[/spa, /spa/replaced]` (`2`, `1`)<br>Last: `[/spa, /spa/replaced]` (`2`, `1`)<br>Middle: `[/spa, /spa/replaced]` (`2`, `1`) | First: `[/spa/replaced]` (`1`, `0`)<br>Last: `[/spa, /spa/replaced]` (`2`, `1`)<br>Middle: `[/spa, /spa/replaced, /spa/s3]` (`3`, `1`) | **Mismatch** *(works only on last entry with predecessor; fails on first and middle)* | `Back` (swallow `StartLoad`) + `Navigate` + `Commit` | **Yes** |
| **1E.** >50 `pushState` calls (55 pushes) | ID-based adapter | `/spa/cap-55`, `56`, `55`, `[/spa … /spa/cap-55]` | `/spa/cap-55`, `49`, `48`, `[/spa/cap-7 … /spa/cap-55]` (raw `50`, capped) | **Mismatch** | None (Chromium caps history at 50 raw entries and evicts oldest; core is uncapped) | **Yes** |
| **2A.** Core `back` & `forward` | `Page.navigate` | `/page-c`, `3`, `2`, `[a, b, c]` | `/page-c`, `5`, `4`, `[a, b, c, b, c]` | **Wrong execution choice** *(not a core mismatch)* | Executing a history effect via `Page.navigate` appends entries in Chromium | No |
| **2B.** Core `back` & `forward` | `Page.navigateToHistoryEntry` | `/page-c`, `3`, `2`, `[a, b, c]` | `/page-c`, `3`, `2`, `[a, b, c]` (`chosenEntryUrl === effectUrl`) | **Match with adapter** | Look up `entries[currentIndex ± 1].id` and call `Page.navigateToHistoryEntry` (wait on `frameNavigated` / `navigatedWithinDocument` due to BFCache) | **Yes** |
| **2C.** Core `back` after unreported `pushState` | `Page.navigateToHistoryEntry` | `/page-a`, `2`, `0`, `[/page-a, /spa]` | `/spa`, `3`, `1`, `[/page-a, /spa, /spa/unreported]` (`chosenEntryUrl !== effectUrl`) | **Mismatch** | Pre-existing misalignment causes `navigateToHistoryEntry` to land on `/spa` instead of `effect.url` (`/page-a`) | **Yes** |
| **7.** Session save, Chrome restart, restore + `back`/`forward` | `navigateToHistoryEntry` after restore | After `back`: `/page-a`, `3`, `0`, `[a, b, c]`<br>After `forward`: `/page-b`, `3`, `1`, `[a, b, c]` | After `back`: `null` (`about:blank`), `1`, `null`<br>After `forward`: `/page-b`, `1`, `0`, `[/page-b]` | **Mismatch** | Fresh Chrome has no restored history stack; `currentIndex - 1` lands on raw `about:blank` (`chosenEntryUrl !== effectUrl`) | **Yes** |
| **7.** Session save, Chrome restart, restore + `back`/`forward` | `Page.navigate` fallback after restore | After `back`: `/page-a`, `3`, `0`, `[a, b, c]`<br>After `forward`: `/page-b`, `3`, `1`, `[a, b, c]` | After `back`: `/page-a`, `2`, `1`, `[b, a]`<br>After `forward`: `/page-b`, `3`, `2`, `[b, a, b]` | **Mismatch** | `Page.navigate` loads the right URLs (`urlMatch=true`), but Chromium's history entries and cursor diverge | **No** |
| **3.** Link click (real CDP mouse input) | Plain ADR-026 | `/link-source`, `1`, `0`, `[/link-source]` | `/page-b`, `2`, `1`, `[/link-source, /page-b]` | **Mismatch** | None | N/A |
| **3.** Link click (real CDP mouse input) | Events-only adapter | `/page-b`, `2`, `1`, `[/link-source, /page-b]` | `/page-b`, `2`, `1`, `[/link-source, /page-b]` | **Match with adapter** | `Page.frameNavigated` (unsolicited) → `container_navigate` (swallow `StartLoad`) + `container_commit` | **No** |
| **6.** Popup (`window.open` via real CDP click) | Plain ADR-026 | `1` tab (`[/popup-source]`) | `2` targets (opener + `/popup-target`) | **Mismatch** | None | N/A |
| **6.** Popup (`window.open` via real CDP click) | Events-only adapter | `2` tabs; popup tab `/popup-target`, `1`, `0`, `[/popup-target]` | `2` targets; popup `/popup-target`, `1`, `0`, `[/popup-target]` | **Match with adapter** | `Target.targetCreated` (`openerId`) → `container_new_tab` (swallow `StartLoad`) + `container_commit` | **No** |
| **4A.** Plain navigation (`/page-a` → `/page-b`) | Plain ADR-026 | `/page-b`, `2`, `1`, `[/page-a, /page-b]` | `/page-b`, `2`, `1`, `[/page-a, /page-b]` | **Match** | None | **No** |
| **4B.** Load failure (`/fail-reset`, `net::ERR_EMPTY_RESPONSE`) | Plain ADR-026 | `/page-b`, `2`, `1`, `[/page-a, /page-b]` | `/fail-reset`, `3`, `2`, `[/page-a, /page-b, /fail-reset]` | **Mismatch** | None — ADR-005 discards failed loads, whereas Chromium appends an error-page entry to navigation history | N/A |
| **4C.** HTTP 302 redirect (`/redirect-302` → `/redirect-target`) | Plain ADR-026 | `/redirect-302`, `2`, `1`, `[/page-a, /redirect-302]` | `/redirect-target`, `2`, `1`, `[/page-a, /redirect-target]` | **Mismatch** | None | N/A |
| **4C.** HTTP 302 redirect (`/redirect-302` → `/redirect-target`) | Events-only adapter | `/redirect-target`, `2`, `1`, `[/page-a, /redirect-target]` | `/redirect-target`, `2`, `1`, `[/page-a, /redirect-target]` | **Match with adapter** | `Page.frameNavigated` final URL → overwrite pending via `container_navigate(finalUrl)` before `container_commit` | **No** |
| **5A.** `stop()` during `/slow` | Plain ADR-026 | `/page-a`, `1`, `0`, `[/page-a]` | `/page-a`, `1`, `0`, `[/page-a]` | **Match** | None (`droppedCallbacks = 1`) | **No** |
| **5B.** Overlapping loads (`/slow` superseded by `/page-b`) | Plain ADR-026 | `/page-b`, `2`, `1`, `[/page-a, /page-b]` | `/page-b`, `2`, `1`, `[/page-a, /page-b]` | **Match** | None (`fastDelivered = true`, `supersededDelivered = false`, `droppedCallbacks = 1`) | **No** |

---

## Raw Core & Chromium Values (Run 1; Runs 2 & 3 Identical)

Fixture server base in Run 1: `BASE = http://127.0.0.1:54449`.

### Scenario 1 — `history.pushState`, `replaceState`, In-Page Traversal, Fragment Link, and >50 Cap

#### 1A. Plain ADR-026 (no workaround)
- Initial `/spa`:
  - Core: `url=/spa, len=1, cursor=0, entries=[/spa]`
  - Chromium raw: `currentIndex=1, entries=[{#8 about:blank}, {#10 /spa}]` → norm `len=1, cursor=0` (**Match**)
- After `history.pushState({}, '', '/spa/step-2')`:
  - Core: `url=/spa, len=1, cursor=0, entries=[/spa]`
  - Chromium raw: `currentIndex=2, entries=[{#8 about:blank}, {#10 /spa}, {#12 /spa/step-2}]` → norm `len=2, cursor=1` (**Mismatch**)
- After `history.replaceState({}, '', '/spa/step-2-replaced')`:
  - Core: `url=/spa, len=1, cursor=0, entries=[/spa]`
  - Chromium raw: `currentIndex=2, entries=[{#8 about:blank}, {#10 /spa}, {#12 /spa/step-2-replaced}]` → norm `len=2, cursor=1` (**Mismatch**)
- After in-page `history.back()`:
  - Core: `url=/spa, len=1, cursor=0, entries=[/spa]`
  - Chromium raw: `currentIndex=1, entries=[{#8 about:blank}, {#10 /spa}, {#12 /spa/step-2-replaced}]` → norm `len=2, cursor=0` (**Mismatch**)

#### 1B. Events-Only Attempt (`Page.navigatedWithinDocument` raw payloads, `Needs Chromium history? = no`)
Exact CDP `Page.navigatedWithinDocument` params observed from Chrome 159:
- `pushState('/spa/step-2')` → `{ frameId, url: "BASE/spa/step-2", navigationType: "historyApi" }`
- `replaceState('/spa/step-2-replaced')` → `{ frameId, url: "BASE/spa/step-2-replaced", navigationType: "historyApi" }`
- `pushState('/spa/step-3')` → `{ frameId, url: "BASE/spa/step-3", navigationType: "historyApi" }`
- `history.back()` → `{ frameId, url: "BASE/spa/step-2-replaced", navigationType: "fragment" }`
- `history.forward()` → `{ frameId, url: "BASE/spa/step-3", navigationType: "fragment" }`
- `history.go(-2)` → `{ frameId, url: "BASE/spa", navigationType: "fragment" }`
- `<a href="#sec2">` click → `{ frameId, url: "BASE/spa#sec2", navigationType: "fragment" }`

**Missing information in CDP events alone:**
1. `pushState` and `replaceState` both emit `navigationType: "historyApi"` with no `isReplace` flag or entry ID.
2. `history.back()`, `history.forward()`, `history.go(-2)`, and a new `#sec2` fragment push all emit `navigationType: "fragment"` with no direction, no step delta, and no entry ID.
3. Consequently, an events-only host cannot decide whether to push, replace, go back, or go forward without calling `Page.getNavigationHistory`.

#### 1C. ID-Based History-Diff Workaround (`Needs Chromium history? = yes`)
All 8 steps matched (`exactMatch = true`, including full entry URL lists):
1. Initial `/spa` → Core `[/spa] (c=0)` == Chromium `[/spa] (c=0)`
2. `pushState('/spa/s2')` → new entry id → `navigate+commit` → `[/spa, /spa/s2] (c=1)`
3. `pushState('/spa/s3')` → new entry id → `navigate+commit` → `[/spa, /spa/s2, /spa/s3] (c=2)`
4. `history.back()` → existing entry id (`delta=-1`) → `1x container_back` → `[/spa, /spa/s2, /spa/s3] (c=1)`
5. `history.forward()` → existing entry id (`delta=+1`) → `1x container_forward` → `[/spa, /spa/s2, /spa/s3] (c=2)`
6. `history.go(-2)` → existing entry id (`delta=-2`) → `2x container_back` → `[/spa, /spa/s2, /spa/s3] (c=0)`
7. `pushState('/spa/branch')` after back → **new entry id** (distinguished from `forward` by ID, not length/cursor) → `navigate+commit` → `[/spa, /spa/branch] (c=1)`
8. Fragment link `#sec2` click → new entry id → `navigate+commit` → `[/spa, /spa/branch, /spa/branch#sec2] (c=2)`

#### 1D. `replaceState` Across All 3 Positions (`Back + Navigate + Commit`, `Needs Chromium history? = yes`)
- **First entry (`cursor=0, len=1`):** `container_back` returns `noop = "at_boundary"`, so `Navigate + Commit` appends instead of replacing.
  - Core: `url=/spa/replaced, len=2, cursor=1, entries=[/spa, /spa/replaced]`
  - Chromium raw: `currentIndex=1, entries=[{#31 about:blank}, {#33 /spa/replaced}]` → norm `len=1, cursor=0, entries=[/spa/replaced]` (**Mismatch**)
- **Last entry with predecessor (`cursor=1, len=2`):** `Back + Navigate + Commit` succeeds.
  - Core: `url=/spa/replaced, len=2, cursor=1, entries=[/spa, /spa/replaced]`
  - Chromium raw: `currentIndex=2, entries=[{#36 about:blank}, {#38 /spa}, {#40 /spa/replaced}]` → norm `len=2, cursor=1, entries=[/spa, /spa/replaced]` (**Match with adapter**)
- **Middle entry with forward history (`cursor=1, len=3`):** `Back + Navigate + Commit` truncates `/spa/s3`.
  - Core: `url=/spa/replaced, len=2, cursor=1, entries=[/spa, /spa/replaced]`
  - Chromium raw: `currentIndex=2, entries=[{#42 about:blank}, {#44 /spa}, {#46 /spa/replaced}, {#47 /spa/s3}]` → norm `len=3, cursor=1, entries=[/spa, /spa/replaced, /spa/s3]` (**Mismatch**)

#### 1E. >50 `pushState` Calls (55 pushes from `/spa`)
- Core: `url=/spa/cap-55, historyLength=56, cursor=55, first=/spa, last=/spa/cap-55`
- Chromium raw: `rawEntryCount=50, currentIndex=49, firstRaw={#49 about:blank}, lastRaw={#107 /spa/cap-55}`
- Chromium normalized: `historyLength=49, cursor=48, first=/spa/cap-7, last=/spa/cap-55` (**Mismatch** — Chromium silently caps navigation history at 50 raw entries, evicting `/spa` and `/spa/cap-1`..`/spa/cap-6`)

---

### Scenario 2 — Core-Initiated `back()` and `forward()`

- **2A (`Page.navigate` — wrong execution choice for a history effect):**
  - Setup: Core `[/page-a, /page-b, /page-c] (c=2)` == Chromium norm `[/page-a, /page-b, /page-c] (c=2)`
  - After `core.back()` → `Page.navigate('/page-b')`: Core `len=3, c=1` vs Chromium norm `len=4, c=3, entries=[a, b, c, b]`
  - After `core.forward()` → `Page.navigate('/page-c')`: Core `len=3, c=2` vs Chromium norm `len=5, c=4, entries=[a, b, c, b, c]`
- **2B (`Page.navigateToHistoryEntry`, `Needs Chromium history? = yes`):**
  - `core.back()`: `effectUrl=/page-b`, `chosenEntryUrl=/page-b` (`urlAssertionOk = true`), Core `len=3, c=1` == Chromium norm `len=3, c=1` (**Match with adapter**). Note: because of BFCache, `Page.loadEventFired` did not fire; completion was observed via `Page.frameNavigated` / `Page.navigatedWithinDocument`.
  - `core.forward()`: `effectUrl=/page-c`, `chosenEntryUrl=/page-c` (`urlAssertionOk = true`), Core `len=3, c=2` == Chromium norm `len=3, c=2` (**Match with adapter**).
- **2C (Pre-misaligned by unreported `pushState('/spa/unreported')`):**
  - Before `core.back()`: Core `[/page-a, /spa] (c=1)` vs Chromium raw `currentIndex=3, entries=[{#131 about:blank}, {#133 /page-a}, {#135 /spa}, {#137 /spa/unreported}]` (norm `len=3, c=2`).
  - After `core.back()` via `Page.navigateToHistoryEntry`: `effectUrl=/page-a`, **`chosenEntryUrl=/spa` (`urlAssertionOk = false`)** — Core `url=/page-a, len=2, c=0` vs Chromium norm `url=/spa, len=3, c=1` (**Mismatch**).

---

### Scenario 7 — Session Save, Chrome Restart, Restore, and Post-Restore `back()` / `forward()`

- Pre-restart: Core `[/page-a, /page-b, /page-c] (c=1, url=/page-b)` == Chromium norm `[/page-a, /page-b, /page-c] (c=1, url=/page-b)`.
- Immediately after Chrome restart + `workspace_set_session_text` + loading `currentUrl` (`/page-b`):
  - Core: `url=/page-b, len=3, cursor=1, entries=[/page-a, /page-b, /page-c]`
  - Chromium raw: `currentIndex=1, entries=[{#8 about:blank}, {#10 /page-b}]` → norm `len=1, cursor=0, entries=[/page-b]` (**Mismatch**)
- **7A (`Page.navigateToHistoryEntry` after restore, `Needs Chromium history? = yes`):**
  - `core.back()`: `effectUrl=/page-a`, **`chosenEntryUrl="about:blank"` (`urlAssertionOk = false`)** — Chromium raw `currentIndex=0` (`about:blank`), norm `url=null, len=1, cursor=null` vs Core `url=/page-a, len=3, cursor=0` (**Mismatch**).
  - `core.forward()`: `effectUrl=/page-b`, `chosenEntryUrl=/page-b` (`urlAssertionOk = true`), Chromium norm `len=1, cursor=0` vs Core `len=3, cursor=1` (**Mismatch**).
- **7B (`Page.navigate` fallback after restore, `Needs Chromium history? = no`):**
  - `core.back()`: loads `/page-a` (`urlMatch = true`), but Chromium raw `currentIndex=2, entries=[{#13 about:blank}, {#15 /page-b}, {#17 /page-a}]` → norm `len=2, cursor=1, entries=[/page-b, /page-a]` vs Core `len=3, cursor=0, entries=[/page-a, /page-b, /page-c]` (**Mismatch**).
  - `core.forward()`: loads `/page-b` (`urlMatch = true`), Chromium raw `currentIndex=3, entries=[{#13 about:blank}, {#15 /page-b}, {#17 /page-a}, {#19 /page-b}]` → norm `len=3, cursor=2, entries=[/page-b, /page-a, /page-b]` vs Core `len=3, cursor=1, entries=[/page-a, /page-b, /page-c]` (**Mismatch**).

---

### Scenario 3 — Link Click (Real CDP Mouse Input)

- **3A (Plain ADR-026):** Core stays at `/link-source (len=1, c=0)` while Chromium raw is `currentIndex=2, entries=[{#139 about:blank}, {#141 /link-source}, {#143 /page-b}]` (norm `len=2, c=1`) (**Mismatch**).
- **3B (Events-only adapter, `Needs Chromium history? = no`):** Listening to unsolicited `Page.frameNavigated` and calling `container_navigate` (swallowing `StartLoad`) + `container_commit` yields Core `[/link-source, /page-b] (len=2, c=1)` == Chromium norm `[/link-source, /page-b] (len=2, c=1)` (raw `currentIndex=2, entries=[{#146 about:blank}, {#148 /link-source}, {#150 /page-b}]`) (**Match with adapter**).

---

### Scenario 6 — Popup (`window.open` Triggered by Real CDP Click)

- **6A (Plain ADR-026):** Core has `1` tab (`[/popup-source]`); Chromium has `2` page targets (opener + popup raw `currentIndex=0, entries=[{#162 /popup-target}]`, no leading `about:blank`) (**Mismatch**).
- **6B (Events-only adapter, `Needs Chromium history? = no`):** Listening to `Target.targetCreated` (`openerId === targetId`) and calling `container_new_tab` (swallowing `StartLoad`) + `container_commit` yields `2` core tabs and popup tab Core `[/popup-target] (len=1, c=0)` == Chromium norm `[/popup-target] (len=1, c=0)` (raw `currentIndex=0, entries=[{#176 /popup-target}]`) (**Match with adapter**).

---

### Scenario 4 — Plain Navigation, Load Failure, and HTTP 302 Redirect

- **4A (Plain navigation):** `/page-a` → `/page-b`: Core `[/page-a, /page-b] (len=2, c=1)` == Chromium norm `[/page-a, /page-b] (len=2, c=1)` (**Match**).
- **4B (Load failure `/fail-reset`, `cdpErrorText = "net::ERR_EMPTY_RESPONSE"`):**
  - Core (after `container_fail`): `url=/page-b, len=2, cursor=1, entries=[/page-a, /page-b]` (ADR-005 discards failed loads).
  - Chromium raw: `currentIndex=3, entries=[{#179 about:blank}, {#181 /page-a}, {#183 /page-b}, {#189 /fail-reset}]` → norm `url=/fail-reset, len=3, cursor=2, entries=[/page-a, /page-b, /fail-reset]` (**Mismatch** — Chromium records a navigable error-page entry in its history).
- **4C (HTTP 302 redirect `/redirect-302` → `/redirect-target`):**
  - Plain ADR-026: Core `[/page-a, /redirect-302] (len=2, c=1)` vs Chromium raw `currentIndex=2, entries=[{#193 about:blank}, {#196 /page-a}, {#198 /redirect-target}]` (**Mismatch**).
  - Events-only adapter (`Needs Chromium history? = no`): Overwriting pending target with `Page.frameNavigated`'s final URL via `container_navigate('/redirect-target')` before `container_commit` yields Core `[/page-a, /redirect-target] (len=2, c=1)` == Chromium norm `[/page-a, /redirect-target] (len=2, c=1)` (raw `currentIndex=2, entries=[{#201 about:blank}, {#205 /page-a}, {#208 /redirect-target}]`) (**Match with adapter**).

---

### Scenario 5 — `stop()` and Overlapping Navigations with Late Callbacks

- **5A (`stop()` during `/slow?ms=1500`):** Core `[/page-a] (len=1, c=0)` == Chromium raw `currentIndex=1, entries=[{#211 about:blank}, {#213 /page-a}]` (norm `[/page-a], len=1, c=0`); `supersededDelivered = false`, `droppedCallbacks = 1` (**Match**).
- **5B (Overlapping `/slow?ms=1500` superseded by `/page-b`):** Core `[/page-a, /page-b] (len=2, c=1)` == Chromium raw `currentIndex=2, entries=[{#220 about:blank}, {#222 /page-a}, {#225 /page-b}]` (norm `[/page-a, /page-b], len=2, c=1`); `fastDelivered = true`, `supersededDelivered = false`, `droppedCallbacks = 1` (**Match**).

---

## Core API Gaps Identified (None Implemented)

| # | Gap | Observed in | Smallest additive change that would close it |
|---|---|---|---|
| 1 | No in-place history replacement | Scenario 1D (`replaceState` on first and middle entries) | Add `TabEvent::ReplaceCurrent(String)` (replaces `entries[cursor].url` without mutating `entries.len()` or truncating forward history) |
| 2 | No non-effecting engine-initiated sync events | Scenarios 1C, 3B, 6B (workarounds must call `Navigate`/`Back`/`Forward`/`NewTab` and swallow `StartLoad`) | Add host-report variants (e.g. `TabEvent::EngineCommitted(String)`, `TabEvent::EngineTraversed(isize)`) that update core state with `TabEffect::None` |
| 3 | No redirect-aware commit | Scenario 4C (workaround must issue a second `Navigate(final_url)` before `Commit`) | Add `TabEvent::CommitUrl(String)` (or optional final URL on `Commit`) |
| 4 | No configurable history cap / eviction | Scenario 1E (>50 `pushState` calls) | Add optional `max_history_entries: Option<usize>` on `TabMachine` / `Workspace` to evict oldest entries identically to the engine |
| 5 | Error pages are never history entries (ADR-005) | Scenario 4B (`net::ERR_EMPTY_RESPONSE` appends `/fail-reset` in Chromium) | Would require either a semantic change to ADR-005 (allowing error-entry commits) or host-side divergence acceptance |
| 6 | No opener linkage on `NewTab` | Scenario 6B (`window.open` popup) | Add optional `opener_tab_id: Option<u64>` metadata to `ContainerEvent::NewTab` / `TabSummary` |
| 7 | JS snapshot omits `historyLength` and `cursor` | All scenarios (host had to parse `container_session_text`) | Expose `historyLength` and `cursor` on `TabSummary` in `browser-core-wasm` |

---

## What Was Not Tested or Stayed Inconclusive

- **Subframe (`<iframe>`) history entries:** Chromium interleaves iframe navigations into tab-level session history; this spike tested top-level main-frame navigations only.
- **Other failure modes and redirects:** Only socket-reset (`net::ERR_EMPTY_RESPONSE`) and HTTP 302 were tested; HTTP 4xx/5xx error pages, TLS certificate errors, `<meta http-equiv="refresh">`, JS `location.replace()`, `beforeunload` cancellation, POST form submissions, downloads, and `target="_blank" rel="noopener"` were not tested.
- **Other engines:** WebKit, WebView2, Lightpanda, and HTTP-only hosts were out of scope.

---

## Recommendation

### 1. Can `browser-core` be the source of truth for history over Chromium?

**No — stop the Chromium-history-as-core-source-of-truth direction.**

Even with an adapter, maintaining history parity against Chromium fails on four independent grounds:
1. **Chromium is already the de facto source of truth for SPA history:** Chrome 159's `Page.navigatedWithinDocument` emits `"historyApi"` for both `pushState` and `replaceState` and `"fragment"` for `back`, `forward`, `go(-2)`, and `#hash` links (Scenario 1B). The host *must* query `Page.getNavigationHistory` and diff entries by `id` (`Needs Chromium history? = yes`) — i.e., copying Chromium's history into the core rather than driving Chromium from the core.
2. **Irreconcilable history semantics without rewriting state:** `replaceState` on first or middle entries (Scenario 1D), Chromium's hard 50-entry history cap (Scenario 1E), and Chromium recording failed navigations as history entries while ADR-005 discards them (Scenario 4B) all produce mismatches that existing core events cannot close without rewriting session text.
3. **Post-restart restore cannot repopulate Chromium's history stack:** After restarting Chrome and restoring `workspace_session_text()` (Scenario 7), CDP has no API to inject historical entries into a new target. `Page.navigateToHistoryEntry` lands on raw `about:blank` (`chosenEntryUrl !== effectUrl`), while `Page.navigate` loads the right URLs but diverges Chromium's history list (`[/page-b, /page-a, /page-b]` vs `[/page-a, /page-b, /page-c]`).
4. **Fragile coupling:** Any single missed SPA mutation immediately causes `Page.navigateToHistoryEntry` to navigate to the wrong URL (Scenario 2C).

### 2. If not, which parts of `browser-core` are still useful over Chromium without owning its history?

- **Navigation resolution (`resolve_navigation`):** Remains 100% useful as a pure, deterministic pre-navigation classifier (`Url` / `Search` / `Rejection`) with scheme and control-byte guards before touching CDP.
- **Tab and window IDs / workspace topology (`Workspace`, `TabContainer`):** Useful as a deterministic, engine-agnostic handle table (`window_id`, `tab_id`, strip order, active focus) mapped onto CDP `targetId`s, provided the host mirrors engine-created/closed targets (`Target.targetCreated` / `targetDestroyed`).
- **Observation text (`observe_text()`):** Useful as a compact, injection-hardened prompt projection of windows, tabs, active markers, and agent-owned actions — *if* the host either stops claiming core history parity with Chromium (executing `back`/`forward` via `Page.navigate` or letting Chromium own history) or treats `observe_text()` as a logical workspace view rather than a mirror of Chromium's internal `NavigationController`.
- **Session persistence (`to_workspace_text` / `from_workspace_text`):** Useful for saving and restoring **workspace layout and current tab URLs/titles/favicons** across restarts, *not* for restoring Chromium's native back/forward stack.

Where `browser-core` **can** remain the full, exact source of truth for history is an **HTTP-only / non-Chromium host** (where no competing browser history engine exists and `StartLoad(url)` is executed directly), or frozen as a complete, self-contained decision-core library.
