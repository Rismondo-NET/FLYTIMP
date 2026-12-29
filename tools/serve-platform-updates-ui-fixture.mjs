// Presentation fixture only: runs the real update view and app helpers with synthetic data.
// No application server, updater, credential storage, GitHub requests or dependencies.
// Usage: node tools/serve-platform-updates-ui-fixture.mjs
// Open the printed loopback URL with ?scenario=available|preparing|prepared|installing|
// reconnecting|recovery|failed|completed|current|blocked|unknown|recovering.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicRoot = resolve(root, 'public');
const scenarios = [
  'available',
  'preparing',
  'prepared',
  'installing',
  'reconnecting',
  'recovery',
  'failed',
  'completed',
  'current',
  'blocked',
  'unknown',
  'recovering',
  'maintenance',
  'maintenance-failed',
  'returning',
  'long-offline',
];

function between(source, start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  if (first < 0 || last < 0) throw Error('Fixture app helper marker missing: ' + start);
  return source.slice(first, last);
}

// Read helpers on every request so the fixture reflects current source edits.
// Keep the actual dialog markup, confirmation behavior and rendering helpers.
function helpers() {
  const source = readFileSync(resolve(publicRoot, 'app.js'), 'utf8');
  return [
    between(source, 'const $ =', 'let csrf'),
    between(source, 'function toast(', '/** @param {boolean} ready */'),
    between(source, 'const date =', '/** @param {string} id'),
    between(source, 'const button =', '/** @param {BrowserRecipe} recipe'),
    between(source, 'function modal(', "$('#close-modal').onclick"),
    between(source, 'async function perform(', 'function bind()'),
  ].join('\n');
}

