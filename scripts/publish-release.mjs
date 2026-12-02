#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitHub } from './release-api.mjs';
import { identity, provenance, provenanceOf, owns, numberOf, requiredAssets, tagPrefix, publishedReleases } from './release-product.mjs';
import { sha256, verifyDirectory, archiveFiles, validateDeploy, validateMarketing } from './release-archive.mjs';

// GitHub documents `open` (upload in progress) and, after an upload 502, an empty `starter`
// asset whose binary may not exist. Only these explicit states skip the byte comparison;
// any other unreadable asset aborts instead of authorizing deletion.
const INCOMPLETE_ASSET_STATES = new Set(['starter', 'open']);
const incomplete = asset => INCOMPLETE_ASSET_STATES.has(asset.state);

// Reads this run's release and the product's tags directly, never the whole release history.
export async function inspect(api, id) {
  const tags = await api.tagNames(tagPrefix(id.product));
  // Looked up by tag, a published release always wins over a leftover draft carrying the same tag.
  const release = await api.optional(`/releases/tags/${id.tag}`) || await ownDraft(api, id);
  const ref = await api.optional(`/git/ref/tags/${id.tag}`);
  if (release && !owns(release, id)) throw new Error('Release belongs to another run');
  if (ref && (ref.object.type !== 'commit' || ref.object.sha !== id.sha)) throw new Error('Conflicting tag; tags are never moved');
  if (ref && !release) throw new Error('Tag exists without our release provenance');
  if (release && !release.draft && !ref) throw new Error('Published release has no tag');
  // The product's highest-numbered published release decides whether this run was superseded.
  const { value: newest } = await publishedReleases(api, tags, id.product).next();
  const stale = Boolean(newest) && numberOf(newest.tag_name, id.product) > id.run_number;
  // A superseded run never publishes, so report it as stale and let the workflow skip it. The
  // read-only inspect job cannot see this run's own draft, so `release` is unset on its reruns.
  if (!release && !stale && id.product === 'cli' && tags.some(t => {
    const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(t);
    return m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= id.run_number));
  })) throw new Error('CLI run number must exceed existing legacy/CLI tags');
  return { release, stale, published: Boolean(release && !release.draft) };
}

// A draft has no tag until it is published, so this run's own draft is found among the newest
// releases. One that has fallen off that page is left for pruning and a fresh draft is made.
async function ownDraft(api, id) {
  const drafts = (await api.releasePage(1)).releases.filter(r => r.draft && r.tag_name === id.tag);
  if (drafts.some(r => !owns(r, id))) throw new Error('Release belongs to another run');
  return drafts[0] || null;
}

// A run that fails after creating its draft leaves it behind, visible only to writers. Runs of
// one product are serialized by their workflow's concurrency group, so a lower-numbered draft of
// this product belongs to a run that is not running; a day's grace leaves it to a prompt retry.
// Only drafts this automation created are deleted, never a person's, and each is re-read just
// before deletion because GitHub has no conditional delete.
const DRAFT_GRACE_MS = 24 * 60 * 60 * 1000;
// The fractional part of the golden ratio: its multiples spread evenly over [0, 1) at every scale.
const GOLDEN = (Math.sqrt(5) - 1) / 2;
export async function pruneDrafts(api, id, now = Date.now()) {
  const abandoned = release => {
    const number = numberOf(release.tag_name, id.product);
    const origin = provenanceOf(release);
    return release.draft === true && number !== null && number < id.run_number &&
      origin?.product === id.product && origin.tag === release.tag_name &&
      now - Date.parse(release.created_at) > DRAFT_GRACE_MS;
  };
  // A draft starts on the newest page, but can fall behind it before its grace ends, or be listed
  // further down by its commit's day, so each run also reads one older page, never more. It is the
  // run number times the golden ratio, scaled to the older pages: successive runs, consecutive or
  // not, spread evenly over them however long the list has grown. (The run number modulo the page
  // count grows with it and stays in a band, never reaching the end.) A draft behind the newest
  // page is so reached within a few times as many runs as there are pages, but by no hard bound.
  const newest = await api.releasePage(1);
  const pages = [1];
  const listed = [...newest.releases];
  if (newest.pages > 1) {
    pages.push(2 + Math.floor((id.run_number * GOLDEN) % 1 * (newest.pages - 1)));
    listed.push(...(await api.releasePage(pages[1])).releases);
  }
  const pruned = [];
  for (const draft of listed.filter(abandoned)) {
    if (!Number.isSafeInteger(draft.id)) throw new Error('Invalid GitHub release');
    const current = await api.optional(`/releases/${draft.id}`);
    if (!current || !abandoned(current)) continue;
    await api.api(`/releases/${draft.id}`, 'DELETE');
    pruned.push(draft.tag_name);
  }
  return { pruned, pages, of: newest.pages };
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
  if (command === 'prune-drafts') {
    const swept = await pruneDrafts(api, id);
    const where = `release ${swept.pages.length > 1 ? 'pages' : 'page'} ${swept.pages.join(' and ')} of ${swept.of}`;
    console.log(swept.pruned.length ? `Deleted abandoned drafts on ${where}: ${swept.pruned.join(', ')}` : `No abandoned drafts on ${where}`);
    return swept;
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
