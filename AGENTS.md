# AGENTS.md — DutyBoard Engineering & Token-Discipline Guide

Read this file first. Do **not** read the 115 KB `README.md` unless you are specifically editing documentation.

## 1. Repository Map

| Area | Path | Runtime / Stack | Notes |
| --- | --- | --- | --- |
| **State machine & MCP** | `functions/src/` | Altengine Functions (Workers ESM, bundled via `esbuild`, **no Node builtins, no npm at runtime**) | Deployed as one function named `board` (`functions/dist/bundle.js`, hard cap **1024 KiB**, zero unresolved imports). |
| **CLI / Runner daemon** | `cli/` | Go 1.25 (`go.mod` in `cli/`) | `cmd/dutyboard`, `internal/daemon` (loop, MCP bridge, handoff, deploy watch), `internal/runner` (Claude/Codex/Cursor/Antigravity), `internal/prompt`, `internal/worktree`, `internal/sandbox`. |
| **Windows Desktop tray** | `cli/desktop/` | Go 1.26 + Wails 3 + Vue 3/TS | Separate Go module (`cli/desktop/go.mod`). Cross-compiled via `node cli/desktop/build.mjs`. |
| **Web Console** | `app/` | Vue 3 + Vite (workspace) | Hash URLs (`#/b/<board>`). **Reads datastore directly (read-only); posts ALL writes to `functions/`.** |
| **Backend config** | `backend/` | JSON | `access.json` (read-only browser row rules), `indexes.json` (composite & unique mutex indexes), `signup.json`. |
| **Marketing site** | `site/` | `sitegen` | Completely separate from `app/`. Never bundle console assets into `site/public`. |
| **Checks & scripts** | `scripts/` | Node 22 ESM | 35+ offline `*-check.mjs` unit checks, `smoke.mjs` / `smoke-runner.mjs` / `smoke-team.mjs` (emulator), `*-browser.mjs` (Playwright), and `harness.mjs`. |
| **Design docs** | `docs/design/` | Markdown | Read the matching design doc before changing delivery, post-deploy, secrets, sandbox, or notes. Update it in the same commit if built behavior differs. |

### Hot-File Section Index (Avoid Full-File Reads)

- **`functions/src/duties.js` (~4,668 lines)** — Use `grep -n "^export async function " functions/src/duties.js` before reading:
  - `L279–L440`: `pollDuties`, `runnableDuties`, `pollQueue`
  - `L449–L595`: `blockBehindSetup`, `unblockWaiting`, `claimBlocker`
  - `L597–L984`: Parent-child delivery (`listDeliveryChildren`, `waitDeliveryChildren`, `excludeDeliveryChild`, `deliveryOperation`)
  - `L985–L1694`: `getDuty`, `listDuties`, `listChanges`, `listThread`, `claimDuty`
  - `L1695–L2124`: Notes & note reviews (`listNotes`, `createNote`, `addAgentNote`, `processNote`, `runDueNoteReviews`, `suggestDuty`)
  - `L2125–L2627`: `enqueueDuty`, `checkpointDuty`
  - `L2628–L2946`: `handoffDuty`, `riskAfter`, `retroDuty`, `withinBudget`, `reportUsage`, `acceptanceOps`
  - `L2948–L3585`: `completeDuty`, `failDuty`, `cancelDuty`, `sweepNoteCleanups`, `quietDuty`
  - `L3586–L3922`: Post-deploy wait (`deployWaitDuty`, `deployReportDuty`, `wakeStalledDeploys`)
  - `L3923–L4596`: `newNotes`, `reopenDuty`, `resolveDuty`, `updateDuty`, `deleteDuty`, sweeps
  - `L4597–L4668`: `briefOf` projection
- **`functions/src/index.js`**: Route allowlist (`ROUTE_PATHS`), `identify`, cron handler (`meterRun`).
- **`functions/src/mcp.js`**: `INSTRUCTIONS`, `TOOLS` schemas, `handleMcp`, `callLinkedBoard`.
- **`functions/src/roster.js` & `charters.js`**: Team roles, `levelOf`, `optionsForLevel`, `levelFor`, `PRESETS`.
- **`cli/internal/daemon/`**: `daemon.go` (poll/live/tick), `run.go` (session execution, `prepareSessions`, `prepareRole`), `mcp.go` (`filterTools`, `guard`, `localTool`), `mcp_instructions.go`, `handoff.go` (`beforeHandoff`), `choices.go` (model selection & quota cooldowns), `ship.go` (deploy watch & altengine deploy).

---

## 2. Non-Negotiable Architecture Invariants

