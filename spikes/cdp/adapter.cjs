'use strict';

const { WorkspaceBinding } = require('../../crates/browser-core-wasm/pkg');

// Plain ADR-026 CDP host adapter mirroring `host-conformance.cjs`.
// Uses `(generation, attemptId)` correlation and executes core `start_load`
// effects against real Chromium targets over raw CDP.
class CdpAdr026Host {
  constructor(cdp) {
    this.cdp = cdp;
    this.binding = new WorkspaceBinding();
    this.generation = 1;
    this.nextAttemptId = 1;
    this.activeLoads = new Map(); // "w:t" -> { token, kind, url }
    this.committedDocs = new Map(); // "w:t" -> token
    this.tabs = new Map(); // "w:t" -> { targetId, sessionId, mainFrameId }
    this.offListeners = [];
    this.droppedCallbacks = 0;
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

  async newTab(w, initialUrl = null) {
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.cdp.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    await this.cdp.send('Page.enable', {}, sessionId);
    await this.cdp.send('Runtime.enable', {}, sessionId);
    const { frameTree } = await this.cdp.send('Page.getFrameTree', {}, sessionId);
    const mainFrameId = frameTree.frame.id;

    const snap = this.binding.container_new_tab(w, initialUrl);
    const win = snap.windows.find((entry) => entry.id === w);
    const tabId = win.container.activeTabId;
    const k = this.key(w, tabId);
    this.tabs.set(k, { targetId, sessionId, mainFrameId });

    let loadPromise = Promise.resolve({ ok: true });
    if (snap.effect.type === 'start_load') {
      loadPromise = this._executePendingNavigate(w, tabId, snap.effect.url);
    }
    return { tabId, targetId, sessionId, mainFrameId, snap, loadPromise };
  }

  async navigate(w, t, url, options = {}) {
    const snap = this.binding.container_navigate(w, t, url);
    if (snap.effect.type !== 'start_load') {
      throw new Error(`Expected start_load on navigate, got ${JSON.stringify(snap)}`);
    }
    const result = await this._executePendingNavigate(w, t, snap.effect.url, options);
    return { snap, result };
  }

  // Starts a pending navigation without awaiting completion (for stop / overlap tests).
  startNavigate(w, t, url) {
    const snap = this.binding.container_navigate(w, t, url);
    if (snap.effect.type !== 'start_load') {
      throw new Error(`Expected start_load on startNavigate, got ${JSON.stringify(snap)}`);
    }
    const k = this.key(w, t);
    const tab = this.tabs.get(k);
    const token = this.allocToken(w, t);
    this.activeLoads.set(k, { token, kind: 'pending', url: snap.effect.url });

    const loadDone = this.cdp.waitForEvent('Page.loadEventFired', () => true, tab.sessionId, 10000);
    const navCall = this.cdp.send('Page.navigate', { url: snap.effect.url }, tab.sessionId);

    const completion = (async () => {
      try {
        const navResult = await navCall;
        if (navResult.errorText) {
          loadDone.catch(() => {});
          const delivered = this._deliverTerminal('fail', token);
          return { ok: false, errorText: navResult.errorText, delivered, token };
        }
        await loadDone;
        const delivered = this._deliverTerminal('commit', token);
        return { ok: true, delivered, token };
      } catch (err) {
        loadDone.catch(() => {});
        const delivered = this._deliverTerminal('fail', token);
        return { ok: false, errorText: err.message, delivered, token };
      }
    })();

    return { snap, token, completion };
  }

  async stop(w, t) {
    const k = this.key(w, t);
    const tab = this.tabs.get(k);
    this.activeLoads.delete(k);
    const snap = this.binding.container_stop(w, t);
    const stopped = this.cdp
      .waitForEvent('Page.frameStoppedLoading', (p) => p.frameId === tab.mainFrameId, tab.sessionId, 5000)
      .catch(() => null);
    await this.cdp.send('Page.stopLoading', {}, tab.sessionId);
    await stopped;
    return snap;
  }

  // Core-initiated back/forward:
  // - mode === 'navigate': executes TabEffect::StartLoad(url) via Page.navigate
  // - mode === 'historyEntry': executes TabEffect::StartLoad(url) via Page.navigateToHistoryEntry
  async traverse(w, t, direction, mode = 'navigate') {
    const snap =
      direction === 'back'
        ? this.binding.container_back(w, t)
        : this.binding.container_forward(w, t);
    if (snap.effect.type !== 'start_load') {
      return { snap, executed: false, effectUrl: null, chosenEntryUrl: null, urlAssertionOk: null };
    }
    const effectUrl = snap.effect.url;
    const k = this.key(w, t);
    const tab = this.tabs.get(k);
    const token = this.allocToken(w, t);
    this.activeLoads.set(k, { token, kind: 'history', url: effectUrl });
    this.committedDocs.set(k, token);

    let chosenEntryUrl = null;
    let urlAssertionOk = null;

    if (mode === 'navigate') {
      const loadDone = this.cdp.waitForEvent('Page.loadEventFired', () => true, tab.sessionId, 10000);
      await this.cdp.send('Page.navigate', { url: effectUrl }, tab.sessionId);
      await loadDone;
    } else if (mode === 'historyEntry') {
      const history = await this.cdp.send('Page.getNavigationHistory', {}, tab.sessionId);
      const targetIndex = direction === 'back' ? history.currentIndex - 1 : history.currentIndex + 1;
      const entry = history.entries[targetIndex];
      if (!entry) {
        this.activeLoads.delete(k);
        return {
          snap,
          executed: false,
          effectUrl,
          chosenEntryUrl: null,
          urlAssertionOk: false,
          error: `No Chromium history entry at index ${targetIndex} (currentIndex=${history.currentIndex}, len=${history.entries.length})`,
        };
      }
      chosenEntryUrl = entry.url;
      urlAssertionOk = chosenEntryUrl === effectUrl;
      const navDone = Promise.race([
        this.cdp.waitForEvent(
          'Page.frameNavigated',
          (p) => p.frame && p.frame.id === tab.mainFrameId,
          tab.sessionId,
          10000
        ),
        this.cdp.waitForEvent(
          'Page.navigatedWithinDocument',
          (p) => p.frameId === tab.mainFrameId,
          tab.sessionId,
          10000
        ),
      ]);
      await this.cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id }, tab.sessionId);
      await navDone;
    } else {
      throw new Error(`Unknown traverse mode: ${mode}`);
    }

