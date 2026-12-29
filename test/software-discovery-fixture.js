export class FakeSoftwareDiscoveryGraph {
  constructor() {
    this.calls = [];
    this.failPage = false;
    this.forbidden = false;
    this.apps = [
      {
        id: 'editor-1',
        displayName: 'Example Editor (x64)',
        publisher: 'Example Inc.',
        version: '1.0',
        deviceCount: 2,
        platform: 'windows',
      },
      {
        id: 'editor-2',
        displayName: 'Example Editor (x64)',
        publisher: 'Example Inc.',
        version: '2.0',
        deviceCount: 1,
        platform: 'windows',
      },
      {
        id: 'ambiguous',
        displayName: 'Shared Name',
        publisher: '',
        version: '3.0',
        deviceCount: 3,
        platform: 'windows',
      },
      {
        id: 'unsupported',
        displayName: '<img src=x onerror=alert(1)>',
        publisher: 'Unknown',
        version: '1.0',
        deviceCount: 1,
        platform: 'iOS',
      },
      {
        id: 'custom',
        displayName: 'Custom Tool',
        publisher: 'Internal',
        version: '4.0',
        deviceCount: 1,
        platform: 'windows',
      },
    ];
    this.devices = [
      {
        id: 'device-one',
        deviceName: 'PILOT-01',
        operatingSystem: 'Windows',
        managedDeviceOwnerType: 'company',
        lastSyncDateTime: '2026-09-10T12:00:00Z',
      },
      {
        id: 'device-two',
        deviceName: 'PERSONAL-02',
        operatingSystem: 'Windows',
        managedDeviceOwnerType: 'personal',
        lastSyncDateTime: '2026-09-01T12:00:00Z',
      },
    ];
  }
  async request(tenant, path, method = 'GET') {
    if (!path.includes('/deviceManagement/detectedApps'))
      throw Error('Unexpected software fixture request ' + path);
    if (method !== 'GET') throw Error('Software discovery attempted a tenant write');
    this.calls.push({ tenantId: tenant.id, path, method });
    if (this.forbidden)
      throw Object.assign(Error('Graph 403: Authorization_RequestDenied'), { status: 403 });
    if (path.includes('/managedDevices')) return { value: this.devices };
    if (path.includes('skiptoken=next')) {
      if (this.failPage)
        throw Object.assign(Error('Graph 503: inventory temporarily unavailable'), { status: 503 });
      return { value: this.apps.slice(2) };
    }
    return {
      value: [...this.apps.slice(0, 2), this.apps[0]],
      '@odata.nextLink':
        'https://graph.microsoft.com/v1.0/deviceManagement/detectedApps?$skiptoken=next',
    };
  }
}
export const softwareDiscoveryCatalogue = {
  entries: [
    {
      provider: 'winget',
      id: 'Example.Editor',
      name: 'Example Editor',
      publisher: 'Example Inc.',
      version: '2.0',
    },
    { provider: 'evergreen', id: 'SharedName', name: 'Shared Name', publisher: 'One Vendor' },
    { provider: 'winget', id: 'Two.SharedName', name: 'Shared Name', publisher: 'Two Vendor' },
  ],
};
export function seedSoftwareDiscovery(store, tenantId = 'software-lab') {
  const tenant =
    store.get('tenant', tenantId) ||
    store.put('tenant', {
      id: tenantId,
      name: 'Installed software lab',
      directoryId: '11111111-1111-4111-8111-111111111111',
      connectionStatus: 'connected',
    });
  const recipe = store.put('recipe', {
    id: tenantId + '-custom',
    tenantId,
    name: 'Custom Tool',
    publisher: 'Internal',
    source: 'manual',
    architecture: 'x64',
    manualUrl: 'https://example.invalid/custom.msi',
    manualVersion: '4.0',
    manualType: 'msi',
    manualSha256: 'a'.repeat(64),
    allowedHosts: ['example.invalid'],
    signerPattern: '*Internal*',
    requireSignature: true,
  });
  return { tenant, recipe };
}
