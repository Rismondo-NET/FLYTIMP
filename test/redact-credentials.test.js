import test from 'node:test';
import assert from 'node:assert/strict';
import { redactCredentials } from '../server/bridge.js';
import { Graph } from '../server/graph.js';

const intuneAnswer = JSON.stringify({
  _version: 3,
  Message:
    'An error has occurred - Operation ID (for customer support): 7f3c1111-2222-3333-4444-555566667777 - Url: https://fef.example.test/Service?api-version=1',
});

test('credentials are removed and every other text stays byte for byte', () => {
  for (const text of [
    `Graph 400: BadRequest — ${intuneAnswer}`,
    'Graph 403: Forbidden — Insufficient privileges to complete the operation.',
    'Graph 429: TooManyRequests — Too Many Requests',
    'Microsoft Graph throttling exceeded the request wait budget.',
    'Cannot convert value "RateLimited" to type "System.Version".',
    'Bearer token expired. Use another Bearer token, or token-based Basic authentication.',
    'Bearer error="invalid_token", error_description="expired"',
    'Invalid client secret provided. Ensure the secret is the client secret value.',
    'The password: must have 12 characters.',
    'See https://example.test/a?b=c for the access token.',
    'Bearer トークンの有効期限が切れています。',
    'Bearer tokenが無効です。',
    'Bearer ungültig oder abgelaufen',
    'Authentication scheme: Bearer (OAuth 2.0) is required.',
    'msiexec /i app.msi REQUIREPASSWORD=1 REQUIRE_PASSWORD=ask /qn',
    '{"requirePassword":"notConfigured","adminPassword":"notConfigured"}',
    '{\\"password\\":\\"none\\",\\"user\\":\\"x\\"}',
    'SAVEPASSWORD=0 PASSWORD=false',
    "SAVEPASSWORD='0'",
    'Write-Error: setup.msi was not found. $PWD="D:\\Packages\\Staging 2"',
    '$PWD = Get-Location',
    'Expiration date of client secret: 2026-12-01T00:00:00Z',
    'Supported schemes: Bearer / Basic',
    'Authorization: Bearer token is missing.',
    'The client secret: AADSTS7000215 was returned for application 7f3c1111-2222-3333-4444-555566667777.',
    'Client secret: 7000215 is the code for a wrong secret.',
  ])
    assert.equal(redactCredentials(text), text);
  const secret = 'S3cr3t-value.with~parts';
  for (const text of [
    `Authorization: Bearer ${secret}`,
    `{"access_token":"${secret}","clientSecret": "${secret} and more"}`,
    `{\\"client_secret\\":\\"${secret}\\"}`,
    `client_secret=${secret}&grant_type=x`,
    `DB_PASSWORD=${secret} ADMINPASSWORD="${secret}"`,
    `{"password":"no ${secret}","clientSecret":"1\\"${secret}"}`,
    `{"password":"none${secret}"}`,
    `Password=1${secret}`,
    `Bearer 1!${secret}`,
    `Server=a;User Id=b;Pwd=${secret};`,
    `Server=a; User Id=b; PWD="${secret}"`,
    `{"pwd":"${secret}"}`,
    `PASSWORD='0${secret}'`,
    `Authorization: Bearer token${secret}`,
    `Bearer /${secret}`,
    `passphrase=${secret}`,
    `X-Api-Key: ${secret}`,
    `client_secret: ${secret}`,
    `-----BEGIN RSA PRIVATE KEY-----\n${secret}\n${secret}\n-----END RSA PRIVATE KEY-----`,
    `https://blob.example.test/a%3Fsv%3D1%26sig%3D${secret}`,
    'Token eyJhbGciOiJub25l.eyJzdWIiOiIx.S3cr3t',
    'https://blob.example.test/a?sv=1&sig=S3cr3t',
  ]) {
    assert.doesNotMatch(redactCredentials(text), /S3cr3t|and more/);
    assert.equal(redactCredentials(redactCredentials(text)), redactCredentials(text));
  }
});
test('a Graph failure keeps its exact text, without a credential Microsoft repeats', async (t) => {
  const graph = new Graph('.', Buffer.alloc(32), { sleep: async () => {} });
  graph.accessToken = async () => 'token';
  let answer;
  t.mock.method(globalThis, 'fetch', async () => answer());
  const failure = async (status, error) => {
    answer = () => new Response(JSON.stringify({ error }), { status });
    return graph.request({ id: 't' }, '/groups').then(
      () => assert.fail(),
      (caught) => caught.message,
    );
  };
  assert.equal(
    await failure(400, { code: 'BadRequest', message: intuneAnswer }),
    `Graph 400: BadRequest — ${intuneAnswer}`,
  );
  assert.equal(await failure(403, undefined), 'Graph 403: request failed — ');
  assert.equal(
    await failure(400, { code: 'BadRequest', message: 'Rejected Bearer abc.def.ghi1 here' }),
    'Graph 400: BadRequest — Rejected Bearer [redacted] here',
  );
});

