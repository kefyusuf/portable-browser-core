// Shared page view renderer for both hosts.
// Clearly marks fetched page content as untrusted data.

export function renderPageView(page, lastError = null) {
  const lines = [];
  if (lastError) {
    lines.push(`page_error=${lastError}`);
  }
  lines.push('--- BEGIN UNTRUSTED PAGE CONTENT ---');
  if (!page) {
    lines.push('(no page loaded)');
  } else {
    if (page.text) {
      lines.push(page.text);
    }
    if (page.links && page.links.length > 0) {
      lines.push('Links:');
      for (const link of page.links) {
        lines.push(`  [${link.index}] ${link.text} -> ${link.url}`);
      }
    }
  }
  lines.push('--- END UNTRUSTED PAGE CONTENT ---');
  return lines.join('\n') + '\n';
}
