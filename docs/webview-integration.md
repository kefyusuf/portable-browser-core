# WebView integration guide

How to use `portable-browser-core` as the decision layer of a WebView-based
browser host — headed or headless. The division of labor is fixed by
[ADR-004](decisions/ADR-004-navigation-resolution-policy.md) and qualified for
asynchronous engines by
[ADR-026](decisions/ADR-026-host-lifecycle-correlation.md): **the core decides,
the host executes and correlates engine callbacks.** Nothing in the package
performs I/O, touches the network, or renders anything.

## What the package provides

The npm package (see [ADR-016](decisions/ADR-016-npm-packaging.md),
[ADR-017](decisions/ADR-017-browser-targets.md), and
[ADR-030](decisions/ADR-030-npm-publishing-policy.md)) ships three glue flavors
over one release WASM binary:

| Flavor | Subpath / Resolution | Initialization |
|---|---|---|
| `web/` | `portable-browser-core/web` (also default `.` export in browsers and common bundlers such as Vite and esbuild) | Explicit `await init()` required before calling exports |
| `bundler/` | `portable-browser-core/bundler` (opt-in subpath for bundlers configured with native ESM WASM support; common bundlers do **not** set the `"bundler"` export condition) | Auto-initialized via ESM `.wasm` import when supported by the bundler |
| `nodejs/` | `portable-browser-core` in Node.js (`"node"` condition) | Auto-initialized synchronously on `import` or `require` |

All three expose the identical surface: `resolve_navigation`,
`WorkspaceBinding` (with its flat event methods, including `move_window`,
`container_replace_url`, and `container_history`), `observe_text()`, and the
session passthroughs. Each flavor directory includes its own `package.json`
(`"type": "module"` for `web/` and `bundler/`, `"type": "commonjs"` for
`nodejs/`).

### Initializing in browsers, Vite, and WebViews

Common bundlers (including Vite and esbuild) do not set the `"bundler"` export
condition, so the main entry (`portable-browser-core`) resolves to `web/` in
browsers. Import `portable-browser-core/web` (or the main entry) and invoke
the default `init()` export once before using `resolve_navigation` or
`WorkspaceBinding`:

```js
import init, { resolve_navigation, WorkspaceBinding } from 'portable-browser-core/web';

await init();
const decision = resolve_navigation('example.com');
const workspace = new WorkspaceBinding();
```

## Agent decisions vs. engine-owned factual reports

A host sits between **two distinct callers** that talk to the same core
instance on a single serialized loop:

1. **Agent / user intent (decisions):**
   - `resolve_navigation(raw)` — classify address-bar input (`url`, `search`, `reject`)
   - `new_window`, `close_window`, `activate_window`, `move_window`
   - `container_new_tab`, `container_close_tab`, `container_activate_tab`, `container_move_tab`
   - `container_navigate`, `container_back`, `container_forward`, `container_reload`, `container_stop`
2. **Engine-owned factual reports (observed reality — host only):**
   - `container_commit` — the active pending load succeeded
   - `container_fail` — the active pending load failed
   - `container_stop` — the active pending load was cancelled by the engine (also available as an agent/user cancellation intent)
   - `container_replace_url` — replace only the URL of the current committed entry (for example after an allowed HTTP redirect, ADR-029)
   - `container_set_title`, `container_set_favicon` — document metadata reported by the engine for the active load or committed document

Per [ADR-028](decisions/ADR-028-agent-owned-observation-actions.md) and
[ADR-029](decisions/ADR-029-replace-url-history-query-and-u32-guard.md),
`observe_text()` advertises **only agent-owned per-tab actions** (`navigate`,
`stop`, `back`, `forward`, `reload`) in `actions=` and omits engine-owned host
reports (`commit`, `fail`, `replace_url`, `set_title`, `set_favicon`). Because
that exclusion is an observation contract rather than an authorization
mechanism, the host's agent/tool boundary must still ensure an agent cannot
directly invoke host-report methods (`container_commit`, `container_fail`,
`container_replace_url`, `container_set_title`, `container_set_favicon`).

