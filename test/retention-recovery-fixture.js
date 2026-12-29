import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { fakeGraphWrite } from './fake-graph-write.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class RetentionRecoveryGraph extends FakeDeploymentGraph {
  constructor() {
    super();
    this.esp = [];
    this.referenceError = null;
    this.deleteError = null;
    this.restoreUncertain = false;
  }
  async request(tenant, path, method = 'GET', value, options = {}) {
    const url = new URL(
        path.startsWith('https:') ? path : 'https://graph.microsoft.com/v1.0' + path,
      ),
      parts = url.pathname.split('/'),
      index = parts.indexOf('mobileApps'),
      id = index < 0 ? undefined : parts[index + 1],
      action = index < 0 ? undefined : parts[index + 2];
    const served =
      path.includes('/deviceEnrollmentConfigurations') ||
      (action === 'assign' && method === 'POST') ||
      (id && !action && method === 'DELETE');
    // Everything else is the deployment fake's, which runs the write options itself.
    if (!served) return super.request(tenant, path, method, value, options);
    const serve = () => this.serve(tenant, path, method, value, { id, action });
    return method === 'GET' ? serve() : fakeGraphWrite(this, tenant, path, method, options, serve);
  }
  async serve(tenant, path, method, value, { id, action }) {
    if (path.includes('/deviceEnrollmentConfigurations')) {
      if (this.referenceError) throw this.referenceError;
      return { value: this.esp };
    }
    const key = tenant.id + ':' + id;
    if (action === 'assign' && method === 'POST') {
      this.assignments.set(
        key,
        value.mobileAppAssignments.map((a) => ({ ...a, id: randomUUID() })),
      );
      this.writes.push({ id, method, body: value });
      if (this.restoreUncertain) {
        this.restoreUncertain = false;
        throw Error('Connection lost after accepted assignment restore');
      }
      return {};
    }
    if (id && !action && method === 'DELETE') {
      if (this.deleteError) throw this.deleteError;
      this.appsByTenant.delete(key);
      this.writes.push({ id, method });
      return {};
    }
  }
}
export function seedRetentionRecovery(ctx, tenantId = 'local') {
  const { store, dataDir, graph } = ctx,
    tenant =
      store.get('tenant', tenantId) ||
      store.put('tenant', {
        id: tenantId,
        name: 'Recovery lab',
        directoryId: randomUUID(),
      }),
    recipe = store.put('recipe', {
      id: randomUUID(),
      tenantId,
      name: 'Recovery <script>fixture</script>',
      source: 'evergreen',
      evergreenName: 'RecoveryFixture',
      architecture: 'x64',
    }),
    builds = [],
    pubs = [];
  for (const [version, date] of [
    ['1.0', '2020-01-01T00:00:00Z'],
    ['2.0', '2021-01-01T00:00:00Z'],
  ]) {
    const id = randomUUID(),
      dir = join(dataDir, 'artifacts', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'app.intunewin'), 'fixture package');
    const build = store.put('build', {
      id,
      tenantId,
      recipeId: recipe.id,
      recipe,
      release: { version, architecture: 'x64' },
      packagePath: join(dir, 'app.intunewin'),
      createdAt: date,
    });
    builds.push(build);
    const app = graph.add(tenantId);
    app.displayVersion = version;
    const pub = store.put('publication', {
      tenantId,
      recipeId: recipe.id,
      buildId: id,
      appId: app.id,
      version,
      createdAt: date,
    });
    pubs.push(pub);
  }
  return { tenant, recipe, builds, pubs };
}
