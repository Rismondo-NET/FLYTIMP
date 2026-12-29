import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

test(
  'certificate bridge uses actual ExpiresOn and retains the legacy string fallback',
  { skip: process.platform !== 'win32' },
  () => {
    const source = readFileSync(
        new URL('../powershell/Factory.Operations.ps1', import.meta.url),
        'utf8',
      ),
      fn = source.slice(
        source.indexOf('function Get-FactoryToken('),
        source.indexOf('function Publish-FactoryBuild('),
      );
    const script =
      fn +
      `
function Connect-FactoryGraph($Credentials){}
$Global:AccessToken=[pscustomobject]@{AccessToken='fixture';ExpiresOn=[DateTimeOffset]::UtcNow.AddSeconds(1800)}
$current=Get-FactoryToken @{}
$Global:AccessToken=[pscustomobject]@{AccessToken='fixture';ExpiresOn=[DateTimeOffset]::UtcNow.AddYears(80)}
$future=Get-FactoryToken @{}
$Global:AccessToken='Bearer fixture'
$legacy=Get-FactoryToken @{}
@{current=$current.expires_in;future=$future.expires_in;legacy=$legacy.expires_in} | ConvertTo-Json -Compress
`;
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const expiry = JSON.parse(result.stdout);
    assert.ok(expiry.current > 1700 && expiry.current <= 1800);
    assert.ok(expiry.future > 2 ** 31);
    assert.equal(expiry.legacy, 300);
  },
);
