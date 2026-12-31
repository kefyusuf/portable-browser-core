import { guardedFetch } from './shared/fetch.mjs';
import { extractPage } from './shared/html.mjs';
import { renderPageView } from './shared/render.mjs';

const PROHIBITED_SCHEMES = new Set([
  'javascript',
  'vbscript',
  'data',
  'file',
  'blob',
  'about',
  'mailto',
  'ftp',
  'ws',
  'wss',
  'chrome',
  'edge',
  'view-source',
]);

function hasAsciiControl(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => {
    if (!/^\d+$/.test(p)) return false;
    if (p.length > 1 && p.startsWith('0')) return false;
    const n = Number(p);
    return n >= 0 && n <= 255;
  });
}

function isBareHost(input) {
  if (/\s/.test(input)) return false;
  const authority = input.split(/[/?#]/, 1)[0];
  if (authority.includes('@')) return false;
  if (/^\[[0-9a-fA-F:.]+\](:\d+)?$/.test(authority) && authority.includes(':')) {
    return true;
  }
  const host = authority.split(':', 1)[0];
  if (host.toLowerCase() === 'localhost' || isIpv4(host)) return true;
  if (!/^[\x20-\x7e]+$/.test(host) || !host.includes('.')) return false;
  const labels = host.split('.');
  if (labels.some((l) => !l || l.startsWith('-') || l.endsWith('-') || !/^[a-zA-Z0-9-]+$/.test(l))) {
    return false;
  }
  const last = labels[labels.length - 1];
  if (/^0[xX][0-9a-fA-F]*$/.test(last)) return false;
  return last.length >= 2 && /[a-zA-Z]/.test(last);
}

function classifyInput(raw) {
  if (typeof raw !== 'string' || hasAsciiControl(raw)) {
    return { ok: false, error: 'invalid_url' };
  }
  const input = raw.trim();
  if (!input) return { ok: false, error: 'empty_input' };

  const schemeSep = input.indexOf('://');
  if (schemeSep > 0) {
    const scheme = input.slice(0, schemeSep);
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(scheme)) {
      const lower = scheme.toLowerCase();
      if (lower !== 'http' && lower !== 'https') {
        return { ok: false, error: 'unsupported_scheme' };
      }
      try {
        const parsed = new URL(input);
        if (!parsed.hostname) return { ok: false, error: 'invalid_url' };
        return { ok: true, url: parsed.toString() };
      } catch {
        return { ok: false, error: 'invalid_url' };
      }
    }
  }

  if (/^https?:/i.test(input)) {
    return { ok: false, error: 'invalid_url' };
  }

  if (isBareHost(input)) {
    const authority = input.split(/[/?#]/, 1)[0];
    const host = authority.startsWith('[') ? authority : authority.split(':', 1)[0];
    const scheme =
      authority.startsWith('[') || host.toLowerCase() === 'localhost' || isIpv4(host)
        ? 'http'
        : 'https';
    try {
      const parsed = new URL(`${scheme}://${input}`);
      return { ok: true, url: parsed.toString() };
    } catch {
      return { ok: false, error: 'invalid_url' };
    }
  }

  const colonIdx = input.indexOf(':');
  if (colonIdx > 0) {
    const prefix = input.slice(0, colonIdx);
    const rest = input.slice(colonIdx + 1);
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(prefix)) {
      if (!/^\s/.test(rest) || PROHIBITED_SCHEMES.has(prefix.toLowerCase())) {
        return { ok: false, error: 'unsupported_scheme' };
      }
    }
  }

  return { ok: false, error: 'not_a_url' };
}

function escapeObs(str) {
  let out = '';
  for (const ch of str) {
    const code = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += `\\u{${code.toString(16).padStart(2, '0')}}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function sanitizeTitle(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function createHost(options = {}) {
  const fetchOpts = {
    allowedOrigins: options.allowedOrigins || [],
    fetchImpl: options.fetchImpl || globalThis.fetch,
    maxRedirects: options.maxRedirects,
    maxBytes: options.maxBytes,
    timeoutMs: options.timeoutMs,
  };

  let tabs = [];
  let activeTabId = null;
  let nextTabId = 1;
  let generation = 1;
  let nextAttemptId = 1;
  const inFlight = new Map(); // tabId -> { generation, attemptId, controller, kind }

  function findTab(tabId) {
    return tabs.find((t) => t.id === tabId) || null;
  }

  function phaseOf(tab) {
    if (tab.pending) return 'loading';
    if (tab.entries.length === 0) return 'empty';
    return 'active';
  }

  function cancelLoad(tabId) {
    const cur = inFlight.get(tabId);
    if (cur) {
      inFlight.delete(tabId);
      cur.controller.abort();
    }
  }

  function startFetch(tab, url, kind) {
    cancelLoad(tab.id);
    const controller = new AbortController();
    const attempt = { generation, attemptId: nextAttemptId++, controller, kind };
    inFlight.set(tab.id, attempt);

    return guardedFetch(url, { ...fetchOpts, signal: controller.signal }).then((res) => {
      const current = inFlight.get(tab.id);
      if (
        !current ||
        current.generation !== attempt.generation ||
        current.attemptId !== attempt.attemptId
      ) {
        return { ok: false, error: 'superseded', ignored: true };
      }
      inFlight.delete(tab.id);

      if (!res.ok) {
        if (kind === 'fresh' || kind === 'reload') {
          tab.pending = null;
        }
        tab.lastError = res.error;
        return { ok: false, error: res.error };
      }

      const page = extractPage(res.body, res.contentType, res.finalUrl);
      const title = sanitizeTitle(page.title);

      if (kind === 'fresh') {
        if (tab.cursor !== null) {
          tab.entries = tab.entries.slice(0, tab.cursor + 1);
        }
        tab.entries.push({ url: res.finalUrl, title });
        tab.cursor = tab.entries.length - 1;
        tab.pending = null;
      } else if (kind === 'reload') {
        tab.entries[tab.cursor].url = res.finalUrl;
        if (title !== null) tab.entries[tab.cursor].title = title;
        tab.pending = null;
      } else if (kind === 'history' || kind === 'restore') {
        if (tab.cursor !== null) {
          tab.entries[tab.cursor].url = res.finalUrl;
          if (title !== null) tab.entries[tab.cursor].title = title;
        }
      }

      tab.page = page;
      tab.lastError = null;
      return { ok: true, url: res.finalUrl };
    });
  }

  function openTab(rawInput = null) {
    if (rawInput === null || rawInput === undefined) {
      const tab = {
        id: nextTabId++,
        entries: [],
        cursor: null,
        pending: null,
        page: null,
        lastError: null,
      };
      tabs.push(tab);
      activeTabId = tab.id;
      return { ok: true, tabId: tab.id, done: Promise.resolve({ ok: true }) };
    }

    const classified = classifyInput(rawInput);
    if (!classified.ok) {
      return { ok: false, error: classified.error, done: Promise.resolve(classified) };
    }

    const tab = {
      id: nextTabId++,
      entries: [],
      cursor: null,
      pending: { kind: 'fresh', url: classified.url },
      page: null,
      lastError: null,
    };
    tabs.push(tab);
    activeTabId = tab.id;
    const done = startFetch(tab, classified.url, 'fresh');
    return { ok: true, tabId: tab.id, done };
  }

  function navigate(tabId, rawInput) {
    const tab = findTab(tabId);
    if (!tab) {
      return { ok: false, error: 'unknown_tab', done: Promise.resolve({ ok: false, error: 'unknown_tab' }) };
    }
    const classified = classifyInput(rawInput);
    if (!classified.ok) {
      return { ok: false, error: classified.error, done: Promise.resolve(classified) };
    }
    tab.pending = { kind: 'fresh', url: classified.url };
    const done = startFetch(tab, classified.url, 'fresh');
    return { ok: true, done };
  }

  function followLink(tabId, linkNumber) {
    const tab = findTab(tabId);
    if (!tab) {
      return { ok: false, error: 'unknown_tab', done: Promise.resolve({ ok: false, error: 'unknown_tab' }) };
    }
    const link = tab.page?.links?.find((l) => l.index === linkNumber);
    if (!link) {
      return { ok: false, error: 'unknown_link', done: Promise.resolve({ ok: false, error: 'unknown_link' }) };
    }
    return navigate(tabId, link.url);
  }

  function traverse(tabId, delta) {
    const tab = findTab(tabId);
    if (!tab) {
      return { ok: false, error: 'unknown_tab', done: Promise.resolve({ ok: false, error: 'unknown_tab' }) };
    }
    if (tab.pending) {
      return {
        ok: false,
        error: 'unexpected_event',
        done: Promise.resolve({ ok: false, error: 'unexpected_event' }),
      };
    }
    if (tab.cursor === null) {
      return {
        ok: false,
        error: 'at_boundary',
        done: Promise.resolve({ ok: false, error: 'at_boundary' }),
      };
    }
    const nextIdx = tab.cursor + delta;
    if (nextIdx < 0 || nextIdx >= tab.entries.length) {
      return {
        ok: false,
        error: 'at_boundary',
        done: Promise.resolve({ ok: false, error: 'at_boundary' }),
      };
    }
    tab.cursor = nextIdx;
    tab.page = null;
    const targetUrl = tab.entries[nextIdx].url;
    const done = startFetch(tab, targetUrl, 'history');
    return { ok: true, done };
  }

  function reload(tabId) {
    const tab = findTab(tabId);
    if (!tab) {
      return { ok: false, error: 'unknown_tab', done: Promise.resolve({ ok: false, error: 'unknown_tab' }) };
    }
    if (tab.pending) {
      return {
        ok: false,
        error: 'unexpected_event',
        done: Promise.resolve({ ok: false, error: 'unexpected_event' }),
      };
    }
    if (tab.cursor === null) {
      return {
        ok: false,
        error: 'nothing_to_reload',
        done: Promise.resolve({ ok: false, error: 'nothing_to_reload' }),
      };
    }
    const url = tab.entries[tab.cursor].url;
    tab.pending = { kind: 'reload', url };
    const done = startFetch(tab, url, 'reload');
    return { ok: true, done };
  }

  function stop(tabId) {
    const tab = findTab(tabId);
    if (!tab) return { ok: false, error: 'unknown_tab' };
    if (!tab.pending) return { ok: false, error: 'unexpected_event' };
    cancelLoad(tabId);
    tab.pending = null;
    return { ok: true };
  }

  function switchTab(tabId) {
    const tab = findTab(tabId);
    if (!tab) return { ok: false, error: 'unknown_tab' };
    activeTabId = tabId;
    return { ok: true };
  }

  function closeTab(tabId) {
    const idx = tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return { ok: false, error: 'unknown_tab' };
    cancelLoad(tabId);
    tabs.splice(idx, 1);
    if (activeTabId === tabId) {
      if (idx < tabs.length) activeTabId = tabs[idx].id;
      else if (idx > 0) activeTabId = tabs[idx - 1].id;
      else activeTabId = null;
    }
    return { ok: true };
  }

  function saveSession() {
    return JSON.stringify({
      format: 'plain-http-host-v1',
      nextTabId,
      activeTabId,
      tabs: tabs.map((t) => ({
        id: t.id,
        cursor: t.cursor,
        pending: t.pending ? { kind: t.pending.kind, url: t.pending.url } : null,
        entries: t.entries.map((e) => ({ url: e.url, title: e.title })),
      })),
    });
  }

  function validateSession(parsed) {
    if (!parsed || typeof parsed !== 'object' || parsed.format !== 'plain-http-host-v1') {
      return false;
    }
    if (!Number.isInteger(parsed.nextTabId) || parsed.nextTabId < 1) return false;
    if (!Array.isArray(parsed.tabs)) return false;
    const seen = new Set();
    for (const t of parsed.tabs) {
      if (!t || typeof t !== 'object') return false;
      if (!Number.isInteger(t.id) || t.id < 1 || t.id >= parsed.nextTabId || seen.has(t.id)) {
        return false;
      }
      seen.add(t.id);
      if (!Array.isArray(t.entries)) return false;
      for (const e of t.entries) {
        if (!e || typeof e.url !== 'string') return false;
        if (e.title !== null && typeof e.title !== 'string') return false;
      }
      if (t.entries.length === 0) {
        if (t.cursor !== null) return false;
      } else {
        if (!Number.isInteger(t.cursor) || t.cursor < 0 || t.cursor >= t.entries.length) {
          return false;
        }
      }
      if (t.pending !== null) {
        if (
          typeof t.pending !== 'object' ||
          (t.pending.kind !== 'fresh' && t.pending.kind !== 'reload') ||
          typeof t.pending.url !== 'string'
        ) {
          return false;
        }
        if (t.pending.kind === 'reload' && t.cursor === null) return false;
      }
    }
    if (parsed.tabs.length === 0) {
      if (parsed.activeTabId !== null) return false;
    } else if (!seen.has(parsed.activeTabId)) {
      return false;
    }
    return true;
  }

  function restoreSession(text, { resumePending = false } = {}) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        error: 'malformed_session',
        done: Promise.resolve({ ok: false, error: 'malformed_session' }),
      };
    }
    if (!validateSession(parsed)) {
      return {
        ok: false,
        error: 'malformed_session',
        done: Promise.resolve({ ok: false, error: 'malformed_session' }),
      };
    }

    for (const id of [...inFlight.keys()]) cancelLoad(id);
    generation += 1;

    nextTabId = parsed.nextTabId;
    activeTabId = parsed.activeTabId;
    tabs = parsed.tabs.map((t) => ({
      id: t.id,
      cursor: t.cursor,
      pending: t.pending ? { kind: t.pending.kind, url: t.pending.url } : null,
      entries: t.entries.map((e) => ({ url: e.url, title: e.title })),
      page: null,
      lastError: null,
    }));

    const loads = [];
    for (const tab of tabs) {
      if (tab.pending) {
        if (resumePending) {
          loads.push(startFetch(tab, tab.pending.url, tab.pending.kind));
        } else {
          tab.pending = null;
          if (tab.cursor !== null) {
            loads.push(startFetch(tab, tab.entries[tab.cursor].url, 'restore'));
          }
        }
      } else if (tab.cursor !== null) {
        loads.push(startFetch(tab, tab.entries[tab.cursor].url, 'restore'));
      }
    }
    return {
      ok: true,
      done: Promise.all(loads).then(() => ({ ok: true })),
    };
  }

  function observe() {
    const lines = ['workspace windows=1 active=1', 'window 1 [active]'];
    for (const tab of tabs) {
      const phase = phaseOf(tab);
      const cur = tab.cursor !== null ? tab.entries[tab.cursor] : null;
      const parts = [`  tab ${tab.id} ${phase}`];
      if (cur) parts.push(`url=${escapeObs(cur.url)}`);
      if (tab.pending) parts.push(`pending=${escapeObs(tab.pending.url)}`);
      if (cur?.title) parts.push(`title="${escapeObs(cur.title)}"`);
      const actions = [];
      if (phase === 'active') {
        if (tab.cursor > 0) actions.push('back');
        if (tab.cursor + 1 < tab.entries.length) actions.push('forward');
        actions.push('reload');
      }
      actions.push('navigate');
      if (phase === 'loading') actions.push('stop');
      parts.push(`actions=${actions.join(',')}`);
      if (tab.id === activeTabId) parts.push('[active]');
      lines.push(parts.join(' '));
    }
    const activeTab = activeTabId !== null ? findTab(activeTabId) : null;
    return lines.join('\n') + '\n' + renderPageView(activeTab?.page || null, activeTab?.lastError || null);
  }

  function state() {
    return {
      activeTabId,
      tabs: tabs.map((tab) => {
        const phase = phaseOf(tab);
        const cur = tab.cursor !== null ? tab.entries[tab.cursor] : null;
        return {
          id: tab.id,
          isActive: tab.id === activeTabId,
          phase,
          currentUrl: cur ? cur.url : null,
          pendingUrl: tab.pending ? tab.pending.url : null,
          title: cur ? cur.title : null,
          history: tab.entries.map((e) => e.url),
          cursor: tab.cursor,
          canBack: tab.cursor !== null && tab.cursor > 0,
          canForward: tab.cursor !== null && tab.cursor + 1 < tab.entries.length,
          lastError: tab.lastError,
        };
      }),
    };
  }

  return {
    openTab,
    navigate,
    followLink,
    back: (tabId) => traverse(tabId, -1),
    forward: (tabId) => traverse(tabId, 1),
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
