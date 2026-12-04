#!/usr/bin/env node
// A stand-in for the GitHub CLI (`gh`) — for scripts/smoke-runner.mjs and scripts/smoke-team.mjs, which
// put it on the daemon's PATH as scripts/fake-claude.mjs stands in for the agent.
//
// It answers what the daemon asks when it follows a landing's deploy, from the JSON file $FAKE_GH_SCRIPT
// names, read again on every call so a test changes the answers while the daemon is following:
//
//   { "auth": true,                      // false, or no file: `gh auth status` fails, as when signed out
//     "runs": [{ "id": 71, "path": ".github/workflows/deploy.yml", "status": "completed", "conclusion": "success" }],
//     "commits": { "<commit>": [] },     // the runs of one commit, instead of "runs"
//     "remotes": { "tools.git": [] },    // the runs of any commit of a repository whose origin's
//                                        // address contains the key, instead of "runs"
//     "jobs": { "71": [{ "name": "deploy", "conclusion": "success" }] },
//     "log": "deploy\tUpload\tError: …",  // what `gh run view <id> --log-failed` prints
//     "auth_wait": "/tmp/x" }            // once /tmp/x.armed exists, one `gh auth status` writes
//                                        // /tmp/x.entered and answers only when /tmp/x exists (or
//                                        // after ten seconds): a CLI slow to say it is signed in
//
//   gh auth status
//   gh api 'repos/{owner}/{repo}/actions/runs?head_sha=<commit>&per_page=100'   → the scripted runs
//   gh api 'repos/{owner}/{repo}/actions/runs/<id>/jobs?filter=latest&per_page=100'
//   gh run view <id> --log-failed
//
// Anything else fails, as it would for a repository GitHub does not know. Each call is appended to
// $FAKE_GH_LOG, with the commit it asked about.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const file = process.env.FAKE_GH_SCRIPT;
const script = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const say = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value) + "\n");
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const record = (entry) => {
  if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args, ...entry, at: Date.now() }) + "\n");
};

if (!script.auth) {
  record({ refused: true });
  fail("You are not logged into any GitHub hosts. To log in, run: gh auth login");
}
if (args[0] === "auth" && args[1] === "status") {
  if (script.auth_wait && existsSync(script.auth_wait + ".armed")) {
    let first = true;
    try {
      writeFileSync(script.auth_wait + ".entered", "", { flag: "wx" });
    } catch {
      first = false; // another call is the slow one
    }
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (const until = Date.now() + 10_000; first && !existsSync(script.auth_wait) && Date.now() < until; ) Atomics.wait(pause, 0, 0, 20);
  }
  record({});
  say("github.com\n  ✓ Logged in to github.com account smoke (fake)\n");
  process.exit(0);
}
if (args[0] === "api") {
  const listing = /^repos\/\{owner\}\/\{repo\}\/actions\/runs\?head_sha=([0-9a-f]+)&per_page=100$/.exec(args[1] || "");
  if (listing) {
    // The repository asked about is the one gh runs in: its origin says which.
    let origin = "";
    try {
      origin = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {}
    const ofRemote = Object.entries(script.remotes || {}).find(([key]) => origin.includes(key))?.[1];
    const runs = ((script.commits || {})[listing[1]] || ofRemote || script.runs || []).map((run) => ({
      event: "push",
      conclusion: "",
      created_at: "2026-01-01T00:00:00Z",
      html_url: `https://github.example/smoke/actions/runs/${run.id}`,
      ...run,
    }));
    record({ commit: listing[1], runs: runs.length });
    say({ total_count: runs.length, workflow_runs: runs });
    process.exit(0);
  }
  const jobs = /^repos\/\{owner\}\/\{repo\}\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=100$/.exec(args[1] || "");
  if (jobs) {
    const list = (script.jobs || {})[jobs[1]] || [];
    record({ run: Number(jobs[1]) });
    say({ total_count: list.length, jobs: list });
    process.exit(0);
  }
}
if (args[0] === "run" && args[1] === "view" && args[3] === "--log-failed") {
  record({ run: Number(args[2]) });
  say(script.log || "");
  process.exit(0);
}
record({ unknown: true });
fail(`fake gh: nothing scripted for: ${args.join(" ")}`);
