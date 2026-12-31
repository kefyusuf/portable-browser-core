import { resolve_navigation, WorkspaceBinding } from 'portable-browser-core';
import { guardedFetch } from './shared/fetch.mjs';
import { extractPage } from './shared/html.mjs';
import { renderPageView } from './shared/render.mjs';

const WINDOW_ID = 1;

function unescapeSessionField(value) {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== '\\') {
      out += value[i];
      continue;
    }
    i += 1;
    const ch = value[i];
    if (ch === '\\') out += '\\';
    else if (ch === 't') out += '\t';
    else if (ch === 'r') out += '\r';
    else if (ch === 'n') out += '\n';
    else if (ch === '~') out += '~';
  }
  return out;
}

function parseEntryUrl(field) {
  for (let i = 0; i < field.length; i++) {
    if (field[i] === '\\') {
      i += 1;
      continue;
    }
    if (field[i] === '~') {
      return unescapeSessionField(field.slice(0, i));
    }
  }
  return unescapeSessionField(field);
}

// Workaround: JS snapshot omits history URLs and cursor, so read them from
// container_session_text() per docs/session-format.md.
function parseHistoryMap(sessionText) {
  const lines = sessionText.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const map = new Map();
  for (let i = 2; i < lines.length; i++) {
    const fields = lines[i].split('\t');
    const id = Number(fields[1]);
    const cursor = fields[2] === '-' ? null : Number(fields[2]);
    const history = fields.slice(4).map(parseEntryUrl);
    map.set(id, { cursor, history });
  }
  return map;
}

function sanitizeTitle(raw) {
  if (typeof raw !== 'string') return null;
  // Workaround: browser-core rejects ASCII control bytes in SetTitle (ADR-009/022).
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function classifyInput(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'invalid_url' };
  const decision = resolve_navigation(raw);
  if (decision.kind === 'url') {
    return { ok: true, url: decision.value };
  }
  if (decision.kind === 'search') {
    return { ok: false, error: 'not_a_url' };
  }
  return { ok: false, error: decision.reason || 'invalid_url' };
}

