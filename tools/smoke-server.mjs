// Run on the installed server. TLS is verified against its exported public certificate.
// The first-login credential is used locally and never printed.
import https from 'node:https';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { X509Certificate } from 'node:crypto';
const root = resolve(process.argv[2] || '.'),
  server = JSON.parse(readFileSync(join(root, 'data/private/server.json'), 'utf8'));
const cert = new X509Certificate(readFileSync(join(root, 'data/private/https-public.cer')));
const hostname = cert.subject.match(/CN=([^\n]+)/)[1];
let cookie = '',
  csrf = '';
function request(path, method = 'GET', data) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port: server.port,
        servername: hostname,
        ca: cert.toString(),
        path: '/api' + path,
        method,
        headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrf },
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            const value = JSON.parse(body);
            if (res.statusCode >= 400) throw new Error(value.error);
            resolve({ value, headers: res.headers });
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('HTTPS request timed out')));
    req.end(data === undefined ? undefined : JSON.stringify(data));
  });
}
console.log('HTTPS health:', (await request('/health')).value);
const password = readFileSync(join(root, 'data/private/first-login.txt'), 'utf8').match(
  /Password: (.+)/,
)?.[1];
if (!password)
  throw new Error('Initial credential has been rotated; use interactive sign-in for validation.');
const login = await request('/login', 'POST', { password });
cookie = login.headers['set-cookie'][0].split(';')[0];
csrf = login.value.csrf;
let state = (await request('/tenants/local/state')).value;
const catalogue = (await request('/catalogue?provider=winget&q=7zip.7zip')).value;
if (catalogue.winget) {
  if (process.argv.includes('--winget-build'))
    throw new Error(
      'The WinGet build needs the local list. Check the download status in Catalogue.',
    );
  console.log('The WinGet list has not loaded yet. The worker will retry automatically.');
} else if (!catalogue.items.some((i) => i.id === '7zip.7zip'))
  throw new Error('WinGet catalogue smoke check failed');
const fleet = (await request('/msp')).value,
  sets = (await request('/app-sets')).value,
  users = (await request('/users')).value;
const signing = (await request('/tenants/local/signing/certificates')).value;
console.log('Code signing certificate inventory:', signing.certificates.length);
console.log(
  'MSP features:',
  JSON.stringify({
    sources: catalogue.counts,
    appSets: sets.length,
    operators: users.length,
    customerWorkspaces: fleet.customers.length,
  }),
);
// Repair only the two known starter recipe defaults shipped during initial bootstrap.
for (const recipe of state.recipe) {
  let changed = false;
  if (recipe.evergreenName === 'MozillaFirefox' && recipe.filters.Channel === 'Release') {
    recipe.filters.Channel = 'Current';
    changed = true;
  }
  if (recipe.iconUrl.endsWith('/Microsoft-VisualStudioCode.png')) {
    recipe.iconUrl = recipe.iconUrl.replace(
      '/Microsoft-VisualStudioCode.png',
      '/Microsoft-VSCode.png',
    );
    changed = true;
  }
  if (changed) await request(`/tenants/local/recipes/${recipe.id}`, 'PUT', recipe);
}
let recipe = state.recipe.find((r) => r.evergreenName === 'GoogleChrome');
if (process.argv.includes('--winget-build')) {
  const inspected = (await request('/catalogue/winget/7zip.7zip/variants?architecture=x64')).value;
  const libraries = (await request('/library')).value;
  if (!libraries.some((l) => l.recipe.wingetId === '7zip.7zip'))
    await request('/library', 'POST', { recipe: inspected.draft });
  recipe = state.recipe.find((r) => r.wingetId === '7zip.7zip');
  if (!recipe) recipe = (await request('/tenants/local/recipes', 'POST', inspected.draft)).value;
}
if (process.argv.includes('--build') || process.argv.includes('--winget-build')) {
  let job = (await request(`/tenants/local/recipes/${recipe.id}/discover`, 'POST', {})).value;
  async function waitJob(id) {
    for (let count = 0; count < 180; count++) {
      await new Promise((r) => setTimeout(r, 5000));
      state = (await request('/tenants/local/state')).value;
      const job = state.job.find((j) => j.id === id);
      if (job?.status === 'succeeded') return job;
      if (['failed', 'interrupted'].includes(job?.status)) throw new Error(job.error);
    }
    throw new Error('Job did not finish within 15 minutes');
  }
  await waitJob(job.id);
  console.log('Installer discovery completed on the server.');
  job = (await request(`/tenants/local/recipes/${recipe.id}/build`, 'POST', {})).value;
  await waitJob(job.id);
  const build = state.build.find((b) => b.id === job.id);
  const evidence = {
    buildId: build.id,
    version: build.release.version,
    msi: build.msi,
    bytes: build.packageBytes,
    sha256: build.packageSha256,
    signature: build.signature,
    toolkitVersion: build.toolkitVersion,
    codeSigning: build.codeSigning,
    requirementSha256: build.requirementSha256,
    packagePath: build.packagePath,
    at: new Date().toISOString(),
  };
  writeFileSync(
    join(
      root,
      'data',
      process.argv.includes('--winget-build')
        ? 'server-winget-validation.json'
        : 'server-validation.json',
    ),
    JSON.stringify(evidence, null, 2),
  );
  console.log('Server package verified:', JSON.stringify(evidence));
}
await request('/logout', 'POST', {});
console.log('Authenticated API, tenant state and logout passed.');
