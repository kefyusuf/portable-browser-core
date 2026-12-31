// Shared guarded HTTP fetcher for both HTTP-only host implementations.
// Enforces explicit origin allowlist (empty denies all), manual redirect
// checking at every hop with a hop limit, timeout, content-type allowlist,
// and streaming response size limit.

const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;
const ALLOWED_CONTENT_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'text/plain',
]);

function normalizeOrigin(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseMediaType(headerValue) {
  if (!headerValue) return '';
  return headerValue.split(';')[0].trim().toLowerCase();
}

async function readBodyWithLimit(response, maxBytes) {
  if (!response.body) {
    const text = await response.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      return { ok: false, error: 'response_too_large' };
    }
    return { ok: true, body: text };
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: 'response_too_large' };
      }
      chunks.push(Buffer.from(value));
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, error: 'aborted', aborted: true };
    }
    return { ok: false, error: `read_error:${err?.message || 'unknown'}` };
  }
  return { ok: true, body: Buffer.concat(chunks, total).toString('utf8') };
}

export async function guardedFetch(initialUrl, options = {}) {
  const {
    allowedOrigins = [],
    fetchImpl = globalThis.fetch,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    maxBytes = DEFAULT_MAX_BYTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal: callerSignal,
  } = options;

  const allowedSet = new Set(
    allowedOrigins.map(normalizeOrigin).filter((o) => o !== null)
  );
  if (allowedSet.size === 0) {
    return { ok: false, error: 'origin_not_allowed' };
  }

  let currentUrl;
  try {
    currentUrl = new URL(initialUrl).toString();
  } catch {
    return { ok: false, error: 'invalid_url' };
  }

  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);
  timer.unref?.();

  const combinedSignal = callerSignal
    ? AbortSignal.any([callerSignal, timeoutController.signal])
    : timeoutController.signal;

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'unsupported_scheme' };
      }
      if (!allowedSet.has(parsed.origin)) {
        return { ok: false, error: 'origin_not_allowed' };
      }
      if (combinedSignal.aborted) {
        return {
          ok: false,
          error: timedOut ? 'timeout' : 'aborted',
          aborted: !timedOut,
        };
      }

      let response;
      try {
        response = await fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: combinedSignal,
        });
      } catch (err) {
        if (timedOut) {
          return { ok: false, error: 'timeout' };
        }
        if (callerSignal?.aborted || err?.name === 'AbortError') {
          return { ok: false, error: 'aborted', aborted: true };
        }
        return { ok: false, error: `network_error:${err?.message || 'failed'}` };
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          return { ok: false, error: 'redirect_without_location' };
        }
        if (hop === maxRedirects) {
          return { ok: false, error: 'too_many_redirects' };
        }
        try {
          currentUrl = new URL(location, currentUrl).toString();
        } catch {
          return { ok: false, error: 'invalid_redirect_url' };
        }
        continue;
      }

      if (response.status < 200 || response.status >= 300) {
        return { ok: false, error: `http_${response.status}` };
      }

      const contentType = parseMediaType(response.headers.get('content-type'));
      if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
        return { ok: false, error: 'unsupported_content_type' };
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          if (response.body) {
            await response.body.cancel().catch(() => {});
          }
          return { ok: false, error: 'response_too_large' };
        }
      }

      const readRes = await readBodyWithLimit(response, maxBytes);
      if (!readRes.ok) {
        if (timedOut) return { ok: false, error: 'timeout' };
        return readRes;
      }

      return {
        ok: true,
        finalUrl: currentUrl,
        status: response.status,
        contentType,
        body: readRes.body,
      };
    }

    return { ok: false, error: 'too_many_redirects' };
  } finally {
    clearTimeout(timer);
  }
}
