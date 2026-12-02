import { buildVersion } from './build-version.mjs';

export function identity(env = process.env) {
  const product = env.DUTYBOARD_RELEASE_TRACK;
  if (!['cli', 'site'].includes(product)) throw new Error('Release product must be cli or site');
  if (!/^[1-9]\d{0,4}$/.test(env.GITHUB_RUN_NUMBER || '')) throw new Error('Invalid run number');
  const version = buildVersion(`2.${env.GITHUB_RUN_NUMBER}.0`);
  if (env.DUTYBOARD_BUILD_VERSION !== version) throw new Error('Build version differs from workflow run');
  if (!/^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ID || '') || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA || '')) throw new Error('Invalid run identity');
  if (env.GITHUB_REF !== 'refs/heads/main' || !['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)) throw new Error('Only main publication is allowed');
  return { product, version, tag: `${product === 'site' ? 'site-' : ''}v${version}`, run_id: env.GITHUB_RUN_ID, run_number: Number(env.GITHUB_RUN_NUMBER), sha: env.GITHUB_SHA };
}
export const provenance = id => `<!-- dutyboard-release ${JSON.stringify(id)} -->`;
export function owns(release, id) {
  return release.tag_name === id.tag && release.body?.includes(provenance(id));
}
// The identity a release was created with, or null for a release this automation did not create.
export function provenanceOf(release) {
  const m = /<!-- dutyboard-release (\{[^\n]*\}) -->/.exec(release.body || '');
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}
export function numberOf(tag, product) {
  const m = new RegExp(`^${product === 'site' ? 'site-' : ''}v2\\.(0|[1-9]\\d*)\\.0$`).exec(tag);
  return m && Number.isSafeInteger(Number(m[1])) ? Number(m[1]) : null;
}
// CLI tags share the prefix with legacy and any future major version, which inspect must also see.
export const tagPrefix = product => product === 'site' ? 'site-v' : 'v';

// Tags above a release with no public release of their own (pushed by hand, or a prerelease) that a
// walk steps over. More than this and the tags are not what publication made, so it refuses.
const MAX_UNPUBLISHED = 10;

// Published releases of a product, highest run number first, found from its tag names: publication
// creates the tag and drafts have none, so no release history is read, one lookup per release.
export async function* publishedReleases(api, names, product) {
  const tags = names.filter(n => numberOf(n, product) !== null).sort((a, b) => numberOf(b, product) - numberOf(a, product));
  let unpublished = 0;
  for (const tag of tags) {
    const release = await api.optional(`/releases/tags/${tag}`);
    if (release && release.tag_name !== tag) throw new Error('Invalid GitHub release');
    if (release && !release.draft && !release.prerelease) yield release;
    else if (++unpublished > MAX_UNPUBLISHED) throw new Error(`More than ${MAX_UNPUBLISHED} ${product} tags have no public release; refusing to guess the history`);
  }
}
export function requiredAssets(id) {
  if (id.product === 'site') return [`dutyboard-deploy_${id.version}.tar.gz`, `dutyboard-site_${id.version}.tar.gz`, 'checksums.txt'];
  return ['linux', 'darwin', 'windows'].flatMap(os => ['amd64', 'arm64'].map(arch => `dutyboard_${id.version}_${os}_${arch}.${os === 'windows' ? 'zip' : 'tar.gz'}`)).concat(
    `dutyboard-web_${id.version}.tar.gz`, 'checksums.txt', 'DutyBoard-Desktop.exe', 'DutyBoard-Setup.exe', 'DutyBoard-Desktop.exe.sha256');
}
