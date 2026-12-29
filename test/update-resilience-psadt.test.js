import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { generationFixture } from './installation-generation-fixture.js';
import { updateMarkerId } from '../server/reuse.js';
import { tempDir } from './temp.js';

const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
const registryRoot = 'SOFTWARE\\FactoryResilienceE2E-' + randomUUID();
const registryBase =
  '[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)';
const scenarios = [
  {
    name: 'success but undetected',
    installerExit: 0,
    install: false,
    exit: 69050,
    state: 'failed',
    phase: 'verify',
    attempts: 1,
    success: false,
  },
  {
    name: 'installer failure',
    installerExit: 1603,
    install: false,
    exit: 1603,
    state: 'failed',
    phase: 'install',
    attempts: 2,
    success: false,
  },
  {
    name: 'success and detected',
    installerExit: 0,
    install: true,
    exit: 0,
    state: 'ok',
    phase: 'verify',
    attempts: 0,
    success: true,
  },
  {
    name: 'soft reboot',
    installerExit: 3010,
    install: false,
    exit: 3010,
    state: 'ok',
    phase: 'verify',
    attempts: 0,
    success: true,
  },
  { name: 'uninstall', installerExit: 0, install: false, exit: 0, deployment: 'Uninstall' },
];

test(
  'generated user EXE packages preserve outcomes under real PSADT 4.1.8 in both PowerShell host bitnesses',
  {
    skip:
      process.platform !== 'win32'
        ? 'Requires Windows PowerShell 5.1 and the Windows registry'
        : process.env.FACTORY_SKIP_PSADT_E2E === '1'
          ? 'FACTORY_SKIP_PSADT_E2E=1'
          : false,
    // Each PowerShell run has its own timeout below; this bounds the whole test on a busy runner.
    timeout: 600000,
  },
  async (t) => {
    const windows = process.env.WINDIR;
    assert.ok(windows, 'WINDIR must name the Windows installation');
    const hosts = [
      {
        name: 'System32 (64-bit)',
        path: join(
          windows,
          process.arch === 'ia32' ? 'Sysnative' : 'System32',
          'WindowsPowerShell/v1.0/powershell.exe',
        ),
      },
      {
        name: 'SysWOW64 (32-bit)',
        path: join(windows, 'SysWOW64/WindowsPowerShell/v1.0/powershell.exe'),
      },
    ];
    for (const host of hosts) assert.ok(existsSync(host.path), host.name + ' host unavailable');
    // A PowerShell 7 launcher can export module paths incompatible with 5.1.
    const environment = (host) => ({
      ...process.env,
      PSModulePath: join(dirname(host.path), 'Modules'),
    });
    const command = (script, limit = 15000) =>
      spawnSync(
        hosts[0].path,
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          "$ErrorActionPreference='Stop'; " + script,
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: limit,
          maxBuffer: 1024 * 1024,
          env: environment(hosts[0]),
        },
      );
    const checked = (script) => {
      const result = command(script, 15000);
      assert.ifError(result.error);
      assert.equal(result.status, 0, (result.stdout + result.stderr).slice(-8192));
      return result.stdout.trim();
    };
    const probe = command(
      `
      $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $service=$sid -match '^S-1-5-(?:18|19|20)$|^S-1-5-80-'
      $os=if(-not $service){Get-CimInstance Win32_OperatingSystem -ErrorAction Stop}
      @{sid=$sid;service=$service;wmi=[bool]$os;version=[string]$PSVersionTable.PSVersion} | ConvertTo-Json -Compress
    `,
      20000,
    );
    if (probe.error?.code === 'ETIMEDOUT') {
      t.skip(
        'The 20-second Get-CimInstance Win32_OperatingSystem probe did not return; PSADT needs WMI',
      );
      return;
    }
    assert.ifError(probe.error);
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    const identity = JSON.parse(probe.stdout.trim());
    if (identity.service) {
      t.skip(
        'The current Windows identity is a service identity; generated user packages refuse it',
      );
      return;
    }
    assert.equal(identity.wmi, true, 'WMI did not return an operating system');
    assert.match(identity.version, /^5\.1\./);

    const scratch = tempDir('factory-resilience-psadt-');
    let markerId;
    let before;
    try {
      const installer = join(scratch, 'fake-setup.exe');
      checked(`
        Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1') -Force
        Add-Type -OutputAssembly ${quote(installer)} -OutputType ConsoleApplication -TypeDefinition @'
using System;
using System.IO;
public static class FactoryResilienceE2EInstaller {
    public static int Main() {
        string flag = Environment.GetEnvironmentVariable("FLYTIMP_E2E_DETECT");
        if (Environment.GetEnvironmentVariable("FLYTIMP_E2E_INSTALL") == "1") File.WriteAllText(flag, "installed");
        return int.Parse(Environment.GetEnvironmentVariable("FLYTIMP_E2E_EXIT") ?? "0");
    }
}
'@
      `);
      // Managed devices and build machines can block unsigned executables (application control, Defender).
      // That is an environment property, not a regression: skip with the reason instead of failing.
      const launch = spawnSync(installer, [], {
        env: {
          ...process.env,
          FLYTIMP_E2E_EXIT: '7',
          FLYTIMP_E2E_INSTALL: '0',
          FLYTIMP_E2E_DETECT: join(scratch, 'launch-probe.flag'),
        },
        windowsHide: true,
        timeout: 60000,
      });
      if (launch.error || launch.status !== 7) {
        t.skip(
          'The compiled fake installer cannot run here (' +
            (launch.error?.code || 'exit ' + launch.status) +
            '); application control or antivirus blocks unsigned executables',
        );
        return;
      }
      const f = await generationFixture(t);
      const built = await f.build('PSADT resilience ' + randomUUID(), {
        type: 'exe',
        installerBytes: Buffer.concat([
          readFileSync(installer),
          Buffer.from('Inno Setup Setup Data (6.4.0)'),
        ]),
        release: { scope: 'user' },
        recipe: {
          installContext: 'user',
          detectionMode: 'custom',
          detectionScript:
            "$flag=$env:FLYTIMP_E2E_DETECT\nif ($flag -and (Test-Path -LiteralPath $flag)) { Write-Output 'Installed'; exit 0 }; exit 1",
        },
        payload: (recipe) => ({ markerId: updateMarkerId(recipe) }),
      });
      assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
      assert.equal(built.result.toolkitVersion, '4.1.8');
      markerId = updateMarkerId(built.payload.recipe);
      assert.equal(built.result.updateResilience.markerId, markerId);
      assert.equal(built.result.updateResilience.enabled, true);
      const markerPath = registryRoot + '\\' + markerId;
      const inspect = () =>
        JSON.parse(
          checked(`
        $base=${registryBase};$key=$null
        try {
          $key=$base.OpenSubKey(${quote(markerPath)},$false)
          if(-not $key){'null'}else{
            $values=@{};$kinds=@{}
            foreach($name in $key.GetValueNames()){$values[$name]=$key.GetValue($name);$kinds[$name]=$key.GetValueKind($name).ToString()}
            @{values=$values;kinds=$kinds} | ConvertTo-Json -Depth 4 -Compress
          }
        } finally {if($key){$key.Dispose()};$base.Dispose()}
      `),
        );
      before = JSON.parse(
        checked(`
        $base=${registryBase}
        try {
          $result=@{}
          foreach($path in @(${quote(registryRoot)},${quote(markerPath)})){
            $key=$base.OpenSubKey($path,$false);$result[$path]=[bool]$key;if($key){$key.Dispose()}
          }
          $result | ConvertTo-Json -Compress
        } finally {$base.Dispose()}
      `),
      );
      assert.equal(
        before[markerPath],
        false,
        'Random fixture identity must not own a preexisting marker',
      );
      const pkg = join(scratch, 'package');
      cpSync(built.result.sourcePath, pkg, { recursive: true });
      // Keep the real module and deployment script intact; isolate only its log destinations.
      const configPath = join(pkg, 'Config/config.psd1');
      const config = readFileSync(configPath, 'utf8');
      assert.equal(config.split("'$envLocalAppData\\FLYTIMP\\Logs'").length - 1, 2);
      writeFileSync(
        configPath,
        config
          .replaceAll("'$envLocalAppData\\FLYTIMP\\Logs'", quote(join(scratch, 'logs')))
          .replaceAll("'$envLocalAppData\\FLYTIMP\\Logs\\MSI'", quote(join(scratch, 'logs/MSI')))
          .replaceAll("'$envLocalAppData\\FLYTIMP\\Cache'", quote(join(scratch, 'cache')))
          .replaceAll("'$envTemp'", quote(join(scratch, 'temp')))
          .replaceAll("'HKCU:\\SOFTWARE'", quote('HKCU:\\' + registryRoot + '\\Toolkit')),
      );
      const helperPath = join(pkg, 'SupportFiles/FactoryScripts/UpdateResilience.ps1');
      writeFileSync(
        helperPath,
        '$script:FactoryUpdateRegistryRootForTests=' +
          quote(registryRoot) +
          '\r\n' +
          readFileSync(helperPath, 'utf8') +
          "\nfunction Get-FactoryUpdateNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}\n",
      );
      const loggerPath = join(pkg, 'SupportFiles/FactoryScripts/InstallerLogging.ps1');
      writeFileSync(
        loggerPath,
        readFileSync(loggerPath, 'utf8') +
          "\nfunction Get-FactoryInstallerNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}\n",
      );
      const rollbackPath = join(pkg, 'SupportFiles/FactoryScripts/RunningAppRollback.ps1');
      writeFileSync(
        rollbackPath,
        readFileSync(rollbackPath, 'utf8') +
          "\nfunction Get-FactoryRollbackNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}\n",
      );
      const flag = join(scratch, 'detected.flag');
      for (const host of hosts) {
        checked(
          `$base=${registryBase};try{$base.DeleteSubKeyTree(${quote(markerPath)},$false)}finally{$base.Dispose()}`,
        );
        for (const scenario of scenarios) {
          await t.test(host.name + ': ' + scenario.name, (scenarioTest) => {
            rmSync(flag, { force: true });
            const result = spawnSync(
              host.path,
              [
                '-NoProfile',
                '-NonInteractive',
                '-ExecutionPolicy',
                'Bypass',
                '-File',
                join(pkg, 'Invoke-AppDeployToolkit.ps1'),
                '-DeploymentType',
                scenario.deployment || 'Install',
                '-DeployMode',
                'Silent',
              ],
              {
                cwd: pkg,
                encoding: 'utf8',
                windowsHide: true,
                timeout: 90000,
                maxBuffer: 8 * 1024 * 1024,
                env: {
                  ...environment(host),
                  FLYTIMP_E2E_DETECT: flag,
                  FLYTIMP_E2E_EXIT: String(scenario.installerExit),
                  FLYTIMP_E2E_INSTALL: scenario.install ? '1' : '0',
                },
              },
            );
            assert.ifError(result.error);
            assert.equal(
              result.status,
              scenario.exit,
              (result.stdout + result.stderr).slice(-8192),
            );
            const marker = inspect();
            if (scenario.deployment === 'Uninstall') {
              assert.equal(marker, null);
            } else {
              const values = marker.values;
              assert.deepEqual(
                {
                  state: values.State,
                  phase: values.Phase,
                  attempts: values.Attempts,
                  lastExitCode: values.LastExitCode,
                },
                {
                  state: scenario.state,
                  phase: scenario.phase,
                  attempts: scenario.attempts,
                  lastExitCode: scenario.exit,
                },
              );
              assert.equal(values.RecipeId, markerId);
              assert.equal(values.SchemaVersion, 1);
              assert.equal(values.Resilience, 1);
              assert.equal(Object.hasOwn(values, 'LastSuccessUtc'), scenario.success);
              const failed = scenario.state === 'failed';
              assert.equal(Object.hasOwn(values, 'FirstFailureUtc'), failed);
              if (failed) assert.equal(values.FirstFailureUtc, '2026-10-15T12:00:00.0000000Z');
              const expected = Object.fromEntries(
                [
                  'SchemaVersion',
                  'RecipeId',
                  'AppName',
                  'State',
                  'Phase',
                  'TargetVersion',
                  'Attempts',
                  'LastExitCode',
                  'LastAttemptUtc',
                  ...(failed ? ['FirstFailureUtc'] : []),
                  ...(scenario.success ? ['LastSuccessUtc'] : []),
                  'Resilience',
                ].map((name) => [
                  name,
                  ['SchemaVersion', 'Attempts', 'LastExitCode', 'Resilience'].includes(name)
                    ? 'DWord'
                    : 'String',
                ]),
              );
              assert.deepEqual(marker.kinds, expected);
              for (const name of [
                'LastAttemptUtc',
                ...(scenario.success ? ['LastSuccessUtc'] : []),
              ])
                assert.match(
                  values[name],
                  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|\+00:00)$/,
                );
            }
            scenarioTest.diagnostic(
              JSON.stringify({
                host: host.name,
                scenario: scenario.name,
                exit: result.status,
                marker: marker
                  ? {
                      state: marker.values.State,
                      phase: marker.values.Phase,
                      attempts: marker.values.Attempts,
                      lastExitCode: marker.values.LastExitCode,
                      lastSuccessUtc: Object.hasOwn(marker.values, 'LastSuccessUtc'),
                    }
                  : null,
              }),
            );
          });
        }
      }
    } finally {
      try {
        if (markerId && before && !before[registryRoot + '\\' + markerId]) {
          checked(
            `
            $base=${registryBase}
            try {
              $base.DeleteSubKeyTree(${quote(registryRoot + '\\' + markerId)},$false)
              $base.DeleteSubKeyTree(${quote(registryRoot)},$false)
            } finally {$base.Dispose()}
          `,
          );
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    }
  },
);
