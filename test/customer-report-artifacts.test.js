import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { consoleFormatSource } from './browser-source.js';
import PDFDocument from 'pdfkit';
import {
  renderCustomerCsv,
  renderCustomerHtml,
  renderCustomerPdf,
} from '../server/customer-report-artifacts.js';

const at = '2026-07-16T12:00:00.000Z';
const origin = '2026-07-01T12:00:00.000Z';
const counts = {
  installed: 0,
  overdue: 0,
  outstanding: 1,
  excluded: 0,
  notApplicable: 0,
  unknown: 0,
};
const legacy = {
  customer: { id: 'customer', name: 'Example customer' },
  brand: 'Example customer',
  accent: '#1e4a78',
  period: { startDate: '2026-07-01', endDate: '2026-07-16', timezone: 'UTC' },
  asOf: at,
  generatedAt: at,
  configurationRevision: 0,
  configurationApplied: 'Current saved targets apply.',
  semantics: { ageOrigin: 'Elapsed days since the earliest retained collection.' },
  totals: {
    observedApps: 1,
    observedDeviceAppPairs: 1,
    observedDistinctDevices: 1,
    unidentifiedRows: 0,
    ...counts,
  },
  apps: [
    {
      appId: 'app',
      name: 'App',
      requiredVersion: '2.0',
      className: 'Standard',
      targetDays: 30,
      ageDays: 15,
      ageOriginAt: origin,
      collectedAt: at,
      complete: true,
      counts,
    },
  ],
  devices: [
    {
      appId: 'app',
      application: 'App',
      device: 'Device',
      requiredVersion: '2.0',
      reportedVersion: '1.0',
      status: 'outstanding',
      underlyingStatus: 'outstanding',
      ageDays: 15,
      targetDays: 30,
      reportedAt: at,
      collectedAt: at,
    },
  ],
  exclusions: [],
  completedChanges: [],
  completed: [],
  inventory: {
    fresh: false,
    collectedAt: null,
    coverage: 'No inventory collected.',
    apps: [],
    applicationVersionRows: 0,
  },
};

test('legacy saved reports still render the original HTML, CSV and PDF bytes', async () => {
  const sha256 = (data) => createHash('sha256').update(data).digest('hex');
  assert.deepEqual(
    {
      html: sha256(renderCustomerHtml(legacy)),
      csv: sha256(renderCustomerCsv(legacy)),
      pdf: sha256(await renderCustomerPdf(legacy)),
    },
    {
      html: '427ea234bcff30b795778d06a8f838b28b17d41caba436a71016927bfaa3ee50',
      csv: 'aaf87c1a9362abcb1099ebe46c4543e097024941f433df3d8272c9b6b9ed80e7',
      // With Liberation Sans 2.1.5. Text, pages and layout are those of the earlier font version.
      pdf: '81a10cdd823a6e35a10fbb68d98d8a3c137a6de8b661748bffb344141e535eb2',
    },
  );
});

test('lower-bound patch ages are disclosed in the console, portal and all download formats', async (t) => {
  const report = { ...legacy, apps: [{ ...legacy.apps[0], ageIsLowerBound: true }] };
  const browser = readFileSync(
    new URL('../public/customer-reports-ui.js', import.meta.url),
    'utf8',
  );
  const renderBrowser = runInNewContext(consoleFormatSource + browser + '\ncustomerReportBody;');
  const html = renderBrowser({ report, reports: [] }, '', String, String);
  assert.match(html, /at least 15 days/i);
  assert.match(renderCustomerHtml(report), /at least 15 days/i);
  assert.match(renderCustomerCsv(report), /"at least 15 days"/i);

  const originalText = PDFDocument.prototype.text;
  const written = [];
  t.mock.method(PDFDocument.prototype, 'text', function (text, ...args) {
    written.push(text);
    return originalText.call(this, text, ...args);
  });
  const pdf = await renderCustomerPdf(report);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(written.some((text) => /at least 15 days/i.test(text)));
});
