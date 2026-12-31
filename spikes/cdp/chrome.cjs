'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

function findChromeBinary() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(
            process.env['ProgramFiles(x86)'] || '',
            'Google',
            'Chrome',
            'Application',
            'chrome.exe'
          ),
          path.join(process.env.LocalAppData || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error('Could not find local Chrome binary. Set CHROME_PATH to override.');
}

async function waitForDevToolsActivePort(userDataDir, proc, timeoutMs = 15000) {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Chrome exited early with code ${proc.exitCode}`);
    }
    if (fs.existsSync(portFile)) {
      const content = fs.readFileSync(portFile, 'utf8').trim();
      const lines = content.split(/\r?\n/).filter(Boolean);
      if (lines.length >= 2) {
        const port = Number(lines[0]);
        const wsPath = lines[1];
        if (Number.isInteger(port) && port > 0 && wsPath.startsWith('/')) {
          return { port, wsPath, wsUrl: `ws://127.0.0.1:${port}${wsPath}` };
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for DevToolsActivePort`);
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();

    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(
              new Error(`CDP error (${entry.method}): ${msg.error.message} [${msg.error.code}]`)
            );
          } else {
            entry.resolve(msg.result);
          }
        }
        return;
      }
      if (msg.method) {
        for (const listener of [...this.listeners]) {
          listener(msg);
        }
      }
    });

    ws.addEventListener('close', () => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP WebSocket closed while awaiting ${entry.method} (id=${id})`));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) {
      payload.sessionId = sessionId;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  onEvent(handler) {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  waitForEvent(method, predicate = () => true, sessionId = undefined, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP event ${method}`));
      }, timeoutMs);
      const off = this.onEvent((msg) => {
        if (msg.method !== method) return;
        if (sessionId !== undefined && msg.sessionId !== sessionId) return;
        if (!predicate(msg.params, msg)) return;
        clearTimeout(timer);
        off();
        resolve(msg);
      });
    });
  }

  close() {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

async function connectWebSocket(wsUrl, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`WebSocket connection timed out after ${timeoutMs}ms: ${wsUrl}`));
    }, timeoutMs);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`WebSocket error connecting to ${wsUrl}: ${err.message || 'unknown'}`));
    });
  });
}

async function removeDirWithRetries(dirPath, attempts = 15) {
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function launchChrome() {
  const chromePath = findChromeBinary();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pbc-cdp-spike-'));
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-extensions',
    '--disable-gpu',
    'about:blank',
  ];

  const stderrChunks = [];
  const proc = spawn(chromePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  proc.stderr.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')));

  let client = null;
  try {
    const { wsUrl, port } = await waitForDevToolsActivePort(userDataDir, proc);
    const ws = await connectWebSocket(wsUrl);
    client = new CdpClient(ws);
    const version = await client.send('Browser.getVersion');

    return {
      chromePath,
      userDataDir,
      port,
      version,
      cdp: client,
      async close() {
        try {
          await client.send('Browser.close', {}, undefined, 3000);
        } catch {
          // Fallback to killing only our spawned process below.
        }
        client.close();
        if (proc.exitCode === null) {
          proc.kill();
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 3000);
            proc.once('exit', () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
        await removeDirWithRetries(userDataDir);
      },
    };
  } catch (err) {
    if (client) client.close();
    if (proc.exitCode === null) proc.kill();
    await removeDirWithRetries(userDataDir);
    const stderrTail = stderrChunks.join('').slice(-600);
    throw new Error(`${err.message}\nChrome stderr tail:\n${stderrTail}`);
  }
}

module.exports = { launchChrome, findChromeBinary };
