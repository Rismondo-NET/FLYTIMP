import { appRemovalInDirectory, publicationInDirectory } from './write-gate.js';
import { appBinding, bindingContext, liveContext } from './installation-context.js';
import {
  fresh,
  summarizeDeviceStatuses,
  historyListEntry,
  reportEvidenceFreshnessMs,
  devicesWithoutSignedInUser,
  noUserId,
  agedSummary,
  reportDeviceOutcomes,
  reportColumns,
  deviceVerdicts,
  deviceParts,
  deviceFigures,
  countedAs,
  columnsFingerprint,
  failureReasons,
} from './reporting-summary.js';
import {
  classifyDeploymentVersions,
  inactiveReportingApps,
  reportingLineVersions,
  storedAssignmentStatus,
} from './assignment-evidence.js';
import {
  ReportRetention,
  reportAbsenceConfirmed,
  reportRetentionGraceMs,
  storedReportAbsences,
  storedRetentionContext,
} from './report-retention.js';
export {
  devicesWithoutSignedInUser,
  reportEvidenceFreshnessMs,
  summarizeDeviceStatuses,
} from './reporting-summary.js';
import { readsEarlierTimes } from './ring-failure-breaker.js';
import { createHash, randomUUID } from 'node:crypto';
import { inflateRawSync, crc32 } from 'node:zlib';
import { uuid } from './domain.js';
import { z } from 'zod';
import {
  deploymentHistoryLimit,
  versionObservationKind,
  rememberVersionObservation,
  seedVersionObservations,
} from './report-version-observations.js';

const beta = 'https://graph.microsoft.com/beta/deviceAppManagement/mobileApps';
export const reportingSource = {
  provider: 'Microsoft Graph',
  apiVersion: 'v1.0',
  adapter: 'DeviceInstallStatusByApp + UserInstallStatusAggregateByApp exportJobs',
  deprecated: false,
  permission: 'DeviceManagementApps.ReadWrite.All',
  limitation:
    'Independent user aggregate and device reports have separate populations. Derived user/device summaries remain separately labeled. Assignment membership and endpoint logs are not collected. App metadata uses the existing Graph beta Win32 surface.',
};
export const reportingScheduleSchema = z
  .object({
    expectedDirectoryId: z.string().min(1).max(200),
    enabled: z.boolean(),
    intervalHours: z.number().int().min(1).max(168),
  })
  .strict();
const states = new Set([
  'installed',
  'failed',
  'notInstalled',
  'uninstallFailed',
  'pendingInstall',
  'unknown',
  'notApplicable',
]);
// Intune report exports give UTC times without a zone, which Date would read as server local time.
export const reportTime = (v) => {
  if (typeof v !== 'string') return null;
  const zoned = /(?:z|utc|gmt|[\dm]\s*(?:utc|gmt)?\s*[+-]\d\d:?\d\d)$/i.test(v.trim());
  const time = Date.parse(zoned ? v : v.trim().replace(/(\d)T(\d)/i, '$1 $2') + ' UTC');
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};
// How versions before the UTC mark read them.
const earlierReportTime = (v) =>
  typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const text = (v) => (v === null || v === undefined ? null : String(v).slice(0, 4000));
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail = (message, status = 400) => {
  throw Object.assign(Error(message), { status });
};
const key = (tenantId, appId) => JSON.stringify([tenantId, appId]);
const reportingTenant = (store, tenantId, context) =>
  context?.tenantId === tenantId &&
  Object.hasOwn(context, 'tenant') &&
  (context.tenant === null || context.tenant?.id === tenantId)
    ? context.tenant
    : store.get('tenant', tenantId);
const errorInfo = (e) => ({
  status: Number(e.status) || null,
  message: String(e.message || 'Collection failed').slice(0, 2000),
});

