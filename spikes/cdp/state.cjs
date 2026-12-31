'use strict';

// Parse core history length and cursor strictly from `container_session_text(windowId)`
// following `docs/session-format.md` (format v2). No core API is added.

function unescapeField(value) {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= value.length) {
      throw new Error(`Trailing backslash in session field: ${value}`);
    }
    const next = value[i];
    if (next === '\\') out += '\\';
    else if (next === 't') out += '\t';
    else if (next === 'r') out += '\r';
    else if (next === 'n') out += '\n';
    else if (next === '~') out += '~';
    else throw new Error(`Unknown escape \\${next} in session field: ${value}`);
  }
  return out;
}

function splitUnescapedTilde(field) {
  for (let i = 0; i < field.length; i++) {
    if (field[i] === '\\') {
      i += 1;
      continue;
    }
    if (field[i] === '~') {
      return [field.slice(0, i), field.slice(i + 1)];
    }
  }
  return [field, null];
}

function parseEntryUrl(field) {
  const [urlEscaped] = splitUnescapedTilde(field);
  return unescapeField(urlEscaped);
}

function parseContainerSessionText(text) {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines[0] !== 'browser-core-session\t2') {
    throw new Error(`Unexpected session magic: ${JSON.stringify(lines[0])}`);
  }
  const header = lines[1].split('\t');
  if (header.length !== 4 || header[0] !== 'header') {
    throw new Error(`Malformed container header: ${JSON.stringify(lines[1])}`);
  }
  const tabs = new Map();
  for (let i = 2; i < lines.length; i++) {
    const fields = lines[i].split('\t');
    if (fields.length < 4 || fields[0] !== 'tab') {
      throw new Error(`Malformed tab line: ${JSON.stringify(lines[i])}`);
    }
    const id = Number(fields[1]);
    const cursor = fields[2] === '-' ? null : Number(fields[2]);
    const pending = fields[3] === '-' ? null : fields[3];
    const entries = fields.slice(4).map(parseEntryUrl);
    const currentUrl = cursor !== null ? entries[cursor] : null;
    tabs.set(id, {
      id,
      cursor,
      historyLength: entries.length,
      currentUrl,
      pending,
      entries,
    });
  }
  return {
    tabCount: Number(header[1]),
    nextId: Number(header[2]),
    activeTabId: header[3] === '-' ? null : Number(header[3]),
    tabs,
  };
}

function readCoreTabState(binding, windowId, tabId) {
  const sessionText = binding.container_session_text(windowId);
  const parsed = parseContainerSessionText(sessionText);
  const tab = parsed.tabs.get(tabId);
  if (!tab) {
    throw new Error(`Tab ${tabId} not found in window ${windowId} session text`);
  }
  const snap = binding.snapshot();
  const win = snap.windows.find((w) => w.id === windowId);
  const tabView = win ? win.container.tabs.find((t) => t.id === tabId) : null;
  return {
    phase: tabView ? tabView.phase : null,
    currentUrl: tab.currentUrl,
    pendingUrl: tabView ? tabView.pendingUrl : null,
    historyLength: tab.historyLength,
    cursor: tab.cursor,
    entries: tab.entries,
    canBack: tabView ? tabView.canBack : null,
    canForward: tabView ? tabView.canForward : null,
    rawSessionText: sessionText,
  };
}

// Documented normalization rule (applied identically to every scenario):
// Fresh Chromium page targets created with `about:blank` carry an initial
// `about:blank` history entry at index 0 that `browser-core` does not model.
// If `raw.entries[0]?.url === 'about:blank'`, drop index 0 and shift
// `currentIndex` by -1 (mapping index 0 -> null when no other entry is active).
function normalizeChromiumHistory(raw) {
  const hasLeadingAboutBlank = raw.entries.length > 0 && raw.entries[0].url === 'about:blank';
  const normalizedEntries = hasLeadingAboutBlank ? raw.entries.slice(1) : raw.entries.slice();
  const shiftedIndex = hasLeadingAboutBlank ? raw.currentIndex - 1 : raw.currentIndex;
  const cursor = shiftedIndex >= 0 && shiftedIndex < normalizedEntries.length ? shiftedIndex : null;
  const currentUrl = cursor !== null ? normalizedEntries[cursor].url : null;
  return {
    droppedLeadingAboutBlank: hasLeadingAboutBlank,
    currentUrl,
    historyLength: normalizedEntries.length,
    cursor,
    entries: normalizedEntries.map((e) => e.url),
  };
}

async function readChromiumTabState(cdp, sessionId) {
  const raw = await cdp.send('Page.getNavigationHistory', {}, sessionId);
  const rawCompact = {
    currentIndex: raw.currentIndex,
    entries: raw.entries.map((e) => ({
      id: e.id,
      url: e.url,
      transitionType: e.transitionType,
    })),
  };
  return {
    raw: rawCompact,
    normalized: normalizeChromiumHistory(rawCompact),
  };
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function compareStates(core, chromiumNorm) {
  const urlMatch = core.currentUrl === chromiumNorm.currentUrl;
  const lengthMatch = core.historyLength === chromiumNorm.historyLength;
  const cursorMatch = core.cursor === chromiumNorm.cursor;
  const entriesMatch = arraysEqual(core.entries, chromiumNorm.entries);
  return {
    exactMatch: urlMatch && lengthMatch && cursorMatch && entriesMatch,
    urlMatch,
    lengthMatch,
    cursorMatch,
    entriesMatch,
  };
}

module.exports = {
  parseContainerSessionText,
  readCoreTabState,
  readChromiumTabState,
  normalizeChromiumHistory,
  compareStates,
};