test('headers, logins in addresses and quoted secrets are removed whatever they look like', () => {
  for (const [text, shown] of [
    ['Authorization: Basic dXNlcjpwYXNz', 'Authorization: Basic [redacted]'],
    ['"Authorization":"Bearer onlyletters"', '"Authorization":"Bearer [redacted]"'],
    [
      'Could not read https://user:pass@files.example/a@2x.msi',
      'Could not read https://[redacted]@files.example/a@2x.msi',
    ],
    ['{"password":"ab\\"cd","user":"x"}', '{"password":"[redacted]","user":"x"}'],
    [
      '{\\"password\\":\\"ab\\",\\"user\\":\\"x\\"}',
      '{\\"password\\":\\"[redacted]\\",\\"user\\":\\"x\\"}',
    ],
  ]) {
    assert.equal(redactCredentials(text), shown);
    assert.equal(redactCredentials(shown), shown);
  }
});

test('the time for a long text grows with its length, not with its square', () => {
  for (const part of [
    'https://a',
    'password="',
    'Bearer a ',
    'api_key: a',
    '-----BEGIN PRIVATE KEY-----',
    '%26sig%3D',
    '\\\\"password',
  ]) {
    const time = (count) => {
      const text = part.repeat(count);
      return Math.min(
        ...[1, 2, 3].map(() => {
          const started = performance.now();
          redactCredentials(text);
          return performance.now() - started;
        }),
      );
    };
    // Eight times the text: a quadratic pattern needs 64 times as long.
    assert.ok(time(32000) < 32 * Math.max(time(4000), 1), part);
  }
  const text = 'https://a'.repeat(12000);
  assert.equal(redactCredentials(text), text);
  assert.equal(
    redactCredentials('https://a.example/https://b.example/c?sig=x'),
    'https://a.example/https://b.example/c?[redacted]',
  );
});

test('command credentials consume the remaining line even with ambiguous quotes', () => {
  for (const prefix of [
    'setup /password ',
    'setup --Password = ',
    '-Password:',
    '/PASSWORD=',
    '(-Password ',
    '"/password" ',
    "'/password', ",
    '"/password",',
    '-ArgumentList @("/qn","/password", ',
    'net user bob ',
    'NET.EXE user "John Doe" ',
    'net user DOMAIN\\bob ',
    '"C:\\Windows\\System32\\net.exe" user bob ',
    'cmd /c "net user bob ',
    'Authorization : Digest username=',
    'Proxy-Authorization=Digest response=',
    'token = ',
    '<Password type="string">',
  ]) {
    const input = prefix + '"Zq1\\" Zq2""Zq3" /qn\\nZq4\r\nnext line';
    const out = redactCredentials(input);
    assert.ok(out.endsWith('[redacted]\r\nnext line'), prefix);
    assert.doesNotMatch(out, /Zq/);
    assert.equal(redactCredentials(out), out);
  }
  for (const [input, expected] of [
    [
      '<password>x</password> ok <Password>b</Password>',
      '<password>[redacted]</password> ok <Password>[redacted]</Password>',
    ],
    [
      'token=abc&token=def; x token=ghi done',
      'token=[redacted]&token=[redacted]; x token=[redacted] done',
    ],
    [
      '{"Authorization":"Digest username=abc","ok":true}',
      '{"Authorization":"Digest [redacted]","ok":true}',
    ],
    ['["/password","abc","/qn"]', '["/password","[redacted]","/qn"]'],
    ['{"/password":"abc","x":1}', '{"/password":"[redacted]","x":1}'],
    ['--password = abc /qn', '--password = [redacted]'],
    ['net user bob abc /add', 'net user bob [redacted]'],
  ])
    assert.equal(redactCredentials(input), expected);
});