// Inline browser function: all API calls resolve locally.
const fixtureBootstrap = String.raw`function fixtureBootstrap(scenario) {
  const candidate = {
    version: '0.41.1',
    key: 'fixture-release-key',
    name: 'FLYTIMP-0.41.1.zip',
    bytes: 14 * 1024 ** 2,
    publishedAt: '2026-10-03T10:39:00Z',
    url: 'https://github.com/Rismondo-NET/FLYTIMP/releases/tag/v0.41.1',
    notes:
      'Platform update improvements\n\nClearer installation progress, verified release assets, and safer recovery of interrupted updates.',
    sha256: '0236945736477cfa2e601d81b476447f2cb5101902e2b0b719f5a7d54afb7c6a',
  };
  const operation = (phase, step, extra = {}) => ({
    operationId: 'e3e1b5f2-cdac-4a17-a23e-054de39a3c32',
    version: candidate.version,
    phase,
    step,
    message: {
      download: 'Downloading the verified release archive.',
      verify: 'Checking the archive against the release checksum.',
      backup: 'Backing up the platform files and database.',
      install: 'Replacing the platform files with the prepared release.',
      restart: 'Restarting the FLYTIMP service.',
      health: 'Verifying the installed console assets before restarting the service.',
      recover: 'Verifying the matching backup and recovering the installation.',
    }[step],
    updatedAt: '2026-10-03T10:49:00Z',
    backup: null,
    failure: null,
    recovering: false,
    taskState: phase === 'installing' ? 'running' : 'stopped',
    recoveryAvailable: false,
    monitoringAvailable: true,
    ...extra,
  });
  const failure = {
    phase: 'installing',
    message: 'The update task stopped before reporting an outcome.',
    rollback: 'No verified rollback outcome recorded.',
    logExcerpt: '10:48:52 Backup verified.\n10:49:00 Replacing release files.\nThe update task stopped before reporting a final status.',
  };
  let data = {
    version: '0.41.0',
    repository: 'Rismondo-NET/FLYTIMP',
    supported: true,
    credentialConfigured: true,
    credentialSource: 'environment',
    checking: false,
    check: {
      candidate,
      status: 'available',
      message: 'A verified release asset is available.',
      checkedAt: '2026-10-03T10:49:00Z',
    },
    operation: null,
    blockers: [],
    jobs: [],
  };
  let offline = ['reconnecting', 'long-offline'].includes(scenario);
  const mutations = [];
  const timers = [];
  const clone = () => JSON.parse(JSON.stringify(data));
  if (scenario === 'preparing') data.operation = operation('preparing', 'download');
  if (['prepared', 'blocked'].includes(scenario))
    data.operation = operation('prepared', 'verify', {
      message: 'Release downloaded and verified. Ready to install.',
    });
  if (scenario === 'blocked')
    data.blockers = ['Wait for package and deployment jobs to finish.', 'Pause active rollouts.'];
  if (['installing', 'unknown', 'recovery', 'reconnecting'].includes(scenario))
    data.operation = operation('installing', scenario === 'reconnecting' ? 'restart' : 'install');
  if (scenario === 'unknown') data.operation.taskState = 'unknown';
  if (scenario === 'recovery')
    Object.assign(data.operation, {
      taskState: 'stopped',
      recoveryAvailable: true,
      message: failure.message,
      failure,
    });
  if (scenario === 'failed')
    data.operation = operation('failed', 'health', {
      message: 'The new release failed its health check. The previous release was restored.',
      failure: {
        ...failure,
        phase: 'health',
        message: 'The restarted service did not pass its health check.',
        rollback: 'Previous release and database restored and verified.',
      },
    });
  if (scenario === 'recovering')
    data.operation = operation('installing', 'recover', {
      recovering: true,
      failure,
      taskState: 'running',
    });
  if (['maintenance', 'maintenance-failed', 'returning'].includes(scenario)) {
    data.supported = false;
    data.maintenance = { active: true, observedAt: new Date().toISOString() };
    data.operation = operation(scenario === 'maintenance-failed' ? 'failed' : scenario === 'returning' ? 'completed' : 'installing', scenario === 'returning' ? 'restart' : 'backup');
    data.check = null;
    if (scenario === 'maintenance-failed') {
      data.operation.taskState = 'stopped';
      data.operation.message = 'The update stopped. Check or recover this operation on the server.';
    }
    if (scenario === 'returning') data.maintenance.outcomeVersion = candidate.version;
  }
  if (scenario === 'long-offline') {
    data.operation = operation('installing', 'backup');
    platformUpdateConnectionLost = true;
    platformUpdateDisconnectedAt = Date.now() - 305000;
  }
  if (scenario === 'completed') {
    data.version = candidate.version;
    data.operation = operation('completed', 'restart', {
      message: 'Platform updated. Reload the console to use the new version.',
    });
    data.check.candidate = null;
  }
  if (scenario === 'current') {
    data.check = {
      candidate: null,
      status: 'no_release',
      message: 'The installed version is current.',
      checkedAt: '2026-10-03T10:49:00Z',
    };
  }
  if (
    scenario === 'completed' &&
    performance.getEntriesByType('navigation')[0]?.type === 'reload'
  )
    document.querySelector('meta[name="factory-version"]').content = data.version;
  else document.querySelector('meta[name="factory-version"]').content = '0.41.0';

  const schedule = (delay, callback) => timers.push(setTimeout(callback, delay));
  const present = () => {
    platformUpdateData = clone();
    render();
  };
  const complete = () => {
    offline = false;
    delete data.maintenance;
    data.supported = true;
    data.version = candidate.version;
    data.check.candidate = null;
    data.operation = operation('completed', 'restart', {
      message: 'Platform updated. Reload the console to use the new version.',
    });
    history.replaceState(null, '', '?scenario=completed');
    present();
  };
  window.fixture = {
    scenario,
    mutations,
    snapshot: clone,
    setOffline(value) {
      offline = !!value;
    },
    setState(value) {
      timers.forEach(clearTimeout);
      data = { ...data, ...value };
      present();
    },
    async api(path, method = 'GET', body) {
      await new Promise((resolve) => setTimeout(resolve, method === 'GET' ? 70 : 700));
      if (method === 'GET') {
        if (path !== '/platform-updates') throw Error('Fixture has no API for ' + path);
        if (offline) throw Object.assign(Error('Failed to fetch'), { status: 503 });
        return clone();
      }
      mutations.push({ path, method, body });
      const active = ['preparing', 'installing'].includes(data.operation?.phase);
      if (path === '/platform-updates/check') {
        if (active) throw Object.assign(Error('An update operation is already running.'), { status: 409 });
        data.check = { ...data.check, candidate, status: 'available', message: 'A verified release asset is available.' };
      } else if (path === '/platform-updates/prepare') {
        if (active) throw Object.assign(Error('An update operation is already running.'), { status: 409 });
        data.operation = operation('preparing', 'download');
        schedule(1600, () => {
          data.operation = operation('preparing', 'verify');
          present();
        });
        schedule(3400, () => {
          data.operation = operation('prepared', 'verify', { message: 'Release downloaded and verified. Ready to install.' });
          present();
        });
      } else if (path === '/platform-updates/install') {
        if (data.operation?.phase !== 'prepared' || data.blockers.length)
          throw Object.assign(Error('Installation is not ready.'), { status: 409 });
        data.operation = operation('installing', 'backup');
        data.maintenance = { active: true, observedAt: new Date().toISOString() };
        data.supported = false;
        schedule(1800, () => {
          data.operation = operation('installing', 'install');
          present();
        });
        schedule(4000, () => {
          data.operation = operation('installing', 'health');
          present();
        });
        schedule(7000, () => {
          data.operation = operation('completed', 'restart');
          data.maintenance.outcomeVersion = candidate.version;
          present();
          offline = true;
          loadPlatformUpdates();
        });
        schedule(9300, complete);
      } else if (path === '/platform-updates/recover') {
        if (!data.operation?.recoveryAvailable)
          throw Object.assign(Error('Recovery is not available.'), { status: 409 });
        data.operation = operation('installing', 'recover', { recovering: true, failure });
        schedule(4000, complete);
      } else if (path === '/platform-updates/credential') {
        data.credentialConfigured = !body.confirmRemove;
        data.credentialSource = body.confirmRemove ? 'none' : 'console';
      } else throw Error('Fixture refuses unrecognized mutation: ' + path);
      return clone();
    },
  };
  return clone();
}`;

