#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { GitHub, requestBytes } from './release-api.mjs';
import { identity, provenance, requiredAssets } from './release-product.mjs';
import { inspect, publish, pruneDrafts, run } from './publish-release.mjs';
import { archiveFiles, checksums, sha256, validateDeploy } from './release-archive.mjs';
import { selectDeploys, restore, restoreSite } from './fetch-deploys.mjs';

const env = { DUTYBOARD_RELEASE_TRACK: 'cli', DUTYBOARD_BUILD_VERSION: '2.62.0', GITHUB_RUN_NUMBER: '62', GITHUB_RUN_ID: '1234', GITHUB_SHA: 'a'.repeat(40), GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push' };
const cli = identity(env);
const site = identity({ ...env, DUTYBOARD_RELEASE_TRACK: 'site' });
assert.notEqual(cli.tag, site.tag, 'equal workflow counters use distinct tags');
for (const override of [{ GITHUB_REF: 'refs/pull/1/merge' }, { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_RUN_NUMBER: '01' }, { GITHUB_RUN_NUMBER: '65536', DUTYBOARD_BUILD_VERSION: '2.65536.0' }, { GITHUB_SHA: '../bad' }, { DUTYBOARD_BUILD_VERSION: '2.61.0' }]) assert.throws(() => identity({ ...env, ...override }));

// Stateful public API double: inject loss of the response AFTER every mutation. A retry must
// reconcile the remote state, whether the last call created a draft, uploaded bytes or published.
// As on GitHub, publication creates a release's tag, a draft has none, and a release is found by tag
// only once published. `tags` are pushed by hand: `sha` is the commit their ref names.
class Remote {
  constructor() { this.releases = []; this.tags = [{ name: 'v2.39.0' }]; this.bytes = new Map(); this.next = 10; this.writes = 0; this.failAt = 0; this.latest = 'v2.39.0'; this.deleted = []; }
  mutation(value) { if (++this.writes === this.failAt) throw new Error('connection lost after write'); return structuredClone(value); }
  async tagNames(prefix) {
    const names = new Set([...this.tags.map(t => t.name), ...this.releases.filter(r => !r.draft).map(r => r.tag_name)]);
    return [...names].filter(name => name.startsWith(prefix));
  }
  // Newest first, drafts included: the publish job's token may write.
  async releasePage(page) {
    const listed = this.releases.toReversed();
    return { releases: structuredClone(listed.slice((page - 1) * 100, page * 100)), pages: Math.max(1, Math.ceil(listed.length / 100)) };
  }
  async pages(path) {
    const r = this.releases.find(r => path === `/releases/${r.id}/assets`);
    if (r) return structuredClone(r.assets);
    throw new Error(`Unexpected pages ${path}`);
  }
  async optional(path) {
    if (path.startsWith('/git/ref/tags/')) {
      const name = path.slice('/git/ref/tags/'.length);
      const r = this.releases.find(r => r.tag_name === name && !r.draft);
      if (r) return { object: { type: 'commit', sha: r.target_commitish } };
      const pushed = this.tags.find(t => t.name === name);
      return pushed ? { object: { type: 'commit', sha: pushed.sha || 'f'.repeat(40) } } : null;
    }
    if (!path.startsWith('/releases/')) throw new Error(`Unexpected optional ${path}`);
    const r = this.releases.find(r => path === `/releases/${r.id}` || (path === `/releases/tags/${r.tag_name}` && !r.draft));
    return r ? structuredClone(r) : null;
  }
  async api(path, method = 'GET', body) {
    if (path === '/releases' && method === 'POST') {
      const id = this.next++;
      const r = { ...body, id, assets: [], created_at: new Date().toISOString(), upload_url: `https://uploads.github.com/repos/test/test/releases/${id}/assets{?name,label}` };
      this.releases.push(r); return this.mutation(r);
    }
    if (path.startsWith('/releases/assets/') && method === 'DELETE') {
      const id = Number(path.split('/').pop());
      for (const r of this.releases) r.assets = r.assets.filter(a => a.id !== id);
      this.bytes.delete(id); return this.mutation(null);
    }
    const r = this.releases.find(r => path === `/releases/${r.id}` || (path === `/releases/tags/${r.tag_name}` && !r.draft));
    if (!r) throw Object.assign(new Error(`GitHub request failed (404) ${path}`), { status: 404 });
    if (method === 'GET') return structuredClone(r);
    if (method === 'DELETE') {
      assert.equal(r.draft, true, 'only a draft is ever deleted');
      this.releases = this.releases.filter(other => other !== r);
      this.deleted.push(r.tag_name);
      return this.mutation(null);
    }
    assert.equal(method, 'PATCH');
    Object.assign(r, body);
    if (body.make_latest === 'true') this.latest = r.tag_name;
    return this.mutation(r);
  }
  async upload(release, name, bytes) {
    const r = this.releases.find(r => r.id === release.id);
    assert.equal(r.draft, true, 'published assets are immutable');
    const a = { id: this.next++, name, size: bytes.length };
    r.assets.push(a); this.bytes.set(a.id, Buffer.from(bytes)); return this.mutation(a);
  }
  async download(asset) { return this.bytes.get(asset.id); }
  // A release as an earlier run left it, with checksums.txt covering every file.
  seedRelease(tag_name, files, flags = {}) {
    const sums = Object.entries(files).map(([name, bytes]) => `${sha256(bytes)}  ${name}\n`).join('');
    const release = { id: this.next++, tag_name, draft: false, prerelease: false, ...flags, assets: [] };
    for (const [name, bytes] of Object.entries({ ...files, 'checksums.txt': Buffer.from(sums) })) {
      const asset = { id: this.next++, name, size: bytes.length, state: 'uploaded' };
      release.assets.push(asset); this.bytes.set(asset.id, Buffer.from(bytes));
    }
    this.releases.push(release);
    return release;
  }
}
// Keep the real GitHub adapter in recovery tests: successful DELETEs have no body, and a
// failed upload can leave metadata whose binary download is unavailable.
class HTTPRemote extends Remote {
  requests = [];
  failUpload = false;
  listUploadAs = null;
  onUpload = null;
  downloadStatus = null;
  beforeReleaseRead = null;
  fetch = async (input, options = {}) => {
    const url = new URL(input);
    const path = url.pathname.replace('/repos/test/test', '');
    const method = options.method || 'GET';
    const body = Buffer.isBuffer(options.body) ? options.body : options.body ? JSON.parse(options.body) : undefined;
    this.requests.push({ method, path, query: url.search });
    if (path.startsWith('/git/matching-refs/tags/')) {
      const names = await this.tagNames(path.slice('/git/matching-refs/tags/'.length));
      return Response.json(names.map(name => ({ ref: `refs/tags/${name}`, object: { type: 'commit' } })));
    }
    if (method === 'GET' && (path.startsWith('/git/ref/') || /^\/releases\/(tags\/[^/]+|\d+)$/.test(path))) {
      if (/^\/releases\/\d+$/.test(path)) this.beforeReleaseRead?.();
      const found = await this.optional(path);
      return Response.json(found || {}, { status: found ? 200 : 404 });
    }
    if (method === 'DELETE') {
      await this.api(path, method);
      return new Response(null, { status: 204 });
    }
    if (path.startsWith('/releases/assets/')) {
      const id = Number(path.split('/').pop());
      if (this.downloadStatus || !this.bytes.has(id)) return new Response(null, { status: this.downloadStatus || 404 });
      return new Response(this.bytes.get(id));
    }
    if (url.hostname === 'uploads.github.com') {
      assert.equal(method, 'POST');
      const release = this.releases.find(r => path === `/releases/${r.id}/assets`);
      const asset = await this.upload(release, url.searchParams.get('name'), this.failUpload ? Buffer.alloc(0) : body);
      const stored = release.assets.find(a => a.id === asset.id);
      stored.state = this.failUpload ? 'starter' : 'uploaded';
      if (this.failUpload) {
        this.failUpload = false;
        this.bytes.delete(asset.id);
        return new Response(null, { status: 502 });
      }
      const response = Response.json(stored, { status: 201 });
      // The upload can answer 201 while the asset list still reports it incomplete.
      if (this.listUploadAs) { stored.state = this.listUploadAs; this.listUploadAs = null; }
      this.onUpload?.();
      return response;
    }
    if (method === 'GET' && path === '/releases') {
      // As GitHub does: rel="last" on every page but the last.
      const page = Number(url.searchParams.get('page') || 1);
      const { releases, pages } = await this.releasePage(page);
      const at = n => `<https://api.github.com/repositories/1/releases?per_page=100&page=${n}>`;
      const headers = page < pages ? { link: `${at(page + 1)}; rel="next", ${at(pages)}; rel="last"` } : {};
      return Response.json(releases, { headers });
    }
    if (method === 'GET' && path.endsWith('/assets')) return Response.json(await this.pages(path));
    return Response.json(await this.api(path, method, body));
  };
  adapter() { return new GitHub('test/test', 'fixture', this.fetch); }
  async seedDraft(id, name, state, bytes = Buffer.from('previous build')) {
    const draft = await this.api('/releases', 'POST', { tag_name: id.tag, target_commitish: id.sha, body: provenance(id), draft: true });
    const asset = await this.upload(draft, name, bytes);
    this.releases[0].assets[0].state = state;
    if (state !== 'uploaded') this.bytes.delete(asset.id);
    return asset;
  }
}
const temp = mkdtempSync(join(tmpdir(), 'release-check-'));
try {
  const cliDir = join(temp, 'cli'); mkdirSync(cliDir);
  for (const name of requiredAssets(cli)) writeFileSync(join(cliDir, name), `fixture ${name}`);
  writeFileSync(join(cliDir, 'DutyBoard-Desktop.exe.sha256'), `${sha256(readFileSync(join(cliDir, 'DutyBoard-Desktop.exe')))}  DutyBoard-Desktop.exe\n`);
  await run('checksums', null, cli, cliDir);
  assert.equal(await new GitHub('test/test', '', async () => new Response(null, { status: 204 })).api('/releases/assets/123', 'DELETE'), null);
  // The upload URL comes from the API response; the token must never leave GitHub's upload host.
  for (const upload_url of [
    'https://evil.example/repos/test/test/releases/1/assets{?name,label}',
    'http://uploads.github.com/repos/test/test/releases/1/assets{?name,label}',
    'https://uploads.github.com.evil.example/repos/test/test/releases/1/assets{?name,label}',
    'https://uploads.github.com@evil.example/repos/test/test/releases/1/assets{?name,label}',
    'https://uploads.github.com/orgs/test/releases/1/assets{?name,label}',
  ]) {
    let fetches = 0;
    const github = new GitHub('test/test', 'fixture', async () => { fetches++; return Response.json({ id: 1 }, { status: 201 }); });
    await assert.rejects(github.upload({ upload_url }, 'asset.bin', Buffer.from('bytes')), /Invalid upload URL/);
    assert.equal(fetches, 0, `no request, and so no token, reaches ${upload_url}`);
  }
  const repaired = new HTTPRemote();
  const obsolete = await repaired.seedDraft(cli, requiredAssets(cli)[0], 'uploaded');
  await publish(repaired.adapter(), cli, cliDir);
  assert.equal(repaired.latest, cli.tag);
  assert.ok(!repaired.bytes.has(obsolete.id));
  const replacement = repaired.releases[0].assets.find(a => a.name === obsolete.name);
  assert.deepEqual(repaired.bytes.get(replacement.id), readFileSync(join(cliDir, obsolete.name)));
  const written = repaired.writes;
  await publish(repaired.adapter(), cli, '/nonexistent');
  assert.equal(repaired.writes, written, 'HTTP adapter preserves published bytes');

  const interrupted = new HTTPRemote(); interrupted.failUpload = true;
  await assert.rejects(publish(interrupted.adapter(), cli, cliDir), /502/);
  const starter = interrupted.releases[0].assets[0];
  assert.equal(starter.state, 'starter'); assert.equal(starter.size, 0);
  assert.equal(interrupted.latest, 'v2.39.0');
  await publish(interrupted.adapter(), cli, cliDir);
  assert.equal(interrupted.latest, cli.tag, 'one rerun repairs an interrupted starter upload');
  assert.ok(!interrupted.requests.some(r => r.method === 'GET' && r.path === `/releases/assets/${starter.id}`), 'starter cleanup does not depend on unavailable binary content');
  assert.ok(interrupted.requests.some(r => r.method === 'DELETE' && r.path === `/releases/assets/${starter.id}`));

  const publishedWrites = interrupted.writes;
  interrupted.releases[0].assets[0].state = 'starter';
  await publish(interrupted.adapter(), cli, '/nonexistent');
  assert.equal(interrupted.writes, publishedWrites, 'even incomplete published assets stay immutable');

  const unavailable = new HTTPRemote();
  await unavailable.seedDraft(cli, requiredAssets(cli)[0], 'uploaded');
  unavailable.downloadStatus = 404;
  const writesBefore = unavailable.writes;
  await assert.rejects(publish(unavailable.adapter(), cli, cliDir), /404/);
  assert.equal(unavailable.writes, writesBefore, 'download failure is not permission to delete');
  const opened = new HTTPRemote();
  const open = await opened.seedDraft(cli, requiredAssets(cli)[0], 'open', Buffer.alloc(0));
  await publish(opened.adapter(), cli, cliDir);
  assert.equal(opened.latest, cli.tag, 'one run repairs an open asset left on our draft');
  assert.ok(!opened.requests.some(r => r.method === 'GET' && r.path === `/releases/assets/${open.id}`));
  const unknown = new HTTPRemote();
  await unknown.seedDraft(cli, requiredAssets(cli)[0], 'processing');
  const unknownWrites = unknown.writes;
  await assert.rejects(publish(unknown.adapter(), cli, cliDir), /404/);
  assert.equal(unknown.writes, unknownWrites, 'only documented incomplete states skip the byte comparison');
  for (const change of ['published', 'ownership']) {
    const raced = new HTTPRemote();
    await raced.seedDraft(cli, requiredAssets(cli)[0], 'starter', Buffer.alloc(0));
    raced.beforeReleaseRead = () => {
      if (change === 'published') raced.releases[0].draft = false;
      else raced.releases[0].body = provenance({ ...cli, run_id: '999' });
    };
    const before = raced.writes;
    await assert.rejects(publish(raced.adapter(), cli, cliDir), /changed during upload/);
    assert.equal(raced.writes, before, 'starter removal rechecks draft ownership');
  }
  for (const state of ['open', 'starter']) {
    const listed = new HTTPRemote(); listed.listUploadAs = state;
    await assert.rejects(publish(listed.adapter(), cli, cliDir), /Incomplete uploaded release/);
    assert.equal(listed.releases[0].draft, true, 'an incomplete listing keeps the draft private');
    assert.equal(listed.latest, 'v2.39.0');
    await publish(listed.adapter(), cli, cliDir);
    assert.equal(listed.latest, cli.tag, `one rerun replaces an upload GitHub still lists as ${state}`);
  }
  const overtaken = new HTTPRemote();
  overtaken.onUpload = () => {
    if (overtaken.releases.some(r => r.tag_name === 'v2.63.0')) return;
    overtaken.releases.push({ id: overtaken.next++, tag_name: 'v2.63.0', draft: false, assets: [] });
    overtaken.latest = 'v2.63.0';
  };
  await assert.rejects(publish(overtaken.adapter(), cli, cliDir), /Newer release won/);
  assert.ok(!overtaken.requests.some(r => r.method === 'PATCH'), 'a run overtaken during upload never promotes');
  assert.equal(overtaken.latest, 'v2.63.0');
  assert.equal(overtaken.releases.find(r => r.tag_name === cli.tag).draft, true);

  for (let boundary = 1; boundary <= requiredAssets(cli).length + 2; boundary++) {
    const remote = new Remote(); remote.failAt = boundary;
    await assert.rejects(publish(remote, cli, cliDir), /connection lost/);
    if (remote.releases[0]?.draft) assert.equal(remote.latest, 'v2.39.0');
    remote.failAt = 0;
    await publish(remote, cli, cliDir);
    assert.equal(remote.latest, cli.tag);
    const writes = remote.writes;
    await publish(remote, cli, '/does-not-exist');
    assert.equal(remote.writes, writes, 'published rerun does not rebuild/read local files or mutate');
  }
  const missing = new Remote();
  rmSync(join(cliDir, 'DutyBoard-Setup.exe'));
  await assert.rejects(publish(missing, cli, cliDir));
  assert.equal(missing.writes, 0, 'no draft/latest change without the signed installer');
  writeFileSync(join(cliDir, 'DutyBoard-Setup.exe'), 'resigned installer');
  await run('checksums', null, cli, cliDir);
  const retry = new Remote(); retry.failAt = 3;
  await assert.rejects(publish(retry, cli, cliDir)); retry.failAt = 0;
  writeFileSync(join(cliDir, requiredAssets(cli)[0]), 'new build bytes');
  await run('checksums', null, cli, cliDir);
  await publish(retry, cli, cliDir); // Own draft repairs only.
  const collision = new Remote(); collision.tags.push({ name: cli.tag, sha: 'b'.repeat(40) });
  await assert.rejects(inspect(collision, cli), /Conflicting tag/);
  const bare = new Remote(); bare.tags.push({ name: cli.tag, sha: cli.sha });
  await assert.rejects(publish(bare, cli, cliDir), /Tag exists without our release provenance/);
  assert.equal(bare.writes, 0, 'our own tag without our release is never adopted');
  // The read-only inspect job cannot see this run's draft, so a superseded rerun has no release.
  const overtakenCli = new Remote();
  overtakenCli.releases.push({ id: 1, tag_name: 'v2.63.0', draft: false, assets: [] }); overtakenCli.tags.push({ name: 'v2.63.0' });
  assert.equal((await inspect(overtakenCli, cli)).stale, true, 'a superseded CLI run reports stale and is skipped');
  for (const tag of ['v2.63.0', 'v2.62.1', 'v3.0.0']) {
    for (const higher of [[], [{ id: 1, tag_name: tag, draft: true, assets: [] }]]) {
      const unreleased = new Remote(); unreleased.tags.push({ name: tag }); unreleased.releases.push(...higher);
      await assert.rejects(inspect(unreleased, cli), /exceed/, `a higher tag ${tag} without a newer published release still blocks`);
    }
  }
  // A newer prerelease, or a tag pushed by hand, does not supersede a run, but more of them above it
  // than publication could have left means the tags cannot be trusted.
  const prereleased = new Remote(); prereleased.releases.push({ id: 1, tag_name: 'site-v2.63.0', draft: false, prerelease: true, assets: [] });
  assert.equal((await inspect(prereleased, site)).stale, false);
  for (const [count, outcome] of [[10, false], [11, /no public release/]]) {
    const gaps = new Remote();
    for (let n = 63; n < 63 + count; n++) gaps.tags.push({ name: `site-v2.${n}.0` });
    if (outcome) await assert.rejects(inspect(gaps, site), outcome);
    else assert.equal((await inspect(gaps, site)).stale, false);
  }
  const alien = new Remote(); alien.releases.push({ tag_name: cli.tag, draft: true, body: provenance({ ...cli, run_id: '999' }) });
  await assert.rejects(inspect(alien, cli), /another run/);
  const stale = new Remote(); stale.releases.push({ tag_name: 'v2.63.0', draft: false });
  await assert.rejects(publish(stale, cli, cliDir), /newer/);
  assert.equal(stale.writes, 0);
  for (const [id, other] of [[cli, 'site-v2.999.0'], [site, 'v2.999.0']]) {
    const products = new Remote(); products.tags = []; products.releases.push({ id: 1, tag_name: other, draft: false, assets: [] });
    assert.equal((await inspect(products, id)).stale, false, `${other} never supersedes a ${id.product} run`);
  }

  const source = join(temp, 'source'); mkdirSync(join(source, 'console'), { recursive: true });
  const code = Buffer.from('export default {}'); const html = Buffer.from('<html>fixture</html>');
  const manifest = { altengine: 1, name: 'dutyboard', version: site.version, instances: { functions: { functions: { board: { module: { url: './board.mjs', sha256: sha256(code) } } } }, console: { site: { base: './console/', files: { '/index.html': { size: html.length, hash: sha256(html) } } } } } };
  writeFileSync(join(source, 'board.mjs'), code); writeFileSync(join(source, 'console/index.html'), html); writeFileSync(join(source, 'altengine.json'), JSON.stringify(manifest));
  const tar = dir => execFileSync('tar', ['--format=ustar', '-czf', '-', '-C', dir, '.']);
  const deployBytes = tar(source);
  validateDeploy(archiveFiles(deployBytes), site.version);
  assert.throws(() => validateDeploy(archiveFiles(deployBytes), '2.1.0'), /identity/);
  assert.throws(() => archiveFiles(Buffer.from('bad gzip')));
  assert.throws(() => checksums(Buffer.from('a'.repeat(64) + '  ../bad\n')));
  symlinkSync('/etc/passwd', join(source, 'unsafe'));
  assert.throws(() => archiveFiles(tar(source)), /links/); rmSync(join(source, 'unsafe'));
  const traversal = execFileSync('tar', ['--format=ustar', '--transform=s,board.mjs,../escape,', '-czf', '-', '-C', source, 'board.mjs']);
  assert.throws(() => archiveFiles(traversal), /Unsafe/);
  assert.throws(() => archiveFiles(gzipSync(Buffer.alloc(512))), /empty/);
  const files = archiveFiles(deployBytes); files.set('board.mjs', Buffer.from('tampered'));
  assert.throws(() => validateDeploy(files, site.version), /hash/);

  // A deploy bundle at any version; `hash` lets a test break the function hash.
  const deployArchive = (version, body = code, hash = sha256(body)) => {
    const dir = mkdtempSync(join(temp, 'bundle-')); mkdirSync(join(dir, 'console'));
    const bundle = structuredClone(manifest); bundle.version = version; bundle.instances.functions.functions.board.module.sha256 = hash;
    writeFileSync(join(dir, 'board.mjs'), body); writeFileSync(join(dir, 'console/index.html'), html); writeFileSync(join(dir, 'altengine.json'), JSON.stringify(bundle));
    return tar(dir);
  };

  const siteDir = join(temp, 'site'); mkdirSync(siteDir);
  const marketing = join(temp, 'marketing'); mkdirSync(marketing); writeFileSync(join(marketing, 'index.html'), 'marketing');
  const deployName = `dutyboard-deploy_${site.version}.tar.gz`;
  const marketingName = `dutyboard-site_${site.version}.tar.gz`;
  writeFileSync(join(siteDir, deployName), deployBytes);
  writeFileSync(join(siteDir, marketingName), tar(marketing));
  await run('checksums', null, site, siteDir);
  // Published releases are immutable, so invalid bytes must fail before any draft is created,
  // touched or promoted, with or without this run's earlier draft.
  const refusesBeforePublication = async (name, bytes, pattern) => {
    const valid = readFileSync(join(siteDir, name));
    writeFileSync(join(siteDir, name), bytes);
    await run('checksums', null, site, siteDir);
    for (const existingDraft of [false, true]) {
      const invalid = new HTTPRemote();
      if (existingDraft) await invalid.seedDraft(site, deployName, 'uploaded', deployBytes);
      const before = invalid.writes;
      await assert.rejects(publish(invalid.adapter(), site, siteDir), pattern);
      assert.equal(invalid.writes, before, `invalid ${name} never creates or promotes a draft`);
    }
    writeFileSync(join(siteDir, name), valid);
    await run('checksums', null, site, siteDir);
  };
  await refusesBeforePublication(marketingName, Buffer.from('not gzip'), /header/);
  for (const [kind, pattern] of [['missing-index', /Invalid marketing/], ['deploy-path', /Invalid marketing/], ['deploy-file', /Invalid marketing/], ['unsupported-path', /Unsafe/], ['link', /links/]]) {
    const bad = join(temp, kind); mkdirSync(bad);
    writeFileSync(join(bad, kind === 'missing-index' ? 'readme.txt' : 'index.html'), 'fixture');
    if (kind === 'deploy-path') { mkdirSync(join(bad, 'deploy')); writeFileSync(join(bad, 'deploy/altengine.json'), '{}'); }
    if (kind === 'deploy-file') writeFileSync(join(bad, 'deploy'), 'fixture');
    if (kind === 'unsupported-path') writeFileSync(join(bad, 'bad name.txt'), 'fixture');
    if (kind === 'link') symlinkSync('index.html', join(bad, 'alias.html'));
    await refusesBeforePublication(marketingName, tar(bad), pattern);
  }
  await refusesBeforePublication(deployName, Buffer.from('not gzip'), /header/);
  await refusesBeforePublication(deployName, deployArchive('2.1.0'), /identity/);
  await refusesBeforePublication(deployName, deployArchive(site.version, Buffer.from('tampered'), sha256(code)), /Function hash/);
  const remote = new HTTPRemote(); await publish(remote.adapter(), site, siteDir);
  assert.equal(remote.latest, 'v2.39.0', 'site never moves GitHub latest');
  const publicDir = join(temp, 'public');
  await restoreSite(remote.adapter(), site.tag, publicDir);
  await restore(remote.adapter(), { out: join(publicDir, 'deploy'), expectedTag: site.tag });
  assert.equal(JSON.parse(readFileSync(join(publicDir, 'deploy/latest/altengine.json'))).version, site.version);
  assert.equal(readFileSync(join(publicDir, 'index.html'), 'utf8'), 'marketing');
  remote.releases.push({ tag_name: 'site-v2.63.0', draft: false });
  await assert.rejects(run('guard-site', remote, site), /superseded/);
  remote.releases.pop();
  const ownDraft = new Remote();
  ownDraft.releases.push({ id: 1, tag_name: site.tag, target_commitish: site.sha, body: provenance(site), draft: true, assets: [] });
  for (const unpublished of [new Remote(), ownDraft]) await assert.rejects(run('guard-site', unpublished, site), /unpublished/);
  const asset = remote.releases[0].assets.find(a => a.name.startsWith('dutyboard-deploy'));
  remote.bytes.set(asset.id, Buffer.from('corrupt archive'));
  await assert.rejects(restore(remote, { out: join(publicDir, 'deploy') }), /Checksum/);
  assert.ok(existsSync(join(publicDir, 'deploy/latest/altengine.json')), 'failed restore preserves previous tree');

  // Every refusal leaves the previously served tree exactly as it was.
  const refusesUntouched = async (action, pattern) => {
    const out = mkdtempSync(join(temp, 'served-'));
    writeFileSync(join(out, 'previous.html'), 'previous');
    await assert.rejects(action(out), pattern);
    assert.deepEqual(readdirSync(out), ['previous.html']);
    assert.equal(readFileSync(join(out, 'previous.html'), 'utf8'), 'previous');
  };
  const bundle = (version, body) => ({ [`dutyboard-deploy_${version}.tar.gz`]: deployArchive(version, body) });
  const overtakenSite = new HTTPRemote();
  overtakenSite.seedRelease(site.tag, bundle(site.version));
  overtakenSite.seedRelease('site-v2.63.0', bundle('2.63.0'));
  await refusesUntouched(out => restore(overtakenSite.adapter(), { out, expectedTag: site.tag }), /superseded/);
  const cliOnly = new HTTPRemote();
  cliOnly.seedRelease('v2.62.0', { 'dutyboard-web_2.62.0.tar.gz': Buffer.from('web') });
  cliOnly.seedRelease('v2.39.0', { 'dutyboard-web_2.39.0.tar.gz': Buffer.from('web') });
  for (const empty of [new HTTPRemote(), cliOnly]) await refusesUntouched(out => restore(empty.adapter(), { out }), /No deploy release/);
  // GitHub does not find a draft by tag at all; a prerelease it finds is refused.
  for (const [flags, refusal] of [[{ draft: true }, /404/], [{ prerelease: true }, /not public/]]) {
    const hidden = new HTTPRemote();
    hidden.seedRelease(site.tag, { [marketingName]: tar(marketing) }, flags);
    await refusesUntouched(out => restoreSite(hidden.adapter(), site.tag, out), refusal);
  }
  // Migration: site releases own /deploy/latest/ even when legacy numbers are higher or equal,
  // and both namespaces keep their versioned folders.
  const migration = new HTTPRemote();
  migration.seedRelease('v2.39.0', bundle('2.39.0'));
  migration.seedRelease('site-v2.37.0', bundle('2.37.0'));
  const migrated = join(temp, 'migrated');
  await restore(migration.adapter(), { out: migrated });
  assert.equal(JSON.parse(readFileSync(join(migrated, 'latest/altengine.json'))).version, '2.37.0', 'a lower site version still becomes latest');
  for (const [folder, version] of [['v2.39.0', '2.39.0'], ['site-v2.37.0', '2.37.0']]) assert.equal(JSON.parse(readFileSync(join(migrated, folder, 'altengine.json'))).version, version);
  const legacyCode = Buffer.from('export default { legacy: true }');
  const sameVersion = new HTTPRemote();
  sameVersion.seedRelease('v2.37.0', bundle('2.37.0', legacyCode));
  sameVersion.seedRelease('site-v2.37.0', bundle('2.37.0'));
  const same = join(temp, 'same-version');
  await restore(sameVersion.adapter(), { out: same });
  assert.deepEqual(readFileSync(join(same, 'latest/board.mjs')), code, 'the site bundle wins an equal legacy version');
  assert.deepEqual(readFileSync(join(same, 'v2.37.0/board.mjs')), legacyCode);
  console.log('HTTP recovery passed: bodyless deletion, starter/open upload retry, ownership races, immutable releases, archive validation before publication, superseded runs and deploy migration');

  // A leftover draft carrying the run's tag, even another run's, never shadows its published release.
  for (const leftover of [site, { ...site, run_id: '999' }]) {
    const duplicated = new HTTPRemote();
    duplicated.seedRelease(site.tag, bundle(site.version), { body: provenance(site), target_commitish: site.sha });
    duplicated.releases.push({ id: duplicated.next++, tag_name: site.tag, draft: true, body: provenance(leftover), assets: [] });
    assert.equal((await run('guard-site', duplicated.adapter(), site)).release.draft, false);
    assert.equal((await publish(duplicated.adapter(), site, '/nonexistent')).unchanged, true);
    assert.equal(duplicated.writes, 0);
    assert.ok(!duplicated.requests.some(r => r.path === '/releases'), 'a published run never reads the release list');
  }
  // Two drafts of one run (a create whose answer was lost): publication completes one of them.
  const twice = new HTTPRemote();
  for (let i = 0; i < 2; i++) await twice.api('/releases', 'POST', { tag_name: site.tag, target_commitish: site.sha, body: provenance(site), draft: true });
  await publish(twice.adapter(), site, siteDir);
  assert.equal((await run('guard-site', twice.adapter(), site)).published, true);
  assert.equal(twice.releases.filter(r => r.tag_name === site.tag && !r.draft).length, 1);
  const misrouted = new Remote(); misrouted.releases.push({ id: 1, tag_name: 'site-v2.63.0', draft: false, assets: [] });
  const lookup = misrouted.optional.bind(misrouted);
  misrouted.optional = async path => path === '/releases/tags/site-v2.63.0' ? { tag_name: 'site-v2.64.0', draft: false } : lookup(path);
  await assert.rejects(inspect(misrouted, site), /Invalid GitHub release/);

  // Pruning deletes only drafts this automation made for older runs of the same product, a day on.
  const day = 24 * 60 * 60 * 1000;
  const ago = ms => new Date(Date.now() - ms).toISOString();
  const runOf = (n, product = 'cli') => identity({ ...env, DUTYBOARD_RELEASE_TRACK: product, GITHUB_RUN_NUMBER: String(n), DUTYBOARD_BUILD_VERSION: `2.${n}.0` });
  const draftBy = (remote, owner, flags = {}) => ({ id: remote.next++, tag_name: owner.tag, draft: true, body: provenance(owner), created_at: ago(2 * day), assets: [], ...flags });
  const pruning = new HTTPRemote();
  const leftBy = (owner, flags) => {
    const release = draftBy(pruning, owner, flags);
    pruning.releases.push(release);
    return release;
  };
  const abandoned = leftBy(runOf(60));
  const racing = leftBy(runOf(59));
  const kept = [
    leftBy(runOf(61), { created_at: ago(day / 2) }), // its run may still be retried
    leftBy(cli), // this run's own
    leftBy(runOf(64)), // a newer run's
    leftBy(runOf(58), { draft: false }), // published
    leftBy(runOf(57, 'site')), // the other product's
    leftBy(runOf(56), { body: 'Drafted by hand' }), // a person's
    leftBy(runOf(55), { created_at: undefined }), // of unknown age
    leftBy(runOf(54), { tag_name: 'v2.54.1' }), // outside the product's numbering
  ];
  // Published between the listing and the deletion: the re-read just before deleting sees it.
  pruning.beforeReleaseRead = () => { racing.draft = false; };
  assert.deepEqual(await run('prune-drafts', pruning.adapter(), cli), { pruned: ['v2.60.0'], pages: [1], of: 1 });
  assert.deepEqual(pruning.deleted, ['v2.60.0']);
  assert.deepEqual(pruning.requests.filter(r => r.method === 'DELETE').map(r => r.path), [`/releases/${abandoned.id}`]);
  assert.ok([...kept, racing].every(r => pruning.releases.includes(r)), 'everything else is untouched');
  assert.deepEqual(await pruneDrafts(new HTTPRemote().adapter(), site), { pruned: [], pages: [1], of: 1 });

  // Drafts behind the newest page are reached too, with published releases and drafts that must
  // stay ahead of them. Each run reads the newest page and one older page chosen by its run number,
  // so successive runs clear page 2, 3 and 4 in turn, reading two pages each.
  const buried = new HTTPRemote();
  const newestFirst = Array.from({ length: 330 }, (_, i) => ({ id: buried.next++, tag_name: `v2.${2000 - i}.0`, draft: false, assets: [] }));
  newestFirst.splice(10, 0, draftBy(buried, runOf(70), { created_at: ago(day / 2) }), draftBy(buried, runOf(71, 'site')), draftBy(buried, runOf(72), { body: 'Drafted by hand' }));
  const lost = [runOf(60), runOf(61), runOf(62)].map(owner => draftBy(buried, owner));
  for (const [index, draft] of [[150, lost[0]], [250, lost[1]], [330, lost[2]], [151, draftBy(buried, runOf(73), { created_at: ago(day / 2) })]]) newestFirst.splice(index, 0, draft);
  buried.releases = newestFirst.toReversed();
  const keptBehind = buried.releases.filter(r => !lost.includes(r));
  assert.equal((await buried.releasePage(1)).pages, 4);
  const buriedPages = new Set();
  for (let n = 2400; lost.some(r => buried.releases.includes(r)); n++) {
    const before = buried.requests.length;
    const { pruned, pages } = await pruneDrafts(buried.adapter(), runOf(n));
    buriedPages.add(pages[1]);
    assert.ok(pruned.every(tag => lost.some(r => r.tag_name === tag)), 'only the lost drafts');
    assert.equal(buried.requests.slice(before).filter(r => r.path === '/releases').length, 2);
    assert.ok(n < 2400 + 12, 'reached within three times as many runs as there are pages');
  }
  assert.deepEqual([...buriedPages].sort(), [2, 3, 4]);
  assert.deepEqual(buried.deleted.sort(), ['v2.60.0', 'v2.61.0', 'v2.62.0']);
  assert.ok(keptBehind.every(r => buried.releases.includes(r)), 'published releases and protected drafts stay');

  // As on a shared main, each run of either product publishes a release ahead of everything, so the
  // list grows while cleanup sweeps it, and the page count grows with the run number. A draft at
  // the very end and one in the middle are still reached, by every run's cleanup and when some
  // successful runs skip theirs, two pages a run. (The run number modulo the page count grew along,
  // stayed on pages 2 to 51 and never reached the end.) Modeled over many list sizes and skip
  // patterns, the golden-ratio pick needs at most about seven times as many runs as there are pages.
  const growing = async skipsCleanup => {
    const remote = new HTTPRemote();
    const published = n => ['', 'site-'].map(prefix => ({ id: remote.next++, tag_name: `${prefix}v2.${n}.0`, draft: false, assets: [] }));
    const atEnd = draftBy(remote, runOf(60, 'site'));
    const inMiddle = draftBy(remote, runOf(61, 'site'));
    remote.releases.push(atEnd);
    for (let n = 1; n <= 3000; n++) {
      remote.releases.push(...published(n));
      if (n === 1500) remote.releases.push(inMiddle, draftBy(remote, runOf(62, 'site'), { created_at: ago(day / 2) }));
    }
    let cleanups = 0;
    for (let n = 3001; remote.releases.includes(atEnd) || remote.releases.includes(inMiddle); n++) {
      remote.releases.push(...published(n));
      if (skipsCleanup(n)) continue;
      const before = remote.requests.length;
      const { of } = await pruneDrafts(remote.adapter(), runOf(n, 'site'));
      assert.equal(remote.requests.slice(before).filter(r => r.path === '/releases').length, 2);
      assert.ok(++cleanups <= 8 * of, `${cleanups} cleanups over ${of} pages`);
    }
    assert.deepEqual(remote.deleted.sort(), ['site-v2.60.0', 'site-v2.61.0'], 'only the abandoned drafts');
    return cleanups;
  };
  const grown = [await growing(() => false), await growing(n => n % 2 === 0), await growing(n => n % 3 === 0 || n % 7 === 0)];

  // Over 2,000 releases and tags of each product: inspection, publication, the activation guard,
  // restore and pruning each read a fixed handful of responses, never the history or a second page.
  const big = new HTTPRemote();
  for (let n = 100; n < 2295; n++) {
    for (const tag of [`v2.${n}.0`, `site-v2.${n}.0`]) big.releases.push({ id: big.next++, tag_name: tag, draft: false, prerelease: false, assets: [{ id: big.next++, name: 'checksums.txt', size: 1 }] });
  }
  for (let n = 2295; n < 2300; n++) big.seedRelease(`site-v2.${n}.0`, bundle(`2.${n}.0`));
  big.seedRelease('v2.39.0', bundle('2.39.0'));
  const deepDraft = draftBy(big, runOf(60, 'site'));
  big.releases.splice(1000, 0, deepDraft);
  assert.ok((await big.tagNames('site-v')).length > 2000 && (await big.tagNames('v')).length > 2000);
  const bigRun = (n, product) => identity({ ...env, DUTYBOARD_RELEASE_TRACK: product, GITHUB_RUN_NUMBER: String(n), DUTYBOARD_BUILD_VERSION: `2.${n}.0` });
  const bigSite = bigRun(2300, 'site');
  // Only pruning reads past the newest page, and then just one older page.
  const counted = async (limit, action, olderPages = 0) => {
    const before = big.requests.length;
    const value = await action(big.adapter());
    const requests = big.requests.slice(before);
    assert.ok(requests.length <= limit, `${requests.length} requests, expected at most ${limit}`);
    assert.ok(requests.every(r => r.path !== '/tags'), 'no tag history listing');
    assert.ok(requests.filter(r => (new URLSearchParams(r.query).get('page') ?? '1') !== '1').length <= olderPages, 'no page past the newest');
    return value;
  };
  assert.deepEqual(await counted(5, api => inspect(api, bigSite)), { release: null, stale: false, published: false });
  assert.equal((await counted(5, api => inspect(api, bigRun(2300, 'cli')))).stale, false);
  for (const product of ['cli', 'site']) assert.equal((await counted(5, api => inspect(api, bigRun(99, product)))).stale, true);
  const bigDir = join(temp, 'big'); mkdirSync(bigDir);
  writeFileSync(join(bigDir, `dutyboard-deploy_${bigSite.version}.tar.gz`), deployArchive(bigSite.version));
  writeFileSync(join(bigDir, `dutyboard-site_${bigSite.version}.tar.gz`), tar(marketing));
  await run('checksums', null, bigSite, bigDir);
  await counted(20, api => publish(api, bigSite, bigDir));
  assert.equal((await counted(4, api => run('guard-site', api, bigSite))).published, true);
  const bigOut = join(temp, 'big-deploy');
  assert.equal((await counted(21, api => restore(api, { out: bigOut, expectedTag: bigSite.tag }))).folder, bigSite.tag);
  assert.equal(JSON.parse(readFileSync(join(bigOut, 'latest/altengine.json'))).version, bigSite.version);
  assert.deepEqual(readdirSync(bigOut).sort(), ['latest', 'site-v2.2296.0', 'site-v2.2297.0', 'site-v2.2298.0', 'site-v2.2299.0', 'site-v2.2300.0', 'v2.39.0']);
  // A draft some 3,400 releases deep is reached, at most four requests a run: two pages, then a
  // re-read and the deletion.
  let sweeps = 0;
  for (let n = 2301; big.releases.includes(deepDraft); n++) {
    const { of } = await counted(4, api => pruneDrafts(api, bigRun(n, 'site')), 1);
    assert.ok(++sweeps <= 8 * of, `${sweeps} cleanups over ${of} pages`);
  }
  assert.deepEqual(big.deleted, ['site-v2.60.0']);
  console.log(`bounded history passed: own release and retained releases by tag, newer releases from tags, a published release over a duplicate draft, draft-only pruning that reaches buried drafts as the list grows (${grown.join(', ')} cleanups with every run, every other and some skipped; 3,400 deep in ${sweeps}), and over 2,000 releases in a fixed number of requests`);
  const release = n => ({ tag_name: `site-v2.${n}.0`, assets: [{ name: `dutyboard-deploy_2.${n}.0.tar.gz` }, { name: 'checksums.txt' }] });
  const history = Array.from({ length: 8 }, (_, i) => release(i + 7));
  history.push(...Array.from({ length: 8 }, (_, i) => ({ ...release(i + 31), tag_name: `v2.${i + 31}.0` })), { tag_name: 'v2.99.0', assets: [] });
  const picked = selectDeploys(history);
  assert.equal(picked.site.length, 5); assert.equal(picked.legacy.length, 5);
  assert.equal(picked.site[0].folder, 'site-v2.14.0'); assert.equal(picked.legacy[0].folder, 'v2.38.0');
  assert.throws(() => selectDeploys([release(10)], 100));

  // Exercise the actual static deployment entrypoint: retry an idempotent upload, then verify
  // the last-moment guard can refuse activation even after all bytes were staged.
  for (const mode of ['ready', 'stale', 'activation-fails']) {
    const probe = `
      import assert from 'node:assert/strict';
      const release = ${JSON.stringify({ ...site, tag_name: site.tag, body: provenance(site), draft: false })};
      let uploads = 0, activations = 0;
      globalThis.fetch = async (url, options = {}) => {
        assert.ok(options.signal instanceof AbortSignal);
        const path = String(url);
        if (path.includes('api.github.com')) {
          const releases = [release, ...(${JSON.stringify(mode)} === 'stale' ? [{ tag_name: 'site-v2.63.0', draft: false }] : [])];
          if (path.includes('/git/matching-refs/tags/')) return Response.json(releases.map(r => ({ ref: 'refs/tags/' + r.tag_name })));
          if (path.includes('/git/ref/')) return Response.json({ object: { type: 'commit', sha: release.sha } });
          const found = releases.find(r => path.endsWith('/releases/tags/' + r.tag_name));
          return found ? Response.json(found) : new Response('{}', { status: 404 });
        }
        if (path.endsWith('/deployments')) {
          const files = JSON.parse(options.body).files;
          const file = Object.values(files)[0];
          return Response.json({ deployment_id: 'deploy-test', missing_count: 1, file_count: 1, uploads: [{ path_hash: file.hash, upload_url: 'https://storage.example/upload', method: 'PUT' }] });
        }
        if (path.endsWith('/upload')) {
          uploads++;
          return new Response('', { status: uploads === 1 ? 503 : 200 });
        }
        if (path.endsWith('/activate')) {
          assert.equal(uploads, 2);
          activations++;
          assert.notEqual(${JSON.stringify(mode)}, 'stale');
          return Response.json({ url: 'https://site.example', file_count: 1, total_bytes: 9 }, { status: ${JSON.stringify(mode)} === 'activation-fails' ? 502 : 200 });
        }
        throw new Error('Unexpected URL');
      };
      await import(${JSON.stringify(new URL('./deploy-site.mjs', import.meta.url).href)});
      assert.equal(activations, 1);
    `;
    const options = { env: { ...process.env, ...env, DUTYBOARD_RELEASE_TRACK: 'site', GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'test/repo', GH_TOKEN: 'test', ALTENGINE_KEY: 'test', ALTENGINE_URL: 'https://platform.example', DUTYBOARD_SITE_DIR: marketing }, stdio: 'pipe' };
    if (mode === 'ready') execFileSync(process.execPath, ['--input-type=module', '-e', probe], options);
    else assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', probe], options), mode === 'stale' ? /superseded/ : /502/);
  }

  let calls = 0;
  const pager = new GitHub('test/repo', '', async (url) => { calls++; return Response.json(url.includes('page=2') ? [] : Array.from({ length: 100 }, (_, id) => ({ id }))); });
  assert.equal((await pager.pages('/releases')).length, 100); assert.equal(calls, 2);
  calls = 0;
  const endless = new GitHub('test/repo', '', async () => { calls++; return Response.json(Array(100).fill({})); });
  await assert.rejects(endless.pages('/releases'), /pagination/); assert.equal(calls, 20);
  const refs = new GitHub('test/repo', '', async url => {
    assert.equal(new URL(url).pathname, '/repos/test/repo/git/matching-refs/tags/site-v');
    return Response.json([{ ref: 'refs/tags/site-v2.1.0' }, { ref: 'refs/tags/site-v2.10.0' }]);
  });
  assert.deepEqual(await refs.tagNames('site-v'), ['site-v2.1.0', 'site-v2.10.0']);
  await assert.rejects(refs.tagNames('../heads'), /Invalid tag prefix/);
  for (const answer of [{ message: 'Not Found' }, [{ ref: 'refs/heads/main' }], [null]]) {
    await assert.rejects(new GitHub('test/repo', '', async () => Response.json(answer)).tagNames('v'), /Invalid GitHub ref list/);
  }
  const paged = (rows, link) => new GitHub('test/repo', '', async () => Response.json(rows, { headers: link ? { link } : {} }));
  const fullPage = Array.from({ length: 100 }, (_, id) => ({ id }));
  const at = n => `<https://api.github.com/repositories/1/releases?per_page=100&page=${n}>`;
  assert.equal((await paged(fullPage, `${at(2)}; rel="next", ${at(7)}; rel="last"`).releasePage(1)).pages, 7);
  assert.equal((await paged(fullPage).releasePage(1)).pages, 2, 'without a Link header a full page still has a next');
  assert.equal((await paged([{ id: 1 }], `${at(1)}; rel="first", ${at(2)}; rel="prev"`).releasePage(3)).pages, 3, 'the last page names no last');
  await assert.rejects(paged({}).releasePage(1), /Invalid GitHub list/);
  await assert.rejects(paged([]).releasePage(0), /Invalid page/);
  calls = 0;
  await assert.rejects(requestBytes('https://example.com', { fetcher: async (_url, opts) => { calls++; assert.ok(opts.signal instanceof AbortSignal); throw new Error('timeout'); } }), /timeout/);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(requestBytes('https://example.com', { method: 'POST', fetcher: async () => { calls++; throw new Error('timeout'); } }), /timeout/);
  assert.equal(calls, 1, 'ambiguous mutations are not retried blindly');
  await assert.rejects(requestBytes('https://example.com', { limit: 1, fetcher: async () => new Response('large') }), /byte limit/);
} finally { rmSync(temp, { force: true, recursive: true }); }

// Contract tests of the actual trigger lists, including root exceptions and permissions.
const cliWorkflow = readFileSync('.github/workflows/release.yml', 'utf8');
const siteWorkflow = readFileSync('.github/workflows/deploy-site.yml', 'utf8');
const paths = text => [...text.matchAll(/^      - "([^"]+)"$/gm)].map(m => m[1]);
const watches = (text, path) => paths(text).some(pattern => pattern.endsWith('/**') ? path.startsWith(pattern.slice(0, -2)) : pattern === path);
for (const [path, c, s] of [['cli/internal/app/app.go', true, false], ['app/src/App.vue', false, true], ['functions/build.mjs', false, true], ['backend/access.json', false, true], ['site/src/index.html', false, true], ['package-lock.json', false, true], ['scripts/build-version.mjs', false, true], ['agent/OPERATING.md', false, true], ['.goreleaser.yaml', true, false], ['scripts/stage-cli-assets.mjs', true, false], ['.github/workflows/release.yml', true, false], ['.github/workflows/deploy-site.yml', false, true], ['scripts/publish-release.mjs', true, true]]) {
  assert.equal(watches(cliWorkflow, path), c, `CLI: ${path}`); assert.equal(watches(siteWorkflow, path), s, `site: ${path}`);
}
for (const workflow of [cliWorkflow, siteWorkflow]) {
  assert.ok(workflow.includes('branches: [main]'));
  assert.ok(workflow.includes('DUTYBOARD_BUILD_VERSION: 2.${{ github.run_number }}.0'));
  assert.equal((workflow.match(/contents: write/g) || []).length, 1);
  assert.ok(!workflow.includes('actions: write') && !workflow.includes('tags:') && !workflow.includes('--clobber'));
  // Pruning runs only in the one job that may write, after publication, and never fails it.
  assert.match(workflow, /run: node scripts\/publish-release\.mjs publish\n(.*\n){2}      # .*\n      - run: node scripts\/publish-release\.mjs prune-drafts\n        continue-on-error: true\n/);
  assert.ok(!workflow.includes('schedule:') && !workflow.includes('always()'));
}
assert.match(siteWorkflow, /deploy:\n    needs: \[inspect, publish\]\n    if: >-\n      !cancelled\(\) && /, 'a cancelled run never activates');
assert.ok(!readFileSync('.goreleaser.yaml', 'utf8').includes('extra_files'), 'publish-release.mjs alone publishes, and writes checksums.txt');
assert.match(cliWorkflow, /GORELEASER_CURRENT_TAG: v\$\{\{ env.DUTYBOARD_BUILD_VERSION \}\}/);
assert.match(cliWorkflow, /needs: \[release, desktop-sign\]/);
assert.match(cliWorkflow, /throw 'Signing configuration is required/);
assert.match(cliWorkflow, /Get-AuthenticodeSignature/);
assert.match(siteWorkflow, /DUTYBOARD_SITE_TAG: site-v/);
assert.ok(!readFileSync('.goreleaser.yaml', 'utf8').includes('dutyboard-deploy'));
assert.ok(readFileSync('site/src/index.html', 'utf8').includes('/releases/latest/download/DutyBoard-Setup.exe'));
assert.ok(readFileSync('.github/workflows/ci.yml', 'utf8').includes('Install, install over it, uninstall'));
console.log('release publication passed: independent paths, identities, draft recovery at every write, immutable reruns, signing gate, stale pointers, verified archives and bounded network failures');
