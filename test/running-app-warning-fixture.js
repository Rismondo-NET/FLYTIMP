import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { z } from 'zod';
import { consoleFormatSource } from './browser-source.js';

const [kind, file] = process.argv.slice(2);
let source = readFileSync(file, 'utf8');
const context = vm.createContext({ z, readFileSync, URL, esc: (value) => String(value ?? '') });
if (kind === 'server') {
  source = source
    .replace(/^import .*?;\r?\n/gm, '')
    .replaceAll('export ', '')
    .replaceAll(
      'import.meta.url',
      JSON.stringify(pathToFileURL(resolve('server/running-app.js')).href),
    );
  vm.runInContext(source, context);
  const preview = context.runningAppPreview(
    { enabled: true, processes: [{ name: 'fixture' }], install: { behavior: 'prompt' } },
    'NonInteractive',
  );
  assert.ok(
    preview.warnings.join(' ').includes('NonInteractive never prompts'),
    'REVIEW_SERVER_NONINTERACTIVE_WARNING_MISSING',
  );
} else {
  assert.equal(kind, 'ui');
  vm.runInContext(consoleFormatSource + source, context);
  const warning = context.runningAppWarnings(
    { enabled: true, install: { behavior: 'prompt' } },
    'NonInteractive',
  );
  assert.ok(
    warning.includes('NonInteractive never prompts'),
    'REVIEW_UI_NONINTERACTIVE_WARNING_MISSING',
  );
}
