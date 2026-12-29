import { recipeIdentity } from './reuse.js';
import { discoveryKey } from './domain.js';
import { manifestDownload, approvedDownloadHost } from './download-policy.js';

function downloadUrl(value) {
  try {
    const u = new URL(value);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.port
      ? u
      : null;
  } catch {
    return null;
  }
}
const checksum = (value) => String(value || '').toUpperCase();

// Provider mirror selection can change while the release itself stays identical.
// Reuse an actual approved URL from this profile's history; never invent a URL or approve a host.
export function approvedReleaseDownload(store, tenantId, recipe, release) {
  if (!['evergreen', 'winget'].includes(recipe.source)) return release;
  if (manifestDownload(recipe)) return release;
  const current = downloadUrl(release.uri),
    hosts = (recipe.allowedHosts || []).map((h) => h.toLowerCase());
  if (!current || approvedDownloadHost(current.hostname, hosts)) return release;
  const signatureRequired =
    recipe.requireSignature && String(recipe.signerPattern || '').replace(/[*?\s]/g, '').length > 0;
  if (!/^[A-F0-9]{64}$/.test(checksum(release.sha256)) && !signatureRequired) return release;
  const sameSource = (old) => old && recipeIdentity(old) === recipeIdentity(recipe);
  const candidates = [];
  const previous = store.get('release', `${tenantId}:${recipe.id}`, tenantId);
  if (previous?.discoveryKey === discoveryKey(recipe))
    candidates.push({ release: previous, reference: previous.id });
  for (const b of store.all('build', tenantId))
    if (b.recipeId === recipe.id && sameSource(b.recipe))
      candidates.push({ release: b.release, reference: b.id });
  for (const j of store.all('job', tenantId)) {
    if (j.payload.recipeId !== recipe.id) continue;
    if (j.kind === 'build' && sameSource(j.payload.recipe))
      candidates.push({ release: j.payload.release, reference: j.id });
    else if (
      j.kind === 'discover' &&
      j.status === 'succeeded' &&
      j.payload.discoveryKey === discoveryKey(recipe)
    )
      candidates.push({ release: j.result, reference: j.id });
  }
  for (const candidate of candidates) {
    const old = candidate.release,
      url = downloadUrl(old?.uri);
    if (
      !url ||
      !hosts.includes(url.hostname.toLowerCase()) ||
      old.version !== release.version ||
      old.architecture !== release.architecture ||
      old.type !== release.type ||
      checksum(old.sha256) !== checksum(release.sha256)
    )
      continue;
    if (
      !old.version ||
      !old.architecture ||
      !old.type ||
      url.pathname.split('/').at(-1) !== current.pathname.split('/').at(-1)
    )
      continue;
    return {
      ...release,
      uri: old.uri,
      discoveredUri: release.uri,
      downloadSource: 'approved-release-history',
      downloadReference: candidate.reference,
    };
  }
  return release;
}
