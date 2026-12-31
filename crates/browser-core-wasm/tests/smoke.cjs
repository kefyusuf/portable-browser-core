// Smoke test over the assembled npm package (ADR-016): the artifact in
// pkg/ must import and behave like the bridge. Run by CI after assembly;
// exits non-zero on any mismatch. The JS surface uses the Rust names
// verbatim (snake_case); camelCase aliasing is a later decision.
const assert = require('node:assert');
// Resolve through the package root so package.json's `exports` map is exercised at runtime.
const { resolve_navigation, WorkspaceBinding } = require('../pkg');

// Navigation classification, all three kinds.
const url = resolve_navigation('example.com');
assert.strictEqual(url.kind, 'url');
assert.strictEqual(url.value, 'https://example.com/');

const search = resolve_navigation('rust language');
assert.strictEqual(search.kind, 'search');
assert.strictEqual(search.value, 'rust language');

const rejected = resolve_navigation('rust:tips');
assert.strictEqual(rejected.kind, 'reject');
assert.strictEqual(rejected.reason, 'unsupported_scheme');

// Workspace lifecycle: window → tab → commit → title, over the snapshot.
// Binding ids are u32 (plain JS Numbers), widened to the core's u64.
const workspace = new WorkspaceBinding();
const created = workspace.new_window();
assert.strictEqual(created.activeWindowId, 1);

const loading = workspace.container_new_tab(1, 'https://a.test/');
assert.strictEqual(loading.effect.type, 'start_load');
assert.strictEqual(loading.effect.url, 'https://a.test/');
assert.strictEqual(loading.windows[0].container.tabs[0].phase, 'loading');

const committed = workspace.container_commit(1, 1);
assert.strictEqual(committed.windows[0].container.tabs[0].phase, 'active');
assert.strictEqual(committed.windows[0].container.tabs[0].currentUrl, 'https://a.test/');

const titled = workspace.container_set_title(1, 1, 'Example Domain');
assert.strictEqual(titled.windows[0].container.tabs[0].title, 'Example Domain');

// Total semantics: invalid events return results, never throw.
const unknown = workspace.container_new_tab(99, 'https://x.test/');
assert.strictEqual(unknown.noop, 'unknown_window');

// Window reordering parity (M15 / ADR-025).
workspace.new_window();
const moved = workspace.move_window(2, 0);
assert.strictEqual(moved.noop, null);
assert.strictEqual(moved.windows[0].id, 2);
assert.strictEqual(moved.windows[1].id, 1);
assert.strictEqual(workspace.move_window(99, 0).noop, 'unknown_window');
assert.strictEqual(workspace.move_window(2, 9).noop, 'index_out_of_range');

// Session boundary methods throw JS Error instances with stable error codes (ADR-025).
assert.throws(
  () => workspace.container_session_text(999),
  (err) => err instanceof Error && err.message === 'unknown_window'
);
assert.throws(
  () => workspace.container_set_session_text(1, 'garbage'),
  (err) => err instanceof Error && err.message === 'malformed_session'
);
assert.throws(
  () => workspace.workspace_set_session_text('garbage'),
  (err) => err instanceof Error && err.message === 'malformed_workspace'
);
const overU32 = `browser-core-workspace\t1\nheader\t0\t4294967296\t-\n`;
assert.throws(
  () => workspace.workspace_set_session_text(overU32),
  (err) => err instanceof Error && err.message === 'id_out_of_range'
);

// ADR-029: container_replace_url, container_history, and u32 allocation guard.
const replaced = workspace.container_replace_url(1, 1, 'https://a.test/final');
assert.strictEqual(replaced.noop, null);
assert.strictEqual(replaced.effect.type, 'none');
const hist = workspace.container_history(1, 1);
assert.strictEqual(hist.cursor, 0);
assert.strictEqual(hist.entries.length, 1);
assert.strictEqual(hist.entries[0].url, 'https://a.test/final');
assert.strictEqual(hist.entries[0].title, 'Example Domain');
assert.throws(
  () => workspace.container_history(1, 999),
  (err) => err instanceof Error && err.message === 'unknown_tab'
);
assert.throws(
  () => workspace.container_history(999, 1),
  (err) => err instanceof Error && err.message === 'unknown_window'
);

const guardWs = new WorkspaceBinding();
guardWs.workspace_set_session_text(
  'browser-core-workspace\t1\nheader\t0\t4294967294\t-\n'
);
assert.strictEqual(guardWs.new_window().activeWindowId, 4294967294);
const exhausted = guardWs.new_window();
assert.strictEqual(exhausted.noop, 'id_space_exhausted');
assert.strictEqual(exhausted.effect.type, 'none');

console.log('npm package smoke test passed');
