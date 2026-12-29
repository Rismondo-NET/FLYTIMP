export const manifestDownload = (recipe) =>
  recipe.source === 'winget' && recipe.downloadPolicy !== 'approved-hosts';

// Keep SourceForge service/mirror approval aligned with Resolve-FactoryDownloadUri.
const sourceForgeDownloadHost =
  /^(?:sourceforge\.net|downloads\.sourceforge\.net|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.dl\.sourceforge\.net)$/;

export function approvedDownloadHost(host, allowedHosts = []) {
  host = host.toLowerCase();
  const hosts = allowedHosts.map((value) => value.toLowerCase());
  return (
    hosts.includes(host) ||
    (sourceForgeDownloadHost.test(host) &&
      hosts.some((value) => sourceForgeDownloadHost.test(value)))
  );
}
