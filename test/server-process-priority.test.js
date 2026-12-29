import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tempDir } from './temp.js';

test(
  'Windows server startup corrects inherited background priority for itself and helpers',
  {
    skip: process.platform !== 'win32',
  },
  () => {
    const entry = resolve('server/index.js');
    const script = [
      "import {constants,setPriority,getPriority} from 'node:os';",
      "import {spawn} from 'node:child_process';",
      'setPriority(constants.priority.PRIORITY_BELOW_NORMAL);',
      'const inherited=getPriority();',
      'process.argv[1]=' + JSON.stringify(entry) + ';',
      'await import(' + JSON.stringify(pathToFileURL(entry).href) + ');',
      'const helper=spawn(process.execPath,["--input-type=module","-e","import {getPriority} from \'node:os\';console.log(getPriority());"],{windowsHide:true});',
      "let output='';helper.stdout.on('data',chunk=>output+=chunk);",
      "helper.on('close',code=>{console.log('PRIORITY_RESULT '+JSON.stringify({inherited,server:getPriority(),helper:Number(output.trim())}));process.exit(code||0);});",
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
      env: {
        ...process.env,
        FACTORY_DATA: tempDir('server-process-priority-'),
        FACTORY_DISABLE_WORKER: '1',
        HOST: '127.0.0.1',
        PORT: '0',
      },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const line = result.stdout.split(/\r?\n/).find((line) => line.startsWith('PRIORITY_RESULT '));
    assert.ok(line, result.stdout);
    const actual = JSON.parse(line.slice('PRIORITY_RESULT '.length));
    assert.equal(actual.inherited, 10);
    assert.equal(
      actual.server,
      0,
      'interactive server must not inherit the scheduler background class',
    );
    assert.equal(actual.helper, 0, 'deadline-bound helpers must inherit normal priority');
  },
);
