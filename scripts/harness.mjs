#!/usr/bin/env node
// Strict pre-handoff and CI verification harness for DutyBoard.
//
// Enforces:
//   1. Syntax checks across functions/src/*.js, functions/build.mjs, and scripts/*.mjs
//   2. Backend config invariants (backend/access.json read-only & secret isolation, backend/indexes.json mutexes)
//   3. Prompt, charter, AGENTS.md, and MCP token-budget ceilings (prevents silent token bloat)
//   4. Function bundle gate (when node_modules/esbuild is installed, or required under --strict)
//   5. Targeted (default, based on git diff) or full (--all) offline JS unit checks
//   6. Targeted or full Go CLI `go vet` and `go test` when cli/ changed (or --all)
//   7. CI coverage parity audit (reports offline scripts/*-check.mjs missing from .github/workflows/ci.yml)
//
// Usage:
//   node scripts/harness.mjs                 # static gates + checks matching changed files (or core set if clean)
//   node scripts/harness.mjs --all           # static gates + all offline JS checks + all Go CLI tests
//   node scripts/harness.mjs --gates-only    # fast static gates only (<2s)
//   node scripts/harness.mjs --strict        # fail if optional deps (esbuild/@vue/compiler-sfc) are missing
//   node scripts/harness.mjs --strict-ci     # also fail if any offline *-check.mjs is absent from ci.yml
//   node scripts/harness.mjs --race          # pass -race to `go test`

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = new Set(process.argv.slice(2));
const RUN_ALL = args.has("--all");
const GATES_ONLY = args.has("--gates-only");
const STRICT = args.has("--strict");
const STRICT_CI = args.has("--strict-ci");
const GO_RACE = args.has("--race");

// Hard token/byte ceilings to prevent silent prompt/MCP bloat regressions.
// Ratchet these downward as prompt/MCP optimizations land.
const BUDGETS = {
  agentsMdBytes: 12_000,
  // system.md and work.md carry sections rendered only for a delivery child, a grouped parent whose
  // children finished, a duty woken by its deploy report, or one that carries on an open pull request:
  // an ordinary session does not pay for them.
  systemMdBytes: 26_000,
  workMdBytes: 8_900,
  daemonMcpInstructionsBytes: 4_000,
  mcpInitInstructionsBytes: 4_500,
  mcpToolsListBytes: 28_000,
  maxCharterChars: 6_000,
};

// Collections that MUST NEVER appear in browser read rules (backend/access.json).
const FORBIDDEN_BROWSER_COLLECTIONS = [
  "tokens",
  "webhooks",
  "attachments",
  "machines",
  "machine_links",
  "machine_requests",
  "pairings",
  "board_access",
  "board_writes",
  "duty_writes",
  "note_writes",
  "chat_writes",
  "chat_files",
  "blob_gc",
  "duty_deletions",
  "push_subscriptions",
];

// Required unique mutex indexes in backend/indexes.json.
const REQUIRED_UNIQUE_INDEXES = [
  ["duties", "holder"],
  ["duties", "lane"],
  ["duties", "fire_key"],
  ["duties", "api_ref"],
  ["agents", "active_duty_id"],
  ["machines", "pairing_id"],
  ["pairings", "user_code"],
  ["board_writes", "replaces"],
  ["duty_writes", "replaces"],
  ["note_writes", "replaces"],
  ["chat_writes", "replaces"],
];

// Offline checks that require npm packages (esbuild or @vue/compiler-sfc) installed in node_modules.
const NEEDS_NODE_MODULES = new Set([
  "dashboard-check.mjs",
  "finished-search-check.mjs",
  "save-feedback-check.mjs",
  "session-check.mjs",
  "version-build-test.mjs",
]);

