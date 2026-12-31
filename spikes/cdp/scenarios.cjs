'use strict';

const { CdpAdr026Host } = require('./adapter.cjs');
const { readCoreTabState, readChromiumTabState, compareStates } = require('./state.cjs');

async function evalInTab(cdp, sessionId, expression) {
  const res = await cdp.send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    sessionId
  );
  if (res.exceptionDetails) {
    throw new Error(`Runtime.evaluate error: ${JSON.stringify(res.exceptionDetails)}`);
  }
  return res.result ? res.result.value : undefined;
}

async function clickElementViaCdp(cdp, sessionId, selector) {
  const rect = await evalInTab(
    cdp,
    sessionId,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`
  );
  if (!rect) {
    throw new Error(`Element not found for CDP click: ${selector}`);
  }
  await cdp.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseMoved', x: rect.x, y: rect.y },
    sessionId
  );
  await cdp.send(
    'Input.dispatchMouseEvent',
    { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 },
    sessionId
  );
  await cdp.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 },
    sessionId
  );
}

async function snapshotStep(label, binding, cdp, windowId, tabId, sessionId, extra = {}) {
  const core = readCoreTabState(binding, windowId, tabId);
  const chromium = await readChromiumTabState(cdp, sessionId);
  const comparison = compareStates(core, chromium.normalized);
  return {
    step: label,
    core: {
      phase: core.phase,
      currentUrl: core.currentUrl,
      historyLength: core.historyLength,
      cursor: core.cursor,
      entries: core.entries,
    },
    chromiumNormalized: chromium.normalized,
    chromiumRaw: chromium.raw,
    comparison,
    ...extra,
  };
}

// ============================================================================
// Scenario 1: history.pushState, replaceState (first/last/middle), in-page
// back/forward/go(-2), push after back, fragment link, and >50 pushState calls
// ============================================================================
async function runScenario1(cdp, baseUrl) {
  // --- 1A: Plain ADR-026 (no workaround) ---
  const plainHost = new CdpAdr026Host(cdp);
  const plainSteps = [];
  try {
    const w = plainHost.newWindow();
    const { tabId, sessionId, loadPromise } = await plainHost.newTab(w, `${baseUrl}/spa`);
    await loadPromise;
    plainSteps.push(await snapshotStep('initial /spa load', plainHost.binding, cdp, w, tabId, sessionId));

    const pushEv = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
    await evalInTab(cdp, sessionId, `history.pushState({ step: 2 }, '', '/spa/step-2')`);
    await pushEv;
    plainSteps.push(await snapshotStep('pushState(/spa/step-2)', plainHost.binding, cdp, w, tabId, sessionId));

    const replaceEv = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
    await evalInTab(cdp, sessionId, `history.replaceState({ step: 2 }, '', '/spa/step-2-replaced')`);
    await replaceEv;
    plainSteps.push(
      await snapshotStep('replaceState(/spa/step-2-replaced)', plainHost.binding, cdp, w, tabId, sessionId)
    );

    const backEv = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
    await evalInTab(cdp, sessionId, `history.back()`);
    await backEv;
    plainSteps.push(await snapshotStep('in-page history.back()', plainHost.binding, cdp, w, tabId, sessionId));
  } finally {
    await plainHost.closeAllTargets();
  }

  // --- 1B-events-only: Can the host classify same-document navigations from CDP events alone
  //     (needsChromiumHistory = false), without reading Page.getNavigationHistory?
  //     Captures BOTH Page.navigatedWithinDocument AND Page.frameStartedNavigating. ---
  const eventsOnlyHost = new CdpAdr026Host(cdp);
  const eventsOnlyPayloads = [];
  try {
    const w = eventsOnlyHost.newWindow();
    const { tabId, sessionId, mainFrameId, loadPromise } = await eventsOnlyHost.newTab(
      w,
      `${baseUrl}/spa`
    );
    await loadPromise;

    const captureWithinDoc = async (opName, fn) => {
      const startedNavEvents = [];
      const offStarted = cdp.onEvent((msg) => {
        if (
          msg.sessionId === sessionId &&
          msg.method === 'Page.frameStartedNavigating' &&
          msg.params.frameId === mainFrameId
        ) {
          startedNavEvents.push(msg.params);
        }
      });
      try {
        const evPromise = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
        await fn();
        const msg = await evPromise;
        eventsOnlyPayloads.push({
          op: opName,
          navigatedWithinDocument: msg.params,
          frameStartedNavigating: startedNavEvents,
        });
      } finally {
        offStarted();
      }
    };

    await captureWithinDoc('pushState(/spa/step-2)', () =>
      evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/step-2')`)
    );
    await captureWithinDoc('replaceState(/spa/step-2-replaced)', () =>
      evalInTab(cdp, sessionId, `history.replaceState({}, '', '/spa/step-2-replaced')`)
    );
    await captureWithinDoc('pushState(/spa/step-3)', () =>
      evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/step-3')`)
    );
    await captureWithinDoc('history.back()', () => evalInTab(cdp, sessionId, `history.back()`));
    await captureWithinDoc('history.forward()', () => evalInTab(cdp, sessionId, `history.forward()`));
    await captureWithinDoc('history.go(-2)', () => evalInTab(cdp, sessionId, `history.go(-2)`));
    await captureWithinDoc('fragment link click (#sec2)', () =>
      clickElementViaCdp(cdp, sessionId, '#frag-link')
    );
  } finally {
    await eventsOnlyHost.closeAllTargets();
  }

  // --- 1C-history-id: ID-based history-diff workaround (needsChromiumHistory = true) ---
  // Tests: pushState, push after back (distinguished by entry id from forward),
  // in-page back, in-page forward, history.go(-2), fragment link.
  const idHost = new CdpAdr026Host(cdp);
  const idSteps = [];
  try {
    const w = idHost.newWindow();
    const { tabId, sessionId, loadPromise } = await idHost.newTab(w, `${baseUrl}/spa`);
    await loadPromise;
    idSteps.push(await snapshotStep('initial /spa load', idHost.binding, cdp, w, tabId, sessionId));

    let prevRaw = (await readChromiumTabState(cdp, sessionId)).raw;

    const syncByEntryId = async (eventUrl) => {
      const nextState = await readChromiumTabState(cdp, sessionId);
      const nextRaw = nextState.raw;
      const prevIds = new Set(prevRaw.entries.map((e) => e.id));
      const nextEntry = nextRaw.entries[nextRaw.currentIndex];
      const prevEntry = prevRaw.entries[prevRaw.currentIndex];
      let action = 'none';

      if (!prevIds.has(nextEntry.id)) {
        // New entry id -> pushState, push-after-back, or fragment push.
        idHost.binding.container_navigate(w, tabId, eventUrl);
        idHost.binding.container_commit(w, tabId);
        action = `new entry id ${nextEntry.id}: container_navigate + container_commit`;
      } else if (nextEntry.id === prevEntry.id && nextEntry.url !== prevEntry.url) {
        // Same entry id, URL changed -> replaceState (handled in 1D below).
        action = `same entry id ${nextEntry.id}: replaceState`;
      } else {
        // Existing entry id at a different index -> back/forward/go(delta).
        const delta = nextRaw.currentIndex - prevRaw.currentIndex;
        if (delta < 0) {
          for (let i = 0; i < -delta; i++) {
            idHost.binding.container_back(w, tabId);
          }
          action = `existing entry id ${nextEntry.id} (delta=${delta}): ${-delta}x container_back (swallow StartLoad)`;
        } else if (delta > 0) {
          for (let i = 0; i < delta; i++) {
            idHost.binding.container_forward(w, tabId);
          }
          action = `existing entry id ${nextEntry.id} (delta=+${delta}): ${delta}x container_forward (swallow StartLoad)`;
        }
      }
      prevRaw = nextRaw;
      return action;
    };

    const runWithinDoc = async (label, fn) => {
      const ev = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
      await fn();
      const msg = await ev;
      const workaroundAction = await syncByEntryId(msg.params.url);
      idSteps.push(
        await snapshotStep(label, idHost.binding, cdp, w, tabId, sessionId, {
          needsChromiumHistory: true,
          workaroundAction,
        })
      );
    };

    await runWithinDoc('pushState(/spa/s2)', () =>
      evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/s2')`)
    );
    await runWithinDoc('pushState(/spa/s3)', () =>
      evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/s3')`)
    );
    await runWithinDoc('in-page history.back() -> /spa/s2', () =>
      evalInTab(cdp, sessionId, `history.back()`)
    );
    await runWithinDoc('in-page history.forward() -> /spa/s3', () =>
      evalInTab(cdp, sessionId, `history.forward()`)
    );
    await runWithinDoc('in-page history.go(-2) -> /spa', () =>
      evalInTab(cdp, sessionId, `history.go(-2)`)
    );
    await runWithinDoc('pushState after back (/spa/branch)', () =>
      evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/branch')`)
    );
    await runWithinDoc('fragment link click (#sec2)', () =>
      clickElementViaCdp(cdp, sessionId, '#frag-link')
    );
  } finally {
    await idHost.closeAllTargets();
  }

  // --- 1D-replaceState-positions: Test Back + Navigate + Commit workaround on all 3 positions:
  //     (i) first entry (cursor 0), (ii) last entry with predecessor, (iii) middle entry ---
  const replacePositions = [];
  const runReplacePosition = async (positionName, setupFn) => {
    const h = new CdpAdr026Host(cdp);
    try {
      const w = h.newWindow();
      const { tabId, sessionId, loadPromise } = await h.newTab(w, `${baseUrl}/spa`);
      await loadPromise;
      await setupFn(h, w, tabId, sessionId);

      const ev = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
      await evalInTab(cdp, sessionId, `history.replaceState({}, '', '/spa/replaced')`);
      const msg = await ev;

      // Attempt Back + Navigate + Commit workaround.
      const backSnap = h.binding.container_back(w, tabId);
      h.binding.container_navigate(w, tabId, msg.params.url);
      h.binding.container_commit(w, tabId);

      const step = await snapshotStep(
        `replaceState (${positionName}) with Back+Navigate+Commit`,
        h.binding,
        cdp,
        w,
        tabId,
        sessionId,
        {
          needsChromiumHistory: true,
          backNoop: backSnap.noop,
          workaroundAction: 'container_back (swallow StartLoad) + container_navigate + container_commit',
        }
      );
      replacePositions.push(step);
    } finally {
      await h.closeAllTargets();
    }
  };

  await runReplacePosition('first entry (cursor=0, len=1)', async () => {});

  await runReplacePosition('last entry with predecessor (cursor=1, len=2)', async (h, w, tabId, sessionId) => {
    const ev = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
    await evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/s2')`);
    const msg = await ev;
    h.binding.container_navigate(w, tabId, msg.params.url);
    h.binding.container_commit(w, tabId);
  });

  await runReplacePosition('middle entry with forward history (cursor=1, len=3)', async (h, w, tabId, sessionId) => {
    for (const p of ['/spa/s2', '/spa/s3']) {
      const ev = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
      await evalInTab(cdp, sessionId, `history.pushState({}, '', '${p}')`);
      const msg = await ev;
      h.binding.container_navigate(w, tabId, msg.params.url);
      h.binding.container_commit(w, tabId);
    }
    const backEv = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
    await evalInTab(cdp, sessionId, `history.back()`);
    await backEv;
    h.binding.container_back(w, tabId);
  });

  // --- 1E-history-cap: >50 pushState calls (55 calls) to test Chromium history cap vs core ---
  const capHost = new CdpAdr026Host(cdp);
  let capResult = null;
  try {
    const w = capHost.newWindow();
    const { tabId, sessionId, loadPromise } = await capHost.newTab(w, `${baseUrl}/spa`);
    await loadPromise;

    for (let i = 1; i <= 55; i++) {
      const url = `${baseUrl}/spa/cap-${i}`;
      const ev = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
      await evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/cap-${i}')`);
      await ev;
      capHost.binding.container_navigate(w, tabId, url);
      capHost.binding.container_commit(w, tabId);
    }

    const core = readCoreTabState(capHost.binding, w, tabId);
    const chromium = await readChromiumTabState(cdp, sessionId);
    const comparison = compareStates(core, chromium.normalized);
    capResult = {
      step: '55 pushState calls (total 56 entries in core)',
      needsChromiumHistory: true,
      core: {
        currentUrl: core.currentUrl,
        historyLength: core.historyLength,
        cursor: core.cursor,
        firstEntry: core.entries[0],
        lastEntry: core.entries[core.entries.length - 1],
      },
      chromiumNormalized: {
        droppedLeadingAboutBlank: chromium.normalized.droppedLeadingAboutBlank,
        currentUrl: chromium.normalized.currentUrl,
        historyLength: chromium.normalized.historyLength,
        cursor: chromium.normalized.cursor,
        firstEntry: chromium.normalized.entries[0],
        lastEntry: chromium.normalized.entries[chromium.normalized.entries.length - 1],
      },
      chromiumRawSummary: {
        currentIndex: chromium.raw.currentIndex,
        rawEntryCount: chromium.raw.entries.length,
        firstRawEntry: chromium.raw.entries[0],
        lastRawEntry: chromium.raw.entries[chromium.raw.entries.length - 1],
      },
      comparison,
    };
  } finally {
    await capHost.closeAllTargets();
  }

  // --- 1F-navigation-api: Observe same-document changes through the Navigation API
  //     (`navigation` "currententrychange" using navigationType, from.index, currentEntry.index)
  //     delivered via Runtime.addBinding + Page.addScriptToEvaluateOnNewDocument, WITHOUT
  //     calling Page.getNavigationHistory to choose core events.
  //     Tests: (a) isolated world vs main world, (b) page-script forgery resistance,
  //     (c) driving core on push/back/forward/go(-2)/push-after-back/fragment/replace,
  //     (d) limits on cross-document navigation and location.replace(). ---
  const navApiResult = await (async () => {
    const navScript = `(() => {
      if (typeof navigation !== 'undefined' && typeof __pbcNavReport === 'function') {
        navigation.addEventListener('currententrychange', (e) => {
          __pbcNavReport(JSON.stringify({
            navigationType: e.navigationType,
            fromIndex: e.from ? e.from.index : null,
            fromUrl: e.from ? e.from.url : null,
            toIndex: navigation.currentEntry ? navigation.currentEntry.index : null,
            toUrl: navigation.currentEntry ? navigation.currentEntry.url : null,
            isTrusted: e.isTrusted,
          }));
        });
      }
    })();`;

    const setupNavApiTab = async (host, w, useIsolatedWorld) => {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Runtime.enable', {}, sessionId);

      const bindingParams = useIsolatedWorld
        ? { name: '__pbcNavReport', executionContextName: 'pbc-isolated' }
        : { name: '__pbcNavReport' };
      await cdp.send('Runtime.addBinding', bindingParams, sessionId);

      const scriptParams = useIsolatedWorld
        ? { source: navScript, worldName: 'pbc-isolated' }
        : { source: navScript };
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', scriptParams, sessionId);

      const { frameTree } = await cdp.send('Page.getFrameTree', {}, sessionId);
      const mainFrameId = frameTree.frame.id;
      const snap = host.binding.container_new_tab(w, `${baseUrl}/spa`);
      const tabId = snap.windows.find((win) => win.id === w).container.activeTabId;
      host.tabs.set(host.key(w, tabId), { targetId, sessionId, mainFrameId });
      await host._executePendingNavigate(w, tabId, snap.effect.url);
      return { tabId, targetId, sessionId, mainFrameId };
    };

    // 1F-i: Isolated world test (does it work + can page script forge it?)
    const isoHost = new CdpAdr026Host(cdp);
    const isoSteps = [];
    let isoForgeryTest = null;
    let isoCrossDocTest = null;
    let isoLocationReplaceTest = null;
    try {
      const w = isoHost.newWindow();
      const { tabId, sessionId, mainFrameId } = await setupNavApiTab(isoHost, w, true);

      const waitBinding = (timeoutMs = 3000) =>
        cdp.waitForEvent(
          'Runtime.bindingCalled',
          (p) => p.name === '__pbcNavReport',
          sessionId,
          timeoutMs
        );

      const driveFromNavApi = (payload) => {
        if (payload.navigationType === 'push') {
          isoHost.binding.container_navigate(w, tabId, payload.toUrl);
          isoHost.binding.container_commit(w, tabId);
          return 'navigationType=push -> container_navigate + container_commit';
        }
        if (payload.navigationType === 'traverse') {
          const delta = payload.toIndex - payload.fromIndex;
          if (delta < 0) {
            for (let i = 0; i < -delta; i++) isoHost.binding.container_back(w, tabId);
            return `navigationType=traverse (delta=${delta}) -> ${-delta}x container_back (swallow StartLoad)`;
          }
          if (delta > 0) {
            for (let i = 0; i < delta; i++) isoHost.binding.container_forward(w, tabId);
            return `navigationType=traverse (delta=+${delta}) -> ${delta}x container_forward (swallow StartLoad)`;
          }
        }
        if (payload.navigationType === 'replace') {
          return 'navigationType=replace -> no ReplaceCurrent core event';
        }
        return `unhandled navigationType=${payload.navigationType}`;
      };

      const runNavApiStep = async (label, fn) => {
        const bindingP = waitBinding(3000);
        await fn();
        const msg = await bindingP;
        const payload = JSON.parse(msg.params.payload);
        const action = driveFromNavApi(payload);
        isoSteps.push(
          await snapshotStep(label, isoHost.binding, cdp, w, tabId, sessionId, {
            needsChromiumHistory: false,
            navApiEvent: payload,
            workaroundAction: action,
          })
        );
      };

      await runNavApiStep('pushState(/spa/nav-2)', () =>
        evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/nav-2')`)
      );
      await runNavApiStep('pushState(/spa/nav-3)', () =>
        evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/nav-3')`)
      );
      await runNavApiStep('history.back()', () => evalInTab(cdp, sessionId, `history.back()`));
      await runNavApiStep('history.forward()', () => evalInTab(cdp, sessionId, `history.forward()`));
      await runNavApiStep('history.go(-2)', () => evalInTab(cdp, sessionId, `history.go(-2)`));
      await runNavApiStep('pushState after back (/spa/nav-branch)', () =>
        evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/nav-branch')`)
      );
      await runNavApiStep('fragment link click (#sec2)', () =>
        clickElementViaCdp(cdp, sessionId, '#frag-link')
      );
      await runNavApiStep('replaceState(/spa/nav-replaced)', () =>
        evalInTab(cdp, sessionId, `history.replaceState({}, '', '/spa/nav-replaced')`)
      );

      // Forgery test in isolated world:
      // 1) Can main-world script see or call window.__pbcNavReport?
      // 2) Can main-world script dispatch a synthetic currententrychange event to trigger the isolated-world listener?
      const forgedEvents = [];
      const offForge = cdp.onEvent((msg) => {
        if (msg.sessionId === sessionId && msg.method === 'Runtime.bindingCalled' && msg.params.name === '__pbcNavReport') {
          forgedEvents.push(JSON.parse(msg.params.payload));
        }
      });
      const bindingTypeInMainWorld = await evalInTab(cdp, sessionId, `typeof window.__pbcNavReport`);
      const syntheticDispatchResult = await evalInTab(
        cdp,
        sessionId,
        `(() => {
          try {
            const ev = new NavigationCurrentEntryChangeEvent('currententrychange', {
              navigationType: 'push',
              from: navigation.currentEntry,
            });
            navigation.dispatchEvent(ev);
            return 'dispatched_NavigationCurrentEntryChangeEvent';
          } catch (e) {
            try {
              navigation.dispatchEvent(new Event('currententrychange'));
              return 'dispatched_generic_Event';
            } catch (e2) {
              return 'threw: ' + e2.message;
            }
          }
        })()`
      );
      // Give any synchronous/microtask binding delivery a round-trip to arrive.
      await evalInTab(cdp, sessionId, `Promise.resolve()`);
      offForge();
      isoForgeryTest = {
        world: 'isolated (pbc-isolated)',
        bindingTypeInMainWorld,
        syntheticDispatchResult,
        forgedBindingCallsReceived: forgedEvents,
        pageCanCallBindingDirectly: bindingTypeInMainWorld === 'function',
        pageCanForgeViaSyntheticEvent: forgedEvents.length > 0,
      };

      // Limit test 1: Cross-document navigation (location.href = '/page-b')
      const crossDocEvents = [];
      const crossDocStarted = [];
      const offCross = cdp.onEvent((msg) => {
        if (msg.sessionId !== sessionId) return;
        if (msg.method === 'Runtime.bindingCalled' && msg.params.name === '__pbcNavReport') {
          crossDocEvents.push(JSON.parse(msg.params.payload));
        }
        if (msg.method === 'Page.frameStartedNavigating' && msg.params.frameId === mainFrameId) {
          crossDocStarted.push(msg.params);
        }
      });
      const crossLoad = cdp.waitForEvent('Page.loadEventFired', () => true, sessionId, 10000);
      await evalInTab(cdp, sessionId, `location.href = '/page-b'`);
      await crossLoad;
      offCross();
      isoCrossDocTest = {
        op: "cross-document location.href = '/page-b'",
        currentEntryChangeFired: crossDocEvents.length > 0,
        currentEntryChangeEvents: crossDocEvents,
        frameStartedNavigating: crossDocStarted,
        chromiumAfter: await readChromiumTabState(cdp, sessionId),
      };

      // Limit test 2: Cross-document location.replace('/page-c')
      const replaceDocEvents = [];
      const replaceDocStarted = [];
      const offRep = cdp.onEvent((msg) => {
        if (msg.sessionId !== sessionId) return;
        if (msg.method === 'Runtime.bindingCalled' && msg.params.name === '__pbcNavReport') {
          replaceDocEvents.push(JSON.parse(msg.params.payload));
        }
        if (msg.method === 'Page.frameStartedNavigating' && msg.params.frameId === mainFrameId) {
          replaceDocStarted.push(msg.params);
        }
      });
      const repLoad = cdp.waitForEvent('Page.loadEventFired', () => true, sessionId, 10000);
      await evalInTab(cdp, sessionId, `location.replace('/page-c')`);
      await repLoad;
      offRep();
      isoLocationReplaceTest = {
        op: "cross-document location.replace('/page-c')",
        currentEntryChangeFired: replaceDocEvents.length > 0,
        currentEntryChangeEvents: replaceDocEvents,
        frameStartedNavigating: replaceDocStarted,
        chromiumAfter: await readChromiumTabState(cdp, sessionId),
      };
    } finally {
      await isoHost.closeAllTargets();
    }

    // 1F-ii: Main-world forgery comparison (confirm main-world binding IS directly forgeable)
    const mainHost = new CdpAdr026Host(cdp);
    let mainForgeryTest = null;
    try {
      const w = mainHost.newWindow();
      const { sessionId } = await setupNavApiTab(mainHost, w, false);
      const forgedEvents = [];
      const offForge = cdp.onEvent((msg) => {
        if (msg.sessionId === sessionId && msg.method === 'Runtime.bindingCalled' && msg.params.name === '__pbcNavReport') {
          forgedEvents.push(JSON.parse(msg.params.payload));
        }
      });
      const bindingTypeInMainWorld = await evalInTab(cdp, sessionId, `typeof window.__pbcNavReport`);
      await evalInTab(
        cdp,
        sessionId,
        `window.__pbcNavReport(JSON.stringify({ forged: true, navigationType: 'push', toUrl: 'https://evil.example/' }))`
      );
      await evalInTab(cdp, sessionId, `Promise.resolve()`);
      offForge();
      mainForgeryTest = {
        world: 'main',
        bindingTypeInMainWorld,
        forgedBindingCallsReceived: forgedEvents,
        pageCanCallBindingDirectly: bindingTypeInMainWorld === 'function' && forgedEvents.length > 0,
      };
    } finally {
      await mainHost.closeAllTargets();
    }

    return {
      isolatedWorldWorked: isoSteps.length > 0,
      steps: isoSteps,
      isolatedWorldForgery: isoForgeryTest,
      mainWorldForgery: mainForgeryTest,
      crossDocumentLimit: isoCrossDocTest,
      locationReplaceLimit: isoLocationReplaceTest,
    };
  })();

  return {
    id: 1,
    name: 'history.pushState, replaceState, in-page traversal, fragment link, >50 cap, Navigation API',
    plain: plainSteps,
    eventsOnlyPayloads,
    idBasedWorkaround: idSteps,
    replaceStatePositions: replacePositions,
    historyCapTest: capResult,
    navigationApiWorkaround: navApiResult,
  };
}

