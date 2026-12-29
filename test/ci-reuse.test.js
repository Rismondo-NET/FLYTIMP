import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { tempDir } from './temp.js';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { findTestedRun, proofName } from '../tools/find-tested-run.mjs';
import { documentationOnly, editedFiles, testFiles } from '../tools/ci-scope.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const sha = 'a'.repeat(40),
  head = 'b'.repeat(40),
  tree = 'c'.repeat(40);
const source = { event: 'push', ref: 'refs/heads/main', sha, tree, repositoryId: '7' };

function github() {
  return {
    pulls: [
      {
        number: 12,
        merged_at: '2026-01-01T00:00:00Z',
        merge_commit_sha: sha,
        base: { ref: 'main', repo: { id: 7 } },
        head: { ref: 'feature', sha: head, repo: { id: 7 } },
      },
    ],
    run: {
      id: 99,
      run_attempt: 2,
      path: '.github/workflows/ci.yml',
      event: 'pull_request',
      head_sha: head,
      head_branch: 'feature',
      repository: { id: 7 },
      pull_requests: [
        {
          number: 12,
          base: { ref: 'main', repo: { id: 7 } },
          head: { sha: head, repo: { id: 7 } },
        },
      ],
      head_repository: { id: 7 },
      status: 'completed',
      conclusion: 'success',
      run_started_at: '2026-01-01T00:00:00Z',
    },
    jobs: [
      { name: 'Windows / Node.js 24', conclusion: 'success' },
      { name: proofName(12, tree), conclusion: 'success' },
    ],
  };
}

const now = Date.parse('2026-01-01T12:00:00Z');
const find = (data, from = source) =>
  findTestedRun(
    from,
    async (path) => {
      if (path === `commits/${sha}/pulls`) return data.pulls;
      if (path.startsWith('actions/workflows/ci.yml/runs?')) {
        assert.match(path, new RegExp(`head_sha=${head}`));
        assert.doesNotMatch(path, /status=/);
        return { workflow_runs: data.run ? [data.run] : [] };
      }
      assert.equal(path, 'actions/runs/99/attempts/2/jobs?per_page=100');
      return { total_count: data.total ?? data.jobs.length, jobs: data.jobs };
    },
    now,
  );

test('main reuses the pull request run that passed the identical tree', async () => {
  assert.equal(await find(github()), 99);
});

test('main reuses the run when GitHub leaves the association empty', async () => {
  const empty = (change = () => {}) => {
    const data = github();
    data.run.pull_requests = [];
    change(data);
    return find(data);
  };
  assert.equal(await empty(), 99);
  for (const [name, change] of Object.entries({
    fork: (d) => (d.run.head_repository.id = 8),
    'deleted fork': (d) => (d.run.head_repository = null),
    'other branch': (d) => (d.run.head_branch = 'other'),
    'other commit': (d) => (d.run.head_sha = sha),
    'proof of another PR': (d) => (d.jobs[1].name = proofName(13, tree)),
    'proof of another tree': (d) => (d.jobs[1].name = proofName(12, head)),
  }))
    assert.equal(await empty(change), null, name);
});