Event methods are total and never throw: invalid combinations return
`{ noop: reason }` (e.g. `at_boundary`, `unexpected_event`, `unknown_tab`,
`index_out_of_range`, `id_space_exhausted`). Query and session boundary methods
(`container_history`, `container_session_text`, `container_set_session_text`,
`workspace_set_session_text`) throw a JS `Error` with a stable error code
message (`"unknown_window"`, `"unknown_tab"`, `"malformed_session"`,
`"malformed_workspace"`, or `"id_out_of_range"`, ADR-025, ADR-029).

## The integration loop

1. **Observe** — `workspace.observe_text()` gives a compact, single-line-safe
   state projection (windows with `[active]`, tabs with phase, escaped URLs,
   quoted titles/favicons, phase-accurate agent-owned `actions=`, and `[active]`
   on the active tab; ADR-019 / ADR-024 / ADR-028).
2. **Decide** — the agent (LLM or policy) picks the next action. Address-bar
   inputs go through `resolve_navigation` first; only `Url` decisions become
   navigations. `Search` results are the host's to resolve against its own
   search provider.
3. **Act** — submit the event to `WorkspaceBinding`. Every event returns the
   full `WorkspaceSnapshot` plus at most one effect (`start_load`) and `noop`.
4. **Execute & correlate** — when `effect.type === "start_load"`, the host
   launches the engine load under a host-owned `(generation, attempt_id)` tag
   and delivers only matching callbacks back to the core.
5. **Repeat** — every state change is immediately observable again.

## Load-attempt correlation and asynchronous host contract (ADR-026)

Because `browser-core` addresses events by `(window_id, tab_id)` and models
last-pending-wins without host concurrency tokens, the **host adapter owns
load-attempt correlation**:

- **Correlation token:** Maintain a monotonic `generation` (incremented on
  session restore) and a per-tab active `attempt_id` + attempt kind
  (`"pending"` for `Navigate`/`Reload`, `"history"` for `Back`/`Forward`,
  `"restore"` for restored `Active` tabs).
- **Overlapping loads (superseded callbacks):** Calling `container_navigate`
  while a tab is already `Loading` overwrites the pending target and returns a
  new `start_load(url2)`. The host must replace the tab's active `attempt_id`,
  cancel the earlier engine request, and **drop** any late `commit`, `fail`,
  `stop`, `title`, or `favicon` callbacks from the superseded attempt.
- **Cancellation:** On `container_stop`, clear the active `attempt_id` and
  abort the engine load; drop any delayed abort/error callbacks from that
  attempt.
- **Duplicate terminal callbacks:** Clear the pending `attempt_id` when
  `commit` or `fail` is delivered; drop any duplicate terminal callbacks (the
  core independently treats extra `commit`/`fail`/`stop` events as
  `unexpected_event`).
- **Redirect recording (ADR-029):** The host owns HTTP/meta/JS redirects,
  scheme restrictions, and SSRF checks (ADR-004); `browser-core` never follows
  redirects. Once an allowed load completes with `final_url !== requested_url`,
  record the final URL with `container_replace_url(w, tab, final_url)`:
  - **Fresh navigation (`Navigate`):** `container_commit`, then
    `container_replace_url(w, tab, final_url)` if redirected.
  - **Reload (`Reload`):** `container_commit`, then
    `container_replace_url(w, tab, final_url)` if redirected (preserves history
    length and forward entries).
  - **History traversal (`Back` / `Forward`):** `container_replace_url(w, tab, final_url)`
    if redirected (no `container_commit`).
  - **Post-restore `Active` load:** `container_replace_url(w, tab, final_url)`
    if redirected (no `container_commit`).
  `ReplaceUrl` is valid only in `Active` (it returns `unexpected_event` while
  `Loading` or `Empty`) and updates only `entries[cursor].url` without touching
  title, favicon, cursor, or forward entries.
- **Title and favicon attribution:** Forward `container_set_title` /
  `container_set_favicon` only if the callback's `(generation, attempt_id)`
  matches the tab's current pending load (in `Loading`) or current committed
  document (in `Active`). Drop metadata from superseded or closed attempts.
