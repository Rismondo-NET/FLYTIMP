import test from 'node:test';
import assert from 'node:assert/strict';
import { ProxmoxValidationClient } from '../server/vm-validation.js';
import { listenHttps, certificate } from './fake-identity-provider.js';

test('Proxmox DELETE options use query parameters without a request body', async () => {
  const requests = [];
  const fixture = await listenHttps((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      requests.push({
        method: req.method,
        url: req.url,
        body,
        length: req.headers['content-length'],
      });
      // Proxmox AnyEvent rejects content on methods other than PUT/POST.
      res.statusCode = req.method === 'DELETE' && body ? 501 : 200;
      res.end(JSON.stringify({ data: 'task-ok' }));
    });
  });
  try {
    const client = new ProxmoxValidationClient(
      { url: fixture.url, caPem: certificate, tokenId: 'fixture@pve!runner' },
      'fixture-secret',
    );
    assert.equal(
      await client.request('/nodes/pve/qemu/900001', 'DELETE', {
        purge: 1,
        'destroy-unreferenced-disks': 1,
      }),
      'task-ok',
    );
    assert.deepEqual(requests[0], {
      method: 'DELETE',
      url: '/api2/json/nodes/pve/qemu/900001?purge=1&destroy-unreferenced-disks=1',
      body: '',
      length: undefined,
    });
    await client.request('/nodes/pve/qemu/900000/clone', 'POST', { newid: 900001, full: 1 });
    assert.deepEqual(JSON.parse(requests[1].body), { newid: 900001, full: 1 });
  } finally {
    await fixture.close();
  }
});
