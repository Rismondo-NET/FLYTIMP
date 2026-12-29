import test from 'node:test';
import assert from 'node:assert/strict';
import { hideAnswerCredentials, withoutAddressCredentials } from '../server/address-credentials.js';
import { renderNotificationEmail } from '../server/notification-email.js';
import { notificationPayload } from '../server/notifications.js';
import { performancePng } from './perf-fixture.js';
import { address, readable, secret, signed } from './address-credentials-fixture.js';

const base = 'https://downloads.example/a';

test('an address is shown up to its first credential, however it is written', () => {
  for (const [text, shown] of [
    [`${base}?version=1&token=S1&lang=en`, `${base}?version=1&token=[redacted]`],
    [`${base}?X-Amz-Credential=S1&X-AMZ-SIGNATURE=S2`, `${base}?X-Amz-Credential=[redacted]`],
    [`${base}?sv=2026&sig=S1%2Bx%3D;S2?S3`, `${base}?sv=2026&sig=[redacted]`],
    [`${base}?auth[token]=S1`, `${base}?auth[token]=[redacted]`],
    [`${base}?a=1,token=S1`, `${base}?a=1,token=[redacted]`],
    // Encoded names, encoded addresses inside an address, mixed and deep encoding.
    [`${base}?%74oken=S1`],
    [`${base}%3Fsv%3D1%26sig%3DS1%26x%3D1`],
    [
      `${base}?to=https%3A%2F%2Fu%3AS1%40x.example%2Fa%3Ftoken%3DS2&os=1`,
      `${base}?to=https%3A%2F%2F[redacted]@x.example%2Fa%3Ftoken%3D[redacted]`,
    ],
    [`${base}?to=https%3A//u:S1@x.example/a`],
    [`${base}?to=https%2525253A%2525252F%2525252Fx%2525252F%2525253Ftoken%2525253DS1`],
    // Other separators, the fragment, the path, and a login before the host.
    [`${base};token=S1;b=1`, `${base};token=[redacted]`],
    [`${base}#access_token=S1&os=1`, `${base}#access_token=[redacted]`],
    [`${base}/exp=1~hmac=S1/setup.msi`, `${base}/exp=1~hmac=[redacted]`],
    [`${base}/token/S1/setup.msi`, `${base}/token/[redacted]`],
    ['https://hooks.example/services/S1/S2', 'https://hooks.example/[redacted]'],
    [
      'https://user:S1@downloads.example/a?lang=en',
      'https://[redacted]@downloads.example/a?lang=en',
    ],
    ['https://user:S1@S2@downloads.example/a', 'https://[redacted]@downloads.example/a'],
    // An address in a sentence, in quotes, in JSON in a text, in HTML, and without a scheme.
    [
      `Failed "${base}?sig=S1" and '${base}?sig=S2'; next`,
      `Failed "${base}?sig=[redacted]" and '${base}?sig=[redacted]'; next`,
    ],
    [
      `{"u":"${base}?token=S1","v":"${base}?v=1"}`,
      `{"u":"${base}?token=[redacted]","v":"${base}?v=1"}`,
    ],
    [`{\\"u\\":\\"${base}?a=1\\u0026sig=S1\\",\\"b\\":1}`],
    [`see ${base}?a=1&amp;sig=S1&amp;os=1 ok`, `see ${base}?a=1&amp;sig=[redacted] ok`],
    ['downloads.example/setup.msi?token=S1', 'downloads.example/setup.msi?token=[redacted]'],
    ...['utf8', 'utf16le'].map((encoding) => [
      `-EncodedCommand ${Buffer.from(`curl '${base}?sig=S1'`, /** @type {any} */ (encoding)).toString('base64')} -Quiet`,
      '-EncodedCommand [redacted] -Quiet',
    ]),
  ]) {
    const result = withoutAddressCredentials(text);
    assert.doesNotMatch(result, /S\d/, text);
    assert.match(result, /\[redacted\]/, text);
    if (shown) assert.equal(result, shown);
    assert.equal(withoutAddressCredentials(result), result, 'a shown text stays as it is');
  }
});

