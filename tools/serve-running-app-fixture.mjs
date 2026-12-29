// Isolated visual fixture: actual UI modules, disposable local store, no worker or external services.
import express from 'express';
import { readFileSync, rmSync } from 'node:fs';
import { join, resolve, relative, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../server/store.js';
import { recipeSchema, defaults } from '../server/domain.js';
import { runningAppSettings, saveRunningAppSettings } from '../server/running-app-settings.js';
import { effectiveRunningApp } from '../server/running-app-defaults.js';
import { classifyFailure } from '../server/update-failure-classes.js';
import { tempDir } from '../test/temp.js';
import { browserDeclarations } from '../test/browser-source.js';

const now = () => Date.parse('2026-10-15T12:00:00Z');
const dataDir = tempDir('factory-running-app-');
const store = new Store(join(dataDir, 'preview.sqlite'), { now });
const tenant = store.put('tenant', {
  id: 'preview',
  settings: defaults,
  directoryId: 'preview-directory',
});
store.put('user', { id: 'preview-admin', name: 'Preview administrator' });
const recipe = recipeSchema.parse(JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0]);
const classification = classifyFailure({ errorCode: 1602 });
const issue = {
  id: 'waiting-preview',
  directoryId: tenant.directoryId,
  application: recipe.name,
  version: '2.0',
  class: 'waiting',
  classTitle: classification.title,
  classification,
  status: 'open',
  deviceCount: 3,
  reportingDeviceCount: 10,
  waitingDays: 30,
  installContext: 'system',
  firstSeenAt: new Date(now() - 30 * 86400000).toISOString(),
  lastSeenAt: new Date(now()).toISOString(),
  evidenceAt: new Date(now()).toISOString(),
  codes: ['0x80070642'],
  samples: [],
};
const app = express();
app.use(express.json());
app.get('/', (_req, res) =>
  res.type('html')
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Running applications preview</title>
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/workspace.css"><link rel="stylesheet" href="/status-chips.css"><link rel="stylesheet" href="/ux-finish.css">
<script src="/fixture-client.js" defer></script><script src="/running-app-ui.js" defer></script><script src="/update-health-ui.js" defer></script></head>
<body><main class="view"><h1>Running applications preview</h1><p>Isolated representative data. No packages, external services or real customer settings are changed.</p>
<nav class="actions"><a href="#recipe">Recipe editor</a><a href="#running-app-settings">Customer setting</a><button id="fixture-waiting" type="button">Open waiting issue drawer</button></nav><div id="fixture-content"></div><p id="fixture-status" role="status"></p></main>
<dialog id="modal"><div id="modal-body"></div></dialog></body></html>`),
);
app.get('/fixture-client.js', (_req, res) =>
  res
    .type('js')
    .send(
      browserDeclarations(readFileSync('public/app.js', 'utf8'), ['date']) +
        '\n' +
        readFileSync('tools/running-app-fixture-client.js', 'utf8'),
    ),
);
app.get('/fixture-data', (_req, res) =>
  res.json({ recipe, tenant, setting: runningAppSettings(store, tenant), issue }),
);
app.post('/running-app/preview', (req, res) =>
  res.json(
    effectiveRunningApp(
      req.body.recipe,
      runningAppSettings(store, tenant).setting,
      req.body.settings,
    ),
  ),
);
app.put('/tenants/preview/running-app/settings', (req, res) =>
  res.json(saveRunningAppSettings(store, tenant, req.body, 'preview-admin')),
);
app.get('/tenants/preview/update-health/issues/waiting-preview', (_req, res) => res.json(issue));
app.use(express.static(resolve('public')));
app.use((error, _req, res, _next) =>
  res.status(error.status || 400).json({ error: error.message }),
);
const server = app.listen(Number(process.env.RUNNING_APP_FIXTURE_PORT || 4329), '127.0.0.1', () => {
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  console.log(JSON.stringify({ url: `http://127.0.0.1:${address.port}`, port: address.port }));
});
let closing = false;
function close() {
  if (closing) return;
  closing = true;
  server.close(() => {
    store.close();
    const target = resolve(dataDir),
      rel = relative(resolve(tmpdir()), target);
    if (
      !rel ||
      rel.startsWith('..') ||
      rel.includes('/') ||
      rel.includes('\\') ||
      !basename(target).startsWith('factory-running-app-')
    )
      throw Error('Unsafe preview cleanup target');
    rmSync(target, { recursive: true, force: true });
    process.exit(0);
  });
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
process.stdin.on('data', (chunk) => {
  if (String(chunk).trim() === 'stop') close();
});
setTimeout(close, 15 * 60 * 1000).unref();
