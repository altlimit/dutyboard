// Bounded GitHub reads. Mutations are reconciled by the publisher on rerun, never blindly retried.
export async function requestBytes(url, { token, method = 'GET', body, accept = 'application/vnd.github+json', limit = 128 * 1024 * 1024, fetcher = fetch, onHeaders } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetcher(url, {
        method, signal: AbortSignal.timeout(60_000),
        headers: { accept, 'user-agent': 'dutyboard-release', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' }) },
        body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
      });
      if (!res.ok) {
        await res.body?.cancel();
        const err = new Error(`GitHub request failed (${res.status})`);
        err.status = res.status;
        throw err;
      }
      onHeaders?.(res.headers);
      // Successful asset deletion returns 204 with no stream to consume.
      if (!res.body) return Buffer.alloc(0);
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > limit) throw new Error('Response exceeds byte limit');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch (err) {
      if (method !== 'GET' || attempt === 2 || (err.status && err.status !== 429 && err.status < 500)) throw err;
      await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
}

export class GitHub {
  constructor(repo, token, fetcher = fetch) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Invalid repository');
    this.base = `https://api.github.com/repos/${repo}`;
    this.token = token;
    this.fetcher = fetcher;
  }
  async api(path, method = 'GET', body) {
    const bytes = await requestBytes(`${this.base}${path}`, { token: this.token, method, body, limit: 16 * 1024 * 1024, fetcher: this.fetcher });
    return bytes.length ? JSON.parse(bytes) : null;
  }
  async optional(path) {
    try { return await this.api(path); } catch (e) { if (e.status === 404) return null; throw e; }
  }
  async pages(path) {
    const all = [];
    for (let page = 1; page <= 20; page++) {
      const rows = await this.api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(rows)) throw new Error('Invalid GitHub list');
      all.push(...rows);
      if (rows.length < 100) return all;
    }
    throw new Error('GitHub pagination exceeded 2000 entries; refusing incomplete history');
  }
  // Every tag name under a prefix. GitHub answers this in one unpaginated response (thousands of
  // refs, no Link header), so it is complete or it fails: past the byte limit it refuses.
  async tagNames(prefix) {
    if (!/^[\w.-]+$/.test(prefix)) throw new Error('Invalid tag prefix');
    const refs = await this.api(`/git/matching-refs/tags/${prefix}`);
    if (!Array.isArray(refs) || refs.some(r => typeof r?.ref !== 'string' || !r.ref.startsWith('refs/tags/'))) throw new Error('Invalid GitHub ref list');
    return refs.map(r => r.ref.slice('refs/tags/'.length));
  }
  // One page of releases, ordered by commit day, with drafts for a token that may write (drafts
  // have no tag to look up by), and how many pages there are. GitHub names the last page in its
  // Link header; without one, a full page still means there is another.
  async releasePage(page) {
    if (!Number.isSafeInteger(page) || page < 1) throw new Error('Invalid page');
    let link = '';
    const bytes = await requestBytes(`${this.base}/releases?per_page=100&page=${page}`, {
      token: this.token, limit: 16 * 1024 * 1024, fetcher: this.fetcher, onHeaders: headers => { link = headers.get('link') || ''; },
    });
    const releases = JSON.parse(bytes);
    if (!Array.isArray(releases)) throw new Error('Invalid GitHub list');
    const last = /[?&]page=(\d+)>;\s*rel="last"/.exec(link);
    const pages = last ? Math.max(page, Number(last[1])) : page + (releases.length === 100 ? 1 : 0);
    if (!Number.isSafeInteger(pages)) throw new Error('Invalid GitHub list');
    return { releases, pages };
  }
  async download(asset) {
    if (!Number.isSafeInteger(asset.id) || asset.size > 128 * 1024 * 1024) throw new Error('Invalid release asset');
    return requestBytes(`${this.base}/releases/assets/${asset.id}`, { token: this.token, accept: 'application/octet-stream', fetcher: this.fetcher });
  }
  async upload(release, name, bytes) {
    // Do not send credentials to an API-provided URL outside GitHub's upload service.
    const url = new URL(release.upload_url.split('{')[0]);
    if (url.origin !== 'https://uploads.github.com' || !url.pathname.startsWith('/repos/')) throw new Error('Invalid upload URL');
    url.searchParams.set('name', name);
    return JSON.parse(await requestBytes(url, { token: this.token, method: 'POST', body: bytes, fetcher: this.fetcher }));
  }
}
