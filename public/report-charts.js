// The figures, sentences and the chart that Overview, the application pages and App reports share.
// The server counts them once for each application, so all pages show the same numbers.

const figureParts = [
  ['installed', 'Installed'],
  ['waiting', 'Waiting'],
  ['failed', 'Failed'],
  ['unknown', 'Unknown'],
  ['notInstalled', 'Not installed'],
  ['notChosen', 'Not chosen by the user'],
  ['notApplicable', 'Not applicable'],
];
/** Every application with a device report. @param {BrowserAppReport[]} [reports] */
function reportedApplications(reports) {
  return (reports || []).flatMap((report) => report.applications || []);
}
/** One total for a list of applications. An application without a readable report is not in it.
 * @param {{figures: BrowserReportFigures | null}[]} applications */
function figuresTotal(applications) {
  const counted = applications.filter(({ figures }) => figures),
    sum = (key) => counted.reduce((n, { figures }) => n + figures[key], 0);
  return {
    applications: counted.length,
    unread: applications.length - counted.length,
    .../** @type {BrowserReportFigures} */ (
      Object.fromEntries(
        ['reporting', 'noSignedInUserDevices', ...figureParts.map(([key]) => key)].map((key) => [
          key,
          sum(key),
        ]),
      )
    ),
  };
}
/** @param {BrowserReportFigures | null} [figures] */
function figuresHeadline(figures) {
  if (!figures) return 'The newest report could not be read';
  return figures.reporting
    ? `${consoleNumber(figures.installed)} of ${consoleCount(figures.reporting, 'reporting device')} installed`
    : 'No device has reported yet';
}
/** What is left after the installed devices, the largest concern first.
 * @param {BrowserReportFigures} figures */
function figuresRest(figures) {
  const { noSignedInUserDevices: skipped } = figures;
  return ['failed', 'waiting', 'unknown', 'notInstalled', 'notChosen', 'notApplicable']
    .filter((key) => figures[key])
    .map(
      (key) =>
        `${consoleNumber(figures[key])} ${figureParts.find(([part]) => part === key)[1].toLowerCase()}${key === 'notApplicable' && skipped ? ` (${consoleNumber(skipped)} without a signed-in work account)` : ''}`,
    );
}
/** One stacked bar. A legend or a sentence beside it carries every value as text.
 * @param {BrowserReportFigures} figures @param {string} label */
function figuresBar(figures, label, height = 16) {
  const parts = figureParts.filter(([key]) => figures[key]);
  if (!parts.length) return '';
  let before = 0,
    last = 0;
  // Beside a part of a few pixels there is no gap, because the gap would cover it.
  const narrow = height < 16 ? 5 : 1;
  const marks = parts.map(([key, name]) => {
    const x = ((before / figures.reporting) * 100).toFixed(3),
      width = (figures[key] / figures.reporting) * 100;
    const gap = last > narrow;
    before += figures[key];
    last = width;
    // The gap lies on the end of the part before it.
    return `<rect class="chart-mark chart-${key}" x="${x}%" width="${width.toFixed(3)}%" height="${height}"><title>${name}: ${consoleNumber(figures[key])}</title></rect>${gap ? `<rect class="chart-gap" x="${x}%" width="2" height="${height}"></rect>` : ''}`;
  });
  return `<svg class="chart-bar" width="100%" height="${height}" role="img" aria-label="${esc(label)}: ${parts.map(([key, name]) => `${name} ${consoleNumber(figures[key])}`).join(', ')}">${marks.join('')}</svg>`;
}
const chartKey = (key) =>
  `<svg class="chart-key" width="12" height="12" aria-hidden="true"><rect class="chart-mark chart-${key}" width="12" height="12" rx="3"></rect></svg>`;
/** @param {BrowserReportFigures} figures */
function figuresLegend(figures) {
  return `<ul class="chart-legend" role="list">${figureParts
    .filter(([key]) => figures[key])
    .map(
      ([key, label]) =>
        `<li>${chartKey(key)}<span>${label}</span><strong>${consoleNumber(figures[key])}</strong></li>`,
    )
    .join('')}</ul>`;
}