test('main runs the suite whenever the evidence is missing or different', async () => {
  const cases = {
    'direct push': (d) => (d.pulls = []),
    'ambiguous pull request': (d) => d.pulls.push(d.pulls[0]),
    'not merged': (d) => (d.pulls[0].merged_at = null),
    'other merge commit': (d) => (d.pulls[0].merge_commit_sha = head),
    'other base': (d) => (d.pulls[0].base.ref = 'next'),
    fork: (d) => (d.pulls[0].head.repo.id = 8),
    'deleted fork': (d) => (d.pulls[0].head.repo = null),
    'no run': (d) => (d.run = null),
    'other workflow': (d) => (d.run.path = '.github/workflows/other.yml'),
    'fork workflow with a matching job name': (d) => (d.run.head_repository.id = 8),
    'foreign run': (d) => (d.run.repository.id = 8),
    'other PR': (d) => (d.run.pull_requests[0].number = 13),
    'retargeted PR': (d) => (d.run.pull_requests[0].base.ref = 'next'),
    'fork association': (d) => (d.run.pull_requests[0].head.repo.id = 8),
    'missing association': (d) => delete d.run.pull_requests,
    'two associations': (d) => d.run.pull_requests.push(d.run.pull_requests[0]),
    'other branch': (d) => (d.run.head_branch = 'other'),
    'wrong event': (d) => (d.run.event = 'workflow_dispatch'),
    'failed run': (d) => (d.run.conclusion = 'failure'),
    'unfinished run': (d) => (d.run.status = 'in_progress'),
    'old run': (d) => (d.run.run_started_at = '2025-12-31T11:59:59Z'),
    'undated run': (d) => delete d.run.run_started_at,
    'documentation-only run': (d) => (d.jobs[1].conclusion = 'skipped'),
    'no proof': (d) => d.jobs.pop(),
    'other tree': (d) => (d.jobs[1].name = proofName(12, head)),
    'failed proof': (d) => (d.jobs[1].conclusion = 'failure'),
    'truncated jobs': (d) => (d.total = 3),
  };
  for (const [name, change] of Object.entries(cases)) {
    const data = github();
    change(data);
    assert.equal(await find(data), null, name);
  }
  for (const other of [{ event: 'workflow_dispatch' }, { ref: 'refs/heads/next' }, { tree: '' }])
    assert.equal(await find(github(), { ...source, ...other }), null);
});

test('only documentation changes narrow the suite', () => {
  assert.equal(documentationOnly(['docs/VERSIONING.md', 'docs/a/b.md', 'README.md']), true);
  for (const other of [
    [],
    ['docs/VERSIONING.md', 'server/app.js'],
    ['docs/portable-profile-v1.schema.json'],
    ['catalog/notes.md'],
    ['test/fixture.md'],
  ])
    assert.equal(documentationOnly(other), false, other.join());
});

test('only edits to existing documents can select fewer tests', () => {
  assert.deepEqual(editedFiles('M\0docs/a.md\0'), ['docs/a.md']);
  for (const output of [
    '',
    'A\0docs/a.md\0',
    'M\0docs/a.md\0A\0docs/b.md\0',
    'D\0docs/a.md\0',
    'D\0docs/a.md\0A\0docs/b.md\0',
    'T\0docs/a.md\0',
  ])
    assert.deepEqual(editedFiles(output), [], output);
});

test('mentions select tests and indirect references require every test', () => {
  const dir = tempDir('scope-');
  const select = () => testFiles(dir, ['docs/guide.md']);
  assert.deepEqual(select(), ['test/*.test.js']);
  for (const folder of ['test/helpers', 'public', 'server', 'powershell'])
    mkdirSync(join(dir, folder), { recursive: true });
  assert.deepEqual(select(), ['test/*.test.js']);
  for (const [name, source] of Object.entries({
    comment: '// docs/guide.md',
    root: 'README',
    template: 'readFileSync(`docs/RELEASE-${version}.md`)',
    other: 'test()',
  }))
    writeFileSync(join(dir, 'test', name + '.test.js'), source);
  const selected = ['test/comment.test.js', 'test/root.test.js', 'test/template.test.js'];
  assert.deepEqual(select(), selected);
  for (const [name, source] of [
    ['test/helpers/read.js', "readFileSync(\n join('docs', name))"],
    ['server/docs.js', "const map={guide:'GUIDE.md'}"],
    ['server/docs.js', "app.use('/api/*',guard); res.sendFile('guide.md'); /* end */"],
    ['public/reader.js', "fetch('docs/guide.md')"],
    ['powershell/read.ps1', "Get-Content 'guide.md'"],
  ]) {
    const target = join(dir, name);
    writeFileSync(target, source);
    assert.deepEqual(select(), ['test/*.test.js']);
    writeFileSync(target, '');
    assert.deepEqual(select(), selected);
  }
});
test('the operations guide requires the complete suite', () => {
  assert.deepEqual(testFiles(root, ['docs/OPERATIONS.md']), ['test/*.test.js']);
});

