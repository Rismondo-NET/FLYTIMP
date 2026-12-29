// Verify served release assets over certificate-validated HTTPS without authenticating.
// Usage: node tools/verify-release-assets.mjs <installed-root> <expected-version> [private-validation-port]
import https from 'node:https';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { X509Certificate, createHash } from 'node:crypto';
const [target, version, privatePort] = process.argv.slice(2);
if (!target || !/^\d+\.\d+\.\d+$/.test(version || ''))
  throw Error('Supply installed root and expected semantic version');
if (
  privatePort !== undefined &&
  (!/^\d+$/.test(privatePort) || Number(privatePort) < 1 || Number(privatePort) > 65535)
)
  throw Error('Supply a valid private validation port');
const root = resolve(target),
  manifest = JSON.parse(readFileSync(join(root, 'release-manifest.json')).toString('utf8')),
  config = JSON.parse(readFileSync(join(root, 'data/private/server.json')).toString('utf8'));
if (manifest.version !== version) throw Error('Installed manifest version mismatch');
const cert = new X509Certificate(readFileSync(join(root, 'data/private/https-public.cer'))),
  hostname =
    cert.subjectAltName?.match(/(?:^|, )DNS:([^,]+)/)?.[1] ||
    cert.subject.match(/(?:^|\n)CN=([^\n]+)/)?.[1];
const evidence = { version, checkedAt: new Date().toISOString(), tlsVerified: true, checks: [] };
for (const entry of manifest.files.filter((f) =>
  /^public\/[a-zA-Z0-9_/-]+\.(?:html|js|css|svg|png|webmanifest)$/.test(f.path),
)) {
  const asset = entry.path.slice(7);
  const bytes = await new Promise((fulfill, reject) => {
    const req = https.get(
      {
        hostname: '127.0.0.1',
        port: privatePort === undefined ? config.port : Number(privatePort),
        servername: hostname,
        ca: cert.toString(),
        allowPartialTrustChain: true,
        rejectUnauthorized: true,
        path: '/' + asset,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(Error('HTTP ' + res.statusCode + ' for ' + asset));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (b) => {
          size += b.length;
          if (size > 8 * 1024 * 1024) req.destroy(Error('Asset exceeds verification limit'));
          else chunks.push(b);
        });
        res.on('error', reject);
        res.on('end', () => fulfill(Buffer.concat(chunks)));
      },
    );
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(Error('Asset request timed out')));
  });
  if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256.toLowerCase())
    throw Error('Served asset mismatch: ' + asset);
  if (asset === 'index.html' && !bytes.includes('name="factory-version" content="' + version + '"'))
    throw Error('HTML version marker mismatch');
  evidence.checks.push({ path: asset, status: 'passed' });
}
if (!evidence.checks.some((c) => c.path === 'index.html'))
  throw Error('Manifest has no index.html');
evidence.status = 'passed';
writeFileSync(
  join(root, 'data', 'release-' + version.replaceAll('.', '') + '-assets.json'),
  JSON.stringify(evidence, null, 2) + '\n',
);
console.log(JSON.stringify(evidence));
