import { X509Certificate } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const day = 86400000;
const hour = 3600000;
const exec = promisify(execFile);
export const credentialLabels = {
  https: 'Console HTTPS certificate',
  'entra-certificate': 'Entra client certificate',
  'entra-secret': 'Entra client secret',
  'code-signing': 'Code-signing certificate',
  'saml-idp': 'SAML identity provider certificate',
  'saml-sp': 'SAML service provider certificate',
};

// The import bridge returns the thumbprint. Read public metadata from LocalMachine\My
// separately so the packaging scripts and the non-exportable key contract stay intact.
export async function machineCertificateExpiries() {
  if (process.platform !== 'win32') return new Map();
  const script = `
    $ErrorActionPreference = 'Stop'
    $store = New-Object Security.Cryptography.X509Certificates.X509Store('My','LocalMachine')
    try {
      $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
      $rows = @($store.Certificates | ForEach-Object {
        @{ thumbprint = $_.Thumbprint; notAfter = $_.NotAfter.ToUniversalTime().ToString('o') }
      })
      ConvertTo-Json -Compress -InputObject $rows
    } finally { $store.Close() }`;
  const { stdout } = await exec(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 },
  );
  return new Map(
    JSON.parse(stdout.replace(/^\uFEFF/, '')).map(({ thumbprint, notAfter }) => [
      thumbprint,
      notAfter,
    ]),
  );
}

