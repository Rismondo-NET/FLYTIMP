import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { failureClasses } from '../server/update-failure-classes.js';
import { registerUpdateHealth } from '../server/update-health.js';
import { writeFixture, runWrite } from './update-code-write-fixture.js';

const base = JSON.parse(
  readFileSync(new URL('./update-code-write-base.json', import.meta.url), 'utf8'),
);
for (const className of ['unknown', 'detection'])
  for (const action of ['recordApplied', 'measure'])
    for (const busy of [false, true])
      test(`F1 ${action} stores base JSON for ${className}, cached=${busy}`, (t) => {
        const f = writeFixture(t, className);
        f.fixes.busy = busy;
        const saved = runWrite(f, action);
        const expected = base[className][action];
        if (action === 'measure') {
          assert.notEqual(saved.incidentId, f.issue.incidentId);
          assert.match(saved.incidentId, /^[a-f0-9-]{36}$/);
        }
        assert.deepEqual(
          saved,
          action === 'measure' ? { ...expected, incidentId: saved.incidentId } : expected,
        );
      });

for (const className of failureClasses)
  test(`F1 ${className} internal reads opt in and writes reject caller presentation`, (t) => {
    const f = writeFixture(t, className);
    assert.deepEqual(f.health.issues(f.tenant)[0].classification, f.issue.classification);
    assert.equal(f.health.issues(f.tenant)[0].classTitle, f.issue.classTitle);
    assert.equal(f.health.issue(f.tenant, f.issue.id).classTitle, f.issue.classTitle);
    assert.equal(Object.hasOwn(f.health.issues(f.tenant)[0], 'classLabel'), false);
    const presented = f.health.issues(f.tenant, true)[0];
    assert.ok(presented.classLabel);
    const saved = f.fixes.putIssue({
      ...f.issue,
      classLabel: presented.classLabel,
      classTitle: 'Caller display title',
      classification: {
        ...f.issue.classification,
        title: 'Caller title',
        explanation: 'Caller explanation',
      },
      fixIneffective: true,
    });
    assert.deepEqual(saved, { ...f.issue, fixIneffective: true });
  });

test('F1 API list and detail explicitly present the overlay without changing stored evidence', async (t) => {
  const f = writeFixture(t, 'unknown');
  const handlers = new Map();
  const router = { get: (path, fn) => handlers.set(path, fn), put() {}, post() {} };
  registerUpdateHealth(router, router, { updateHealth: f.health });
  for (const path of ['/update-health', '/update-health/issues/:id']) {
    let response;
    await handlers.get(path)(
      { tenant: f.tenant, params: { id: f.issue.id } },
      {
        json: (value) => {
          response = value;
        },
      },
    );
    const issue = response.issues ? response.issues[0] : response;
    assert.equal(issue.classTitle, 'Access denied (0x80070005)');
    assert.equal(issue.classLabel, 'Unknown code');
    assert.match(issue.classification.explanation, /code alone cannot/i);
  }
  assert.deepEqual(f.store.get('updateHealthIssue', f.issue.id), f.issue);
});
