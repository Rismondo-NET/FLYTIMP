import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { X509Certificate, randomUUID } from 'node:crypto';
import { adminOnly } from './msp.js';
import { certificateExpiryDate } from './credential-expiry.js';
const fail = (message, status = 400) => {
  throw Object.assign(Error(message), { status });
};
export function certificateUpload(body) {
  const { fileName, pfx, password = '' } = body;
  if (
    typeof fileName !== 'string' ||
    !/^.{1,200}\.(pfx|p12)$/i.test(fileName) ||
    typeof pfx !== 'string' ||
    pfx.length > 1400000 ||
    !pfx.length ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(pfx) ||
    Buffer.from(pfx, 'base64').length > 1024 ** 2 ||
    typeof password !== 'string' ||
    password.length > 4000
  )
    fail('Upload a PFX or P12 certificate of at most 1 MiB and its password.');
  return { pfx, password };
}
export function httpsSettings(root, dataDir, store, now = store.now) {
  const file = join(dataDir, 'private/server.json'),
    publicFile = join(dataDir, 'private/https-public.cer');
  if (!existsSync(file) || !existsSync(publicFile)) return { configured: false };
  const config = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')),
    cert = new X509Certificate(readFileSync(publicFile));
  return {
    configured: true,
    root,
    publicUrl: store.get('authPolicy', 'console')?.publicUrl || config.publicUrl || '',
    port: config.port,
    certificate: {
      subject: cert.subject,
      issuer: cert.issuer,
      names: cert.subjectAltName || '',
      validFrom: cert.validFrom,
      validTo: cert.validTo,
      fingerprint: cert.fingerprint256,
      daysRemaining: Math.floor((Date.parse(cert.validTo) - now()) / 86400000),
    },
  };
}
const phases = { installing: 'installing', installed: 'completed' },
  outcomes = {
    installing: 'The replacement has not finished. Refresh this page.',
    installed: 'Certificate replaced. New connections use it.',
    restored: 'The replacement did not pass its check.',
    failed: 'The replacement failed, and the previous certificate could not be confirmed.',
  };
function operationView(deployment) {
  if (!deployment) return null;
  const { deploymentId, state, updatedAt } = deployment;
  return {
    operationId: deploymentId,
    phase: phases[state] || 'failed',
    message: outcomes[state],
    updatedAt,
    rollback:
      state === 'restored'
        ? 'The console serves the previous certificate again.'
        : state === 'failed'
          ? 'Check the certificate in a browser. On the server, powershell\\Manage-HTTPS.cmd installs another one.'
          : null,
  };
}
export function registerHttpsSettings(app, root, dataDir, store, consoleCertificate) {
  const view = async () => {
    const settings = httpsSettings(root, dataDir, store),
      managed = !!consoleCertificate.server;
    if (managed)
      try {
        await consoleCertificate.settle();
      } catch (error) {
        // The page still shows the certificate, and the deployment as unfinished.
        console.error('Finishing the console certificate:', error.code || error.message);
      }
    return {
      ...settings,
      supported: settings.configured && managed,
      operation: operationView(consoleCertificate.latest()),
    };
  };
  app.get('/api/https-settings', adminOnly, async (_req, res) => res.json(await view()));
  app.post('/api/https-settings/renew', adminOnly, async (req, res) => {
    const { pfx, password } = certificateUpload(req.body);
    consoleCertificate.requireListener();
    if (!req.body.confirmHostname || req.body.confirmHostname !== consoleCertificate.hostname())
      fail('Confirm the exact console hostname before renewing its certificate.');
    await consoleCertificate.deploy(req.user.id, { deploymentId: randomUUID(), pfx, password });
    res.json(await view());
  });
}
export class CustomerCertificates {
  constructor(store, root, runner, inspect = undefined) {
    this.store = store;
    this.root = root;
    this.runner = runner;
    this.inspect = inspect;
  }
  async import(actor, body) {
    if (body.confirm !== true) fail('Confirm importing this customer certificate.');
    const payload = certificateUpload(body),
      tenant = body.tenantId ? this.store.get('tenant', body.tenantId) : null;
    if (body.tenantId && !tenant) fail('Customer not found.', 404);
    if (tenant && (tenant.directoryId || '') !== body.expectedDirectoryId)
      fail('Customer directory changed. Reopen its connection.', 409);
    try {
      const result = await this.runner(this.root, 'ImportCustomerCertificate', payload);
      if (!/^[a-f0-9]{40}$/i.test(result?.thumbprint || ''))
        throw Error('Invalid certificate result');
      const thumbprint = result.thumbprint.toUpperCase();
      let notAfter = certificateExpiryDate(result.notAfter);
      if (!notAfter && this.inspect)
        try {
          notAfter = certificateExpiryDate((await this.inspect())?.get(thumbprint));
        } catch {
          // The key is installed. The scheduled probe can recover the expiry metadata.
        }
      if (notAfter) this.store.put('credentialCertificate', { id: thumbprint, notAfter });
      const metadata = { thumbprint: result.thumbprint, ...(notAfter ? { notAfter } : {}) };
      this.store.audit(actor, tenant?.id || '', 'customer.certificate.imported', metadata);
      return metadata;
    } catch {
      this.store.audit(actor, tenant?.id || '', 'customer.certificate.import.failed', {});
      fail(
        'Certificate import failed. Check the PFX password, validity and private key. The service needs permission to import non-exportable keys into LocalMachine\\My.',
      );
    } finally {
      payload.password = '';
      payload.pfx = '';
    }
  }
}
