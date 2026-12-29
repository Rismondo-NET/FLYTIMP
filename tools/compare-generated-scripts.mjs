// Read-only baseline snapshot and exact generated-byte comparison. Never invokes an installer.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
// This manual historical comparison requires an explicitly selected, locally available baseline.
if (!process.argv[2])
  throw Error('Usage: node tools/compare-generated-scripts.mjs <fetched-base-commit>');
const base = process.argv[2],
  root = resolve('.'),
  out = resolve('output/script-comparison'),
  snapshot = join(out, 'baseline-source');
const sha = execFileSync('git', ['rev-parse', '--verify', base + '^{commit}'], {
  encoding: 'utf8',
}).trim();
for (const file of execFileSync(
  'git',
  ['ls-tree', '-r', '--name-only', sha, '--', 'powershell', 'catalog'],
  { encoding: 'utf8' },
)
  .trim()
  .split('\n')) {
  const target = join(snapshot, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(
    target,
    execFileSync('git', ['show', sha + ':' + file], { maxBuffer: 8 * 1024 ** 2 }),
  );
}
for (const variant of ['baseline', 'current'])
  for (const kind of ['output', 'generation']) {
    const scratch = mkdtempSync(join(tmpdir(), 'factory-script-' + kind + '-'));
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(root, 'test/script-' + kind + '-fixture.ps1'),
        '-Workspace',
        root,
        '-CoreRoot',
        variant === 'baseline' ? snapshot : root,
        '-Scratch',
        scratch,
        kind === 'output' ? '-Output' : '-EvidenceOutput',
        join(out, kind + '-' + variant + '.json'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
    );
    if (result.status !== 0) throw Error(result.stdout + '\n' + result.stderr);
  }
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex'),
  rows = [];
for (const [group, encoding] of /** @type {[string, BufferEncoding][]} */ ([
  ['output', 'utf8'],
  ['generation', 'base64'],
])) {
  const read = (variant) =>
      JSON.parse(
        readFileSync(join(out, group + '-' + variant + '.json'), 'utf8').replace(/^\uFEFF/, ''),
      ),
    before = read('baseline'),
    after = read('current');
  for (const name of Object.keys(before)) {
    const a = Buffer.from(before[name], encoding),
      b = Buffer.from(after[name], encoding),
      equal = a.equals(b);
    rows.push({ name: group + '/' + name, equal, beforeSha256: hash(a), afterSha256: hash(b) });
    // Leave the actual bytes available for git diff --no-index; no newline/BOM normalization.
    for (const [variant, bytes] of [
      ['before', a],
      ['after', b],
    ])
      writeFileSync(join(out, group + '-' + name + '-' + variant + '.txt'), bytes);
  }
}
writeFileSync(join(out, 'comparison.json'), JSON.stringify({ base: sha, rows }, null, 2) + '\n');
console.log(
  rows
    .map((row) => row.name + ': ' + (row.equal ? 'byte-identical' : 'changed; review byte diff'))
    .join('\n'),
);
