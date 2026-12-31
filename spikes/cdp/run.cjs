'use strict';

const fs = require('node:fs');
const { launchChrome } = require('./chrome.cjs');
const { startFixtureServer } = require('./fixtures.cjs');
const {
  runScenario1,
  runScenario2,
  runScenario3,
  runScenario4,
  runScenario5,
  runScenario6,
  runScenario7,
} = require('./scenarios.cjs');

// Default execution order per brief: 1, 2, 7, 3, 6, 4, 5
const DEFAULT_ORDER = [1, 2, 7, 3, 6, 4, 5];

function extractMatchSummary(runResults) {
  const summary = {};
  for (const r of runResults) {
    if (r.id === 1) {
      summary.s1_plain = r.plain.map((s) => s.comparison.exactMatch);
      summary.s1_idWorkaround = r.idBasedWorkaround.map((s) => s.comparison.exactMatch);
      summary.s1_replacePositions = r.replaceStatePositions.map((s) => s.comparison.exactMatch);
      summary.s1_cap = {
        coreLen: r.historyCapTest.core.historyLength,
        chromiumNormLen: r.historyCapTest.chromiumNormalized.historyLength,
        chromiumRawLen: r.historyCapTest.chromiumRawSummary.rawEntryCount,
        exactMatch: r.historyCapTest.comparison.exactMatch,
      };
      summary.s1_navApi = {
        isolatedWorldWorked: r.navigationApiWorkaround.isolatedWorldWorked,
        stepMatches: r.navigationApiWorkaround.steps.map((s) => s.comparison.exactMatch),
        isoDirectForge: r.navigationApiWorkaround.isolatedWorldForgery.pageCanCallBindingDirectly,
        isoSyntheticForge: r.navigationApiWorkaround.isolatedWorldForgery.pageCanForgeViaSyntheticEvent,
        mainDirectForge: r.navigationApiWorkaround.mainWorldForgery.pageCanCallBindingDirectly,
        crossDocFired: r.navigationApiWorkaround.crossDocumentLimit.currentEntryChangeFired,
        locationReplaceFired: r.navigationApiWorkaround.locationReplaceLimit.currentEntryChangeFired,
      };
    } else if (r.id === 2) {
      summary.s2_pageNavigate = r.wrongExecutionPageNavigate.map((s) => s.comparison.exactMatch);
      summary.s2_historyEntry = r.navigateToHistoryEntry.map((s) => ({
        exactMatch: s.comparison.exactMatch,
        urlAssertionOk: s.urlAssertionOk ?? null,
      }));
      summary.s2_misaligned = r.misalignedByUnreportedPushState.map((s) => ({
        exactMatch: s.comparison.exactMatch,
        urlAssertionOk: s.urlAssertionOk ?? null,
      }));
    } else if (r.id === 7) {
      summary.s7_historyEntry = r.afterRestoreHistoryEntry.map((s) => ({
        exactMatch: s.comparison.exactMatch,
        executed: s.executed ?? null,
      }));
      summary.s7_pageNavigate = r.afterRestorePageNavigate.map((s) => ({
        exactMatch: s.comparison.exactMatch,
        urlMatch: s.comparison.urlMatch,
      }));
    } else if (r.id === 3) {
      summary.s3_plain = r.plain.map((s) => s.comparison.exactMatch);
      summary.s3_workaround = r.workaround.map((s) => s.comparison.exactMatch);
    } else if (r.id === 6) {
      summary.s6_plain = r.plain.exactMatch;
      summary.s6_workaround = r.workaround.comparison.exactMatch;
    } else if (r.id === 4) {
      summary.s4_navFail = r.plainNavigationAndFailure.map((s) => ({
        step: s.step,
        exactMatch: s.comparison.exactMatch,
        chromiumNormLen: s.chromiumNormalized.historyLength,
        chromiumCurrentUrl: s.chromiumNormalized.currentUrl,
      }));
      summary.s4_redirectPlain = r.redirectPlain.comparison.exactMatch;
      summary.s4_redirectWorkaround = r.redirectWorkaround.comparison.exactMatch;
    } else if (r.id === 5) {
      summary.s5_stop = r.stop.comparison.exactMatch;
      summary.s5_overlap = r.overlapping.comparison.exactMatch;
    }
  }
  return summary;
}

