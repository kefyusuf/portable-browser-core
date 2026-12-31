import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtures } from './fixtures.mjs';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const exampleRoot = path.resolve(__dirname, '..');

async function loadHostFactories() {
  const only = process.env.HOST;
  const targets = only ? [only] : ['plain', 'core'];
  const loaded = [];
  for (const name of targets) {
    const modPath = path.join(exampleRoot, `${name}-host.mjs`);
    const mod = await import(`file://${modPath.replace(/\\/g, '/')}`);
    loaded.push({ name, createHost: mod.createHost, modulePath: modPath });
  }
  return loaded;
}

const hosts = await loadHostFactories();
const fixtures = await startFixtures();

test.after(async () => {
  await fixtures.close();
});

for (const { name, createHost, modulePath } of hosts) {
  test.describe(`shared behavior suite [${name}]`, () => {
    test('open URL in new/existing tab, follow numbered link, back, forward, reload, switch, close', async () => {
      const host = createHost({ allowedOrigins: [fixtures.origin] });

      const t1 = host.openTab(`${fixtures.origin}/a`);
      assert.equal(t1.ok, true);
      assert.equal((await t1.done).ok, true);

      let s = host.state();
      assert.equal(s.activeTabId, t1.tabId);
      assert.equal(s.tabs.length, 1);
      assert.equal(s.tabs[0].phase, 'active');
      assert.equal(s.tabs[0].currentUrl, `${fixtures.origin}/a`);
      assert.equal(s.tabs[0].title, 'Page A');
      assert.deepEqual(s.tabs[0].history, [`${fixtures.origin}/a`]);
      assert.equal(s.tabs[0].cursor, 0);

      // Follow link [1] -> /b
      const linkRes = host.followLink(t1.tabId, 1);
      assert.equal(linkRes.ok, true);
      assert.equal((await linkRes.done).ok, true);

      s = host.state();
      assert.equal(s.tabs[0].currentUrl, `${fixtures.origin}/b`);
      assert.deepEqual(s.tabs[0].history, [`${fixtures.origin}/a`, `${fixtures.origin}/b`]);
      assert.equal(s.tabs[0].cursor, 1);

      // Navigate existing tab to /c
      const navC = host.navigate(t1.tabId, `${fixtures.origin}/c`);
      assert.equal(navC.ok, true);
      assert.equal((await navC.done).ok, true);

      // Back -> /b, Forward -> /c, Reload -> still 3 entries
      const backRes = host.back(t1.tabId);
      assert.equal(backRes.ok, true);
      assert.equal((await backRes.done).ok, true);
      assert.equal(host.state().tabs[0].currentUrl, `${fixtures.origin}/b`);
      assert.equal(host.state().tabs[0].cursor, 1);

      const fwdRes = host.forward(t1.tabId);
      assert.equal(fwdRes.ok, true);
      assert.equal((await fwdRes.done).ok, true);
      assert.equal(host.state().tabs[0].currentUrl, `${fixtures.origin}/c`);
      assert.equal(host.state().tabs[0].cursor, 2);

      const reloadRes = host.reload(t1.tabId);
      assert.equal(reloadRes.ok, true);
      assert.equal((await reloadRes.done).ok, true);
      assert.deepEqual(host.state().tabs[0].history, [
        `${fixtures.origin}/a`,
        `${fixtures.origin}/b`,
        `${fixtures.origin}/c`,
      ]);
      assert.equal(host.state().tabs[0].cursor, 2);

      // Open second tab, switch back to first, close first -> second becomes active
      const t2 = host.openTab(`${fixtures.origin}/a`);
      assert.equal(t2.ok, true);
      await t2.done;
      assert.equal(host.state().activeTabId, t2.tabId);

      assert.equal(host.switchTab(t1.tabId).ok, true);
      assert.equal(host.state().activeTabId, t1.tabId);

      assert.equal(host.closeTab(t1.tabId).ok, true);
      assert.equal(host.state().tabs.length, 1);
      assert.equal(host.state().activeTabId, t2.tabId);
    });

    test('bare host accepted, unsupported schemes and control chars rejected, search reported as not_a_url', async () => {
      const host = createHost({ allowedOrigins: [fixtures.origin] });

      const bare = host.openTab(`127.0.0.1:${fixtures.port}/a`);
      assert.equal(bare.ok, true);
      assert.equal((await bare.done).ok, true);
      assert.equal(host.state().tabs[0].currentUrl, `${fixtures.origin}/a`);

      const jsScheme = host.openTab('javascript:alert(1)');
      assert.equal(jsScheme.ok, false);
      assert.equal(jsScheme.error, 'unsupported_scheme');

      const fileScheme = host.openTab('file:///etc/passwd');
      assert.equal(fileScheme.ok, false);
      assert.equal(fileScheme.error, 'unsupported_scheme');

      const ctrl = host.openTab(`${fixtures.origin}/a\n`);
      assert.equal(ctrl.ok, false);
      assert.equal(ctrl.error, 'invalid_url');

      const search = host.openTab('rust browser engine');
      assert.equal(search.ok, false);
      assert.equal(search.error, 'not_a_url');

      // Rejected inputs must not have opened extra tabs
      assert.equal(host.state().tabs.length, 1);
    });

    test('records final URL after allowed redirect and enforces allowlist/hop/size/type/timeout safety', async () => {
      // Empty allowlist denies everything
      const denyAll = createHost({ allowedOrigins: [] });
      const denied = denyAll.openTab(`${fixtures.origin}/a`);
      assert.equal(denied.ok, true);
      const deniedDone = await denied.done;
      assert.equal(deniedDone.ok, false);
      assert.equal(deniedDone.error, 'origin_not_allowed');

      const host = createHost({
        allowedOrigins: [fixtures.origin],
        maxRedirects: 3,
        maxBytes: 64 * 1024,
        timeoutMs: 120,
      });

      // Allowed redirect records final URL /b
      const redir = host.openTab(`${fixtures.origin}/redirect-ok`);
      assert.equal((await redir.done).ok, true);
      assert.equal(host.state().tabs[0].currentUrl, `${fixtures.origin}/b`);
      assert.deepEqual(host.state().tabs[0].history, [`${fixtures.origin}/b`]);

      // Disallowed redirect hop is blocked
      const badHop = host.navigate(redir.tabId, `${fixtures.origin}/redirect-disallowed`);
      const badHopDone = await badHop.done;
      assert.equal(badHopDone.ok, false);
      assert.equal(badHopDone.error, 'origin_not_allowed');

      // Redirect loop hits hop limit
      const loop = host.navigate(redir.tabId, `${fixtures.origin}/redirect-loop`);
      const loopDone = await loop.done;
      assert.equal(loopDone.ok, false);
      assert.equal(loopDone.error, 'too_many_redirects');

      // Unsupported content type rejected
      const bin = host.navigate(redir.tabId, `${fixtures.origin}/binary`);
      const binDone = await bin.done;
      assert.equal(binDone.ok, false);
      assert.equal(binDone.error, 'unsupported_content_type');

      // Response over maxBytes rejected
      const large = host.navigate(redir.tabId, `${fixtures.origin}/large`);
      const largeDone = await large.done;
      assert.equal(largeDone.ok, false);
      assert.equal(largeDone.error, 'response_too_large');

      // Timeout enforced
      const slow = host.navigate(redir.tabId, `${fixtures.origin}/slow?id=timeout&ms=800`);
      const slowDone = await slow.done;
      assert.equal(slowDone.ok, false);
      assert.equal(slowDone.error, 'timeout');

      // History still untouched at [/b]
      assert.deepEqual(host.state().tabs[0].history, [`${fixtures.origin}/b`]);
    });

    test('failed or stopped load preserves history including forward entries; forward drops only at commit', async () => {
      const host = createHost({ allowedOrigins: [fixtures.origin] });
      const t = host.openTab(`${fixtures.origin}/a`);
      await t.done;
      await host.navigate(t.tabId, `${fixtures.origin}/b`).done;
      await host.back(t.tabId).done;
      // History is [a, b], cursor 0 (forward entry /b exists)

      // Failed load from cursor 0 preserves /b
      const failNav = host.navigate(t.tabId, `${fixtures.origin}/fail-500`);
      const failDone = await failNav.done;
      assert.equal(failDone.ok, false);
      let tab = host.state().tabs[0];
      assert.equal(tab.phase, 'active');
      assert.equal(tab.currentUrl, `${fixtures.origin}/a`);
      assert.deepEqual(tab.history, [`${fixtures.origin}/a`, `${fixtures.origin}/b`]);
      assert.equal(tab.cursor, 0);
      assert.equal(tab.canForward, true);

      // Pending load rejects back/forward, and stopping preserves /b
      const slowNav = host.navigate(t.tabId, `${fixtures.origin}/slow?id=stoptest&ms=500`);
      assert.equal(host.state().tabs[0].phase, 'loading');
      assert.equal(host.forward(t.tabId).ok, false);
      assert.equal(host.back(t.tabId).ok, false);
      assert.equal(host.stop(t.tabId).ok, true);
      await slowNav.done;

      tab = host.state().tabs[0];
      assert.equal(tab.phase, 'active');
      assert.deepEqual(tab.history, [`${fixtures.origin}/a`, `${fixtures.origin}/b`]);
      assert.equal(tab.cursor, 0);
      assert.equal(tab.canForward, true);

      // Committing /c from cursor 0 drops /b
      await host.navigate(t.tabId, `${fixtures.origin}/c`).done;
      tab = host.state().tabs[0];
      assert.deepEqual(tab.history, [`${fixtures.origin}/a`, `${fixtures.origin}/c`]);
      assert.equal(tab.cursor, 1);
      assert.equal(tab.canForward, false);
    });

    test('late response never changes a tab that has since navigated, stopped, or closed', async () => {
      const resolvers = new Map();
      const controlledFetch = (url) =>
        new Promise((resolve) => {
          resolvers.set(url, (title) =>
            resolve(
              new Response(`<html><head><title>${title}</title></head><body>${title}</body></html>`, {
                status: 200,
                headers: { 'content-type': 'text/html' },
              })
            )
          );
        });

      const host = createHost({
        allowedOrigins: ['http://controlled.test'],
        fetchImpl: controlledFetch,
      });

      // 1) Superseded by newer navigation
      const t1 = host.openTab('http://controlled.test/slow');
      const navFast = host.navigate(t1.tabId, 'http://controlled.test/fast');
      resolvers.get('http://controlled.test/fast')('Fast');
      await navFast.done;
      resolvers.get('http://controlled.test/slow')('Stale');
      await t1.done;

      let tab = host.state().tabs[0];
      assert.equal(tab.currentUrl, 'http://controlled.test/fast');
      assert.equal(tab.title, 'Fast');
      assert.deepEqual(tab.history, ['http://controlled.test/fast']);

      // 2) Stopped before response arrives
      const navStop = host.navigate(t1.tabId, 'http://controlled.test/stopped');
      host.stop(t1.tabId);
      resolvers.get('http://controlled.test/stopped')('LateStopped');
      await navStop.done;
      tab = host.state().tabs[0];
      assert.equal(tab.currentUrl, 'http://controlled.test/fast');
      assert.equal(tab.title, 'Fast');

      // 3) Closed before response arrives
      const t2 = host.openTab('http://controlled.test/closing');
      host.closeTab(t2.tabId);
      resolvers.get('http://controlled.test/closing')('LateClosed');
      await t2.done;
      assert.equal(host.state().tabs.length, 1);
      assert.equal(host.state().tabs[0].id, t1.tabId);
    });

    test('failed load on back or forward still moves history cursor and reports error', async () => {
      const host = createHost({ allowedOrigins: [fixtures.origin] });
      const t = host.openTab(`${fixtures.origin}/a`);
      await t.done;
      await host.navigate(t.tabId, `${fixtures.origin}/b`).done;

      fixtures.setFailBackTarget(true);
      try {
        const backRes = host.back(t.tabId);
        assert.equal(backRes.ok, true);
        const done = await backRes.done;
        assert.equal(done.ok, false);

        const tab = host.state().tabs[0];
        assert.equal(tab.phase, 'active');
        assert.equal(tab.currentUrl, `${fixtures.origin}/a`);
        assert.equal(tab.cursor, 0);
        assert.equal(tab.canForward, true);
        assert.ok(tab.lastError);
        assert.ok(host.observe().includes(`page_error=${tab.lastError}`));
      } finally {
        fixtures.setFailBackTarget(false);
      }
    });

    test('save session to text and resume in a separate Node process, including mid-load', async () => {
      const host = createHost({ allowedOrigins: [fixtures.origin] });
      const t = host.openTab(`${fixtures.origin}/a`);
      await t.done;
      const pending = host.navigate(t.tabId, `${fixtures.origin}/slow?id=midload&ms=800`);
      const saved = host.saveSession();
      host.stop(t.tabId);
      await pending.done;

      const script = `
        const mod = await import(${JSON.stringify(`file://${modulePath.replace(/\\/g, '/')}`)});
        const host = mod.createHost({ allowedOrigins: [${JSON.stringify(fixtures.origin)}] });
        const res = host.restoreSession(${JSON.stringify(saved)}, { resumePending: true });
        if (!res.ok) process.exit(2);
        await res.done;
        console.log(JSON.stringify(host.state()));
      `;
      const { stdout: out } = await execFileAsync(
        process.execPath,
        ['--input-type=module', '-e', script],
        {
          cwd: exampleRoot,
          encoding: 'utf8',
        }
      );
      const restored = JSON.parse(out.trim());
      assert.equal(restored.tabs.length, 1);
      assert.equal(restored.tabs[0].phase, 'active');
      assert.deepEqual(restored.tabs[0].history, [
        `${fixtures.origin}/a`,
        `${fixtures.origin}/slow?id=midload&ms=800`,
      ]);
      assert.equal(restored.tabs[0].cursor, 1);
    });

    test('malformed session text is rejected without changing current state', async () => {
      const host = createHost({ allowedOrigins: [fixtures.origin] });
      const t = host.openTab(`${fixtures.origin}/a`);
      await t.done;
      const before = host.state();

      const bad = host.restoreSession('not-a-valid-session\tgarbage');
      assert.equal(bad.ok, false);
      assert.equal(bad.error, 'malformed_session');
      assert.deepEqual(host.state(), before);
    });

    test('hostile page title cannot inject lines or fake fields into observation; page text marked untrusted', async () => {
      const host = createHost({ allowedOrigins: [fixtures.origin] });
      const t = host.openTab(`${fixtures.origin}/hostile-title`);
      await t.done;

      const obs = host.observe();
      assert.ok(obs.includes('--- BEGIN UNTRUSTED PAGE CONTENT ---'));
      assert.ok(obs.includes('--- END UNTRUSTED PAGE CONTENT ---'));

      const workspacePart = obs.split('--- BEGIN UNTRUSTED PAGE CONTENT ---')[0].trimEnd();
      const wsLines = workspacePart.split('\n');
      // Must be strictly 3 lines: workspace header, window line, 1 tab line
      assert.equal(wsLines.length, 3, `unexpected workspace lines:\n${workspacePart}`);
      assert.ok(!wsLines.some((l) => l.trimStart().startsWith('window 99')));
      assert.ok(!wsLines.some((l) => l.trimStart().startsWith('tab 99')));
      // Real trailing actions= field must be intact and unspoofed
      const withoutActive = wsLines[2].replace(/ \[active\]$/, '');
      const actionsPart = withoutActive.slice(withoutActive.lastIndexOf(' actions=') + ' actions='.length);
      assert.equal(actionsPart, 'reload,navigate');
    });

    test('hostile HTML body text, link labels, and text/plain pages cannot break untrusted boundary', async () => {
      const host = createHost({ allowedOrigins: [fixtures.origin] });

      for (const pathName of ['/hostile-body', '/hostile-plain']) {
        const t = host.openTab(`${fixtures.origin}${pathName}`);
        assert.equal((await t.done).ok, true);

        const obs = host.observe();
        const allLines = obs.split(/\r\n|[\r\n\u2028\u2029]/);
        const beginIndices = allLines
          .map((l, i) => (l === '--- BEGIN UNTRUSTED PAGE CONTENT ---' ? i : -1))
          .filter((i) => i !== -1);
        const endIndices = allLines
          .map((l, i) => (l === '--- END UNTRUSTED PAGE CONTENT ---' ? i : -1))
          .filter((i) => i !== -1);

        assert.equal(beginIndices.length, 1, `expected exactly one BEGIN marker for ${pathName}`);
        assert.equal(endIndices.length, 1, `expected exactly one END marker for ${pathName}`);
        assert.ok(endIndices[0] > beginIndices[0]);

        const innerLines = allLines.slice(beginIndices[0] + 1, endIndices[0]);
        assert.ok(innerLines.length > 0);
        for (const line of innerLines) {
          assert.ok(
            line.startsWith('| '),
            `page-derived line must be prefixed inside untrusted block (${pathName}): ${JSON.stringify(line)}`
          );
          assert.notEqual(line, '--- END UNTRUSTED PAGE CONTENT ---');
          assert.ok(!line.startsWith('window '));
          assert.ok(!line.startsWith('  tab '));
        }
      }
    });

    test('text/plain pages with VT, FF, FS, GS, RS, and NEL cannot break untrusted boundary', async () => {
      const host = createHost({ allowedOrigins: [fixtures.origin] });
      const t = host.openTab(`${fixtures.origin}/hostile-plain-controls`);
      assert.equal((await t.done).ok, true);

      const obs = host.observe();
      const allLines = obs.split(/\r\n|[\r\n\u000B\u000C\u001C-\u001E\u0085\u2028\u2029]/);
      const beginIndices = allLines
        .map((l, i) => (l === '--- BEGIN UNTRUSTED PAGE CONTENT ---' ? i : -1))
        .filter((i) => i !== -1);
      const endIndices = allLines
        .map((l, i) => (l === '--- END UNTRUSTED PAGE CONTENT ---' ? i : -1))
        .filter((i) => i !== -1);

      assert.equal(beginIndices.length, 1);
      assert.equal(endIndices.length, 1);
      const innerLines = allLines.slice(beginIndices[0] + 1, endIndices[0]);
      assert.equal(innerLines.length, 7);
      for (const line of innerLines) {
        assert.ok(
          line.startsWith('| '),
          `control-separated line must be prefixed: ${JSON.stringify(line)}`
        );
        assert.notEqual(line, '--- END UNTRUSTED PAGE CONTENT ---');
      }
    });

    test('records final URL in-place on redirected reload, back, and forward without disturbing history', async () => {
      const host = createHost({ allowedOrigins: [fixtures.origin] });
      const t = host.openTab(`${fixtures.origin}/a`);
      assert.equal((await t.done).ok, true);
      assert.equal((await host.navigate(t.tabId, `${fixtures.origin}/b`).done).ok, true);
      assert.equal((await host.back(t.tabId).done).ok, true);
      // History is [/a, /b], cursor 0.

      try {
        // 1. Redirected reload at cursor 0 -> /c (preserves forward entry /b).
        fixtures.setRedirect('/a', '/c');
        const reloadRes = host.reload(t.tabId);
        assert.equal(reloadRes.ok, true);
        assert.equal((await reloadRes.done).ok, true);
        let tab = host.state().tabs[0];
        assert.equal(tab.currentUrl, `${fixtures.origin}/c`);
        assert.deepEqual(tab.history, [`${fixtures.origin}/c`, `${fixtures.origin}/b`]);
        assert.equal(tab.cursor, 0);
        assert.equal(tab.canForward, true);

        // 2. Redirected forward at cursor 1 (/b -> /a) updates cursor 1 in-place.
        fixtures.clearRedirects();
        fixtures.setRedirect('/b', '/a');
        const fwdRes = host.forward(t.tabId);
        assert.equal(fwdRes.ok, true);
        assert.equal((await fwdRes.done).ok, true);
        tab = host.state().tabs[0];
        assert.equal(tab.currentUrl, `${fixtures.origin}/a`);
        assert.deepEqual(tab.history, [`${fixtures.origin}/c`, `${fixtures.origin}/a`]);
        assert.equal(tab.cursor, 1);

        // 3. Redirected back at cursor 0 (/c -> /b) updates cursor 0 in-place.
        fixtures.clearRedirects();
        fixtures.setRedirect('/c', '/b');
        const backRes = host.back(t.tabId);
        assert.equal(backRes.ok, true);
        assert.equal((await backRes.done).ok, true);
        tab = host.state().tabs[0];
        assert.equal(tab.currentUrl, `${fixtures.origin}/b`);
        assert.deepEqual(tab.history, [`${fixtures.origin}/b`, `${fixtures.origin}/a`]);
        assert.equal(tab.cursor, 0);
      } finally {
        fixtures.clearRedirects();
      }
    });
  });
}
