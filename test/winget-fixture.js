import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function seedWinget(
  dir,
  now,
  id = 'Fixture.Editor',
  name = 'Fixture Editor',
  version = '1.2.3',
) {
  mkdirSync(join(dir, 'catalogue'), { recursive: true });
  writeFileSync(
    join(dir, 'catalogue/winget.json'),
    JSON.stringify({
      provider: 'winget',
      updatedAt: new Date(now()).toISOString(),
      items: [{ id, name, version, publisher: 'Fixture' }],
    }),
  );
  return dir;
}
