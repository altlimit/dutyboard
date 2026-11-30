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
export function numberOf(tag, product) {
  const m = new RegExp(`^${product === 'site' ? 'site-' : ''}v2\\.(0|[1-9]\\d*)\\.0$`).exec(tag);
  return m && Number.isSafeInteger(Number(m[1])) ? Number(m[1]) : null;
}
export function newerRelease(releases, id) {
  return releases.some(r => !r.draft && !r.prerelease && numberOf(r.tag_name, id.product) > id.run_number);
}
export function requiredAssets(id) {
  if (id.product === 'site') return [`dutyboard-deploy_${id.version}.tar.gz`, `dutyboard-site_${id.version}.tar.gz`, 'checksums.txt'];
  return ['linux', 'darwin', 'windows'].flatMap(os => ['amd64', 'arm64'].map(arch => `dutyboard_${id.version}_${os}_${arch}.${os === 'windows' ? 'zip' : 'tar.gz'}`)).concat(
    `dutyboard-web_${id.version}.tar.gz`, 'checksums.txt', 'DutyBoard-Desktop.exe', 'DutyBoard-Setup.exe', 'DutyBoard-Desktop.exe.sha256');
}