// Map changed repo path prefixes/patterns to targeted offline JS checks.
const PATH_CHECK_RULES = [
  { match: /^functions\/src\/(roster|charters|memory)\.js$/, checks: ["roster-check.mjs", "team-ui-check.mjs"] },
  { match: /^functions\/src\/mcp\.js$/, checks: ["mcp-features-check.mjs", "roster-check.mjs", "board-access-check.mjs", "delayed-check.mjs"] },
  { match: /^functions\/src\/board-access\.js$/, checks: ["board-access-check.mjs", "mcp-features-check.mjs"] },
  { match: /^functions\/src\/budget\.js$/, checks: ["budget-check.mjs"] },
  { match: /^functions\/src\/schedules\.js$/, checks: ["cron-check.mjs", "budget-check.mjs"] },
  { match: /^functions\/src\/delivery\.js$/, checks: ["delivery-check.mjs"] },
  { match: /^functions\/src\/reports\.js$/, checks: ["report-check.mjs", "reports-check.mjs", "dashboard-check.mjs"] },
  { match: /^functions\/src\/(profile|secret-rules)\.js$/, checks: ["secrets-check.mjs", "deploy-profile-check.mjs", "deploy-settings-check.mjs", "profile-stale-check.mjs", "repos-check.mjs"] },
  { match: /^functions\/src\/(machines|readiness)\.js$/, checks: ["readiness-check.mjs", "agent-options-check.mjs"] },
  { match: /^functions\/src\/(webpush|notify)\.js$/, checks: ["webpush-check.mjs"] },
  { match: /^functions\/src\/release\.js$/, checks: ["release-check.mjs"] },
  { match: /^functions\/src\/(duties|duty-write|note-write|board-write|row-write|index)\.js$/, checks: ["ALL_OFFLINE_JS"] },
  { match: /^backend\//, checks: ["budget-check.mjs", "roster-check.mjs", "delivery-check.mjs"] },
  { match: /^app\//, checks: ["dashboard-check.mjs", "finished-search-check.mjs", "livesocket-check.mjs", "markdown-check.mjs", "save-feedback-check.mjs", "session-check.mjs", "team-ui-check.mjs"] },
  { match: /^scripts\/(release-|publish-release|build-version)/, checks: ["release-check.mjs", "release-publication-check.mjs", "build-version-check.mjs", "version-build-test.mjs"] },
];

const results = [];
let failed = false;

function record(status, name, detail = "") {
  results.push({ status, name, detail });
  const icon = status === "PASS" ? "✔" : status === "WARN" ? "⚠" : status === "SKIP" ? "↷" : "✖";
  const line = detail ? `${icon} [${status}] ${name}: ${detail}` : `${icon} [${status}] ${name}`;
  if (status === "FAIL") {
    failed = true;
    console.error(line);
  } else {
    console.log(line);
  }
}

// `npm run harness` hands its children npm's own settings (npm_config_cache and the rest). The Go
// tests run npm inside a sandbox and expect it to use the sandbox's folders, so Go gets none of them.
const GO_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k)));

function run(cmd, cmdArgs, opts = {}) {
  return spawnSync(cmd, cmdArgs, {
    cwd: opts.cwd || ROOT,
    encoding: "utf8",
    timeout: opts.timeout || 120_000,
    env: opts.env || process.env,
  });
}

function getChangedFiles() {
  const diff = run("git", ["status", "--porcelain"]);
  if (diff.status !== 0) return [];
  const files = new Set();
  for (const line of diff.stdout.split("\n")) {
    if (!line.trim()) continue;
    const raw = line.slice(3).trim();
    const renamed = raw.includes(" -> ") ? raw.split(" -> ").pop() : raw;
    if (renamed) files.add(renamed.replace(/^"|"$/g, ""));
  }
  return [...files].sort();
}

function allOfflineJsChecks() {
  return readdirSync(join(ROOT, "scripts"))
    .filter((f) => f.endsWith("-check.mjs") || f === "version-build-test.mjs")
    .sort();
}

// --- Gate 1: Syntax check -----------------------------------------------------------------
function gateSyntax() {
  const targets = [
    "functions/build.mjs",
    ...readdirSync(join(ROOT, "functions/src"))
      .filter((f) => f.endsWith(".js"))
      .map((f) => `functions/src/${f}`),
    ...readdirSync(join(ROOT, "scripts"))
      .filter((f) => f.endsWith(".mjs"))
      .map((f) => `scripts/${f}`),
  ];
  const bad = [];
  for (const rel of targets) {
    const r = run(process.execPath, ["--check", rel]);
    if (r.status !== 0) {
      bad.push(`${rel}: ${(r.stderr || r.stdout || "").trim().split("\n")[0]}`);
    }
  }
  if (bad.length) {
    record("FAIL", "Syntax check", `${bad.length} file(s) failed:\n  ${bad.join("\n  ")}`);
  } else {
    record("PASS", "Syntax check", `${targets.length} JS/MJS files parse cleanly`);
  }
}

