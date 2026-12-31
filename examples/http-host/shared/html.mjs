import { parse } from 'parse5';

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template']);

function getAttr(node, name) {
  if (!node.attrs) return null;
  const found = node.attrs.find((a) => a.name === name);
  return found ? found.value : null;
}

function collectRawText(node, out) {
  if (node.nodeName === '#text') {
    out.push(node.value);
    return;
  }
  if (!node.childNodes) return;
  for (const child of node.childNodes) {
    collectRawText(child, out);
  }
}

export function extractPage(body, contentType, baseUrl) {
  if (contentType === 'text/plain') {
    return {
      title: null,
      text: body.trim(),
      links: [],
    };
  }

  const doc = parse(body);
  let title = null;
  const textParts = [];
  const links = [];

  function walk(node, insideAnchor) {
    if (node.nodeName === '#text') {
      const normalized = node.value.replace(/\s+/g, ' ').trim();
      if (normalized) {
        textParts.push(normalized);
      }
      return;
    }

    const tag = node.tagName ? node.tagName.toLowerCase() : null;
    if (tag && SKIP_TAGS.has(tag)) {
      return;
    }

    if (tag === 'title' && title === null) {
      const rawTitleParts = [];
      collectRawText(node, rawTitleParts);
      // Preserve raw characters (including newlines/quotes) so host
      // observation escaping/sanitization is exercised on hostile titles.
      const rawTitle = rawTitleParts.join('');
      if (rawTitle.length > 0) {
        title = rawTitle;
      }
      return;
    }

    if (tag === 'a' && !insideAnchor) {
      const href = getAttr(node, 'href');
      if (href !== null) {
        let resolvedUrl = null;
        try {
          resolvedUrl = new URL(href, baseUrl).toString();
        } catch {
          resolvedUrl = null;
        }
        if (resolvedUrl) {
          const labelParts = [];
          collectRawText(node, labelParts);
          const label = labelParts.join('').replace(/\s+/g, ' ').trim() || resolvedUrl;
          links.push({
            index: links.length + 1,
            text: label,
            url: resolvedUrl,
          });
        }
      }
    }

    if (!node.childNodes) return;
    for (const child of node.childNodes) {
      walk(child, insideAnchor || tag === 'a');
    }
  }

  walk(doc, false);

  return {
    title,
    text: textParts.join('\n'),
    links,
  };
}
