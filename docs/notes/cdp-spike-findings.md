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
| Execution | Independent scenarios run in parallel per pass (`1, 2, 7, 3, 6, 4, 5`) |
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
`http://127.0.0.1:64761`).

| Scenario | Variant | Core state (`url`, `len`, `cursor`, `entries`) | Chromium normalized (`url`, `len`, `cursor`, `entries`) | Classification | Workaround | Needs Chromium history? |
|---|---|---|---|---|---|---|
| **1A.** SPA (`pushState`, `replaceState`, `history.back`) | Plain ADR-026 | `/spa`, `1`, `0`, `[/spa]` | `/spa`, `2`, `0`, `[/spa, /spa/step-2-replaced]` | **Mismatch** | None | N/A |
| **1B.** SPA CDP-events-only (`navigatedWithinDocument` + `frameStartedNavigating`) | CDP events only | N/A (cannot classify all ops) | See raw payloads below | **Mismatch** | `navigatedWithinDocument` alone is insufficient (`pushState`≡`replaceState` as `"historyApi"`; `back`/`forward`/`go(-2)`≡`#sec2` as `"fragment"`). Adding `frameStartedNavigating` distinguishes traversal (`"historySameDocument"`) from `#sec2` (nothing), but still gives no direction/delta and nothing for `pushState` vs `replaceState`. | No (attempted, incomplete) |
| **1C.** SPA `pushState`, `back`, `forward`, `go(-2)`, push-after-back, `#sec2` | ID-based history diff | `/spa/branch#sec2`, `3`, `2`, `[/spa, /spa/branch, /spa/branch#sec2]` | `/spa/branch#sec2`, `3`, `2`, `[/spa, /spa/branch, /spa/branch#sec2]` | **Match with adapter** | Match `Page.getNavigationHistory` entries by `id` → `navigate+commit` or `Nx back/forward` (swallowing `StartLoad`) | **Yes** |
| **1D.** `replaceState` (3 positions) | `Back + Navigate + Commit` | First: `[/spa, /spa/replaced]` (`2`, `1`)<br>Last: `[/spa, /spa/replaced]` (`2`, `1`)<br>Middle: `[/spa, /spa/replaced]` (`2`, `1`) | First: `[/spa/replaced]` (`1`, `0`)<br>Last: `[/spa, /spa/replaced]` (`2`, `1`)<br>Middle: `[/spa, /spa/replaced, /spa/s3]` (`3`, `1`) | **Mismatch** *(works only on last entry with predecessor; fails on first and middle — closable by additive `ReplaceCurrent`)* | `Back` (swallow `StartLoad`) + `Navigate` + `Commit` | **Yes** |
| **1E.** >50 `pushState` calls (55 pushes) | ID-based adapter | `/spa/cap-55`, `56`, `55`, `[/spa … /spa/cap-55]` | `/spa/cap-55`, `49`, `48`, `[/spa/cap-7 … /spa/cap-55]` (raw `50`, capped) | **Mismatch** *(policy difference)* | None (Chromium caps history at 50 raw entries and evicts oldest; core is uncapped) | **Yes** |
| **1F.** SPA via Navigation API `currententrychange` (`Runtime.addBinding` + isolated world) | Isolated-world binding | Steps 1–7 (`push`, `back`, `forward`, `go(-2)`, push-after-back, `#sec2`): exact match.<br>Step 8 (`replaceState`): stale `entries[2]` (`/spa/nav-branch#sec2` vs `/spa/nav-replaced`) | Steps 1–7: exact match.<br>Step 8: `/spa/nav-replaced`, `3`, `2` | **Match with adapter** (steps 1–7) / **Mismatch** on `replaceState` *(additive gap)* | Drive core from `navigation` `currententrychange` (`navigationType`, `from.index`, `currentEntry.index`, checking `isTrusted`). `currententrychange` does **not** fire for cross-document navigation or `location.replace()` (see note below on `navigation.activation.navigationType`). | **No** |
| **2A.** Core `back` & `forward` | `Page.navigate` | `/page-c`, `3`, `2`, `[a, b, c]` | `/page-c`, `5`, `4`, `[a, b, c, b, c]` | **Wrong execution choice** *(not a core mismatch)* | Executing a history effect via `Page.navigate` appends entries in Chromium | No |
| **2B.** Core `back` & `forward` | `Page.navigateToHistoryEntry` | `/page-c`, `3`, `2`, `[a, b, c]` | `/page-c`, `3`, `2`, `[a, b, c]` (`chosenEntryUrl === effectUrl`) | **Match with adapter** | Look up `entries[currentIndex ± 1].id` and call `Page.navigateToHistoryEntry` (wait on `frameNavigated` / `navigatedWithinDocument` due to BFCache) | **Yes** |
| **2C.** Core `back` after unreported `pushState` | `Page.navigateToHistoryEntry` | `/page-a`, `2`, `0`, `[/page-a, /spa]` | `/spa`, `3`, `1`, `[/page-a, /spa, /spa/unreported]` (`chosenEntryUrl !== effectUrl`) | **Mismatch** | Pre-existing misalignment causes `navigateToHistoryEntry` to land on `/spa` instead of `effect.url` (`/page-a`) | **Yes** |
| **7A.** Session save, Chrome restart, restore + `back`/`forward` | `navigateToHistoryEntry` after restore | After `back`: `/page-a`, `3`, `0`, `[a, b, c]`<br>After `forward`: `/page-b`, `3`, `1`, `[a, b, c]` | After `back`: `null` (`about:blank`), `1`, `null`<br>After `forward`: `/page-b`, `1`, `0`, `[/page-b]` | **Mismatch** *(no direct history-injection mechanism found; replay not measured)* | Fresh Chrome has no restored history stack; `currentIndex - 1` lands on raw `about:blank` (`chosenEntryUrl !== effectUrl`) | **Yes** |
| **7B.** Session save, Chrome restart, restore + `back`/`forward` | `Page.navigate` fallback after restore | After `back`: `/page-a`, `3`, `0`, `[a, b, c]`<br>After `forward`: `/page-b`, `3`, `1`, `[a, b, c]` | After `back`: `/page-a`, `2`, `1`, `[b, a]`<br>After `forward`: `/page-b`, `3`, `2`, `[b, a, b]` | **Mismatch** *(URLs loaded correctly; only Chromium's internal history list differed)* | `Page.navigate` loads the exact right URLs (`/page-a`, `/page-b`, `urlMatch = true`), but Chromium's internal history entries and cursor diverge | **No** |
| **3.** Link click (real CDP mouse input) | Plain / Events-only adapter | Plain: `/link-source` (`1`, `0`)<br>Adapter: `/page-b` (`2`, `1`) | `/page-b`, `2`, `1`, `[/link-source, /page-b]` | Plain: **Mismatch**<br>Adapter: **Match with adapter** | `Page.frameNavigated` (unsolicited) → `container_navigate` (swallow `StartLoad`) + `container_commit` | **No** |
| **6.** Popup (`window.open` via real CDP click) | Plain / Events-only adapter | Plain: `1` tab<br>Adapter: `2` tabs, popup `/popup-target` (`1`, `0`) | `2` targets; popup `/popup-target` (`1`, `0`) | Plain: **Mismatch**<br>Adapter: **Match with adapter** | `Target.targetCreated` (`openerId`) → `container_new_tab` (swallow `StartLoad`) + `container_commit` | **No** |
| **4A.** Plain navigation (`/page-a` → `/page-b`) | Plain ADR-026 | `/page-b`, `2`, `1`, `[/page-a, /page-b]` | `/page-b`, `2`, `1`, `[/page-a, /page-b]` | **Match** | None | **No** |
| **4B.** Load failure (`/fail-reset`, `net::ERR_EMPTY_RESPONSE`) | Plain ADR-026 | `/page-b`, `2`, `1`, `[/page-a, /page-b]` | `/fail-reset`, `3`, `2`, `[/page-a, /page-b, /fail-reset]` | **Mismatch** *(policy difference)* | ADR-005 discards failed loads, whereas Chromium appends an error-page entry. A host *could* report `Commit` for the error page to match Chromium's list, at the cost of losing the failure signal. | N/A |
| **4C.** HTTP 302 redirect (`/redirect-302` → `/redirect-target`) | Plain / Events-only adapter | Plain: `/redirect-302` (`2`, `1`)<br>Adapter: `/redirect-target` (`2`, `1`) | `/redirect-target`, `2`, `1`, `[/page-a, /redirect-target]` | Plain: **Mismatch**<br>Adapter: **Match with adapter** | `Page.frameNavigated` final URL → overwrite pending via `container_navigate(finalUrl)` before `container_commit` | **No** |
| **5A.** `stop()` during `/slow` | Plain ADR-026 | `/page-a`, `1`, `0`, `[/page-a]` | `/page-a`, `1`, `0`, `[/page-a]` | **Match** | None (`droppedCallbacks = 1`) | **No** |
| **5B.** Overlapping loads (`/slow` superseded by `/page-b`) | Plain ADR-026 | `/page-b`, `2`, `1`, `[/page-a, /page-b]` | `/page-b`, `2`, `1`, `[/page-a, /page-b]` | **Match** | None (`fastDelivered = true`, `supersededDelivered = false`, `droppedCallbacks = 1`) | **No** |

---

## Raw Core & Chromium Values (Run 1; Runs 2 & 3 Identical)

Fixture server base in Run 1: `BASE = http://127.0.0.1:64761`.

### Scenario 1 — `history.pushState`, `replaceState`, In-Page Traversal, Fragment Link, >50 Cap, and Navigation API

#### 1A. Plain ADR-026 (no workaround)
- Initial `/spa`: Core `[/spa] (c=0)` == Chromium norm `[/spa] (c=0)` (**Match**).
- After `pushState('/spa/step-2')`: Core `[/spa] (len=1, c=0)` vs Chromium norm `[/spa, /spa/step-2] (len=2, c=1)` (**Mismatch**).
- After `replaceState('/spa/step-2-replaced')`: Core `[/spa] (len=1, c=0)` vs Chromium norm `[/spa, /spa/step-2-replaced] (len=2, c=1)` (**Mismatch**).
- After `history.back()`: Core `[/spa] (len=1, c=0)` vs Chromium norm `[/spa, /spa/step-2-replaced] (len=2, c=0)` (**Mismatch**).

#### 1B. CDP-Events-Only Attempt (`Page.navigatedWithinDocument` + `Page.frameStartedNavigating`)
Exact CDP event payloads observed from Chrome 159:

| Operation | `Page.navigatedWithinDocument.navigationType` | `Page.frameStartedNavigating.navigationType` |
|---|---|---|
| `pushState('/spa/step-2')` | `"historyApi"` | *(none — `[]`)* |
| `replaceState('/spa/step-2-replaced')` | `"historyApi"` | *(none — `[]`)* |
| `pushState('/spa/step-3')` | `"historyApi"` | *(none — `[]`)* |
| `history.back()` | `"fragment"` | `"historySameDocument"` |
| `history.forward()` | `"fragment"` | `"historySameDocument"` |
| `history.go(-2)` | `"fragment"` | `"historySameDocument"` |
| Fragment link click (`#sec2`) | `"fragment"` | *(none — `[]`)* |
| Cross-doc `location.href = '/page-b'` | *(n/a)* | `"differentDocument"` |
| Cross-doc `location.replace('/page-c')` | *(n/a)* | `"differentDocument"` |

**What this proves:**
- `Page.navigatedWithinDocument` alone is insufficient (`pushState` ≡ `replaceState` as `"historyApi"`; `back`/`forward`/`go(-2)` ≡ `#sec2` as `"fragment"`).
- `Page.frameStartedNavigating` *does* separate same-document traversals (`"historySameDocument"`) from hash links (emits nothing), but still carries no direction/step delta and emits nothing for `pushState` vs `replaceState` (and reports `"differentDocument"` identically for both `location.href` and `location.replace`).
- However, `Page.getNavigationHistory` is **not** the only source for same-document changes: Scenario 1F below shows that the Navigation API (`currententrychange`) provides `navigationType`, `from.index`, and `currentEntry.index` without calling `Page.getNavigationHistory`.

#### 1C. ID-Based History-Diff Workaround (`Needs Chromium history? = yes`)
All 8 steps matched (`exactMatch = true`, including full entry URL lists):
1. Initial `/spa` → `[/spa] (c=0)`
2. `pushState('/spa/s2')` → new entry id → `navigate+commit` → `[/spa, /spa/s2] (c=1)`
3. `pushState('/spa/s3')` → new entry id → `navigate+commit` → `[/spa, /spa/s2, /spa/s3] (c=2)`
4. `history.back()` → existing entry id (`delta=-1`) → `1x container_back` → `[/spa, /spa/s2, /spa/s3] (c=1)`
5. `history.forward()` → existing entry id (`delta=+1`) → `1x container_forward` → `[/spa, /spa/s2, /spa/s3] (c=2)`
6. `history.go(-2)` → existing entry id (`delta=-2`) → `2x container_back` → `[/spa, /spa/s2, /spa/s3] (c=0)`
7. `pushState('/spa/branch')` after back → **new entry id** (distinguished from `forward` by ID) → `navigate+commit` → `[/spa, /spa/branch] (c=1)`
8. Fragment link `#sec2` click → new entry id → `navigate+commit` → `[/spa, /spa/branch, /spa/branch#sec2] (c=2)`

#### 1D. `replaceState` Across All 3 Positions (`Back + Navigate + Commit`, `Needs Chromium history? = yes`)
- **First entry (`cursor=0, len=1`):** `container_back` returns `noop = "at_boundary"`, so `Navigate + Commit` appends instead of replacing. Core `[/spa, /spa/replaced] (len=2, c=1)` vs Chromium norm `[/spa/replaced] (len=1, c=0)` (**Mismatch**).
- **Last entry with predecessor (`cursor=1, len=2`):** `Back + Navigate + Commit` matches: Core `[/spa, /spa/replaced] (len=2, c=1)` == Chromium norm `[/spa, /spa/replaced] (len=2, c=1)` (**Match with adapter**).
- **Middle entry with forward history (`cursor=1, len=3`):** `Back + Navigate + Commit` truncates `/spa/s3`. Core `[/spa, /spa/replaced] (len=2, c=1)` vs Chromium norm `[/spa, /spa/replaced, /spa/s3] (len=3, c=1)` (**Mismatch**).

#### 1E. >50 `pushState` Calls (55 pushes from `/spa`)
- Core: `url=/spa/cap-55, historyLength=56, cursor=55, first=/spa, last=/spa/cap-55`
- Chromium raw: `rawEntryCount=50, currentIndex=49` (keeps leading `about:blank` at index 0, evicts `/spa` and `/spa/cap-1`..`/spa/cap-6`)
- Chromium normalized: `historyLength=49, cursor=48, first=/spa/cap-7, last=/spa/cap-55` (**Mismatch — policy difference**)

#### 1F. Navigation API `currententrychange` via `Runtime.addBinding` + `Page.addScriptToEvaluateOnNewDocument` (`Needs Chromium history? = no`)
- **Isolated world (`worldName: "pbc-isolated"`, `executionContextName: "pbc-isolated"`):** Works cleanly — `navigation.addEventListener("currententrychange", ...)` fires for main-world `history.*` and fragment navigations without calling `Page.getNavigationHistory`:
  1. `pushState('/spa/nav-2')`: `{ navigationType: "push", fromIndex: 0, toIndex: 1, isTrusted: true }` → Core `[/spa, /spa/nav-2] (c=1)` (**Match**)
  2. `pushState('/spa/nav-3')`: `{ navigationType: "push", fromIndex: 1, toIndex: 2, isTrusted: true }` → Core `[/spa, /spa/nav-2, /spa/nav-3] (c=2)` (**Match**)
  3. `history.back()`: `{ navigationType: "traverse", fromIndex: 2, toIndex: 1, isTrusted: true }` → `delta = -1` → `1x container_back` → Core `c=1` (**Match**)
  4. `history.forward()`: `{ navigationType: "traverse", fromIndex: 1, toIndex: 2, isTrusted: true }` → `delta = +1` → `1x container_forward` → Core `c=2` (**Match**)
  5. `history.go(-2)`: `{ navigationType: "traverse", fromIndex: 2, toIndex: 0, isTrusted: true }` → `delta = -2` → `2x container_back` → Core `c=0` (**Match**)
  6. `pushState('/spa/nav-branch')` after back: `{ navigationType: "push", fromIndex: 0, toIndex: 1, isTrusted: true }` → Core `[/spa, /spa/nav-branch] (c=1)` (**Match**)
  7. Fragment link `#sec2` click: `{ navigationType: "push", fromIndex: 1, toIndex: 2, isTrusted: true }` → Core `[/spa, /spa/nav-branch, /spa/nav-branch#sec2] (c=2)` (**Match**)
  8. `replaceState('/spa/nav-replaced')`: `{ navigationType: "replace", fromIndex: -1, toIndex: 2, isTrusted: true }` → Core stays `[/spa, /spa/nav-branch, /spa/nav-branch#sec2]` vs Chromium `[/spa, /spa/nav-branch, /spa/nav-replaced]` (**Mismatch — additive gap: no `ReplaceCurrent`**)
- **Forgery resistance:**
  - **Main world:** `typeof window.__pbcNavReport === "function"`; page script directly forged `{ forged: true, navigationType: "push", toUrl: "https://evil.example/" }` (`pageCanCallBindingDirectly = true`).
  - **Isolated world (`pbc-isolated`):** `typeof window.__pbcNavReport === "undefined"` (`pageCanCallBindingDirectly = false`). **However**, main-world page script dispatched `new NavigationCurrentEntryChangeEvent('currententrychange', { navigationType: 'push', from: navigation.currentEntry })` on `window.navigation` and it **reached the isolated-world listener** (`pageCanForgeViaSyntheticEvent = true`), arriving with **`isTrusted: false`**. A production isolated-world script must therefore reject `!e.isTrusted`.
- **Limits of `currententrychange`:**
  - **Cross-document `location.href = '/page-b'`:** `currentEntryChangeFired = false`. `Page.frameStartedNavigating` reports `navigationType: "differentDocument"`. Chromium appends `#214 /page-b` (`norm len=4, c=3`).
  - **Cross-document `location.replace('/page-c')`:** `currentEntryChangeFired = false`. `Page.frameStartedNavigating` reports the **same** `navigationType: "differentDocument"` even though Chromium replaced `#214 /page-b` in-place with `#216 /page-c` (`norm len=4, c=3`, entries `[/spa, /spa/nav-branch, /spa/nav-replaced, /page-c]`). Thus `currententrychange` and `Page.frameStartedNavigating` do not distinguish cross-document `location.replace()` from `location.href`. However, a separate review probe on Chrome 159 with same-origin pages (not part of the spike harness, and not tested cross-origin) found that reading `navigation.activation.navigationType` on `pageshow` in the new document from an isolated world reported `"replace"` versus `"push"`, and `"traverse"` for back/forward.

---

### Scenario 2 — Core-Initiated `back()` and `forward()`

- **2A (`Page.navigate` — wrong execution choice for a history effect):**
  - Core `[/page-a, /page-b, /page-c] (c=2)` → `back` (`c=1`) → `forward` (`c=2`).
  - Chromium norm appends: `[a, b, c, b] (len=4, c=3)` then `[a, b, c, b, c] (len=5, c=4)`.
- **2B (`Page.navigateToHistoryEntry`, `Needs Chromium history? = yes`):**
  - `core.back()`: `effectUrl=/page-b`, `chosenEntryUrl=/page-b` (`urlAssertionOk = true`), exact match (`len=3, c=1`). Because of BFCache, `Page.loadEventFired` did not fire; completion was observed via `Page.frameNavigated` / `Page.navigatedWithinDocument`.
  - `core.forward()`: `effectUrl=/page-c`, `chosenEntryUrl=/page-c` (`urlAssertionOk = true`), exact match (`len=3, c=2`).
- **2C (Pre-misaligned by unreported `pushState('/spa/unreported')`):**
  - Before `core.back()`: Core `[/page-a, /spa] (c=1)` vs Chromium norm `[/page-a, /spa, /spa/unreported] (len=3, c=2)`.
  - After `core.back()` via `Page.navigateToHistoryEntry`: `effectUrl=/page-a`, **`chosenEntryUrl=/spa` (`urlAssertionOk = false`)** (**Mismatch**).

---

### Scenario 7 — Session Save, Chrome Restart, Restore, and Post-Restore `back()` / `forward()`

- Pre-restart: Core `[/page-a, /page-b, /page-c] (c=1, url=/page-b)` == Chromium norm `[/page-a, /page-b, /page-c] (c=1, url=/page-b)`.
- Immediately after Chrome restart + `workspace_set_session_text` + loading `currentUrl` (`/page-b`):
  - Core: `url=/page-b, len=3, cursor=1, entries=[/page-a, /page-b, /page-c]`
  - Chromium raw: `currentIndex=1, entries=[about:blank, /page-b]` → norm `len=1, cursor=0, entries=[/page-b]` (**Mismatch**).
- **7A (`Page.navigateToHistoryEntry` after restore, `Needs Chromium history? = yes`):**
  - `core.back()`: `effectUrl=/page-a`, **`chosenEntryUrl="about:blank"` (`urlAssertionOk = false`)** — Chromium lands on raw `about:blank` (`norm url=null, len=1, c=null`) vs Core `/page-a (len=3, c=0)` (**Mismatch — no direct history-injection mechanism found**).
  - `core.forward()`: `effectUrl=/page-b`, `chosenEntryUrl=/page-b` (`urlAssertionOk = true`), Chromium norm `len=1, c=0` vs Core `len=3, c=1` (**Mismatch**).
  - Note: Replaying the saved entries with `Page.navigate` and then `Page.navigateToHistoryEntry` can rebuild the list (as phase 1 of Scenario 7 does), at the cost of reloading every page; replay after a restart was not measured.
- **7B (`Page.navigate` fallback after restore, `Needs Chromium history? = no`):**
  - **Loaded URLs:** Both `core.back()` (`/page-a`) and `core.forward()` (`/page-b`) **loaded the exact correct URLs** (`urlMatch = true` on every step).
  - **Internal history list:** Only Chromium's internal history list differed: after `back()` Chromium had `[/page-b, /page-a] (len=2, c=1)` vs Core `[/page-a, /page-b, /page-c] (len=3, c=0)`; after `forward()` Chromium had `[/page-b, /page-a, /page-b] (len=3, c=2)` vs Core `[/page-a, /page-b, /page-c] (len=3, c=1)`.

---

### Scenario 3 — Link Click (Real CDP Mouse Input)

- **3A (Plain ADR-026):** Core stays at `/link-source (len=1, c=0)` vs Chromium norm `[/link-source, /page-b] (len=2, c=1)` (**Mismatch**).
- **3B (Events-only adapter, `Needs Chromium history? = no`):** Unsolicited `Page.frameNavigated` → `container_navigate` (swallow `StartLoad`) + `container_commit` → Core `[/link-source, /page-b] (len=2, c=1)` == Chromium norm `[/link-source, /page-b] (len=2, c=1)` (**Match with adapter**).

---

### Scenario 6 — Popup (`window.open` Triggered by Real CDP Click)

- **6A (Plain ADR-026):** Core has `1` tab (`[/popup-source]`); Chromium has `2` targets (opener + popup raw `currentIndex=0, entries=[/popup-target]`, no leading `about:blank`) (**Mismatch**).
- **6B (Events-only adapter, `Needs Chromium history? = no`):** `Target.targetCreated` (`openerId`) → `container_new_tab` (swallow `StartLoad`) + `container_commit` → `2` core tabs and popup tab Core `[/popup-target] (len=1, c=0)` == Chromium norm `[/popup-target] (len=1, c=0)` (**Match with adapter**).

---

### Scenario 4 — Plain Navigation, Load Failure, and HTTP 302 Redirect

- **4A (Plain navigation):** `/page-a` → `/page-b`: Core `[/page-a, /page-b] (len=2, c=1)` == Chromium norm `[/page-a, /page-b] (len=2, c=1)` (**Match**).
- **4B (Load failure `/fail-reset`, `cdpErrorText = "net::ERR_EMPTY_RESPONSE"`):**
  - Core (after `container_fail`): `[/page-a, /page-b] (len=2, c=1)` (ADR-005 discards failed loads).
  - Chromium norm: `[/page-a, /page-b, /fail-reset] (len=3, c=2)` (**Mismatch — policy difference**).
  - Note: A host *could* call `container_commit` for the error page to keep the history lists equal, at the cost of losing the failure signal (`TabEvent::Fail`) in core state and `observe_text()`.
- **4C (HTTP 302 redirect `/redirect-302` → `/redirect-target`):**
  - Plain ADR-026: Core `[/page-a, /redirect-302] (len=2, c=1)` vs Chromium norm `[/page-a, /redirect-target] (len=2, c=1)` (**Mismatch**).
  - Events-only adapter (`Needs Chromium history? = no`): Overwriting pending target with `Page.frameNavigated`'s final URL before `container_commit` yields exact match `[/page-a, /redirect-target] (len=2, c=1)` (**Match with adapter**).

---

### Scenario 5 — `stop()` and Overlapping Navigations with Late Callbacks

- **5A (`stop()` during `/slow?ms=1500`):** Core `[/page-a] (len=1, c=0)` == Chromium norm `[/page-a] (len=1, c=0)`; `supersededDelivered = false`, `droppedCallbacks = 1` (**Match**).
- **5B (Overlapping `/slow?ms=1500` superseded by `/page-b`):** Core `[/page-a, /page-b] (len=2, c=1)` == Chromium norm `[/page-a, /page-b] (len=2, c=1)`; `fastDelivered = true`, `supersededDelivered = false`, `droppedCallbacks = 1` (**Match**).

---

## Classification of Mismatches & Core API Gaps (None Implemented)

### 1. No direct history-injection mechanism found
- **Post-restart native Chromium history restoration (Scenario 7A/7B):** No direct way to inject history entries into a newly created target after Chrome restarts was found. Replaying the saved entries with `Page.navigate` and then `Page.navigateToHistoryEntry` can rebuild the list, as phase 1 of Scenario 7 does, at the cost of reloading every page; replay after a restart was not measured. Without replay, the core can still drive the right URLs via `Page.navigate` (Scenario 7B), while Chromium's own back/forward list differs.

### 2. Closable by a small additive core event
| # | Gap | Observed in | Smallest additive change |
|---|---|---|---|
| 1 | No in-place history replacement | Scenarios 1D, 1F (`replaceState` on first/middle entries, cross-doc `location.replace()`) | Add `TabEvent::ReplaceCurrent(String)` (updates `entries[cursor].url` in-place without mutating length or truncating forward history) |
| 2 | No non-effecting engine-initiated sync events | Scenarios 1C, 1F, 3B, 6B (workarounds call `Navigate`/`Back`/`Forward`/`NewTab` and swallow `StartLoad`) | Add host-report variants (e.g. `TabEvent::EngineCommitted(String)`, `TabEvent::EngineTraversed(isize)`) that return `TabEffect::None` |
| 3 | No redirect-aware commit | Scenario 4C (workaround issues a second `Navigate(final_url)` before `Commit`) | Add `TabEvent::CommitUrl(String)` (or optional final URL on `Commit`) |
| 4 | No opener linkage on `NewTab` | Scenario 6B (`window.open` popup) | Add optional `opener_tab_id: Option<u64>` metadata to `ContainerEvent::NewTab` / `TabSummary` |
| 5 | JS snapshot omits `historyLength` and `cursor` | All scenarios (host parsed `container_session_text`) | Expose `historyLength` and `cursor` on `TabSummary` in `browser-core-wasm` |

### 3. Policy differences
| # | Policy difference | Observed in | Trade-off |
|---|---|---|---|
| 6 | History capacity cap (50 entries in Chromium vs. uncapped in core) | Scenario 1E (55 `pushState` calls) | Core could add an optional `max_history_entries: Option<usize>` policy if matching Chromium's eviction is desired, or intentionally keep full history in core |
| 7 | Failed loads as history entries (Chromium records error pages; ADR-005 discards failed loads) | Scenario 4B (`net::ERR_EMPTY_RESPONSE`) | A host could report `Commit` for the error page to match Chromium's list, at the cost of losing the `Fail` signal in core state |

---

## What Was Not Tested or Stayed Inconclusive

- **Subframe (`<iframe>`) history entries:** Chromium interleaves iframe navigations into tab-level session history; this spike tested top-level main-frame navigations only.
- **Other failure modes and redirects:** Only socket-reset (`net::ERR_EMPTY_RESPONSE`), HTTP 302, and cross-document `location.replace()` were tested; HTTP 4xx/5xx error pages, TLS certificate errors, `<meta http-equiv="refresh">`, `beforeunload` cancellation, POST form submissions, downloads, and `target="_blank" rel="noopener"` were not tested.
- **Post-restart history replay:** Replaying saved entries via `Page.navigate` followed by `Page.navigateToHistoryEntry` after restarting Chrome was not measured.
- **Cross-origin `navigation.activation.navigationType`:** The separate review probe on Chrome 159 (not part of the spike harness) tested `navigation.activation.navigationType` on `pageshow` with same-origin pages only; cross-origin behavior was not tested.
- **Other engines:** WebKit, WebView2, Lightpanda, and HTTP-only hosts were out of scope.

---

## Recommendation (Cost vs. Value)

### 1. Can `browser-core` be the source of truth for history over Chromium?

**Over Chromium, the core is a follower of engine state, not the driver — stop pursuing exact Chromium history mirroring on cost-vs.-value grounds.**

- **Post-restart history restoration (Scenario 7):** No direct way to inject history entries into a fresh Chromium target was found. Replaying the entries with `Page.navigate` and then `Page.navigateToHistoryEntry` can rebuild the list (as phase 1 of Scenario 7 does), at the cost of reloading every page (not measured after a restart). Without replay, `Page.navigate` fallback (7B) still loads the right URLs while Chromium's internal history list differs.
- **What *is* achievable, and why the cost outweighs the value:** Most live-session mismatches *could* be closed by combining small additive core events (`ReplaceCurrent`, non-effecting engine sync events, `CommitUrl`), policy choices (50-entry cap, deciding whether error pages commit), and a host that combines isolated-world Navigation API hooks (`currententrychange` with `isTrusted` checks in Scenario 1F for same-document changes, and `navigation.activation.navigationType` on `pageshow` for cross-document `location.replace()` vs. `location.href` — observed on same-origin pages in a separate Chrome 159 review probe, not part of the spike harness and untested cross-origin) or `Page.getNavigationHistory` diffs, plus `Page.getNavigationHistory` lookups for `Page.navigateToHistoryEntry` (Scenarios 1C, 2B).
- **The architectural verdict:** Doing all of that means the host is continuously observing Chromium's `NavigationController` and replaying mutations into `browser-core` just to keep a shadow copy of state Chromium already maintains — and any missed mutation immediately desynchronizes `Page.navigateToHistoryEntry` (Scenario 2C). The synchronization cost is high, while the value of duplicating Chromium's history stack inside `browser-core` is low.

### 2. If not, which parts of `browser-core` are still useful over Chromium without owning its history?

- **Navigation resolution (`resolve_navigation`):** High value, zero sync cost — pure, deterministic URL/search/rejection classification with scheme and control-byte guards before touching CDP.
- **Tab and window IDs / workspace topology (`Workspace`, `TabContainer`):** Useful as a deterministic, engine-agnostic handle table (`window_id`, `tab_id`, strip order, active focus) mapped onto CDP `targetId`s via `Target.targetCreated` / `targetDestroyed` (no Chromium history read required).
- **Observation text (`observe_text()`):** Useful as a compact, injection-hardened prompt projection of windows, tabs, current URLs, active markers, and agent-owned actions — provided the host treats it as a logical workspace view (either driving `back`/`forward` via `Page.navigate` as in 7B or delegating history queries to Chromium) rather than claiming exact `NavigationController` parity.
- **Session persistence (`to_workspace_text` / `from_workspace_text`):** Useful for persisting and restoring **workspace topology and current tab URLs/titles/favicons** across restarts, with `Page.navigate` fallback (7B) able to reload saved URLs even though Chromium's native back/forward stack starts fresh.

Where `browser-core` **can** remain the full, low-cost source of truth for history is an **HTTP-only / non-Chromium host** (where no competing browser history engine exists and `StartLoad(url)` is executed directly), or frozen as a complete decision-core library.
