import { createHash } from 'node:crypto';
import { defaults, recipeSchema, settingsSchema } from '../server/domain.js';
import { kevIndex } from '../server/risk-insight.js';
import { createPerfApplication, performancePng, PERF_NOW } from './perf-fixture.js';

const at = new Date(PERF_NOW).toISOString();
const icon = (seed) => performancePng(200_000, seed);

export function createProductionConsole(t, options = {}) {
  return createPerfApplication(t, {
    appCount: 40,
    recipeCount: 25,
    buildsPerRecipe: 4,
    pngCharacters: 200_000,
    recipeOverrides: Array.from({ length: 25 }, (_, i) =>
      i < 22 ? { iconBase64: icon(100 + i) } : { iconBase64: '', iconSource: 'installer' },
    ),
    prepare({ store, tenant, builds }) {
      store.transaction(() => {
        store.put('tenant', { ...store.get('tenant', 'local'), connectionStatus: 'offline' });
        for (let index = 1; index <= 4; index++) {
          const id = `fixture-customer-${index}`;
          const branding = index <= 2 && {
            logoBase64: icon(200 + index * 3),
            logoDarkBase64: icon(201 + index * 3),
            bannerBase64: icon(202 + index * 3),
            dialogStyle: 'Fluent',
          };
          store.put('tenant', {
            id,
            name: `Fixture customer ${index}`,
            directoryId: `20000000-0000-4000-8000-00000000000${index}`,
            clientId: `30000000-0000-4000-8000-00000000000${index}`,
            authType: 'none',
            connectionStatus: 'connected',
            connectionCheckedAt: at,
            settings: settingsSchema.parse({
              ...defaults,
              ...(branding && { psadtBranding: branding }),
            }),
          });
          for (let i = 0; i < 10; i++) {
            const recipeId = `${id}-recipe-${i}`;
            store.put('recipe', {
              ...recipeSchema.parse({
                name: `Fixture application ${index}-${i}`,
                publisher: 'Fixture publisher',
                source: 'manual',
                manualUrl: `https://example.invalid/fixture/${index}/${i}.exe`,
                manualType: 'exe',
                manualVersion: '1.0.0',
                manualSha256: createHash('sha256').update(recipeId).digest('hex'),
                architecture: 'x64',
                allowedHosts: ['example.invalid'],
                signerPattern: 'CN=Fixture',
                iconBase64: icon(300 + 10 * index + i),
              }),
              id: recipeId,
              tenantId: id,
              profileName: 'Default',
              isDefaultProfile: true,
            });
            store.put('job', {
              id: `${recipeId}-job`,
              tenantId: id,
              kind: 'discover',
              status: 'completed',
              createdAt: at,
              completedAt: at,
              payload: { recipeId },
            });
          }
        }
        for (let i = 0; i < 200; i++) {
          const build = builds[i % builds.length];
          store.put('job', {
            id: `retained-job-${i}`,
            tenantId: tenant.id,
            kind: 'build',
            status: 'completed',
            createdAt: build.createdAt,
            completedAt: at,
            payload: { recipeId: build.recipeId },
            result: { buildId: build.id },
          });
        }
        const devices = {
          complete: true,
          pages: 1,
          rows: Array.from({ length: 50 }, (_, i) => ({
            deviceId: `fixture-device-${i}`,
            state: i < 45 ? 'installed' : i < 48 ? 'pendingInstall' : 'failed',
            reportedAt: at,
            installedVersion: '1.0.0',
            confirmedInstallation: i < 45,
            applicability: 'applicable',
          })),
        };
        for (const kind of ['deploymentTelemetry', 'deploymentTelemetryHistory'])
          for (const row of store.all(kind, tenant.id)) store.put(kind, { ...row, devices });
        store.put('riskFeed', {
          id: 'kev',
          schemaVersion: 2,
          fetchedAt: at,
          ...kevIndex({
            vulnerabilities: Array.from({ length: 8 }, (_, i) => ({
              cveID: `CVE-2026-${9000 + i}`,
              vendorProject: 'Fixture publisher',
              product: `Fixture application ${i}`,
              dateAdded: '2026-10-19',
            })),
          }),
        });
        store.put('validationPolicy', {
          id: tenant.id,
          tenantId: tenant.id,
          enabled: true,
          revision: 1,
          requiredScenarios: ['clean-install'],
        });
      });
    },
    ...options,
  });
}