- **History traversal vs. fresh navigation / reload:**
  - `container_navigate` and `container_reload` enter `Loading` (`pending != null`)
    and expect a matching `container_commit`, `container_fail`, or
    `container_stop`.
  - `container_back` and `container_forward` move the history cursor
    immediately, remain `Active` (`pending == null`), and emit `start_load` so
    the host loads the historical URL. Do **not** send `container_commit` when
    a history traversal load finishes, and do **not** send `container_fail` if
    it fails — the entry remains at the moved cursor in `Active`, and the host
    owns error presentation or recovery (e.g. `container_reload`).
  - **`stop` limitation during `Back` / `Forward` (ADR-029):** Because `Back`
    and `Forward` stay in `Active` with `pending == null`, `container_stop`
    returns `unexpected_event` while a history traversal load is in flight.
    This stays unsupported in `0.1`. Host-side workaround: abort the host's
    own network/engine request and drop its late callbacks; the core continues
    to show the tab as `Active` at the moved cursor.

### Wiring engine callbacks

| Engine event | Host correlation check | Core call |
|---|---|---|
| Address-bar navigation | Assign new `pending` attempt on `start_load` | `container_new_tab` / `container_navigate` |
| History traversal | Assign new `history` attempt on `start_load` | `container_back` / `container_forward` |
| Pending load finished | Matches active `pending` `(generation, attempt_id)` | `container_commit`, then `container_replace_url` if redirected |
| Pending load failed | Matches active `pending` `(generation, attempt_id)` | `container_fail` |
| History / restore load finished | Matches active `history`/`restore` `(generation, attempt_id)` | `container_replace_url` if redirected (no `container_commit`) |
| History / restore load failed | Matches active `history`/`restore` `(generation, attempt_id)` | *(none — core stays `Active`; host renders error)* |
| Load cancelled (user/agent stop) | Clear active attempt, cancel engine | `container_stop` |
| Page `<title>` parsed | Matches active `pending` or current committed document | `container_set_title` |
| Favicon known | Matches active `pending` or current committed document | `container_set_favicon` |

## Sessions and post-restore lifecycle

`workspace_session_text()` / `workspace_set_session_text(text)` (ADR-012) and
`container_session_text(w)` / `container_set_session_text(w, text)` (ADR-009)
persist and restore state without performing any I/O inside the core.

After restoring a workspace or container:

1. **Invalidate prior callbacks:** Increment `generation`, cancel all in-flight
   engine loads from before restore, and drop any late callbacks carrying an
   older `generation`.
2. **Reconcile restored `Loading` tabs:** A restored tab in `phase === "loading"`
   has a `pendingUrl` but no surviving engine operation. The host must apply
   one explicit policy:
   - **Resume:** Launch a fresh engine load for `pendingUrl` under a new
     `(generation, attempt_id)` so completion reports `container_commit` /
     `container_fail`.
   - **Settle:** Immediately call `container_stop(w, tab)` so the tab settles
     to `Active` (previous committed entry) or `Empty` before the agent
     observes the workspace.
3. **Load restored `Active` tabs:** Load `currentUrl` eagerly or lazily as a
   non-pending `restore` attempt (do not emit `container_commit`).

## What the examples and conformance suites prove

- [`examples/agent-loop.cjs`](../examples/agent-loop.cjs) proves the
  **synchronous** observe → decide → act → session round-trip loop over the
  assembled npm package (`require('../crates/browser-core-wasm/pkg')`). It does
  **not** exercise real rendering, network policy, or asynchronous engine
  callback races.
- [`crates/browser-core/tests/host_conformance.rs`](../crates/browser-core/tests/host_conformance.rs)
  and [`crates/browser-core-wasm/tests/host-conformance.cjs`](../crates/browser-core-wasm/tests/host-conformance.cjs)
  prove deterministic, synthetic asynchronous-host conformance (overlapping
  loads, cancellation, delayed/duplicate callbacks, history traversal success
  and failure, close/reopen, and post-restore reconciliation) across both Rust
  and the assembled JS package in CI.

## What this repository deliberately does not provide

Rendering, DOM access, network I/O, a headless engine (Chromium/Playwright/WebView),
redirect enforcement, or prompt templates for any specific LLM. Those belong to
the host — this package is the deterministic decision layer between the agent
and whichever engine the host picks.