// --- Gate 2: Backend config invariants ----------------------------------------------------
function gateBackendConfig() {
  const errors = [];
  let access, indexes, signup;
  try {
    access = JSON.parse(readFileSync(join(ROOT, "backend/access.json"), "utf8"));
  } catch (e) {
    errors.push(`backend/access.json invalid JSON: ${e.message}`);
  }
  try {
    indexes = JSON.parse(readFileSync(join(ROOT, "backend/indexes.json"), "utf8"));
  } catch (e) {
    errors.push(`backend/indexes.json invalid JSON: ${e.message}`);
  }
  try {
    signup = JSON.parse(readFileSync(join(ROOT, "backend/signup.json"), "utf8"));
  } catch (e) {
    errors.push(`backend/signup.json invalid JSON: ${e.message}`);
  }

  if (access) {
    const ds = access["datastore:dutyboard"];
    if (!ds || ds.level !== "read") {
      errors.push(`backend/access.json datastore:dutyboard.level must be "read" (got ${JSON.stringify(ds?.level)})`);
    }
    const rules = ds?.rules?._default || {};
    for (const col of FORBIDDEN_BROWSER_COLLECTIONS) {
      if (Object.hasOwn(rules, col)) {
        errors.push(`backend/access.json MUST NOT expose '${col}' to browser reads`);
      }
    }
    for (const [col, rule] of Object.entries(rules)) {
      if (rule.write || rule.create || rule.update || rule.delete) {
        errors.push(`backend/access.json collection '${col}' must be read-only`);
      }
    }
  }

  if (indexes) {
    for (const [col, field] of REQUIRED_UNIQUE_INDEXES) {
      const list = indexes[col];
      const ok = Array.isArray(list) && list.some((idx) => idx.unique === true && Array.isArray(idx.fields) && idx.fields.length === 1 && idx.fields[0] === field);
      if (!ok) {
        errors.push(`backend/indexes.json missing required unique mutex index: ${col}.[${field}]`);
      }
    }
  }

  if (signup && !signup.identityField) {
    errors.push("backend/signup.json missing identityField");
  }

  if (errors.length) {
    record("FAIL", "Backend config invariants", `\n  - ${errors.join("\n  - ")}`);
  } else {
    record("PASS", "Backend config invariants", `read-only access rules + ${REQUIRED_UNIQUE_INDEXES.length} unique mutex indexes verified`);
  }
}

// --- Gate 3: Prompt, Charter & MCP Token-Budget Guardrails --------------------------------
async function gateTokenBudgets() {
  const failures = [];
  const metrics = [];

  const checkFileSize = (rel, limit, label) => {
    const p = join(ROOT, rel);
    if (!existsSync(p)) {
      failures.push(`missing required file ${rel}`);
      return;
    }
    const bytes = readFileSync(p, "utf8").length;
    metrics.push(`${label}=${bytes}B (~${Math.round(bytes / 4)} tok, cap ${limit}B)`);
    if (bytes > limit) {
      failures.push(`${rel} is ${bytes}B (~${Math.round(bytes / 4)} tok), exceeding cap ${limit}B`);
    }
  };

  checkFileSize("AGENTS.md", BUDGETS.agentsMdBytes, "AGENTS.md");
  checkFileSize("cli/internal/prompt/templates/system.md", BUDGETS.systemMdBytes, "system.md");
  checkFileSize("cli/internal/prompt/templates/work.md", BUDGETS.workMdBytes, "work.md");
  checkFileSize("cli/internal/daemon/mcp_instructions.go", BUDGETS.daemonMcpInstructionsBytes, "mcp_instructions.go");

  // Live-measure MCP initialize.instructions and tools/list payload + charters.
  try {
    const { handleMcp } = await import("../functions/src/mcp.js");
    const { PRESETS } = await import("../functions/src/charters.js");

    const ctx = { caller: { scope: "full", kind: "agent" } };
    const rpc = async (method) => {
      const req = new Request("http://local/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
      });
      return (await handleMcp(ctx, req, 1_000_000)).json();
    };
    const init = await rpc("initialize");
    const tools = await rpc("tools/list");
    const initBytes = (init?.result?.instructions || "").length;
    const toolsJson = JSON.stringify(tools?.result?.tools || []);
    const toolsBytes = toolsJson.length;
    metrics.push(`mcp.init=${initBytes}B (~${Math.round(initBytes / 4)} tok, cap ${BUDGETS.mcpInitInstructionsBytes}B)`);
    metrics.push(`mcp.tools=${toolsBytes}B/${tools.result.tools.length} tools (~${Math.round(toolsBytes / 4)} tok, cap ${BUDGETS.mcpToolsListBytes}B)`);

    if (initBytes > BUDGETS.mcpInitInstructionsBytes) {
      failures.push(`MCP initialize.instructions is ${initBytes}B, exceeding cap ${BUDGETS.mcpInitInstructionsBytes}B`);
    }
    if (toolsBytes > BUDGETS.mcpToolsListBytes) {
      failures.push(`MCP tools/list JSON is ${toolsBytes}B, exceeding cap ${BUDGETS.mcpToolsListBytes}B`);
    }

    for (const [presetId, preset] of Object.entries(PRESETS)) {
      for (const role of preset.roles) {
        if (role.charter.length > BUDGETS.maxCharterChars) {
          failures.push(`charter ${presetId}/${role.id} is ${role.charter.length} chars, exceeding cap ${BUDGETS.maxCharterChars}`);
        }
      }
    }
  } catch (err) {
    failures.push(`failed to evaluate live MCP/charter budgets: ${err.message}`);
  }

  if (failures.length) {
    record("FAIL", "Token-budget guardrails", `\n  - ${failures.join("\n  - ")}`);
  } else {
    record("PASS", "Token-budget guardrails", metrics.join(" | "));
  }
}