// ============================================================================
// Scenario 2: Core-initiated back/forward
// 2A: Page.navigate (wrong execution choice for history effect)
// 2B: Page.navigateToHistoryEntry (asserting chosenEntryUrl === effectUrl)
// 2C: Pre-misaligned by an unreported pushState, then core back() via historyEntry
// ============================================================================
async function runScenario2(cdp, baseUrl) {
  const runVariant = async (mode) => {
    const host = new CdpAdr026Host(cdp);
    const steps = [];
    try {
      const w = host.newWindow();
      const { tabId, sessionId, loadPromise } = await host.newTab(w, `${baseUrl}/page-a`);
      await loadPromise;
      await host.navigate(w, tabId, `${baseUrl}/page-b`);
      await host.navigate(w, tabId, `${baseUrl}/page-c`);
      steps.push(await snapshotStep('setup [a, b, c] at c', host.binding, cdp, w, tabId, sessionId));

      const backRes = await host.traverse(w, tabId, 'back', mode);
      steps.push(
        await snapshotStep(`core back() via ${mode}`, host.binding, cdp, w, tabId, sessionId, {
          needsChromiumHistory: mode === 'historyEntry',
          effectUrl: backRes.effectUrl,
          chosenEntryUrl: backRes.chosenEntryUrl,
          urlAssertionOk: backRes.urlAssertionOk,
        })
      );

      const fwdRes = await host.traverse(w, tabId, 'forward', mode);
      steps.push(
        await snapshotStep(`core forward() via ${mode}`, host.binding, cdp, w, tabId, sessionId, {
          needsChromiumHistory: mode === 'historyEntry',
          effectUrl: fwdRes.effectUrl,
          chosenEntryUrl: fwdRes.chosenEntryUrl,
          urlAssertionOk: fwdRes.urlAssertionOk,
        })
      );
    } finally {
      await host.closeAllTargets();
    }
    return steps;
  };

  const viaNavigate = await runVariant('navigate');
  const viaHistoryEntry = await runVariant('historyEntry');

  // 2C: Pre-misaligned by an unreported pushState before core back()
  const misalignedHost = new CdpAdr026Host(cdp);
  const misalignedSteps = [];
  try {
    const w = misalignedHost.newWindow();
    const { tabId, sessionId, loadPromise } = await misalignedHost.newTab(w, `${baseUrl}/page-a`);
    await loadPromise;
    await misalignedHost.navigate(w, tabId, `${baseUrl}/spa`);
    const ev = cdp.waitForEvent('Page.navigatedWithinDocument', () => true, sessionId, 5000);
    await evalInTab(cdp, sessionId, `history.pushState({}, '', '/spa/unreported')`);
    await ev;
    misalignedSteps.push(
      await snapshotStep('after unreported pushState(/spa/unreported)', misalignedHost.binding, cdp, w, tabId, sessionId)
    );

    const backRes = await misalignedHost.traverse(w, tabId, 'back', 'historyEntry');
    misalignedSteps.push(
      await snapshotStep(
        'core back() via historyEntry while misaligned',
        misalignedHost.binding,
        cdp,
        w,
        tabId,
        sessionId,
        {
          needsChromiumHistory: true,
          effectUrl: backRes.effectUrl,
          chosenEntryUrl: backRes.chosenEntryUrl,
          urlAssertionOk: backRes.urlAssertionOk,
        }
      )
    );
  } finally {
    await misalignedHost.closeAllTargets();
  }

  return {
    id: 2,
    name: 'Core-initiated back and forward (Page.navigate vs Page.navigateToHistoryEntry + misaligned)',
    wrongExecutionPageNavigate: viaNavigate,
    navigateToHistoryEntry: viaHistoryEntry,
    misalignedByUnreportedPushState: misalignedSteps,
  };
}

