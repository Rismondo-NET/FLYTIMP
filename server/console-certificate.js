import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID, X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { duplexPair } from 'node:stream';
import tls from 'node:tls';
import { z } from 'zod';

const kind = 'consoleCertificateDeployment',
  keptDeployments = 20,
  // Server Authentication, or a certificate that permits every usage.
  serverUsages = ['1.3.6.1.5.5.7.3.1', '2.5.29.37.0'],
  day = 86400000,
  // Our own file names. The host tool uses the same prefix but writes its ID without hyphens.
  ownFile = /^https-current-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.pfx$/i;
const fail = (code, message, status = 409) => {
  throw Object.assign(Error(message), { code, status });
};
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/, 'Use 64 lower-case hexadecimal digits');
export const certificateDeploymentRequest = z
  .object({
    deploymentId: z.string().uuid().toLowerCase(),
    expectedFingerprint: fingerprint,
    fingerprint,
    // The refusal must not repeat the value, so the content is checked after parsing.
    pfx: z.string().min(1).max(1400000),
    password: z.string().max(4000),
  })
  .strict();
const publicFields = [
  'deploymentId',
  'state',
  'code',
  'fingerprint',
  'previousFingerprint',
  'updatedAt',
];
export const publicDeployment = (record) =>
  record ? Object.fromEntries(publicFields.map((name) => [name, record[name]])) : null;

const sha256 = (certificate) => certificate.fingerprint256.replaceAll(':', '').toLowerCase();
// checkIssued() is false here if a key usage permits signatures but not the signing of certificates.
const selfSigned = (certificate) =>
  certificate.subject === certificate.issuer && certificate.verify(certificate.publicKey);
/** The certificates the other side sent, leaf first. The handshake proves that it holds the key.
 * @param {import('node:tls').TLSSocket} socket */
function presented(socket) {
  const chain = [],
    seen = new Set();
  let entry = socket.getPeerCertificate(true);
  while (entry?.raw && !seen.has(entry.fingerprint256)) {
    seen.add(entry.fingerprint256);
    chain.push(new X509Certificate(entry.raw));
    entry = entry.issuerCertificate;
  }
  if (!chain.length) throw Error('The listener presented no certificate.');
  return { chain, leaf: chain[0], fingerprint: sha256(chain[0]) };
}
/** @param {(done: () => void) => import('node:tls').TLSSocket} connect
 * @returns {Promise<ReturnType<typeof presented>>} */
