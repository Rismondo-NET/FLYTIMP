// Run locally on the installed VM. GET checks only; login/logout are the only API writes.
// Usage: node tools/verify-release.mjs C:\FLYTIMP 0.10.0
//        [--tenant local] [--optional-api /tenants/local/software-discovery]
import { releaseExtraFiles } from '../server/platform-release.js';
import https from 'node:https';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { X509Certificate } from 'node:crypto';

const args = process.argv.slice(2);
if (args.includes('--help') || args.length < 2) {
  console.log(
    'Usage: node tools/verify-release.mjs <installed-root> <expected-version> [--tenant <id>] [--optional-api <path-under-api>]',
  );
  console.log(
    'Writes data/release-verification.json. Performs no package, discovery, deployment or configuration changes.',
  );
  process.exit(args.includes('--help') ? 0 : 2);
}
const root = resolve(args[0]),
  expectedVersion = args[1],
  optionalPaths = [];
let tenantId = 'local';
for (let i = 2; i < args.length; i++) {
  if (args[i] === '--tenant' && args[i + 1]) tenantId = args[++i];
  else if (args[i] === '--optional-api' && args[i + 1]) {
    const path = args[++i];
    if (
      !/^\/[A-Za-z0-9_/?=&.%:-]+$/.test(path) ||
      path.startsWith('//') ||
      path.includes('..') ||
      path.startsWith('/api/')
    )
      throw Error('Optional API paths must start with one slash beneath /api.');
    optionalPaths.push(path);
  } else throw Error('Unknown or incomplete verification argument. Use --help.');
}
const evidence = {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  expectedVersion,
  status: 'failed',
  tlsVerified: false,
  authentication: 'not-checked',
  checks: [],
  counts: {},
};
const output = join(root, 'data', 'release-verification.json'),
  deadline = Date.now() + 120000;
let cookie = '',
  csrf = '',
  cert,
  hostname,
  port;
const issue = (code, status) => Object.assign(Error(code), { code, status });
const safeError = (e) => ({
  code: /^[A-Z0-9_]+$/.test(e.code || '') ? e.code : 'VERIFICATION_FAILED',
  ...(Number.isInteger(e.status) ? { httpStatus: e.status } : {}),
});

function request(path, method = 'GET', data, logout = false) {
  const timeout = logout ? 5000 : Math.min(20000, deadline - Date.now());
  if (timeout <= 0) return Promise.reject(issue('TOTAL_TIMEOUT'));
  return new Promise((fulfill, reject) => {
    let timer;
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        servername: hostname,
        ca: cert.toString(),
        rejectUnauthorized: true,
        path: '/api' + path,
        method,
        headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrf },
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 16 * 1024 * 1024) req.destroy(issue('RESPONSE_TOO_LARGE'));
          else chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          clearTimeout(timer);
          if (res.statusCode >= 400) return reject(issue('HTTP_ERROR', res.statusCode));
          try {
            fulfill({
              value: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              headers: res.headers,
            });
          } catch {
            reject(issue('INVALID_JSON', res.statusCode));
          }
        });
      },
    );
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    timer = setTimeout(() => req.destroy(issue('REQUEST_TIMEOUT')), timeout);
    req.end(data === undefined ? undefined : JSON.stringify(data));
  });
}

async function check(name, path, validate, optional = false) {
  try {
    const { value } = await request(path);
    if (validate && !validate(value)) throw issue('UNEXPECTED_RESPONSE');
    evidence.checks.push({ name, status: 'passed' });
    return value;
  } catch (e) {
    if (optional && e.status === 404) {
      evidence.checks.push({ name, status: 'unavailable', httpStatus: 404 });
      return null;
    }
    evidence.checks.push({ name, status: 'failed', ...safeError(e) });
    throw e;
  }
}

