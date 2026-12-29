// A complete local CI example. No external Graph writes, live repository hooks or installer execution.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { profileFixture } from '../test/profile-fixture.js';
import { automationCli } from './automation-cli.mjs';
import { exportProfile, revision } from '../server/portable-profiles.js';
const fixture = await profileFixture(),
  scratch = mkdtempSync(join(tmpdir(), 'factory-ci-'));
try {
  const created = fixture.automationIdentities.create(
    {
      name: 'Disposable CI example',
      tenantIds: ['local'],
      actions: ['profiles:read', 'profiles:plan', 'profiles:apply', 'jobs:read'],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    },
    'fixture',
  );
  const env = { FACTORY_AUTOMATION_TOKEN: created.token, FACTORY_URL: fixture.base },
    options = { env, output: () => {} },
    profile = fixture.store.all('recipe', 'local')[0],
    document = exportProfile(profile);
  document.spec.recipe.suppressDesktopShortcut = true;
  const files = Object.fromEntries(
    ['profile', 'mapping', 'plan'].map((k) => [k, join(scratch, k + '.json')]),
  );
  writeFileSync(files.profile, JSON.stringify(document));
  writeFileSync(
    files.mapping,
    JSON.stringify({
      profileId: profile.id,
      expectedRevision: revision(profile),
      expectedDirectoryId: null,
      bindings: Object.fromEntries(
        Object.entries(document.spec.references).map(([field, alias]) => [alias, profile[field]]),
      ),
    }),
  );
  await automationCli(['validate', '--file', files.profile], options);
  const plan = await automationCli(
    [
      'plan',
      '--file',
      files.profile,
      '--mapping',
      files.mapping,
      '--customer',
      'local',
      '--key',
      'fixture-plan',
      '--out',
      files.plan,
    ],
    options,
  );
  const job = await automationCli(
    [
      'apply',
      '--plan',
      files.plan,
      '--review-digest',
      plan.reviewDigest,
      '--customer',
      'local',
      '--key',
      'fixture-apply',
    ],
    options,
  );
  await fixture.automationApi.tick();
  const result = await automationCli(['status', '--job', job.id, '--customer', 'local'], options);
  if (result.status !== 'completed' || fixture.counts().publishCalls !== 0)
    throw Error('Fixture CI did not complete safely');
  fixture.automationIdentities.revoke(created.identity.id, 'fixture');
  console.log(
    JSON.stringify({ status: result.status, externalWrites: 0, credentialRevoked: true }),
  );
} finally {
  await fixture.close();
}
