import { existsSync } from 'node:fs';

export function runtimeSkip(path) {
  if (existsSync(path)) return false;
  const reason = 'Missing packaging runtime file or folder: ' + path;
  if (process.env.FACTORY_REQUIRE_RUNTIME === '1') throw Error(reason);
  return reason;
}
