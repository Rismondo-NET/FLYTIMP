import test from 'node:test';
import assert from 'node:assert/strict';
import { Graph } from '../server/graph.js';
import { Inventory } from '../server/inventory.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

const target = { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' };
test('ensureAssignment accepts Graph null additions, metadata, and the explicit none filter default', async () => {
  const graph = Object.create(Graph.prototype),
    settings = {
      '@odata.type': 'microsoft.graph.win32LobAppAssignmentSettings',
      notifications: 'showAll',
      restartSettings: null,
      installTimeSettings: null,
      deliveryOptimizationPriority: 'notConfigured',
      autoUpdateSettings: null,
    },
    plan = { intent: 'available', target, settings },
    read = {
      ...plan,
      target: { ...target, deviceAndAppManagementAssignmentFilterType: 'none' },
      id: 'assignment-fixture',
      source: 'direct',
      sourceId: null,
      settings: { ...settings, inUseSettings: null },
    };
  graph.list = async () => [read];
  graph.request = async () => assert.fail('an existing assignment must not be written');
  assert.equal(await graph.ensureAssignment({}, 'fixture', plan), read);
  await assert.rejects(
    graph.ensureAssignment({}, 'fixture', { ...plan, settings: { notifications: 'hideAll' } }),
    /different assignment settings/,
  );
});

test('ensureAssignment preserves released refusal when a requested null is absent in Graph', async () => {
  const graph = Object.create(Graph.prototype),
    row = { intent: 'available', target, settings: { notifications: 'showAll' } };
  graph.list = async () => [row];
  graph.request = async () => assert.fail('a conflicting assignment must not be written');
  await assert.rejects(
    graph.ensureAssignment({}, 'fixture', {
      ...row,
      settings: { ...row.settings, restartSettings: null },
    }),
    /different assignment settings/,
  );
});

test('assignment edit confirmation ignores only null target extensions', async (t) => {
  const now = () => Date.parse('2026-10-08T12:00:00Z');
  t.mock.method(Date, 'now', now);
  const f = await packageRevisionFixture({ now });
  t.after(() => f.store.close());
  const inventory = new Inventory(f.store, f.graph, f.worker.deployment),
    path = '/deviceAppManagement/mobileApps/' + f.app.id + '/assignments',
    row = f.graph.assignments.get(f.tenant.id + ':' + f.app.id)[0],
    request = f.graph.request.bind(f.graph);
  let extension = null,
    postWrite = false;
  f.graph.request = async (tenant, route, method = 'GET', body, ...rest) => {
    const result = await request(tenant, route, method, body, ...rest);
    if (route === path + '/' + row.id && method === 'PATCH') postWrite = true;
    return result;
  };
  const list = f.graph.list.bind(f.graph);
  f.graph.list = async (...args) => {
    const rows = structuredClone(await list(...args));
    if (postWrite && args[1] === path) rows[0].target.graphExtension = extension;
    return rows;
  };
  const detail = await inventory.detail(f.tenant, f.app.id);
  await inventory.editAssignment(
    f.tenant,
    f.app.id,
    row.id,
    { revision: detail.assignmentRevision, notifications: 'hideAll' },
    'fixture',
  );
  extension = 'non-null';
  postWrite = false;
  const current = await inventory.detail(f.tenant, f.app.id);
  await assert.rejects(
    inventory.editAssignment(
      f.tenant,
      f.app.id,
      row.id,
      { revision: current.assignmentRevision, notifications: 'showAll' },
      'fixture',
    ),
    /not confirmed the assignment change/,
  );
});
