// Release archives are untrusted downloads. Parse the small ustar subset we produce instead of
// giving tar permission to create links, devices, absolute paths or traversal on the build runner.
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function checksums(bytes) {
  if (bytes.length > 64 * 1024) throw new Error('Oversized checksums');
  const result = new Map();
  for (const line of bytes.toString('utf8').trim().split('\n')) {
    const m = /^([a-f0-9]{64}) [ *]([A-Za-z0-9_.-]+)$/.exec(line);
    if (!m || result.has(m[2])) throw new Error('Invalid or duplicate checksum');
    result.set(m[2], m[1]);
  }
  return result;
}
export function verifyChecksum(bytes, name, sums) {
  if (sums.get(name) !== sha256(bytes)) throw new Error(`Checksum mismatch: ${name}`);
}
function safePath(name) {
  if (!name || name.length > 240 || !/^[A-Za-z0-9_./@+-]+$/.test(name) || name.startsWith('/') || name.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Unsafe archive path');
  return name;
}
export function archiveFiles(bytes) {
  if (bytes.length > 128 * 1024 * 1024) throw new Error('Archive too large');
  const tar = gunzipSync(bytes, { maxOutputLength: 256 * 1024 * 1024 });
  const files = new Map();
  const seen = new Set();
  const str = b => b.toString('utf8').replace(/\0.*$/s, '');
  let ended = false;
  for (let offset = 0, count = 0; offset < tar.length;) {
    const h = tar.subarray(offset, offset + 512);
    if (h.length !== 512) throw new Error('Truncated archive header');
    if (h.every(b => b === 0)) {
      if (!tar.subarray(offset).every(b => b === 0)) throw new Error('Data after archive terminator');
      ended = true;
      break;
    }
    if (++count > 10000) throw new Error('Too many archive entries');
    const octal = b => {
      const s = str(b).trim();
      if (!/^[0-7]+$/.test(s)) throw new Error('Invalid tar number');
      return parseInt(s, 8);
    };
    const sum = h.reduce((n, b, i) => n + (i >= 148 && i < 156 ? 32 : b), 0);
    if (octal(h.subarray(148, 156)) !== sum) throw new Error('Invalid tar header checksum');
    if (!['ustar', ''].includes(str(h.subarray(257, 263)).trim())) throw new Error('Unsupported tar format');
    const prefix = str(h.subarray(345, 500));
    let name = (prefix ? `${prefix}/` : '') + str(h.subarray(0, 100));
    name = name.replace(/^\.\//, '').replace(/\/$/, '');
    const type = h[156];
    const size = octal(h.subarray(124, 136));
    if (![0, 48, 53].includes(type) || ((type === 53) && size)) throw new Error('Archive links and special entries are forbidden');
    const end = offset + 512 + size;
    if (end > tar.length || !Number.isSafeInteger(size)) throw new Error('Truncated archive file');
    if (name && name !== '.') {
      safePath(name);
      if (seen.has(name)) throw new Error('Duplicate archive entry');
      seen.add(name);
      if (type !== 53) files.set(name, tar.subarray(offset + 512, end));
    } else if (type !== 53) throw new Error('Invalid root entry');
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!ended || !files.size) throw new Error('Incomplete or empty archive');
  for (const name of files.keys()) {
    const parts = name.split('/');
    parts.pop();
    while (parts.length) {
      if (files.has(parts.join('/'))) throw new Error('File used as directory');
      parts.pop();
    }
  }
  return files;
}
export function extractFiles(files, into) {
  for (const [name, bytes] of files) {
    const dest = join(into, safePath(name));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes, { flag: 'wx' });
  }
}
export function validateDeploy(files, version) {
  const bytes = files.get('altengine.json');
  if (!bytes || bytes.length > 4 * 1024 * 1024) throw new Error('Missing or oversized manifest');
  const manifest = JSON.parse(bytes);
  if (manifest.altengine !== 1 || manifest.name !== 'dutyboard' || manifest.version !== version) throw new Error('Manifest identity mismatch');
  const module = manifest.instances?.functions?.functions?.board?.module;
  const site = manifest.instances?.console?.site;
  if (module?.url !== './board.mjs' || site?.base !== './console/' || !site.files || typeof site.files !== 'object') throw new Error('Invalid manifest asset paths');
  const code = files.get('board.mjs');
  if (!code || sha256(code) !== module.sha256) throw new Error('Function hash mismatch');
  for (const [path, item] of Object.entries(site.files)) {
    if (!path.startsWith('/')) throw new Error('Invalid console path');
    const data = files.get(`console/${safePath(path.slice(1))}`);
    if (!data || data.length !== item.size || sha256(data) !== item.hash) throw new Error('Console hash mismatch');
  }
  if (!site.files['/index.html']) throw new Error('Missing console index');
  return manifest;
}
// Use the same contract before immutable publication and when restoring a published site.
export function validateMarketing(files) {
  if (!files.has('index.html') || [...files.keys()].some(n => n === 'deploy' || n.startsWith('deploy/'))) {
    throw new Error('Invalid marketing archive');
  }
}
export function verifyDirectory(names, dir, product) {
  const sums = checksums(readFileSync(join(dir, 'checksums.txt')));
  for (const name of names) {
    const bytes = readFileSync(join(dir, name));
    if (!bytes.length) throw new Error(`Empty release asset: ${name}`);
    if (name !== 'checksums.txt' && name !== 'DutyBoard-Desktop.exe.sha256') verifyChecksum(bytes, name, sums);
  }
  if (product === 'cli') verifyChecksum(readFileSync(join(dir, 'DutyBoard-Desktop.exe')), 'DutyBoard-Desktop.exe', checksums(readFileSync(join(dir, 'DutyBoard-Desktop.exe.sha256'))));
}