const handshake = (connect) =>
  new Promise((done, reject) => {
    const socket = connect(() => {
      try {
        done(presented(socket));
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
    socket.setTimeout(5000, () => socket.destroy(Error('The TLS check timed out.')));
    socket.once('error', reject);
    socket.once('close', () => reject(Error('The TLS connection closed early.')));
  });
/** Read a PFX by serving it to ourselves in memory: Node offers no other way to its certificates.
 * @param {{pfx: Buffer, passphrase?: string}} material */
export async function inspectMaterial(material) {
  const secureContext = tls.createSecureContext(material),
    [near, far] = duplexPair(),
    listener = new tls.TLSSocket(near, { isServer: true, secureContext });
  listener.on('error', () => {});
  try {
    return await handshake((done) =>
      tls.connect({ socket: far, rejectUnauthorized: false, session: undefined }, done),
    );
  } finally {
    listener.destroy();
  }
}
/** Browsers accept RSA and these two curves for a server.
 * @param {import('node:crypto').KeyObject} key */
const browserKey = ({ asymmetricKeyType: type, asymmetricKeyDetails: details }) =>
  type === 'rsa' || (type === 'ec' && ['prime256v1', 'secp384r1'].includes(details?.namedCurve));
/** Node does not expose the key usage: its OID, an optional "critical" flag, then the bits.
 * A certificate without the extension permits every usage. */
function permitsSignature({ raw }) {
  const oid = Buffer.from('0603551d0f', 'hex'),
    start = raw.indexOf(oid);
  if (start < 0) return true;
  let at = start + oid.length;
  if (raw[at] === 1) at += 3;
  return !!(raw[at + 5] & 0x80); // after OCTET STRING, BIT STRING and the count of unused bits
}
const covers = (certificate, hostname) => {
  const address = hostname.replace(/^\[|\]$/g, '');
  return isIP(address)
    ? certificate.checkIP(address)
    : certificate.checkHost(address, { subject: 'never' });
};
const trustedHere = (certificate) =>
  [...tls.getCACertificates('system'), ...tls.getCACertificates('default')].some((pem) => {
    try {
      const root = new X509Certificate(pem);
      return certificate.checkIssued(root) && certificate.verify(root.publicKey);
    } catch {
      return false; // An unreadable certificate of the host proves nothing about ours.
    }
  });
/** @param {Awaited<ReturnType<typeof inspectMaterial>>} material
 * @param {string} hostname
 * @param {number} now */
export function assertUsable({ chain, leaf }, hostname, now) {
  const invalid = (message) => fail('CERTIFICATE_INVALID', message, 422);
  if (!covers(leaf, hostname))
    fail(
      'HOSTNAME_MISMATCH',
      `The certificate does not cover ${hostname}, the name in the Console HTTPS address.`,
      422,
    );
  if (Date.parse(leaf.validFrom) > now) invalid('The certificate is not valid yet.');
  if (Date.parse(leaf.validTo) <= now + day)
    invalid('The certificate has expired or expires within one day.');
  if (leaf.keyUsage?.length && !leaf.keyUsage.some((usage) => serverUsages.includes(usage)))
    invalid('The certificate does not permit Server Authentication.');
  if (!browserKey(leaf.publicKey))
    invalid('Browsers do not support the key of the certificate. Use RSA, P-256 or P-384.');
  if (!permitsSignature(leaf))
    invalid('The key usage of the certificate does not permit Digital Signature.');
  chain.slice(0, -1).forEach((certificate, index) => {
    const issuer = chain[index + 1];
    if (!certificate.checkIssued(issuer) || !certificate.verify(issuer.publicKey))
      invalid('The certificate chain in the PFX does not fit together.');
    if (Date.parse(issuer.validTo) <= now)
      invalid('An issuing certificate in the PFX has expired.');
  });
  if (chain.length === 1 && !selfSigned(leaf) && !trustedHere(leaf))
    invalid('The PFX contains no issuing certificate. Include the chain.');
}

function writeDurably(file, content, flag = 'w') {
  const handle = openSync(file, flag, 0o600);
  try {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    for (let written = 0; written < bytes.length;)
      written += writeSync(handle, bytes, written, bytes.length - written);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}
/** Readers find either the old or the new content, also after a power loss. */
function replaceFile(file, content) {
  const temporary = file + '.new';
  try {
    writeDurably(temporary, content);
    for (let attempt = 1; ; attempt++)
      try {
        return renameSync(temporary, file);
      } catch (error) {
        // A virus scanner or a backup can hold the file for a moment.
        if (attempt === 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
  } catch (error) {
    discard(temporary); // It can contain the passphrase.
    throw error;
  }
}
function discard(file) {
  try {
    rmSync(file, { force: true });
  } catch (error) {
    console.error('Removing a retired HTTPS certificate file:', error.code || error.message);
  }
}
const loopback = (address) =>
  !address || address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '::1' : address;

/**
 * The certificate of the console's own HTTPS listener.
 *
 * `server.json` is the single switch: its atomic replacement decides which PFX a start loads. While
 * a change is unproven it also names the previous PFX in `previous`, so that every stop between two
 * steps leaves a pair that works. The listener takes the new certificate without a restart.
 */
export class ConsoleCertificate {
  /**
   * @param {import('./store.js').Store} store
   * @param {string} dataDir
   * @param {{version?: string, now?: () => number, updates?: {locked: any}, storage?: {locked: any}, retryDelay?: number, step?: (name: string) => void | Promise<void>}} [options]
   */
  constructor(store, dataDir, options = {}) {
    this.store = store;
    this.private = join(dataDir, 'private');
    this.configFile = join(this.private, 'server.json');
    this.publicFile = join(this.private, 'https-public.cer');
    this.version = options.version || '';
    this.now = options.now || store.now;
    this.updates = options.updates;
    this.storage = options.storage;
    this.retryDelay = options.retryDelay || 10000;
    // Tests stop or fail the sequence between two steps.
    this.step = options.step || (() => {});
    /** @type {{id: string, content: string, promise: Promise<object>} | null} */
    this.active = null;
    /** @type {import('node:https').Server | null} */
    this.server = null;
    store.onRecordsChanged(['authPolicy'], () => {
      try {
        this.saveAddress();
      } catch (error) {
        // The next start or deployment writes it again.
        console.error('Saving the console address for the HTTPS listener:', error.message);
      }
    });
  }
  get busy() {
    return !!this.active;
  }
  config() {
    return existsSync(this.configFile)
      ? JSON.parse(readFileSync(this.configFile, 'utf8').replace(/^\uFEFF/, ''))
      : {};
  }
  saveConfig(config) {
    replaceFile(this.configFile, JSON.stringify(config, null, 2) + '\n');
  }
  get address() {
    return this.store.get('authPolicy', 'console')?.publicUrl || '';
  }
  hostname(config = this.config()) {
    const url = this.address || config.publicUrl;
    return url ? new URL(url).hostname : '';
  }
  /** The host tools read the address from server.json. The saved Console HTTPS address is the truth. */
  saveAddress() {
    const config = this.config();
    if (!config.pfx || !this.address || config.publicUrl === this.address) return;
    this.saveConfig(this.addressed(config));
  }
  addressed(config) {
    return this.address ? { ...config, publicUrl: this.address } : config;
  }
  /** Material for the listener at a start. An unproven change that cannot load falls back. */
  start() {
    const config = this.config();
    if (!config.pfx) return config;
    const load = ({ pfx, passphrase }) => {
      const material = { pfx: readFileSync(pfx), passphrase };
      tls.createSecureContext(material);
      return material;
    };
    try {
      return { ...config, material: load(config) };
    } catch (error) {
      if (!config.previous) throw error;
      const { previous, ...rest } = config,
        material = load(previous),
        restored = { ...rest, ...previous };
      this.saveConfig(restored);
      return { ...restored, material };
    }
  }
  /** Take over the listener once it accepts connections. */
  async attach(server) {
    this.server = server;
    try {
      this.saveAddress();
      const served = await this.served();
      this.savePublic(served.leaf);
      await this.settle();
      if (!this.unfinished()) this.accept();
      this.sweep();
    } finally {
      if (this.unfinished()) this.settleLater();
    }
  }
  savePublic(leaf) {
    if (!existsSync(this.publicFile) || !readFileSync(this.publicFile).equals(leaf.raw))
      replaceFile(this.publicFile, leaf.raw);
  }
  /** What a new connection to the listener gets now. */
  async served() {
    try {
      const { address, port } = /** @type {import('node:net').AddressInfo} */ (
        this.server.address()
      );
      return await handshake((done) =>
        tls.connect({ host: loopback(address), port, rejectUnauthorized: false }, done),
      );
    } catch (error) {
      return fail(
        'LISTENER_CHECK_FAILED',
        'FLYTIMP could not check its own HTTPS listener: ' + (error.code || error.message),
        503,
      );
    }
  }
  /** What the next start of FLYTIMP would load. */
  async saved(config) {
    try {
      const material = { pfx: readFileSync(config.pfx), passphrase: config.passphrase };
      return { ...(await inspectMaterial(material)), material };
    } catch {
      return fail(
        'CERTIFICATE_CHANGED',
        'The certificate file that FLYTIMP loads at its start cannot be read. Restore it first.',
      );
    }
  }
  requireListener() {
    if (!this.server)
      fail(
        'HTTPS_NOT_MANAGED',
        'This installation has no HTTPS listener of its own, so it cannot replace a certificate.',
      );
  }
  instanceId() {
    const saved = this.store.get('consoleInstance', 'current');
    if (saved) return saved.instanceId;
    return this.store.put('consoleInstance', { id: 'current', instanceId: randomUUID() })
      .instanceId;
  }
  deployments() {
    return this.store.all(kind).sort((a, b) => a.sequence - b.sequence);
  }
  latest() {
    return publicDeployment(this.deployments().at(-1));
  }
  async deployment(id) {
    this.requireListener();
    await this.settle();
    return publicDeployment(this.store.get(kind, id));
  }
  async status() {
    this.requireListener();
    await this.settle();
    const { chain, leaf, fingerprint: current } = await this.served();
    return {
      instanceId: this.instanceId(),
      platformVersion: this.version,
      hostname: this.hostname(),
      port: /** @type {import('node:net').AddressInfo} */ (this.server.address()).port,
      certificate: {
        fingerprint: current,
        notBefore: new Date(leaf.validFrom).toISOString(),
        notAfter: new Date(leaf.validTo).toISOString(),
        dnsNames: [...(leaf.subjectAltName || '').matchAll(/(?:^|, )DNS:([^,"]+)/g)].map(
          (match) => match[1],
        ),
        chain: chain
          .filter((certificate, index) => !index || !selfSigned(certificate))
          .map((certificate) => certificate.toString())
          .join(''),
      },
      deployment: this.latest(),
    };
  }
  save(record, change) {
    // The store sets the time, so the answer and the record always carry the same one.
    return this.store.put(kind, { ...record, ...change });
  }
  finish(record, state, code = '') {
    return this.store.transaction(() => {
      const saved = this.save(record, { state, code });
      this.store.audit(record.actor, '', 'https.certificate.' + state, {
        deploymentId: record.deploymentId,
        fingerprint: record.fingerprint,
        previousFingerprint: record.previousFingerprint,
        ...(code ? { code } : {}),
      });
      for (const old of this.deployments().slice(0, -keptDeployments))
        if (old.state !== 'installing') this.store.remove(kind, old.id);
      return saved;
    });
  }
  /** Delete key material that nothing loads any more. Only our own names inside data/private. */
  retire(file) {
    if (
      !file ||
      resolve(dirname(file)) !== resolve(this.private) ||
      !/^https.*\.pfx$/i.test(basename(file)) ||
      resolve(this.config().pfx || '') === resolve(file)
    )
      return;
    discard(file);
  }
  /** Retire what a stop or a file in use left behind. */
  sweep() {
    if (this.unfinished()) return;
    try {
      const { previous } = this.config(),
        own = readdirSync(this.private).filter((name) => ownFile.test(name)),
        replaced = this.deployments()
          .filter((record) => record.state === 'installed' && record.previousFile)
          .map((record) => record.previousFile);
      for (const name of [...own, ...replaced]) {
        const file = join(this.private, name);
        if (resolve(previous?.pfx || '') !== resolve(file)) this.retire(file);
      }
    } catch (error) {
      console.error('Removing retired HTTPS certificate files:', error.code || error.message);
    }
  }
  /** The new certificate is proven: forget the way back. */
  accept() {
    const { previous, ...config } = this.config();
    if (!previous) return;
    this.saveConfig(config);
    this.retire(previous.pfx);
  }
  unfinished() {
    return this.store.all(kind).find((row) => row.state === 'installing');
  }
  /** Nobody has to ask for the result: an unfinished deployment blocks platform updates. */
  settleLater() {
    setTimeout(async () => {
      try {
        await this.settle();
        if (!this.unfinished()) return;
      } catch (error) {
        console.error('Finishing the console certificate:', error.code || error.message);
      }
      this.settleLater();
    }, this.retryDelay).unref();
  }
  /** Finish a deployment that a stop interrupted, from what is loaded and what a start would load. */
  async settle() {
    if (!this.active) await this.settleInterrupted();
  }
  async settleInterrupted() {
    const record = this.unfinished();
    if (!record) return;
    const [served, saved] = await Promise.all([this.served(), this.saved(this.config())]);
    // Another caller can have settled the record during the checks.
    if (this.store.get(kind, record.id)?.state !== 'installing') return;
    if (served.fingerprint === record.fingerprint && saved.fingerprint === record.fingerprint) {
      this.savePublic(served.leaf);
      this.accept();
      this.finish(record, 'installed');
    } else if (
      served.fingerprint === record.previousFingerprint &&
      saved.fingerprint === record.previousFingerprint
    ) {
      this.retire(join(this.private, record.file));
      this.finish(record, 'restored', 'INTERRUPTED');
    } else this.finish(record, 'failed', 'INTERRUPTED');
  }
  assertIdle() {
    if (this.updates?.locked || this.storage?.locked)
      fail(
        'PLATFORM_BUSY',
        'A platform update or storage operation is running. Try again when it has finished.',
      );
  }
  /**
   * @param {string} actor
   * @param {{deploymentId: string, fingerprint?: string, expectedFingerprint?: string, pfx: string, password: string}} input
   * Without the two fingerprints (upload in the console) the change replaces whatever is served.
   * @param {() => void} [authorize] Repeats the permission check right before the change.
   */
  async deploy(actor, input, authorize = () => {}) {
    this.requireListener();
    const id = input.deploymentId,
      content = JSON.stringify([input.fingerprint || '', input.expectedFingerprint || '']),
      known = (other) =>
        other === content ||
        fail(
          'DEPLOYMENT_CONFLICT',
          'This deployment ID was already used for another certificate. Use a new ID.',
        );
    if (this.active) {
      if (this.active.id !== id)
        fail('DEPLOYMENT_RUNNING', 'Another certificate deployment is running.');
      known(this.active.content);
      return this.active.promise;
    }
    const promise = this.run(actor, id, content, known, input, authorize);
    this.active = { id, content, promise };
    try {
      return await promise;
    } catch (error) {
      if (error.code)
        this.store.audit(actor, '', 'https.certificate.refused', {
          deploymentId: id,
          code: error.code,
        });
      throw error;
    } finally {
      this.active = null;
    }
  }
  async run(actor, id, content, known, input, authorize) {
    // The first pause lets deploy() mark this deployment as active before anything happens.
    await this.settleInterrupted();
    const existing = this.store.get(kind, id);
    if (existing && known(existing.content)) return publicDeployment(existing);
    this.assertIdle();
    const hostname = this.hostname();
    if (!hostname)
      fail('HOSTNAME_NOT_SET', 'Save the Console HTTPS address under Settings → Authentication.');
    const material = { pfx: Buffer.from(input.pfx, 'base64'), passphrase: input.password },
      canonical = material.pfx.toString('base64');
    let next;
    try {
      if (canonical !== input.pfx || material.pfx.length > 1024 ** 2) throw Error('encoding');
      next = await inspectMaterial(material);
    } catch (error) {
      if (/ too (?:small|weak)$/.test(error.message))
        fail(
          'CERTIFICATE_INVALID',
          'The PFX contains a key or a signature that is too weak. Use RSA with at least 2048 bits and SHA-256.',
          422,
        );
      fail(
        'CERTIFICATE_INVALID',
        'The PFX could not be opened. Check its password, its format and that it contains the private key.',
        422,
      );
    }
    if (input.fingerprint && input.fingerprint !== next.fingerprint)
      fail(
        'FINGERPRINT_MISMATCH',
        'The PFX contains another certificate than the fingerprint names.',
        422,
      );
    assertUsable(next, hostname, this.now());
    const config = this.config(),
      [served, saved] = await Promise.all([this.served(), this.saved(config)]);
    authorize();
    this.assertIdle();
    if (this.hostname() !== hostname)
      fail('HOSTNAME_MISMATCH', 'The Console HTTPS address changed in the meantime.', 422);
    const record = {
      id,
      deploymentId: id,
      actor,
      content,
      sequence: (this.deployments().at(-1)?.sequence || 0) + 1,
      fingerprint: next.fingerprint,
      previousFingerprint: served.fingerprint,
      file: `https-current-${randomUUID()}.pfx`,
      // The installer's file, or none if an early release put it in a folder of its own.
      previousFile:
        resolve(dirname(config.pfx)) === resolve(this.private) ? basename(config.pfx) : '',
    };
    if (served.fingerprint === next.fingerprint && saved.fingerprint === next.fingerprint)
      return publicDeployment(this.finish(record, 'installed'));
    if (input.expectedFingerprint && input.expectedFingerprint !== served.fingerprint)
      fail(
        'CERTIFICATE_CHANGED',
        'The console serves another certificate than expected. Read it again before replacing it.',
      );
    if (served.fingerprint !== saved.fingerprint)
      fail(
        'CERTIFICATE_CHANGED',
        'The certificate file of this console was changed outside of it. Restart FLYTIMP first.',
      );
    const started = this.store.transaction(() => {
      this.store.audit(actor, '', 'https.certificate.requested', {
        deploymentId: id,
        fingerprint: record.fingerprint,
        previousFingerprint: record.previousFingerprint,
      });
      return this.save(record, { state: 'installing', code: '' });
    });
    return publicDeployment(await this.install(started, config, material, saved.material));
  }
  async install(record, config, material, old) {
    const file = join(this.private, record.file),
      { previous: _stale, ...current } = config;
    let code = 'WRITE_FAILED',
      switched = false;
    try {
      await this.step('write');
      writeDurably(file, material.pfx, 'wx');
      if (!readFileSync(file).equals(material.pfx)) throw Error('The PFX file was not written.');
      await this.step('switch');
      this.saveConfig({
        ...this.addressed(current),
        pfx: file,
        passphrase: material.passphrase,
        previous: { pfx: config.pfx, passphrase: config.passphrase },
      });
      switched = true;
      code = 'LISTENER_CHECK_FAILED';
      await this.step('load');
      this.server.setSecureContext(material);
      await this.step('check');
      if ((await this.served()).fingerprint !== record.fingerprint)
        throw Error('The listener serves another certificate.');
    } catch (error) {
      console.error('Replacing the console certificate:', error.code || error.message);
      return this.restore(record, switched && current, old, code);
    }
    // The new certificate is live and a start loads it. settle() finishes what fails from here.
    try {
      await this.step('accept');
      this.savePublic((await this.served()).leaf);
      this.accept();
      await this.step('record');
      const installed = this.finish(record, 'installed');
      this.sweep();
      return installed;
    } catch (error) {
      console.error('Recording the console certificate:', error.code || error.message);
      this.settleLater();
      return record;
    }
  }
  /** Without `config`, server.json still names the previous certificate. */
  async restore(record, config, old, code) {
    try {
      // First what users see: a failure below must not keep the refused certificate in use.
      this.server.setSecureContext(old);
      await this.step('restore');
      if (config) this.saveConfig(this.addressed(config));
      const served = await this.served();
      if (served.fingerprint !== record.previousFingerprint)
        throw Error('The listener does not serve the previous certificate.');
      this.savePublic(served.leaf);
      this.retire(join(this.private, record.file));
      return this.finish(record, 'restored', code);
    } catch (error) {
      console.error('Restoring the console certificate:', error.code || error.message);
      return this.finish(record, 'failed', 'RESTORE_FAILED');
    }
  }
}
