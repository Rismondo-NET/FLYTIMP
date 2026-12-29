import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { tempDir } from './temp.js';
import { normalizeWinget } from '../server/catalogue.js';
import { recipeSchema } from '../server/domain.js';
import { updaterPolicies } from '../server/assignment-controls.js';

const catalogue = JSON.parse(readFileSync(resolve('catalog/registered-products.json'), 'utf8'));
test(
  'every bundled catalogue identity detects neutral EXE registration and rejects contradicting native payload',
  { skip: process.platform !== 'win32' },
  () => {
    const bundled = JSON.parse(readFileSync(resolve('catalog/evergreen.json'), 'utf8')).items;
    // Keep distinct duplicate controls even when no community index ships.
    const items = Array.from({ length: 20 }, (_, i) => ({
      id: 'Fixture.App' + i,
      name: 'Fixture App ' + (i % 10),
      publisher: 'Fixture',
    }));
    const count = bundled.length + items.length;
    const scratch = tempDir('catalogue-neutral-');
    writeFileSync(join(scratch, 'fixture.json'), JSON.stringify({ items }));
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/catalogue-neutral-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        scratch,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 900000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`CATALOGUE_NEUTRAL_PASSED ${count}\\b`));
    const evaluated = result.stdout.match(/distinct=(\d+); controls=(\d+); evaluated=(\d+)/);
    assert.ok(evaluated, result.stdout);
    const [, distinct, controls, probes] = evaluated.map(Number);
    assert.equal(controls, 8);
    assert.equal(probes, distinct + controls);
    assert.ok(probes < count, 'duplicate identities must not all be evaluated again');
  },
);
const architecture = z.enum(['x86', 'x64', 'arm64']);
const unique = (values) => new Set(values.map((v) => v.toLowerCase())).size === values.length;
const strings = z.array(z.string().trim().min(1)).min(1).refine(unique);
const https = z
  .string()
  .url()
  .refine((v) => {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password;
  });
const schema = z
  .array(
    z
      .object({
        name: z.string().trim().min(1),
        publisher: z.string().trim().min(1),
        registryKey: z
          .string()
          .min(1)
          .regex(/^[^\\/]+$/),
        binaryProductNames: strings,
        binaryCompanyName: z.string().trim().min(1),
        binaryFileName: z.string().regex(/^[^\\/]+\.exe$/i),
        versionSource: z.enum(['registration']),
        provenance: https,
        installer: z
          .object({
            wingetId: z.string().regex(/^[A-Za-z0-9]+(?:\.[A-Za-z0-9_-]+)+$/),
            type: z.enum(['inno', 'nullsoft', 'burn', 'exe', 'msi', 'wix']),
            sourceArchitectures: z
              .array(z.enum(['x86', 'x64', 'arm64', 'neutral']))
              .min(1)
              .refine(unique),
            applicationArchitectures: z.array(architecture).min(1).refine(unique),
            host: z.string().regex(/^[a-z0-9.-]+$/),
            pathPattern: z.string().refine((v) => {
              try {
                new RegExp(v);
                return v.startsWith('^/') && v.endsWith('$');
              } catch {
                return false;
              }
            }),
          })
          .strict()
          .optional(),
      })
      .strict(),
  )
  .refine(
    (rows) =>
      unique(rows.map((r) => r.registryKey)) && unique(rows.map((r) => r.name + '|' + r.publisher)),
  );

test('every reviewed registered product satisfies the catalogue schema', () => {
  assert.deepEqual(schema.parse(catalogue), catalogue);
  assert.throws(() => schema.parse([...catalogue, catalogue[0]]));
  for (const field of [
    'name',
    'registryKey',
    'binaryProductNames',
    'versionSource',
    'provenance',
  ]) {
    const rows = structuredClone(catalogue);
    delete rows[0][field];
    assert.throws(() => schema.parse(rows), field);
  }
  for (const patch of [
    { versionSource: 'unreviewed' },
    { provenance: 'http://example.invalid/product' },
    { binaryFileName: '../setup.exe' },
    { registryKey: 'Nested\\key' },
  ]) {
    const rows = structuredClone(catalogue);
    Object.assign(rows[0], patch);
    assert.throws(() => schema.parse(rows));
  }
});

