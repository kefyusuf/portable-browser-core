// Deterministic synthetic asynchronous-host conformance suite over the
// assembled npm package (ADR-026, #37).
//
// Proves load-attempt correlation, overlapping loads, cancellation, duplicate
// callbacks, history traversal (success and failure), close/reopen, and
// post-restore lifecycle across the JS/WASM boundary.
const assert = require('node:assert');
const { WorkspaceBinding } = require('../pkg');

class SyntheticJsHost {
  constructor() {
    this.binding = new WorkspaceBinding();
    this.generation = 1;
    this.nextAttemptId = 1;
    this.activeLoads = new Map(); // "w:t" -> { token, kind, url }
    this.committedDocs = new Map(); // "w:t" -> token
    this.dropped = 0;
  }

  key(w, t) {
    return `${w}:${t}`;
  }

  allocToken(w, t) {
    return {
      generation: this.generation,
      attemptId: this.nextAttemptId++,
      w,
      t,
    };
  }

  newWindow() {
    const snap = this.binding.new_window();
    return snap.activeWindowId;
  }

  newTab(w, url) {
    const snap = this.binding.container_new_tab(w, url);
    const win = snap.windows.find((entry) => entry.id === w);
    const t = win.container.activeTabId;
    if (snap.effect.type === 'start_load') {
      const token = this.allocToken(w, t);
      this.activeLoads.set(this.key(w, t), { token, kind: 'pending', url: snap.effect.url });
      return { tabId: t, token, snap };
    }
    return { tabId: t, token: null, snap };
  }

  navigate(w, t, url) {
    const snap = this.binding.container_navigate(w, t, url);
    assert.strictEqual(snap.effect.type, 'start_load');
    const token = this.allocToken(w, t);
    this.activeLoads.set(this.key(w, t), { token, kind: 'pending', url: snap.effect.url });
    return { token, snap };
  }

  back(w, t) {
    const snap = this.binding.container_back(w, t);
    assert.strictEqual(snap.effect.type, 'start_load');
    const token = this.allocToken(w, t);
    this.activeLoads.set(this.key(w, t), { token, kind: 'history', url: snap.effect.url });
    this.committedDocs.set(this.key(w, t), token);
    return { token, snap };
  }

  stop(w, t) {
    this.activeLoads.delete(this.key(w, t));
    return this.binding.container_stop(w, t);
  }

  closeTab(w, t) {
    this.activeLoads.delete(this.key(w, t));
    this.committedDocs.delete(this.key(w, t));
    return this.binding.container_close_tab(w, t);
  }

  deliver(type, token, payload) {
    const k = this.key(token.w, token.t);
    if (type === 'commit' || type === 'fail') {
      const active = this.activeLoads.get(k);
      if (!active || active.token !== token) {
        this.dropped += 1;
        return false;
      }
      this.activeLoads.delete(k);
      if (active.kind === 'pending') {
        const snap =
          type === 'commit'
            ? this.binding.container_commit(token.w, token.t)
            : this.binding.container_fail(token.w, token.t);
        assert.strictEqual(snap.noop, null);
        if (type === 'commit') {
          this.committedDocs.set(k, token);
        }
      }
      return true;
    }
    if (type === 'title' || type === 'favicon') {
      const active = this.activeLoads.get(k);
      const isOwner =
        token.generation === this.generation &&
        (active ? active.token === token : this.committedDocs.get(k) === token);
      if (!isOwner) {
        this.dropped += 1;
        return false;
      }
      const snap =
        type === 'title'
          ? this.binding.container_set_title(token.w, token.t, payload)
          : this.binding.container_set_favicon(token.w, token.t, payload);
      assert.strictEqual(snap.noop, null);
      return true;
    }
    throw new Error(`unknown callback type: ${type}`);
  }

