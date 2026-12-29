export function notificationConfigFixture(overrides = {}) {
  return {
    enabled: true,
    events: [
      'publication.succeeded',
      'publication.failed',
      'rollout.paused',
      'approval.needed',
      'version.transition',
      'connection.failed',
      'certificate.expiring',
    ],
    timezone: 'Europe/Berlin',
    digest: { enabled: false, time: '09:00' },
    quietHours: { enabled: false, start: '22:00', end: '07:00' },
    criticalOverride: true,
    destinations: [
      {
        id: 'lab-webhook',
        name: 'Isolated HTTP sink',
        type: 'webhook',
        url: 'https://notifications.example.com/lab?key=fixture-secret',
        enabled: true,
      },
    ],
    ...overrides,
  };
}
export function notificationFixture() {
  const fixture = { sends: [], failures: 0, status: 503 };
  fixture.options = {
    post: async (url, payload, eventId) => {
      fixture.sends.push({ transport: 'http', url, payload, eventId });
      if (fixture.failures-- > 0)
        throw Object.assign(Error('fixture-secret should never appear in history'), {
          status: fixture.status,
        });
      return { accepted: true };
    },
  };
  fixture.graph = {
    request: async (tenant, path, method, body) => {
      fixture.sends.push({ transport: 'graph', tenantId: tenant.id, path, method, body });
      if (fixture.failures-- > 0)
        throw Object.assign(Error('fixture-secret graph failure'), { status: fixture.status });
      return {};
    },
  };
  return fixture;
}