// ============================================================================
// Scenario 7: Session save, Chrome restart, restore, then core back() & forward()
// ============================================================================
async function runScenario7(launchChromeFn, baseUrl) {
  let savedSessionText = null;
  let preRestartStep = null;

  // Phase 1: Build [page-a, page-b, page-c], move back to page-b, save session, close Chrome.
  const chrome1 = await launchChromeFn();
  try {
    const host1 = new CdpAdr026Host(chrome1.cdp);
    const w = host1.newWindow();
    const { tabId, sessionId, loadPromise } = await host1.newTab(w, `${baseUrl}/page-a`);
    await loadPromise;
    await host1.navigate(w, tabId, `${baseUrl}/page-b`);
    await host1.navigate(w, tabId, `${baseUrl}/page-c`);
    await host1.traverse(w, tabId, 'back', 'historyEntry');
    preRestartStep = await snapshotStep(
      'before restart [a, b, c] at b',
      host1.binding,
      chrome1.cdp,
      w,
      tabId,
      sessionId
    );
    savedSessionText = host1.binding.workspace_session_text();
    await host1.closeAllTargets();
  } finally {
    await chrome1.close();
  }

  // Phase 2: Fresh Chrome process, restore session, then test core back() + forward()
  // under both `historyEntry` and `navigate` modes.
  const chrome2 = await launchChromeFn();
  const afterRestoreHistoryEntry = [];
  const afterRestorePageNavigate = [];
  try {
    // 7A: Restore + core back/forward via Page.navigateToHistoryEntry
    const host2a = new CdpAdr026Host(chrome2.cdp);
    try {
      await host2a.restoreWorkspace(savedSessionText);
      const tabInfo = host2a.tabs.get('1:1');
      afterRestoreHistoryEntry.push(
        await snapshotStep('after Chrome restart + restore', host2a.binding, chrome2.cdp, 1, 1, tabInfo.sessionId)
      );

      const backRes = await host2a.traverse(1, 1, 'back', 'historyEntry');
      afterRestoreHistoryEntry.push(
        await snapshotStep(
          'post-restore core back() via historyEntry',
          host2a.binding,
          chrome2.cdp,
          1,
          1,
          tabInfo.sessionId,
          {
            needsChromiumHistory: true,
            executed: backRes.executed,
            effectUrl: backRes.effectUrl,
            chosenEntryUrl: backRes.chosenEntryUrl,
            urlAssertionOk: backRes.urlAssertionOk,
            error: backRes.error || null,
          }
        )
      );

      const fwdRes = await host2a.traverse(1, 1, 'forward', 'historyEntry');
      afterRestoreHistoryEntry.push(
        await snapshotStep(
          'post-restore core forward() via historyEntry',
          host2a.binding,
          chrome2.cdp,
          1,
          1,
          tabInfo.sessionId,
          {
            needsChromiumHistory: true,
            executed: fwdRes.executed,
            effectUrl: fwdRes.effectUrl,
            chosenEntryUrl: fwdRes.chosenEntryUrl,
            urlAssertionOk: fwdRes.urlAssertionOk,
            error: fwdRes.error || null,
          }
        )
      );
    } finally {
      await host2a.closeAllTargets();
    }

    // 7B: Restore + core back/forward via Page.navigate fallback
    const host2b = new CdpAdr026Host(chrome2.cdp);
    try {
      await host2b.restoreWorkspace(savedSessionText);
      const tabInfo = host2b.tabs.get('1:1');
      afterRestorePageNavigate.push(
        await snapshotStep('after Chrome restart + restore', host2b.binding, chrome2.cdp, 1, 1, tabInfo.sessionId)
      );

      const backRes = await host2b.traverse(1, 1, 'back', 'navigate');
      afterRestorePageNavigate.push(
        await snapshotStep(
          'post-restore core back() via Page.navigate',
          host2b.binding,
          chrome2.cdp,
          1,
          1,
          tabInfo.sessionId,
          {
            needsChromiumHistory: false,
            executed: backRes.executed,
            effectUrl: backRes.effectUrl,
          }
        )
      );

      const fwdRes = await host2b.traverse(1, 1, 'forward', 'navigate');
      afterRestorePageNavigate.push(
        await snapshotStep(
          'post-restore core forward() via Page.navigate',
          host2b.binding,
          chrome2.cdp,
          1,
          1,
          tabInfo.sessionId,
          {
            needsChromiumHistory: false,
            executed: fwdRes.executed,
            effectUrl: fwdRes.effectUrl,
          }
        )
      );
    } finally {
      await host2b.closeAllTargets();
    }
  } finally {
    await chrome2.close();
  }

  return {
    id: 7,
    name: 'Session save, Chrome restart, restore, and post-restore back/forward',
    preRestart: preRestartStep,
    afterRestoreHistoryEntry,
    afterRestorePageNavigate,
  };
}