  restoreWorkspace(text, resumePending) {
    this.activeLoads.clear();
    this.committedDocs.clear();
    this.generation += 1;
    const snap = this.binding.workspace_set_session_text(text);
    const resumed = new Map();
    for (const win of snap.windows) {
      for (const tab of win.container.tabs) {
        if (tab.phase === 'loading') {
          if (resumePending) {
            const token = this.allocToken(win.id, tab.id);
            this.activeLoads.set(this.key(win.id, tab.id), {
              token,
              kind: 'pending',
              url: tab.pendingUrl,
            });
            resumed.set(this.key(win.id, tab.id), token);
          } else {
            this.binding.container_stop(win.id, tab.id);
          }
        } else if (tab.phase === 'active') {
          const token = this.allocToken(win.id, tab.id);
          this.activeLoads.set(this.key(win.id, tab.id), {
            token,
            kind: 'restore',
            url: tab.currentUrl,
          });
          this.committedDocs.set(this.key(win.id, tab.id), token);
          resumed.set(this.key(win.id, tab.id), token);
        }
      }
    }
    return resumed;
  }
}

// 1. Overlapping loads: superseded commit/title dropped, newer attempt commits.
{
  const host = new SyntheticJsHost();
  const w = host.newWindow();
  const { tabId: t, token: t1 } = host.newTab(w, 'https://slow.test/');
  const { token: t2 } = host.navigate(w, t, 'https://fast.test/');
  assert.strictEqual(host.deliver('title', t1, 'Stale'), false);
  assert.strictEqual(host.deliver('commit', t1), false);
  assert.strictEqual(host.deliver('title', t2, 'Fast'), true);
  assert.strictEqual(host.deliver('commit', t2), true);
  const tab = host.binding.snapshot().windows[0].container.tabs[0];
  assert.strictEqual(tab.currentUrl, 'https://fast.test/');
  assert.strictEqual(tab.title, 'Fast');
  assert.strictEqual(tab.canBack, false);
}

// 2. Cancellation, duplicate callbacks, and history traversal failure.
{
  const host = new SyntheticJsHost();
  const w = host.newWindow();
  const { tabId: t, token: t1 } = host.newTab(w, 'https://a.test/');
  assert.strictEqual(host.deliver('commit', t1), true);
  assert.strictEqual(host.deliver('commit', t1), false); // duplicate dropped

  const { token: t2 } = host.navigate(w, t, 'https://b.test/');
  assert.strictEqual(host.deliver('commit', t2), true);

  const { token: backTok } = host.back(w, t);
  assert.strictEqual(host.deliver('fail', backTok), true); // history fail keeps Active
  let tab = host.binding.snapshot().windows[0].container.tabs[0];
  assert.strictEqual(tab.phase, 'active');
  assert.strictEqual(tab.currentUrl, 'https://a.test/');
  assert.strictEqual(tab.canForward, true);

  const { token: t3 } = host.navigate(w, t, 'https://c.test/');
  host.stop(w, t);
  assert.strictEqual(host.deliver('commit', t3), false);
  tab = host.binding.snapshot().windows[0].container.tabs[0];
  assert.strictEqual(tab.phase, 'active');
  assert.strictEqual(tab.currentUrl, 'https://a.test/');
}

// 3. Close/reopen and post-restore reconciliation (resume vs settle).
{
  const host = new SyntheticJsHost();
  const w = host.newWindow();
  const { tabId: t1, token: l1 } = host.newTab(w, 'https://closed.test/');
  host.closeTab(w, t1);
  assert.strictEqual(host.deliver('commit', l1), false);

  const { tabId: t2, token: l2 } = host.newTab(w, 'https://base.test/');
  assert.strictEqual(host.deliver('commit', l2), true);
  const { token: preRestore } = host.navigate(w, t2, 'https://pending.test/');
  const saved = host.binding.workspace_session_text();

  // Policy A: resume pending load.
  const resumed = host.restoreWorkspace(saved, true);
  assert.strictEqual(host.deliver('commit', preRestore), false);
  assert.strictEqual(host.deliver('commit', resumed.get(`${w}:${t2}`)), true);
  assert.strictEqual(
    host.binding.snapshot().windows[0].container.tabs[0].currentUrl,
    'https://pending.test/'
  );

  // Policy B: settle pending load with Stop.
  host.restoreWorkspace(saved, false);
  const tab = host.binding.snapshot().windows[0].container.tabs[0];
  assert.strictEqual(tab.phase, 'active');
  assert.strictEqual(tab.currentUrl, 'https://base.test/');
  assert.ok(host.binding.observe_text().includes('tab 2 active url=https://base.test/'));
}

console.log('synthetic async-host JS conformance suite passed');
