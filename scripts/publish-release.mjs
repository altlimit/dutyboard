#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitHub } from './release-api.mjs';
import { identity, provenance, owns, requiredAssets, newerRelease } from './release-product.mjs';
import { sha256, verifyDirectory, archiveFiles, validateDeploy, validateMarketing } from './release-archive.mjs';

// GitHub documents `open` (upload in progress) and, after an upload 502, an empty `starter`
// asset whose binary may not exist. Only these explicit states skip the byte comparison;
// any other unreadable asset aborts instead of authorizing deletion.
const INCOMPLETE_ASSET_STATES = new Set(['starter', 'open']);
const incomplete = asset => INCOMPLETE_ASSET_STATES.has(asset.state);

export async function inspect(api, id) {
  const releases = await api.pages('/releases');
  const release = releases.find(r => r.tag_name === id.tag);
  const ref = await api.optional(`/git/ref/tags/${id.tag}`);
  if (release && !owns(release, id)) throw new Error('Release belongs to another run');
  if (ref && (ref.object.type !== 'commit' || ref.object.sha !== id.sha)) throw new Error('Conflicting tag; tags are never moved');
  if (ref && !release) throw new Error('Tag exists without our release provenance');
  if (release && !release.draft && !ref) throw new Error('Published release has no tag');
  const stale = newerRelease(releases, id);
  // A superseded run never publishes, so report it as stale and let the workflow skip it. The
  // read-only inspect job cannot see this run's own draft, so `release` is unset on its reruns.
  if (!release && !stale && id.product === 'cli') {
    const tags = await api.pages('/tags');
    if (tags.some(t => {
      const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(t.name);
      return m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= id.run_number));
    })) throw new Error('CLI run number must exceed existing legacy/CLI tags');
  }
  return { release, stale, published: Boolean(release && !release.draft) };
}

export async function publish(api, id, dir) {
  const state = await inspect(api, id);
  if (state.published) return { ...state, unchanged: true };
  if (state.stale) throw new Error('A newer release is already published');
  const names = requiredAssets(id);
  verifyDirectory(names, dir, id.product);
  if (id.product === 'site') {
    validateDeploy(archiveFiles(readFileSync(join(dir, `dutyboard-deploy_${id.version}.tar.gz`))), id.version);
    validateMarketing(archiveFiles(readFileSync(join(dir, `dutyboard-site_${id.version}.tar.gz`))));
  }
  // The draft's target_commitish creates the tag only on publication. A failed build or signing
  // job cannot create a release; a failed upload leaves only this run's resumable draft.
  let release = state.release || await api.api('/releases', 'POST', {
    tag_name: id.tag, target_commitish: id.sha, name: `${id.product === 'cli' ? 'DutyBoard CLI' : 'DutyBoard site'} ${id.version}`,
    body: `${provenance(id)}\nBuilt from ${id.sha}, workflow run ${id.run_id} (${id.run_number}).`, draft: true, prerelease: false, make_latest: 'false',
  });
  const assets = await api.pages(`/releases/${release.id}/assets`);
  for (const name of names) {
    const bytes = readFileSync(join(dir, name));
    const old = assets.find(a => a.name === name);
    if (old) {
      if (!incomplete(old) && sha256(await api.download(old)) === sha256(bytes)) continue;
      // Only our still-private draft may be repaired, including non-deterministic signatures.
      const current = await api.api(`/releases/${release.id}`);
      if (!current.draft || !owns(current, id)) throw new Error('Release changed during upload');
      await api.api(`/releases/assets/${old.id}`, 'DELETE');
    }
    await api.upload(release, name, bytes);
  }
  const complete = await api.pages(`/releases/${release.id}/assets`);
  for (const name of names) {
    const asset = complete.find(a => a.name === name);
    if (!asset || incomplete(asset) || sha256(await api.download(asset)) !== sha256(readFileSync(join(dir, name)))) throw new Error(`Incomplete uploaded release: ${name}`);
  }
  const final = await inspect(api, id);
  if (final.stale) throw new Error('Newer release won; leaving this draft private');
  if (final.published) return final;
  release = await api.api(`/releases/${release.id}`, 'PATCH', { draft: false, make_latest: id.product === 'cli' ? 'true' : 'false' });
  return { release, published: true, stale: false };
}

export async function run(command, api, id, dir = 'release') {
  if (command === 'inspect') {
    const state = await inspect(api, id);
    const value = `published=${state.published}\nstale=${state.stale}\n`;
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, value);
    console.log(value.trim());
    return state;
  }
  if (command === 'publish') return publish(api, id, dir);
  if (command === 'guard-site') {
    const state = await inspect(api, id);
    if (!state.published || state.stale) throw new Error('Site activation refused: unpublished or superseded run');
    return state;
  }
  if (command === 'checksums') {
    const names = requiredAssets(id).filter(n => n !== 'checksums.txt' && n !== 'DutyBoard-Desktop.exe.sha256');
    writeFileSync(join(dir, 'checksums.txt'), names.map(n => `${sha256(readFileSync(join(dir, n)))}  ${n}\n`).join(''));
    return;
  }
  throw new Error('Unknown release command');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run(process.argv[2], new GitHub(process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN), identity(), process.argv[3] || 'release');
}
