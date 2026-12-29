import { createHash } from 'node:crypto';
export function githubFixtureData() {
  const bytes = Buffer.from('simulated MSI installer'),
    sha256 = createHash('sha256').update(bytes).digest('hex'),
    asset = {
      id: 300,
      name: 'App-1.2.3-x64.msi',
      state: 'uploaded',
      size: bytes.length,
      updated_at: '2026-09-01T10:00:00Z',
      digest: 'sha256:' + sha256,
    };
  const repo = {
      id: 100,
      full_name: 'vendor/app',
      private: false,
      description: 'Fixture application',
    },
    release = {
      id: 200,
      tag_name: 'v1.2.3',
      draft: false,
      prerelease: false,
      published_at: '2026-09-01T09:00:00Z',
    };
  const data = {
    bytes,
    repo,
    release,
    assets: [asset],
    releases: [release],
    requests: [],
    status: 200,
    redirect: null,
  };
  data.fetch = async (url, options = {}) => {
    data.requests.push({ url: String(url), options });
    if (data.status !== 200) return new Response('{}', { status: data.status });
    if (String(url).includes('githubusercontent.com')) return new Response(data.bytes);
    const p = new URL(url).pathname;
    let value;
    if (p === '/repos/vendor/app') value = data.repo;
    else if (p.endsWith('/releases/latest') || p.endsWith('/releases/200')) value = data.release;
    else if (p.endsWith('/releases')) value = data.releases;
    else if (p.endsWith('/releases/200/assets')) value = data.assets;
    else if (p.endsWith('/releases/assets/300'))
      return data.redirect
        ? new Response(null, { status: 302, headers: { location: data.redirect } })
        : new Response(data.bytes);
    else return new Response('{}', { status: 404 });
    return Response.json(value);
  };
  return data;
}
