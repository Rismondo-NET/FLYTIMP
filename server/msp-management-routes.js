import { MspBulk } from './msp-bulk.js';
import { MspManagement } from './msp-management.js';

export function registerMspManagement(app, { store, worker, mspOnly, canAccess, buildResponses }) {
  const service = new MspManagement(store, worker);
  worker.mspManagement = service;
  const scope = (req, tenantId) => {
    if (!canAccess(req.user, tenantId))
      throw Object.assign(Error('Customer outside your access scope'), { status: 403 });
    return service.find('tenant', tenantId);
  };
  const targetScope = (req) => {
    const t = service.find('campaignTarget', req.params.targetId);
    if (t.campaignId !== req.params.id)
      throw Object.assign(Error('Campaign target not found'), { status: 404 });
    scope(req, t.tenantId);
    return t;
  };
  app.get('/api/library', mspOnly, (_req, res) => res.json(store.all('library')));
  app.get('/api/library/revision-options', mspOnly, (_req, res) =>
    res.json(store.overviews('libraryRevision')),
  );
  app.post('/api/library', mspOnly, (req, res) =>
    res.status(201).json(service.saveLibrary(req.body, req.user.id)),
  );
  app.put('/api/library/:id', mspOnly, (req, res) =>
    res.json(service.saveLibrary(req.body, req.user.id, req.params.id)),
  );
  app.get('/api/library/:id/revisions', mspOnly, (req, res) =>
    res.json(store.all('libraryRevision').filter((r) => r.libraryId === req.params.id)),
  );
  app.get('/api/library/:id/revisions/:revision', mspOnly, (req, res) =>
    res.json(service.revision('library', req.params.id, Number(req.params.revision))),
  );
  app.get('/api/app-sets', mspOnly, (_req, res) =>
    res.json(
      store
        .all('appSet')
        .map((s) => ({ ...s, entries: service.revision('appSet', s.id, s.revision).entries })),
    ),
  );
  app.post('/api/app-sets', mspOnly, (req, res) =>
    res.json(service.saveSet(req.body, req.user.id)),
  );
  app.put('/api/app-sets/:id', mspOnly, (req, res) =>
    res.json(service.saveSet(req.body, req.user.id, req.params.id)),
  );
  app.get('/api/tenants/:tenantId/msp-bindings/:entryId', (req, res) => {
    const tenant = scope(req, req.params.tenantId);
    res.json({
      directoryId: tenant.directoryId || null,
      binding: service.binding(tenant, req.params.entryId),
      content: worker.customSources.view(tenant.id),
    });
  });
  app.put(
    '/api/tenants/:tenantId/msp-bindings/:entryId',
    (req, res, next) =>
      req.user.role === 'viewer'
        ? res.status(403).json({ error: 'Viewers cannot change customer bindings' })
        : next(),
    async (req, res) =>
      res.json(
        await service.saveBinding(
          scope(req, req.params.tenantId),
          req.params.entryId,
          req.body,
          req.user.id,
        ),
      ),
  );
  app.post('/api/campaigns/preview', mspOnly, async (req, res) => {
    for (const id of req.body.tenantIds || []) scope(req, id);
    res.json(await service.preview(req.body, req.user.id));
  });
  app.post('/api/campaigns', mspOnly, async (req, res) => {
    const plan = service.find('campaignPlan', req.body.planId);
    for (const t of plan.targets) scope(req, t.tenantId);
    res.status(201).json(await service.commit(req.body, req.user.id));
  });
  app.get('/api/campaigns/:id/targets', (req, res) =>
    res.json(
      store
        .all('campaignTarget')
        .filter((t) => t.campaignId === req.params.id && canAccess(req.user, t.tenantId))
        .map(buildResponses.campaignTarget),
    ),
  );
  app.post('/api/campaigns/:id/targets/:targetId/retry-preview', mspOnly, (req, res) => {
    targetScope(req);
    res.json(service.retryPreview(req.params.id, req.params.targetId, req.user.id));
  });
  app.post('/api/campaigns/:id/targets/:targetId/resume', mspOnly, async (req, res) => {
    targetScope(req);
    res.json(
      buildResponses.campaignTarget(
        await service.resume(req.params.id, req.params.targetId, req.body, req.user.id),
      ),
    );
  });
  app.post('/api/campaigns/:id/targets/:targetId/cancel', mspOnly, (req, res) => {
    targetScope(req);
    res.json(service.cancel(req.params.id, req.params.targetId, req.user.id));
  });
  app.post('/api/campaigns/:id/cancel', mspOnly, (req, res, next) => {
    const c = service.find('campaign', req.params.id);
    if (!c.managed) return next();
    for (const t of c.targets) scope(req, t.tenantId);
    res.json(service.cancel(c.id, null, req.user.id));
  });
  const bulk = new MspBulk(store, worker);
  worker.mspBulk = bulk;
  app.get('/api/msp/deployments', mspOnly, (req, res) =>
    res.json(
      ['publication', 'deploymentLink'].flatMap((bindingKind) =>
        store
          .all(bindingKind)
          .filter((p) => !p.deletedAt && canAccess(req.user, p.tenantId))
          .map((p) => ({
            bindingKind,
            bindingId: p.id,
            tenantId: p.tenantId,
            directoryId: store.get('tenant', p.tenantId)?.directoryId,
            customerName: store.get('tenant', p.tenantId)?.name,
            name: store.get('recipe', p.recipeId, p.tenantId)?.name || p.displayName || p.appId,
            updatesOnly: !!p.updatesOnly,
          })),
      ),
    ),
  );
  app.post('/api/msp/bulk/preview', mspOnly, async (req, res) => {
    for (const t of req.body.targets || []) scope(req, t.tenantId);
    res.json(await bulk.preview(req.body, req.user.id));
  });
  app.post('/api/msp/bulk', mspOnly, async (req, res) => {
    for (const t of bulk.find('mspBulkPlan', req.body.planId).targets) scope(req, t.tenantId);
    res.status(201).json(await bulk.commit(req.body, req.user.id));
  });
  app.get('/api/msp/bulk', (req, res) =>
    res.json(
      store
        .all('mspBulkOperation')
        .map((o) => ({
          ...o,
          targets: store
            .all('mspBulkTarget')
            .filter((t) => t.operationId === o.id && canAccess(req.user, t.tenantId)),
        }))
        .filter((o) => o.targets.length),
    ),
  );
  app.post('/api/msp/bulk/:id/targets/:targetId/retry-preview', mspOnly, async (req, res) => {
    scope(req, bulk.find('mspBulkTarget', req.params.targetId).tenantId);
    res.json(await bulk.retryPreview(req.params.id, req.params.targetId, req.user.id));
  });
  app.post('/api/msp/bulk/:id/targets/:targetId/resume', mspOnly, async (req, res) => {
    scope(req, bulk.find('mspBulkTarget', req.params.targetId).tenantId);
    res.json(await bulk.resume(req.params.id, req.params.targetId, req.body, req.user.id));
  });
  return service;
}
