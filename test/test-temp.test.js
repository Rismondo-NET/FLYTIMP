import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Folders made through tempDir() are removed when the test process exits; `npm run test:temp` checks the rest.
test('tests create temporary folders only through test/temp.js', () => {
  const direct = new RegExp('mkdtemp' + '(?:Sync)?\\s*\\(');
  assert.deepEqual(
    readdirSync('test').filter(
      (f) =>
        /\.m?js$/.test(f) && f !== 'temp.js' && direct.test(readFileSync(join('test', f), 'utf8')),
    ),
    [],
  );
});
