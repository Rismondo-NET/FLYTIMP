import { z } from 'zod';
import { psadtBrandingSchema } from './psadt-branding.js';

const kind = 'customerReportBranding';
const globalId = 'msp';
const schema = z
  .object({
    revision: z.number().int().nonnegative(),
    logoBase64: psadtBrandingSchema.shape.logoBase64.unwrap().nullable(),
  })
  .strict();
const override = schema.extend({ expectedDirectoryId: z.string().nullable() });
const directory = (tenant) => tenant.directoryId || null;
const fail = (message, status) => {
  throw Object.assign(Error(message), { status });
};

function customerSetting(store, tenant) {
  const saved = store.get(kind, `customer:${tenant.id}`, tenant.id);
  return saved?.directoryId === directory(tenant) ? saved : null;
}

export function customerReportBranding(store, tenant) {
  const saved = customerSetting(store, tenant);
  const customerLogo = saved?.logoBase64;
  const logoBase64 = customerLogo || store.get(kind, globalId, '')?.logoBase64 || null;
  return {
    logoBase64,
    public: {
      source: customerLogo ? 'customer' : logoBase64 ? 'msp' : 'none',
      revision: saved?.revision || 0,
      logoUrl: logoBase64
        ? `/api/tenants/${encodeURIComponent(tenant.id)}/customer-reports/branding/logo`
        : null,
    },
  };
}

export function registerCustomerReportBranding(app, scoped, { store, adminOnly }) {
  const global = (_req, res) => {
    const saved = store.get(kind, globalId, '');
    res.json({ revision: saved?.revision || 0, logoBase64: saved?.logoBase64 || null });
  };
  const save = (old, input, req, identity) => {
    if (input.revision !== (old?.revision || 0))
      fail('Report branding changed. Reload settings.', 409);
    store.put(kind, {
      ...identity,
      logoBase64: input.logoBase64 || null,
      revision: input.revision + 1,
    });
    store.audit(req.user.id, identity.tenantId, 'customer.report.branding.changed', {
      configured: !!input.logoBase64,
    });
  };
  app.get('/api/msp/report-branding', adminOnly, global);
  app.put('/api/msp/report-branding', adminOnly, (req, res) => {
    save(store.get(kind, globalId, ''), schema.parse(req.body), req, { id: globalId });
    global(req, res);
  });

  const path = '/customer-reports/branding';
  scoped.get(path, (req, res) => res.json(customerReportBranding(store, req.tenant).public));
  scoped.get(path + '/logo', (req, res) => {
    const { logoBase64 } = customerReportBranding(store, req.tenant);
    if (!logoBase64) fail('No logo is configured for this customer', 404);
    res.type('image/png').send(Buffer.from(logoBase64, 'base64'));
  });
  scoped.put(path, (req, res) => {
    if (req.user.portalOnly || !['admin', 'operator'].includes(req.user.role))
      fail('Reporting configuration is for operators', 403);
    const input = override.parse(req.body);
    const directoryId = directory(req.tenant);
    if (input.expectedDirectoryId !== directoryId) fail('Customer directory changed', 409);
    save(customerSetting(store, req.tenant), input, req, {
      id: `customer:${req.tenant.id}`,
      tenantId: req.tenant.id,
      directoryId,
    });
    res.json(customerReportBranding(store, req.tenant).public);
  });
}
