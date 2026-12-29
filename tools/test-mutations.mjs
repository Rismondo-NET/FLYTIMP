import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const files = readdirSync('test')
  .filter(
    (name) =>
      name.endsWith('-mutations.test.js') ||
      [
        'running-app-review-round3.test.js',
        'running-app-protective-area.test.js',
        'running-app-protective-lock.test.js',
        'running-app-package-dependencies.test.js',
        'running-app-no-scheduler.test.js',
        'running-app-native-security.test.js',
        'running-app-golden-confinement.test.js',
        'running-app-waiting-conformance.test.js',
        'running-app-silent-generation.test.js',
        'running-app-catalogue.test.js',
        'installer-failure.test.js',
        'installer-failure-causality.test.js',
      ].includes(name),
  )
  .sort();
if (!files.length) throw new Error('No mutation suites found');
const result = spawnSync(
  process.execPath,
  ['--test', '--test-concurrency=1', ...files.map((name) => 'test/' + name)],
  {
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, FLYTIMP_FULL_MUTATIONS: '1' },
  },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
