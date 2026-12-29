import { crc32, deflateRawSync } from 'node:zlib';
export const reportingAppId = 'eeeeeeee-1111-4222-8333-444444444444';
export const reportingDeviceId = 'dddddddd-1111-4222-8333-444444444444';
export function reportingZip(csv, name = 'DeviceInstallStatusByApp.csv') {
  const bytes = Buffer.from(csv),
    packed = deflateRawSync(bytes),
    filename = Buffer.from(name),
    local = Buffer.alloc(30),
    central = Buffer.alloc(46),
    end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(bytes), 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(bytes.length, 22);
  local.writeUInt16LE(filename.length, 26);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc32(bytes), 16);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(bytes.length, 24);
  central.writeUInt16LE(filename.length, 28);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12);
  end.writeUInt32LE(local.length + filename.length + packed.length, 16);
  return Buffer.concat([local, filename, packed, central, filename, end]);
}
export function reportingCsv(rows) {
  const columns = [
    'ApplicationId',
    'DeviceId',
    'DeviceName',
    'UserId',
    'UserName',
    'UserPrincipalName',
    'AppVersion',
    'AppInstallState',
    'AppInstallState_loc',
    'InstallState',
    'InstallStateDetail',
    'AppInstallStateDetails_loc',
    'ErrorCode',
    'LastModifiedDateTime',
  ];
  return [columns, ...rows.map((r) => columns.map((c) => r[c] ?? ''))]
    .map((row) => row.map((v) => '"' + String(v).replaceAll('"', '""') + '"').join(','))
    .join('\r\n');
}
export function userReportingCsv(rows) {
  const columns = [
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
  return [columns, ...rows.map((r) => columns.map((c) => r[c] ?? ''))]
    .map((row) => row.map((v) => '"' + String(v).replaceAll('"', '""') + '"').join(','))
    .join('\r\n');
}
export function deviceReportingFixture({ now = new Date().toISOString() } = {}) {
  const fixture = {
    calls: [],
    rows: [
      {
        ApplicationId: reportingAppId,
        DeviceId: reportingDeviceId,
        DeviceName: 'Pilot <script>alert(1)</script>',
        UserId: 'user-1',
        UserName: 'Operator',
        UserPrincipalName: 'operator@example.test',
        AppVersion: '2.0',
        AppInstallState: '1',
        InstallState: 'Installed',
        LastModifiedDateTime: now,
      },
      {
        ApplicationId: reportingAppId,
        DeviceId: 'device-failed',
        DeviceName: 'Needs attention',
        UserId: 'user-2',
        UserPrincipalName: 'other@example.test',
        AppVersion: '1.0',
        AppInstallState: '2',
        InstallState: 'Failed',
        InstallStateDetail: 'Detection failed',
        ErrorCode: '-2016345060',
        LastModifiedDateTime: now,
      },
    ],
    userRows: [
      {
        ApplicationId: reportingAppId,
        UserId: 'user-1',
        UserName: 'Independent user one',
        UserPrincipalName: 'operator@example.test',
        InstalledCount: 3,
        FailedCount: 0,
        NotInstalledCount: 0,
        NotApplicableCount: 1,
        PendingInstallCount: 2,
      },
      {
        ApplicationId: reportingAppId,
        UserId: 'user-2',
        UserPrincipalName: 'other@example.test',
        InstalledCount: 0,
        FailedCount: 2,
        NotInstalledCount: 1,
        NotApplicableCount: 0,
        PendingInstallCount: 0,
      },
    ],
    assignments: [
      {
        id: 'assignment-1',
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
      },
    ],
    pending: 0,
  };
  fixture.graph = {
    request: async (tenant, path, method = 'GET', body) => {
      fixture.calls.push({ tenantId: tenant.id, path, method, body });
      if (fixture.error)
        throw Object.assign(Error(fixture.error.message || 'Graph unavailable'), {
          status: fixture.error.status || 503,
        });
      if (path.endsWith('/assignments')) return { value: fixture.assignments };
      if (
        /\/reports\/(retrieveDeviceAppInstallationStatusReport|getUserInstallStatusReport)$/.test(
          path,
        )
      ) {
        const count =
          fixture.statusCounts?.[path.endsWith('getUserInstallStatusReport') ? 'user' : 'device'];
        if (count === undefined) throw Object.assign(Error('Not found'), { status: 404 });
        return { TotalRowCount: count, Schema: [{ Column: 'ApplicationId' }], Values: [] };
      }
      if (path.includes('/reports/exportJobs')) {
        if (method === 'POST') {
          fixture.exportBody = body;
          return {
            id:
              body.reportName === 'UserInstallStatusAggregateByApp'
                ? 'user_report_fixture'
                : 'report_fixture',
            status: 'notStarted',
          };
        }
        const id = path.split('/').at(-1);
        if (fixture.userError && id === 'user_report_fixture')
          throw Object.assign(Error('User report unavailable'), { status: fixture.userError });
        return fixture.pending-- > 0
          ? { id, status: 'inProgress' }
          : {
              id,
              status: 'completed',
              url: 'https://fixture.blob.core.windows.net/' + id + '.zip?sig=private-fixture',
            };
      }
      if (path.endsWith('/' + reportingAppId))
        return { id: reportingAppId, displayName: 'Reporting test app', displayVersion: '2.0' };
      throw Object.assign(Error('Not found'), { status: 404 });
    },
  };
  fixture.options = {
    sleep: async () => {},
    download: async (url) =>
      reportingZip(
        url.includes('/user_report_fixture')
          ? userReportingCsv(fixture.userRows)
          : reportingCsv(fixture.rows),
      ),
  };
  return fixture;
}