function html(scenario) {
  const shell = readFileSync(resolve(publicRoot, 'index.html'), 'utf8').replace(
    /<script\b[\s\S]*?<\/script\s*>/gi,
    '',
  );
  const bootstrap = `
    ${helpers()}
    let currentUser = { role: 'admin', user: 'admin', name: 'Local preview' };
    let state = { job: [] }, page = 'platform-updates', tenantId = 'local', toastTimer;
    const api = (path, method, body) => window.fixture.api(path, method, body);
    function showInstallationContextFailure() { return false; }
    function workspaceSection() { return { key: 'settings' }; }
    function render() {
      $('#main').innerHTML = platformUpdatesView();
      finishWorkspace();
      bindPlatformUpdates();
    }
    $('#shell').hidden = false;
    $('#customer-name').textContent = 'Local update preview';
    $('.operator').textContent = 'Simulated data';
    $('#logout').hidden = true;
    $('#close-modal').onclick = closeModal;
    $('#modal').addEventListener('click', (event) => {
      if (event.target === $('#modal')) closeModal();
    });
    const selector = document.createElement('select');
    selector.setAttribute('aria-label', 'Preview scenario');
    selector.innerHTML = ${JSON.stringify(scenarios.map((s) => `<option value="${s}">${s}</option>`).join(''))};
    selector.value = ${JSON.stringify(scenario)};
    selector.onchange = () => location.assign('/?scenario=' + selector.value);
    $('.header-actions').prepend(selector);
    document.querySelectorAll('nav a').forEach((anchor) => {
      anchor.href = '/?scenario=' + ${JSON.stringify(scenario)} + '#platform-updates';
      if (anchor.dataset.section === 'settings') anchor.classList.add('active');
    });
    document.querySelectorAll('[data-theme-option]').forEach((option) => {
      option.addEventListener('change', () => {
        document.documentElement.dataset.theme = option.value === 'light' ? 'light' : 'dark';
      });
    });
    document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') || 'dark';
  `;
  const tail = `<script>${bootstrap}</script>
    <script src="/ux-finish.js"></script>
    <script src="/platform-updates-ui.js"></script>
    <script>
      platformUpdateData = (${fixtureBootstrap})(${JSON.stringify(scenario)});
      render();
    </script>`;
  return shell.replace(/<\/body\s*>/i, tail + '</body>');
}

const mime = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};
const server = createServer((request, response) => {
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'",
  );
  if (request.method !== 'GET') {
    response.writeHead(405).end('This fixture has no server mutations.');
    return;
  }
  try {
    if (url.pathname === '/') {
      const selected = url.searchParams.get('scenario');
      const scenario = scenarios.includes(selected) ? selected : 'available';
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html(scenario));
      return;
    }
    const file = resolve(publicRoot, '.' + decodeURIComponent(url.pathname));
    if (!file.startsWith(publicRoot + sep)) {
      response.writeHead(403).end('Forbidden');
      return;
    }
    const contents = readFileSync(file);
    response.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream' });
    response.end(contents);
  } catch (error) {
    if (!response.headersSent) response.writeHead(404);
    response.end(String(error.message));
  }
});
server.listen(0, '127.0.0.1', () => {
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${port}/?scenario=available`,
      pid: process.pid,
      scenarios,
    }),
  );
});
process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
