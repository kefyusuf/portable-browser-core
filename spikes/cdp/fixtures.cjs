'use strict';

const http = require('node:http');

function htmlPage(title, body) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title></head>
<body>${body}</body>
</html>`;
}

async function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;

    if (pathname === '/page-a') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlPage('Page A', '<h1>Page A</h1>'));
      return;
    }

    if (pathname === '/page-b') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlPage('Page B', '<h1>Page B</h1>'));
      return;
    }

    if (pathname === '/page-c') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlPage('Page C', '<h1>Page C</h1>'));
      return;
    }

    if (pathname === '/spa' || pathname.startsWith('/spa/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        htmlPage(
          'SPA Root',
          '<h1 id="heading">SPA</h1><a id="frag-link" href="#sec2" style="display:inline-block;padding:20px;font-size:24px;">Jump to #sec2</a><div id="sec2" style="margin-top:40px;">Section 2</div>'
        )
      );
      return;
    }

    if (pathname === '/link-source') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        htmlPage(
          'Link Source',
          '<a id="next-link" href="/page-b" style="display:inline-block;padding:20px;font-size:24px;">Go to Page B</a>'
        )
      );
      return;
    }

    if (pathname === '/redirect-302') {
      res.writeHead(302, { location: '/redirect-target' });
      res.end();
      return;
    }

    if (pathname === '/redirect-target') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlPage('Redirect Target', '<h1>Redirected Here</h1>'));
      return;
    }

    if (pathname === '/fail-reset') {
      // Abruptly destroy the socket so Chromium experiences a real network load error.
      req.socket.destroy();
      return;
    }

    if (pathname === '/slow') {
      const delayMs = Math.min(Math.max(Number(url.searchParams.get('ms') || 1200), 100), 5000);
      const label = url.searchParams.get('label') || 'Slow Page';
      const timer = setTimeout(() => {
        if (!res.writableEnded && !req.destroyed) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(htmlPage(label, `<h1>${label}</h1>`));
        }
      }, delayMs);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    if (pathname === '/popup-source') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        htmlPage(
          'Popup Source',
          '<button id="open-popup" style="padding:20px;font-size:24px;" onclick="window.open(\'/popup-target\', \'_blank\')">Open Popup</button>'
        )
      );
      return;
    }

    if (pathname === '/popup-target') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlPage('Popup Target', '<h1>Popup Target</h1>'));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    port,
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { startFixtureServer };
