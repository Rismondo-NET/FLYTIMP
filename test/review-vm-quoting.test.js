import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { VmValidation } from '../server/vm-validation.js';

test('VM attestation markers remain literals in the PowerShell parser', async () => {
  for (const quote of ["'", '\u2018', '\u2019', '\u201a', '\u201b']) {
    const marker = 'marker' + quote + ';x;' + quote,
      run = {
        id: 'r',
        connectionRevision: 1,
        status: 'running',
        deadlineAt: Date.now() + 60000,
        scenarioIndex: 0,
        template: { marker },
        scenarios: [{ phase: 'booting' }],
      };
    let generated;
    const service = {
      rawConfig: () => ({ revision: 1 }),
      now: () => Date.now(),
      client: () => ({}),
      guest: async () => {},
      owned: async () => ({}),
      scenario: () => run,
      exec: async (_run, script) => {
        generated = script;
        return { pid: 1 };
      },
    };
    await VmValidation.prototype.advance.call(service, run);
    const script = `$source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(generated).toString('base64')}'));$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$errors);if($errors.Count){throw ($errors|Out-String)};$commands=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'x'},$true));if($commands.Count){throw 'Marker escaped its string'};$value=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(marker).toString('base64')}'));if(-not $ast.Find({param($n) $n -is [Management.Automation.Language.StringConstantExpressionAst] -and $n.Value -ceq $value},$true)){throw 'Marker value changed'}`;
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(result.status, 0, result.stderr);
  }
});