    // Per ADR-026: history traversal does NOT emit container_commit or container_fail.
    const active = this.activeLoads.get(k);
    if (active && active.token === token) {
      this.activeLoads.delete(k);
    }
    return { snap, executed: true, effectUrl, chosenEntryUrl, urlAssertionOk };
  }

  async restoreWorkspace(text) {
    this.activeLoads.clear();
    this.committedDocs.clear();
    this.generation += 1;
    const snap = this.binding.workspace_set_session_text(text);
    for (const win of snap.windows) {
      for (const tab of win.container.tabs) {
        const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await this.cdp.send('Target.attachToTarget', {
          targetId,
          flatten: true,
        });
        await this.cdp.send('Page.enable', {}, sessionId);
        await this.cdp.send('Runtime.enable', {}, sessionId);
        const { frameTree } = await this.cdp.send('Page.getFrameTree', {}, sessionId);
        const mainFrameId = frameTree.frame.id;
        const k = this.key(win.id, tab.id);
        this.tabs.set(k, { targetId, sessionId, mainFrameId });

        if (tab.phase === 'loading') {
          await this._executePendingNavigate(win.id, tab.id, tab.pendingUrl);
        } else if (tab.phase === 'active' && tab.currentUrl) {
          const token = this.allocToken(win.id, tab.id);
          this.activeLoads.set(k, { token, kind: 'restore', url: tab.currentUrl });
          this.committedDocs.set(k, token);
          const loadDone = this.cdp.waitForEvent('Page.loadEventFired', () => true, sessionId, 10000);
          await this.cdp.send('Page.navigate', { url: tab.currentUrl }, sessionId);
          await loadDone;
          if (this.activeLoads.get(k)?.token === token) {
            this.activeLoads.delete(k);
          }
        }
      }
    }
    return snap;
  }

  async _executePendingNavigate(w, t, url, options = {}) {
    const k = this.key(w, t);
    const tab = this.tabs.get(k);
    const token = this.allocToken(w, t);
    this.activeLoads.set(k, { token, kind: 'pending', url });

    let finalFrameUrl = null;
    const offFrameNav = this.cdp.onEvent((msg) => {
      if (
        msg.sessionId === tab.sessionId &&
        msg.method === 'Page.frameNavigated' &&
        msg.params.frame &&
        msg.params.frame.id === tab.mainFrameId
      ) {
        finalFrameUrl = msg.params.frame.url;
      }
    });

    const loadDone = this.cdp.waitForEvent('Page.loadEventFired', () => true, tab.sessionId, 10000);
    const stoppedLoading = this.cdp.waitForEvent(
      'Page.frameStoppedLoading',
      (p) => p.frameId === tab.mainFrameId,
      tab.sessionId,
      10000
    );

    try {
      const navResult = await this.cdp.send('Page.navigate', { url }, tab.sessionId);
      if (navResult.errorText) {
        loadDone.catch(() => {});
        await stoppedLoading.catch(() => null);
        this._deliverTerminal('fail', token);
        return { ok: false, errorText: navResult.errorText, finalFrameUrl };
      }
      await loadDone;
      stoppedLoading.catch(() => {});
      if (
        options.syncRedirectBeforeCommit &&
        finalFrameUrl &&
        finalFrameUrl !== url &&
        this.activeLoads.get(k)?.token === token
      ) {
        // Smallest redirect workaround: overwrite pending target with final URL before commit.
        this.binding.container_navigate(w, t, finalFrameUrl);
      }
      this._deliverTerminal('commit', token);
      return { ok: true, frameId: navResult.frameId, finalFrameUrl };
    } finally {
      offFrameNav();
    }
  }

  _deliverTerminal(type, token) {
    const k = this.key(token.w, token.t);
    const active = this.activeLoads.get(k);
    if (!active || active.token !== token) {
      this.droppedCallbacks += 1;
      return false;
    }
    this.activeLoads.delete(k);
    if (active.kind === 'pending') {
      const snap =
        type === 'commit'
          ? this.binding.container_commit(token.w, token.t)
          : this.binding.container_fail(token.w, token.t);
      if (snap.noop !== null) {
        throw new Error(`Unexpected core noop on ${type}: ${snap.noop}`);
      }
      if (type === 'commit') {
        this.committedDocs.set(k, token);
      }
    }
    return true;
  }

  async closeAllTargets() {
    for (const off of this.offListeners) off();
    this.offListeners = [];
    for (const { targetId } of this.tabs.values()) {
      try {
        await this.cdp.send('Target.closeTarget', { targetId });
      } catch {
        // Ignore already-closed targets.
      }
    }
    this.tabs.clear();
  }
}

module.exports = { CdpAdr026Host };