1. **Console reads datastore; Functions own ALL writes.** `backend/access.json` must keep `"level": "read"` and must **never** expose `tokens`, `webhooks`, `attachments`, `machines`, `machine_links`, `board_access`, `duty_writes`, `board_writes`, or `note_writes`.
2. **Atomic multi-collection transitions & CAS guards.** Every state change that mutates a duty/agent/board/note must use the revision lock helpers (`duty-write.js`, `board-write.js`, `note-write.js`) and rely on unique mutex indexes (`duties.holder`, `duties.lane`, `duties.fire_key`, `duties.api_ref`, `agents.active_duty_id`, `*_writes.replaces`). Never use read-then-check-after-write.
3. **Every query needs an index — including member branches.** Console queries add `owner_uid = $auth.uid` (owner) AND `project_id in $auth.claims.boards` (member). Update `backend/indexes.json` whenever adding a query shape.
4. **Workers runtime discipline (`functions/`).** Zero Node imports, zero unresolved specifiers, bundle size `< 1024 KiB`, `export default { fetch }`. Use `budget.js` (`affordable` / `canAfford`) on every cron/sweep loop (`RUN_CALLS = 500`, `RUN_RESERVE = 40`). Never copy or spread `env` or its bindings (see `meterRun` comment in `functions/src/budget.js`).
5. **Security & tenant isolation.** Every endpoint must authorize via `identity.js` (`resolveProject` / `projectOfDuty` / `requireHuman` / `requireAgent`). Any new REST/MCP route needs an outsider / cross-tenant test case in `scripts/smoke.mjs` (or unit check). Never log, commit, or echo secrets (`redact`, `with-secrets`, `secret-rules.js`).
6. **Cross-platform CLI (`cli/`).** Release builds target Linux, macOS, and **Windows**. Use `filepath` / `path` intentionally, respect `proc_unix.go` vs `proc_windows.go`, and never assume POSIX shell syntax on Windows.
7. **Token-budget discipline.** Prompts (`cli/internal/prompt/templates/`), daemon MCP instructions (`mcp_instructions.go`), MCP tool schemas (`functions/src/mcp.js`), and charters (`functions/src/charters.js`) are paid on **every turn of every session**. Do not duplicate protocol prose across `system.md`, `mcp_instructions.go`, and `mcp.js`. Keep static prefix content in `system.md` and per-duty volatile state in `work.md`.

---

## 3. Strict Verification Harness (Run Before Every Handoff or Commit)

Always run the harness first — it maps changed files to exact checks and enforces static invariants in seconds:

```bash
# Fast targeted gate for your current git diff (recommended during development & before handoff)
npm run harness

# Full offline verification suite (all static gates + all offline JS checks + full Go tests)
npm run harness:all

# Strict mode (fails if node_modules/esbuild/@vue/compiler-sfc are missing for bundle/UI checks)
node scripts/harness.mjs --all --strict
```

### Targeted Verification Matrix

| Changed Path | Required Fast Checks | Required Integration / E2E (when emulator available) |
| --- | --- | --- |
| `functions/src/**`, `backend/**` | `npm run harness` (syntax, backend invariants, token budgets, `build:fn`, affected `scripts/*-check.mjs`) | `npm run smoke` (requires `altengine dev` + `npm run setup`) |
| `cli/**` | `cd cli && go vet ./... && go test -race ./internal/<changed-pkg>` (or `npm run harness`) | `npm run smoke:runner` (and `npm run smoke:team` for roster/handoff changes) |
| `cli/desktop/**` | `node cli/desktop/build.mjs` + `cd cli/desktop && go vet ./host && go test ./host` | Windows installer CI job |
| `app/**` | `npm run build:app` + affected `scripts/*-check.mjs` (`team-ui`, `dashboard`, `save-feedback`, `session`, `markdown`) | Relevant `scripts/*-browser.mjs` |
| `scripts/release-*.mjs`, `scripts/publish-release.mjs` | `node scripts/release-check.mjs && node scripts/release-publication-check.mjs && node scripts/build-version-check.mjs` | CI release workflow |

---

## 4. Agent Token-Discipline Rules

1. **Read minimally and specifically.** Use `grep -n` / `rg -n` and bounded line ranges. Never dump whole multi-thousand-line files (`duties.js`, `README.md`, `Settings.vue`) into context.
2. **Verify locally before handing off.** Run `npm run harness` before calling `duty_handoff` or `duty_integrate`. Fix every syntax, invariant, budget, vet, and unit-test failure in the same session so QA is never woken for a red gate.
3. **Keep handoff notes dense and structured.** One-sentence goal, changed files + line ranges, exact commands run + pass/fail counts, edge cases not covered. No narrative fluff.
4. **Match review depth to risk.**
   - `low` risk: verify diff matches brief + automated checks pass; do not audit unrelated code.
   - `normal` risk: review diff + run affected harness checks + verify changed acceptance criteria; avoid throwaway fuzz harnesses unless touching auth, concurrency, migrations, or public APIs.
   - `high` risk: full line-by-line security, concurrency, compatibility, and end-to-end verification.
5. **Do not widen scope.** Record unrelated defects with `note_add`, never by refactoring adjacent files.
