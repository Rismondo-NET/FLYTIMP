import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Recover the historical requirement only when its original failure window is followed
// immediately by exactly the approved minimum-release check. The remaining bytes stay pinned.
export function priorRemovalRequirement(bytes, normalizedRelease) {
  const seam = 'AddDays(-7)\n            }';
  const floor = String.raw` elseif ($factoryNames -contains 'PreviousRemovalVersion') {
                $recorded = $factoryMarker.GetValue('PreviousRemovalVersion')
                $floor = $null
                $factoryFailedUpdate = $factoryMarker.GetValueKind('PreviousRemovalVersion') -eq [Microsoft.Win32.RegistryValueKind]::String -and
                    ($recorded -match '^\s*v?([0-9]+(?:\.[0-9]+){1,3})\s*$' -and [version]::TryParse($Matches[1], [ref]$floor) -and [version]'${normalizedRelease}' -ge $floor)
            }`;
  const script = bytes.toString('utf8');
  assert.equal(
    script.split(seam + floor).length,
    2,
    'expected exactly one recovery floor after the historical failure window',
  );
  return Buffer.from(script.replace(seam + floor, seam));
}

export function withoutArchitectureHelpers(bytes) {
  const names = [
    'Get-FactoryPEArchitecture',
    'Test-FactoryArchitectureMatch',
    'Get-FactoryRegisteredVersions',
    'Get-FactoryBundleVersions',
  ];
  return Buffer.from(
    bytes
      .toString('utf8')
      .replace(
        new RegExp(`^function (${names.join('|')}) \\{[\\s\\S]*?^\\}\\r?\\n`, 'gm'),
        (_body, name) => `function ${name} {<reviewed architecture helper>}\r\n`,
      ),
    'utf8',
  );
}
const recovery =
  ". (Join-Path $adtSession.DirSupportFiles 'FactoryScripts\\RunningAppRecovery.ps1')\r\n";
const logging =
  ". (Join-Path $adtSession.DirSupportFiles 'FactoryScripts\\InstallerLogging.ps1')\r\n";
const discovery =
  ". (Join-Path $adtSession.DirSupportFiles 'FactoryScripts\\RunningAppDiscovery.ps1')\r\n";
