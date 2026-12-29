import {
  readFileSync,
  mkdirSync,
  copyFileSync,
  statfsSync,
  createWriteStream,
  existsSync,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import {
  assertPlatformUpgrade,
  githubReleaseJson,
  releaseApi,
  releaseCandidate,
  writeUpdateState,
} from '../server/platform-updates.js';
import { platformWorkerToken, sanitizePlatformLog } from '../server/platform-credential.js';
import { verifyPlatformStage } from '../server/platform-release.js';
import {
  runPlatformPowerShell as ps,
  platformScriptFailure,
} from '../server/platform-powershell.js';
const [mode, requestFile] = process.argv.slice(2),
  request = JSON.parse(readFileSync(requestFile, 'utf8'));
const { root, directory, release, operationId } = request,
  stateFile = join(directory, 'state.json'),
  stage = join(directory, 'stage');
if (
  !['prepare', 'install'].includes(mode) ||
  resolve(directory) !== resolve(root, 'data', 'private', 'platform-updates', operationId) ||
  resolve(requestFile) !== resolve(directory, 'request.json') ||
  !/^[a-f0-9-]{36}$/.test(operationId)
)
  throw Error('Invalid platform update request');
const state = (phase, message, extra = {}) => {
  const now = new Date().toISOString();
  let previous = { createdAt: request.createdAt || now, startedAt: request.startedAt || now };
  try {
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (saved.operationId === operationId) previous = { ...previous, ...saved };
  } catch {}
  writeUpdateState(stateFile, {
    ...previous,
    operationId,
    phase,
    message,
    updatedAt: now,
    ...(phase === 'prepared' ? { preparedAt: now } : {}),
    ...(['completed', 'failed'].includes(phase) ? { finishedAt: now } : {}),
    ...extra,
  });
};
async function verifyRemote() {
  const current = releaseCandidate(
    await githubReleaseJson('/releases/' + release.releaseId, {
      token: platformWorkerToken(request.dataDir || join(root, 'data')),
    }),
    request.version,
  );
  if (!current || current.key !== release.key)
    throw Error('The selected GitHub release changed. Check and prepare it again.');
  const commit = await githubReleaseJson('/commits/v' + release.version, {
    token: platformWorkerToken(request.dataDir || join(root, 'data')),
  });
  return commit.sha;
}
try {
  const disk = statfsSync(root);
  if (disk.bavail * disk.bsize < 10 * 1024 ** 3)
    throw Error('At least 10 GiB free disk space is required for platform updates.');
  if (mode === 'prepare') {
    await ps(join(root, 'powershell', 'Protect-PlatformStage.ps1'), ['-Path', directory]);
    state('preparing', 'Checking the selected GitHub release.', { step: 'download' });
    const commit = await verifyRemote();
    let url = releaseApi + '/releases/assets/' + release.assetId,
      response;
    for (let hop = 0; hop < 4; hop++) {
      const parsed = new URL(url);
      if (
        parsed.protocol !== 'https:' ||
        parsed.username ||
        parsed.password ||
        ![
          'api.github.com',
          'release-assets.githubusercontent.com',
          'objects.githubusercontent.com',
        ].includes(parsed.hostname)
      )
        throw Error('GitHub returned an unsupported download location.');
      const token = platformWorkerToken(request.dataDir || join(root, 'data'));
      response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(15 * 60 * 1000),
        headers: {
          Accept: 'application/octet-stream',
          'User-Agent': 'FLYTIMP-platform-updater',
          ...(parsed.hostname === 'api.github.com' && token
            ? { Authorization: `Bearer ${token}` }
            : {}),
        },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        url = new URL(response.headers.get('location'), url).href;
        continue;
      }
      break;
    }
    if (!response.ok || !response.body)
      throw Error('GitHub could not provide the release archive. Check server access.');
    const archive = join(directory, 'release.zip'),
      hash = createHash('sha256');
    let bytes = 0;
    state('preparing', 'Downloading the release archive.', { step: 'download' });
    await pipeline(
      Readable.fromWeb(
        /** @type {import('node:stream/web').ReadableStream<Uint8Array>} */ (response.body),
      ),
      new Transform({
        transform(chunk, _encoding, done) {
          bytes += chunk.length;
          if (bytes > release.bytes)
            return done(Error('Release download exceeded its declared size.'));
          hash.update(chunk);
          done(null, chunk);
        },
      }),
      createWriteStream(archive, { flags: 'wx', mode: 0o600 }),
    );
    state('preparing', 'Verifying the archive checksum and declared size.', { step: 'verify' });
    if (bytes !== release.bytes || hash.digest('hex') !== release.sha256)
      throw Error('Release archive checksum or size does not match GitHub.');
    state('preparing', 'Checking archive paths and release file integrity.', { step: 'verify' });
    await ps(join(root, 'powershell', 'Expand-PlatformRelease.ps1'), [
      '-Archive',
      archive,
      '-Destination',
      stage,
    ]);
    verifyPlatformStage(stage, release.version, commit);
    // Preserve the installed updater and recovery tools outside files it will replace.
    for (const file of [
      'tools/Deploy-Release.ps1',
      'tools/verify-release-assets.mjs',
      'tools/platform-update-monitor.mjs',
      'powershell/Platform-Identity.ps1',
      'powershell/Get-PlatformTaskStatus.ps1',
      'powershell/Platform-UpdateSupport.ps1',
      'powershell/Recover-PlatformUpdate.ps1',
    ]) {
      const target = join(directory, 'runner', file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root, file), target);
    }
    state(
      'prepared',
      'Release verified. Review the version and install when platform work is idle.',
      { commit, step: 'verify' },
    );
  } else {
    const previous = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (previous.phase !== 'installing') throw Error('Installation was not authorized.');
    assertPlatformUpgrade(root, release.version);
    state('installing', 'Rechecking the release before stopping the platform.', { step: 'verify' });
    const commit = await verifyRemote();
    verifyPlatformStage(stage, release.version, commit);
    // Preserve the recovery scheduler and entry point before deployment can replace any installed code.
    for (const name of ['Start-PlatformUpdate.ps1', 'Invoke-ConsoleRecovery.ps1']) {
      const target = join(directory, 'runner', 'powershell', name);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root, 'powershell', name), target);
    }
    state('installing', 'Stopping the platform to create its backup.', { step: 'backup' });
    await ps(
      join(directory, 'runner', 'tools', 'Deploy-Release.ps1'),
      [
        '-Root',
        root,
        '-Stage',
        stage,
        '-ExpectedVersion',
        release.version,
        '-ValidateHealth',
        '-OperationId',
        operationId,
      ],
      { timeout: 0 },
    );
    const deployed = JSON.parse(
      readFileSync(join(root, 'data', 'release-deployment.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    state('completed', 'Platform updated. Reload the console to use the new version.', {
      backup: deployed.backup,
      step: 'restart',
    });
  }
} catch (error) {
  let previous = {},
    outcome = {};
  try {
    previous = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {}
  try {
    outcome = JSON.parse(readFileSync(join(directory, 'deployment-outcome.json'), 'utf8'));
  } catch {}
  let token;
  try {
    token = platformWorkerToken(request.dataDir || join(root, 'data'));
  } catch {}
  const clean = (value) =>
      sanitizePlatformLog(
        value,
        [token, process.env.FLYTIMP_GITHUB_TOKEN],
        [root, request.dataDir],
      ),
    rollback = outcome.rolledBack
      ? 'Previous application and database restored; service restart requested.'
      : outcome.changed === false
        ? 'Installation files unchanged.'
        : 'No verified rollback outcome recorded.';
  writeUpdateState(join(directory, 'failure.json'), {
    at: new Date().toISOString(),
    phase: previous.phase || mode,
    message: clean(error.message),
    rollback,
    logExcerpt: clean(String(error.stderr || '') + '\n' + String(error.message || '')),
  });
  state(
    'failed',
    platformScriptFailure(error) ||
      (mode === 'install'
        ? 'Update stopped. Review the failure details below, then recover or check for another release.'
        : 'Release preparation failed. Review the failure details, then check and prepare again.'),
    { recoveryRequestedAt: null },
  );
  if (mode === 'install' && existsSync(join(root, 'data/update-in-progress.json'))) {
    state('installing', 'Starting automatic recovery of the interrupted installation.', {
      recoveryRequestedAt: new Date().toISOString(),
      step: 'recover',
    });
    try {
      await ps(
        join(directory, 'runner', 'powershell', 'Start-PlatformUpdate.ps1'),
        ['-Root', root, '-RequestFile', requestFile, '-Mode', 'recover', '-AfterUpdateTask'],
        { timeout: 30000 },
      );
    } catch {
      state(
        'failed',
        'Automatic recovery could not start. Review the failure details and use Recover operation.',
        { recoveryRequestedAt: null },
      );
    }
  }
  process.exitCode = 1;
}