// ============================================================================
// Scenario 3: Link click through real CDP input events
// ============================================================================
async function runScenario3(cdp, baseUrl) {
  // 3A: Plain ADR-026 (no listener for engine-initiated navigation)
  const plainHost = new CdpAdr026Host(cdp);
  const plainSteps = [];
  try {
    const w = plainHost.newWindow();
    const { tabId, sessionId, loadPromise } = await plainHost.newTab(w, `${baseUrl}/link-source`);
    await loadPromise;
    plainSteps.push(await snapshotStep('initial /link-source', plainHost.binding, cdp, w, tabId, sessionId));

    const loadDone = cdp.waitForEvent('Page.loadEventFired', () => true, sessionId, 10000);
    await clickElementViaCdp(cdp, sessionId, '#next-link');
    await loadDone;
    plainSteps.push(await snapshotStep('after real CDP link click', plainHost.binding, cdp, w, tabId, sessionId));
  } finally {
    await plainHost.closeAllTargets();
  }

  // 3B: Events-only workaround (needsChromiumHistory = false):
  //     listen to Page.frameNavigated for mainFrameId when no host load is active,
  //     report via container_navigate + container_commit.
  const workHost = new CdpAdr026Host(cdp);
  const workSteps = [];
  try {
    const w = workHost.newWindow();
    const { tabId, sessionId, mainFrameId, loadPromise } = await workHost.newTab(
      w,
      `${baseUrl}/link-source`
    );
    await loadPromise;
    workSteps.push(await snapshotStep('initial /link-source', workHost.binding, cdp, w, tabId, sessionId));

    const frameNavPromise = cdp.waitForEvent(
      'Page.frameNavigated',
      (p) => p.frame && p.frame.id === mainFrameId,
      sessionId,
      10000
    );
    const loadDone = cdp.waitForEvent('Page.loadEventFired', () => true, sessionId, 10000);
    await clickElementViaCdp(cdp, sessionId, '#next-link');
    const navMsg = await frameNavPromise;
    await loadDone;

    // Host reports engine-initiated navigation using existing core events (swallowing StartLoad).
    workHost.binding.container_navigate(w, tabId, navMsg.params.frame.url);
    workHost.binding.container_commit(w, tabId);
    workSteps.push(
      await snapshotStep('after real CDP link click (adapter)', workHost.binding, cdp, w, tabId, sessionId, {
        needsChromiumHistory: false,
        workaroundAction: 'Page.frameNavigated -> container_navigate (swallow StartLoad) + container_commit',
      })
    );
  } finally {
    await workHost.closeAllTargets();
  }

  return {
    id: 3,
    name: 'Link click through real CDP input events',
    plain: plainSteps,
    workaround: workSteps,
  };
}

