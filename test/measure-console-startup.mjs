import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { validBrandingPng } from '../server/psadt-branding.js';
import { createProductionConsole } from './console-production-fixture.js';
import { performancePng, PERF_TENANT_ID } from './perf-fixture.js';

// Reproduce the console's request batches over loopback. Run against the same fixture
// with --baseline for 0.53.2 and without it for the Home-first waterfall.
const baseline = process.argv.includes('--baseline');
const scope = `/tenants/${PERF_TENANT_ID}`;
const rounds = [];
const fixture = await createProductionConsole({ after() {} }, { trackReads: false });
try {
  const original = fixture.app.handle;
  let serverTimes;
  fixture.app.handle = function (request, response, next) {
    const start = performance.now();
    const path = request.url.slice(4);
    const writeHead = response.writeHead;
    response.writeHead = function (...args) {
      serverTimes.set(path, performance.now() - start);
      return writeHead.apply(this, args);
    };
    return original.call(this, request, response, next);
  };
  for (let round = 0; round < 5; round++) {
    fixture.store.images.clear();
    for (let i = 0; i < 16; i++) validBrandingPng(performancePng(2048, 1000 + round * 16 + i));
    serverTimes = new Map();
    const start = performance.now();
    const batches = [],
      measure = async (...paths) => {
        const before = performance.now();
        await Promise.all(
          paths.map(async (path) => assert.equal((await fixture.request(path)).status, 200, path)),
        );
        batches.push({ paths, wallMs: performance.now() - before });
      };
    await measure('/session');
    if (baseline) {
      await measure('/tenants');
      await measure('/setup');
    } else await measure('/tenants', '/setup');
    await measure(`${scope}/console-revision`);
    const critical = [`${scope}/state`, `${scope}/attention`];
    if (baseline) critical.splice(1, 0, '/msp', `${scope}/readiness`);
    await measure(...critical);
    const totalMs = performance.now() - start;
    rounds.push({ totalMs, batches, serverTimes: Object.fromEntries(serverTimes) });
  }
  rounds.sort((a, b) => a.totalMs - b.totalMs);
  console.log(
    JSON.stringify(
      { baseline, median: rounds[2], wallRange: [rounds[0].totalMs, rounds[4].totalMs] },
      null,
      2,
    ),
  );
} finally {
  await fixture.close();
}