// Read ZIP entries in memory, never extract files. Explicit bounds also reject zip bombs.
export function readReportZip(buffer, { maxBytes = 32 * 1024 * 1024 } = {}) {
  if (buffer.length > maxBytes || buffer.length < 22) throw Error('Report archive size is invalid');
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--)
    if (
      buffer.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + buffer.readUInt16LE(i + 20) === buffer.length
    ) {
      end = i;
      break;
    }
  if (end < 0) throw Error('Report ZIP directory is missing');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16),
    total = 0;
  const files = [];
  if (
    count < 1 ||
    count > 100 ||
    buffer.readUInt16LE(end + 4) ||
    buffer.readUInt16LE(end + 6) ||
    buffer.readUInt16LE(end + 8) !== count
  )
    throw Error('Unsupported report ZIP structure');
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50)
      throw Error('Invalid report ZIP entry');
    const flags = buffer.readUInt16LE(offset + 8),
      method = buffer.readUInt16LE(offset + 10),
      expectedCrc = buffer.readUInt32LE(offset + 16),
      packed = buffer.readUInt32LE(offset + 20),
      size = buffer.readUInt32LE(offset + 24),
      names = buffer.readUInt16LE(offset + 28),
      extra = buffer.readUInt16LE(offset + 30),
      comment = buffer.readUInt16LE(offset + 32),
      local = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + names).toString('utf8');
    offset += 46 + names + extra + comment;
    if (
      offset > end ||
      flags & 1 ||
      ![0, 8].includes(method) ||
      size > maxBytes ||
      (total += size) > maxBytes ||
      local + 30 > buffer.length ||
      buffer.readUInt32LE(local) !== 0x04034b50
    )
      throw Error('Unsupported or oversized report ZIP entry');
    if (
      name.includes('..') ||
      name.includes('\\') ||
      name.startsWith('/') ||
      name.includes(':') ||
      !name.toLowerCase().endsWith('.csv')
    )
      throw Error('Report ZIP contains an unexpected file');
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (start + packed > buffer.length) throw Error('Truncated report ZIP entry');
    const bytes =
      method === 8
        ? inflateRawSync(buffer.subarray(start, start + packed), { maxOutputLength: maxBytes })
        : buffer.subarray(start, start + packed);
    if (bytes.length !== size || crc32(bytes) !== expectedCrc)
      throw Error('Report ZIP integrity check failed');
    files.push(bytes.toString('utf8'));
  }
  return files;
}
export function parseReportCsv(
  input,
  maxRows = 100000,
  requiredColumns = ['ApplicationId', 'DeviceId', 'AppInstallState'],
) {
  const data = input.replace(/^\uFEFF/, ''),
    table = [];
  let row = [],
    field = '',
    quoted = false,
    closed = false;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (quoted) {
      if (c === '"') {
        if (data[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else field += c;
      continue;
    }
    if (c === '"') {
      if (field || closed) throw Error('Invalid CSV quoting');
      quoted = true;
    } else if (c === ',' || c === '\n' || c === '\r') {
      row.push(field);
      field = '';
      closed = false;
      if (c !== ',') {
        if (c === '\r' && data[i + 1] === '\n') i++;
        if (row.some(Boolean)) table.push(row);
        row = [];
        if (table.length > maxRows + 1) throw Error('Reporting row limit exceeded');
      }
    } else {
      if (closed) throw Error('Invalid CSV quoted field');
      field += c;
    }
  }
  if (quoted) throw Error('Unterminated report CSV field');
  if (field || row.length) {
    row.push(field);
    table.push(row);
  }
  const columns = table.shift();
  if (
    !columns ||
    new Set(columns).size !== columns.length ||
    !requiredColumns.every((c) => columns.includes(c))
  )
    throw Error('Report CSV schema is missing required columns');
  if (table.length > maxRows) throw Error('Reporting row limit exceeded');
  return table.map((values) => {
    if (values.length !== columns.length) throw Error('Report CSV column count changed');
    return Object.fromEntries(columns.map((c, i) => [c, values[i]]));
  });
}
export async function downloadReport(url, { fetcher = fetch, maxBytes = 32 * 1024 * 1024 } = {}) {
  let location;
  try {
    location = new URL(url);
  } catch {
    throw Error('Export download URL is invalid');
  }
  if (
    location.protocol !== 'https:' ||
    location.port ||
    location.username ||
    location.password ||
    !/^[a-z0-9]+\.blob\.core\.windows\.net$/i.test(location.hostname)
  )
    throw Error('Export download host is not an allowed Microsoft storage account');
  let response;
  try {
    response = await fetcher(location.href, {
      redirect: 'error',
      signal: AbortSignal.timeout(45000),
    });
  } catch {
    throw Error('Report download failed');
  }
  if (!response.ok)
    throw Object.assign(Error(`Report download failed (${response.status})`), {
      status: response.status,
    });
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw Error('Report download exceeds size limit');
  }
  const chunks = [];
  let size = 0;
  if (!response.body) throw Error('Report download has no body');
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw Error('Report download exceeds size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const exportColumns = [
  'ApplicationId',
  'DeviceId',
  'DeviceName',
  'UserId',
  'UserName',
  'UserPrincipalName',
  'AppVersion',
  'AppInstallState',
  'InstallState',
  'InstallStateDetail',
  'AppInstallStateDetails',
  'ErrorCode',
  'HexErrorCode',
  'LastModifiedDateTime',
];
const userColumns = [
  'ApplicationId',
  'UserId',
  'UserName',
  'UserPrincipalName',
  'InstalledCount',
  'FailedCount',
  'NotInstalledCount',
  'NotApplicableCount',
  'PendingInstallCount',
];
// Synchronous status reports count an app's rows at once. Some tenants never finish an export that has no rows.
const statusReports = {
  DeviceInstallStatusByApp: {
    url: 'https://graph.microsoft.com/v1.0/deviceManagement/reports/retrieveDeviceAppInstallationStatusReport',
    select: ['ApplicationId'],
  },
  UserInstallStatusAggregateByApp: {
    url: 'https://graph.microsoft.com/beta/deviceManagement/reports/getUserInstallStatusReport',
  },
};
export function normalizeUserStatuses(rawRows, { tenantId, appId, collectedAt }) {
  const count = (v) =>
      /^\d+$/.test(String(v ?? '')) && Number.isSafeInteger(Number(v)) ? Number(v) : null,
    found = new Map();
  for (const raw of rawRows) {
    const id =
        text(raw.UserId) ||
        text(raw.UserPrincipalName)?.toLowerCase() ||
        'unidentified:' + digest(raw),
      counts = {
        installed: count(raw.InstalledCount),
        failed: count(raw.FailedCount),
        notInstalled: count(raw.NotInstalledCount),
        notApplicable: count(raw.NotApplicableCount),
        pendingInstall: count(raw.PendingInstallCount),
      };
    const row = {
      schemaVersion: 1,
      tenantId,
      appId,
      id,
      userId: text(raw.UserId),
      userName: text(raw.UserName),
      userPrincipalName: text(raw.UserPrincipalName),
      collectedAt,
      reportedAt: null,
      freshness: 'unknown',
      counts,
      reportedDeviceCount: Object.values(counts).every((v) => v !== null)
        ? Object.values(counts).reduce((a, b) => a + b, 0)
        : null,
      installedDeviceCount: counts.installed,
      failedDeviceCount: counts.failed,
      notInstalledDeviceCount: counts.notInstalled,
      source: 'UserInstallStatusAggregateByApp',
      independent: true,
      eligibleDevices: null,
      successRate: null,
      gateEligible: false,
    };
    const prior = found.get(id);
    if (prior && (prior.conflicting || digest(prior.counts) !== digest(row.counts))) {
      row.counts = /** @type {typeof counts} */ (
        Object.fromEntries(Object.keys(counts).map((k) => [k, null]))
      );
      row.reportedDeviceCount =
        row.installedDeviceCount =
        row.failedDeviceCount =
        row.notInstalledDeviceCount =
          null;
      row.conflicting = true;
    }
    found.set(id, row);
  }
  return [...found.values()];
}
// Codes observed together with their explicit labels in DeviceInstallStatusByApp exports.
// These are report codes, not the unrelated mobileAppInstallStatusValue numeric enum.
const reportStates = { S1: 'installed', S2: 'failed', SN1: 'notApplicable' };
export function reportRow(raw) {
  const canonical = Object.fromEntries([...states].map((s) => [s.toLowerCase(), s]));
  canonical.installpending = 'pendingInstall';
  const reported = [raw.AppInstallState_loc, raw.InstallState, raw.AppInstallState]
    .map((value) =>
      String(value || '')
        .replace(/[\s_-]/g, '')
        .toLowerCase(),
    )
    .find((value) => canonical[value]);
  return {
    id: null,
    deviceId: raw.DeviceId,
    deviceName: raw.DeviceName,
    userName: raw.UserName,
    userPrincipalName: raw.UserPrincipalName,
    userId: raw.UserId,
    installState: canonical[reported] || reportStates[raw.AppInstallState] || 'unknown',
    rawReportState: raw.AppInstallState,
    installStateDetail:
      raw.AppInstallStateDetails_loc || raw.InstallStateDetail || raw.AppInstallStateDetails,
    errorCode:
      raw.ErrorCode !== '' && Number.isInteger(Number(raw.ErrorCode))
        ? Number(raw.ErrorCode)
        : null,
    lastSyncDateTime: raw.LastModifiedDateTime,
    displayVersion: raw.AppVersion,
  };
}

// A status row is an app/device/user observation, never proof of group eligibility.
export function normalizeDeviceStatus(
  raw,
  { tenantId, appId, collectedAt, requiredVersion = null, readTime = reportTime },
) {
  const rawState = text(raw.installState ?? raw.mobileAppInstallStatusValue),
    state = states.has(rawState) ? rawState : 'unknown';
  const deviceId = text(raw.deviceId),
    userId = text(raw.userId),
    subjectUserId = userId?.trim(),
    userPrincipalName = text(raw.userPrincipalName),
    subjectUser =
      (subjectUserId !== noUserId && subjectUserId) ||
      userPrincipalName?.trim().toLowerCase() ||
      subjectUserId ||
      '',
    reportedAt = readTime(raw.lastSyncDateTime);
  const errorCode = Number.isInteger(raw.errorCode) ? raw.errorCode : null;
  return {
    schemaVersion: 1,
    tenantId,
    appId,
    recordId: text(raw.id),
    deviceId,
    deviceName: text(raw.deviceName),
    userName: text(raw.userName),
    userPrincipalName,
    subjectKey: deviceId ? JSON.stringify([deviceId, subjectUser]) : 'unidentified:' + digest(raw),
    state,
    rawState,
    rawReportState: text(raw.rawReportState),
    userId,
    detail: text(raw.installStateDetail),
    errorCode,
    errorHex:
      errorCode === null
        ? null
        : '0x' + (errorCode >>> 0).toString(16).toUpperCase().padStart(8, '0'),
    reportedAt,
    collectedAt,
    reportedVersion: text(raw.displayVersion),
    installedVersion: state === 'installed' ? text(raw.displayVersion) : null,
    requiredVersion,
    assignment: 'unknown',
    applicability: state === 'notApplicable' ? 'not-applicable' : 'unknown',
    attemptedInstallation: null,
    confirmedInstallation: state === 'installed',
    source: 'DeviceInstallStatusByApp exportJobs',
  };
}

export function deduplicateDeviceStatuses(rows) {
  const found = new Map();
  for (const row of rows) {
    const old = found.get(row.subjectKey);
    if (!old) {
      found.set(row.subjectKey, { ...row });
      continue;
    }
    const a = Date.parse(old.reportedAt) || 0,
      b = Date.parse(row.reportedAt) || 0;
    if (b > a) found.set(row.subjectKey, { ...row });
    else if (
      a === b &&
      (row.state !== old.state ||
        row.reportedVersion !== old.reportedVersion ||
        row.errorCode !== old.errorCode)
    )
      found.set(row.subjectKey, {
        ...old,
        state: 'unknown',
        confirmedInstallation: false,
        installedVersion: null,
        attemptedInstallation: null,
        conflicting: true,
      });
  }
  return [...found.values()];
}

const appReportRecordKinds = [
  'deploymentTelemetry',
  'deploymentTelemetryHistory',
  versionObservationKind,
  'deploymentReportRun',
  'deploymentReportSchedule',
];

export const reportingAppLimit = z.number().int().min(1).max(500);
const defaultReportingAppLimit = 100;

export class DeviceReporting {
  constructor(
    store,
    graph,
    {
      now = store.now,
      staleAfterMs = reportEvidenceFreshnessMs,
      maxHistory = deploymentHistoryLimit,
      maxRows = 100000,
      download = downloadReport,
      sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
      maxPolls = 60,
      exportTimeoutMs = 10 * 60000,
      leaseMs = 15 * 60000,
      maxScheduledCollections = 20,
      maxScheduledApps = defaultReportingAppLimit,
    } = {},
  ) {
    this.store = store;
    this.graph = graph;
    this.now = now;
    this.staleAfterMs = staleAfterMs;
    this.maxHistory = maxHistory;
    this.reportRetention = new ReportRetention(this);
    this.maxRows = maxRows;
    this.download = download;
    this.sleep = sleep;
    this.maxPolls = maxPolls;
    this.exportTimeoutMs = exportTimeoutMs;
    this.leaseMs = leaseMs;
    this.maxScheduledCollections = maxScheduledCollections;
    this.maxScheduledApps = reportingAppLimit.parse(maxScheduledApps);
    this.collecting = new Map();
    this.mergedParts = new Map();
    this.owner = randomUUID();
  }
  assertDirectory(tenant) {
    if (
      !tenant.directoryId ||
      this.store.get('tenant', tenant.id)?.directoryId !== tenant.directoryId
    )
      fail(
        'Customer directory changed during reporting collection; reload for the current directory',
        409,
      );
  }
  touchRun(tenant, run, patch = {}) {
    this.assertDirectory(tenant);
    if (!run) return;
    return this.store.transaction(() => {
      const current = this.store.get('deploymentReportRun', run.id, tenant.id);
      if (!current || current.status !== 'running' || current.owner !== this.owner)
        fail('Reporting collection lease changed; reload its status', 409);
      return this.store.put('deploymentReportRun', {
        ...current,
        ...patch,
        leaseUntil: this.now() + this.leaseMs,
      });
    });
  }
  // Any failure or unexpected answer returns null, and the export decides as before.
  async statusRowCount(tenant, appId, reportName) {
    const report = statusReports[reportName];
    try {
      const page = await this.graph.request(
        tenant,
        report.url,
        'POST',
        {
          filter: `(ApplicationId eq '${appId}')`,
          ...(report.select ? { select: report.select } : {}),
          top: 1,
          skip: 0,
        },
        { unguarded: 'Read-only Intune status report query' },
      );
      return Number.isSafeInteger(page.TotalRowCount) && page.TotalRowCount >= 0
        ? page.TotalRowCount
        : null;
    } catch {
      return null;
    }
  }
  async exportDevices(tenant, appId, run) {
    return this.exportReport(
      tenant,
      appId,
      'DeviceInstallStatusByApp',
      exportColumns,
      ['ApplicationId', 'DeviceId', 'AppInstallState'],
      run,
    );
  }
  async exportUsers(tenant, appId, run) {
    return this.exportReport(
      tenant,
      appId,
      'UserInstallStatusAggregateByApp',
      userColumns,
      userColumns,
      run,
    );
  }
  async exportReport(tenant, appId, reportName, columns, required, run) {
    try {
      const path = '/deviceManagement/reports/exportJobs',
        current = this.touchRun(tenant, run),
        saved = current?.exports?.[reportName];
      if (!saved && (await this.statusRowCount(tenant, appId, reportName)) === 0) {
        this.touchRun(tenant, run);
        return { rows: [], pages: 0, complete: true, error: null, emptyByStatusReport: true };
      }
      let job = saved
        ? await this.graph.request(tenant, `${path}/${encodeURIComponent(saved)}`)
        : await this.graph.request(
            tenant,
            path,
            'POST',
            {
              reportName,
              filter: `(ApplicationId eq '${appId}')`,
              select: columns,
              format: 'csv',
              localizationType: 'localizedValuesAsAdditionalColumn',
            },
            { unguarded: 'Read-only Intune report export; no deployment state is changed' },
          );
      if (!job.id || !/^[a-zA-Z0-9_-]{1,250}$/.test(job.id))
        throw Error('Graph returned an invalid report job ID');
      const jobId = job.id;
      if (run) {
        const latest = this.store.get('deploymentReportRun', run.id, tenant.id);
        this.touchRun(tenant, run, { exports: { ...latest.exports, [reportName]: jobId } });
      }
      const started = this.now();
      let waited = 0;
      for (let poll = 0; job.status !== 'completed'; poll++) {
        if (job.status === 'failed') throw Error('Intune report export failed');
        const elapsed = Math.max(this.now() - started, waited);
        if (poll >= this.maxPolls || elapsed >= this.exportTimeoutMs)
          throw Error(
            `Intune report export collection timeout: Intune has not completed the export (last status: ${['unknown', 'notStarted', 'inProgress'].includes(job.status) ? job.status : 'unknown'}). This timeout does not indicate an installation failure. Collect again to request a new export.`,
          );
        const delay = Math.min(
          3000 * 2 ** Math.min(poll, 3),
          15000,
          this.exportTimeoutMs - elapsed,
        );
        await this.sleep(delay);
        waited += delay;
        this.touchRun(tenant, run);
        job = await this.graph.request(tenant, `${path}/${encodeURIComponent(jobId)}`);
        if (job.id !== jobId) throw Error('Graph returned a different report job');
      }
      this.touchRun(tenant, run);
      const rows = [];
      for (const csv of readReportZip(await this.download(job.url))) {
        const values = parseReportCsv(csv, this.maxRows - rows.length, required);
        if (values.some((r) => r.ApplicationId.toLowerCase() !== appId.toLowerCase()))
          throw Error('Export contains data for another application');
        rows.push(...(reportName === 'DeviceInstallStatusByApp' ? values.map(reportRow) : values));
      }
      return { rows, pages: 1, complete: true, error: null, exportJobId: jobId };
    } catch (e) {
      return { rows: [], pages: 0, complete: false, error: errorInfo(e) };
    }
  }
  async collection(tenant, path) {
    const rows = [],
      seen = new Set();
    let pages = 0;
    try {
      while (path) {
        if (pages >= 1000 || seen.has(path))
          throw Error('Reporting pagination repeated or exceeded its limit');
        const url = new URL(path);
        if (
          url.origin !== 'https://graph.microsoft.com' ||
          url.pathname !== new URL([...seen][0] || path).pathname
        )
          throw Error('Reporting pagination returned an unexpected endpoint');
        seen.add(path);
        const page = await this.graph.request(tenant, path);
        if (!Array.isArray(page.value))
          throw Error('Graph returned an invalid reporting collection');
        if (rows.length + page.value.length > this.maxRows)
          throw Error('Reporting row limit exceeded');
        rows.push(...page.value);
        pages++;
        path = page['@odata.nextLink'];
      }
      return { rows, pages, complete: true, error: null };
    } catch (e) {
      return { rows, pages, complete: false, error: errorInfo(e) };
    }
  }
  assertCapacity(tenant) {
    if (
      this.store
        .scoped('deploymentReportRun', tenant.id, tenant.directoryId)
        .filter((r) => r.status === 'running' && r.leaseUntil > this.now()).length >= 2
    )
      fail('Two report collections are already running for this customer; retry shortly', 409);
    const total = this.store.db
      .prepare(
        "SELECT count(*) AS n FROM records r JOIN records t ON t.kind='tenant' AND t.id=r.tenant WHERE r.kind='deploymentReportRun' AND json_extract(r.body,'$.directoryId')=json_extract(t.body,'$.directoryId') AND json_extract(r.body,'$.status')='running' AND json_extract(r.body,'$.leaseUntil')>?",
      )
      .get(this.now()).n;
    if (total >= this.maxScheduledCollections)
      fail('Report collection capacity is currently full; retry shortly', 409);
  }
  startCollection(tenant, appId, actor) {
    uuid.parse(appId);
    this.assertDirectory(tenant);
    this.assertReportCollectable(tenant, appId);
    if (
      !this.runs(tenant.id, appId).some((r) => r.status === 'running' && r.leaseUntil > this.now())
    ) {
      this.assertCapacity(tenant);
      this.collect(tenant, appId, actor).catch(() => {});
    } // collect journals failures; the browser reads the run through detail.
    return this.detail(tenant.id, appId);
  }
  async collect(tenant, appId, actor = 'system') {
    uuid.parse(appId);
    this.assertDirectory(tenant);
    this.assertReportCollectable(tenant, appId);
    const lock = JSON.stringify([tenant.id, tenant.directoryId, appId]);
    if (this.collecting.has(lock)) return this.collecting.get(lock);
    const run = this.store.transaction(() => {
      const active = this.runs(tenant.id, appId).find((r) =>
        ['running', 'interrupted'].includes(r.status),
      );
      if (active && active.status === 'running' && active.leaseUntil > this.now())
        fail('Reporting collection is already running; wait for its lease or reload', 409);
      this.assertCapacity(tenant);
      return this.store.put('deploymentReportRun', {
        ...active,
        id: active?.id || randomUUID(),
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        appId,
        actor,
        status: 'running',
        owner: this.owner,
        exports: active?.exports || {},
        startedAt: active?.startedAt || new Date(this.now()).toISOString(),
        resumedAt: active ? new Date(this.now()).toISOString() : null,
        leaseUntil: this.now() + this.leaseMs,
      });
    });
    const work = (async () => {
      try {
        const report = await this.collectNow(tenant, appId, actor, run);
        this.finishRun(
          tenant,
          run,
          report.complete ? 'completed' : 'partial',
          report.complete
            ? null
            : report.devices.error ||
                report.users.error ||
                report.assignments?.error ||
                report.appError,
        );
        return this.detail(tenant.id, appId);
      } catch (error) {
        this.finishRun(tenant, run, 'failed', errorInfo(error));
        throw error;
      }
    })();
    this.collecting.set(lock, work);
    try {
      return await work;
    } finally {
      this.collecting.delete(lock);
    }
  }
  async collectNow(tenant, appId, actor, run) {
    const startedAt = new Date(this.now()).toISOString(),
      previous = this.store.get('deploymentTelemetry', key(tenant.id, appId), tenant.id);
    let app = null,
      appError = null;
    try {
      app = await this.graph.request(tenant, `${beta}/${appId}`);
    } catch (e) {
      appError = errorInfo(e);
    }
    let devices = { rows: [], pages: 0, complete: false, error: appError },
      users = { ...devices },
      assignments = { ...devices };
    if (app) {
      [devices, users, assignments] = await Promise.all([
        this.exportDevices(tenant, appId, run),
        this.exportUsers(tenant, appId, run),
        this.collection(
          tenant,
          `https://graph.microsoft.com/v1.0/deviceAppManagement/mobileApps/${appId}/assignments`,
        ),
      ]);
    }
    const collectedAt = new Date(this.now()).toISOString();
    const readRows = (readTime) =>
        deduplicateDeviceStatuses(
          devices.rows.map((raw) =>
            normalizeDeviceStatus(raw, {
              tenantId: tenant.id,
              appId,
              collectedAt,
              requiredVersion: text(app?.displayVersion),
              readTime,
            }),
          ),
        ),
      rows = readRows(reportTime);
    const userMap = new Map();
    for (const row of rows) {
      const id = row.userId || row.userPrincipalName?.toLowerCase();
      if (!id) continue;
      if (!userMap.has(id))
        userMap.set(id, {
          id,
          userName: row.userName,
          userPrincipalName: row.userPrincipalName,
          rows: [],
        });
      userMap.get(id).rows.push(row);
    }
    const derivedUsers = {
      complete: devices.complete,
      error: devices.error,
      pages: devices.pages,
      scope: 'Derived from device-report user/device pairs; not an independent user report',
    };
    for (const [id, value] of userMap) {
      const summary = summarizeDeviceStatuses(value.rows);
      userMap.set(id, {
        id,
        userName: value.userName,
        userPrincipalName: value.userPrincipalName,
        collectedAt,
        reportedAt: null,
        installedDeviceCount: summary.counts.installed,
        failedDeviceCount: summary.counts.failed,
        notInstalledDeviceCount: summary.counts.notInstalled,
        counts: summary.counts,
        observedDevices: summary.observedDevices,
      });
    }
    const binding = appBinding(this.store, tenant.id, appId);
    const result = {
      id: key(tenant.id, appId),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId,
      installContext: app ? liveContext(app) : binding ? bindingContext(binding) : 'unknown',
      contextSource: app ? 'observed' : binding ? 'binding' : 'unknown',
      sequence: (previous?.sequence || 0) + 1,
      schemaVersion: 1,
      source: reportingSource,
      startedAt,
      collectedAt,
      // Reports without this mark hold device times that were read in the time zone of the server.
      reportTimes: 'utc',
      name:
        text(app?.displayName) ||
        (previous?.directoryId === tenant.directoryId ? previous.name : null) ||
        appId,
      requiredVersion: text(app?.displayVersion),
      origin: binding?.buildId ? 'Packaged here' : binding ? 'Linked existing app' : 'Intune',
      recipeId: binding?.recipeId || null,
      appStatus: app ? 'available' : appError?.status === 404 ? 'missing' : 'unavailable',
      appType:
        app?.['@odata.type'] ||
        (previous?.directoryId === tenant.directoryId ? previous.appType : undefined),
      appError,
      complete: !!app && devices.complete && users.complete && assignments.complete,
      devices: { ...devices, rows },
      users: {
        ...users,
        rows: normalizeUserStatuses(users.rows, { tenantId: tenant.id, appId, collectedAt }),
        scope:
          'Independent UserInstallStatusAggregateByApp export; counts describe each reported user, not a distinct customer device population. This export has no reporting timestamp.',
        independent: true,
      },
      derivedUsers: { ...derivedUsers, rows: [...userMap.values()] },
      assignments: {
        ...assignments,
        rows: assignments.rows.map((a) => ({
          id: text(a.id),
          intent: text(a.intent),
          target: a.target || {},
        })),
      },
      membership: {
        resolved: false,
        eligibleDevices: null,
        collectedAt: null,
        uncertainty: [
          'Group membership was not queried',
          'Dynamic and nested group membership and assignment filters are not evaluated',
        ],
      },
    };
    this.touchRun(tenant, run);
    this.store.transaction(() => {
      if (this.store.get('tenant', tenant.id)?.directoryId !== tenant.directoryId)
        fail(
          'Customer directory changed during reporting collection; collect again for the current directory',
          409,
        );
      this.store.put('deploymentTelemetry', {
        ...result,
        ...(readsEarlierTimes(this.store, tenant.id, appId)
          ? { earlierDeviceRows: readRows(earlierReportTime) }
          : {}),
      });
      const snapshot = this.store.put('deploymentTelemetryHistory', {
          ...result,
          id: run?.id || randomUUID(),
        }),
        history = this.history(tenant.id, appId, { full: false });
      seedVersionObservations(
        this.store,
        history.filter((row) => row.id !== snapshot.id),
        previous?.directoryId === tenant.directoryId ? [previous] : [],
        this.maxHistory,
      );
      rememberVersionObservation(this.store, snapshot);
      for (const expired of history.slice(this.maxHistory))
        this.store.remove('deploymentTelemetryHistory', expired.id);
    });
    // The next page does not have to wait for this.
    this.store.reportIndexRow(result.id, tenant.id);
    this.store.audit(actor, tenant.id, 'deployment.reporting.collected', {
      appId,
      complete: result.complete,
      devices: rows.length,
      users: userMap.size,
      appStatus: result.appStatus,
    });
    return this.detail(tenant.id, appId);
  }
  currentDirectory(record, tenantId, context = undefined) {
    return (
      !!record?.directoryId &&
      record.directoryId === reportingTenant(this.store, tenantId, context)?.directoryId
    );
  }
  reportRecords(kind, tenant, appId) {
    if (kind === 'deploymentTelemetryHistory')
      return this.history(tenant.id, appId, { full: false });
    if (kind === versionObservationKind)
      return this.store
        .all(kind, tenant.id)
        .filter((row) => row.directoryId === tenant.directoryId && row.appId === appId);
    return this.store.scoped(kind, tenant.id, tenant.directoryId, appId);
  }
  reportCollectionBlocker(tenant, appId) {
    const removal = this.store.get('appRemoval', tenant.id + ':' + appId, tenant.id);
    if (removal?.status === 'pending' && appRemovalInDirectory(tenant, removal))
      return 'Intune deletion is pending for this app. Retry after the deletion is resolved.';
    if (reportAbsenceConfirmed(this.reportRetention.marker(tenant, appId)))
      return 'This app has been removed from Intune.';
    return null;
  }
  assertReportCollectable(tenant, appId) {
    const reason = this.reportCollectionBlocker(tenant, appId);
    if (reason) fail(reason, 409);
  }
  reportRemovalBlockers(
    tenant,
    appId,
    runs = this.reportRecords('deploymentReportRun', tenant, appId),
  ) {
    const active =
      this.collecting.has(JSON.stringify([tenant.id, tenant.directoryId, appId])) ||
      runs.some((run) => run.status === 'running' && run.leaseUntil > this.now());
    const reasons = active ? ['collection'] : [];
    for (const kind of ['rollout', 'versionTransition'])
      if (
        this.store
          .all(kind, tenant.id)
          .some(
            (r) =>
              [r.appId, r.sourceAppId, r.targetAppId].includes(appId) &&
              ['active', 'paused'].includes(r.status),
          )
      )
        reasons.push(kind === 'rollout' ? 'rollout' : 'version-transition');
    return reasons;
  }
  reportRemovalReasons(tenant, appId, runs = undefined) {
    const blockers = this.reportRemovalBlockers(tenant, appId, runs);
    return [
      ...(blockers.includes('collection')
        ? ['Wait for the current report collection to finish.']
        : []),
      ...blockers
        .filter((blocker) => blocker !== 'collection')
        .map(() => 'Finish or cancel the rollout using this report before deleting its evidence.'),
    ];
  }
  reportRetentionDisplay(tenant, appId, marker, removedFromIntune = undefined) {
    if (!marker || (removedFromIntune === false && reportAbsenceConfirmed(marker))) return null;
    if (marker.purgedAt)
      return {
        assignmentDisposition: /** @type {const} */ ('removed-from-intune'),
        reportCollectionPaused: reportAbsenceConfirmed(marker),
        reportRemovedAt: marker.purgedAt,
      };
    const expires = Date.parse(marker.goneAt) + reportRetentionGraceMs,
      now = this.now();
    const blocker =
      now >= expires ? this.reportRetention.deferral(tenant, appId, marker, now) : undefined;
    return {
      assignmentDisposition: /** @type {const} */ ('removed-from-intune'),
      reportCollectionPaused: reportAbsenceConfirmed(marker),
      ...(blocker
        ? { reportRetentionBlocker: blocker }
        : { reportKeptUntil: new Date(expires).toISOString() }),
    };
  }
  deletionPreview(tenant, appId) {
    uuid.parse(appId);
    this.assertDirectory(tenant);
    const records = appReportRecordKinds.flatMap((kind) =>
      this.reportRecords(kind, tenant, appId).map((record) => ({ kind, record })),
    );
    const reasons = this.reportRemovalReasons(
      tenant,
      appId,
      records.filter((entry) => entry.kind === 'deploymentReportRun').map((entry) => entry.record),
    );
    const summary = records.find((x) => x.kind === 'deploymentTelemetry')?.record;
    return {
      appId,
      name: summary?.name || appId,
      records: records.length,
      collections: records.filter((x) => x.kind === 'deploymentTelemetryHistory').length,
      scheduleEnabled: records.some(
        (x) => x.kind === 'deploymentReportSchedule' && x.record.enabled,
      ),
      reasons,
      revision: digest({
        directoryId: tenant.directoryId,
        records: records.map(({ kind, record }) => ({
          kind,
          id: record.id,
          updatedAt: record.updatedAt,
        })),
        reasons,
      }),
    };
  }
  // Both automatic and manual removal use the same directory-scoped delete.
  removeReportData(tenant, appId) {
    const recordIds = this.store.db.prepare(
      `SELECT id FROM records WHERE kind=? AND tenant=?
         AND json_extract(body,'$.directoryId')=? AND json_extract(body,'$.appId')=?`,
    );
    const historyIds = this.store.db.prepare(
      'SELECT id FROM report_history WHERE tenant=? AND directory=? AND app=?',
    );
    let removed = 0;
    for (const kind of [...appReportRecordKinds, 'deploymentReportOptOut', 'updateHealthWaiting']) {
      const scope = [tenant.id, tenant.directoryId, appId];
      const rows =
        kind === 'deploymentTelemetryHistory'
          ? historyIds.all(...scope)
          : recordIds.all(kind, ...scope);
      for (const { id } of rows) {
        this.store.remove(kind, String(id));
        removed++;
      }
    }
    return removed;
  }
  remove(tenant, appId, input, actor) {
    const data = z
      .object({ revision: z.string(), expectedDirectoryId: z.string(), confirmAppId: uuid })
      .strict()
      .parse(input);
    return this.store.transaction(() => {
      if (data.expectedDirectoryId !== tenant.directoryId || data.confirmAppId !== appId)
        fail('Customer or application changed. Reload the report removal preview.', 409);
      const preview = this.deletionPreview(tenant, appId);
      if (preview.revision !== data.revision)
        fail('Report changed. Reload the removal preview.', 409);
      if (preview.reasons.length) fail(preview.reasons.join(' '), 409);
      this.removeReportData(tenant, appId);
      this.store.put('deploymentReportOptOut', {
        id: key(tenant.id, appId),
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        appId,
        optedOut: true,
      });
      this.store.audit(actor, tenant.id, 'deployment.reporting.deleted', {
        appId,
        records: preview.records,
        scheduleRemoved: preview.scheduleEnabled,
      });
      return { deleted: true, appId, records: preview.records };
    });
  }
  runs(tenantId, appId, context = undefined) {
    return this.store
      .scoped(
        'deploymentReportRun',
        tenantId,
        reportingTenant(this.store, tenantId, context)?.directoryId || '',
        appId,
      )
      .map((r) =>
        r.status === 'running' && r.leaseUntil <= this.now()
          ? {
              ...r,
              status: 'interrupted',
              error: {
                message:
                  'Report collection was interrupted. This is not an installation failure; collect again to resume.',
              },
            }
          : r,
      )
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
  scheduleStatus(tenantId, appId, context = undefined) {
    const row = this.store.get('deploymentReportSchedule', key(tenantId, appId), tenantId);
    return this.currentDirectory(row, tenantId, context)
      ? row
      : {
          enabled: false,
          intervalHours: 24,
          nextRunAt: null,
          failureCount: 0,
          optedOut: this.currentDirectory(
            this.store.get('deploymentReportOptOut', key(tenantId, appId), tenantId),
            tenantId,
            context,
          ),
        };
  }
  async saveSchedule(tenant, appId, input, actor) {
    uuid.parse(appId);
    const data = reportingScheduleSchema.parse(input);
    this.assertDirectory(tenant);
    if (data.expectedDirectoryId !== tenant.directoryId)
      fail('Customer directory changed. Reload before scheduling reports', 409);
    if (data.enabled) {
      await this.graph.request(tenant, `${beta}/${appId}`);
      this.assertDirectory(tenant);
      const policy = this.store.get('statusAutomation', tenant.id, tenant.id);
      const configured = reportingAppLimit.safeParse(policy?.maxApps);
      const limit =
        policy?.directoryId === tenant.directoryId && configured.success
          ? configured.data
          : this.maxScheduledApps;
      if (
        this.store
          .all('deploymentReportSchedule', tenant.id)
          .filter(
            (r) =>
              r.enabled && !r.automatic && r.appId !== appId && this.currentDirectory(r, tenant.id),
          ).length >= limit
      )
        fail(`A customer can schedule up to ${limit} app reports`, 409);
    }
    const previous = this.scheduleStatus(tenant.id, appId),
      row = this.store.put('deploymentReportSchedule', {
        ...previous,
        id: key(tenant.id, appId),
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        appId,
        automatic: false,
        optedOut: false,
        enabled: data.enabled,
        intervalHours: data.intervalHours,
        nextRunAt: data.enabled
          ? new Date(this.now() + data.intervalHours * 3600000).toISOString()
          : null,
        changedBy: actor,
      });
    if (data.enabled) this.store.remove('deploymentReportOptOut', key(tenant.id, appId));
    this.store.audit(actor, tenant.id, 'deployment.reporting.schedule.saved', {
      appId,
      enabled: data.enabled,
      intervalHours: data.intervalHours,
    });
    return row;
  }
  finishRun(tenant, run, status, error) {
    const current = this.store.get('deploymentReportRun', run.id, tenant.id);
    if (!current || current.owner !== this.owner || current.status !== 'running') return;
    this.store.put('deploymentReportRun', {
      ...current,
      status,
      error,
      finishedAt: new Date(this.now()).toISOString(),
      leaseUntil: 0,
    });
    if (this.currentDirectory(run, tenant.id)) {
      const config = this.scheduleStatus(tenant.id, run.appId);
      if (config.id) {
        const failureCount = status === 'completed' ? 0 : (config.failureCount || 0) + 1,
          delay = failureCount
            ? Math.min(config.intervalHours * 3600000, 300000 * 2 ** Math.min(failureCount - 1, 8))
            : config.intervalHours * 3600000;
        this.store.put('deploymentReportSchedule', {
          ...config,
          lastRunId: run.id,
          lastRunAt: new Date(this.now()).toISOString(),
          lastStatus: status,
          lastError: error,
          failureCount,
          nextRunAt: config.enabled ? new Date(this.now() + delay).toISOString() : null,
        });
      }
    }
    for (const old of this.runs(tenant.id, run.appId)
      .filter((r) => r.status !== 'running')
      .slice(this.maxHistory))
      this.store.remove('deploymentReportRun', old.id);
  }
  recover() {
    for (const tenant of this.store.all('tenant'))
      this.store.transaction(() => {
        for (const run of this.store
          .scoped('deploymentReportRun', tenant.id, tenant.directoryId || '')
          .filter((r) => r.status === 'running' && r.owner !== this.owner)) {
          this.store.put('deploymentReportRun', {
            ...run,
            status: 'interrupted',
            leaseUntil: 0,
            finishedAt: new Date(this.now()).toISOString(),
            error: {
              message:
                'Service restarted during report collection. This is not an installation failure; the next collection resumes its saved exports.',
            },
          });
          const config = this.scheduleStatus(tenant.id, run.appId);
          if (config.id && config.enabled)
            this.store.put('deploymentReportSchedule', {
              ...config,
              nextRunAt: new Date(this.now()).toISOString(),
            });
        }
      });
  }
  schedule() {
    try {
      this.reportRetention.tick();
    } catch (error) {
      this.reportRetention.auditError(error);
    }
    const queues = [],
      active = new Map();
    let running = 0;
    for (const tenant of this.store.all('tenant')) {
      if (!tenant.directoryId || tenant.connectionStatus === 'disconnected') continue;
      const runs = this.store
        .scoped('deploymentReportRun', tenant.id, tenant.directoryId)
        .filter((r) => r.status === 'running' && r.leaseUntil > this.now());
      active.set(tenant.id, runs.length);
      running += runs.length;
      const rows = this.store
        .scoped('deploymentReportSchedule', tenant.id, tenant.directoryId)
        .filter(
          (r) =>
            r.enabled &&
            (!r.nextRunAt || Date.parse(r.nextRunAt) <= this.now()) &&
            !runs.some((run) => run.appId === r.appId) &&
            !this.reportCollectionBlocker(tenant, r.appId),
        )
        .sort((a, b) => String(a.nextRunAt || '').localeCompare(String(b.nextRunAt || '')));
      if (rows.length) queues.push({ tenant, rows });
    }
    const index = queues.findIndex((q) => q.tenant.id === this.scheduleCursor),
      ordered = index < 0 ? queues : [...queues.slice(index + 1), ...queues.slice(0, index + 1)];
    for (let round = 0; round < 2; round++)
      for (const { tenant, rows } of ordered) {
        if (running >= this.maxScheduledCollections) return;
        if (!rows.length || active.get(tenant.id) >= 2) continue;
        const config = rows.shift();
        active.set(tenant.id, active.get(tenant.id) + 1);
        running++;
        this.scheduleCursor = tenant.id;
        this.collect(tenant, config.appId, 'scheduler').catch(() => {});
      }
  }
  history(tenantId, appId, { full = true } = {}) {
    return this.store
      .reportHistory(tenantId, this.store.get('tenant', tenantId)?.directoryId || '', appId, {
        full,
      })
      .sort(
        (a, b) =>
          (b.sequence || 0) - (a.sequence || 0) || b.collectedAt.localeCompare(a.collectedAt),
      );
  }
  collectionFacts(record) {
    const errors = [
      record.appError,
      record.devices.error,
      record.users.error,
      record.assignments?.error,
    ].filter(Boolean);
    return {
      collectionTimedOut:
        errors.length > 0 &&
        errors.every((e) =>
          /Intune report export.*(?:timeout|did not complete before the collection timeout)/.test(
            e.message,
          ),
        ),
      collectionFreshness:
        this.now() - Date.parse(record.collectedAt) > this.staleAfterMs ? 'stale' : 'fresh',
    };
  }
  /** @param {any} stored */
  decorate(stored) {
    const { earlierDeviceRows, ...record } = stored;
    const now = this.now();
    const rows = record.devices.rows.map((r) => fresh(r, now, this.staleAfterMs));
    const skipped =
      record.devices.complete === true
        ? devicesWithoutSignedInUser(rows, record.installContext)
        : null;
    if (skipped?.size)
      for (const row of rows) if (skipped.has(row.deviceId)) row.noSignedInUser = true;
    return {
      ...record,
      ...this.collectionFacts(record),
      devices: { ...record.devices, rows },
      summary: {
        ...summarizeDeviceStatuses(rows, {
          available: record.devices.complete || record.devices.pages > 0,
          complete: record.devices.complete,
        }),
        noSignedInUserDevices: skipped?.size ?? 0,
      },
    };
  }
  outcomes(tenantId, appId, decorated, context = undefined) {
    const record =
      decorated || this.store.get('deploymentTelemetry', key(tenantId, appId), tenantId);
    if (!this.currentDirectory(record, tenantId, context)) return [];
    return reportDeviceOutcomes(record);
  }
  latestReport(tenant, appId) {
    const record = this.store.get('deploymentTelemetry', key(tenant.id, appId), tenant.id);
    return this.currentDirectory(record, tenant.id, { tenantId: tenant.id, tenant })
      ? record
      : null;
  }
  detail(tenantId, appId, query = {}, inactiveApps = undefined) {
    const directoryContext = { tenantId, tenant: this.store.get('tenant', tenantId) };
    const schedule = this.scheduleStatus(tenantId, appId, directoryContext),
      runs = this.runs(tenantId, appId, directoryContext).map(({ owner, exports, ...run }) => run);
    const tenant = directoryContext.tenant,
      now = this.now();
    const marker = tenant?.directoryId ? this.reportRetention.marker(tenant, appId) : null;
    const record = this.store.get('deploymentTelemetry', key(tenantId, appId), tenantId);
    const hasRecord = this.currentDirectory(record, tenantId, directoryContext);
    let versionFacts = null,
      retained,
      resolvedInactive = inactiveApps;
    if (inactiveApps === undefined && tenant?.directoryId) {
      const publications = this.store.all('publication', tenantId);
      const recipes = new Map(this.store.all('recipe', tenantId).map((row) => [row.id, row]));
      const observed = storedAssignmentStatus(this.store, tenant, now, { publications });
      const lineVersions = reportingLineVersions(this.store, tenant, now, {
        publications,
        observed,
        recipes,
      });
      const info = lineVersions(appId, hasRecord ? record : undefined);
      retained = this.reportRetentionDisplay(tenant, appId, marker, info.removedFromIntune);
      if (!retained && hasRecord)
        resolvedInactive = inactiveReportingApps(
          this.store,
          tenant,
          now,
          publications,
          observed,
          recipes,
        );
      versionFacts = {
        recipeId: (hasRecord && record.recipeId) || info.recipeId,
        deploymentPurpose: info.deploymentPurpose,
        versionStatus: info.versionStatus,
        isCurrent: info.isCurrent,
        removedFromIntune: info.removedFromIntune,
        supersededBy: info.supersededBy,
        lineCurrent: info.lineCurrent,
      };
    } else retained = this.reportRetentionDisplay(tenant, appId, marker);
    if (!hasRecord)
      return {
        appId,
        collectedAt: null,
        source: reportingSource,
        history: [],
        schedule,
        runs,
        ...retained,
        ...versionFacts,
        devices: { rows: [], complete: false },
        users: { rows: [], complete: false },
        summary: {
          ...summarizeDeviceStatuses([], { available: false, complete: false }),
          noSignedInUserDevices: 0,
        },
        membership: { resolved: false, eligibleDevices: null },
      };
    const result = this.decorate(record),
      needle = String(query.q || '').toLowerCase();
    if (retained) Object.assign(result, retained);
    else {
      const assignmentDisposition = (
        resolvedInactive ?? inactiveReportingApps(this.store, directoryContext.tenant, now)
      ).get(appId);
      if (assignmentDisposition) result.assignmentDisposition = assignmentDisposition;
    }
    if (versionFacts) Object.assign(result, versionFacts);
    const columns = reportColumns(record),
      parts = deviceParts([columns]),
      verdicts = deviceVerdicts([columns]);
    result.figures = result.summary.available ? deviceFigures(parts) : null;
    result.failureReasons = failureReasons(parts);
    // The list behind a figure or a reason shows exactly the devices that it counts.
    for (const row of result.devices.rows)
      if (verdicts.has(row.deviceId)) Object.assign(row, countedAs(verdicts.get(row.deviceId)));
    result.devices.rows = result.devices.rows.filter(
      (r) =>
        (!query.state || r.state === query.state) &&
        (!query.freshness || r.freshness === query.freshness) &&
        (!needle ||
          [r.deviceId, r.deviceName, r.userName, r.userPrincipalName, r.errorCode, r.errorHex].some(
            (v) =>
              String(v || '')
                .toLowerCase()
                .includes(needle),
          )),
    );
    result.schedule = schedule;
    result.runs = runs;
    result.history = this.history(tenantId, appId, { full: false }).map((h) =>
      historyListEntry(h, now, this.staleAfterMs),
    );
    return result;
  }
  /** The installations of each application: its current Install and Update deployments together,
   * every device once. Overview, the application pages and App reports all show these figures.
   * They hang on the first deployment, since two profiles can share one. */
  applications(tenant, reports, { versionFor, currentLines }, reasons) {
    const applications = new Map(),
      result = new Map(),
      add = (id, report, updatesOnly, createdAt = '') => {
        if (!applications.has(id)) applications.set(id, new Map());
        applications.get(id).set(report.appId, { report, updatesOnly, createdAt });
      };
    for (const report of reports) {
      const lines = currentLines.get(report.appId);
      for (const { recipeId, updatesOnly, createdAt } of lines || [])
        add(recipeId, report, updatesOnly, createdAt);
      if (lines) continue;
      // Without a line in any profile, the app counts for itself.
      const { isCurrent, deploymentPurpose } = versionFor(report.appId, report);
      if (isCurrent) add(report.appId, report, deploymentPurpose === 'update');
    }
    const merged = this.mergedReports(tenant);
    for (const [id, deployments] of applications) {
      const rows = [...deployments.values()]
          .sort(
            (a, b) =>
              Number(a.updatesOnly) - Number(b.updatesOnly) ||
              String(b.createdAt).localeCompare(String(a.createdAt)),
          )
          .map(({ report }) => report),
        read = rows.filter((report) => report.summary.available),
        parts = read.length === 1 ? read[0].parts : merged.parts(id, read),
        lead = rows[0].appId;
      result.set(lead, [
        ...(result.get(lead) || []),
        {
          id,
          appIds: rows.map((report) => report.appId),
          collectedAt: (read.length ? read : rows).map((report) => report.collectedAt).sort()[0],
          // Without a readable report there is no figure, and nothing that a total could count.
          figures: read.length ? deviceFigures(parts) : null,
          ...(reasons ? { reasons: failureReasons(parts) } : {}),
        },
      ]);
    }
    merged.keep(applications);
    return result;
  }
  /** Merging the devices of several deployments reads all of them, so the result stays in memory
   * for each customer as long as the same reports are behind it. */
  mergedReports({ id: tenantId }) {
    if (!this.mergedParts.has(tenantId))
      for (const id of this.mergedParts.keys())
        if (!this.store.get('tenant', id)) this.mergedParts.delete(id);
    const kept = this.mergedParts.get(tenantId) || new Map();
    this.mergedParts.set(tenantId, kept);
    return {
      parts: (id, reports) => {
        const from = reports.map(({ fingerprint }) => fingerprint).join();
        if (kept.get(id)?.from === from) return kept.get(id).parts;
        const columns = reports.map((report) => this.store.reportColumns(report.id, tenantId)),
          parts = deviceParts(columns.filter((read) => read !== null));
        // Another process can have replaced a report since its overview was read. Then these
        // figures belong to no known report, and the next reader merges again.
        if (columns.every((read, n) => read && columnsFingerprint(read) === reports[n].fingerprint))
          kept.set(id, { from, parts });
        else kept.delete(id);
        return parts;
      },
      keep: (applications) => {
        for (const id of kept.keys()) if (!applications.has(id)) kept.delete(id);
      },
    };
  }
  /** `brief` leaves out reasons and retention, which only the reports page shows. The caller
   * can hand over what it has already read, and leave out the figures of the applications.
   * @param {string} tenantId
   * @param {{brief?: boolean, applications?: boolean, publications?: any[], recipes?: any[], observed?: any}} [options] */
  dashboard(
    tenantId,
    {
      brief = false,
      applications: withApplications = true,
      publications = undefined,
      recipes: recipeRows = undefined,
      observed = undefined,
    } = {},
    context = undefined,
  ) {
    // No await or writer occurs in this synchronous assessment, so every helper sees this tenant.
    const directoryContext = { tenantId, tenant: reportingTenant(this.store, tenantId, context) };
    const tenant = directoryContext.tenant,
      now = this.now();
    // Lists read the stored overview of each report, never its device rows.
    const telemetryRows = this.store.reportOverviews(tenantId, tenant?.directoryId);
    let inactive = null,
      gone = null,
      lineVersions = null,
      applications = null;
    const knownNames = new Map();
    if ((!brief || withApplications) && tenant?.directoryId) {
      publications ??= this.store.all('publication', tenantId);
      observed ??= storedAssignmentStatus(this.store, tenant, now, { publications });
      const recipes = new Map(
        (recipeRows ?? this.store.all('recipe', tenantId)).map((row) => [row.id, row]),
      );
      gone = storedReportAbsences(this.store, tenant);
      const lines = classifyDeploymentVersions(this.store, tenant, now, {
        publications,
        observed,
        recipes,
        telemetry: telemetryRows,
        reportAbsences: gone,
      });
      lineVersions = lines.versionFor;
      applications = this.applications(tenant, telemetryRows, lines, !brief);
      if (!brief) {
        inactive = inactiveReportingApps(this.store, tenant, now, publications, observed, recipes);
        for (const row of telemetryRows) if (row.name) knownNames.set(row.appId, row.name);
        for (const pub of publications) {
          if (!pub.appId || knownNames.has(pub.appId)) continue;
          if (!publicationInDirectory(tenant, pub)) continue;
          const name = pub.displayName || pub.name || recipes.get(pub.recipeId)?.name;
          if (name) knownNames.set(pub.appId, pub.version ? `${name} ${pub.version}` : name);
        }
      }
    }
    return {
      source: reportingSource,
      ...(!brief && tenant?.directoryId
        ? {
            retentionHold:
              storedRetentionContext(this.store, tenant, now).invisibleProfiles.length > 0,
          }
        : {}),
      schedules: this.store
        .all('deploymentReportSchedule', tenantId)
        .filter((r) => this.currentDirectory(r, tenantId, directoryContext))
        .map((r) => {
          const versionInfo = lineVersions ? lineVersions(r.appId) : null;
          const resolvedName = knownNames.get(r.appId);
          return {
            ...r,
            ...(resolvedName && !r.name ? { name: resolvedName } : {}),
            ...this.reportRetentionDisplay(
              tenant,
              r.appId,
              gone?.get(r.appId),
              versionInfo?.removedFromIntune,
            ),
            ...(versionInfo
              ? {
                  versionStatus: versionInfo.versionStatus,
                  isCurrent: versionInfo.isCurrent,
                  removedFromIntune: versionInfo.removedFromIntune,
                  supersededBy: versionInfo.supersededBy,
                }
              : {}),
          };
        }),
      apps: telemetryRows
        .map((record) => {
          const r = {
            ...record,
            ...this.collectionFacts(record),
            summary: agedSummary(record, now, this.staleAfterMs),
          };
          const assignmentDisposition = inactive?.get(r.appId);
          const versionInfo = lineVersions ? lineVersions(r.appId, record) : null;
          return {
            appId: r.appId,
            name: r.name,
            installContext: r.installContext || 'unknown',
            contextSource: r.contextSource || 'unknown',
            origin: r.origin,
            collectedAt: r.collectedAt,
            collectionFreshness: r.collectionFreshness,
            ...(this.reportRetentionDisplay(
              tenant,
              r.appId,
              gone?.get(r.appId),
              versionInfo?.removedFromIntune,
            ) || (assignmentDisposition ? { assignmentDisposition } : {})),
            ...(versionInfo
              ? {
                  requiredVersion: r.requiredVersion || versionInfo.requiredVersion,
                  recipeId: r.recipeId || versionInfo.recipeId,
                  deploymentPurpose: versionInfo.deploymentPurpose,
                  versionStatus: versionInfo.versionStatus,
                  isCurrent: versionInfo.isCurrent,
                  removedFromIntune: versionInfo.removedFromIntune,
                  supersededBy: versionInfo.supersededBy,
                  lineCurrent: versionInfo.lineCurrent,
                }
              : {}),
            collectionTimedOut: r.collectionTimedOut,
            complete: r.complete,
            appStatus: r.appStatus,
            summary: r.summary,
            userConflicts: r.users.conflicts,
            figures: r.summary.available ? deviceFigures(r.parts) : null,
            ...(applications?.has(r.appId) ? { applications: applications.get(r.appId) } : {}),
            latestRunStatus: this.runs(tenantId, r.appId, directoryContext)[0]?.status || null,
            schedule: this.scheduleStatus(tenantId, r.appId, directoryContext),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
      limitation:
        'Each app counts distinct reporting devices independently. Counts across apps cannot be added to obtain a customer device total.',
    };
  }
  device(tenantId, appId, deviceId) {
    const snapshots = this.history(tenantId, appId).map((h) => ({
      collectedAt: h.collectedAt,
      complete: h.devices.complete,
      appStatus: h.appStatus,
      rows: h.devices.rows
        .filter((r) => r.deviceId === deviceId)
        .map((r) => fresh(r, this.now(), this.staleAfterMs)),
    }));
    if (!snapshots.some((s) => s.rows.length))
      fail('Device observation not found in this customer', 404);
    return {
      tenantId,
      appId,
      deviceId,
      source: reportingSource,
      snapshots,
      limitation:
        'A missing row in a later collection means not reported; it does not prove deletion, uninstall or successful installation.',
    };
  }
  user(tenantId, appId, userId) {
    const snapshots = this.history(tenantId, appId).map((h) => ({
      collectedAt: h.collectedAt,
      complete: !!h.users.independent && h.users.complete,
      rows: h.users.independent ? h.users.rows.filter((r) => r.id === userId) : [],
    }));
    if (!snapshots.some((s) => s.rows.length))
      fail('Independent user observation not found in this customer', 404);
    return {
      tenantId,
      appId,
      userId,
      snapshots,
      limitation:
        'Independent user aggregates do not identify distinct devices or report observation timestamps. Absence in a later export is not proof of uninstall or success.',
    };
  }
}

export function registerDeviceReporting(scoped, { deviceReporting }) {
  scoped.get('/reporting', (req, res) => res.json(deviceReporting.dashboard(req.tenant.id)));
  scoped.get('/deployments/:appId/reporting/deletion', (req, res) =>
    res.json(deviceReporting.deletionPreview(req.tenant, uuid.parse(req.params.appId))),
  );
  scoped.delete('/deployments/:appId/reporting', (req, res) =>
    res.json(
      deviceReporting.remove(req.tenant, uuid.parse(req.params.appId), req.body, req.user.id),
    ),
  );
  scoped.get('/deployments/:appId/reporting', (req, res) =>
    res.json(deviceReporting.detail(req.tenant.id, uuid.parse(req.params.appId), req.query)),
  );
  scoped.post('/deployments/:appId/reporting/collect', async (req, res) => {
    if (
      req.body?.expectedDirectoryId !== undefined &&
      req.body.expectedDirectoryId !== req.tenant.directoryId
    )
      fail('Customer directory changed. Reload the page before collecting from Intune.', 409);
    return req.query.background === '1'
      ? res
          .status(202)
          .json(
            deviceReporting.startCollection(req.tenant, uuid.parse(req.params.appId), req.user.id),
          )
      : res.json(
          await deviceReporting.collect(req.tenant, uuid.parse(req.params.appId), req.user.id),
        );
  });
  scoped.put('/deployments/:appId/reporting/schedule', async (req, res) =>
    res.json(
      await deviceReporting.saveSchedule(
        req.tenant,
        uuid.parse(req.params.appId),
        req.body,
        req.user.id,
      ),
    ),
  );
  scoped.get('/deployments/:appId/reporting/devices/:deviceId', (req, res) =>
    res.json(
      deviceReporting.device(req.tenant.id, uuid.parse(req.params.appId), req.params.deviceId),
    ),
  );
  scoped.get('/deployments/:appId/reporting/users/:userId', (req, res) =>
    res.json(deviceReporting.user(req.tenant.id, uuid.parse(req.params.appId), req.params.userId)),
  );
}