// ============================================================================
// Scenario 6: Popup through window.open triggered by real CDP click
// ============================================================================
async function runScenario6(cdp, baseUrl) {
  await cdp.send('Target.setDiscoverTargets', { discover: true });

  // 6A: Plain ADR-026 (no Target.targetCreated handling)
  const plainHost = new CdpAdr026Host(cdp);
  let plainResult = null;
  let popupTargetIdA = null;
  try {
    const w = plainHost.newWindow();
    const { tabId, targetId, sessionId, loadPromise } = await plainHost.newTab(
      w,
      `${baseUrl}/popup-source`
    );
    await loadPromise;

    const popupCreated = cdp.waitForEvent(
      'Target.targetCreated',
      (p) => p.targetInfo && p.targetInfo.type === 'page' && p.targetInfo.openerId === targetId,
      undefined,
      10000
    );
    await clickElementViaCdp(cdp, sessionId, '#open-popup');
    const createdMsg = await popupCreated;
    popupTargetIdA = createdMsg.params.targetInfo.targetId;

    const { sessionId: popupSessionId } = await cdp.send('Target.attachToTarget', {
      targetId: popupTargetIdA,
      flatten: true,
    });
    await cdp.send('Page.enable', {}, popupSessionId);
    // Wait until popup target finishes navigating to /popup-target
    const popupHist = await (async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const h = await readChromiumTabState(cdp, popupSessionId);
        if (h.normalized.currentUrl && h.normalized.currentUrl.endsWith('/popup-target')) {
          return h;
        }
        await cdp
          .waitForEvent('Page.frameNavigated', () => true, popupSessionId, 500)
          .catch(() => null);
      }
      return readChromiumTabState(cdp, popupSessionId);
    })();

    const coreSnap = plainHost.binding.snapshot();
    plainResult = {
      step: 'after real CDP click calling window.open(/popup-target)',
      coreTabCount: coreSnap.windows[0].container.tabs.length,
      chromiumOpenerPlusPopupCount: 2,
      popupChromiumNormalized: popupHist.normalized,
      popupChromiumRaw: popupHist.raw,
      exactMatch: false,
    };
  } finally {
    if (popupTargetIdA) {
      await cdp.send('Target.closeTarget', { targetId: popupTargetIdA }).catch(() => {});
    }
    await plainHost.closeAllTargets();
  }

  // 6B: Events-only workaround (needsChromiumHistory = false):
  //     listen to Target.targetCreated (openerId === targetId), attach, wait for
  //     navigation URL, register via container_new_tab (swallow StartLoad) + container_commit.
  const workHost = new CdpAdr026Host(cdp);
  let workResult = null;
  let popupTargetIdB = null;
  try {
    const w = workHost.newWindow();
    const { targetId, sessionId, loadPromise } = await workHost.newTab(w, `${baseUrl}/popup-source`);
    await loadPromise;

    const popupCreated = cdp.waitForEvent(
      'Target.targetCreated',
      (p) => p.targetInfo && p.targetInfo.type === 'page' && p.targetInfo.openerId === targetId,
      undefined,
      10000
    );
    await clickElementViaCdp(cdp, sessionId, '#open-popup');
    const createdMsg = await popupCreated;
    popupTargetIdB = createdMsg.params.targetInfo.targetId;

    const { sessionId: popupSessionId } = await cdp.send('Target.attachToTarget', {
      targetId: popupTargetIdB,
      flatten: true,
    });
    await cdp.send('Page.enable', {}, popupSessionId);
    const popupUrl = await (async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const { frameTree } = await cdp.send('Page.getFrameTree', {}, popupSessionId);
        if (frameTree.frame.url && frameTree.frame.url.endsWith('/popup-target')) {
          return frameTree.frame.url;
        }
        await cdp
          .waitForEvent('Page.frameNavigated', () => true, popupSessionId, 500)
          .catch(() => null);
      }
      const { frameTree } = await cdp.send('Page.getFrameTree', {}, popupSessionId);
      return frameTree.frame.url;
    })();

    const openSnap = workHost.binding.container_new_tab(w, popupUrl);
    const popupTabId = openSnap.windows[0].container.activeTabId;
    workHost.binding.container_commit(w, popupTabId);

    const popupStep = await snapshotStep(
      'popup tab registered via Target.targetCreated -> container_new_tab + container_commit',
      workHost.binding,
      cdp,
      w,
      popupTabId,
      popupSessionId,
      {
        needsChromiumHistory: false,
        coreTabCount: workHost.binding.snapshot().windows[0].container.tabs.length,
        workaroundAction: 'Target.targetCreated -> container_new_tab (swallow StartLoad) + container_commit',
      }
    );
    workResult = popupStep;
  } finally {
    if (popupTargetIdB) {
      await cdp.send('Target.closeTarget', { targetId: popupTargetIdB }).catch(() => {});
    }
    await workHost.closeAllTargets();
  }

  return {
    id: 6,
    name: 'Popup through window.open triggered by real CDP click',
    plain: plainResult,
    workaround: workResult,
  };
}

