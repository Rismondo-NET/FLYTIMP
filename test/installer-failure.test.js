import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { buildKeyInputs } from '../server/reuse.js';

test('reviewed failure catalogue validates every engine and invalidates build reuse', () => {
  const rule = z
    .object({
      id: z.string().regex(/^[a-z0-9-]{1,64}$/),
      exitCodes: z
        .array(
          z
            .number()
            .int()
            .min(-2147483648)
            .max(2147483647)
            .refine((code) => ![0, 1602, 1618, 1641, 1707, 3010].includes(code)),
        )
        .min(1)
        .max(8),
      noneOf: z.array(z.string().min(8).max(256)).max(8).optional(),
      failureActions: z
        .array(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/))
        .min(1)
        .max(8)
        .optional(),
      wrapperActions: z
        .array(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/))
        .max(8)
        .optional(),
      requireGuardedExecutable: z.boolean().optional(),
      terminal: z
        .object({
          start: z.string().min(8).max(256),
          end: z.string().min(8).max(256),
          after: z.string().min(8).max(256),
          rejectBetween: z.array(z.string().min(8).max(256)).max(8),
        })
        .strict()
        .optional(),
      allOf: z
        .array(
          z
            .string()
            .min(8)
            .max(256)
            .regex(/^[^\p{Cc}]+$/u),
        )
        .min(1)
        .max(8),
    })
    .strict();
  const schema = z
    .object({
      schemaVersion: z.literal(1),
      engines: z
        .array(
          z
            .object({
              engine: z.enum(['inno', 'msi', 'burn', 'nullsoft']),
              rollbackClass: z.enum(['non-transactional-exe', 'transactional-msi']),
              provenance: z.array(z.string().url().startsWith('https://')).min(1),
              notes: z.string().min(1),
              rules: z.array(rule).max(16),
            })
            .strict(),
        )
        .length(4),
    })
    .strict();
  const catalogue = schema.parse(
    JSON.parse(readFileSync('catalog/installer-failure-signatures.json', 'utf8')),
  );
  assert.equal(new Set(catalogue.engines.map((x) => x.engine)).size, 4);
  assert.deepEqual(Object.fromEntries(catalogue.engines.map((x) => [x.engine, x.rollbackClass])), {
    inno: 'non-transactional-exe',
    msi: 'transactional-msi',
    burn: 'non-transactional-exe',
    nullsoft: 'non-transactional-exe',
  });
  assert.equal(catalogue.engines.find((x) => x.engine === 'nullsoft').rules.length, 0);
  const root = tempDir('failure-reuse-');
  mkdirSync(join(root, 'catalog'));
  const before = buildKeyInputs(root);
  writeFileSync(join(root, 'catalog/installer-failure-signatures.json'), JSON.stringify(catalogue));
  assert.notDeepEqual(buildKeyInputs(root), before);
  const withCatalogue = buildKeyInputs(root);
  mkdirSync(join(root, 'powershell'));
  writeFileSync(join(root, 'powershell/RunningAppRollback.ps1'), '# independent recovery helper');
  assert.notDeepEqual(buildKeyInputs(root), withCatalogue);
});

windowsTest('engine failures use bounded logs, guarded evidence and native exit semantics', () => {
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/installer-failure-fixture.ps1'),
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('installer-failure-'),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /INSTALLER_FAILURE_CHECKS_PASSED/);
});
