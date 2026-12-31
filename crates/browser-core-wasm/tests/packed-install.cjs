// Tarball installation check (ADR-030): installs the exact `npm pack` tarball
// into a fresh temporary directory outside the repository and verifies CJS
// require, ESM import, subpath export resolution (`./web`, `./bundler`),
// required package files (`README.md`, `LICENSE`, `THIRD-PARTY-NOTICES.txt`),
// and absence of `"private"`. Removes only the temporary directory afterwards.
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tarballArg = process.argv[2];
if (!tarballArg) {
  console.error('Usage: node crates/browser-core-wasm/tests/packed-install.cjs <path-to-tarball.tgz>');
  process.exit(1);
}

const tarballPath = path.resolve(tarballArg);
if (!fs.existsSync(tarballPath)) {
  console.error(`Tarball not found: ${tarballPath}`);
  process.exit(1);
}

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pbc-packed-install-'));

try {
  fs.writeFileSync(
    path.join(tmpDir, 'package.json'),
    JSON.stringify({ name: 'pbc-install-check', version: '0.0.0', private: true }, null, 2) + '\n'
  );

  execFileSync(
    npmCmd,
    ['install', '--no-audit', '--no-fund', tarballPath],
    {
      cwd: tmpDir,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    }
  );

  const installedDir = path.join(tmpDir, 'node_modules', 'portable-browser-core');
  assert.ok(fs.existsSync(installedDir), 'installed package directory missing');

  // 1. `"private"` must be absent from the packed manifest.
  const manifest = JSON.parse(fs.readFileSync(path.join(installedDir, 'package.json'), 'utf8'));
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(manifest, 'private'),
    false,
    'packed package.json must not contain "private"'
  );

  // 2. README.md, LICENSE, and THIRD-PARTY-NOTICES.txt must be present and non-empty.
  for (const requiredFile of ['README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.txt']) {
    const filePath = path.join(installedDir, requiredFile);
    assert.ok(fs.existsSync(filePath), `${requiredFile} missing from installed tarball`);
    assert.ok(
      fs.statSync(filePath).size > 0,
      `${requiredFile} in installed tarball must be non-empty`
    );
  }

  // 3. CommonJS require of the main entry + short workspace flow.
  const cjsScript = `
    const assert = require('node:assert');
    const { resolve_navigation, WorkspaceBinding } = require('portable-browser-core');
    const d = resolve_navigation('example.com');
    assert.strictEqual(d.kind, 'url');
    assert.strictEqual(d.value, 'https://example.com/');
    const ws = new WorkspaceBinding();
    ws.new_window();
    const loading = ws.container_new_tab(1, d.value);
    assert.strictEqual(loading.effect.type, 'start_load');
    ws.container_commit(1, 1);
    ws.container_replace_url(1, 1, 'https://example.com/final');
    const hist = ws.container_history(1, 1);
    assert.strictEqual(hist.cursor, 0);
    assert.strictEqual(hist.entries[0].url, 'https://example.com/final');
    assert.ok(ws.observe_text().includes('url=https://example.com/final'));
  `;
  fs.writeFileSync(path.join(tmpDir, 'check-cjs.cjs'), cjsScript);
  execFileSync(process.execPath, ['check-cjs.cjs'], { cwd: tmpDir, stdio: 'inherit' });

  // 4. ESM import of the main entry + subpath resolution of `./web` and `./bundler`.
  const esmScript = `
    import assert from 'node:assert';
    import fs from 'node:fs';
    import { fileURLToPath } from 'node:url';
    import { resolve_navigation, WorkspaceBinding } from 'portable-browser-core';

    const d = resolve_navigation('example.com');
    assert.strictEqual(d.kind, 'url');
    assert.strictEqual(d.value, 'https://example.com/');
    const ws = new WorkspaceBinding();
    ws.new_window();
    const loading = ws.container_new_tab(1, d.value);
    assert.strictEqual(loading.effect.type, 'start_load');
    ws.container_commit(1, 1);
    ws.container_replace_url(1, 1, 'https://example.com/final');
    const hist = ws.container_history(1, 1);
    assert.strictEqual(hist.cursor, 0);
    assert.strictEqual(hist.entries[0].url, 'https://example.com/final');
    assert.ok(ws.observe_text().includes('url=https://example.com/final'));

    const webResolved = fileURLToPath(import.meta.resolve('portable-browser-core/web'));
    assert.ok(
      webResolved.replace(/\\\\/g, '/').endsWith('/web/browser_core_wasm.js'),
      'portable-browser-core/web resolved unexpectedly: ' + webResolved
    );
    assert.ok(fs.existsSync(webResolved), 'resolved web entry missing on disk');

    const bundlerResolved = fileURLToPath(import.meta.resolve('portable-browser-core/bundler'));
    assert.ok(
      bundlerResolved.replace(/\\\\/g, '/').endsWith('/bundler/browser_core_wasm.js'),
      'portable-browser-core/bundler resolved unexpectedly: ' + bundlerResolved
    );
    assert.ok(fs.existsSync(bundlerResolved), 'resolved bundler entry missing on disk');
  `;
  fs.writeFileSync(path.join(tmpDir, 'check-esm.mjs'), esmScript);
  execFileSync(process.execPath, ['check-esm.mjs'], { cwd: tmpDir, stdio: 'inherit' });

  console.log('packed tarball installation check passed');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