async function runSinglePass(selected, fixtureServer) {
  const chrome = await launchChrome();
  let chromeMeta = {
    chromeProduct: chrome.version.product,
    chromeRevision: chrome.version.revision,
  };
  try {
    // Run independent scenarios in parallel (each creates isolated CDP targets;
    // Scenario 7 spawns its own separate Chrome instances; Scenario 6 filters
    // Target.targetCreated strictly by its own opener targetId).
    const tasks = selected.map((id) => {
      if (id === 1) return runScenario1(chrome.cdp, fixtureServer.baseUrl);
      if (id === 2) return runScenario2(chrome.cdp, fixtureServer.baseUrl);
      if (id === 3) return runScenario3(chrome.cdp, fixtureServer.baseUrl);
      if (id === 4) return runScenario4(chrome.cdp, fixtureServer.baseUrl);
      if (id === 5) return runScenario5(chrome.cdp, fixtureServer.baseUrl);
      if (id === 6) return runScenario6(chrome.cdp, fixtureServer.baseUrl);
      if (id === 7) return runScenario7(launchChrome, fixtureServer.baseUrl);
      throw new Error(`Unknown scenario id: ${id}`);
    });
    const results = await Promise.all(tasks);
    return { chromeMeta, results };
  } finally {
    await chrome.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  let selected = DEFAULT_ORDER;
  let runs = 3;
  let outFile = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--scenarios' && args[i + 1]) {
      selected = args[i + 1].split(',').map((s) => Number(s.trim()));
      i += 1;
    } else if (args[i] === '--runs' && args[i + 1]) {
      runs = Number(args[i + 1]);
      i += 1;
    } else if (args[i] === '--out' && args[i + 1]) {
      outFile = args[i + 1];
      i += 1;
    }
  }

  const fixtureServer = await startFixtureServer();
  try {
    const runOutputs = [];
    const runSummaries = [];
    let chromeMeta = null;

    for (let r = 1; r <= runs; r++) {
      const pass = await runSinglePass(selected, fixtureServer);
      chromeMeta = pass.chromeMeta;
      runOutputs.push({ run: r, results: pass.results });
      runSummaries.push({ run: r, summary: extractMatchSummary(pass.results) });
    }

    const baseSummaryJson = JSON.stringify(runSummaries[0].summary);
    const differencesBetweenRuns = [];
    for (let i = 1; i < runSummaries.length; i++) {
      const curJson = JSON.stringify(runSummaries[i].summary);
      if (curJson !== baseSummaryJson) {
        differencesBetweenRuns.push({
          run: runSummaries[i].run,
          baselineRun1: runSummaries[0].summary,
          thisRun: runSummaries[i].summary,
        });
      }
    }

    const report = {
      meta: {
        nodeBinary: fs.realpathSync(process.execPath),
        nodeVersion: process.version,
        os: `${process.platform} ${process.arch}`,
        chromeProduct: chromeMeta.chromeProduct,
        chromeRevision: chromeMeta.chromeRevision,
        fixtureBaseUrl: fixtureServer.baseUrl,
        scenarioOrder: selected,
        runs,
      },
      consistentAcrossRuns: differencesBetweenRuns.length === 0,
      differencesBetweenRuns,
      runSummaries,
      runsData: runOutputs,
    };

    const json = JSON.stringify(report, null, 2);
    if (outFile) {
      fs.writeFileSync(outFile, json, 'utf8');
      console.log(`Wrote report to ${outFile} (consistentAcrossRuns=${report.consistentAcrossRuns})`);
    } else {
      console.log(json);
    }
  } finally {
    await fixtureServer.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
