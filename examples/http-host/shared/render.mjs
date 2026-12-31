// Shared page view renderer for both hosts.
// Clearly marks fetched page content as untrusted data and prefixes every
// page-derived line so no content can equal a boundary marker or workspace line.

const LINE_SEP_RE = /\r\n|[\r\n\u000B\u000C\u001C-\u001E\u0085\u2028\u2029]/g;

function splitAllLines(value) {
  return String(value).split(LINE_SEP_RE);
}

function flattenLine(value) {
  return String(value).replace(LINE_SEP_RE, ' ');
}

export function renderPageView(page, lastError = null) {
  const lines = [];
  if (lastError) {
    const errLines = splitAllLines(lastError);
    lines.push(`| page_error=${errLines[0]}`);
    for (let i = 1; i < errLines.length; i++) {
      lines.push(`| ${errLines[i]}`);
    }
  }
  lines.push('--- BEGIN UNTRUSTED PAGE CONTENT ---');
  if (!page) {
    lines.push('| (no page loaded)');
  } else {
    if (page.text) {
      for (const line of splitAllLines(page.text)) {
        lines.push(`| ${line}`);
      }
    }
    if (page.links && page.links.length > 0) {
      lines.push('| Links:');
      for (const link of page.links) {
        lines.push(
          `|   [${link.index}] ${flattenLine(link.text)} -> ${flattenLine(link.url)}`
        );
      }
    }
  }
  lines.push('--- END UNTRUSTED PAGE CONTENT ---');
  return lines.join('\n') + '\n';
}
