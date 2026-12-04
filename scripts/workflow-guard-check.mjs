#!/usr/bin/env node
// Grouped delivery keeps children's work in private refs on one machine
// (refs/dutyboard/groups/<parent>/<repo>) and on duty branches (duty/<id>), and only a parent lands on
// main. Both release workflows must therefore publish from main alone: a push trigger for main and
// nothing else, a manual dispatch whose jobs all stand behind a main-only guard, and no skip marker,
// tag, pull request or other branch that a child's ref could match. This checks both workflow files
// as they are, and checks that each loosening of them is caught.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { identity } from './release-product.mjs';

const WORKFLOWS = ['.github/workflows/deploy-site.yml', '.github/workflows/release.yml'];
const MAIN_GUARD = "github.ref == 'refs/heads/main'";
// Refs a delivery child or its group could ever produce, and a few that must also stay out.
const FOREIGN_REFS = [
  'refs/dutyboard/groups/duty_01M8Y4GKVAWJF5T2WYRQF279H6/_main',
  'refs/dutyboard/groups/duty_01M8Y4GKVAWJF5T2WYRQF279H6/tools',
  'refs/heads/duty/duty_01M8Y4GKVAWJF5T2WYRQF279H6',
  'refs/heads/duty/duty_01M8Y4GKVAWJF5T2WYRQF279H6-tools',
  'refs/heads/main-child', 'refs/heads/mainline', 'refs/tags/v2.0.0', 'refs/pull/1/merge',
];