export function createHost(options = {}) {
  const fetchOpts = {
    allowedOrigins: options.allowedOrigins || [],
    fetchImpl: options.fetchImpl || globalThis.fetch,
    maxRedirects: options.maxRedirects,
    maxBytes: options.maxBytes,
    timeoutMs: options.timeoutMs,
  };

  const binding = new WorkspaceBinding();
  binding.new_window();

  let generation = 1;
  let nextAttemptId = 1;
  const inFlight = new Map(); // tabId -> { generation, attemptId, controller, kind }
  const pages = new Map(); // tabId -> { title, text, links }
  const lastErrors = new Map(); // tabId -> string | null

  function cancelLoad(tabId) {
    const cur = inFlight.get(tabId);
    if (cur) {
      inFlight.delete(tabId);
      cur.controller.abort();
    }
  }

  function startFetch(tabId, url, kind) {
    cancelLoad(tabId);
    const controller = new AbortController();
    const attempt = { generation, attemptId: nextAttemptId++, controller, kind };
    inFlight.set(tabId, attempt);

    return guardedFetch(url, { ...fetchOpts, signal: controller.signal }).then((res) => {
      const current = inFlight.get(tabId);
      if (
        !current ||
        current.generation !== attempt.generation ||
        current.attemptId !== attempt.attemptId
      ) {
        return { ok: false, error: 'superseded', ignored: true };
      }
      inFlight.delete(tabId);

      if (!res.ok) {
        if (kind === 'fresh' || kind === 'reload') {
          binding.container_fail(WINDOW_ID, tabId);
        }
        lastErrors.set(tabId, res.error);
        return { ok: false, error: res.error };
      }

      const page = extractPage(res.body, res.contentType, res.finalUrl);
      const title = sanitizeTitle(page.title);

      if (kind === 'fresh') {
        // Workaround: Commit takes no finalUrl; overwrite pending target on redirect.
        if (res.finalUrl !== url) {
          binding.container_navigate(WINDOW_ID, tabId, res.finalUrl);
        }
        if (title !== null) {
          binding.container_set_title(WINDOW_ID, tabId, title);
        }
        binding.container_commit(WINDOW_ID, tabId);
      } else if (kind === 'reload') {
        // Core gap: calling container_navigate on a redirected reload would
        // convert Reload into Fresh, appending a duplicate entry and dropping
        // forward history. Calling container_commit preserves history length
        // but cannot update entries[cursor].url in-place.
        if (title !== null) {
          binding.container_set_title(WINDOW_ID, tabId, title);
        }
        binding.container_commit(WINDOW_ID, tabId);
      } else if (kind === 'history' || kind === 'restore') {
        if (title !== null) {
          binding.container_set_title(WINDOW_ID, tabId, title);
        }
      }

      pages.set(tabId, page);
      lastErrors.set(tabId, null);
      return { ok: true, url: res.finalUrl };
    });
  }

  function openTab(rawInput = null) {
    if (rawInput === null || rawInput === undefined) {
      const snap = binding.container_new_tab(WINDOW_ID, null);
      const tabId = snap.windows[0].container.activeTabId;
      return { ok: true, tabId, done: Promise.resolve({ ok: true }) };
    }

    const classified = classifyInput(rawInput);
    if (!classified.ok) {
      return { ok: false, error: classified.error, done: Promise.resolve(classified) };
    }

    const snap = binding.container_new_tab(WINDOW_ID, classified.url);
    const tabId = snap.windows[0].container.activeTabId;
    const done = startFetch(tabId, snap.effect.url, 'fresh');
    return { ok: true, tabId, done };
  }

  function navigate(tabId, rawInput) {
    const classified = classifyInput(rawInput);
    if (!classified.ok) {
      return { ok: false, error: classified.error, done: Promise.resolve(classified) };
    }
    const snap = binding.container_navigate(WINDOW_ID, tabId, classified.url);
    if (snap.noop !== null) {
      return { ok: false, error: snap.noop, done: Promise.resolve({ ok: false, error: snap.noop }) };
    }
    const done = startFetch(tabId, snap.effect.url, 'fresh');
    return { ok: true, done };
  }

  function followLink(tabId, linkNumber) {
    const win = binding.snapshot().windows[0];
    if (!win.container.tabs.some((t) => t.id === tabId)) {
      return { ok: false, error: 'unknown_tab', done: Promise.resolve({ ok: false, error: 'unknown_tab' }) };
    }
    const link = pages.get(tabId)?.links?.find((l) => l.index === linkNumber);
    if (!link) {
      return { ok: false, error: 'unknown_link', done: Promise.resolve({ ok: false, error: 'unknown_link' }) };
    }
    return navigate(tabId, link.url);
  }

  function traverse(tabId, direction) {
    const snap =
      direction === 'back'
        ? binding.container_back(WINDOW_ID, tabId)
        : binding.container_forward(WINDOW_ID, tabId);
    if (snap.noop !== null) {
      return { ok: false, error: snap.noop, done: Promise.resolve({ ok: false, error: snap.noop }) };
    }
    pages.delete(tabId);
    const done = startFetch(tabId, snap.effect.url, 'history');
    return { ok: true, done };
  }

  function reload(tabId) {
    const snap = binding.container_reload(WINDOW_ID, tabId);
    if (snap.noop !== null) {
      return { ok: false, error: snap.noop, done: Promise.resolve({ ok: false, error: snap.noop }) };
    }
    const done = startFetch(tabId, snap.effect.url, 'reload');
    return { ok: true, done };
  }

  function stop(tabId) {
    const snap = binding.container_stop(WINDOW_ID, tabId);
    if (snap.noop !== null) {
      return { ok: false, error: snap.noop };
    }
    cancelLoad(tabId);
    return { ok: true };
  }

  function switchTab(tabId) {
    const snap = binding.container_activate_tab(WINDOW_ID, tabId);
    if (snap.noop !== null) {
      return { ok: false, error: snap.noop };
    }
    return { ok: true };
  }

  function closeTab(tabId) {
    const snap = binding.container_close_tab(WINDOW_ID, tabId);
    if (snap.noop !== null) {
      return { ok: false, error: snap.noop };
    }
    cancelLoad(tabId);
    pages.delete(tabId);
    lastErrors.delete(tabId);
    return { ok: true };
  }

  function saveSession() {
    return binding.container_session_text(WINDOW_ID);
  }

  function restoreSession(text, { resumePending = false } = {}) {
    let snap;
    try {
      snap = binding.container_set_session_text(WINDOW_ID, text);
    } catch {
      return {
        ok: false,
        error: 'malformed_session',
        done: Promise.resolve({ ok: false, error: 'malformed_session' }),
      };
    }

    for (const id of [...inFlight.keys()]) cancelLoad(id);
    pages.clear();
    lastErrors.clear();
    generation += 1;

    const loads = [];
    for (const tab of snap.windows[0].container.tabs) {
      if (tab.phase === 'loading') {
        if (resumePending) {
          const isReload = binding
            .container_session_text(WINDOW_ID)
            .split('\n')
            .some((l) => l.startsWith(`tab\t${tab.id}\t`) && l.split('\t')[3] === 'reload');
          loads.push(startFetch(tab.id, tab.pendingUrl, isReload ? 'reload' : 'fresh'));
        } else {
          const settled = binding.container_stop(WINDOW_ID, tab.id);
          const settledTab = settled.windows[0].container.tabs.find((t) => t.id === tab.id);
          if (settledTab && settledTab.phase === 'active' && settledTab.currentUrl) {
            loads.push(startFetch(tab.id, settledTab.currentUrl, 'restore'));
          }
        }
      } else if (tab.phase === 'active' && tab.currentUrl) {
        loads.push(startFetch(tab.id, tab.currentUrl, 'restore'));
      }
    }
    return {
      ok: true,
      done: Promise.all(loads).then(() => ({ ok: true })),
    };
  }

  function observe() {
    const snap = binding.snapshot();
    const activeTabId = snap.windows[0].container.activeTabId;
    const page = activeTabId !== null ? pages.get(activeTabId) || null : null;
    const err = activeTabId !== null ? lastErrors.get(activeTabId) || null : null;
    return binding.observe_text() + renderPageView(page, err);
  }

  function state() {
    const snap = binding.snapshot();
    const container = snap.windows[0].container;
    const historyMap = parseHistoryMap(binding.container_session_text(WINDOW_ID));
    return {
      activeTabId: container.activeTabId,
      tabs: container.tabs.map((tab) => {
        const hist = historyMap.get(tab.id) || { cursor: null, history: [] };
        return {
          id: tab.id,
          isActive: tab.isActive,
          phase: tab.phase,
          currentUrl: tab.currentUrl,
          pendingUrl: tab.pendingUrl,
          title: tab.title,
          history: hist.history,
          cursor: hist.cursor,
          canBack: tab.canBack,
          canForward: tab.canForward,
          lastError: lastErrors.get(tab.id) || null,
        };
      }),
    };
  }

  return {
    openTab,
    navigate,
    followLink,
    back: (tabId) => traverse(tabId, 'back'),
    forward: (tabId) => traverse(tabId, 'forward'),
    reload,
    stop,
    switchTab,
    closeTab,
    saveSession,
    restoreSession,
    observe,
    state,
  };
}
