import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
const path = 'runtime/EvergreenApps/Manifests';
const templates = [];
for (const folder of readdirSync('.research/packagefactory/packages/App')) {
  const dir = join('.research/packagefactory/packages/App', folder),
    file = join(dir, 'App.json');
  if (!existsSync(file)) continue;
  const m = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')),
    a = m.Application;
  if (!a?.Name) continue;
  const filters = {};
  for (const match of (a.Filter || '').matchAll(/\$_\.([A-Za-z]+)\s+-eq\s+["']([^"']+)["']/g))
    if (!['Architecture', 'Type'].includes(match[1])) filters[match[1]] = match[2];
  const detection = m.DetectionRule?.find((x) => x.Type === 'File');
  templates.push({
    id: a.Name,
    name: a.Title || a.Name,
    publisher: m.Information?.Publisher || '',
    description: m.Information?.Description || '',
    iconUrl: m.PackageInformation?.IconFile || '',
    architecture: a.Architecture || 'x64',
    filters,
    detectionPath: detection?.Path || '',
    detectionFile: detection?.FileOrFolder || '',
    informationUrl: m.Information?.InformationURL || '',
    provenance: `https://github.com/aaronparker/packagefactory/tree/main/packages/App/${encodeURIComponent(folder)}`,
  });
}
const items = readdirSync(path)
  .filter((x) => x.endsWith('.json'))
  .map((file) => {
    const m = JSON.parse(readFileSync(join(path, file), 'utf8').replace(/^\uFEFF/, '')),
      id = basename(file, '.json');
    return {
      id,
      name: m.Name || id,
      source: m.Source,
      manifestPublisher: m.Publisher,
      ...templates.find((t) => t.id === id),
    };
  });
writeFileSync(
  'catalog/evergreen.json',
  JSON.stringify({
    provider: 'evergreen',
    source: 'https://github.com/aaronparker/evergreen',
    updatedAt: new Date().toISOString(),
    items,
  }),
);
console.log({ applications: items.length, packageFactoryTemplates: templates.length });