test('instructions, variables, switches and settings keep their original bytes', () => {
  for (const text of [
    'Use /password as a parameter',
    'The switch /password is not supported',
    'Set -Password $secure -Force',
    '-Password ${password}',
    '-Password $env:PW',
    '-Password (ConvertTo-SecureString x)',
    '-Password -Force',
    '/password /qn',
    '--password',
    '--password   ',
    '/passwordHint value',
    '--no-password please',
    'net user /domain',
    'net user name /domain',
    'net user failed with error 5',
    'net user command was not found',
    'net user name',
    'net user name * /add',
    'Authorization: Digest authentication is not supported',
    'Authorization: Digest abc',
    'token = null',
    'token=true',
    'token = "null"',
    '$token = Get-Token',
    'token=$null',
    'token=0',
    'token=notConfigured',
    'PublicKeyToken=abcdef',
    'nextPageToken=abc',
    'token= ',
    '<password></password>',
    '{"m":"/password","x":"ok"}',
    ' [  "a", "C:\\\\temp\\\\", "token" ] ',
    '  {"m":"-Password $env:PW"}\r\n',
  ])
    assert.equal(redactCredentials(text), text);
});

test('nested commands, truncated logs and argument lists never expose a secret fragment', () => {
  let seed = 937;
  const pick = (items) => items[(seed = (seed * 48271) % 2147483647) % items.length];
  for (let i = 0; i < 80; i++) {
    // Separate punctuation with unique characters so every three-character fragment is identifiable.
    const value = Array.from(
      { length: 10 },
      (_, j) =>
        String.fromCharCode(0xe000 + i * 10 + j) + pick(['"', "'", ' ', '\\', '漢', 'é', '🙂']),
    ).join('');
    const quoted = JSON.stringify(value);
    const check = (text, json) => {
      const shown = redactCredentials(text);
      assert.doesNotMatch(shown, /[\ue000-\uf8ff]/);
      assert.equal(redactCredentials(shown), shown);
      if (json) JSON.parse(shown);
    };
    for (let text of [
      'setup /password ' + quoted,
      '--password = ' + quoted,
      '-Password:' + quoted,
      '-ArgumentList "/password", ' + quoted,
      'net.exe user "A B" ' + quoted,
      'Authorization: Digest username="u", response=' + quoted,
      'token=' + quoted,
      '<password type="string">' + value + '</password> done',
      'token=abc; <password>' + value + '</password> /password ' + quoted,
    ]) {
      text = '"C:\\Program Files\\temp\\" ' + text;
      check(text, false);
      for (let d = 1; d <= 3; d++) {
        text = JSON.stringify({ cmd: text, ok: true }, null, pick([0, 2]));
        check(text, true);
        check(text.slice(0, -1), false);
      }
    }
    const args = JSON.stringify(['a', '/password', value, '/qn'], null, 2);
    check(args, true);
    check(JSON.stringify({ log: args }), true);
  }
});

test('JSON log lines, the recursion limit and the large-log fallback', () => {
  const cmd = 'setup /password Zq1 /qn';
  const lines = [
    'before',
    JSON.stringify({ cmd, ok: true }),
    JSON.stringify(['--password', 'Zq2']),
    'after',
  ];
  const out = redactCredentials(lines.join('\r\n')).split('\r\n');
  assert.equal(out[0], 'before');
  assert.deepEqual(JSON.parse(out[1]), { cmd: 'setup /password [redacted]', ok: true });
  assert.deepEqual(JSON.parse(out[2]), ['--password', '[redacted]']);
  assert.equal(out[3], 'after');
  const deep = Array.from({ length: 7 }).reduce((log) => JSON.stringify({ log }), cmd);
  assert.doesNotMatch(redactCredentials(deep), /Zq1/);
  const large = 'é'.repeat(132000) + '\n' + JSON.stringify({ cmd, ok: true });
  assert.ok(redactCredentials(large).endsWith('setup /password [redacted]'));
  // An existing rule consumes punctuation after an empty assignment.
  const damaged = '{"cmd":"token=","ok":true}';
  assert.equal(JSON.parse(redactCredentials(damaged)), '[redacted]');
  assert.equal(JSON.parse(redactCredentials('log\n' + damaged).split('\n')[1]), '[redacted]');
});

test('hostile megabyte logs with repeated delimiters and triggers stay bounded', () => {
  for (const part of [
    '"/password", "x",',
    'token=\${name} ',
    'token=$',
    '<password ',
    '\\u003cpassword type=\\"s\\"\\u003ex\\\\u003c/password\\u003e',
    '\\u003cpassword ',
    '<password>' + '\\'.repeat(1024),
    'net user "a" /qn ',
    '[[["\\\\\\"',
    JSON.stringify({ log: JSON.stringify({ cmd: '--password "x"' }) }) + '\n',
  ]) {
    const text = part.repeat(Math.ceil(1048576 / part.length)).slice(0, 1048576);
    const timings = Array.from({ length: 3 }, () => {
      const start = performance.now();
      redactCredentials(text);
      return performance.now() - start;
    });
    assert.ok(Math.min(...timings) < 200, part);
  }
});

