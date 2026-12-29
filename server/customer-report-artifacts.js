import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';

const esc = (v) =>
  String(v ?? 'Unknown').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const title = 'Patch service report';
const status = (v) =>
  ({
    notApplicable: 'Not applicable',
    installed: 'Installed',
    overdue: 'Overdue',
    outstanding: 'Outstanding',
    unknown: 'Unknown',
    excluded: 'Approved exclusion',
  })[v] || v;
const summary = (r) =>
  `${r.totals.observedApps} applications | ${r.totals.observedDeviceAppPairs} observed device/app pairs | ${r.totals.observedDistinctDevices} observed distinct devices`;
const minimumAge = (a) =>
  a?.ageIsLowerBound === true && a.ageDays != null
    ? `at least ${a.ageDays} ${a.ageDays === 1 ? 'day' : 'days'}`
    : null;
const table = (heads, rows) =>
  `<table><thead><tr>${heads.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((v) => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
const riskCoverage = (risk) =>
  `Showing ${risk.findings.length} of ${risk.totalFindings} cached findings at report generation.`;
const trendSeries = [
  { key: 'critical', name: 'Critical', color: '#a12438' },
  { key: 'warning', name: 'Warning', color: '#825527' },
  { key: 'info', name: 'Informational', color: '#176e88' },
];
const riskSummaryText = (s) =>
  `Critical ${s.critical}, warning ${s.warning}, informational ${s.info}, known exploited ${s.kev}, out of support ${s.eol}. Coverage: ${s.assessed} assessed, ${s.unassessed} unassessed, ${s.incomplete} with incomplete evidence.`;
const trendCaption = (rows) =>
  `${rows[0].at.slice(0, 10)} to ${rows.at(-1).at.slice(0, 10)} UTC · ${rows.length} stored or current observations`;
const trendMax = (rows) =>
  Math.max(1, ...rows.map((p) => Math.max(...trendSeries.map(({ key }) => p[key]))));
function riskTrendHtml(rows) {
  if (!rows?.length) return '<p>No risk observations were retained for this period.</p>';
  const max = trendMax(rows);
  const bars = trendSeries
    .map(({ key, name, color }) => {
      const heights = rows
        .map(
          (p) => `<span style="flex:1;height:${(p[key] / max) * 100}%;background:${color}"></span>`,
        )
        .join('');
      return `<div><strong>${name}</strong><div aria-hidden="true" style="display:flex;align-items:end;height:38px;gap:1px;border-bottom:1px solid #d9e2e7">${heights}</div></div>`;
    })
    .join('');
  return `<h3>Risk trend</h3><p>${esc(trendCaption(rows))}</p>${bars}<details><summary>Risk trend values</summary>${table(
    ['Observed (UTC)', 'Critical', 'Warning', 'Informational'],
    rows.map((p) => [p.at, p.critical, p.warning, p.info]),
  )}</details>`;
}
const riskEvidence = (row) =>
  [
    ...row.cves,
    ...(row.outOfSupport ? ['Out of support'] : []),
    ...(row.incomplete ? ['Incomplete feed evidence'] : []),
  ].join(', ');
const riskHtml = (risk) =>
  risk?.enabled
    ? `<h2>Product risk</h2><p>${esc(riskCoverage(risk))}</p>${risk.summary ? `<p>${esc(riskSummaryText(risk.summary))}</p>${riskTrendHtml(risk.trend)}` : ''}${table(
        [
          'Application',
          'Observed version',
          'Severity',
          'Observed version device count',
          'Evidence',
          'Feed checked',
        ],
        risk.findings.map((row) => [
          row.application,
          row.version,
          row.severity,
          row.deviceCount,
          riskEvidence(row),
          row.checkedAt,
        ]),
      )}`
    : '';
export function renderCustomerHtml(r) {
  const logo = r.logoBase64
    ? `<img src="data:image/png;base64,${esc(r.logoBase64)}" alt="${esc(r.brand)} logo" style="display:block;max-width:180px;max-height:56px;object-fit:contain">`
    : '';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title} - ${esc(r.customer.name)}</title><style>body{font:16px/1.55 system-ui,sans-serif;color:#24364a;max-width:1180px;margin:auto;padding:40px}header{border-top:8px solid ${r.accent};padding-top:24px}h1{font-size:36px;line-height:1.2}h2{margin-top:36px}table{border-collapse:collapse;width:100%;font-size:14px;table-layout:fixed}td,th{padding:10px;border-bottom:1px solid #d9e2e7;text-align:left;overflow-wrap:anywhere;vertical-align:top}th{background:#eef3f6}small{color:#526578}.scroll{overflow-x:auto}.summary{padding:20px;background:#eef3f6}@media print{body{padding:0}tr{break-inside:avoid}thead{display:table-header-group}}</style><header>${logo}<p>${esc(r.brand)}</p><h1>${title}</h1><h2>${esc(r.customer.name)}</h2><p>${esc(r.period.startDate)} to ${esc(r.period.endDate)} (${esc(r.period.timezone)}). Evidence as of ${esc(r.asOf)}.</p><small>Generated ${esc(r.generatedAt)}. Configuration revision ${r.configurationRevision}.</small></header><p class="summary">${esc(summary(r))}</p><h2>Observed outcomes</h2>${table(['Installed', 'Overdue', 'Outstanding', 'Exclusions', 'Not applicable', 'Unknown'], [[r.totals.installed, r.totals.overdue, r.totals.outstanding, r.totals.excluded, r.totals.notApplicable, r.totals.unknown]])}<p>Unidentified report rows: ${r.totals.unidentifiedRows}. Unobserved customer population and eligible device count: unknown.</p><h2>How to read this report</h2>${Object.values(
    r.semantics,
  )
    .map((s) => `<p>${esc(s)}</p>`)
    .join(
      '',
    )}<p>${esc(r.configurationApplied)}</p><h2>Applications and patch-age targets</h2>${table(
    [
      'Application / required version',
      'Class / target days',
      'Observation age / start',
      'Collection',
      'Overdue / unknown',
    ],
    r.apps.map((a) => [
      a.name + ' / ' + a.requiredVersion,
      a.className + ' / ' + a.targetDays,
      (minimumAge(a) ?? (a.ageDays ?? 'Unknown') + ' days') +
        (minimumAge(a) ? ' / first retained ' : ' / ') +
        (a.ageOriginAt || 'Unknown'),
      a.collectedAt + (a.complete ? ' complete' : ' incomplete'),
      a.counts.overdue + ' / ' + a.counts.unknown,
    ]),
  )}<h2>Outstanding actions and device outcomes</h2><p>Overdue/outstanding: review deployment progress. Unknown: refresh or investigate evidence. Exclusions: review owner and expiry.</p>${table(
    ['Application', 'Device', 'Outcome', 'Reported / required', 'Observed'],
    r.devices.map((d) => [
      d.application,
      d.device,
      status(d.status),
      d.reportedVersion + ' / ' + d.requiredVersion,
      d.reportedAt,
    ]),
  )}<h2>Approved exclusions</h2>${table(
    ['Application reference', 'Owner', 'Reason', 'Expiry', 'Status'],
    r.exclusions.map((e) => [
      e.appId,
      e.owner,
      e.reason,
      e.expiresAt,
      e.active ? 'Active' : e.revoked ? 'Revoked' : 'Expired',
    ]),
  )}<h2>Completed service changes</h2>${table(
    ['From version', 'To version', 'Completed', 'Outcome'],
    r.completedChanges.map((c) => [c.fromVersion, c.toVersion, c.completedAt, c.outcome]),
  )}<h2>Recent installed observations</h2><p>${r.completed.length} installed observations in this period. Collection cannot prove when the change occurred.</p><h2>Installed software inventory</h2><p>Collected: ${esc(r.inventory.collectedAt)}. ${r.inventory.fresh ? 'Within freshness target' : 'Stale or unavailable'}. ${esc(r.inventory.coverage)}</p>${table(
    ['Application', 'Observed version', 'Version device count'],
    r.inventory.apps.map((a) => [a.name, a.version, a.observedVersionDeviceCount]),
  )}${riskHtml(r.risk)}<footer><p>Patch service evidence does not establish legal compliance.</p></footer></html>`;
}
export function renderCustomerCsv(r) {
  const cell = (v) =>
      '"' +
      String(v ?? '')
        .replace(/^[\s]*[=+@-]/, (s) => "'" + s)
        .replace(/"/g, '""') +
      '"',
    rows = [
      [
        'Customer',
        'Period start',
        'Period end',
        'Timezone',
        'Evidence as of',
        'Application',
        'Device',
        'Outcome',
        'Underlying outcome',
        'Required version',
        'Reported version',
        'Observation age days',
        'Age origin',
        'Target days',
        'Observed at',
        'Collected at',
        'Exception reference',
      ],
    ];
  for (const d of r.devices) {
    const app = r.apps.find((a) => a.appId === d.appId);
    rows.push([
      r.customer.name,
      r.period.startDate,
      r.period.endDate,
      r.period.timezone,
      r.asOf,
      d.application,
      d.device,
      status(d.status),
      status(d.underlyingStatus),
      d.requiredVersion,
      d.reportedVersion,
      minimumAge(app) ?? d.ageDays,
      app?.ageOriginAt,
      d.targetDays,
      d.reportedAt,
      d.collectedAt,
      d.exceptionId,
    ]);
  }
  return '\uFEFF' + rows.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}
export async function renderCustomerPdf(r) {
  const doc = new PDFDocument({
      size: 'A4',
      margin: 44,
      bufferPages: true,
      info: {
        Title: title,
        Author: r.brand,
        Subject: r.customer.name,
        CreationDate: new Date(r.generatedAt),
      },
    }),
    chunks = [];
  const result = new Promise((resolve, reject) => {
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  doc.registerFont(
    'ReportRegular',
    fileURLToPath(new URL('../public/report-fonts/LiberationSans-Regular.ttf', import.meta.url)),
  );
  doc.registerFont(
    'ReportBold',
    fileURLToPath(new URL('../public/report-fonts/LiberationSans-Bold.ttf', import.meta.url)),
  );
  // Embed licensed fonts so rendering does not depend on fonts installed on the server.
  const text = (v) => String(v ?? 'Unknown');
  const body = (s) => {
    doc
      .font('ReportRegular')
      .fontSize(10)
      .fillColor('#24364a')
      .text(text(s), { width: 507, lineGap: 3 });
    doc.moveDown(0.7);
  };
  const section = (s) => {
    if (doc.y > 700) doc.addPage();
    doc.moveDown(0.6).font('ReportBold').fontSize(15).fillColor(r.accent).text(text(s));
    doc.moveDown(0.6);
  };
  doc.rect(44, 34, 507, 7).fill(r.accent);
  if (r.logoBase64) {
    doc.image(Buffer.from(r.logoBase64, 'base64'), 44, 51, { fit: [180, 50] });
    doc.y = 106;
  }
  doc.moveDown().font('ReportRegular').fontSize(11).fillColor(r.accent).text(text(r.brand));
  doc.moveDown().font('ReportBold').fontSize(28).text(title);
  doc.moveDown(0.3).fontSize(17).text(text(r.customer.name));
  doc.moveDown();
  body(
    `${r.period.startDate} to ${r.period.endDate} (${r.period.timezone})\nEvidence as of ${r.asOf}\nGenerated ${r.generatedAt}`,
  );
  body(summary(r));
  section('Observed outcomes');
  body(
    `Installed: ${r.totals.installed}   Overdue: ${r.totals.overdue}   Outstanding: ${r.totals.outstanding}\nApproved exclusions: ${r.totals.excluded}   Not applicable: ${r.totals.notApplicable}   Unknown: ${r.totals.unknown}\nUnidentified rows: ${r.totals.unidentifiedRows}. Unobserved and eligible populations: unknown.`,
  );
  section('How to read this report');
  for (const value of Object.values(r.semantics)) body(value);
  body(r.configurationApplied);
  if (r.risk?.enabled) {
    section('Product risk');
    body(riskCoverage(r.risk));
    if (r.risk.summary) {
      body(riskSummaryText(r.risk.summary));
      const points = r.risk.trend || [];
      if (points.length) {
        if (doc.y > 620) doc.addPage();
        body(`Risk trend · ${trendCaption(points)}`);
        const y = doc.y,
          height = 54,
          max = trendMax(points);
        const first = Date.parse(points[0].at),
          last = Date.parse(points.at(-1).at);
        doc
          .moveTo(44, y + height)
          .lineTo(551, y + height)
          .stroke('#718194');
        for (const { key, name, color } of trendSeries) {
          points.forEach((point, index) => {
            const x =
              first === last ? 44 : 44 + (507 * (Date.parse(point.at) - first)) / (last - first);
            const plotted = y + height - (height * point[key]) / max;
            if (points.length === 1) doc.circle(x, plotted, 2).fill(color);
            else if (index === 0) doc.moveTo(x, plotted);
            else doc.lineTo(x, plotted);
          });
          if (points.length > 1) doc.stroke(color);
          doc
            .font('ReportBold')
            .fontSize(8)
            .fillColor(color)
            .text(name, 44 + 75 * trendSeries.findIndex((s) => s.key === key), y + height + 5);
        }
        doc.x = 44;
        doc.y = y + height + 20;
      } else body('No risk observations were retained for this period.');
    }
    for (const row of r.risk.findings) {
      if (doc.y > 650) doc.addPage();
      body(
        `${row.application} | ${row.version || 'unknown'} | ${row.severity}\n${riskEvidence(row)} | observed count ${row.deviceCount ?? 'unknown'} | checked ${row.checkedAt || 'unknown'}`,
      );
    }
  }
  section('Application targets');
  body(
    `Showing ${Math.min(r.apps.length, 500)} of ${r.apps.length} applications. The HTML report contains the complete bounded snapshot.`,
  );
  for (const a of r.apps.slice(0, 500)) {
    if (doc.y > 640) doc.addPage();
    doc.font('ReportBold').fontSize(11).fillColor('#24364a').text(text(a.name), { width: 507 });
    doc.moveDown(0.3);
    const minimum = minimumAge(a);
    body(
      `Required ${a.requiredVersion || 'unknown'} | ${a.className}: ${a.targetDays} days | observation age ${minimum ?? (a.ageDays ?? 'unknown') + ' days'}\n${minimum ? 'First retained observation' : 'Age origin'} ${a.ageOriginAt || 'unknown'} | collected ${a.collectedAt}\nInstalled ${a.counts.installed}; overdue ${a.counts.overdue}; outstanding ${a.counts.outstanding}; exclusions ${a.counts.excluded}; not applicable ${a.counts.notApplicable}; unknown ${a.counts.unknown}`,
    );
  }
  section('Outstanding actions');
  const actions = r.devices.filter((d) => d.status !== 'installed' && d.status !== 'notApplicable');
  body(
    `${actions.length} device/app pairs need review. Showing the first ${Math.min(actions.length, 500)}. Download CSV for all ${r.devices.length} observed device/app pairs. Refresh unknown evidence; investigate overdue deployments; review exclusion expiry.`,
  );
  for (const d of actions.slice(0, 500)) {
    if (doc.y > 670) doc.addPage();
    body(
      `${d.application} | ${d.device}\n${status(d.status)} | reported ${d.reportedVersion || 'unknown'} / required ${d.requiredVersion || 'unknown'} | observed ${d.reportedAt || 'unknown'}`,
    );
  }
  section('Approved exclusions');
  body(
    `${r.exclusions.filter((e) => e.active).length} active; ${r.exclusions.filter((e) => !e.active).length} expired or revoked. Showing up to 200; HTML contains all.`,
  );
  for (const e of r.exclusions.slice(0, 200)) {
    if (doc.y > 630) doc.addPage();
    body(
      `${e.owner} | ${e.active ? 'Active' : e.revoked ? 'Revoked' : 'Expired'} | expires ${e.expiresAt}\n${e.reason}`,
    );
  }
  section('Completed service changes');
  if (!r.completedChanges.length) body('No completed version transitions in this period.');
  for (const c of r.completedChanges)
    body(`${c.fromVersion} to ${c.toVersion} | ${c.completedAt}\n${c.outcome}`);
  section('Recent outcomes and inventory');
  body(
    `${r.completed.length} installed observations in the reporting period. These do not prove installation occurred in this period.\nInventory collected ${r.inventory.collectedAt || 'unknown'}; ${r.inventory.fresh ? 'within freshness target' : 'stale or unavailable'}. ${r.inventory.applicationVersionRows} application/version rows.\n${r.inventory.coverage}\nPatch service evidence does not establish legal compliance. PDF uses embedded Liberation Sans fonts (Latin, Greek and Cyrillic); use HTML or CSV for scripts outside the font coverage.`,
  );
  const pages = doc.bufferedPageRange();
  for (let i = 0; i < pages.count; i++) {
    doc.switchToPage(i);
    doc
      .font('ReportRegular')
      .fontSize(8)
      .fillColor('#526578')
      .text(`Patch service report | Page ${i + 1} of ${pages.count}`, 44, 810, {
        lineBreak: false,
      });
  }
  doc.end();
  return result;
}
