// Temporary transfer of one non-secret deployment archive to a single approved server address.
// Usage: node tools/serve-release.mjs <archive> <unguessable-route> <server-ip>
import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
const [archive, routeName, allowed] = process.argv.slice(2);
if (!archive || !routeName || !isIP(allowed || ''))
  throw Error('Usage: node tools/serve-release.mjs <archive> <unguessable-route> <server-ip>');
const file = resolve(archive),
  route = '/' + routeName;
const server = createServer((req, res) => {
  const source = req.socket.remoteAddress?.replace('::ffff:', '');
  if (req.url !== route || ![allowed, '127.0.0.1'].includes(source)) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': statSync(file).size });
  createReadStream(file).pipe(res);
});
server.listen(18766, '0.0.0.0', () =>
  console.log(`Release transfer ready, restricted to ${allowed}.`),
);
setTimeout(() => server.close(), 30 * 60 * 1000).unref();