test('JSON escapes delimit credentials in prefixed, truncated and oversized logs', () => {
  const large = 'x'.repeat(256 * 1024) + '\n';
  for (const escape of ['\\r\\n', '\\n', '\\t', '\\u0022']) {
    const fragments = [];
    for (const command of [
      '/password Zq1',
      '-Password Zq1',
      '--password Zq1',
      '/password' + escape + ' Zq1',
      'net user bob Zq1 /add',
      'net.exe user bob Zq1',
      'Authorization: Digest username=Zq1',
      'token=Zq1',
      'token=\\u0022Zq1 Zq2\\u0022',
      '<password>Zq1</password>',
      '\\u003cpassword\\u003eZq1\\u003c/password\\u003e',
    ]) {
      const fragment = '{"Message":"Step 1' + escape + command + escape + 'Step 3"}';
      fragments.push(fragment);
      for (const text of ['Graph 400: BadRequest — ' + fragment, fragment.slice(0, -2)]) {
        const shown = redactCredentials(text);
        assert.doesNotMatch(shown, /Zq/);
        assert.equal(redactCredentials(shown), shown);
      }
    }
    const shown = redactCredentials(large + fragments.join('\n'));
    assert.ok(!shown.includes('Zq'));
    assert.ok(redactCredentials(shown) === shown);
  }
  assert.ok(!redactCredentials(large + 'x\\nnet user bob Zq1').includes('Zq'));
});

test('punctuation and attached switch-like values cannot hide password fragments', () => {
  for (const text of [
    '/password is.Zq1',
    '/password not:Zq1',
    '/password or,Zq1',
    '/password:/Zq1',
    '/password:-Zq1',
    '--password=/Zq1',
    'x {"m":"setup /password\\tZq1"}',
  ])
    assert.doesNotMatch(redactCredentials(text), /Zq/);
  for (const text of [
    'Installing .NET user profile runtime failed (1603)',
    'x \\u003cpassword\\u003e\\u003c/password\\u003e done',
    '/password is. Next',
    '/password not: supported',
    '/password /qn',
  ])
    assert.equal(redactCredentials(text), text);
});

test('one credential cannot swallow the trigger after a JSON escape', () => {
  const commands = [
    '/password Zq1',
    '-Password Zq1',
    '--password Zq1',
    'net user bob Zq1',
    'net.exe user bob Zq1',
    'Authorization: Digest username=Zq1',
    'token=Zq1',
    'token="Zq1"',
    '<password>Zq1</password>',
  ];
  const large = 'x'.repeat(256 * 1024);
  for (const sep of ['\n', '\r\n', '\t']) {
    const pairs = [];
    for (const first of [...commands, 'token=true', 'token=null', 'token=$t', 'net user bob']) {
      for (const second of commands) {
        const message = first + sep + second.replace('Zq1', 'Zq2');
        pairs.push(message);
        const json = JSON.stringify({ m: message });
        for (const text of ['Graph 400: ' + json, json.slice(0, -1)]) {
          const shown = redactCredentials(text);
          assert.doesNotMatch(shown, /Zq/);
          assert.equal(redactCredentials(shown), shown);
        }
      }
    }
    const shown = redactCredentials(JSON.stringify({ large, pairs }, null, 2));
    assert.ok(!shown.includes('Zq'));
    assert.ok(redactCredentials(shown) === shown);
  }
});

test('escaped XML tags, executable quotes and JSON control escapes', () => {
  for (const text of [
    'x \\u003cpassword type=\\"s\\"\\u003eZq1\\\\u003c/password\\\\u003e',
    'x \\\\u003cpassword\\\\u003eZq1</password>',
    'x <password\\u003eZq1\\u003c\\/password>',
  ])
    assert.equal(redactCredentials(text + ' done'), text.replace('Zq1', '[redacted]') + ' done');
  for (const text of [
    'x net.exe\\u0022 user bob Zq1',
    'x\\b/password Zq1',
    'x\\ftoken=Zq1',
    'x net user bob\\ntoken=Zq1',
  ])
    assert.doesNotMatch(redactCredentials(text), /Zq/);
});
