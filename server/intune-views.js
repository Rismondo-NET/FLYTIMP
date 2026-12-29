import { z } from 'zod';

const viewSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    view: z
      .object({
        query: z.string().max(300).default(''),
        status: z.enum(['all', 'assigned', 'unassigned', 'unknown', 'pending']).default('all'),
        management: z.enum(['all', 'managed', 'external']).default('all'),
        sort: z
          .enum([
            'name',
            'name-desc',
            'publisher',
            'version',
            'version-desc',
            'management',
            'management-desc',
            'assignments',
            'assignments-desc',
            'status',
            'status-desc',
          ])
          .default('name'),
      })
      .strict(),
  })
  .strict();
const fail = (message, status) => {
  throw Object.assign(Error(message), { status });
};

// Separate records keep Intune filters out of the managed Applications saved views.
export class IntuneViews {
  constructor(store) {
    this.store = store;
  }
  list(tenant, user) {
    return this.store
      .all('intuneView', tenant.id)
      .filter((v) => v.userId === user.id)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ id, name, view }) => ({ id, name, view }));
  }
  save(tenant, user, input) {
    const data = viewSchema.parse(input),
      views = this.list(tenant, user);
    const previous = views.find((v) => v.name.toLowerCase() === data.name.toLowerCase());
    if (!previous && views.length >= 20)
      fail('You already have 20 Intune views. Delete one first.', 400);
    const value = this.store.put('intuneView', {
      ...data,
      id: previous?.id,
      tenantId: tenant.id,
      userId: user.id,
    });
    return { id: value.id, name: value.name, view: value.view };
  }
  remove(tenant, user, id) {
    const value = this.store.get('intuneView', id, tenant.id);
    if (!value || value.userId !== user.id) fail('Saved Intune view not found', 404);
    this.store.remove('intuneView', id);
    return { removed: id };
  }
}

export function registerIntuneViews(scoped, store) {
  const views = new IntuneViews(store);
  scoped.get('/deployments/views', (req, res) =>
    res.json({ views: views.list(req.tenant, req.user) }),
  );
  scoped.put('/deployments/views', (req, res) =>
    res.json(views.save(req.tenant, req.user, req.body)),
  );
  scoped.delete('/deployments/views/:id', (req, res) =>
    res.json(views.remove(req.tenant, req.user, req.params.id)),
  );
}