// ============================================================================
// Scenario 4: Plain navigation, load failure, and HTTP 302 redirect
// ============================================================================
async function runScenario4(cdp, baseUrl) {
  // 4A: Plain navigation + 4B: Load failure (/fail-reset)
  const navFailHost = new CdpAdr026Host(cdp);
  const navFailSteps = [];
  try {
    const w = navFailHost.newWindow();
    const { tabId, sessionId, loadPromise } = await navFailHost.newTab(w, `${baseUrl}/page-a`);
    await loadPromise;
    navFailSteps.push(await snapshotStep('4A: plain navigation /page-a', navFailHost.binding, cdp, w, tabId, sessionId));

    await navFailHost.navigate(w, tabId, `${baseUrl}/page-b`);
    navFailSteps.push(await snapshotStep('4A: plain navigation /page-b', navFailHost.binding, cdp, w, tabId, sessionId));

    const { result: failRes } = await navFailHost.navigate(w, tabId, `${baseUrl}/fail-reset`);
    navFailSteps.push(
      await snapshotStep('4B: load failure (/fail-reset)', navFailHost.binding, cdp, w, tabId, sessionId, {
        cdpErrorText: failRes.errorText || null,
      })
    );
  } finally {
    await navFailHost.closeAllTargets();
  }

  // 4C-plain: HTTP 302 redirect (/redirect-302 -> /redirect-target) without redirect sync
  const redirPlainHost = new CdpAdr026Host(cdp);
  let redirPlainStep = null;
  try {
    const w = redirPlainHost.newWindow();
    const { tabId, sessionId, loadPromise } = await redirPlainHost.newTab(w, `${baseUrl}/page-a`);
    await loadPromise;
    const { result } = await redirPlainHost.navigate(w, tabId, `${baseUrl}/redirect-302`, {
      syncRedirectBeforeCommit: false,
    });
    redirPlainStep = await snapshotStep(
      '4C-plain: HTTP 302 redirect without host URL sync',
      redirPlainHost.binding,
      cdp,
      w,
      tabId,
      sessionId,
      { finalFrameUrl: result.finalFrameUrl }
    );
  } finally {
    await redirPlainHost.closeAllTargets();
  }

  // 4C-workaround: HTTP 302 redirect with host syncing final URL before commit (needsChromiumHistory = false)
  const redirWorkHost = new CdpAdr026Host(cdp);
  let redirWorkStep = null;
  try {
    const w = redirWorkHost.newWindow();
    const { tabId, sessionId, loadPromise } = await redirWorkHost.newTab(w, `${baseUrl}/page-a`);
    await loadPromise;
    const { result } = await redirWorkHost.navigate(w, tabId, `${baseUrl}/redirect-302`, {
      syncRedirectBeforeCommit: true,
    });
    redirWorkStep = await snapshotStep(
      '4C-workaround: HTTP 302 redirect synced before commit',
      redirWorkHost.binding,
      cdp,
      w,
      tabId,
      sessionId,
      {
        needsChromiumHistory: false,
        finalFrameUrl: result.finalFrameUrl,
        workaroundAction: 'Page.frameNavigated final URL -> container_navigate(finalUrl) + container_commit',
      }
    );
  } finally {
    await redirWorkHost.closeAllTargets();
  }

  return {
    id: 4,
    name: 'Plain navigation, load failure, and HTTP 302 redirect',
    plainNavigationAndFailure: navFailSteps,
    redirectPlain: redirPlainStep,
    redirectWorkaround: redirWorkStep,
  };
}