try {
  const extras = releaseExtraFiles(
    root,
    JSON.parse(readFileSync(join(root, 'release-manifest.json'), 'utf8')),
  );
  if (extras.length) throw issue('EXTRA_RELEASE_FILES');
  const config = JSON.parse(readFileSync(join(root, 'data', 'private', 'server.json'), 'utf8'));
  cert = new X509Certificate(readFileSync(join(root, 'data', 'private', 'https-public.cer')));
  hostname =
    cert.subjectAltName?.match(/(?:^|, )DNS:([^,]+)/)?.[1] ||
    cert.subject.match(/(?:^|\n)CN=([^\n]+)/)?.[1];
  port = Number(config.port || 5173);
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535)
    throw issue('INVALID_TLS_CONFIGURATION');
  const health = await check('health', '/health', (v) => v.status === 'ok');
  evidence.tlsVerified = true;
  evidence.actualVersion = health.version;
  if (health.version !== expectedVersion) throw issue('VERSION_MISMATCH');
  evidence.checks.push({ name: 'expected-version', status: 'passed' });

  let password;
  try {
    password = readFileSync(join(root, 'data', 'private', 'first-login.txt'), 'utf8')
      .match(/^Password: (.+)$/m)?.[1]
      .trimEnd();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (!password) {
    evidence.authentication = 'skipped-credential-unavailable';
    throw issue('INTERACTIVE_SIGN_IN_REQUIRED');
  }
  let login;
  try {
    login = await request('/login', 'POST', { username: 'admin', password });
  } catch (e) {
    evidence.authentication = 'failed';
    if ([400, 401, 403].includes(e.status)) throw issue('INTERACTIVE_SIGN_IN_REQUIRED', e.status);
    throw e;
  } finally {
    password = undefined;
  }
  cookie =
    login.headers['set-cookie']?.find((x) => x.startsWith('factory_session='))?.split(';')[0] || '';
  csrf = login.value.csrf || '';
  if (!cookie || !csrf) throw issue('INVALID_LOGIN_RESPONSE');
  evidence.authentication = 'passed';
  await check(
    'session',
    '/session',
    (v) => typeof v.user === 'string' && typeof v.role === 'string',
  );
  const tenants = await check('tenants', '/tenants', Array.isArray);
  evidence.counts.tenants = tenants.length;
  if (!tenants.some((t) => t.id === tenantId)) throw issue('SELECTED_TENANT_UNAVAILABLE');
  const base = '/tenants/' + encodeURIComponent(tenantId);
  const state = await check(
    'tenant-state',
    base + '/state',
    (v) =>
      Array.isArray(v.recipe) &&
      Array.isArray(v.build) &&
      Array.isArray(v.job) &&
      Array.isArray(v.publication),
  );
  for (const kind of ['recipe', 'build', 'job', 'publication'])
    evidence.counts[kind] = state[kind].length;
  const profileShape = state.recipe.every(
    (r) =>
      typeof r.profileName === 'string' &&
      r.profileName.length > 0 &&
      typeof r.applicationId === 'string' &&
      typeof r.isDefaultProfile === 'boolean',
  );
  evidence.checks.push({ name: 'named-profile-state', status: profileShape ? 'passed' : 'failed' });
  if (!profileShape) throw issue('PROFILE_MIGRATION_INCOMPLETE');
  const catalogue = await check('catalogue', '/catalogue?limit=1', (v) => Array.isArray(v.items));
  evidence.counts.catalogueSample = catalogue.items.length;
  const readiness = await check(
    'tenant-readiness',
    base + '/readiness',
    (v) =>
      Array.isArray(v.recipes) &&
      Array.isArray(v.scenarios) &&
      typeof v.policy?.enabled === 'boolean',
  );
  evidence.counts.readinessRecipes = readiness.recipes.length;
  if (state.build.length)
    await check(
      'build-readiness',
      base + '/builds/' + encodeURIComponent(state.build[0].id) + '/readiness',
      (v) => Array.isArray(v.matrix) && Array.isArray(v.invalidation),
    );
  else evidence.checks.push({ name: 'build-readiness', status: 'skipped-no-builds' });
  for (const [index, path] of optionalPaths.entries())
    await check(
      'optional-api-' + (index + 1),
      path,
      (v) => v !== null && typeof v === 'object',
      true,
    );
  evidence.status = 'passed';
} catch (e) {
  evidence.error = safeError(e);
  evidence.status = e.code === 'INTERACTIVE_SIGN_IN_REQUIRED' ? 'partial' : 'failed';
} finally {
  if (cookie) {
    try {
      await request('/logout', 'POST', {}, true);
      evidence.checks.push({ name: 'logout', status: 'passed' });
    } catch (e) {
      evidence.checks.push({ name: 'logout', status: 'failed', ...safeError(e) });
      evidence.status = 'failed';
    }
  }
  cookie = '';
  csrf = '';
  evidence.completedAt = new Date().toISOString();
  try {
    writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  } catch {
    console.error('Could not write verification evidence.');
    evidence.status = 'failed';
  }
  console.log(JSON.stringify(evidence, null, 2));
  if (
    evidence.authentication === 'skipped-credential-unavailable' ||
    evidence.error?.code === 'INTERACTIVE_SIGN_IN_REQUIRED'
  )
    console.log('Authenticated checks require interactive sign-in; no password was reset.');
  process.exitCode = evidence.status === 'passed' ? 0 : evidence.status === 'partial' ? 2 : 1;
}
