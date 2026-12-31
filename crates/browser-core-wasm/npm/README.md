# portable-browser-core

A pure, synchronous WebAssembly decision core for browser-like hosts and LLM
agent runtimes. It handles address-bar URL classification, per-tab navigation
lifecycle and session history, multi-tab/multi-window workspaces, deterministic
text session serialization, and compact multi-line observation text in which
each URL, title, and favicon value is escaped so that it cannot start a new
line. It is meant for hosts that own their own fetching or rendering and want
deterministic tab/history bookkeeping.

## What it does not do

`portable-browser-core` performs no I/O and never touches the network or DOM. It
does **not**:

- load pages or render HTML
- follow HTTP, meta, or JavaScript redirects
- enforce network, origin, or SSRF policy
- match late or out-of-order async responses (your host tracks `(generation, attempt_id)`)
- cancel in-flight `back` or `forward` loads through `container_stop` (in `0.1`, `back`/`forward` keep the tab `active`; abort your own request in the host)

## Install

```sh
npm install portable-browser-core
```

## Node.js example

In Node.js, the package initializes synchronously (both ESM `import` and
CommonJS `require` work):

```js
import { resolve_navigation, WorkspaceBinding } from 'portable-browser-core';

const decision = resolve_navigation('example.com');
if (decision.kind !== 'url') {
  throw new Error(`Not a URL: ${decision.kind} (${decision.reason ?? decision.value})`);
}

const workspace = new WorkspaceBinding();
workspace.new_window();

// Start a load; the core returns an effect request, never performs the fetch.
const loading = workspace.container_new_tab(1, decision.value);
console.log(loading.effect); // { type: 'start_load', url: 'https://example.com/' }

// After your host fetches the page, report the outcome back to the core.
workspace.container_commit(1, 1);
workspace.container_set_title(1, 1, 'Example Domain');

console.log(workspace.observe_text());
console.log(workspace.container_history(1, 1));
```

## Browser example (Vite and other bundlers)

Import `portable-browser-core/web` and call `await init()` once before using
any exports. Common bundlers (such as Vite and esbuild) do not set the
`"bundler"` export condition, so the package's main entry
(`portable-browser-core`) resolves to this same `web` build in browsers.

```js
import init, { resolve_navigation, WorkspaceBinding } from 'portable-browser-core/web';

await init();

const decision = resolve_navigation('example.com');
const workspace = new WorkspaceBinding();
workspace.new_window();
workspace.container_new_tab(1, decision.value);
workspace.container_commit(1, 1);
console.log(workspace.observe_text());
```

## Recording redirects and saving sessions

When your host follows an allowed redirect and the final URL differs from the
requested URL, commit first (for pending `navigate`/`reload` loads) and then
call `container_replace_url`. For `back`/`forward` or post-restore `active`
loads, call `container_replace_url` without `container_commit`:

```js
import { WorkspaceBinding } from 'portable-browser-core';

const workspace = new WorkspaceBinding();
workspace.new_window();
workspace.container_new_tab(1, 'https://example.com/old');

// Pending load finished after an allowed redirect to /new:
workspace.container_commit(1, 1);
workspace.container_replace_url(1, 1, 'https://example.com/new');

// Save the workspace to deterministic text and restore into a new instance:
const saved = workspace.workspace_session_text();
const restored = new WorkspaceBinding();
restored.workspace_set_session_text(saved);

console.log(restored.container_history(1, 1));
// { entries: [{ url: 'https://example.com/new', title: null, favicon: null }], cursor: 0 }
```

## Security notes

- **A returned URL is not permission to load it.** Both `resolve_navigation`
  and `effect.url` (`start_load`) are decisions/requests only. Your host must
  enforce its own origin allowlist, redirect hop limits, response size/time
  limits, and SSRF protections.
- **Mark fetched page content as untrusted.** `observe_text()` escapes
  workspace metadata (URLs, titles, favicons) to stay single-line-safe, but any
  HTML/text body or links your host appends for an LLM must be clearly delimited
  and escaped as untrusted content so page text cannot spoof workspace lines.

## Documentation

- [Architecture](https://github.com/kefyusuf/portable-browser-core/blob/main/docs/architecture.md)
- [WebView & host integration guide](https://github.com/kefyusuf/portable-browser-core/blob/main/docs/webview-integration.md)
- [Session & observation format](https://github.com/kefyusuf/portable-browser-core/blob/main/docs/session-format.md)
- [Architecture Decision Records (ADRs)](https://github.com/kefyusuf/portable-browser-core/blob/main/docs/decisions/README.md)
- [Security policy](https://github.com/kefyusuf/portable-browser-core/blob/main/SECURITY.md)
- [Changelog](https://github.com/kefyusuf/portable-browser-core/blob/main/CHANGELOG.md)