// ============================================================================
// Scenario 5: stop, and overlapping navigations with late callbacks
// ============================================================================
async function runScenario5(cdp, baseUrl) {
  // 5A: stop() while loading /slow
  const stopHost = new CdpAdr026Host(cdp);
  let stopStep = null;
  try {
    const w = stopHost.newWindow();
    const { tabId, sessionId, loadPromise } = await stopHost.newTab(w, `${baseUrl}/page-a`);
    await loadPromise;

    const slow = stopHost.startNavigate(w, tabId, `${baseUrl}/slow?ms=1500&label=StopMe`);
    await stopHost.stop(w, tabId);
    const slowOutcome = await slow.completion;

    stopStep = await snapshotStep('5A: stop() during /slow load', stopHost.binding, cdp, w, tabId, sessionId, {
      supersededDelivered: slowOutcome.delivered,
      droppedCallbacks: stopHost.droppedCallbacks,
    });
  } finally {
    await stopHost.closeAllTargets();
  }

  // 5B: overlapping navigations (slow1 superseded by /page-b)
  const overlapHost = new CdpAdr026Host(cdp);
  let overlapStep = null;
  try {
    const w = overlapHost.newWindow();
    const { tabId, sessionId, loadPromise } = await overlapHost.newTab(w, `${baseUrl}/page-a`);
    await loadPromise;

    const slow1 = overlapHost.startNavigate(w, tabId, `${baseUrl}/slow?ms=1500&label=Slow1`);
    const fast2 = overlapHost.startNavigate(w, tabId, `${baseUrl}/page-b`);
    const fastOutcome = await fast2.completion;
    const slowOutcome = await slow1.completion;

    overlapStep = await snapshotStep(
      '5B: overlapping navigation (slow1 superseded by /page-b)',
      overlapHost.binding,
      cdp,
      w,
      tabId,
      sessionId,
      {
        fastDelivered: fastOutcome.delivered,
        supersededDelivered: slowOutcome.delivered,
        droppedCallbacks: overlapHost.droppedCallbacks,
      }
    );
  } finally {
    await overlapHost.closeAllTargets();
  }

  return {
    id: 5,
    name: 'stop, and overlapping navigations with late callbacks',
    stop: stopStep,
    overlapping: overlapStep,
  };
}

module.exports = {
  runScenario1,
  runScenario2,
  runScenario3,
  runScenario4,
  runScenario5,
  runScenario6,
  runScenario7,
};
