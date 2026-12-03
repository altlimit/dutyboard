import assert from "node:assert/strict";
import { profileDraft, profilePayload, repoDraft, repoNameFromUrl } from "../app/src/lib/runners.js";

function deployFields(deploy) {
  const { method, workflows, workflow, command } = deploy;
  return { method, workflows, workflow, command };
}

const legacy = profileDraft({ deploy: { method: "ci", workflow: "deploy.yml" } });
assert.equal(legacy.deploy_workflows, "deploy.yml");
assert.deepEqual(deployFields(profilePayload(legacy).profile.deploy), {
  method: "ci", workflows: ["deploy.yml"], workflow: "deploy.yml", command: "",
});

const multi = profileDraft({
  deploy: { method: "ci-dispatch", workflows: ["release.yml", "deploy.yml"], workflow: "old.yml" },
  repos: [
    { name: "cli", repo_url: "git@github.com:example/cli.git", deploy: { method: "ci", workflows: ["cli.yml"] } },
    { name: "worker", repo_url: "https://github.com/example/worker.git", deploy: { method: "command", command: " npm run deploy " } },
    { name: "docs", repo_url: "https://github.com/example/docs.git" },
  ],
});
assert.equal(multi.deploy_workflows, "release.yml, deploy.yml");
assert.equal(multi.repos[0].deploy_workflows, "cli.yml");
multi.deploy_workflows = " release.yml,  deploy.yml, ";
multi.repos[0].deploy_workflows = " cli.yml, publish.yml";
const profile = profilePayload(multi).profile;
assert.deepEqual(deployFields(profile.deploy), {
  method: "ci-dispatch", workflows: ["release.yml", "deploy.yml"], workflow: "release.yml", command: "",
});
assert.deepEqual(profile.repos.map((repo) => repo.deploy), [
  { method: "ci", workflows: ["cli.yml", "publish.yml"], command: "" },
  { method: "command", workflows: [], command: "npm run deploy" },
  { method: "none", workflows: [], command: "" },
]);

const cleared = profileDraft({ deploy: { method: "ci", workflows: [], workflow: "old.yml" } });
assert.equal(cleared.deploy_workflows, "");
assert.equal(profilePayload(cleared).profile.deploy.workflow, "");

const withComma = profileDraft({ deploy: { method: "ci", workflow: "deploy,beta.yml" } });
assert.deepEqual(profilePayload(withComma).profile.deploy.workflows, ["deploy,beta.yml"], "a saved filename containing a comma survives an untouched draft");

const taken = new Set(["project-cli", "project-cli-2", "x".repeat(32)]);
assert.equal(repoNameFromUrl("git@github.com:you/Project.CLI.git", new Set()), "project-cli");
assert.equal(repoNameFromUrl("git@[2001:db8::1]:Project.CLI.git", new Set()), "project-cli");
assert.equal(repoNameFromUrl("https://github.com/you/Project.CLI.git/?ref=main", taken), "project-cli-3");
assert.equal(repoNameFromUrl("file:///tmp/" + "x".repeat(36) + ".git", taken), "x".repeat(30) + "-2");
assert.equal(repoNameFromUrl("ssh://git@host:2222/you/.Weird__Repo.GIT", taken), "weird-repo");
assert.equal(repoNameFromUrl("https://github.com", taken), "");
assert.equal(repoNameFromUrl("", taken), "");
assert.equal(repoNameFromUrl("https://github.com/you/__.git", taken), "repo");

multi.workspace = "files";
multi.repos.push({ ...repoDraft(), pending: true });
assert.deepEqual(profilePayload(multi).profile.repos, profile.repos, "a hidden pending row cannot enter the saved list");
console.log("Repository profile mapping, legacy and ordered workflow files, and URL-derived folder names passed.");