const folder = new URL('../.github/', import.meta.url);
const read = (name) => parse(readFileSync(new URL(name, folder), 'utf8'));

function checkPolicy(doc) {
  const permissions = (value) => {
    assert.ok(
      value &&
        typeof value === 'object' &&
        Object.values(value).every((v) => v === 'read' || v === 'none'),
      'permissions',
    );
  };
  if (doc.jobs) {
    permissions(doc.permissions);
    const triggers =
      typeof doc.on === 'string' ? [doc.on] : Array.isArray(doc.on) ? doc.on : Object.keys(doc.on);
    for (const trigger of triggers)
      assert.ok(['push', 'pull_request', 'workflow_dispatch'].includes(trigger), 'trigger');
  }
  assert.doesNotMatch(
    JSON.stringify(doc).replace(/\bsecrets\.GITHUB_TOKEN\b/gi, ''),
    /\bsecrets\b/i,
    'secret',
  );
  for (const job of doc.jobs ? Object.values(doc.jobs) : [doc.runs]) {
    if (doc.jobs) assert.ok(['ubuntu-24.04', 'windows-2025'].includes(job['runs-on']), 'runner');
    if (job.permissions !== undefined) permissions(job.permissions);
    for (const step of job.steps) {
      if (step.uses) {
        assert.match(
          step.uses,
          /^(?:\.\/\.github\/actions\/test-environment|[\w-]+\/[\w./-]+@[0-9a-f]{40})$/,
          'pin',
        );
        if (step.uses.startsWith('actions/checkout@'))
          assert.equal(step.with['persist-credentials'], false);
      }
      if (step.run) assert.doesNotMatch(step.run, /\$\{\{/, 'expression in script');
    }
  }
}
test('hosted workflows and composite actions use pinned actions and read-only access', () => {
  for (const dir of ['workflows', 'actions']) {
    for (const file of readdirSync(new URL(dir + '/', folder), { recursive: true }))
      if (/\.ya?ml$/.test(file)) checkPolicy(read(dir + '/' + file.replaceAll('\\', '/')));
  }
});
test('policy rejects each unsafe change independently', () => {
  const ci = read('workflows/ci.yml');
  for (const [message, change] of [
    ['runner', (d) => (d.jobs.proof['runs-on'] = ['self' + '-hosted'])],
    ['trigger', (d) => (d.on.pull_request_target = {})],
    ['trigger', (d) => (d.on = 'workflow_run')],
    ['pin', (d) => (d.jobs.source.steps[0].uses = 'actions/checkout@main')],
    ['permissions', (d) => (d.jobs.gates.permissions = { contents: 'write' })],
    ['secret', (d) => (d.env = { TOKEN: '${{ secrets.PRIVATE }}' })],
    [
      'expression in script',
      (d) => (d.jobs.proof.steps[0].run = 'echo ${{ github.event.pull_request.title }}'),
    ],
  ]) {
    const copy = structuredClone(ci);
    change(copy);
    assert.throws(() => checkPolicy(copy), new RegExp(message));
  }
});
test('only complete same-repository checks into main can record a proof', () => {
  const { source, gates, tests, checks, proof } = read('workflows/ci.yml').jobs;
  assert.equal(
    proof.name,
    'PR ${{ github.event.number }} passed tree ${{ needs.source.outputs.tree }}',
  );
  assert.deepEqual(proof.needs, ['source', 'checks']);
  assert.equal(
    proof.if,
    "!cancelled() && needs.checks.result == 'success' && needs.source.outputs.complete == 'true' && github.event_name == 'pull_request' && github.base_ref == 'main' && github.event.pull_request.head.repo.id == github.event.repository.id",
  );
  assert.equal(source.outputs.complete, '${{ steps.scope.outputs.complete }}');
  assert.deepEqual(checks.needs, ['source', 'gates', 'tests']);
  assert.equal(checks.if, 'always()');
  assert.equal(checks.name, 'Windows / Node.js 24');
  assert.match(
    checks.steps[0].run,
    /SOURCE.*success[^]*REUSED[^]*GATES.*success[^]*TESTS.*success/,
  );
  assert.equal(gates.if, "needs.source.outputs.run_id == ''");
  assert.equal(tests.needs, 'source');

  assert.equal(tests.strategy.matrix.shard, '${{ fromJSON(needs.source.outputs.windows) }}');
  assert.match(tests.steps.at(-2).env.TEST_PLAN, /toJSON\(fromJSON.*matrix.shard/);
  assert.equal(tests.steps.at(-2).env.TEST_GROUP, '${{ matrix.shard }}');
  assert.equal(tests.steps.at(-2).run, 'node tools/ci-partition.mjs run');
  assert.match(tests.steps.at(-1).uses, /^actions\/upload-artifact@/);
  assert.equal(checks.steps.at(-1).run, 'node tools/ci-partition.mjs check');
  const action = read('actions/test-environment/action.yml');
  assert.match(action.runs.steps[0].run, /Sort-Object Free -Descending[^]*-lt 20GB/);
  const runtime = action.runs.steps.at(-1);
  assert.equal(runtime.if, undefined);
  assert.equal(tests.env.FACTORY_REQUIRE_RUNTIME, '1');
  assert.equal(action.runs.steps[1].with.cache, 'npm');
  assert.equal(checks.steps[1].with.ref, '${{ github.sha }}');
  assert.doesNotMatch(JSON.stringify(gates), /pwsh|upload-artifact/);
  assert.doesNotMatch(JSON.stringify(source), /setup-node/);
  assert.equal(runtime.shell, 'powershell');
  assert.equal(runtime.env.GITHUB_TOKEN, '${{ github.token }}');
  assert.match(runtime.run, /Initialize-Runtime.ps1/);
});
test('release validates twice, runs all shards and packages independently', () => {
  const release = read('workflows/release-build.yml');
  assert.deepEqual(release.on, { push: { tags: ['v[0-9]+.[0-9]+.[0-9]+'] } });
  assert.doesNotMatch(JSON.stringify(release), /find-tested-run|ci-scope/);
  const { validate, tests, package: pack } = release.jobs;
  for (const job of [validate, pack]) {
    assert.equal(job.steps[0].with['fetch-depth'], 0);
    assert.match(JSON.stringify(job), /release-build\.mjs source/);
  }
  assert.ok(validate.steps.some((step) => step.run === 'npm run docs:check'));
  const plan = release.jobs.plan;
  assert.equal(tests.needs, 'plan');
  assert.equal(tests.env.FACTORY_REQUIRE_RUNTIME, '1');
  assert.equal(release.jobs.counts['runs-on'], 'ubuntu-24.04');
  assert.equal(release.jobs.counts.steps[0].with.ref, '${{ github.sha }}');
  assert.ok(plan.steps.some((step) => step.run === 'node tools/ci-partition.mjs release'));
  assert.equal(plan.outputs.windows, '${{ steps.partition.outputs.windows }}');
  assert.equal(tests.strategy.matrix.shard, '${{ fromJSON(needs.plan.outputs.windows) }}');
  assert.equal(release.jobs.counts.steps.at(-1).run, 'node tools/ci-partition.mjs check');
  assert.deepEqual(pack.needs, ['validate', 'tests', 'counts']);
  assert.doesNotMatch(JSON.stringify(pack), /needs\.|download-artifact/);
  assert.match(
    pack.steps.at(-2).run,
    /release-build\.mjs source[^]*package-release\.mjs[^]*Build-ReleaseArchive\.ps1/,
  );
  for (const output of ['zip', 'checksum', 'bootstrap', 'bootstrapChecksum'])
    assert.ok(pack.steps.at(-1).with.path.includes('steps.package.outputs.' + output + ' '));
});