const indentOf = (line) => line.length - line.trimStart().length;
const strip = (line) => line.replace(/\s+#.*$/, '').replace(/^\s*#.*$/, '');
const unquote = (v) => v.trim().replace(/^(['"])(.*)\1$/, '$2');

// The block of lines under the key at `start`, until a line indented no deeper than it.
function block(lines, start) {
  const base = indentOf(lines[start]);
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = strip(lines[i]);
    if (!line.trim()) continue;
    if (indentOf(line) <= base) break;
    out.push(line);
  }
  return out;
}

// A YAML list value: an inline flow list, or the "- item" lines of its block.
function list(lines, start) {
  const value = strip(lines[start]).replace(/^[^:]*:\s*/, '');
  if (value.startsWith('[')) return value.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);
  if (value) return [unquote(value)];
  return block(lines, start).filter((l) => l.trim().startsWith('- ')).map((l) => unquote(l.trim().slice(2)));
}

// A scalar value, including a folded (>-, |) one.
function scalar(lines, start) {
  const value = strip(lines[start]).replace(/^[^:]*:\s*/, '');
  if (/^[>|][-+]?$/.test(value)) return block(lines, start).map((l) => l.trim()).join(' ');
  return unquote(value);
}

function keysAt(lines, indent, from = 0, to = lines.length) {
  const keys = [];
  for (let i = from; i < to; i++) {
    const line = strip(lines[i]);
    if (!line.trim() || indentOf(line) !== indent) continue;
    const m = line.trim().match(/^([A-Za-z0-9_'"-]+):(?:\s|$)/);
    if (m) keys.push({ key: unquote(m[1]), line: i });
  }
  return keys;
}

function endOf(lines, start) {
  const base = indentOf(lines[start]);
  for (let i = start + 1; i < lines.length; i++) {
    const line = strip(lines[i]);
    if (line.trim() && indentOf(line) <= base) return i;
  }
  return lines.length;
}

// A GitHub branch filter: * within a segment, ** across, ? one character.
function globMatches(pattern, branch) {
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '.').replace(/\u0000/g, '.*');
  return new RegExp(`^${re}$`).test(branch);
}

// Every finding against one workflow's text; empty when it publishes from main alone.
export function workflowProblems(text) {
  const lines = text.split('\n');
  const problems = [];
  const top = keysAt(lines, 0);
  const on = top.find((k) => k.key === 'on' || k.key === 'true');
  if (!on) return ['no `on:` triggers'];
  const triggers = keysAt(lines, 2, on.line + 1, endOf(lines, on.line));
  const names = triggers.map((t) => t.key).sort();
  if (names.join(',') !== 'push,workflow_dispatch') problems.push(`triggers are ${names.join(', ')}, not exactly push and workflow_dispatch`);
  const push = triggers.find((t) => t.key === 'push');
  if (push) {
    const filters = keysAt(lines, 4, push.line + 1, endOf(lines, push.line));
    for (const f of filters) {
      if (!['branches', 'paths'].includes(f.key)) problems.push(`push filters on ${f.key}`);
    }
    const branches = filters.find((f) => f.key === 'branches');
    const patterns = branches ? list(lines, branches.line) : [];
    if (patterns.length !== 1 || patterns[0] !== 'main') problems.push(`push branches are [${patterns.join(', ')}], not [main]`);
    for (const ref of FOREIGN_REFS) {
      const branch = ref.replace(/^refs\/heads\//, '');
      if (ref.startsWith('refs/heads/') && patterns.some((p) => globMatches(p, branch))) problems.push(`push trigger matches ${ref}`);
    }
    if (!patterns.some((p) => globMatches(p, 'main'))) problems.push('push trigger does not match main');
    const paths = filters.find((f) => f.key === 'paths');
    if (paths && list(lines, paths.line).some((p) => p.startsWith('!'))) problems.push('push paths exclude files');
  }
  const dispatch = triggers.find((t) => t.key === 'workflow_dispatch');
  if (dispatch && block(lines, dispatch.line).length) problems.push('workflow_dispatch takes inputs');
  if (/\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/i.test(text)) problems.push('mentions a CI skip marker');

  const jobsKey = top.find((k) => k.key === 'jobs');
  if (!jobsKey) return [...problems, 'no jobs'];
  const jobs = new Map();
  for (const j of keysAt(lines, 2, jobsKey.line + 1, endOf(lines, jobsKey.line))) {
    const end = endOf(lines, j.line);
    const fields = keysAt(lines, 4, j.line + 1, end);
    const needs = fields.find((f) => f.key === 'needs');
    const cond = fields.find((f) => f.key === 'if');
    jobs.set(j.key, { needs: needs ? list(lines, needs.line) : [], if: cond ? scalar(lines, cond.line) : '' });
  }
  // A job runs off main only if it has no main-only guard of its own, and either needs nothing or
  // its condition lets it run past a skipped need (always(), !cancelled(), failure()) without
  // requiring a guarded need to have succeeded.
  const guarded = new Map();
  const isGuarded = (name, seen = new Set()) => {
    if (guarded.has(name)) return guarded.get(name);
    if (seen.has(name)) return false;
    seen.add(name);
    const job = jobs.get(name);
    if (!job) return false;
    let ok = job.if.includes(MAIN_GUARD) && !/\|\|/.test(job.if.split(MAIN_GUARD).join('')) || false;
    if (!ok && job.needs.length) {
      const guardedNeeds = job.needs.filter((n) => isGuarded(n, seen));
      const bypass = /always\(\)|!\s*cancelled\(\)|failure\(\)|cancelled\(\)/.test(job.if);
      ok = bypass
        ? guardedNeeds.some((n) => new RegExp(`needs\\.${n}\\.result\\s*==\\s*'success'`).test(job.if) && !/\|\|\s*always/.test(job.if))
        : guardedNeeds.length > 0;
    }
    guarded.set(name, ok);
    return ok;
  };
  for (const name of jobs.keys()) if (!isGuarded(name)) problems.push(`job ${name} can run off main`);
  return problems;
}

for (const file of WORKFLOWS) {
  const text = readFileSync(file, 'utf8');
  assert.deepEqual(workflowProblems(text), [], `${file} publishes from main alone`);

  // Each loosening is caught, so the check above cannot pass vacuously.
  const loosened = {
    'a child branch pattern': text.replace('branches: [main]', "branches: [main, 'duty/**']"),
    'every branch': text.replace('branches: [main]', "branches: ['**']"),
    'a tag trigger': text.replace('branches: [main]', 'branches: [main]\n    tags: ["v*"]'),
    'a pull request trigger': text.replace('  workflow_dispatch:', '  pull_request:\n  workflow_dispatch:'),
    'a dispatch without the main guard': text.replace(`    if: ${MAIN_GUARD}\n`, ''),
    'a guard that admits any ref': text.replace(`    if: ${MAIN_GUARD}\n`, `    if: ${MAIN_GUARD} || true\n`),
    'a job that runs past a skipped guard': text.replace(/(\n  [a-z-]+:\n    needs: inspect\n)    if: [^\n]+\n/, '$1    if: always()\n'),
    'a skip marker': `${text}\n# [skip ci]\n`,
    'a path exclusion': text.replace(/(    paths:\n)/, '$1      - "!cli/delivery/**"\n'),
  };
  for (const [what, changed] of Object.entries(loosened)) {
    assert.notEqual(changed, text, `${file}: the "${what}" mutation applies`);
    assert.notDeepEqual(workflowProblems(changed), [], `${file}: ${what} is caught`);
  }
}

// The publisher itself refuses every ref but main, so a manual dispatch from a child's ref cannot
// publish either.
const env = { DUTYBOARD_RELEASE_TRACK: 'cli', DUTYBOARD_BUILD_VERSION: '2.62.0', GITHUB_RUN_NUMBER: '62', GITHUB_RUN_ID: '1', GITHUB_SHA: 'a'.repeat(40), GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch' };
for (const track of ['cli', 'site']) {
  identity({ ...env, DUTYBOARD_RELEASE_TRACK: track });
  for (const ref of FOREIGN_REFS) assert.throws(() => identity({ ...env, DUTYBOARD_RELEASE_TRACK: track, GITHUB_REF: ref }), `${track} refuses ${ref}`);
}
console.log(`workflow guards: ${WORKFLOWS.length} workflows publish from main alone; private and child refs never match`);