const normalizerHash = '1d9710563e234eb9003f84c7581c021c7a3d40870f0a792455700e932ee734c5';
// REM-1 accepts only these exact pre-removal references for the one-time refresh.
// The sole permitted delta removes the load, preserving its leading indentation.
const preRemovalReferences = new Map([
  ['1226a4e2c6bf002ce635b9b7dae4b231567302f3da697b624cea5cb895e77d31', 2],
  ['c62d6f6e634441aed97eeeacf514b7c4daa2062921f17e9355ab7601b5487b5a', 2],
  ['949adc1450504429c005b07b46b28ed1e59e0f8397beb69fc0cb4c6d877a75e4', 1],
  ['fc67ff0693905bd741f65dbcf30eac2e4a7bca5b606c4bddff4289a6dfb24ccc', 1],
  ['b99d914657b1171cec8618a6d0b02d2e03f9adf9684d71118cb5ba66f4bc772a', 1],
  ['da8b75b74ed6d8d5781b0fa2a3bd0db67b674fc34d0636f1a6c0a962ddd171c8', 1],
  ['eafa852734e90e211bcafa0bb88c99b36cc8de3df9fb87ddf25754b4eeb49e84', 1],
  ['72259c8f6f4b45f5ff544ac2def2da8b3a994e3be9e9b3d7961ad623dc7c2c42', 2],
  ['4b81acdf72bcc59dc9f0e12367ed0a1f68900c1fa0158c7019698f9fee6384fa', 2],
  ['dc3cbb68c23bce4afdc8ebedb66917a77447c44d6ef00b4d6bda45511623c8a7', 1],
  ['39bcc2a590180b1f72b8b425e5a6989e1a2f9e5d7d34c1e49575cc5be901e270', 1],
  ['289122778e0e16120757cb448c311d8eb65c404ed20e8d57e0bba0bfdad1fabc', 1],
  ['f3255eba7dbde32ea8db49ba3ee35a630959b3557bf722e9036e7f93c2cdc98f', 1],
]);
function withoutRemovedRecoveryLoad(bytes) {
  const script = bytes.toString('utf8');
  if (!script.includes(recovery)) return bytes;
  const count = preRemovalReferences.get(createHash('sha256').update(bytes).digest('hex'));
  assert.ok(count, 'REM1_UNREVIEWED_RECOVERY_REFERENCE');
  assert.equal(script.split(recovery).length - 1, count, 'REM1_REMOVED_LOAD_COUNT');
  return Buffer.from(script.replaceAll(recovery, ''), 'utf8');
}
export function assertRecoveryRemovalDelta(current, old, label) {
  assert.ok(!current.includes(Buffer.from('RunningAppRecovery')), 'REM1_RECOVERY_REINTRODUCED');
  assert.deepEqual(current, withoutRemovedRecoveryLoad(old), 'REM1_UNRELATED_BYTES: ' + label);
}
// These hashes cover the reviewed 0.53.0 regions verbatim, including line endings.
// Restore the matching old regions only while checking a refresh or the frozen reference.
const deviceReleaseRegions = [
  [
    'installed version parser',
    /^function Convert-InstalledVersion[^\r\n]*\r?\n[\s\S]+?^\}\r?\n(?:\r?\n)?/m,
    '25faabb1d27ed5152f47422a84397be1c1018f00abd8ef1fac4698c0a1a89939',
  ],
  [
    'registered installer probe',
    /^function Get-FactoryRegisteredVersions (?:\{param|\()[^\r\n]*\r?\n[\s\S]+?^\}\r?\n/m,
    '59509e7ad120668bc92df22df03021ec2938ff92f3d88d8cb7e23f68e8582aaa',
  ],
  [
    'MSI version probe',
    /^\$installer = New-Object -ComObject WindowsInstaller\.Installer\r?\n[\s\S]+?^\$identities = /m,
    '5e1365cf181cf2b05cb5da76691bd5e4af2f5362ffe2d50feff3426a38643ccc',
  ],
  [
    'version result filter',
    /^\$versions = @\(\$versions \| ForEach-Object \{[\s\S]+?^\$repairVersions = /m,
    'f2a2ab51dc564842b03fd37b9e0c09812d315482951beceb3290a40904fe08cd',
  ],
  [
    'recovery configuration',
    /^\$script:FactoryUpdateResilience = [^\r\n]+/m,
    '82af9f506d979697a5e635a6ba6a91d188c0fd88e0c61f0d0596596ac0cedf13',
  ],
  [
    'failed update requirement',
    /^\$factoryFailedUpdate = \$false\r?\n[\s\S]+?^if \(\$Explain -and \$factoryFailedUpdate\) \{ Write-Host 'A failed update marker exists for this application' \}\r?\n/m,
    'fe2b768e9ef77ff3261b22a73fea6db0f7e05a9b2fe5263c347b71b175fc49bb',
  ],
];
export function withoutReviewedDeviceReleaseRegions(current, old, label) {
  let script = current.toString('utf8');
  const reference = old.toString('utf8');
  for (const [region, pattern, hash] of deviceReleaseRegions) {
    const previous = reference.match(pattern)?.[0],
      generated = script.match(pattern)?.[0];
    if (previous === generated || !previous || !generated) continue;
    assert.equal(
      createHash('sha256').update(generated).digest('hex'),
      hash,
      'SYSTEM_GOLDEN_DEVICE_REGION: ' + label + ' / ' + region,
    );
    script = script.replace(pattern, () => previous);
  }
  return Buffer.from(script, 'utf8');
}
export function expectedFailurePolicy(name, markerId, engine) {
  const { schemaVersion, engines } = JSON.parse(
    readFileSync('catalog/installer-failure-signatures.json', 'utf8'),
  );
  return {
    context: 'system',
    discovery: {
      discoverFromInstallLocation: true,
      discovery: {
        detectionRoot: '',
        identities: [{ name, publisher: 'Fixture Vendor' }],
        profiles: [],
        markerId,
      },
      enabled: true,
    },
    markerId,
    signatures: {
      schemaVersion,
      engines: engine ? engines.filter((entry) => entry.engine === engine) : engines,
    },
    learnedGateEnabled: false,
  };
}
export function scopeGoldenFailureSignatures(bytes, engine) {
  const script = bytes.toString('utf8');
  const policyLine =
    /^(\$script:FactoryInstallerFailurePolicy = \[Text.Encoding\]::UTF8.GetString\(\[Convert\]::FromBase64String\(')([A-Za-z0-9+/=]+)('\)\) \| ConvertFrom-Json\r?)$/gm;
  const matches = [...script.matchAll(policyLine)];
  assert.equal(matches.length, 1, 'GOLDEN_INSTALLER_FAILURE_POLICY_SHAPE');
  const policy = JSON.parse(Buffer.from(matches[0][2], 'base64'));
  policy.signatures.engines = policy.signatures.engines.filter((entry) => entry.engine === engine);
  assert.equal(policy.signatures.engines.length, 1, 'GOLDEN_INSTALLER_FAILURE_ENGINE');
  const encoded = Buffer.from(JSON.stringify(policy)).toString('base64');
  return Buffer.from(
    script.replace(policyLine, (_line, prefix, _old, suffix) => prefix + encoded + suffix),
  );
}
// Named transformations are one-way, new -> frozen pre-RA2 bytes. Every inserted
// byte has an exact shape; the remaining script (including endings/BOM) is untouched.
export function withoutRunningAppFailureRegions(
  bytes,
  name,
  markerId,
  expected = 'optional',
  storedReference = false,
) {
  let script = bytes.toString('utf8');
  if (expected === 'msi' || expected === 'exe') {
    assert.ok(
      script.includes(logging) && script.includes('$script:FactoryInstallerFailurePolicy = '),
      'RA2_REQUIRED_REGIONS',
    );
    assert.equal(
      script.includes('    Start-FactoryLoggedMsiProcess -AdditionalArgumentList '),
      expected === 'msi',
      'RA2_EXPECTED_ENGINE_WRAPPER',
    );
  } else if (expected === 'none') {
    assert.ok(
      !script.includes('$script:FactoryInstallerFailurePolicy = '),
      'RA2_UNEXPECTED_REGIONS',
    );
  }
  assert.ok(!script.includes(recovery), 'REM1_RECOVERY_REINTRODUCED');
  if (!script.includes('$script:FactoryInstallerFailurePolicy = ')) {
    assert.ok(!script.includes('$script:FactoryInstallerFailurePolicy = '), 'RA2_LOADS_REQUIRED');
    assert.ok(
      !script.includes('    Invoke-FactoryLearnedConflictGate\r\n'),
      'RA2_GATE_REQUIRES_LOADS',
    );
    return bytes;
  }
  const msi = script.includes('    Start-FactoryLoggedMsiProcess -AdditionalArgumentList ');
  const block =
    /^    \. \(Join-Path \$adtSession.DirSupportFiles 'FactoryScripts\\InstallerLogging\.ps1'\)\r\n\. \(Join-Path \$adtSession.DirSupportFiles 'FactoryScripts\\RunningAppDiscovery\.ps1'\)\r\n(function Convert-FactoryProductName \{[\s\S]*?\r\n\}\r\n)\$script:FactoryInstallerFailurePolicy = \[Text.Encoding\]::UTF8.GetString\(\[Convert\]::FromBase64String\('([A-Za-z0-9+/=]+)'\)\) \| ConvertFrom-Json\r\n/gm;
  const matches = [...script.matchAll(block)];
  assert.equal(matches.length, 1, 'RA2_LOAD_AND_POLICY_SHAPE');
  assert.equal(
    createHash('sha256').update(matches[0][1]).digest('hex'),
    normalizerHash,
    'RA2_NORMALIZER_BYTES',
  );
  const expectedPolicy = Buffer.from(
    JSON.stringify(expectedFailurePolicy(name, markerId, msi ? 'msi' : 'inno')),
  ).toString('base64');
  const legacyPolicy =
    storedReference &&
    Buffer.from(JSON.stringify(expectedFailurePolicy(name, markerId))).toString('base64');
  if (matches[0][2] !== legacyPolicy)
    assert.equal(matches[0][2], expectedPolicy, 'RA2_POLICY_BYTES');
  // MSI had no logged-process load before RA2; EXE already had exactly that load.
  script = script.replace(block, () => (msi ? '' : '    ' + logging));
  if (!msi) {
    const uninstallLoad =
      /^    \. \(Join-Path \$adtSession.DirSupportFiles 'FactoryScripts\\InstallerLogging\.ps1'\)\r\n(?=    Start-FactoryLoggedProcess -Engine 'inno' -Action 'Uninstall' -FilePath )/gm;
    assert.equal([...script.matchAll(uninstallLoad)].length, 1, 'RA2_EXE_UNINSTALL_LOAD_SHAPE');
    script = script.replace(uninstallLoad, () => '    ' + logging);
  }
  assert.ok(!script.includes(recovery) && !script.includes(discovery), 'RA2_NO_EXTRA_LOADS');
  if (msi) {
    const gate = '    Invoke-FactoryLearnedConflictGate\r\n';
    assert.equal(script.split(gate).length - 1, 1, 'RA2_MSI_GATE_SHAPE');
    script = script.replace(gate, '');
    const wrapper =
      /^    Start-FactoryLoggedMsiProcess -AdditionalArgumentList ('(?:[^'\r\n]|'')*') -Operation \{\r\n(    Start-ADTMsiProcess -Action Install -FilePath [^\r\n]+)\r\n    \}\r\n/gm;
    const wrappers = [...script.matchAll(wrapper)];
    assert.equal(wrappers.length, 1, 'RA2_MSI_WRAPPER_SHAPE');
    const nativeArgs = wrappers[0][2].match(/ -AdditionalArgumentList ('(?:[^'\r\n]|'')*')$/);
    assert.equal(wrappers[0][1], nativeArgs?.[1] ?? "''", 'RA2_MSI_ARGUMENT_BYTES');
    script = script.replace(wrapper, (_whole, _args, native) => native + '\r\n');
  }
  return Buffer.from(script, 'utf8');
}
export function assertReviewedSystemDelta(
  current,
  old,
  name,
  markerId,
  label,
  { storedReference = false } = {},
) {
  const engine = {
    'msi-default': 'msi',
    'msi-explicit': 'msi',
    'msi-wrapper': 'msi',
    'msi-updater': 'msi',
    'msi-public-transform': 'msi',
    'Public transform': 'msi',
    'inno-exe': 'exe',
    'exe-shortcuts': 'exe',
    'custom-install': 'none',
  }[name];
  const deployment = current.includes(Buffer.from('function Install-ADTDeployment'));
  if (deployment) assert.ok(engine, 'RA2_UNKNOWN_REFERENCE_CASE');
  assert.deepEqual(
    withoutArchitectureHelpers(
      withoutRunningAppFailureRegions(
        storedReference ? withoutRemovedRecoveryLoad(current) : current,
        name,
        markerId,
        storedReference ? 'optional' : deployment ? engine : 'none',
        storedReference,
      ),
    ),
    withoutArchitectureHelpers(
      withoutRunningAppFailureRegions(
        withoutRemovedRecoveryLoad(old),
        name,
        markerId,
        'optional',
        true,
      ),
    ),
    'SYSTEM_GOLDEN_UNRELATED_BYTES: ' + label,
  );
}
