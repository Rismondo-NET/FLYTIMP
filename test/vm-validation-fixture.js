import { randomUUID } from 'node:crypto';
import { readinessFixture } from './readiness-fixture.js';
import { VmValidation } from '../server/vm-validation.js';
import { fileHash } from '../server/reuse.js';
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export class FakeProxmoxValidation {
  constructor(marker) {
    this.marker = marker;
    this.vms = new Map([
      [
        8000,
        {
          template: 1,
          name: 'factory-validation-template-win11',
          tags: 'factory-disposable-template',
          agent: '1',
          description: 'Credential-free test template',
          status: 'stopped',
          digest: 'template-digest',
        },
      ],
    ]);
    this.tasks = new Map();
    this.processes = new Map();
    this.files = new Map();
    this.calls = [];
    this.pid = 10;
    this.afterRequest = null;
    this.rebootOnce = false;
    this.cloneDelay = false;
  }
  async request(path, method = 'GET', body) {
    this.calls.push({ path, method, body: structuredClone(body) });
    const url = new URL(path, 'https://pve.invalid'),
      parts = url.pathname.split('/').filter(Boolean),
      id = Number(parts[3]);
    let result;
    if (parts[0] === 'cluster')
      result = [...this.vms.keys()].map((vmid) => ({ vmid, type: 'qemu' }));
    else if (parts[2] === 'tasks') {
      const task = this.tasks.get(decodeURIComponent(parts[3]));
      if (!task) throw Object.assign(Error('Task not found'), { status: 404 });
      result = task;
    } else if (parts[4] === 'clone') {
      const source = this.vms.get(id);
      this.vms.set(body.newid, {
        ...source,
        template: 0,
        name: body.name,
        description: body.description,
        status: 'stopped',
      });
      result = 'UPID:clone:' + body.newid;
      this.tasks.set(result, { status: this.cloneDelay ? 'running' : 'stopped', exitstatus: 'OK' });
    } else {
      const vm = this.vms.get(id);
      if (!vm) throw Object.assign(Error('VM not found'), { status: 404 });
      if (parts[4] === 'config') {
        if (method === 'GET') {
          const { status, ...config } = vm;
          result = config;
        } else {
          for (const key of (body.delete || '').split(',')) delete vm[key];
          Object.assign(
            vm,
            Object.fromEntries(
              Object.entries(body).filter(([k]) => !['delete', 'digest'].includes(k)),
            ),
          );
          result = null;
        }
      } else if (parts[4] === 'status') {
        if (parts[5] === 'current') result = { status: vm.status };
        else {
          vm.status = parts[5] === 'stop' ? 'stopped' : 'running';
          result = 'UPID:power:' + id;
          this.tasks.set(result, { status: 'stopped', exitstatus: 'OK' });
        }
      } else if (parts[4] === 'agent') {
        const command = parts[5];
        if (command === 'ping') result = { result: {} };
        else if (command === 'file-write') {
          this.files.set(
            id + ':' + body.file,
            body.encode === 0 ? Buffer.from(body.content, 'base64') : Buffer.from(body.content),
          );
          result = null;
        } else if (command === 'file-read') {
          const file = this.files.get(id + ':' + url.searchParams.get('file'));
          if (!file) throw Object.assign(Error('Guest file missing'), { status: 404 });
          result = { content: file.toString('utf8') };
        } else if (command === 'exec') {
          const args = body.command,
            script = args.includes('-EncodedCommand')
              ? Buffer.from(args.at(-1), 'base64').toString('utf16le')
              : '';
          const pid = ++this.pid;
          let stdout = '';
          if (script.includes("'manifest-part-'")) {
            const root = script.match(/\$root='([^']+)'/)[1];
            const chunks = [];
            for (
              let index = 0;
              this.files.has(id + ':' + root + '\\manifest-part-' + index);
              index++
            )
              chunks.push(this.files.get(id + ':' + root + '\\manifest-part-' + index));
            this.files.set(id + ':' + root + '\\manifest.json', Buffer.concat(chunks));
          }
          if (script.includes('Win32_ComputerSystem'))
            stdout = JSON.stringify({
              marker: this.marker,
              systemSid: 'S-1-5-18',
              computerName: 'LAB',
              osArchitecture: 'AMD64',
              osBuild: '10.0.26100',
            });
          if (args.includes('-ManifestPath')) {
            const manifestPath = args[args.indexOf('-ManifestPath') + 1],
              m = JSON.parse(this.files.get(id + ':' + manifestPath).toString('utf8'));
            const rebootRequested = this.rebootOnce && !args.includes('-ResumeAfterReboot');
            const report = {
              schemaVersion: 1,
              runId: m.runId,
              identityDigest: m.identityDigest,
              definitionDigest: m.definitionDigest,
              nonce: m.nonce,
              scenario: m.scenario,
              result: rebootRequested ? 'blocked' : 'passed',
              testedAt: new Date().toISOString(),
              elapsedMs: 250,
              environment: {
                osArchitecture: 'x64',
                processArchitecture: 'x64',
                osBuild: '10.0.26100',
                osVersion: 'Windows 11',
                systemSid: 'S-1-5-18',
                installedArchitecture: 'x64',
                installedBinarySha256: 'A'.repeat(64),
                detectedVersion: m.expectedVersion,
              },
              actions: [{ action: 'fixture', exitCode: 0 }],
              logs: [
                { name: 'PSADT.log', text: 'Simulated guest execution; no installer executed' },
              ],
              rebootRequested,
            };
            this.files.set(
              id + ':' + manifestPath.replace('manifest.json', 'result.json'),
              Buffer.from(JSON.stringify(report)),
            );
          }
          this.processes.set(pid, { exited: true, exitcode: 0, 'out-data': stdout });
          result = { pid };
        } else if (command === 'exec-status')
          result = this.processes.get(Number(url.searchParams.get('pid')));
        else throw Error('Unhandled guest API ' + path);
      } else if (method === 'DELETE' && parts.length === 4) {
        this.vms.delete(id);
        result = 'UPID:delete:' + id;
        this.tasks.set(result, { status: 'stopped', exitstatus: 'OK' });
      } else throw Error('Unhandled Proxmox API ' + path);
    }
    await this.afterRequest?.({ path, method, body, result });
    return structuredClone(result);
  }
}
export async function vmValidationFixture() {
  const c = await readinessFixture(),
    marker = randomUUID(),
    transport = new FakeProxmoxValidation(marker),
    service = new VmValidation(c.store, c.readiness, resolve('.'), c.dataDir, Buffer.alloc(32, 7), {
      transport,
    });
  const sourceManifest = [];
  for (const path of await readdir(c.build.sourcePath)) {
    const full = join(c.build.sourcePath, path);
    sourceManifest.push({ path, bytes: (await stat(full)).size, sha256: await fileHash(full) });
  }
  const build = c.store.put('build', { ...c.build, sourceManifest });
  await service.configure(
    {
      enabled: true,
      url: 'https://pve.invalid:8006',
      tokenId: 'lab@pve!validation',
      tokenSecret: 'fixture-secret-only',
      protectedVmIds: [7000],
      vmIdStart: 900000,
      vmIdEnd: 900009,
    },
    'admin',
  );
  const template = await service.registerTemplate(
    {
      node: 'pve',
      vmid: 8000,
      displayName: 'Windows 11 disposable',
      marker,
      architecture: 'x64',
      attestNoCredentials: true,
      attestDisposable: true,
    },
    'admin',
  );
  return { ...c, build, service, transport, template };
}
export async function finishVmRun(c, id, max = 100) {
  for (let i = 0; i < max; i++) {
    await c.service.tick();
    const run = c.store.get('vmValidationRun', id);
    if (['completed', 'failed', 'cancelled', 'cleanup-blocked'].includes(run.status)) return run;
  }
  throw Error('Fixture run did not finish within ' + max + ' ticks');
}