test('every reviewed installer architecture rule uses exact identities and source URLs', () => {
  for (const entry of catalogue.filter((row) => row.installer)) {
    const rule = entry.installer;
    // Derive a matching URL from the catalogue's provenance product and numeric URL pattern.
    const path = rule.pathPattern
      .slice(1, -1)
      .replace(/\[0-9\]\+/g, '5')
      .replace(/\\\./g, '.');
    assert.ok(!/[\[\]()+?*\\]/.test(path), 'Extend URL fixture synthesis for this pattern');
    for (const source of rule.sourceArchitectures) {
      const base = {
        Architecture: source,
        InstallerType: rule.type,
        InstallerUrl: `https://${rule.host}${path}`,
        InstallerSha256: 'a'.repeat(64),
        ProductCode: entry.registryKey,
      };
      const manifest = {
        PackageIdentifier: rule.wingetId,
        PackageVersion: '5.7',
        Installers: [base],
      };
      assert.deepEqual(
        normalizeWinget(manifest)[0].applicationArchitectures,
        rule.applicationArchitectures,
      );
      for (const patch of [
        { ProductCode: 'Other' },
        { InstallerUrl: `https://unrelated.invalid${path}` },
        { InstallerUrl: base.InstallerUrl + '?changed=1' },
        { Architecture: 'unknown' },
        { InstallerType: 'portable' },
      ]) {
        assert.equal(
          normalizeWinget({ ...manifest, Installers: [{ ...base, ...patch }] })[0]
            .applicationArchitectures,
          undefined,
        );
      }
    }
  }
});

test('generator recipe, shortcut and updater catalogue schemas have unique identities and valid references', () => {
  const read = (file) => JSON.parse(readFileSync(resolve('catalog', file), 'utf8'));
  const recipes = read('recipes.json');
  for (const recipe of recipes) recipeSchema.parse(recipe);
  assert.ok(
    unique(
      recipes.map((recipe) =>
        [
          recipe.source,
          recipe.evergreenName || recipe.wingetId,
          recipe.architecture,
          JSON.stringify(recipe.filters || {}),
        ].join('|'),
      ),
    ),
  );
  const argument = z
    .object({
      key: z.string().min(1),
      value: z.string().optional(),
      excludeTask: z.string().min(1).optional(),
    })
    .strict()
    .refine((value) => (value.value !== undefined) !== !!value.excludeTask);
  const shortcuts = z
    .array(
      z
        .object({
          name: z.string().min(1),
          ids: strings.refine((ids) => ids.every((id) => /^(evergreen|winget):[^\s:]+$/.test(id))),
          msi: z
            .object({ key: z.string().regex(/^[A-Z_][A-Z0-9_]*$/), value: z.string() })
            .strict()
            .optional(),
          exe: argument.optional(),
          sources: z.array(https).min(1),
        })
        .strict()
        .refine((value) => !!(value.msi || value.exe)),
    )
    .parse(read('desktop-shortcuts.json'));
  assert.ok(unique(shortcuts.flatMap((row) => row.ids)));
  assert.ok(unique(updaterPolicies.map((row) => row.id)));
  for (const policy of updaterPolicies) {
    https.parse(policy.reference);
    assert.ok(
      policy.match.evergreen.length +
        policy.match.winget.length +
        policy.match.wingetPrefixes.length >
        0,
    );
    for (const ids of Object.values(policy.match)) assert.ok(unique(ids));
  }
});

test(
  'every catalogue entry generates and executes detection and eligibility for its synthetic installation',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('catalogue-conformance-');
    const ps = (file, args = []) =>
      spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', file, ...args], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60000,
      });
    const setup = ps(resolve('test/catalogue-conformance-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    const cases = JSON.parse(
      readFileSync(join(scratch, 'cases.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    assert.ok(cases.length >= catalogue.length * 4);
    for (const c of cases)
      for (const [kind, output, status] of [
        ['detection', c.detected ? 'Installed' : '', c.detected ? 0 : 1],
        ['requirement', c.eligible ? 'True' : 'False', 0],
      ]) {
        const result = ps(join(scratch, `${c.id}-${kind}.ps1`));
        assert.equal(result.status, status, c.name + result.stderr);
        assert.equal(result.stdout.trim(), output, c.name);
        assert.equal(result.stderr, '');
      }
  },
);