test('the names under which services put credentials into an address are hidden', () => {
  const names =
    'key apiKey api_key x-api-key accesskey userkey sig sig2 signature token tokencode sessionId code auth_code activationCode password pwd pw client_secret credential sas jwt hmac ticket SAMLResponse id_token authorization ' +
    // Amazon S3 and CloudFront, Google Cloud Storage, Azure, Akamai, Alibaba OSS, Tencent COS.
    'X-Amz-Signature X-Amz-Credential X-Amz-Security-Token X-Amz-Policy AWSAccessKeyId Signature Policy Key-Pair-Id X-Goog-Signature X-Goog-Credential GoogleAccessId hdnea hdnts __gda__ __token__ OSSAccessKeyId x-oss-signature x-oss-credential security-token q-signature ' +
    // GitLab, Discord, OneDrive, Google Drive, Dropbox, Sentry, and link signing.
    'private_token job_token hm authkey tempauth resourcekey rlkey sentry_key sign verify otp pin md5 hash st bearer cred sid invite licence license SASPolicy';
  assert.deepEqual(
    names
      .split(' ')
      .filter(
        (name) => !withoutAddressCredentials(`${base}?os=1&${name}=S1`).endsWith('=[redacted]'),
      ),
    [],
  );
});

test('what is not a credential stays readable', () => {
  const picture = performancePng().toString('base64');
  for (const text of [
    readable,
    `${base}?version=1&lang=en&api-version=2026-01-01&os=win&channel=stable&author=me&linkid=2`,
    `${base}@2x.png`,
    'https://console.example/#jobs?customer=one&job=two',
    'Write to help@downloads.example?subject=hello',
    'Is token=1 set? Then key = 2',
    'C:\\Packages\\a.msi /qn TOKEN=1',
    'https://support.example/help?errorCode=1603&statusCode=4&productCode=5&os=win11',
    Buffer.from('Test-Path "C:\\Program Files\\Example application"').toString('base64'),
    picture,
    'data:image/png;base64,' + picture,
    'A'.repeat(64),
    '',
  ])
    assert.equal(withoutAddressCredentials(text), text);
});

test('the download address of a release loses its whole query, in any field name and depth', () => {
  const opaque = `${base}?anything=S1`,
    record = {
      uri: opaque,
      originalUri: opaque,
      InstallerUrl: opaque,
      manualUrl: opaque,
      metadata: { Files: [{ Link: opaque }], Notes: 'plain?' },
      homepage: `${base}?lang=en`,
      [`${base}?token=S1`]: 1,
      note: null,
      size: 3,
      at: new Date(0),
    },
    before = structuredClone(record),
    shown = `${base}?[redacted]`;
  assert.deepEqual(withoutAddressCredentials(record), {
    uri: shown,
    originalUri: shown,
    InstallerUrl: shown,
    manualUrl: shown,
    metadata: { Files: [{ Link: shown }], Notes: 'plain?' },
    homepage: record.homepage,
    [`${base}?token=[redacted]`]: 1,
    note: null,
    size: 3,
    at: record.at,
  });
  assert.deepEqual(record, before, 'the stored record keeps the full address');
  const plain = { items: [{ uri: base, name: 'a', at: new Date(0), logo: Buffer.from('a') }] };
  assert.equal(withoutAddressCredentials(plain, true), plain, 'nothing is copied without need');
});

