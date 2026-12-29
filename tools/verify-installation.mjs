import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import https from 'node:https';
import { verifyReleaseDependencies } from './release-dependencies.mjs';
import { ImageStorage } from '../server/image-storage.js';
import { systemNow } from '../server/clock.js';
const [mode, root, hostname, ip] = process.argv.slice(2);
try {
  if (mode === 'dependencies') {
    console.log(`Verified ${verifyReleaseDependencies(root)} installed dependencies.`);
  } else if (mode === 'idle') {
    const { DatabaseSync } = await import('node:sqlite'),
      { updateBlockers } = await import('../server/platform-updates.js');
    const db = new DatabaseSync(join(root, 'data/factory.sqlite'), { readOnly: true });
    const images = new ImageStorage(db);
    try {
      const store = {
        now: systemNow,
        all: (kind) =>
          db
            .prepare('SELECT body,tenant FROM records WHERE kind=?')
            .all(kind)
            .map((row) => images.decode(kind, row)),
      };
      const blockers = updateBlockers(store, {}, {});
      const update = store.all('platformUpdate').find((r) => r.id === 'current');
      if (update) {
        const stateFile = join(
          root,
          'data/private/platform-updates',
          update.operationId,
          'state.json',
        );
        const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : update;
        const own =
          process.argv[4] === '--operation' &&
          process.argv[5] === update.operationId &&
          state.operationId === update.operationId &&
          state.phase === 'installing';
        if (!own && ['preparing', 'installing'].includes(state.phase))
          blockers.push('A platform update is active.');
      }
      if (blockers.length) throw Error('Platform work is active.');
      console.log('Platform work is idle.');
    } finally {
      db.close();
    }
  } else {
    const pending = join(root, 'data/private/server.pending.json');
    const config = JSON.parse(
      readFileSync(
        mode === 'certificate' && existsSync(pending)
          ? pending
          : join(root, 'data/private/server.json'),
        'utf8',
      ).replace(/^\uFEFF/, ''),
    );
    const cert = new X509Certificate(readFileSync(join(root, 'data/private/https-public.cer')));
    if (
      !cert.checkHost(hostname) ||
      (ip && !cert.checkIP(ip)) ||
      Date.parse(cert.validFrom) > Date.now() ||
      Date.parse(cert.validTo) <= Date.now() + 86400000
    )
      throw Error('Certificate does not cover the requested address or validity period.');
    createSecureContext({ pfx: readFileSync(config.pfx), passphrase: config.passphrase });
    if (mode === 'certificate') console.log('Certificate names, validity and PFX verified.');
    else if (mode === 'health') {
      const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
      const check = () =>
        new Promise((resolve, reject) => {
          const request = https.get(
            {
              hostname: '127.0.0.1',
              port: config.port,
              servername: hostname,
              ca: cert.toString(),
              allowPartialTrustChain: true,
              rejectUnauthorized: true,
              path: '/api/health',
            },
            (res) => {
              let data = '';
              res.setEncoding('utf8');
              res.on('data', (part) => {
                data += part;
                if (data.length > 8192)
                  request.destroy(Error('Health response exceeded the limit.'));
              });
              res.on('error', reject);
              res.on('end', () => {
                try {
                  const health = JSON.parse(data);
                  if (
                    res.statusCode !== 200 ||
                    health.status !== 'ok' ||
                    health.version !== version
                  )
                    throw Error('Unexpected health response.');
                  resolve();
                } catch (error) {
                  reject(error);
                }
              });
            },
          );
          request.on('error', reject);
          request.setTimeout(3000, () => request.destroy(Error('HTTPS health request timed out.')));
        });
      let ready = false;
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          await check();
          ready = true;
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
      if (!ready)
        throw Error(
          'The HTTPS listener did not become healthy with the expected certificate and version.',
        );
      console.log('HTTPS health, certificate and installed version verified.');
    } else throw Error('Unknown installation check.');
  }
} catch {
  console.error(
    mode === 'dependencies'
      ? 'Bundled dependencies do not match the lockfile.'
      : `Installation ${mode} check failed. Review the hostname, certificate, listener and expected version.`,
  );
  process.exitCode = 1;
}
