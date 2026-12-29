import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ContentRefresh } from '../server/content-refresh.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

const fp = (old) => ({
  schema: 1,
  detection: old ? 'older' : 'fresh',
  requirement: 'same',
  requirementProperties: 'same',
  commands: 'same',
  updateCommands: 'same',
  payload: 'same',
  payloadExceptDetection: 'same',
  cosmetic: 'same',
});
test('partly assessed applications show coverage instead of claiming current', async (t) => {
  const now = () => Date.parse('2026-10-02T12:00:00Z');
  const f = await packageRevisionFixture({ now });
  try {
    f.store.remove('publication', f.publication.id);
    const publications = [];
    for (let i = 0; i < 6; i++)
      publications.push(
        f.store.put('publication', {
          ...f.publication,
          id: 'publication-' + i,
          appId: randomUUID(),
          buildId: i === 5 ? f.old.id : f.build.id,
        }),
      );
    const model = new ContentRefresh(f.store, f.worker, {
      now,
      measure: async (_root, input) => fp(input.build.id === f.old.id),
    });
    await model.tick();
    let buildReads = 0;
    const get = f.store.get.bind(f.store);
    f.store.get = (kind, ...args) => {
      if (kind === 'build') buildReads++;
      return get(kind, ...args);
    };
    const assessedRows = model.rows(f.tenant);
    buildReads = 0;
    const coverage = model.publicationCoverage(f.tenant, assessedRows);
    assert.equal(coverage.length, 1);
    assert.equal(coverage[0].awaitingAssessment, 1);
    assert.equal(buildReads, 0);
    const data = model.view(f.tenant);
    assert.equal(data.counts.publications, 6);
    assert.equal(data.counts.assessed, 5);
    assert.equal(data.counts.awaitingAssessment, 1);
    assert.equal(data.rows.length, 5);
    assert.ok(data.rows.every((row) => row.state === 'current'));
    assert.equal(f.store.get('contentAssessment', publications[5].id), null);
    const source = consoleFormatSource + readFileSync('public/update-health-ui.js', 'utf8');
    const html = vm.runInNewContext(source + '\napplicationContentStatus(recipeId)', {
      recipeId: f.recipe.id,
      currentUser: { role: 'viewer' },
      state: { tenant: f.tenant, publication: publications, contentRefresh: data },
      esc: (v) => String(v ?? ''),
    });
    assert.doesNotMatch(html, /Published behaviour matches the current catalogue and generator/);
    assert.match(html, /1 of 6 published versions is awaiting comparison/);
    const list = vm.runInNewContext(source + '\ncontentRefreshMarkup()', {
      currentUser: { role: 'viewer' },
      state: { contentRefresh: data },
      esc: (v) => String(v ?? ''),
    });
    assert.match(list, /5 compared · 1 awaiting comparison/);
    assert.doesNotMatch(list, /Published behaviour matches the current catalogue and generator/);
    model.nextScan = 0;
    await model.tick();
    assert.equal(
      model.rows(f.tenant).find((row) => row.publicationId === publications[5].id).state,
      'behind',
    );
    f.store.put('publication', { ...publications[5], buildId: f.build.id });
    model.nextScan = 0;
    await model.tick();
    const complete = model.view(f.tenant);
    const render = (data) =>
      vm.runInNewContext(source + '\napplicationContentStatus(recipeId)', {
        recipeId: f.recipe.id,
        currentUser: { role: 'viewer' },
        state: { contentRefresh: data },
        esc: (v) => String(v ?? ''),
      });
    assert.match(render(complete), /published versions match the current catalogue and generator/);
    assert.match(
      render(complete),
      /6 published versions match the current catalogue and generator/,
    );
    f.store.put('publication', { ...publications[0], buildId: f.old.id });
    const invalidated = model.view(f.tenant);
    assert.equal(invalidated.counts.awaitingAssessment, 1);
    assert.doesNotMatch(
      render(invalidated),
      /published versions match the current catalogue and generator/,
    );
    t.diagnostic(
      JSON.stringify({
        activePublications: 6,
        assessedInitially: data.rows.length,
        UIClaimsCurrent: false,
        remainingPublicationAfterNextPass: 'behind',
      }),
    );
  } finally {
    f.store.close();
  }
});