// --- Gate 4: CI Coverage Parity Audit -----------------------------------------------------
function gateCiParity() {
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const allChecks = readdirSync(join(ROOT, "scripts"))
    .filter((f) => f.endsWith("-check.mjs"))
    .sort();
  const missing = allChecks.filter((f) => !ci.includes(f));
  if (missing.length === 0) {
    record("PASS", "CI check parity", `all ${allChecks.length} scripts/*-check.mjs are wired in ci.yml`);
  } else if (STRICT_CI) {
    record("FAIL", "CI check parity", `${missing.length} offline check(s) missing from .github/workflows/ci.yml: ${missing.join(", ")}`);
  } else {
    record("WARN", "CI check parity", `${missing.length}/${allChecks.length} scripts/*-check.mjs not in ci.yml (pass --strict-ci to fail): ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? `, +${missing.length - 6} more` : ""}`);
  }
}

// --- Gate 5: Function bundle gate ---------------------------------------------------------
function gateFunctionBundle(shouldRun) {
  if (!shouldRun) return;
  const hasEsbuild = existsSync(join(ROOT, "node_modules/esbuild"));
  if (!hasEsbuild) {
    if (STRICT) {
      record("FAIL", "Function bundle", "node_modules/esbuild missing (run `npm ci`)");
    } else {
      record("SKIP", "Function bundle", "node_modules/esbuild not installed (use --strict after `npm ci`)");
    }
    return;
  }
  const r = run(process.execPath, ["functions/build.mjs"]);
  if (r.status !== 0) {
    record("FAIL", "Function bundle", (r.stderr || r.stdout || "").trim());
  } else {
    record("PASS", "Function bundle", (r.stdout || "").trim().split("\n").pop());
  }
}

// --- Gate 6: Offline JS Checks ------------------------------------------------------------
function gateJsChecks(checks) {
  if (checks.length === 0) {
    record("SKIP", "Offline JS checks", "no JS/backend files changed (use --all for full suite)");
    return;
  }
  const hasNodeModules = existsSync(join(ROOT, "node_modules"));
  let passed = 0;
  let skipped = 0;
  const failures = [];
  const t0 = Date.now();

  for (const script of checks) {
    if (NEEDS_NODE_MODULES.has(script) && !hasNodeModules) {
      if (STRICT) {
        failures.push(`${script}: requires node_modules (run \`npm ci\`)`);
      } else {
        skipped++;
      }
      continue;
    }
    // version-build-test builds the CLI and the bundle twice: half a minute is not enough on a busy machine.
    const r = run(process.execPath, [`scripts/${script}`], { timeout: script === "version-build-test.mjs" ? 180_000 : 60_000 });
    if (r.status === 0) {
      passed++;
    } else {
      const why = r.error?.code === "ETIMEDOUT" || r.signal ? `killed (${r.error?.code || r.signal}) | ` : "";
      const msg = why + (r.stderr || r.stdout || "non-zero exit").trim().split("\n").slice(0, 4).join(" | ");
      failures.push(`${script}: ${msg}`);
    }
  }
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  if (failures.length) {
    record("FAIL", "Offline JS checks", `${passed} passed, ${failures.length} failed (${sec}s):\n  - ${failures.join("\n  - ")}`);
  } else {
    const skipNote = skipped ? `, ${skipped} skipped (no node_modules)` : "";
    record("PASS", "Offline JS checks", `${passed} passed${skipNote} in ${sec}s`);
  }
}

