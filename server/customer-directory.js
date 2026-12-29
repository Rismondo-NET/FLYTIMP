/**
 * @type {[string, string[]][]}
 */
const areas = [
  [
    'Notifications',
    [
      'notificationConfig',
      'notificationEvent',
      'notificationObservation',
      'notificationOutbox',
      'notificationState',
    ],
  ],
  ['Status automation', ['statusAutomation']],
  [
    'Report schedules and history',
    [
      'deploymentReportSchedule',
      'deploymentReportRun',
      'deploymentReportRetention',
      'deploymentTelemetry',
      'deploymentTelemetryHistory',
      'deploymentVersionObservation',
      'customerReport',
    ],
  ],
  ['Customer report policy', ['customerReportPolicy']],
  [
    'Installed software',
    [
      'softwareDiscoverySnapshot',
      'softwareDiscoverySync',
      'softwareDiscoveryDevices',
      'softwareDiscoveryResolution',
    ],
  ],
  ['Risk mappings', ['riskMapping']],
  [
    'Troubleshooting evidence',
    [
      'troubleshootingConfiguration',
      'troubleshootingSupportBundle',
      'troubleshootingSupportRequest',
    ],
  ],
];
export function directoryChangePreview(store, tenant, directoryId) {
  const current = tenant.directoryId || '',
    counts = new Map(
      (current === directoryId
        ? []
        : store.db
            .prepare(
              "SELECT kind,count(*) AS count FROM records WHERE tenant=? AND json_type(body,'$.directoryId') IS NOT NULL AND json_extract(body,'$.directoryId') IS ? GROUP BY kind",
            )
            .all(tenant.id, tenant.directoryId ?? null)
      ).map((row) => [row.kind, row.count]),
    );
  const results = areas.map(([label, kinds]) => ({
      label,
      count: kinds.reduce((sum, kind) => {
        const count = counts.get(kind) || 0;
        counts.delete(kind);
        return sum + count;
      }, 0),
    })),
    additional = [...counts.values()].reduce((a, b) => a + b, 0);
  if (additional) results.push({ label: 'Additional directory-bound records', count: additional });
  return {
    customer: tenant.name,
    previousDirectoryId: current,
    directoryId,
    areas: results,
    total: results.reduce((sum, r) => sum + r.count, 0),
  };
}