test('a hash of a stored text is not the hash a reader could compute', () => {
  const [one, two] = ['ab', 'cd'].map((part) => part.repeat(32)),
    marker = '52fa7fbd-a3c4-5083-8962-62f6bd48b8ad',
    record = {
      id: one,
      recipeId: one,
      installerSha256: one,
      certificateThumbprint: one,
      groupId: marker,
      directoryRevision: one,
      defaultsRevision: one,
      version: { files: [], fingerprint: one },
      applicationId: one,
      build: { applicationId: one, buildKey: two, detectionSha256: two },
      fingerprint: one,
      markerId: marker,
      evidence: {
        markers: [{ markerId: marker }],
        history: [{ states: { [marker]: 'failed' } }],
        outcomes: { [marker]: { attemptedAt: 'now' }, other: {} },
      },
      generatedScripts: [{ path: 'a.ps1', sha256: one }],
      revision: 3,
    },
    shown = withoutAddressCredentials(record, true);
  const open =
    'id recipeId installerSha256 certificateThumbprint groupId directoryRevision defaultsRevision version';
  for (const name of open.split(' ')) assert.deepEqual(shown[name], record[name], name);
  assert.equal(shown.revision, 3);
  assert.equal(shown.applicationId, shown.build.applicationId, 'equal ones still look equal');
  assert.notEqual(shown.build.applicationId, shown.build.buildKey);
  const { markers, history, outcomes } = shown.evidence;
  assert.equal(markers[0].markerId, shown.markerId);
  assert.deepEqual(history[0].states, { [shown.markerId]: 'failed' });
  assert.deepEqual(outcomes, { [shown.markerId]: { attemptedAt: 'now' }, other: {} });
  assert.equal(shown.generatedScripts[0].path, 'a.ps1');
  const rest = Object.fromEntries(
    Object.entries(shown).filter(([name]) => !open.split(' ').includes(name)),
  );
  for (const value of [one, two, marker]) assert.ok(!JSON.stringify(rest).includes(value));
  assert.equal(withoutAddressCredentials(record), record, 'an automation identity sends them back');
});

test('a hostile text costs time in proportion to its length', () => {
  for (const part of [
    'https://',
    'a?=',
    'a://b@ ',
    'https://a@',
    '%3A%2F%2F',
    '?token=',
    '%25',
    '&amp;',
    'QUJD',
    'QUJD'.repeat(9) + '\n',
  ]) {
    const started = process.cpuUsage().user;
    withoutAddressCredentials('https://' + part.repeat(50_000) + ' x?=');
    withoutAddressCredentials('https://' + part.repeat(50_000));
    assert.ok(process.cpuUsage().user - started < 3_000_000, part);
  }
});

test('emails and messages to other services pass the same filter', () => {
  const event = {
      id: 'event',
      tenantId: 'customer',
      type: 'job.failed',
      resourceId: address,
      occurredAt: '2026-12-24T12:00:00.000Z',
    },
    text = `Failed at ${address} and ${signed}`,
    context = {
      customer: 'Example team',
      brand: 'Example',
      accent: '#172733',
      logo: performancePng(),
      publicUrl: 'https://console.example',
      facts: [['Reason', text]],
      failure: text,
      webhook: { error: text, address },
    };
  for (const type of ['webhook', 'teams', 'slack']) {
    const sent = JSON.stringify(notificationPayload(type, event, context));
    assert.ok(!sent.includes(secret), type);
    assert.ok(sent.includes('[redacted]'), type);
  }
  const { html, text: plain, subject } = renderNotificationEmail(event, context);
  assert.ok(![html, plain, subject].join().includes(secret));
  assert.ok(html.includes('[redacted]') && plain.includes('[redacted]'));
  assert.equal(event.resourceId, address, 'the stored event keeps the full address');
});

test('when the session cannot be read an error keeps its answer, and nothing else is sent', () => {
  const sent = [],
    answer = (statusCode) => {
      const res = { statusCode, json: (body) => sent.push(body) };
      hideAnswerCredentials(() => {
        throw Error('database is locked');
      })(/** @type {any} */ ({}), /** @type {any} */ (res), () => {});
      return res;
    };
  assert.throws(() => answer(200).json({ address: signed }), /locked/);
  assert.deepEqual(sent, []);
  answer(409).json({ error: `Changed: ${base}?token=S1` });
  assert.deepEqual(sent, [{ error: `Changed: ${base}?token=[redacted]` }]);
});