/** @param {string} value */
export function certificateExpiryDate(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

export const signingExpirySourceId = (thumbprint, expiry, band) =>
  `${thumbprint}:${expiry}:${band || 'expired'}`;

export class CredentialExpiry {
  /** @param {import('./store.js').Store} store */
  constructor(
    store,
    { httpsCertificate = () => null, readCertificates = undefined, now = store.now } = {},
  ) {
    this.store = store;
    this.now = now;
    this.httpsCertificate = httpsCertificate;
    this.readCertificates = readCertificates;
    this.machine = new Map();
    this.scopes = new Map();
    this.lastProbe = -Infinity;
    this.lastTick = -Infinity;
    this.running = false;
  }
  alert(type, identity, value) {
    const expiry = Date.parse(value);
    const remaining = expiry - this.now();
    if (!Number.isFinite(expiry) || remaining > 30 * day) return [];
    const band = remaining <= 0 ? 0 : remaining <= 7 * day ? 7 : remaining <= 14 * day ? 14 : 30;
    const notAfter = new Date(expiry).toISOString();
    return [
      {
        type,
        band,
        notAfter,
        id: `${type}:${identity}`,
        key: `${type}:${identity}:${notAfter}:${band}`,
      },
    ];
  }
  forTenant(tenant, forDelivery = false) {
    const rows = [];
    if (tenant.directoryId && tenant.authType === 'certificate' && tenant.certificateThumbprint) {
      const thumbprint = tenant.certificateThumbprint.toUpperCase();
      const expires =
        this.machine.get(thumbprint) ||
        this.store.get('credentialCertificate', thumbprint)?.notAfter;
      rows.push(...this.alert('entra-certificate', thumbprint, expires));
    }
    if (tenant.directoryId && tenant.authType === 'secret' && tenant.secretEncrypted)
      rows.push(
        ...this.alert(
          'entra-secret',
          `${tenant.directoryId}:${tenant.clientId || ''}`,
          tenant.clientSecretExpiresAt,
        ),
      );
    const signing = tenant.settings?.codeSigning;
    if (signing?.enabled && signing.certificateThumbprint) {
      const selected = signing.certificateThumbprint,
        thumbprint = selected.toUpperCase(),
        machineExpiry = this.machine.get(thumbprint),
        evidence =
          forDelivery || !machineExpiry
            ? this.store
                .prepare(
                  `SELECT max(json_extract(body,'$.codeSigning.certificateExpiresAt')) AS expiry,
              max(CASE WHEN json_extract(body,'$.codeSigning.certificateThumbprint')=?
                THEN json_extract(body,'$.codeSigning.certificateExpiresAt') END) AS legacyExpiry
        FROM record_overviews WHERE kind='build' AND tenant=?
        AND upper(json_extract(body,'$.codeSigning.certificateThumbprint'))=?
        AND json_extract(body,'$.codeSigning.enabled')=1`,
                )
                .get(selected, tenant.id, thumbprint)
            : undefined,
        expires = machineExpiry || evidence?.expiry;
      // The previous observer hashed the original timestamp text from the build.
      const sourceExpiry =
        typeof evidence?.legacyExpiry === 'string' &&
        Date.parse(evidence.legacyExpiry) === Date.parse(expires)
          ? evidence.legacyExpiry
          : expires;
      for (const alert of this.alert('code-signing', thumbprint, expires))
        rows.push({
          ...alert,
          sourceId: signingExpirySourceId(selected, sourceExpiry, alert.band),
        });
    }
    return rows;
  }
  platform() {
    const rows = [];
    try {
      const cert = this.httpsCertificate();
      if (cert) rows.push(...this.alert('https', cert.fingerprint, cert.validTo));
    } catch {
      // Missing or unreadable deployment material cannot supply an expiry date.
    }
    for (const provider of this.store.all('authProvider')) {
      if (!provider.enabled || provider.type !== 'saml') continue;
      for (const [type, values] of [
        ['saml-idp', provider.saml?.certificates || []],
        ['saml-sp', [provider.saml?.spCertificate]],
      ])
        for (const value of values) {
          if (!value) continue;
          try {
            const cert = new X509Certificate(value);
            rows.push(...this.alert(type, `${provider.id}:${cert.fingerprint256}`, cert.validTo));
          } catch {
            // A legacy invalid certificate has no usable expiry date.
          }
        }
    }
    return [...new Map(rows.map((row) => [row.id, row])).values()];
  }
  async tick(notifications) {
    if (this.running || this.now() - this.lastTick < 60000) return;
    this.running = true;
    this.lastTick = this.now();
    try {
      let tenants = this.store.all('tenant');
      let probeError;
      if (
        this.readCertificates &&
        this.now() - this.lastProbe >= hour &&
        tenants.some(
          (tenant) =>
            (tenant.authType === 'certificate' && tenant.certificateThumbprint) ||
            tenant.settings?.codeSigning?.enabled,
        )
      ) {
        this.lastProbe = this.now();
        const revision = this.store.revisions(['tenant']);
        try {
          this.machine = await this.readCertificates();
        } catch (error) {
          probeError = error;
        }
        if (revision !== this.store.revisions(['tenant'])) tenants = this.store.all('tenant');
        if (!probeError) {
          for (const tenant of tenants) {
            if (
              !tenant.directoryId ||
              tenant.authType !== 'certificate' ||
              !tenant.certificateThumbprint
            )
              continue;
            const id = tenant.certificateThumbprint.toUpperCase();
            const notAfter = certificateExpiryDate(this.machine.get(id));
            if (notAfter && this.store.get('credentialCertificate', id)?.notAfter !== notAfter)
              this.store.put('credentialCertificate', { id, notAfter });
          }
        }
      }
      const platform = this.platform();
      this.changed('', platform);
      for (const tenant of tenants) {
        const rows = this.forTenant(tenant, true);
        this.changed(tenant.id, rows);
        notifications?.observeCredentialExpiries(
          tenant.id,
          tenant.id === 'local' ? [...rows, ...platform] : rows,
        );
      }
      if (probeError) throw probeError;
    } finally {
      this.running = false;
    }
  }
  changed(scope, rows) {
    const signature = rows
      .map((row) => row.key)
      .sort()
      .join('|');
    if (signature !== (this.scopes.get(scope) || '')) this.store.changed('credentialExpiry', scope);
    if (signature) this.scopes.set(scope, signature);
    else this.scopes.delete(scope);
  }
}