// --- Gate 7: Go CLI vet & tests -----------------------------------------------------------
function gateGoCli(changedFiles) {
  const cliChanged = changedFiles.filter((f) => f.startsWith("cli/") && !f.startsWith("cli/desktop/"));
  if (!RUN_ALL && cliChanged.length === 0) {
    record("SKIP", "Go CLI checks", "no cli/ files changed (use --all for full suite)");
    return;
  }
  const cliDir = join(ROOT, "cli");
  const vet = run("go", ["vet", "./..."], { cwd: cliDir, env: GO_ENV });
  if (vet.status !== 0) {
    record("FAIL", "Go CLI vet", (vet.stderr || vet.stdout || "").trim());
    return;
  }
  let pkgs = ["./..."];
  if (!RUN_ALL && cliChanged.length > 0) {
    const set = new Set();
    for (const f of cliChanged) {
      const rel = f.replace(/^cli\//, "");
      let dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ".";
      // A file outside any Go package (prompt templates) is tested by the nearest package above it,
      // the one that embeds it.
      const hasGo = (d) => existsSync(join(cliDir, d)) && readdirSync(join(cliDir, d)).some((n) => n.endsWith(".go"));
      while (dir !== "." && !hasGo(dir)) dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : ".";
      if (hasGo(dir)) {
        set.add("./" + dir.replace(/^\.\/?/, ""));
      }
    }
    if (set.size > 0) pkgs = [...set].sort();
  }
  const testArgs = ["test", ...(GO_RACE ? ["-race"] : []), ...pkgs];
  const t0 = Date.now();
  const test = run("go", testArgs, { cwd: cliDir, timeout: 180_000, env: GO_ENV });
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  if (test.status !== 0) {
    const tail = (test.stderr || test.stdout || "").trim().split("\n").slice(-15).join("\n");
    record("FAIL", `Go CLI test (${pkgs.join(" ")})`, `failed in ${sec}s:\n${tail}`);
  } else {
    record("PASS", `Go CLI vet & test`, `${pkgs.join(" ")} passed in ${sec}s`);
  }
}

// --- Main ---------------------------------------------------------------------------------
const changed = getChangedFiles();
console.log(`DutyBoard Strict Harness (${RUN_ALL ? "ALL" : GATES_ONLY ? "GATES-ONLY" : "TARGETED"}${STRICT ? ", STRICT" : ""})`);
if (!RUN_ALL && !GATES_ONLY) {
  console.log(changed.length ? `Changed files (${changed.length}): ${changed.slice(0, 8).join(", ")}${changed.length > 8 ? ", ..." : ""}` : "Working tree clean: running static gates only (pass --all for full suite).");
}

gateSyntax();
gateBackendConfig();
await gateTokenBudgets();
gateCiParity();

if (!GATES_ONLY) {
  const allChecks = allOfflineJsChecks();
  let selectedChecks = [];
  if (RUN_ALL) {
    selectedChecks = allChecks;
  } else if (changed.length > 0) {
    const picked = new Set();
    let runAllJs = false;
    for (const f of changed) {
      for (const rule of PATH_CHECK_RULES) {
        if (rule.match.test(f)) {
          for (const c of rule.checks) {
            if (c === "ALL_OFFLINE_JS") runAllJs = true;
            else picked.add(c);
          }
        }
      }
      if (/^scripts\/[^/]+-check\.mjs$/.test(f)) {
        picked.add(f.replace(/^scripts\//, ""));
      }
    }
    selectedChecks = runAllJs ? allChecks : [...picked].filter((c) => allChecks.includes(c)).sort();
  }

  const fnChanged = RUN_ALL || changed.some((f) => f.startsWith("functions/"));
  gateFunctionBundle(fnChanged);
  gateJsChecks(selectedChecks);
  gateGoCli(changed);
}

const counts = results.reduce((acc, r) => ((acc[r.status] = (acc[r.status] || 0) + 1), acc), {});
console.log(`\nHarness summary: ${counts.PASS || 0} passed, ${counts.WARN || 0} warn, ${counts.SKIP || 0} skipped, ${counts.FAIL || 0} failed.`);
process.exit(failed ? 1 : 0);
