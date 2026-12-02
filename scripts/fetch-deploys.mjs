#!/usr/bin/env node
// Restore up to five legacy combined releases and five independent site releases, all verified before
// replacing deploy/. New site folders never share a namespace with legacy /deploy/v2.N.0/.
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitHub } from './release-api.mjs';
import { numberOf, publishedReleases, tagPrefix } from './release-product.mjs';
import { archiveFiles, checksums, verifyChecksum, validateDeploy, validateMarketing, extractFiles } from './release-archive.mjs';

// Combined CLI and deploy releases ended with v2.39.0, and automation never attaches a deploy
// archive to a plain-v release, so this set is frozen: it is looked up by tag, not found in history.
const LEGACY_DEPLOYS = ['v2.39.0', 'v2.38.0', 'v2.37.0'];

function retention(keep) {
  if (!Number.isInteger(keep) || keep < 1 || keep > 5) throw new Error('Retention must be 1..5 per product');
  return keep;
}
export function selectDeploys(releases, keep = 5) {
  retention(keep);
  const groups = { legacy: [], site: [] };
  for (const r of releases) {
    if (r.draft || r.prerelease) continue;
    const match = /^(site-)?v(2\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(r.tag_name);
    if (!match) continue;
    const [, prefix, version] = match;
    if (prefix && numberOf(r.tag_name, 'site') === null) continue;
    const name = `dutyboard-deploy_${version}.tar.gz`;
    const asset = r.assets?.find(a => a.name === name);
    if (!asset && !prefix) continue; // New plain-v releases are CLI-only.
    if (!asset || !r.assets.some(a => a.name === 'checksums.txt')) throw new Error(`Incomplete deploy release ${r.tag_name}`);
    groups[prefix ? 'site' : 'legacy'].push({ release: r, version, folder: r.tag_name, asset });
  }
  for (const values of Object.values(groups)) values.sort((a, b) => {
    const av = a.version.split('.').map(Number);
    const bv = b.version.split('.').map(Number);
    return bv[1] - av[1] || bv[2] - av[2];
  });
  return { legacy: groups.legacy.slice(0, keep), site: groups.site.slice(0, keep) };
}
export async function verifiedArchive(api, release, name) {
  const asset = release.assets.find(a => a.name === name);
  const sum = release.assets.find(a => a.name === 'checksums.txt');
  if (!asset || !sum) throw new Error(`Missing release archive or checksums: ${name}`);
  const sums = checksums(await api.download(sum));
  const bytes = await api.download(asset);
  verifyChecksum(bytes, name, sums);
  return archiveFiles(bytes);
}
// The newest site releases come from the site tags and one lookup each, never the release history.
async function retainedReleases(api, keep) {
  const releases = [];
  for await (const release of publishedReleases(api, await api.tagNames(tagPrefix('site')), 'site')) {
    releases.push(release);
    if (releases.length === keep) break;
  }
  for (const tag of LEGACY_DEPLOYS) {
    const release = await api.optional(`/releases/tags/${tag}`);
    if (release) releases.push(release);
  }
  return releases;
}
export async function restore(api, { out = 'site/public/deploy', keep = 5, expectedTag } = {}) {
  const selected = selectDeploys(await retainedReleases(api, retention(keep)), keep);
  const newest = selected.site[0] || selected.legacy[0];
  if (!newest) throw new Error('No deploy release found; refusing empty deploy history');
  if (expectedTag && newest.folder !== expectedTag) throw new Error('Site run superseded or missing from release history');
  const temp = mkdtempSync(join(tmpdir(), 'dutyboard-deploy-'));
  try {
    for (const item of [...selected.legacy, ...selected.site]) {
      const files = await verifiedArchive(api, item.release, item.asset.name);
      validateDeploy(files, item.version);
      extractFiles(files, join(temp, item.folder));
      console.log(`  deploy/${item.folder}/`);
    }
    cpSync(join(temp, newest.folder), join(temp, 'latest'), { recursive: true });
    // Leave the current tree untouched if any history download or validation fails.
    rmSync(out, { force: true, recursive: true });
    mkdirSync(out, { recursive: true });
    cpSync(temp, out, { recursive: true });
  } finally { rmSync(temp, { recursive: true, force: true }); }
  return newest;
}
export async function restoreSite(api, tag, out = 'site/public') {
  if (numberOf(tag, 'site') === null) throw new Error('Invalid site tag');
  const release = await api.api(`/releases/tags/${tag}`);
  if (release.draft || release.prerelease) throw new Error('Site release is not public');
  const files = await verifiedArchive(api, release, `dutyboard-site_${tag.slice(6)}.tar.gz`);
  validateMarketing(files);
  const temp = mkdtempSync(join(tmpdir(), 'dutyboard-site-'));
  try {
    extractFiles(files, temp);
    rmSync(out, { force: true, recursive: true });
    mkdirSync(out, { recursive: true });
    cpSync(temp, out, { recursive: true });
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const api = new GitHub(process.env.GITHUB_REPOSITORY || 'altlimit/dutyboard', process.env.GH_TOKEN);
  const tag = process.env.DUTYBOARD_SITE_TAG;
  if (tag) await restoreSite(api, tag);
  await restore(api, { expectedTag: tag });
}
